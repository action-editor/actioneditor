/**
 * The page's side of the calls that reach outside the editor: `fetch`,
 * `secrets.*`, `exports.onSend` and `media.add({ url })`
 * (packages/actioneditor-editor/services/plugins/network.ts,
 * handlers-network.ts, export-destinations.ts), and the script plugins load
 * (public/sdk/v1.js) run against the real line.
 *
 * What a plugin may reach is not decided here; test/plugin-fetch.test.ts and
 * test/plugin-fetch-engine.test.ts hold that.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PLUGIN_FETCH_LIMITS } from "../lib/desktop/plugin-fetch";
import { parsePluginManifestText } from "../lib/desktop/plugin-manifest";
import { pluginCallSpec } from "../packages/actioneditor-editor/services/plugins/call-table";
import { dropPluginExportDestinations, getPluginExportDestinations, subscribePluginExportDestinations } from "../packages/actioneditor-editor/services/plugins/export-destinations";
import type { PluginHandlerContext } from "../packages/actioneditor-editor/services/plugins/handlers";
import { makeNetworkCalls } from "../packages/actioneditor-editor/services/plugins/handlers-network";
import { PluginCallFailure, PluginLine } from "../packages/actioneditor-editor/services/plugins/line";
import { PluginMediaHandles } from "../packages/actioneditor-editor/services/plugins/media";
import {
	exportDestinationParam,
	exportFileFor,
	exportSendAnswer,
	fetchParams,
	isPluginHandle,
	PLUGIN_EXPORT_SEND_MS,
	PLUGIN_FETCH_INLINE_MAX,
	secretNameParam,
} from "../packages/actioneditor-editor/services/plugins/network";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SDK = fs.readFileSync(path.join(ROOT, "public/sdk/v1.js"), "utf8");
const SAMPLE = path.join(ROOT, "desktop/examples/webhook-export");

const failsWith = (code: string, pattern?: RegExp) => (err: unknown) => err instanceof PluginCallFailure && err.code === code && (!pattern || pattern.test(err.message));

// ---------------------------------------------------------------- the checks

test("fetch: an address, a method, headers a plugin may set, and one body", () => {
	assert.deepEqual({ ...fetchParams({ url: "https://hooks.example.com/a" }), headers: {} }, { url: "https://hooks.example.com/a", method: "GET", headers: {}, body: null });
	const post = fetchParams({ url: "https://hooks.example.com/a", method: "post", headers: { Authorization: "Bearer {{secret:token}}" }, body: { text: "hi" } });
	assert.equal(post.method, "POST");
	assert.equal(post.headers.authorization, "Bearer {{secret:token}}");
	assert.deepEqual(post.body, { kind: "text", text: "hi" });
	const blob = new Blob(["abc"]);
	assert.deepEqual(fetchParams({ url: "https://h.example/", method: "PUT", body: { blob } }).body, { kind: "blob", blob });
	assert.deepEqual(fetchParams({ url: "https://h.example/", method: "PUT", body: { handle: "h3_k2j4abc" } }).body, { kind: "handle", handle: "h3_k2j4abc" });
	// What the SDK sends for the forms not used.
	assert.deepEqual(fetchParams({ url: "https://h.example/", method: "POST", body: { text: "x", blob: undefined, handle: undefined } }).body, { kind: "text", text: "x" });

	const bad: unknown[] = [
		null,
		{},
		{ url: 5 },
		{ url: `https://h.example/${"a".repeat(3000)}` },
		{ url: "https://h.example/", method: "CONNECT" },
		{ url: "https://h.example/", method: 7 },
		{ url: "https://h.example/", headers: { cookie: "a=b" } },
		{ url: "https://h.example/", headers: { host: "other.example" } },
		{ url: "https://h.example/", headers: { "x-a": "a\r\nb" } },
		{ url: "https://h.example/", body: { text: "x" } },
		{ url: "https://h.example/", method: "HEAD", body: { text: "x" } },
		{ url: "https://h.example/", method: "POST", body: "x" },
		{ url: "https://h.example/", method: "POST", body: {} },
		{ url: "https://h.example/", method: "POST", body: { text: "x", blob } },
		{ url: "https://h.example/", method: "POST", body: { text: 5 } },
		{ url: "https://h.example/", method: "POST", body: { blob: "bytes" } },
		{ url: "https://h.example/", method: "POST", body: { blob: new ArrayBuffer(4) } },
		// A handle is the short name the editor gave, never a path or an address.
		{ url: "https://h.example/", method: "POST", body: { handle: "/Users/me/export.mp4" } },
		{ url: "https://h.example/", method: "POST", body: { handle: "file:///etc/passwd" } },
		{ url: "https://h.example/", method: "POST", body: { handle: "0123456789abcdef0123456789abcdef" } },
	];
	for (const params of bad) assert.throws(() => fetchParams(params), failsWith("failed"), JSON.stringify(params)?.slice(0, 100));
});

test("a handle is what the editor's own table makes", () => {
	const handles = new PluginMediaHandles<Blob>();
	const handle = handles.give(new Blob(["x"]));
	assert.equal(isPluginHandle(handle), true);
	for (const not of ["", "h1", "h1_", "H1_abc", "h1_ABC", "h1_abc/..", "../h1_abc", 5, null, undefined]) assert.equal(isPluginHandle(not), false, String(not));
});

test("secrets: only a name the plugin's manifest declares", () => {
	const declared = [{ name: "token" }, { name: "api_key" }];
	assert.equal(secretNameParam({ name: "token" }, declared), "token");
	for (const params of [null, {}, { name: 5 }, { name: "" }, { name: "other" }, { name: "to ken" }, { name: "__proto__x".repeat(5) }, { name: "token\n" }]) {
		assert.throws(() => secretNameParam(params, declared), failsWith("failed"), JSON.stringify(params));
	}
	assert.throws(() => secretNameParam({ name: "token" }, []), failsWith("failed", /declares no secret/));
});

test("exports.onSend: only a destination the manifest declares, and what its function answered", () => {
	const declared = [{ id: "webhook", label: "Send to my webhook" }];
	assert.deepEqual(exportDestinationParam({ id: "webhook" }, declared), { id: "webhook", label: "Send to my webhook" });
	for (const params of [null, {}, { id: 5 }, { id: "other" }]) assert.throws(() => exportDestinationParam(params, declared), failsWith("failed", /exportDestinations/));

	assert.deepEqual(exportSendAnswer({ ok: true }), { ok: true });
	assert.deepEqual(exportSendAnswer({ ok: true, error: "ignored" }), { ok: true });
	assert.deepEqual(exportSendAnswer({ ok: false, error: " The receiver answered 500. " }), { ok: false, error: "The receiver answered 500." });
	assert.deepEqual(exportSendAnswer({ ok: false }), { ok: false, error: null });
	// Anything else is no answer: never "sent".
	for (const answer of [null, undefined, true, "ok", 1, [], {}, { ok: "true" }, { ok: 1 }]) assert.deepEqual(exportSendAnswer(answer), { ok: false, error: null }, JSON.stringify(answer));
	const long = exportSendAnswer({ ok: false, error: "x".repeat(5000) });
	assert.ok(!long.ok && (long.error ?? "").length < 320);
});

test("what a Send to… row hands over is a handle and three facts, never the file", () => {
	const blob = new Blob([new Uint8Array(2048)], { type: "video/mp4" });
	assert.deepEqual(exportFileFor("h1_abc", blob, "My video.mp4"), { handle: "h1_abc", name: "My video.mp4", size: 2048, type: "video/mp4" });
	assert.deepEqual(exportFileFor("h1_abc", new Blob(["x"]), "a/b\\c\n.mp4"), { handle: "h1_abc", name: "a_b_c_.mp4", size: 1, type: "application/octet-stream" });
	assert.equal(exportFileFor("h1_abc", blob, "").name, "export");
});

test("the rows of the call table: fetch and media.add wait as long as a file takes, and a Blob body is a reference", () => {
	const fetchRow = pluginCallSpec("fetch") as { permission: string; timeoutMs?: number; blobs?: boolean };
	assert.equal(fetchRow.permission, "network");
	assert.equal(fetchRow.blobs, true);
	// The app stops a request itself; the line's timer is only behind it.
	assert.ok((fetchRow.timeoutMs ?? 0) > PLUGIN_FETCH_LIMITS.streamTotalMs);
	assert.ok(((pluginCallSpec("media.add") as { timeoutMs?: number }).timeoutMs ?? 0) > PLUGIN_FETCH_LIMITS.streamTotalMs);
	assert.ok(PLUGIN_EXPORT_SEND_MS > PLUGIN_FETCH_LIMITS.streamTotalMs);
	assert.equal(pluginCallSpec("secrets.has").permission, "secrets");
	assert.equal(pluginCallSpec("exports.onSend").permission, "export.receive");
	// A body small enough to go inside one call is well under what the app takes inline.
	assert.ok(PLUGIN_FETCH_INLINE_MAX <= PLUGIN_FETCH_LIMITS.maxInlineBodyBytes);
});

// ---------------------------------------------------------------- the handlers, with a stand-in app

interface AppCall {
	name: string;
	args: unknown[];
}

function fakeApp(options: { grants?: string[]; chunk?: number } = {}) {
	const calls: AppCall[] = [];
	const files = new Map<string, { size: number; chunks: Uint8Array[] }>();
	const downloads = new Map<string, Uint8Array>();
	const state = { grants: options.grants ?? ["network:local:8787", "secrets", "export.receive", "media.import"], secret: false, askAnswer: "save" as "save" | "cancel" | "error", fetchAnswer: null as unknown };
	const requests: Array<{ event: string; params: unknown; timeoutMs: number }> = [];
	let requestAnswer: (params: unknown) => unknown = () => ({ ok: true });
	const logs: string[] = [];
	const cleanups: Array<() => void> = [];
	const note = (name: string, ...args: unknown[]) => void calls.push({ name, args });
	const plugins = {
		fetch: async (id: string, request: { url: string; body?: { kind: string; file?: string; bytes?: ArrayBuffer; text?: string } }) => {
			note("fetch", id, request);
			if (state.fetchAnswer) return state.fetchAnswer;
			if (request.url.includes("refused")) return { ok: false, code: "refused", error: "This plugin has no permission to send a request to refused.example." };
			const sent = request.body?.kind === "file" ? (files.get(request.body.file ?? "")?.chunks.reduce((n, c) => n + c.byteLength, 0) ?? -1) : request.body?.kind === "bytes" ? (request.body.bytes?.byteLength ?? 0) : (request.body?.text?.length ?? 0);
			if (request.body?.kind === "file") files.delete(request.body.file ?? "");
			return { ok: true, status: 201, statusText: "Created", url: request.url, redirected: false, headers: { "content-type": "application/json" }, body: new TextEncoder().encode(JSON.stringify({ size: sent })) };
		},
		download: async (id: string, request: { url: string }) => {
			note("download", id, request);
			if (request.url.includes("refused")) return { ok: false, code: "refused", error: "This plugin has no permission to send a request to refused.example." };
			const bytes = new Uint8Array(10_000).map((_, i) => i % 200);
			downloads.set("d".repeat(32), bytes);
			return { ok: true, file: "d".repeat(32), size: bytes.length, type: "image/png; charset=binary" };
		},
		fileOpen: async (id: string, info: { size: number }) => {
			note("fileOpen", id, info);
			const file = String(files.size + 1).padStart(32, "a");
			files.set(file, { size: info.size, chunks: [] });
			return { ok: true, file };
		},
		fileWrite: async (id: string, file: string, chunk: ArrayBuffer) => {
			note("fileWrite", id, file, chunk.byteLength);
			files.get(file)?.chunks.push(new Uint8Array(chunk));
			return { ok: true };
		},
		fileRead: async (id: string, file: string, offset: number, length: number) => {
			note("fileRead", id, file, offset, length);
			const bytes = downloads.get(file);
			return bytes ? { ok: true, bytes: bytes.slice(offset, offset + length) } : { ok: false, code: "failed", error: "That is not a file the app holds for this plugin." };
		},
		fileClose: async (id: string, file: string) => {
			note("fileClose", id, file);
			downloads.delete(file);
			files.delete(file);
			return { ok: true };
		},
		secretHas: async (id: string, name: string) => {
			note("secretHas", id, name);
			return { ok: true, set: state.secret };
		},
		secretAsk: async (id: string, name: string) => {
			note("secretAsk", id, name);
			if (state.askAnswer === "cancel") return { ok: false, canceled: true };
			if (state.askAnswer === "error") return { ok: false, error: "Keys cannot be stored safely on this computer." };
			state.secret = true;
			return { ok: true };
		},
		secretDelete: async (id: string, name: string) => {
			note("secretDelete", id, name);
			state.secret = false;
			return { ok: true };
		},
	};
	const ctx = {
		id: "com.example.webhook-export",
		info: () => ({
			id: "com.example.webhook-export",
			name: "Send to my webhook",
			grants: state.grants,
			secrets: [{ name: "token", label: "Webhook token", sendTo: ["local:8787"], set: state.secret }],
			contributes: { exportDestinations: [{ id: "webhook", label: "Send to my webhook" }] },
		}),
		plugins,
		log: (level: string, text: string) => void logs.push(`${level}: ${text}`),
		onClose: (cleanup: () => void) => void cleanups.push(cleanup),
		request: async (event: string, params: unknown, timeoutMs: number) => {
			requests.push({ event, params, timeoutMs });
			return requestAnswer(params);
		},
	} as unknown as PluginHandlerContext;
	const handles = new PluginMediaHandles<Blob>();
	const network = makeNetworkCalls(ctx, { handles });
	return {
		ctx,
		calls,
		files,
		state,
		requests,
		logs,
		handles,
		network,
		close: () => {
			for (const fn of cleanups) fn();
		},
		answerSend: (fn: (params: unknown) => unknown) => {
			requestAnswer = fn;
		},
	};
}

test("fetch: the app makes the request; text and a small Blob go in the call, a large one in pieces", async () => {
	const app = fakeApp();
	const call = app.network.handlers.fetch as (params: unknown) => Promise<{ status: number; body: ArrayBuffer; headers: Record<string, string>; url: string }>;
	const text = await call({ url: "http://127.0.0.1:8787/upload", method: "POST", headers: { Authorization: "Bearer {{secret:token}}" }, body: { text: "hello" } });
	assert.equal(text.status, 201);
	assert.ok(text.body instanceof ArrayBuffer);
	assert.deepEqual(JSON.parse(new TextDecoder().decode(text.body)), { size: 5 });
	const sent = app.calls[0].args[1] as { headers: Record<string, string>; body: unknown };
	assert.equal(app.calls[0].args[0], "com.example.webhook-export");
	// The placeholder goes to the app as written: the page never has the key to fill in.
	assert.equal(sent.headers.authorization, "Bearer {{secret:token}}");
	assert.deepEqual(sent.body, { kind: "text", text: "hello" });

	app.calls.length = 0;
	await call({ url: "http://127.0.0.1:8787/upload", method: "POST", body: { blob: new Blob([new Uint8Array(1000)], { type: "image/png" }) } });
	assert.deepEqual(
		app.calls.map((c) => c.name),
		["fetch"],
	);
	const small = app.calls[0].args[1] as { headers: Record<string, string>; body: { kind: string; bytes: ArrayBuffer } };
	assert.equal(small.body.kind, "bytes");
	assert.equal(small.body.bytes.byteLength, 1000);
	assert.equal(small.headers["content-type"], "image/png", "a Blob's own type is its content type unless the plugin set one");

	// An exported file: a handle, larger than goes in one call.
	app.calls.length = 0;
	const size = PLUGIN_FETCH_INLINE_MAX + PLUGIN_FETCH_LIMITS.chunkBytes + 5;
	const handle = app.handles.give(new Blob([new Uint8Array(size)], { type: "video/mp4" }));
	const big = await call({ url: "http://127.0.0.1:8787/upload", method: "POST", headers: { "content-type": "application/x-custom" }, body: { handle } });
	assert.deepEqual(JSON.parse(new TextDecoder().decode(big.body)), { size });
	assert.deepEqual(
		app.calls.map((c) => c.name),
		["fileOpen", "fileWrite", "fileWrite", "fetch"],
	);
	assert.deepEqual(app.calls[0].args[1], { size });
	assert.ok(app.calls.slice(1, 3).every((c) => (c.args[2] as number) <= PLUGIN_FETCH_LIMITS.chunkBytes), "one piece at a time");
	const streamed = app.calls[3].args[1] as { headers: Record<string, string>; body: { kind: string; file: string } };
	assert.equal(streamed.body.kind, "file");
	assert.match(streamed.body.file, /^[a-f0-9]{32}$/);
	assert.equal(streamed.headers["content-type"], "application/x-custom");
});

test("fetch: the app's refusal is the plugin's, a handle it was not given is nothing, an empty body is refused", async () => {
	const app = fakeApp();
	const call = app.network.handlers.fetch as (params: unknown) => Promise<unknown>;
	await assert.rejects(call({ url: "https://refused.example/" }), failsWith("refused", /no permission/));
	app.state.fetchAnswer = { ok: false, code: "too_large", error: "The answer is larger than 25 MB, the most a plugin's request can read." };
	await assert.rejects(call({ url: "http://127.0.0.1:8787/large" }), failsWith("too_large"));
	app.state.fetchAnswer = { ok: false, code: "timeout", error: "The request took too long." };
	await assert.rejects(call({ url: "http://127.0.0.1:8787/slow" }), failsWith("timeout"));
	app.state.fetchAnswer = null;
	app.calls.length = 0;
	await assert.rejects(call({ url: "http://127.0.0.1:8787/upload", method: "POST", body: { handle: "h9_nothere" } }), failsWith("failed", /not a handle/));
	await assert.rejects(call({ url: "http://127.0.0.1:8787/upload", method: "POST", body: { blob: new Blob([]) } }), failsWith("failed", /empty/));
	assert.deepEqual(app.calls, [], "neither reached the app");
	// An app from before these calls.
	const old = fakeApp();
	(old.ctx.plugins as unknown as Record<string, unknown>).fetch = undefined;
	await assert.rejects((old.network.handlers.fetch as (p: unknown) => Promise<unknown>)({ url: "http://127.0.0.1:8787/" }), failsWith("unavailable"));
});

test("secrets: has, ask and delete, and nothing that reads a key", async () => {
	const app = fakeApp();
	const h = app.network.handlers as Record<string, (params: unknown) => Promise<unknown>>;
	assert.deepEqual(Object.keys(h).filter((name) => name.startsWith("secrets.")).sort(), ["secrets.ask", "secrets.delete", "secrets.has"]);
	assert.equal(await h["secrets.has"]({ name: "token" }), false);
	assert.equal(await h["secrets.ask"]({ name: "token" }), true);
	assert.equal(await h["secrets.has"]({ name: "token" }), true);
	assert.equal(await h["secrets.delete"]({ name: "token" }), null);
	assert.equal(await h["secrets.has"]({ name: "token" }), false);
	app.state.askAnswer = "cancel";
	assert.equal(await h["secrets.ask"]({ name: "token" }), false, "closing the window is an answer, not a failure");
	app.state.askAnswer = "error";
	await assert.rejects(h["secrets.ask"]({ name: "token" }), failsWith("failed", /stored safely/));
	app.calls.length = 0;
	await assert.rejects(Promise.resolve().then(() => h["secrets.ask"]({ name: "someone_elses" })), failsWith("failed", /declares no secret/));
	assert.deepEqual(app.calls, []);
});

test("exports.onSend: a row in the export dialog; a click hands the plugin a handle and shows what it answers", async () => {
	dropPluginExportDestinations("com.example.webhook-export");
	const app = fakeApp();
	let changed = 0;
	const stop = subscribePluginExportDestinations(() => void changed++);
	assert.equal(getPluginExportDestinations().length, 0);
	assert.throws(() => app.network.handlers["exports.onSend"]?.({ id: "not-declared" }), failsWith("failed"));
	assert.equal(app.network.handlers["exports.onSend"]?.({ id: "webhook" }), null);
	const rows = getPluginExportDestinations();
	assert.equal(changed, 1);
	assert.equal(rows.length, 1);
	assert.deepEqual([rows[0].key, rows[0].pluginName, rows[0].id, rows[0].label], ["com.example.webhook-export:webhook", "Send to my webhook", "webhook", "Send to my webhook"]);

	const blob = new Blob([new Uint8Array(3000)], { type: "video/mp4" });
	assert.deepEqual(await rows[0].send(blob, "My video.mp4"), { ok: true });
	assert.equal(app.requests.length, 1);
	assert.equal(app.requests[0].event, "export.send");
	assert.equal(app.requests[0].timeoutMs, PLUGIN_EXPORT_SEND_MS);
	const handed = app.requests[0].params as { id: string; file: { handle: string; name: string; size: number; type: string } };
	assert.equal(handed.id, "webhook");
	assert.deepEqual({ ...handed.file, handle: "" }, { handle: "", name: "My video.mp4", size: 3000, type: "video/mp4" });
	// What crossed to the plugin can be copied as a message: no Blob in it.
	assert.deepEqual(structuredClone(handed), handed);
	assert.ok(!JSON.stringify(handed).includes("blob"));
	// The handle is good as the body of a fetch.
	assert.equal(app.handles.take(handed.file.handle), blob);
	await (app.network.handlers.fetch as (p: unknown) => Promise<unknown>)({ url: "http://127.0.0.1:8787/upload", method: "POST", body: { handle: handed.file.handle } });
	assert.equal((app.calls.at(-1)?.args[1] as { body: { bytes: ArrayBuffer } }).body.bytes.byteLength, 3000);

	// The plugin's own words reach the dialog; a throw and no answer are failures, never "sent".
	app.answerSend(() => ({ ok: false, error: "The receiver answered 500." }));
	assert.deepEqual(await rows[0].send(blob, "a.mp4"), { ok: false, error: "The receiver answered 500." });
	app.answerSend(() => undefined);
	assert.deepEqual(await rows[0].send(blob, "a.mp4"), { ok: false, error: null });
	app.answerSend(() => {
		throw new Error("The plugin did not answer in time.");
	});
	assert.deepEqual(await rows[0].send(blob, "a.mp4"), { ok: false, error: "The plugin did not answer in time." });
	assert.ok(app.logs.some((line) => line.startsWith("error:") && line.includes("a.mp4")));

	// The permission taken back while the row is up.
	app.state.grants = app.state.grants.filter((grant) => grant !== "export.receive");
	const before = app.requests.length;
	const refused = await rows[0].send(blob, "a.mp4");
	assert.equal(refused.ok, false);
	assert.equal(app.requests.length, before, "the plugin was not asked");

	// The frame closes: its row goes, and a click already in hand answers plainly.
	app.close();
	assert.equal(getPluginExportDestinations().length, 0);
	assert.deepEqual(await rows[0].send(blob, "a.mp4"), { ok: false, error: "The plugin is not running." });
	stop();
});

test("a newer frame's row is not taken down by an older frame closing", () => {
	dropPluginExportDestinations("com.example.webhook-export");
	const old = fakeApp();
	old.network.handlers["exports.onSend"]?.({ id: "webhook" });
	const fresh = fakeApp();
	fresh.network.handlers["exports.onSend"]?.({ id: "webhook" });
	assert.equal(getPluginExportDestinations().length, 1, "one row for one destination");
	old.close();
	assert.equal(getPluginExportDestinations().length, 1);
	fresh.close();
	assert.equal(getPluginExportDestinations().length, 0);
});

test("media.add({ url }): the app downloads it and the editor reads it back in pieces", async () => {
	const app = fakeApp();
	const blob = await app.network.download("http://127.0.0.1:8787/sample.png");
	assert.equal(blob.size, 10_000);
	assert.equal(blob.type, "image/png");
	const bytes = new Uint8Array(await blob.arrayBuffer());
	assert.ok(bytes.every((byte, i) => byte === i % 200));
	assert.deepEqual(
		app.calls.map((c) => c.name),
		["download", "fileRead", "fileClose"],
	);
	assert.deepEqual(app.calls[0].args[1], { url: "http://127.0.0.1:8787/sample.png" });
	await assert.rejects(app.network.download("https://refused.example/a.png"), failsWith("refused"));
});

// ---------------------------------------------------------------- the SDK against the real line

function join(grants: string[]) {
	const app = fakeApp({ grants });
	const listeners: Record<string, Array<(event: unknown) => void>> = {};
	const parent = {};
	const win: Record<string, unknown> = {
		parent,
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			listeners[type] = listeners[type] ?? [];
			listeners[type].push(fn);
		},
	};
	new Function("window", "console", SDK)(win, { log: () => undefined, warn: () => undefined, error: () => undefined });
	// biome-ignore lint/suspicious/noExplicitAny: the SDK is a plain script; its shape is what these tests check
	const api = win.actionEditor as Record<string, any>;
	const deliver = (fn: () => void) => void setTimeout(fn, 0);
	const crossed: unknown[] = [];
	const pluginPort = {
		onmessage: null as null | ((event: { data: unknown }) => void),
		postMessage: (message: unknown) => {
			crossed.push(message);
			deliver(() => line.receive(structuredClone(message)));
		},
	};
	const line: PluginLine = new PluginLine({
		grants: () => app.state.grants,
		handlers: app.network.handlers,
		post: (message) => {
			crossed.push(message);
			const copy = structuredClone(message);
			deliver(() => pluginPort.onmessage?.({ data: copy }));
		},
		refused: () => undefined,
		ready: () => undefined,
	});
	(app.ctx as { request?: unknown }).request = (event: string, params: unknown, timeoutMs: number) => line.request(event, params, timeoutMs);
	for (const fn of listeners.message ?? []) fn({ source: parent, data: { type: "init" }, ports: [pluginPort] });
	return { api, app, line, crossed };
}

test("the SDK: fetch resolves with a Response made from what the app read", async () => {
	const { api, app } = join(["network:local:8787", "secrets"]);
	const res: Response = await api.fetch("http://127.0.0.1:8787/upload", { method: "POST", headers: { Authorization: "Bearer {{secret:token}}" }, body: { a: 1 } });
	assert.ok(res instanceof Response);
	assert.deepEqual([res.status, res.ok, res.url, res.redirected, res.headers.get("content-type")], [201, true, "http://127.0.0.1:8787/upload", false, "application/json"]);
	assert.deepEqual(await res.json(), { size: 7 });
	const sent = app.calls[0].args[1] as { method: string; headers: Record<string, string>; body: unknown };
	// An object is sent as JSON.
	assert.deepEqual(sent.body, { kind: "text", text: '{"a":1}' });
	assert.equal(sent.headers["content-type"], "application/json");
	assert.equal(sent.headers.authorization, "Bearer {{secret:token}}");

	// Bytes, a Blob, a Headers, a form: each as the app takes it.
	app.calls.length = 0;
	await api.fetch("http://127.0.0.1:8787/upload", { method: "PUT", headers: new Headers({ "X-A": "1" }), body: new Uint8Array(10) });
	await api.fetch("http://127.0.0.1:8787/upload", { method: "PUT", headers: [["X-B", "2"]], body: new Blob(["abc"], { type: "text/csv" }) });
	await api.fetch("http://127.0.0.1:8787/upload", { method: "POST", body: new URLSearchParams({ a: "1", b: "x y" }) });
	await api.fetch("http://127.0.0.1:8787/upload", { method: "POST", body: "plain" });
	const bodies = app.calls.map((c) => c.args[1] as { headers: Record<string, string>; body: { kind: string; bytes?: ArrayBuffer; text?: string } });
	assert.deepEqual([bodies[0].body.kind, bodies[0].body.bytes?.byteLength, bodies[0].headers["x-a"]], ["bytes", 10, "1"]);
	assert.deepEqual([bodies[1].body.kind, bodies[1].headers["x-b"], bodies[1].headers["content-type"]], ["bytes", "2", "text/csv"]);
	assert.deepEqual([bodies[2].body.text, bodies[2].headers["content-type"]], ["a=1&b=x+y", "application/x-www-form-urlencoded;charset=UTF-8"]);
	assert.deepEqual(bodies[3].body, { kind: "text", text: "plain" });

	// A refusal is a rejection with the app's code and words; a body the SDK cannot send is a TypeError.
	await assert.rejects(api.fetch("https://refused.example/"), (err: { code?: string; message?: string }) => err.code === "refused" && /no permission/.test(err.message ?? ""));
	await assert.rejects(api.fetch("http://127.0.0.1:8787/", { method: "POST", body: 5 }), TypeError);
	await assert.rejects(api.fetch("http://127.0.0.1:8787/", { headers: { cookie: "a=b" } }), (err: { code?: string }) => err.code === "failed");
});

test("the SDK: without the permission the calls are refused by the line, before any handler", async () => {
	const { api, app } = join([]);
	const refused = (err: { code?: string }) => err.code === "refused";
	await assert.rejects(api.fetch("http://127.0.0.1:8787/"), refused);
	await assert.rejects(api.secrets.has("token"), refused);
	await assert.rejects(api.secrets.ask("token"), refused);
	await assert.rejects(api.secrets.delete("token"), refused);
	await assert.rejects(
		api.exports.onSend("webhook", () => ({ ok: true })),
		refused,
	);
	assert.deepEqual(app.calls, []);
	assert.equal(getPluginExportDestinations().length, 0);
	// And there is nothing on the SDK that reads a key.
	assert.deepEqual(Object.keys(api.secrets).sort(), ["ask", "delete", "has"]);
});

test("the SDK: a Send to… click runs the plugin's function with the file's handle, which it passes to fetch", async () => {
	dropPluginExportDestinations("com.example.webhook-export");
	const { api, app, crossed } = join(["network:local:8787", "secrets", "export.receive"]);
	const got: unknown[] = [];
	await api.exports.onSend("webhook", async (file: { handle: string; name: string; size: number; type: string }) => {
		got.push(file);
		if (!(await api.secrets.has("token")) && !(await api.secrets.ask("token"))) return { ok: false, error: "Enter the webhook token first." };
		const res = await api.fetch("http://127.0.0.1:8787/upload", { method: "POST", headers: { authorization: "Bearer {{secret:token}}" }, body: file });
		const said = await res.json();
		return said.size === file.size ? { ok: true } : { ok: false, error: `Only ${said.size} of ${file.size} bytes arrived.` };
	});
	await assert.rejects(api.exports.onSend("webhook", "not a function"), TypeError);
	const row = getPluginExportDestinations()[0];
	assert.ok(row);
	const size = PLUGIN_FETCH_INLINE_MAX + 10;
	const blob = new Blob([new Uint8Array(size)], { type: "video/mp4" });
	crossed.length = 0;
	assert.deepEqual(await row.send(blob, "My video.mp4"), { ok: true });
	assert.deepEqual({ ...(got[0] as object), handle: "" }, { handle: "", name: "My video.mp4", size, type: "video/mp4" });
	assert.deepEqual(
		app.calls.map((c) => c.name),
		["secretHas", "secretAsk", "fileOpen", "fileWrite", "fetch"],
	);
	const sent = app.calls.at(-1)?.args[1] as { headers: Record<string, string>; body: { kind: string } };
	assert.equal(sent.body.kind, "file");
	assert.equal(sent.headers["content-type"], "video/mp4", "the file's type is its content type");
	// Nothing that crossed the plugin's line, either way, was as large as the file: only its handle went over.
	for (const message of crossed) assert.ok(JSON.stringify(message).length < 2000, "a small message");

	// What the function answers and what it throws both reach the dialog as words.
	app.state.secret = false;
	app.state.askAnswer = "cancel";
	assert.deepEqual(await row.send(blob, "My video.mp4"), { ok: false, error: "Enter the webhook token first." });
	await api.exports.onSend("webhook", () => {
		throw new Error("boom");
	});
	assert.deepEqual(await getPluginExportDestinations()[0].send(blob, "a.mp4"), { ok: false, error: "boom" });
	await api.exports.onSend("webhook", () => "done");
	assert.deepEqual(await getPluginExportDestinations()[0].send(blob, "a.mp4"), { ok: false, error: null });
	dropPluginExportDestinations("com.example.webhook-export");
});

// ---------------------------------------------------------------- the sample

test("webhook-export: a manifest the app accepts, asking for one port on this computer, a key for it, and a row after an export", () => {
	const parsed = parsePluginManifestText(fs.readFileSync(path.join(SAMPLE, "plugin.json"), "utf8"));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	assert.deepEqual(parsed.manifest.permissions, ["export.receive", "network:local:8787", "secrets"]);
	assert.deepEqual(parsed.manifest.secrets, [{ name: "token", label: "Webhook token", sendTo: ["local:8787"] }]);
	assert.deepEqual(parsed.manifest.contributes?.exportDestinations, [{ id: "webhook", label: "Send to my webhook" }]);
	const main = fs.readFileSync(path.join(SAMPLE, "main.js"), "utf8");
	// It names the key only as a placeholder, and reaches only its receiver (the other addresses are what it shows being refused).
	assert.ok(main.includes('"Bearer {{secret:token}}"'));
	assert.ok(main.includes('const RECEIVER = "http://127.0.0.1:8787"'));
	assert.ok(!/\bXMLHttpRequest\b|\bWebSocket\b|[^.]\bfetch\(/.test(main.replace(/actionEditor\.fetch\(/g, "")), "only actionEditor.fetch");
	const receiver = fs.readFileSync(path.join(SAMPLE, "test-receiver.mjs"), "utf8");
	assert.ok(receiver.includes('"127.0.0.1"') && receiver.includes("8787"));
});
