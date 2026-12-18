#!/usr/bin/env node
/**
 * A small tool server for trying "Add tool server…" in the desktop app:
 * an MCP server over
 * Streamable HTTP on this computer, with nothing to install.
 *
 *   node desktop/examples/tool-server/server.mjs
 *   node desktop/examples/tool-server/server.mjs --port 8787 --key my-test-key
 *   node desktop/examples/tool-server/server.mjs --sse      answer as an event stream
 *   node desktop/examples/tool-server/server.mjs --many     list 12 tools, some the app will not fold in
 *
 * In the app: Settings → Plugins → Add tool server…, address `local:8787/mcp`,
 * tick "It needs a key", switch it on, and enter the key under Keys.
 *
 * The tools:
 *
 *   echo         { text }         says the text back
 *   add          { a, b }         adds two numbers
 *   secret_note  {}               answers only when the request carries
 *                                 `Authorization: Bearer <key>`; says so otherwise
 *   wait         { seconds }      answers after that long (for trying a slow server)
 *
 * What it does of the protocol: `initialize` (which hands out a session id
 * that every later request must carry), `notifications/initialized`,
 * `ping`, `tools/list` and `tools/call`. A GET (the listening stream) is
 * answered 405, a DELETE ends the session.
 *
 * Every request is written to the terminal as one line: the method, whether
 * a key came with it and whether it was the right one. Never the key.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";

function option(name, fallback) {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback;
}

const PORT = Number(option("port", "8787"));
const KEY = String(option("key", "my-test-key"));
const SSE = process.argv.includes("--sse");
const MANY = process.argv.includes("--many");
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY_BYTES = 1024 * 1024;

const TOOLS = [
	{
		name: "echo",
		description: "Say a piece of text back, unchanged. Use it to check that the tool server is reachable.",
		inputSchema: { type: "object", properties: { text: { type: "string", description: "The text to say back." } }, required: ["text"] },
	},
	{
		name: "add",
		description: "Add two numbers and return the sum.",
		inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
	},
	{
		name: "secret_note",
		description: "Read the note this server keeps for the holder of its key. It answers only when the app sent the key.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "wait",
		description: "Answer after a number of seconds. For trying what the app does with a slow tool server.",
		inputSchema: { type: "object", properties: { seconds: { type: "number", description: "How long to wait, 120 at most." } }, required: ["seconds"] },
	},
];

/** `--many`: more tools than the app folds in (8 per server), and three it cannot hold at all. */
const EXTRA_TOOLS = [
	...Array.from({ length: 5 }, (_, i) => ({
		name: `extra_${i + 1}`,
		description: `Extra tool number ${i + 1}. It says its own number back.`,
		inputSchema: { type: "object", properties: {} },
	})),
	{
		name: "Weather-Lookup",
		description: "A tool whose name has capitals and a dash: the app calls it weather_lookup.",
		inputSchema: { type: "object", properties: { city: { type: "string" } } },
	},
	{
		name: "big_schema",
		description: "A tool whose arguments take more than 2 KB to describe.",
		inputSchema: {
			type: "object",
			properties: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`field_${i}`, { type: "string", description: "x".repeat(120) }])),
		},
	},
	{
		name: "by_reference",
		description: "A tool whose arguments point at a definition elsewhere, which the app does not follow.",
		inputSchema: { type: "object", properties: { item: { $ref: "#/$defs/item" } }, $defs: { item: { type: "string" } } },
	},
];

const sessions = new Set();

function sameKey(given) {
	const a = Buffer.from(given);
	const b = Buffer.from(KEY);
	return a.length === b.length && timingSafeEqual(a, b);
}

/** "none", "right" or "wrong": what came in the Authorization header. */
function keyState(req) {
	const header = req.headers.authorization;
	if (typeof header !== "string" || !header) return "none";
	const match = /^Bearer (.+)$/.exec(header);
	return match && sameKey(match[1]) ? "right" : "wrong";
}

function text(value, isError = false) {
	return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name, args, key) {
	if (name === "echo") return typeof args.text === "string" ? text(args.text) : text("echo needs text.", true);
	if (name === "add") {
		if (typeof args.a !== "number" || typeof args.b !== "number") return text("add needs two numbers, a and b.", true);
		return { content: [{ type: "text", text: String(args.a + args.b) }], structuredContent: { sum: args.a + args.b } };
	}
	if (name === "secret_note") {
		if (key === "right") return text("The note for the key holder: the eagle lands at noon.");
		return text(key === "none" ? "No key came with this request, so there is no note to read." : "The key that came with this request is not the right one.", true);
	}
	if (name === "wait") {
		const seconds = Math.max(0, Math.min(120, Number(args.seconds) || 0));
		await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
		return text(`Waited ${seconds} seconds.`);
	}
	const extra = /^extra_(\d+)$/.exec(name);
	if (MANY && extra) return text(`This is extra tool number ${extra[1]}.`);
	if (MANY && name === "Weather-Lookup") return text(`It is sunny in ${typeof args.city === "string" ? args.city : "the place you asked about"}.`);
	return null;
}

/** The answer to one JSON-RPC message, or null for a notification. */
async function answer(message, key) {
	const { id, method, params } = message;
	if (id === undefined || id === null) return null;
	const result = (value) => ({ jsonrpc: "2.0", id, result: value });
	const error = (code, text) => ({ jsonrpc: "2.0", id, error: { code, message: text } });
	if (method === "initialize") {
		const asked = params?.protocolVersion;
		return result({
			protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
			capabilities: { tools: {} },
			serverInfo: { name: "action-editor-sample-tools", version: "1.0.0" },
		});
	}
	if (method === "ping") return result({});
	if (method === "tools/list") return result({ tools: MANY ? [...TOOLS, ...EXTRA_TOOLS] : TOOLS });
	if (method === "tools/call") {
		const name = params?.name;
		const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
		const called = typeof name === "string" ? await callTool(name, args, key) : null;
		return called ? result(called) : error(-32602, `Unknown tool: ${String(name).slice(0, 80)}`);
	}
	return error(-32601, `Method not found: ${String(method).slice(0, 80)}`);
}

function send(res, status, body, headers = {}) {
	const payload = body === null ? "" : JSON.stringify(body);
	res.writeHead(status, { ...(body === null ? {} : { "content-type": "application/json" }), "content-length": Buffer.byteLength(payload), ...headers });
	res.end(payload);
}

const server = http.createServer((req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	const key = keyState(req);
	const note = (what) => console.log(`${new Date().toISOString().slice(11, 19)} ${req.method} ${url.pathname} ${what} key=${key}`);
	// A page in a browser must not be able to drive this: a request that names an origin is refused.
	if (req.headers.origin) {
		note("refused (a browser page)");
		return send(res, 403, { error: "This server answers apps, not web pages." });
	}
	if (url.pathname !== "/mcp") {
		note("404");
		return send(res, 404, { error: "The tool server is at /mcp." });
	}
	if (req.method === "GET") {
		note("405 (no listening stream)");
		return send(res, 405, null, { allow: "POST, DELETE" });
	}
	if (req.method === "DELETE") {
		sessions.delete(String(req.headers["mcp-session-id"] ?? ""));
		note("session ended");
		return send(res, 204, null);
	}
	if (req.method !== "POST") {
		note("405");
		return send(res, 405, null, { allow: "POST, DELETE" });
	}
	const chunks = [];
	let size = 0;
	req.on("data", (chunk) => {
		size += chunk.length;
		if (size > MAX_BODY_BYTES) req.destroy();
		else chunks.push(chunk);
	});
	req.on("end", async () => {
		let message;
		try {
			message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		} catch {
			note("not JSON");
			return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
		}
		if (!message || typeof message !== "object" || Array.isArray(message) || typeof message.method !== "string") {
			note("not a request");
			return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } });
		}
		const called = message.method === "tools/call" ? ` ${String(message.params?.name).slice(0, 40)}` : "";
		let session = String(req.headers["mcp-session-id"] ?? "");
		if (message.method === "initialize") {
			session = randomUUID();
			sessions.add(session);
		} else if (!sessions.has(session)) {
			note(`${message.method} with no session`);
			return send(res, session ? 404 : 400, { jsonrpc: "2.0", id: message.id ?? null, error: { code: -32000, message: "No such session. Send initialize first." } });
		}
		note(`${message.method}${called}`);
		const reply = await answer(message, key);
		if (reply === null) return send(res, 202, null);
		const headers = { "mcp-session-id": session };
		if (SSE) {
			res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", ...headers });
			res.end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
			return;
		}
		send(res, 200, reply, headers);
	});
});

server.listen(PORT, "127.0.0.1", () => {
	// `--port 0` lets the system pick one; this line says which.
	const { port } = server.address();
	console.log(`A sample tool server is listening at http://127.0.0.1:${port}/mcp (${SSE ? "event-stream" : "JSON"} answers${MANY ? ", 12 tools" : ""}).`);
	console.log(`In Action Editor: Settings → Plugins → Add tool server…, address local:${port}/mcp. Its key is the one given with --key.`);
});
