#!/usr/bin/env node
/**
 * mcptool.mjs — Call a site's MCP tool directly (no cached tool list in
 * between). It works against any site that runs this app: yours, or the one
 * you are developing against.
 *
 *   node scripts/mcptool.mjs <tool> '<json-args>'
 *   node scripts/mcptool.mjs --list
 *   node scripts/mcptool.mjs --list-resources
 *   node scripts/mcptool.mjs --read-resource action-editor://skills/overview
 *   node scripts/mcptool.mjs --site https://your-site.example --list
 *
 * Which site (first one set wins):
 *   --site <address>   the site's address, any page of it
 *   MCP_URL            the full endpoint, https://<your site>/api/mcp
 *   MCP_SITE           the site's address
 *   AE_DEV_SITE        the site local development already points at
 * A site address is looked up in the site's own /.well-known/action-editor,
 * which names the address its API answers on, so a bare domain that redirects
 * to www still works.
 *
 * Which key: MCP_KEY, an API key made on that site under API Keys & MCP
 * Access. Listing and reading resources need none.
 *
 * MCP_URL, MCP_SITE, AE_DEV_SITE and MCP_KEY are read from the environment,
 * then from .env.local at the repo root. Nothing is built in: with no site or
 * no key the script says what to set and stops. Keep keys out of commits.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NAMES = ["MCP_URL", "MCP_SITE", "AE_DEV_SITE", "MCP_KEY"];

/** The four settings: the environment first, then .env.local. */
function settings() {
	const out = {};
	let file = "";
	try {
		file = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".env.local"), "utf8");
	} catch {
		// No .env.local: the environment alone.
	}
	for (const line of file.split("\n")) {
		const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
		if (m && NAMES.includes(m[1])) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
	}
	for (const name of NAMES) if ((process.env[name] ?? "").trim()) out[name] = process.env[name].trim();
	return out;
}

function stop(message) {
	console.error(message);
	process.exit(2);
}

const argv = process.argv.slice(2);
let siteFlag = "";
const at = argv.indexOf("--site");
if (at >= 0) {
	siteFlag = argv[at + 1] ?? "";
	if (!siteFlag || siteFlag.startsWith("--")) stop("--site needs the site's address, like --site https://your-site.example");
	argv.splice(at, 2);
}
const SET = settings();
const KEY = SET.MCP_KEY ?? "";

/** The endpoint of a site address: where its own manifest says the API answers, else the address itself. */
async function endpointOf(address) {
	let origin;
	try {
		origin = new URL(/^https?:\/\//i.test(address) ? address : `https://${address}`).origin;
	} catch {
		stop(`"${address}" is not a site address. Use one like https://your-site.example`);
	}
	try {
		const res = await fetch(`${origin}/.well-known/action-editor`, { signal: AbortSignal.timeout(15000) });
		const api = res.ok ? (await res.json())?.api : null;
		if (typeof api === "string" && /^https?:\/\//i.test(api)) return `${new URL(api).origin}/api/mcp`;
	} catch {
		// No manifest, or the site did not answer: the call below reports it.
	}
	return `${origin}/api/mcp`;
}

const site = siteFlag || (SET.MCP_URL ? "" : SET.MCP_SITE || SET.AE_DEV_SITE || "");
if (!site && !SET.MCP_URL) {
	stop(
		"No site to call. Pass --site https://<your site>, or set MCP_SITE (or MCP_URL=https://<your site>/api/mcp) in the environment or .env.local.",
	);
}
const URL_ = site ? await endpointOf(site) : SET.MCP_URL;

async function rpc(method, params, { auth = true } = {}) {
	if (auth && !KEY) {
		stop(`No key for ${URL_}. Make one on that site under API Keys & MCP Access and set MCP_KEY in the environment or .env.local.`);
	}
	const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
	if (auth) headers.Authorization = `Bearer ${KEY}`;
	let res;
	try {
		res = await fetch(URL_, {
		method: "POST",
		headers,
			body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
		});
	} catch (err) {
		stop(`${URL_} did not answer (${err?.cause?.code ?? err?.message ?? err}). Check the site's address.`);
	}
	const text = await res.text();
	try {
		return JSON.parse(text);
	} catch {
		// A stream answer carries the JSON on its data line.
		const data = text.match(/^data: (.+)$/m);
		if (data) {
			try {
				return JSON.parse(data[1]);
			} catch {
				// Falls through to the raw answer.
			}
		}
		return { httpStatus: res.status, raw: text };
	}
}

function unwrap(resp) {
	// tools/call wraps the tool result in content[0].text (JSON string) +
	// structuredContent. Prefer structuredContent, fall back to parsed text.
	const r = resp?.result;
	if (!r) return resp;
	if (r.structuredContent) return r.structuredContent;
	const t = r.content?.[0]?.text;
	if (typeof t === "string") {
		try {
			return JSON.parse(t);
		} catch {
			return { text: t, isError: r.isError };
		}
	}
	return r;
}

const [tool, argsJson] = argv;

if (tool === "--list") {
	const resp = await rpc("tools/list", {});
	if (!resp.result?.tools) {
		// A refused key or a site that is not this app: say what came back.
		console.error(JSON.stringify(resp.error ?? resp, null, 2));
		process.exit(1);
	}
	console.log(
		JSON.stringify(
			(resp.result?.tools ?? []).map((t) => t.name),
			null,
			2,
		),
	);
	process.exit(0);
}

if (tool === "--list-resources") {
	const resp = await rpc("resources/list", {}, { auth: false });
	console.log(JSON.stringify(resp.result?.resources ?? resp, null, 2));
	process.exit(0);
}

if (tool === "--read-resource") {
	const uri = argsJson;
	if (!uri) {
		console.error("usage: mcptool.mjs --read-resource <uri>");
		process.exit(1);
	}
	const resp = await rpc("resources/read", { uri }, { auth: false });
	const text = resp.result?.contents?.[0]?.text;
	if (typeof text === "string") {
		console.log(text);
	} else {
		console.log(JSON.stringify(resp, null, 2));
	}
	process.exit(resp.error ? 1 : 0);
}

if (!tool) {
	console.error(
		"usage: mcptool.mjs [--site <address>] <tool> '<json-args>'  |  --list  |  --list-resources  |  --read-resource <uri>",
	);
	process.exit(1);
}

const args = argsJson ? JSON.parse(argsJson) : {};
const resp = await rpc("tools/call", { name: tool, arguments: args });
console.log(JSON.stringify(unwrap(resp), null, 2));
