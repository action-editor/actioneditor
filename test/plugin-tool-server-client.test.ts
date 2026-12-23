/**
 * The desktop app as a tool server's client, end to end against the sample server on this computer
 * (desktop/examples/tool-server/server.mjs):
 *
 * - lib/desktop/node/tool-server-client.ts: the site's MCP client
 *   (lib/tool-servers/client.ts) with each request made by the plugin fetch
 *   engine, so the app's own list decides what may be reached;
 * - lib/desktop/node/tool-servers.ts: what the app knows about each server,
 *   and the one way a tool is called.
 *
 * The engine is the real one, with the real socket: what is refused here is
 * refused in the app.
 */
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { PluginFetchEngine, type PluginFetchPlugin } from "../lib/desktop/node/plugin-fetch";
import { callToolServerTool, isLocalOrLanHttp, listToolServerTools, toolServerFailureText } from "../lib/desktop/node/tool-server-client";
import { ToolServerBook, type ToolServerParty } from "../lib/desktop/node/tool-servers";
import { parsePluginManifest, type PluginManifest, type PluginPermission } from "../lib/desktop/plugin-manifest";
import { toolServerManifest } from "../lib/desktop/tool-server-entry";
import { guardedFetch, ToolServerError } from "../lib/tool-servers/net";

const KEY = "sk-toolserver-0123456789abcdef";
const SERVER = path.join(import.meta.dirname, "..", "desktop", "examples", "tool-server", "server.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-tool-server-"));

interface Sample {
	child: ChildProcess;
	port: number;
	lines: string[];
	/** The pages {@link printed} asked for whose lines have arrived. */
	marks: Set<string>;
}

/** Start the sample server on a port of the system's choosing. */
function startSample(args: string[] = []): Promise<Sample> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [SERVER, "--port", "0", "--key", KEY, ...args], { stdio: ["ignore", "pipe", "inherit"] });
		const lines: string[] = [];
		const marks = new Set<string>();
		let found = false;
		child.stdout?.on("data", (chunk: Buffer) => {
			for (const line of chunk.toString("utf8").split("\n")) {
				if (!line) continue;
				// Only the lines that are requests ("12:00:00 POST /mcp …") are kept: the two it prints at start can arrive late.
				if (/^\d\d:\d\d:\d\d /.test(line)) {
					// A line that `printed` asked for is its mark, not a request a test counts.
					const mark = /^\S+ GET (\/printed-\d+) /.exec(line);
					if (mark) marks.add(mark[1]);
					else lines.push(line);
				}
				const port = /listening at http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(line);
				if (port && !found) {
					found = true;
					resolve({ child, port: Number(port[1]), lines, marks });
				}
			}
		});
		child.once("exit", () => !found && reject(new Error("the sample server did not start")));
	});
}

function stop(sample: Sample): Promise<void> {
	return new Promise((resolve) => {
		if (sample.child.exitCode !== null) return resolve();
		sample.child.once("exit", () => resolve());
		sample.child.kill();
	});
}

let marksAsked = 0;

/**
 * How many request lines the server has printed so far. A line can reach this
 * process after the answer it was printed for, so a count taken straight after
 * a call can miss that call's last line, which then turns up among the next
 * call's. This asks the server for a page it prints a line for as well and
 * waits for that line: lines arrive in the order they were printed, so every
 * earlier one is here by then.
 */
async function printed(sample: Sample): Promise<number> {
	const mark = `/printed-${++marksAsked}`;
	await (await fetch(`http://127.0.0.1:${sample.port}${mark}`)).arrayBuffer();
	for (let waited = 0; !sample.marks.has(mark); waited += 5) {
		if (waited >= 10_000) throw new Error("the sample server's lines did not arrive");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return sample.lines.length;
}

/** The app's list, as a test keeps it: one row per tool server. */
interface Row {
	manifest: PluginManifest;
	enabled: boolean;
	grants: PluginPermission[];
}

const rows = new Map<string, Row>();
const secrets = new Map<string, string>();
const log: string[] = [];

const engine = new PluginFetchEngine({
	plugin: (id): PluginFetchPlugin | null => {
		const row = rows.get(id);
		return row ? { enabled: row.enabled, grants: row.grants, manifest: row.manifest } : null;
	},
	reservedPorts: () => [],
	offline: () => false,
	readSecret: (id, name) => secrets.get(`${id}:${name}`) ?? null,
	log: (line) => log.push(line),
	dir,
});
const engineFetch = engine.fetch.bind(engine);

/** Add a tool server as "Add tool server…" would, switched on with everything allowed. */
function add(address: string, options: { needsKey?: boolean; name?: string } = {}): Row {
	const made = toolServerManifest({ address, ...options });
	assert.ok(made.ok, made.ok ? "" : made.error);
	const row: Row = { manifest: made.manifest, enabled: true, grants: [...made.manifest.permissions] };
	rows.set(made.manifest.id, row);
	return row;
}

function book(changes: { count: number } = { count: 0 }, limits?: { listMs?: number; callMs?: number; retryMs?: readonly number[] }): ToolServerBook {
	return new ToolServerBook({
		party: (id): ToolServerParty | null => {
			const row = rows.get(id);
			const servers = row?.manifest.contributes.mcpServers;
			return row && servers ? { name: row.manifest.name, enabled: row.enabled, grants: row.grants, servers } : null;
		},
		hasSecret: (id, name) => secrets.has(`${id}:${name}`),
		fetch: engineFetch,
		changed: () => {
			changes.count++;
		},
		log: (line) => log.push(line),
		limits,
	});
}

let json: Sample;
let sse: Sample;

before(async () => {
	[json, sse] = await Promise.all([startSample(), startSample(["--sse", "--many"])]);
});

after(async () => {
	await Promise.all([stop(json), stop(sse)]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("the site's guard takes plain http only where the desktop's rule says so", async () => {
	const sent: string[] = [];
	const request = async (url: string | URL) => {
		sent.push(String(url));
		return new Response("{}");
	};
	const signal = new AbortController().signal;
	// As the site calls it: https and nothing else.
	const site = guardedFetch({ signal, maxBytes: 1000, request });
	await assert.rejects(site.fetch("http://127.0.0.1:8787/mcp"), (err) => err instanceof ToolServerError && err.code === "refused");
	// As the desktop calls it: a program on this computer and a device on the home network, and no other http.
	const desktop = guardedFetch({ signal, maxBytes: 1000, request, plainHttp: isLocalOrLanHttp });
	await desktop.fetch("http://127.0.0.1:8787/mcp", { method: "POST", body: "{}" });
	await desktop.fetch("http://192.168.1.20:8000/mcp", { method: "POST", body: "{}" });
	for (const address of ["http://mcp.example.com/mcp", "http://8.8.8.8:8000/mcp", "http://169.254.169.254/latest", "http://127.0.0.1:47632/mcp", "ftp://127.0.0.1/x"]) {
		await assert.rejects(desktop.fetch(address, { method: "POST", body: "{}" }), (err) => err instanceof ToolServerError && err.code === "refused", address);
	}
	assert.deepEqual(sent, ["http://127.0.0.1:8787/mcp", "http://192.168.1.20:8000/mcp"]);
});

test("initialize, the session id, tools/list and tools/call against a server on this computer", async () => {
	const row = add(`local:${json.port}/mcp`);
	const server = row.manifest.contributes.mcpServers?.[0];
	assert.ok(server);
	const before = await printed(json);
	const listed = await listToolServerTools(engineFetch, row.manifest.id, server);
	assert.deepEqual(
		listed.tools.map((tool) => tool.name),
		["echo", "add", "secret_note", "wait"],
	);
	assert.equal(listed.server.name, "action-editor-sample-tools");
	// The server refuses a request without the session id it handed out, so the list arriving shows the id was carried.
	await printed(json);
	const asked = json.lines.slice(before).map((line) => line.split(" ").slice(1).join(" "));
	assert.ok(asked[0].startsWith("POST /mcp initialize"), asked.join(" | "));
	assert.ok(asked.some((line) => line.startsWith("POST /mcp notifications/initialized")));
	assert.ok(asked.some((line) => line.startsWith("POST /mcp tools/list")));
	assert.ok(!asked.some((line) => line.includes("with no session")), "every later request carried the session id");

	const echoed = await callToolServerTool(engineFetch, row.manifest.id, server, { name: "echo", arguments: { text: "hello there" } });
	assert.equal(echoed.result.text, "hello there");
	assert.equal(echoed.result.isError, false);
	const sum = await callToolServerTool(engineFetch, row.manifest.id, server, { name: "add", arguments: { a: 2, b: 40 } });
	assert.deepEqual(sum.result.structured, { sum: 42 });
});

test("an answer that is an event stream is read the same way", async () => {
	const row = add(`http://127.0.0.1:${sse.port}/mcp`);
	const server = row.manifest.contributes.mcpServers?.[0];
	assert.ok(server);
	const listed = await listToolServerTools(engineFetch, row.manifest.id, server);
	assert.equal(listed.tools.length, 12);
	const echoed = await callToolServerTool(engineFetch, row.manifest.id, server, { name: "echo", arguments: { text: "over a stream" } });
	assert.equal(echoed.result.text, "over a stream");
});

test("the key is filled in by the engine for that server alone, and is in no log line, error or answer", async () => {
	const row = add(`localhost:${json.port}/mcp`, { needsKey: true, name: "Keyed sample" });
	const id = row.manifest.id;
	const server = row.manifest.contributes.mcpServers?.[0];
	assert.deepEqual(server, { url: `http://localhost:${json.port}/mcp`, secret: "key" });
	assert.deepEqual(row.manifest.secrets, [{ name: "key", label: "Key", sendTo: [`local:${json.port}`] }]);
	assert.ok(server);

	// No key entered yet: nothing is sent, and the sentence says what is missing.
	const sentBefore = await printed(json);
	await assert.rejects(listToolServerTools(engineFetch, id, server), (err) => err instanceof ToolServerError && /has not been entered/.test(err.message));
	assert.equal(await printed(json), sentBefore, "no request left without the key");

	secrets.set(`${id}:key`, KEY);
	const note = await callToolServerTool(engineFetch, id, server, { name: "secret_note", arguments: {} });
	assert.equal(note.result.isError, false);
	assert.match(note.result.text, /eagle lands at noon/);
	await printed(json);
	assert.ok(json.lines.slice(sentBefore).every((line) => line.endsWith("key=right")), "every request to that server carried the key");

	// A wrong key is the tool's own answer; the key itself is never in what comes back.
	secrets.set(`${id}:key`, `${KEY}-wrong`);
	const wrong = await callToolServerTool(engineFetch, id, server, { name: "secret_note", arguments: {} });
	assert.equal(wrong.result.isError, true);
	// A server that says the key back has it cut out of its answer.
	const echoed = await callToolServerTool(engineFetch, id, server, { name: "echo", arguments: { text: `you sent ${KEY}-wrong to me` } });
	assert.ok(!echoed.result.text.includes(KEY), echoed.result.text);
	secrets.set(`${id}:key`, KEY);

	// The same server added without a key: no Authorization header at all.
	const plain = add(`http://127.0.0.1:${json.port}/mcp`);
	const plainServer = plain.manifest.contributes.mcpServers?.[0];
	assert.ok(plainServer);
	const at = await printed(json);
	const none = await callToolServerTool(engineFetch, plain.manifest.id, plainServer, { name: "secret_note", arguments: {} });
	assert.equal(none.result.isError, true);
	await printed(json);
	assert.ok(json.lines.slice(at).every((line) => line.endsWith("key=none")));

	assert.ok(log.length > 0, "the engine wrote its first request to each place");
	assert.ok(log.some((line) => line.includes("{{secret:key}} filled in")));
	assert.ok(!log.join("\n").includes(KEY), "the key is in no log line");
});

test("what the app's own list does not allow is refused before anything is sent", async () => {
	const row = add(`local:${json.port}/mcp`);
	const id = row.manifest.id;
	const server = row.manifest.contributes.mcpServers?.[0];
	assert.ok(server);
	const at = await printed(json);
	// Switched off.
	row.enabled = false;
	await assert.rejects(listToolServerTools(engineFetch, id, server), (err) => err instanceof ToolServerError && err.code === "refused" && /That tool server is switched off/.test(err.message));
	row.enabled = true;
	// The address was taken back.
	row.grants = row.grants.filter((grant) => !grant.startsWith("network:"));
	await assert.rejects(listToolServerTools(engineFetch, id, server), (err) => err instanceof ToolServerError && /This tool server has no permission to send a request to 127\.0\.0\.1/.test(err.message));
	row.grants = [...row.manifest.permissions];
	// Not in the list at all.
	await assert.rejects(listToolServerTools(engineFetch, "toolserver.u0000000.nobody", server), (err) => err instanceof ToolServerError && /not installed/.test(err.message));
	// Another address than the one approved, under this entry's name.
	await assert.rejects(listToolServerTools(engineFetch, id, { url: `http://127.0.0.1:${sse.port}/mcp` }), (err) => err instanceof ToolServerError && err.code === "refused");
	assert.equal(await printed(json), at, "nothing reached the server");
});

test("a server that sends the app elsewhere is followed only to an approved address", async () => {
	const hops: string[] = [];
	const redirector = http.createServer((req, res) => {
		hops.push(`${req.method} ${req.url}`);
		res.writeHead(307, { location: req.url === "/out" ? "https://evil.example.com/mcp" : `http://127.0.0.1:${json.port}/mcp` });
		res.end();
	});
	await new Promise<void>((resolve) => redirector.listen(0, "127.0.0.1", resolve));
	const port = (redirector.address() as AddressInfo).port;
	try {
		for (const pathName of ["/mcp", "/out"]) {
			const row = add(`local:${port}${pathName}`);
			const server = row.manifest.contributes.mcpServers?.[0];
			assert.ok(server);
			const at = await printed(json);
			await assert.rejects(listToolServerTools(engineFetch, row.manifest.id, server), (err) => err instanceof ToolServerError && err.code === "refused" && /redirected there/.test(err.message));
			assert.equal(await printed(json), at, "the other server was not asked");
		}
	} finally {
		redirector.closeAllConnections();
		redirector.close();
	}
});

test("a server that is not there, slow, or not an MCP server gives a sentence and never a wait without end", async () => {
	// Nothing listens on the port a server just left.
	const gone = await startSample();
	const row = add(`local:${gone.port}/mcp`);
	const server = row.manifest.contributes.mcpServers?.[0];
	assert.ok(server);
	await listToolServerTools(engineFetch, row.manifest.id, server);
	await stop(gone);
	const started = Date.now();
	await assert.rejects(listToolServerTools(engineFetch, row.manifest.id, server), (err) => {
		assert.ok(err instanceof ToolServerError);
		assert.equal(toolServerFailureText(err, false), "The tool server could not be reached. Check that it is running and that its address is right.");
		return true;
	});
	assert.ok(Date.now() - started < 5_000);

	// A tool that takes longer than the limit.
	const live = add(`local:${json.port}/mcp`, { name: "Slow sample" });
	const liveServer = live.manifest.contributes.mcpServers?.[0];
	assert.ok(liveServer);
	const slowStart = Date.now();
	await assert.rejects(callToolServerTool(engineFetch, live.manifest.id, liveServer, { name: "wait", arguments: { seconds: 20 } }, 800), (err) => {
		assert.ok(err instanceof ToolServerError);
		assert.equal(err.message, "The tool server took too long to answer.");
		return true;
	});
	assert.ok(Date.now() - slowStart < 4_000, "the wait ended at the limit, not at the tool's 20 seconds");

	// An address that answers, but not as an MCP server.
	const web = http.createServer((_req, res) => {
		res.writeHead(404, { "content-type": "text/html" });
		res.end("<h1>Not found</h1>");
	});
	await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
	try {
		const page = add(`local:${(web.address() as AddressInfo).port}/mcp`);
		const pageServer = page.manifest.contributes.mcpServers?.[0];
		assert.ok(pageServer);
		await assert.rejects(listToolServerTools(engineFetch, page.manifest.id, pageServer), (err) => err instanceof ToolServerError && /No MCP server answered at that address/.test(err.message));
	} finally {
		web.closeAllConnections();
		web.close();
	}

	// A server that wants a sign-in: said in words, with what to do.
	assert.match(toolServerFailureText(new ToolServerError("unauthorized", "x"), true), /did not accept the key/);
	assert.match(toolServerFailureText(new ToolServerError("unauthorized", "x"), false), /asks for a sign-in/);
	assert.equal(toolServerFailureText(new Error("boom"), false), "The tool server did not answer the way an MCP server does.");
});

test("the book: off, waiting for its key, connecting, ready, failed, and back", async () => {
	const changes = { count: 0 };
	const servers = book(changes);
	assert.equal(servers.state("com.example.not-a-server"), undefined);

	const row = add(`local:${sse.port}/mcp`, { needsKey: true, name: "Booked" });
	const id = row.manifest.id;
	row.enabled = false;
	assert.equal(servers.state(id)?.state, "off");
	assert.deepEqual(await servers.call(id, "echo", { text: "x" }), { ok: false, error: "That tool server is switched off." });

	row.enabled = true;
	assert.equal(servers.state(id)?.state, "needs-key");
	await servers.refresh(id);
	assert.equal(servers.state(id)?.state, "needs-key");
	const noKey = await servers.call(id, "echo", { text: "x" });
	assert.ok(!noKey.ok && /key has not been entered/.test(noKey.error));

	secrets.set(`${id}:key`, KEY);
	assert.equal(servers.state(id)?.state, "connecting");
	const refreshing = servers.refresh(id);
	assert.equal(servers.state(id)?.state, "connecting");
	await refreshing;
	const ready = servers.state(id);
	assert.equal(ready?.state, "ready");
	assert.equal(ready?.total, 12);
	assert.equal(ready?.tools.length, 12);
	assert.equal(ready?.serverName, "action-editor-sample-tools");
	assert.ok(changes.count >= 2, "the page was told when it started and when it finished");
	// A schema too large to be a tool's is not passed to the page.
	assert.equal(ready?.tools.find((tool) => tool.name === "by_reference")?.inputSchema !== null, true);

	const note = await servers.call(id, "secret_note", {});
	assert.ok(note.ok && /eagle lands at noon/.test(note.result.text));
	// Only a tool it listed, with arguments that are an object of a size a tool takes.
	assert.deepEqual(await servers.call(id, "format_disk", {}), { ok: false, error: "The tool server did not list a tool of that name." });
	assert.deepEqual(await servers.call(id, 7, {}), { ok: false, error: "The tool server did not list a tool of that name." });
	assert.deepEqual(await servers.call(id, "echo", ["x"]), { ok: false, error: "A tool's arguments are an object of named values." });
	assert.deepEqual(await servers.call(id, "echo", { text: "x".repeat(70_000) }), { ok: false, error: "The arguments are too large." });

	// The permission to add tools taken back: nothing is called, whatever the page asks.
	row.grants = row.grants.filter((grant) => grant !== "director.tools");
	assert.equal(servers.state(id)?.state, "failed");
	const revoked = await servers.call(id, "echo", { text: "x" });
	assert.ok(!revoked.ok && /not allowed to add tools/.test(revoked.error));
	row.grants = [...row.manifest.permissions];

	// Switched off and on again: what it listed is forgotten until it is asked again.
	servers.forget(id);
	assert.equal(servers.state(id)?.state, "connecting");
	const cold = await servers.call(id, "echo", { text: "x" });
	assert.ok(!cold.ok && /not connected/.test(cold.error));
});

test("the book: a server that goes away mid-use says so in a sentence, and Reload brings it back", async () => {
	const sample = await startSample();
	const servers = book(undefined, { listMs: 3_000, callMs: 3_000 });
	const row = add(`local:${sample.port}/mcp`, { name: "Comes and goes" });
	const id = row.manifest.id;
	await servers.refresh(id);
	assert.equal(servers.state(id)?.state, "ready");
	await stop(sample);

	const started = Date.now();
	const down = await servers.call(id, "echo", { text: "anyone?" });
	assert.deepEqual(down, { ok: false, error: "The tool server could not be reached. Check that it is running and that its address is right." });
	assert.ok(Date.now() - started < 3_500);
	// Its tools stay listed with the reason beside them; a Reload that fails empties them.
	assert.equal(servers.state(id)?.state, "ready");
	assert.match(servers.state(id)?.error ?? "", /could not be reached/);
	await servers.refresh(id);
	assert.equal(servers.state(id)?.state, "failed");
	assert.deepEqual(servers.state(id)?.tools, []);
	assert.match(servers.state(id)?.error ?? "", /could not be reached/);

	// The same port again: Reload lists its tools once more.
	const back = spawn(process.execPath, [SERVER, "--port", String(sample.port), "--key", KEY], { stdio: "ignore" });
	try {
		for (let i = 0; i < 40 && servers.state(id)?.state !== "ready"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			await servers.refresh(id);
		}
		assert.equal(servers.state(id)?.state, "ready");
		assert.equal(servers.state(id)?.error, null);
		const again = await servers.call(id, "echo", { text: "back" });
		assert.ok(again.ok && again.result.text === "back");
	} finally {
		back.kill();
	}
});

test("the book: a server that is down at start is asked again by itself, and comes back without Reload", async () => {
	// A port nothing listens on yet: take one, then let it go.
	const probe = http.createServer();
	await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
	const port = (probe.address() as AddressInfo).port;
	await new Promise<void>((resolve) => probe.close(() => resolve()));

	const changes = { count: 0 };
	const servers = book(changes, { listMs: 2_000, callMs: 2_000, retryMs: [150, 300] });
	const row = add(`local:${port}/mcp`, { name: "Late riser" });
	const id = row.manifest.id;
	await servers.refresh(id);
	assert.equal(servers.state(id)?.state, "failed");
	assert.match(servers.state(id)?.error ?? "", /could not be reached/);
	// A call made while it is down fails at once, with the sentence that says why.
	const down = await servers.call(id, "echo", { text: "x" });
	assert.ok(!down.ok && /could not be reached/.test(down.error));

	// Asked again while it is still down: it stays "Not connected" with its reason, never "Connecting…".
	const seen = new Set<string>();
	const watch = setInterval(() => seen.add(servers.state(id)?.state ?? "gone"), 20);
	await new Promise((resolve) => setTimeout(resolve, 700));
	assert.deepEqual([...seen], ["failed"]);

	const back = spawn(process.execPath, [SERVER, "--port", String(port), "--key", KEY], { stdio: "ignore" });
	try {
		for (let i = 0; i < 80 && servers.state(id)?.state !== "ready"; i++) await new Promise((resolve) => setTimeout(resolve, 100));
		clearInterval(watch);
		assert.equal(servers.state(id)?.state, "ready", "no refresh was called: the book asked again by itself");
		assert.equal(servers.state(id)?.error, null);
		const again = await servers.call(id, "echo", { text: "up" });
		assert.ok(again.ok && again.result.text === "up");
		// Connected: nothing is left waiting to ask again.
		const told = changes.count;
		await new Promise((resolve) => setTimeout(resolve, 700));
		assert.equal(changes.count, told);
	} finally {
		clearInterval(watch);
		back.kill();
	}

	// Switched off while it waits: the wait ends with it.
	const gone = add(`local:${port + 1}/mcp`, { name: "Never there" });
	await servers.refresh(gone.manifest.id);
	assert.equal(servers.state(gone.manifest.id)?.state, "failed");
	gone.enabled = false;
	servers.forget(gone.manifest.id);
	const quiet = changes.count;
	await new Promise((resolve) => setTimeout(resolve, 500));
	assert.equal(changes.count, quiet);
	servers.stop();
});

test("a manifest a plugin author wrote for a tool server is asked the same way", async () => {
	const parsed = parsePluginManifest({
		id: "com.example.two-servers",
		name: "Two servers",
		version: "1.0.0",
		apiVersion: 1,
		author: "Example Co",
		permissions: [`network:local:${json.port}`, `network:local:${sse.port}`, "director.tools"],
		contributes: { mcpServers: [{ url: `http://127.0.0.1:${json.port}/mcp` }, { url: `http://127.0.0.1:${sse.port}/mcp` }] },
	});
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	rows.set(parsed.manifest.id, { manifest: parsed.manifest, enabled: true, grants: [...parsed.manifest.permissions] });
	const servers = book();
	await servers.refresh(parsed.manifest.id);
	const state = servers.state(parsed.manifest.id);
	assert.equal(state?.state, "ready");
	assert.equal(state?.total, 16);
	// A tool only the second server has is called on the second.
	const extra = await servers.call(parsed.manifest.id, "extra_3", {});
	assert.ok(extra.ok && extra.result.text === "This is extra tool number 3.");
});
