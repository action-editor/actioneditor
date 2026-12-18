/**
 * The requests the desktop app makes for a plugin, end to end against a
 * server on this computer (lib/desktop/node/plugin-fetch.ts). The engine is
 * what the main process calls for `plugins.fetch` on the bridge, so calling
 * it here with a plugin id and an address is the call a page would make with
 * the editor's broker skipped: everything it believes comes from `plugin(id)`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { type AddressInfo, connect as connectTcp } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { PluginFetchEngine, type PluginFetchPlugin } from "../lib/desktop/node/plugin-fetch";
import type { PluginFetchLimits } from "../lib/desktop/plugin-fetch";
import type { PluginPermission } from "../lib/desktop/plugin-manifest";

const TOKEN = "sk-live-0123456789abcdef";
const ID = "com.example.webhook";

interface Seen {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	rawHeaders: string[];
	body: Buffer;
}

let server: http.Server;
let other: http.Server;
let port = 0;
let otherPort = 0;
const seen: Seen[] = [];
const otherSeen: string[] = [];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ae-plugin-fetch-"));

before(async () => {
	server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const body = Buffer.concat(chunks);
			const url = new URL(req.url ?? "/", "http://x");
			seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, rawHeaders: req.rawHeaders, body });
			const json = (status: number, value: unknown, extra: Record<string, string | string[]> = {}) => {
				res.writeHead(status, { "content-type": "application/json", ...extra });
				res.end(JSON.stringify(value));
			};
			if (url.pathname === "/echo") return json(200, { method: req.method, headers: req.headers, body: body.toString("utf8") }, { "set-cookie": ["a=b"], "x-echo": String(req.headers.authorization ?? "") });
			if (url.pathname === "/upload") return json(200, { size: body.length, first: body.subarray(0, 4).toString("hex") });
			if (url.pathname === "/hop") {
				const n = Number(url.searchParams.get("n") ?? "0");
				res.writeHead(302, { location: n > 0 ? `/hop?n=${n - 1}` : "/echo" });
				return res.end();
			}
			if (url.pathname === "/see-other") {
				res.writeHead(303, { location: "/echo" });
				return res.end();
			}
			if (url.pathname === "/keep") {
				res.writeHead(307, { location: "/echo" });
				return res.end();
			}
			if (url.pathname === "/out") {
				res.writeHead(302, { location: `http://127.0.0.1:${otherPort}/secret-place` });
				return res.end();
			}
			if (url.pathname === "/out-host") {
				res.writeHead(307, { location: "https://evil.example.com/collect" });
				return res.end();
			}
			if (url.pathname === "/to-file") {
				res.writeHead(302, { location: "file:///etc/passwd" });
				return res.end();
			}
			if (url.pathname === "/large") {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				return res.end(Buffer.alloc(Number(url.searchParams.get("bytes") ?? "4096"), 7));
			}
			if (url.pathname === "/declared-large") {
				res.writeHead(200, { "content-length": "999999999" });
				return res.end();
			}
			if (url.pathname === "/slow") return void setTimeout(() => json(200, {}), 2_000).unref();
			if (url.pathname === "/clip.png") {
				res.writeHead(200, { "content-type": "image/png; charset=binary" });
				return res.end(Buffer.alloc(10_000, 3));
			}
			if (url.pathname === "/empty") {
				res.writeHead(200, {});
				return res.end();
			}
			json(404, { error: "nothing here" });
		});
	});
	other = http.createServer((req, res) => {
		otherSeen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
		res.end("reached");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
	port = (server.address() as AddressInfo).port;
	otherPort = (other.address() as AddressInfo).port;
});

after(() => {
	server.closeAllConnections();
	other.closeAllConnections();
	server.close();
	other.close();
	// The folder this test made, by its own fixed-prefix name.
	fs.rmSync(dir, { recursive: true, force: true });
});

function setup(options: { permissions?: string[]; grants?: string[]; enabled?: boolean; secrets?: Record<string, string>; limits?: Partial<PluginFetchLimits>; offline?: boolean; reserved?: number[]; resolve?: Record<string, string[]>; installed?: boolean } = {}) {
	const permissions = options.permissions ?? [`network:local:${port}`, "secrets", "media.import"];
	const state = {
		installed: options.installed ?? true,
		enabled: options.enabled ?? true,
		grants: options.grants ?? permissions,
		secrets: { token: TOKEN, ...options.secrets } as Record<string, string | undefined>,
	};
	const logs: string[] = [];
	const lookups: string[] = [];
	const connects: string[] = [];
	const plugin = (id: string): PluginFetchPlugin | null =>
		id === ID && state.installed
			? {
					enabled: state.enabled,
					grants: state.grants,
					manifest: {
						permissions: permissions as PluginPermission[],
						secrets: [
							{ name: "token", label: "Webhook token", sendTo: [`local:${port}`] },
							{ name: "other", label: "Other key", sendTo: ["api.example.com"] },
						],
					},
				}
			: null;
	const engine = new PluginFetchEngine({
		plugin,
		reservedPorts: () => options.reserved ?? [],
		offline: () => options.offline ?? false,
		readSecret: (id, name) => (id === ID ? (state.secrets[name] ?? null) : null),
		log: (line) => void logs.push(line),
		dir: path.join(dir, `e${Math.random().toString(36).slice(2)}`),
		lookup: async (hostname) => {
			lookups.push(hostname);
			const found = options.resolve?.[hostname];
			if (!found) throw new Error("ENOTFOUND");
			return found.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
		},
		// A named host's socket lands on the test server; what was asked for is kept.
		connect: (target) => {
			connects.push(`${target.hostname}:${target.port}${target.tls ? " tls" : ""} ${target.addresses.map((a) => a.address).join(",")}`);
			return connectTcp(target.hostname === "127.0.0.1" ? target.port : port, "127.0.0.1");
		},
		limits: options.limits,
	});
	return { engine, state, logs, lookups, connects };
}

const local = (pathname: string) => `http://127.0.0.1:${port}${pathname}`;
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
const everything = (value: unknown) => JSON.stringify(value, (_key, v) => (v instanceof Uint8Array ? text(v) : v));

// ---------------------------------------------------------------- a plain request

test("a request reaches the place the plugin was allowed, with no cookies and nothing that says who is asking", async () => {
	const { engine, logs } = setup();
	seen.length = 0;
	const answer = await engine.fetch(ID, { url: local("/echo?x=1"), method: "POST", headers: { "Content-Type": "application/json", "X-Trace": "t1" }, body: { kind: "text", text: '{"a":1}' } });
	assert.ok(answer.ok, answer.ok ? "" : answer.error);
	assert.equal(answer.status, 200);
	assert.equal(answer.url, local("/echo?x=1"));
	assert.equal(answer.redirected, false);
	assert.equal(answer.headers["content-type"], "application/json");
	assert.equal("set-cookie" in answer.headers, false, "a cookie never reaches a plugin");
	const said = JSON.parse(text(answer.body));
	assert.equal(said.method, "POST");
	assert.equal(said.body, '{"a":1}');
	assert.equal(said.headers["x-trace"], "t1");
	assert.equal(said.headers.host, `127.0.0.1:${port}`);
	for (const name of ["cookie", "origin", "referer", "authorization"]) assert.equal(name in said.headers, false, name);
	assert.equal(said.headers["content-length"], "7");
	// The first request to a place is in the app's log, without the address's query.
	assert.equal(logs.length, 1);
	assert.match(logs[0], new RegExp(`${ID}: fetch POST http://127\\.0\\.0\\.1:${port}/echo answered 200`));
	assert.ok(!logs[0].includes("x=1"));
	await engine.fetch(ID, { url: local("/echo") });
	assert.equal(logs.length, 1, "later requests to the same place are not listed");
});

// ---------------------------------------------------------------- the broker skipped

test("the broker skipped: a call straight to the app naming a host that was not granted is refused, and nothing is connected to", async () => {
	seen.length = 0;
	otherSeen.length = 0;
	// The page says "this plugin, that address". The app's list says the plugin may reach one port on this computer.
	const { engine, lookups, connects, logs } = setup({ resolve: { "evil.example.com": ["93.184.216.34"] } });
	for (const url of ["https://evil.example.com/collect", `http://127.0.0.1:${otherPort}/secret-place`, "http://169.254.169.254/latest/meta-data/", `http://localhost:${otherPort}/`, "https://hooks.example.com/"]) {
		const answer = await engine.fetch(ID, { url, method: "POST", headers: { authorization: "Bearer {{secret:token}}" }, body: { kind: "text", text: "x" } });
		assert.equal(answer.ok, false, url);
		assert.equal(!answer.ok && answer.code, "refused", url);
	}
	assert.deepEqual([lookups, connects, seen.length, otherSeen], [[], [], 0, []], "no lookup, no socket, no request");
	assert.ok(logs.length >= 5 && logs.every((line) => line.includes("refused")), "each refusal is in the app's log");
	assert.ok(!logs.join("\n").includes(TOKEN));

	// A plugin the app does not have, one that is off, a permission asked for and not approved, and one approved and no longer asked for.
	const cases: Array<[string, Parameters<typeof setup>[0]]> = [
		["not installed", { installed: false }],
		["switched off", { enabled: false }],
		["no permission", { grants: ["secrets"] }],
		["no permission", { permissions: ["secrets"], grants: [`network:local:${port}`, "secrets"] }],
	];
	for (const [words, options] of cases) {
		const at = setup(options);
		const answer = await at.engine.fetch(ID, { url: local("/echo") });
		assert.equal(!answer.ok && answer.code, "refused", words);
		assert.match(answer.ok ? "" : answer.error, new RegExp(words));
		assert.deepEqual(at.connects, []);
	}
	const unknown = await setup().engine.fetch("com.example.someone-else", { url: local("/echo") });
	assert.equal(!unknown.ok && unknown.code, "refused");
	assert.equal(seen.length, 0);
});

test("a permission taken back is gone for the next request: the app's list is asked every time", async () => {
	const { engine, state } = setup();
	assert.equal((await engine.fetch(ID, { url: local("/echo") })).ok, true);
	state.grants = state.grants.filter((grant) => !grant.startsWith("network:"));
	const answer = await engine.fetch(ID, { url: local("/echo") });
	assert.equal(!answer.ok && answer.code, "refused");
});

test("the app's own ports and the offline test hold whatever was granted", async () => {
	const reserved = setup({ reserved: [port] });
	const refused = await reserved.engine.fetch(ID, { url: local("/echo") });
	assert.equal(!refused.ok && refused.code, "refused");
	assert.deepEqual(reserved.connects, []);

	const offline = setup({ offline: true, permissions: [`network:local:${port}`, "network:hooks.example.com"], resolve: { "hooks.example.com": ["93.184.216.34"] } });
	assert.equal((await offline.engine.fetch(ID, { url: local("/echo") })).ok, true, "a program on this computer is still reached");
	const out = await offline.engine.fetch(ID, { url: "https://hooks.example.com/" });
	assert.match(out.ok ? "" : out.error, /offline/);
	assert.deepEqual(offline.lookups, []);
});

// ---------------------------------------------------------------- redirects

test("redirects are followed by hand, each one checked again, five at most", async () => {
	const { engine } = setup();
	seen.length = 0;
	const five = await engine.fetch(ID, { url: local("/hop?n=4") });
	assert.ok(five.ok, five.ok ? "" : five.error);
	assert.equal(five.redirected, true);
	assert.equal(five.url, local("/echo"));
	assert.equal(seen.length, 6, "five redirects and the answer");
	const six = await engine.fetch(ID, { url: local("/hop?n=5") });
	assert.equal(!six.ok && six.code, "failed");
	assert.match(six.ok ? "" : six.error, /redirect/i);
});

test("a redirect to a place the plugin may not reach is refused there, and the key does not follow it", async () => {
	const { engine, connects } = setup({ resolve: { "evil.example.com": ["93.184.216.34"] } });
	otherSeen.length = 0;
	for (const start of ["/out", "/out-host", "/to-file"]) {
		const answer = await engine.fetch(ID, { url: local(start), method: "POST", headers: { authorization: "Bearer {{secret:token}}" }, body: { kind: "text", text: "payload" } });
		assert.equal(answer.ok, false, start);
		assert.equal(!answer.ok && answer.code, "refused", start);
		assert.match(answer.ok ? "" : answer.error, /redirected there/, start);
		assert.ok(!everything(answer).includes(TOKEN));
	}
	assert.deepEqual(otherSeen, [], "the other port was never asked");
	assert.ok(connects.every((line) => line.startsWith(`127.0.0.1:${port} `)), "every socket went to the allowed port");
});

test("a POST sent on by 303 becomes a GET with no body; by 307 it is sent again whole", async () => {
	const { engine } = setup();
	const seeOther = await engine.fetch(ID, { url: local("/see-other"), method: "POST", headers: { "content-type": "application/json" }, body: { kind: "text", text: '{"a":1}' } });
	assert.ok(seeOther.ok);
	const first = JSON.parse(text(seeOther.body));
	assert.deepEqual([first.method, first.body, first.headers["content-type"]], ["GET", "", undefined]);
	const keep = await engine.fetch(ID, { url: local("/keep"), method: "POST", headers: { "content-type": "application/json" }, body: { kind: "text", text: '{"a":1}' } });
	assert.ok(keep.ok);
	const second = JSON.parse(text(keep.body));
	assert.deepEqual([second.method, second.body, second.headers["content-type"]], ["POST", '{"a":1}', "application/json"]);
});

// ---------------------------------------------------------------- secrets

test("{{secret:name}} is filled in by the app for the place it was declared for, and never comes back", async () => {
	const { engine, logs } = setup();
	seen.length = 0;
	const answer = await engine.fetch(ID, { url: local("/echo"), method: "POST", headers: { authorization: "Bearer {{secret:token}}" }, body: { kind: "text", text: "token={{secret:token}}" } });
	assert.ok(answer.ok, answer.ok ? "" : answer.error);
	// The server got the key.
	assert.equal(seen[0].headers.authorization, `Bearer ${TOKEN}`);
	assert.equal(seen[0].body.toString("utf8"), `token=${TOKEN}`);
	// The server repeated it in a header and in the body; the plugin's answer has neither.
	assert.ok(!everything(answer).includes(TOKEN), "the key is not in the answer");
	assert.ok(text(answer.body).includes("Bearer "), "the rest of the answer is there");
	assert.ok(!logs.join("\n").includes(TOKEN), "the key is not in the log");
	assert.match(logs[0], /with \{\{secret:token\}\} filled in/);
});

test("a key is not sent to a place it was not declared for, not put in an address, and not used without the permission", async () => {
	seen.length = 0;
	// `other` is declared for api.example.com; this request goes to the local port.
	const wrongPlace = await setup({ secrets: { other: "sk-other-999999" } }).engine.fetch(ID, { url: local("/echo"), headers: { "x-key": "{{secret:other}}" } });
	assert.equal(wrongPlace.ok, false);
	assert.equal(!wrongPlace.ok && wrongPlace.code, "refused");
	const inAddress = await setup().engine.fetch(ID, { url: local("/echo?key={{secret:token}}") });
	assert.equal(inAddress.ok, false);
	const undeclared = await setup().engine.fetch(ID, { url: local("/echo"), headers: { "x-key": "{{secret:nope}}" } });
	assert.equal(undeclared.ok, false);
	const notEntered = await setup({ secrets: { token: "" } }).engine.fetch(ID, { url: local("/echo"), headers: { "x-key": "{{secret:token}}" } });
	assert.equal(!notEntered.ok && notEntered.code, "failed");
	const noPermission = await setup({ grants: [`network:local:${port}`] }).engine.fetch(ID, { url: local("/echo"), headers: { "x-key": "{{secret:token}}" } });
	assert.equal(!noPermission.ok && noPermission.code, "refused");
	assert.match(noPermission.ok ? "" : noPermission.error, /"secrets" permission/);
	assert.equal(seen.length, 0, "none of these left the app");
	for (const answer of [wrongPlace, inAddress, undeclared, notEntered, noPermission]) assert.ok(!everything(answer).includes(TOKEN));
});

// ---------------------------------------------------------------- sizes and time

test("an answer over the limit is refused, declared or not", async () => {
	const { engine } = setup({ limits: { maxResponseBytes: 2048 } });
	const under = await engine.fetch(ID, { url: local("/large?bytes=2048") });
	assert.equal(under.ok && under.body.byteLength, 2048);
	for (const pathname of ["/large?bytes=2049", "/declared-large"]) {
		const over = await engine.fetch(ID, { url: local(pathname) });
		assert.equal(!over.ok && over.code, "too_large", pathname);
		assert.match(over.ok ? "" : over.error, /larger than/);
	}
});

test("a request that takes too long is stopped", async () => {
	const { engine } = setup({ limits: { timeoutMs: 150 } });
	const started = Date.now();
	const answer = await engine.fetch(ID, { url: local("/slow") });
	assert.equal(!answer.ok && answer.code, "timeout");
	assert.ok(Date.now() - started < 1500);
});

// ---------------------------------------------------------------- DNS

test("a named host is looked up once and the socket opens to that answer; a private answer is never connected to", async () => {
	const permissions = ["network:hooks.example.com", "network:rebind.example.com"];
	const { engine, lookups, connects } = setup({ permissions, resolve: { "hooks.example.com": ["93.184.216.34"], "rebind.example.com": ["127.0.0.1"] } });
	seen.length = 0;
	const answer = await engine.fetch(ID, { url: "https://hooks.example.com/echo" });
	assert.ok(answer.ok, answer.ok ? "" : answer.error);
	assert.deepEqual(lookups, ["hooks.example.com"]);
	assert.deepEqual(connects, ["hooks.example.com:443 tls 93.184.216.34"]);
	assert.equal(seen[0].headers.host, "hooks.example.com");

	// The name is on the plugin's list, and today it answers this computer.
	const rebind = await engine.fetch(ID, { url: "https://rebind.example.com/echo" });
	assert.equal(!rebind.ok && rebind.code, "refused");
	assert.match(rebind.ok ? "" : rebind.error, /private network/);
	assert.equal(connects.length, 1, "no socket for the private answer");
	assert.equal(seen.length, 1);

	const mixed = setup({ permissions, resolve: { "hooks.example.com": ["93.184.216.34", "10.0.0.5"] } });
	assert.equal((await mixed.engine.fetch(ID, { url: "https://hooks.example.com/echo" })).ok, false);
	assert.deepEqual(mixed.connects, []);

	const gone = setup({ permissions });
	const missing = await gone.engine.fetch(ID, { url: "https://hooks.example.com/echo" });
	assert.equal(missing.ok, false);
	assert.deepEqual(gone.connects, []);
});

// ---------------------------------------------------------------- files

test("a file handed over in pieces is streamed from the disk as the body, once, and then it is gone", async () => {
	const { engine } = setup({ limits: { chunkBytes: 1024, maxFileBodyBytes: 100_000 } });
	const bytes = Buffer.alloc(5000);
	for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
	const opened = await engine.openFile(ID, { size: bytes.length });
	assert.ok(opened.ok);
	for (let offset = 0; offset < bytes.length; offset += 1024) {
		const wrote = await engine.writeFile(ID, opened.file, bytes.subarray(offset, offset + 1024));
		assert.deepEqual(wrote, { ok: true });
	}
	assert.equal(engine.heldCount, 1);
	seen.length = 0;
	const answer = await engine.fetch(ID, { url: local("/upload"), method: "POST", headers: { authorization: "Bearer {{secret:token}}", "content-type": "video/mp4" }, body: { kind: "file", file: opened.file } });
	assert.ok(answer.ok, answer.ok ? "" : answer.error);
	assert.equal(JSON.parse(text(answer.body)).size, 5000);
	assert.ok(seen[0].body.equals(bytes), "the bytes arrived as they were");
	assert.deepEqual([seen[0].headers["content-length"], seen[0].headers["content-type"], seen[0].headers.authorization], ["5000", "video/mp4", `Bearer ${TOKEN}`]);
	assert.equal(engine.heldCount, 0);
	// Used: the same name is nothing now.
	const again = await engine.fetch(ID, { url: local("/upload"), method: "POST", body: { kind: "file", file: opened.file } });
	assert.equal(!again.ok && again.code, "failed");
});

test("a held file is its plugin's alone, named by the app, and held only whole and within the limits", async () => {
	const { engine, state } = setup({ limits: { chunkBytes: 1024, maxFileBodyBytes: 4096, maxHeldFiles: 2 } });
	assert.equal(((await engine.openFile(ID, { size: 4097 })) as { code: string }).code, "too_large");
	assert.equal((await engine.openFile(ID, { size: 0 })).ok, false);
	assert.equal(((await engine.openFile("com.example.someone-else", { size: 10 })) as { code: string }).code, "refused");

	const opened = await engine.openFile(ID, { size: 2000 });
	assert.ok(opened.ok);
	// Another plugin, a made-up name and a path are all "not a file the app holds".
	assert.equal((await engine.writeFile("com.example.someone-else", opened.file, new Uint8Array(10))).ok, false);
	assert.equal((await engine.writeFile(ID, "../../etc/passwd", new Uint8Array(10))).ok, false);
	assert.equal((await engine.writeFile(ID, "0".repeat(32), new Uint8Array(10))).ok, false);
	assert.equal((await engine.writeFile(ID, opened.file, new Uint8Array(1025))).ok, false, "a piece over the limit");
	assert.equal((await engine.writeFile(ID, opened.file, "bytes")).ok, false);
	assert.deepEqual(await engine.writeFile(ID, opened.file, new Uint8Array(1000)), { ok: true });
	// Not whole yet: it cannot be sent.
	const early = await engine.fetch(ID, { url: local("/upload"), method: "POST", body: { kind: "file", file: opened.file } });
	assert.match(early.ok ? "" : early.error, /not handed over whole/);
	assert.equal(engine.heldCount, 0, "a file is for one request, sent or not");

	const second = await engine.openFile(ID, { size: 1000 });
	assert.ok(second.ok);
	assert.deepEqual(await engine.writeFile(ID, second.file, new Uint8Array(1000)), { ok: true });
	assert.equal(((await engine.writeFile(ID, second.file, new Uint8Array(1))) as { code: string }).code, "too_large", "more than the size it gave");
	const third = await engine.openFile(ID, { size: 10 });
	assert.ok(third.ok);
	assert.equal((await engine.openFile(ID, { size: 10 })).ok, false, "two at a time here");
	engine.closeFile("com.example.someone-else", second.file);
	assert.equal(engine.heldCount, 2, "another plugin cannot close it");
	engine.forget(ID);
	assert.equal(engine.heldCount, 0, "switched off or removed: what was held goes");

	// No network permission, no held files.
	state.grants = ["secrets"];
	assert.equal(((await engine.openFile(ID, { size: 10 })) as { code: string }).code, "refused");
});

test("a download for media.add is written to the disk, read back in pieces, and needs media.import as well", async () => {
	const { engine, state } = setup({ limits: { chunkBytes: 4096, maxDownloadBytes: 20_000 } });
	const got = await engine.download(ID, { url: local("/clip.png") });
	assert.ok(got.ok, got.ok ? "" : got.error);
	assert.equal(got.size, 10_000);
	assert.match(got.type, /^image\/png/);
	let total = 0;
	for (let offset = 0; offset < got.size; offset += 4096) {
		const piece = await engine.readFile(ID, got.file, offset, Math.min(4096, got.size - offset));
		assert.ok(piece.ok);
		assert.ok(piece.bytes.every((byte) => byte === 3));
		total += piece.bytes.byteLength;
	}
	assert.equal(total, 10_000);
	assert.equal((await engine.readFile("com.example.someone-else", got.file, 0, 10)).ok, false);
	assert.equal((await engine.readFile(ID, got.file, 9_999, 2)).ok, false, "past its end");
	assert.equal((await engine.readFile(ID, got.file, 0, 4097)).ok, false);
	// A download is not something to send: it cannot be used as a body.
	const asBody = await engine.fetch(ID, { url: local("/upload"), method: "POST", body: { kind: "file", file: got.file } });
	assert.equal(asBody.ok, false);
	engine.closeFile(ID, got.file);
	assert.equal(engine.heldCount, 0);

	const tooLarge = await setup({ limits: { maxDownloadBytes: 9_999 } }).engine.download(ID, { url: local("/clip.png") });
	assert.equal(!tooLarge.ok && tooLarge.code, "too_large");
	const missing = await engine.download(ID, { url: local("/nothing") });
	assert.match(missing.ok ? "" : missing.error, /answered 404/);
	const empty = await engine.download(ID, { url: local("/empty") });
	assert.equal(empty.ok, false);
	const elsewhere = await engine.download(ID, { url: `http://127.0.0.1:${otherPort}/clip.png` });
	assert.equal(!elsewhere.ok && elsewhere.code, "refused");
	// A key is never sent with a download: the file becomes media the plugin can open.
	seen.length = 0;
	const withKey = await engine.download(ID, { url: local("/clip.png"), headers: { authorization: "Bearer {{secret:token}}" } });
	assert.ok(withKey.ok);
	assert.equal(seen[0].headers.authorization, undefined);
	engine.closeFile(ID, withKey.file);
	state.grants = state.grants.filter((grant) => grant !== "media.import");
	const noImport = await engine.download(ID, { url: local("/clip.png") });
	assert.equal(!noImport.ok && noImport.code, "refused");
	assert.equal(engine.heldCount, 0);
});

test("at start and at quit the folder is emptied of held files, and of nothing else", async () => {
	const { engine } = setup();
	const opened = await engine.openFile(ID, { size: 10 });
	assert.ok(opened.ok);
	const folder = (engine as unknown as { deps: { dir: string } }).deps.dir;
	fs.writeFileSync(path.join(folder, "0123456789abcdef0123456789abcdef"), "left by a crash");
	fs.writeFileSync(path.join(folder, "notes.txt"), "someone else's");
	engine.clear();
	assert.deepEqual(fs.readdirSync(folder), ["notes.txt"]);
	assert.equal(engine.heldCount, 0);
});
