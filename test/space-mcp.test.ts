// The Space's own MCP endpoint (workers/browser-editor-space/node-direct/panel/mcp.ts + mcp-keys.ts): keys made by the
// owner, signed with the Space's secret, refused when revoked or when the list is not known yet; JSON-RPC initialize,
// tools/list (one tool per page form), tools/call that starts a job and waits, job_status, files by key, and links into
// the Space's own network refused. The panel behind it is faked.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { privateAddress, SpaceMcp, type McpHost } from "../workers/browser-editor-space/node-direct/panel/mcp";
import { McpKeys } from "../workers/browser-editor-space/node-direct/panel/mcp-keys";
import type { PanelRun } from "../workers/browser-editor-space/node-direct/panel/panel";

const ENV = { SPACE_SIGNING_SECRET: "space-secret" };
const dirOf = () => fs.mkdtempSync(path.join(os.tmpdir(), "mcpk-"));

function memStore() {
	const files = new Map<string, unknown>();
	return {
		files,
		loadJson: async <T>(n: string) => (files.has(n) ? (structuredClone(files.get(n)) as T) : null),
		saveJson: async (n: string, d: unknown) => void files.set(n, structuredClone(d)),
	};
}

test("keys: made, checked, revoked; another Space's secret does not fit", async () => {
	const keys = new McpKeys(dirOf(), ENV, () => {});
	const { key, info } = await keys.create("Claude");
	assert.match(key, /^aemcp_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/);
	assert.deepEqual(keys.check(key), { ok: true, id: info.id });
	assert.equal(keys.check(`${key.slice(0, -2)}xx`).ok, false);
	assert.equal(keys.check("hf_abc").ok, false);
	assert.equal(keys.check(undefined).ok, false);
	const other = new McpKeys(dirOf(), { SPACE_SIGNING_SECRET: "other" }, () => {});
	await other.create("x");
	assert.equal(other.check(key).ok, false, "a copy of the Space makes its own keys");
	assert.equal(await keys.revoke(info.id), true);
	const after = keys.check(key);
	assert.equal(after.ok, false);
	assert.match(after.ok ? "" : after.reason, /revoked/);
});

test("keys after a restart: refused until the list is back from the bucket; revocations hold", async () => {
	const store = memStore();
	const first = new McpKeys(dirOf(), ENV, () => {});
	await first.keepIn(store);
	const a = await first.create("a");
	const b = await first.create("b");
	await first.revoke(b.info.id);
	// The Space restarts: a fresh disk.
	const again = new McpKeys(dirOf(), ENV, () => {});
	const early = again.check(a.key);
	assert.equal(early.ok, false);
	assert.match(early.ok ? "" : early.reason, /opens the Space's page once/);
	await again.keepIn(store);
	assert.equal(again.check(a.key).ok, true);
	assert.equal(again.check(b.key).ok, false, "a revoked key stays revoked");
	// No bucket at all: the owner's visit settles on an empty list, so old keys end.
	const bare = new McpKeys(dirOf(), ENV, () => {});
	bare.settleWithoutStore();
	const r = bare.check(a.key);
	assert.match(r.ok ? "" : r.reason, /revoked/);
	// The same disk (the process restarted, not the Space) keeps them.
	const dir = dirOf();
	const k1 = new McpKeys(dir, ENV, () => {});
	const made = await k1.create("same disk");
	assert.equal(new McpKeys(dir, ENV, () => {}).check(made.key).ok, true);
});

test("private addresses are refused for file links", () => {
	for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.equal(privateAddress(a), true, a);
	for (const a of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(privateAddress(a), false, a);
});

async function serve(keys: McpKeys) {
	const runs: PanelRun[] = [];
	const started: { recipe: string; values: Record<string, unknown>; files: Record<string, string | undefined> }[] = [];
	const added: { name: string; size: number }[] = [];
	let base = "";
	const host: McpHost = {
		get publicUrl() {
			return base;
		},
		startRun(recipe, values, files) {
			if (recipe === "translate" && !values.text) return { error: "Text is needed." };
			started.push({ recipe, values, files });
			const run: PanelRun = { id: `01JOB${runs.length}`.padEnd(26, "0"), recipe, title: recipe, state: "running", step: 0, steps: 1, label: "Working", progress: 0.5, createdAt: Date.now(), files: [] };
			runs.unshift(run);
			// translate finishes at once; the others keep running (job_status picks them up).
			if (recipe === "translate") Object.assign(run, { state: "done", progress: 1, label: "Done", text: "Hola", files: [{ name: "out.txt", sha: "a".repeat(64), size: 4, mime: "text/plain" }] });
			return { id: run.id };
		},
		findRun: (id) => runs.find((r) => r.id === id),
		recentRuns: () => runs,
		cancelRun: (id) => {
			const r = runs.find((x) => x.id === id);
			if (!r) return false;
			r.state = "cancelled";
			return true;
		},
		addFile: async (name, mime, bytes) => {
			added.push({ name, size: bytes.length });
			return { sha: "b".repeat(64), name, size: bytes.length, mime };
		},
		sendFile: async (res, sha) => {
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(`file ${sha.slice(0, 4)}`);
			return true;
		},
		log: () => {},
	};
	const mcp = new SpaceMcp(host, keys);
	const server = http.createServer(async (req, res) => {
		if (!(await mcp.handle(req, res, new URL(req.url ?? "/", base)))) {
			res.writeHead(404);
			res.end();
		}
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	return { base, runs, started, added, close: () => server.close() };
}

test("MCP over HTTP: initialize, tools, a job that finishes, one that needs job_status, files, bad keys", async () => {
	const keys = new McpKeys(dirOf(), ENV, () => {});
	const { key } = await keys.create("test");
	const s = await serve(keys);
	const rpc = async (body: unknown, where = `/mcp/${key}`, headers: Record<string, string> = {}) => {
		const r = await fetch(`${s.base}${where}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
		// biome-ignore lint/suspicious/noExplicitAny: the test reads loose JSON-RPC answers
		return { status: r.status, body: r.status === 202 ? null : ((await r.json()) as Record<string, any>) };
	};
	try {
		const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
		assert.equal(init.status, 200);
		assert.equal(init.body?.result.protocolVersion, "2025-06-18");
		assert.ok(init.body?.result.capabilities.tools);
		assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
		// The same with the key as a header.
		assert.equal((await rpc({ jsonrpc: "2.0", id: 2, method: "ping" }, "/mcp", { authorization: `Bearer ${key}` })).body?.result && true, true);

		const list = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
		const names = list.body?.result.tools.map((t: { name: string }) => t.name);
		assert.deepEqual(names, ["narrate", "captions_from_audio", "translate", "export_deck", "make_gif", "ask_director", "job_status", "list_jobs", "cancel_job"]);
		const narrate = list.body?.result.tools[0];
		assert.deepEqual(narrate.inputSchema.required, ["script"]);
		assert.ok(narrate.inputSchema.properties.voice.enum.includes("af_heart"));
		const captions = list.body?.result.tools[1];
		assert.ok(captions.inputSchema.properties.file_url && captions.inputSchema.properties.file_base64 && !captions.inputSchema.properties.file);

		const tr = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "translate", arguments: { text: "Hello", target: "es" } } });
		const done = tr.body?.result.structuredContent;
		assert.equal(done.state, "done");
		assert.equal(done.text, "Hola");
		assert.match(done.files[0].url, new RegExp(`/mcp/${key}/file/a{64}/out.txt$`));
		const dl = await fetch(done.files[0].url);
		assert.equal(await dl.text(), "file aaaa");
		assert.equal((await fetch(`${s.base}/mcp/${key}/file/${"c".repeat(64)}`)).status, 404, "only files of the Space's own jobs");

		// A file of the Space's own job, passed back in: used directly, not downloaded.
		const chained = rpc({ jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: "make_gif", arguments: { file_url: done.files[0].url } } });
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(s.started.at(-1)?.recipe, "gif");
		assert.equal(s.started.at(-1)?.files.file, "a".repeat(64));
		assert.equal(s.added.length, 0, "nothing was fetched");
		Object.assign(s.runs[0], { state: "done" });
		await chained;

		const bad = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "translate", arguments: {} } });
		assert.equal(bad.body?.result.isError, true);
		assert.match(bad.body?.result.content[0].text, /Text is needed/);

		// A small file as base64, and a job that is still running after the wait.
		const cap = rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "captions_from_audio", arguments: { file_base64: Buffer.from("RIFF....").toString("base64"), file_name: "a.wav" } } });
		await new Promise((r) => setTimeout(r, 300));
		assert.deepEqual(s.added, [{ name: "a.wav", size: 8 }]);
		assert.equal(s.started.at(-1)?.files.file, "b".repeat(64));
		const running = s.runs[0];
		setTimeout(() => Object.assign(running, { state: "done", progress: 1 }), 1500);
		const capDone = (await cap).body?.result.structuredContent;
		assert.equal(capDone.state, "done");

		const st = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "job_status", arguments: { job_id: running.id, wait_seconds: 0 } } });
		assert.equal(st.body?.result.structuredContent.state, "done");
		const jobs = await rpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "list_jobs", arguments: {} } });
		assert.equal(jobs.body?.result.structuredContent.jobs.length, 3);
		const local = await rpc({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "captions_from_audio", arguments: { file_url: "https://127.0.0.1/x.mp4" } } });
		assert.match(local.body?.result.content[0].text, /private network/);
		const http1 = await rpc({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "make_gif", arguments: { file_url: "http://example.com/x.mp4" } } });
		assert.match(http1.body?.result.content[0].text, /Only https/);

		// Keys: none, wrong, revoked.
		assert.equal((await rpc({ jsonrpc: "2.0", id: 11, method: "ping" }, "/mcp")).status, 401);
		assert.equal((await rpc({ jsonrpc: "2.0", id: 12, method: "ping" }, "/mcp/aemcp_0000000000000000_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx")).status, 401);
		await keys.revoke(keys.list()[0].id);
		const gone = await rpc({ jsonrpc: "2.0", id: 13, method: "ping" });
		assert.equal(gone.status, 401);
		assert.match(gone.body?.error.message, /revoked/);
		assert.equal((await fetch(done.files[0].url)).status, 401, "file links end with the key");
	} finally {
		s.close();
	}
});
