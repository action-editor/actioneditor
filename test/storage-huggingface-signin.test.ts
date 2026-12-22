/**
 * Hugging Face storage connected by signing in (integrations/huggingface):
 * the connection and its renewal, the writer over the Hub's own API, the
 * upload ticket and the two routes a page's upload asks, the reader with a
 * token, and the sender's Xet shape. fetch is stubbed: Hugging Face is not
 * asked. The answers are the shapes Hugging Face gave on 2026-12-22.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

process.env.GHL_SHARED_SECRET ||= "test-secret-for-huggingface-sign-in";
process.env.HF_OAUTH_CLIENT_ID ||= "test-client-id";

import { HUGGINGFACE_STORAGE_SCOPES, huggingFaceConnect, huggingFaceConnectionFromTokens } from "../integrations/huggingface/connect";
import { EMPTY_XET_HASH, emptyFileShard } from "../integrations/huggingface/hub";
import { huggingFaceVerifier } from "../integrations/huggingface/routes/auth/start";
import { GET as callbackRoute } from "../integrations/huggingface/routes/callback";
import { oauthBindingCookieName, startOAuthBinding } from "../lib/auth/oauth-browser-binding";
import { SESSION_COOKIE, signSessionCookie, signState } from "../lib/ghl/sso";
import { HF_HUB_UPLOAD_PATH, hubUploadOffer, readHubUploadTicket, sealHubToken } from "../integrations/huggingface/hub-upload";
import { huggingFaceShareReader } from "../integrations/huggingface/reader";
import { POST as batchRoute } from "../integrations/huggingface/routes/hub/batch";
import { GET as passRoute } from "../integrations/huggingface/routes/hub/xet-write-token";
import { HF_DEFAULT_BUCKET, huggingFaceWriter } from "../integrations/huggingface/writer";
import { isXetUpload, sendDirectUpload, XET_UPLOAD_HEADERS } from "../lib/storage/direct-upload";
import { StorageConnectError } from "../lib/storage/providers/connect";
import type { FetchLike } from "../lib/storage/providers/types";
import type { AppRequest } from "../src/web/http";

type Call = { url: string; method: string; headers: Record<string, string>; body: string };

function lower(headers: unknown): Record<string, string> {
	const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries((headers as Record<string, string>) ?? {});
	return Object.fromEntries(entries.map(([k, v]) => [k.toLowerCase(), v]));
}

function stub(answer: (c: Call) => Response): { fetch: FetchLike; calls: Call[] } {
	const calls: Call[] = [];
	const fetch: FetchLike = async (url, init) => {
		const body = typeof init?.body === "string" ? init.body : init?.body ? `<${(init.body as Uint8Array).byteLength ?? "?"} bytes>` : "";
		const c: Call = { url, method: init?.method ?? "GET", headers: lower(init?.headers), body };
		calls.push(c);
		return answer(c);
	};
	return { fetch, calls };
}

/** Runs `run` with the global fetch replaced: the routes and the token renewal use it. */
async function withFetch<T>(answer: (c: Call) => Response | Promise<Response>, run: () => Promise<T>): Promise<{ result: T; calls: Call[] }> {
	const real = globalThis.fetch;
	const calls: Call[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const body = typeof init?.body === "string" ? init.body : init?.body ? "<bytes>" : "";
		const c: Call = { url: String(input), method: init?.method ?? "GET", headers: lower(init?.headers), body };
		calls.push(c);
		return answer(c);
	}) as typeof fetch;
	try {
		return { result: await run(), calls };
	} finally {
		globalThis.fetch = real;
	}
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const API = "https://huggingface.co/api/buckets/acme/media";
const TOKEN = "hf_oauth_example";
const signIn = () => ({ huggingface: { namespace: "acme", token: TOKEN, sealedToken: sealHubToken("acme", TOKEN) } });
const invalid = (pattern: RegExp) => (e: unknown) => e instanceof StorageConnectError && e.code === "invalid" && pattern.test(e.message);

/** The Hub and its Xet storage, answering as they do for a bucket the token sees. */
function hub(c: Call): Response {
	if (c.url.endsWith("/xet-write-token")) return json({ accessToken: "xet-pass", casUrl: "https://cas-server.xethub.hf.co", exp: Math.floor(Date.now() / 1000) + 900 });
	if (c.url === "https://cas-server.xethub.hf.co/v1/shards") return json({ result: 0 });
	if (c.url.endsWith("/batch")) return json({ success: true, processed: 1, succeeded: 1, failed: [] });
	if (c.url.endsWith("/paths-info")) {
		const asked = (JSON.parse(c.body) as { paths: string[] }).paths[0];
		return json(asked === "clips/a.mp4" ? [{ type: "file", path: asked, size: 1234, xetHash: "ab".repeat(32) }] : []);
	}
	if (c.url.includes("/resolve/")) return new Response(null, { status: 302, headers: { location: "https://us.aws.cdn.hf.co/xet-bridge-us/signed?X-Amz-Signature=1" } });
	return json({ id: "acme/media", private: true });
}

function request(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): AppRequest {
	const r = new Request(url, init) as Request & { nextUrl: URL };
	r.nextUrl = new URL(url);
	return r as unknown as AppRequest;
}

// ── The connection ───────────────────────────────────────────────────────────

test("connect: signing in is offered beside typed keys, and asks only to make and use this site's own repositories", async () => {
	const methods = await huggingFaceConnect.methods({ userId: "u" });
	assert.deepEqual(methods, [
		{ id: "oauth", available: true, startPath: "/api/huggingface/auth/start" },
		{ id: "keys", available: true },
	]);
	assert.deepEqual([...HUGGINGFACE_STORAGE_SCOPES], ["openid", "profile", "contribute-repos"]);
});

test("connect: the sign-in's tokens become a connection named for the account; one without leave to make a bucket is refused", async () => {
	const tokens = { accessToken: TOKEN, refreshToken: "hf_refresh", expiresAt: Date.now() + 8 * 3600_000, scopes: ["openid", "profile", "contribute-repos"] };
	const who = stub((c) => {
		assert.equal(c.url, "https://huggingface.co/api/whoami-v2");
		assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
		return json({ type: "user", id: "6b06", name: "acme" });
	});
	const made = await huggingFaceConnectionFromTokens(tokens, who.fetch);
	assert.equal(made.method, "oauth");
	assert.equal(made.accountId, "oauth:6b06");
	assert.equal(made.displayName, "acme");
	assert.deepEqual(made.stored, { v: 2, namespace: "acme", accessToken: TOKEN, refreshToken: "hf_refresh", expiresAt: tokens.expiresAt });

	await assert.rejects(huggingFaceConnectionFromTokens({ ...tokens, scopes: ["openid", "profile"] }, who.fetch), invalid(/allow creating repositories/));
});

test("connect: a token with hours left is used as it is; one near its end is renewed and kept; a refused renewal asks to connect again", async () => {
	const fresh = { v: 2, namespace: "acme", accessToken: TOKEN, refreshToken: "hf_refresh", expiresAt: Date.now() + 6 * 3600_000 };
	const used = await huggingFaceConnect.credentials(fresh, { userId: "u" });
	assert.equal(used.stored, undefined);
	const hf = used.creds.huggingface as { namespace: string; token: string; sealedToken?: string };
	assert.equal(hf.token, TOKEN);
	assert.ok(hf.sealedToken && !hf.sealedToken.includes(TOKEN), "the sealed token never shows the token");

	// Less than the 75 minutes an upload ticket needs: renewed.
	const ending = { ...fresh, expiresAt: Date.now() + 30 * 60_000 };
	const asked: Call[] = [];
	const renew: FetchLike = async (url, init) => {
		asked.push({ url, method: init?.method ?? "GET", headers: lower(init?.headers), body: String(init?.body ?? "") });
		return json({ access_token: "hf_oauth_new", refresh_token: "hf_refresh_2", expires_in: 28800, scope: "openid profile contribute-repos" });
	};
	const renewed = await huggingFaceConnect.credentials(ending, { userId: "u", fetch: renew });
	assert.equal(asked[0].url, "https://huggingface.co/oauth/token");
	assert.match(asked[0].body, /grant_type=refresh_token&refresh_token=hf_refresh&client_id=/);
	assert.equal((renewed.creds.huggingface as { token: string }).token, "hf_oauth_new");
	assert.equal((renewed.stored as { accessToken: string; refreshToken: string }).accessToken, "hf_oauth_new");
	assert.equal((renewed.stored as { refreshToken: string }).refreshToken, "hf_refresh_2");

	const over = { ...fresh, expiresAt: Date.now() - 1000 };
	const refuse: FetchLike = async () => json({ error: "invalid_grant" }, 400);
	await assert.rejects(
		huggingFaceConnect.credentials(over, { userId: "u", fetch: refuse }),
		(e: unknown) => e instanceof StorageConnectError && e.code === "needs_reconnect",
	);
});

test("connect: the callback finishes only in the browser that started, signed in as the same account, and only then asks Hugging Face", async () => {
	const starter = "starter-account";
	const nonce = "nonce-value";
	const binding = startOAuthBinding("huggingface", 900, nonce);
	const state = `srv.${signState({ k: "huggingface", u: starter, r: "/app/settings?connect_tab=1", o: "https://app.test", t: Date.now(), n: binding.stateValue })}`;
	const cookieName = oauthBindingCookieName("huggingface", binding.stateValue);
	const url = (st: string) => `https://app.test/api/huggingface/callback?code=the-code&state=${encodeURIComponent(st)}`;
	const withCookies = (st: string, cookies: Record<string, string> = {}) =>
		({ url: url(st), nextUrl: new URL(url(st)), headers: new Headers(), cookies: { get: (name: string) => (name in cookies ? { name, value: cookies[name] } : undefined) } }) as unknown as AppRequest;
	const refused = async (cookies: Record<string, string>, pattern: RegExp) => {
		const { result, calls } = await withFetch(() => json({ error: "the callback reached the network" }, 500), () => callbackRoute(withCookies(state, cookies)));
		assert.equal(calls.length, 0, "nothing is asked of Hugging Face");
		assert.equal(result.status, 302);
		const to = new URL(result.headers.get("location") as string);
		assert.equal(to.origin, "https://app.test");
		assert.equal(to.searchParams.get("storage"), "error");
		assert.equal(to.searchParams.get("provider"), "huggingface");
		assert.match(to.searchParams.get("message") ?? "", pattern);
	};
	await refused({}, /Sign in to this site in this browser/);
	await refused({ [SESSION_COOKIE]: signSessionCookie("someone-else") }, /another browser or from another account/);
	await refused({ [SESSION_COOKIE]: signSessionCookie(starter) }, /another browser or from another account/);
	await refused({ [SESSION_COOKIE]: signSessionCookie(starter), [cookieName]: "made-up" }, /another browser or from another account/);
	// A state the start route did not make, or without its mark, never redirects.
	assert.equal((await callbackRoute(withCookies("srv.not-a-state"))).status, 400);
	assert.equal((await callbackRoute(withCookies(state.slice("srv.".length)))).status, 400);

	// The browser that started: the code is swapped with the verifier made from its cookie, which matches the challenge the start route sent.
	const { result, calls } = await withFetch(
		(c) => (c.url === "https://huggingface.co/oauth/token" ? json({ error: "invalid_grant", error_description: "stopped here" }, 400) : json({}, 500)),
		() => callbackRoute(withCookies(state, { [SESSION_COOKIE]: signSessionCookie(starter), [cookieName]: nonce })),
	);
	assert.equal(calls.length, 1);
	const sent = new URLSearchParams(calls[0].body);
	assert.equal(sent.get("code"), "the-code");
	assert.equal(sent.get("redirect_uri"), "https://app.test/oauth/hf-callback.html");
	assert.equal(sent.get("code_verifier"), huggingFaceVerifier(nonce));
	assert.equal(sent.get("client_secret"), null, "a public app: no secret");
	assert.match(new URL(result.headers.get("location") as string).searchParams.get("message") ?? "", /stopped here/);
});

// ── The writer ───────────────────────────────────────────────────────────────

test("writer: no bucket named means the site's own; a missing bucket is made private, then the test write is an empty file", async () => {
	const { location, label } = huggingFaceWriter.parseLocation({ bucket: "", prefix: "uploads" });
	assert.deepEqual(location, { namespace: null, bucket: HF_DEFAULT_BUCKET, prefix: "uploads/" });
	assert.equal(label, `Hugging Face: ${HF_DEFAULT_BUCKET}/uploads`);

	let made = false;
	const { fetch, calls } = stub((c) => {
		if (c.url === API && c.method === "GET") return made ? json({ id: "acme/media" }) : json({ error: "Not found" }, 404);
		if (c.url === API && c.method === "POST") {
			made = true;
			return json({ id: "acme/media" });
		}
		return hub(c);
	});
	const checked = await huggingFaceWriter.checkWrite(signIn(), { namespace: null, bucket: "media", prefix: "uploads/" }, { fetch });
	assert.deepEqual(checked, { namespace: "acme", bucket: "media", prefix: "uploads/" });
	assert.deepEqual(
		calls.map((c) => `${c.method} ${c.url.replace(API, "")}`),
		["GET ", "POST ", "GET /xet-write-token", "POST https://cas-server.xethub.hf.co/v1/shards", "POST /batch", "POST /batch"],
	);
	assert.equal(calls[1].body, JSON.stringify({ private: true }));
	// The bucket's storage is told the empty file exists with the pass, never the sign-in's token.
	assert.equal(calls[3].headers.authorization, "Bearer xet-pass");
	assert.equal(calls[4].body, JSON.stringify({ type: "addFile", path: "uploads/.action-editor-write-check", xetHash: EMPTY_XET_HASH }));
	assert.equal(calls[5].body, JSON.stringify({ type: "deleteFile", path: "uploads/.action-editor-write-check" }));
	for (const c of calls.filter((x) => x.url.startsWith(API))) assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
});

test("writer: a bucket the sign-in cannot see but that exists says to choose another name or use S3 keys", async () => {
	const { fetch } = stub((c) => (c.method === "GET" ? json({ error: "Not found" }, 404) : json({ error: "exists" }, 409)));
	await assert.rejects(huggingFaceWriter.checkWrite(signIn(), { namespace: "acme", bucket: "my-videos", prefix: "" }, { fetch }), invalid(/cannot use.*S3 keys/));
});

test("writer: the empty file's record is Hugging Face's own, with the time it was made", () => {
	const shard = emptyFileShard(1_797_962_864_000);
	assert.equal(shard.length, 392);
	assert.equal(new TextDecoder().decode(shard.subarray(0, 14)), "HFRepoMetaData");
	assert.equal(new DataView(shard.buffer).getBigUint64(296, true), 1_797_962_864n);
});

test("writer: the server writes an empty file (a folder's marker) and refuses bytes; stat, copy, delete and read are one Hub request each", async () => {
	const { fetch, calls } = stub(hub);
	const at = { namespace: "acme", bucket: "media", prefix: "clips/" };

	// S3's "name/" folder marker becomes an empty file inside the folder.
	const folder = await huggingFaceWriter.upload(signIn(), at, { name: "New folder/", contentType: "application/x-directory", bytes: new ArrayBuffer(0) }, { fetch });
	assert.deepEqual(folder, { namespace: "acme", bucket: "media", key: "clips/New folder/" });
	assert.equal(calls.at(-1)?.body, JSON.stringify({ type: "addFile", path: "clips/New folder/.keep", xetHash: EMPTY_XET_HASH }));

	await assert.rejects(
		huggingFaceWriter.upload(signIn(), at, { name: "a.mp4", contentType: "video/mp4", bytes: new Uint8Array([1, 2, 3]).buffer }, { fetch }),
		(e: unknown) => e instanceof StorageConnectError && /only your own pages can upload there/.test(e.message),
	);

	const ref = { namespace: "acme", bucket: "media", key: "clips/a.mp4" };
	assert.deepEqual(await huggingFaceWriter.stat(signIn(), ref, { fetch }), { size: 1234 });
	assert.equal(await huggingFaceWriter.stat(signIn(), { ...ref, key: "clips/missing.mp4" }, { fetch }), null);

	const copied = await huggingFaceWriter.copy?.(signIn(), ref, { namespace: "acme", bucket: "media", key: "clips/b.mp4" }, { fetch });
	assert.deepEqual(copied, { namespace: "acme", bucket: "media", key: "clips/b.mp4" });
	assert.equal(
		calls.at(-1)?.body,
		JSON.stringify({ type: "copyFile", path: "clips/b.mp4", xetHash: "ab".repeat(32), sourceRepoType: "bucket", sourceRepoId: "acme/media" }),
	);

	await huggingFaceWriter.remove?.(signIn(), ref, { fetch });
	assert.equal(calls.at(-1)?.body, JSON.stringify({ type: "deleteFile", path: "clips/a.mp4" }));
	await huggingFaceWriter.remove?.(signIn(), { ...ref, key: "clips/New folder/" }, { fetch });
	assert.equal(calls.at(-1)?.body, JSON.stringify({ type: "deleteFile", path: "clips/New folder/.keep" }));

	const { result: read, calls: readCalls } = await withFetch(hub, () => huggingFaceWriter.read(signIn(), { ...ref, key: "clips/a b é.mp4" }));
	assert.deepEqual(read, { url: "https://us.aws.cdn.hf.co/xet-bridge-us/signed?X-Amz-Signature=1", portable: true });
	assert.equal(readCalls[0].url, "https://huggingface.co/buckets/acme/media/resolve/clips/a%20b%20%C3%A9.mp4");
	assert.equal(readCalls[0].headers.authorization, `Bearer ${TOKEN}`);
});

// ── A page's upload ──────────────────────────────────────────────────────────

test("upload: a page is offered a Xet upload with a ticket for one path; the ticket never shows the token", async () => {
	const offer = await huggingFaceWriter.directUpload(signIn(), { namespace: "acme", bucket: "media", prefix: "clips/" }, { name: "a é.mp4", contentType: "video/mp4" });
	assert.equal(offer.url, HF_HUB_UPLOAD_PATH);
	assert.equal(offer.method, "POST");
	assert.deepEqual(offer.ref, { namespace: "acme", bucket: "media", key: "clips/a é.mp4" });
	assert.equal(offer.headers[XET_UPLOAD_HEADERS.repo], "buckets/acme/media");
	assert.equal(offer.headers[XET_UPLOAD_HEADERS.path], encodeURIComponent("clips/a é.mp4"));
	assert.ok(isXetUpload({ upload_headers: offer.headers }));
	assert.ok(!isXetUpload({ upload_headers: { "Content-Type": "video/mp4" } }));
	assert.match(offer.headers.Authorization, /^Bearer hf_/);
	assert.ok(!JSON.stringify(offer).includes(TOKEN));
	assert.ok(!Buffer.from(offer.headers.Authorization.split(".")[0].slice("Bearer hf_".length), "base64url").toString().includes(TOKEN));

	const ticket = readHubUploadTicket(offer.headers.Authorization, { namespace: "acme", bucket: "media" });
	assert.deepEqual(ticket, { namespace: "acme", bucket: "media", path: "clips/a é.mp4", token: TOKEN });
	// Another bucket, a changed ticket, one out of date, and no ticket at all.
	assert.equal(readHubUploadTicket(offer.headers.Authorization, { namespace: "acme", bucket: "other" }), null);
	assert.equal(readHubUploadTicket(`${offer.headers.Authorization.slice(0, -2)}xx`, { namespace: "acme", bucket: "media" }), null);
	assert.equal(readHubUploadTicket(offer.headers.Authorization, { namespace: "acme", bucket: "media" }, Date.now() + 2 * 3600_000), null);
	assert.equal(readHubUploadTicket(`Bearer ${TOKEN}`, { namespace: "acme", bucket: "media" }), null);
	const past = hubUploadOffer({ namespace: "acme", bucket: "media" }, "x", sealHubToken("acme", TOKEN), Date.now() - 2 * 3600_000);
	assert.equal(readHubUploadTicket(past.headers.Authorization, { namespace: "acme", bucket: "media" }), null);

	// A connection read off the server has no sealed token: no ticket can be made.
	await assert.rejects(
		huggingFaceWriter.directUpload({ huggingface: { namespace: "acme", token: TOKEN } }, { namespace: "acme", bucket: "media", prefix: "" }, { name: "a.mp4", contentType: "video/mp4" }),
		(e: unknown) => e instanceof StorageConnectError,
	);
});

test("upload routes: the pass is fetched with the real token; the file is added only at the ticket's path, one line, nothing else", async () => {
	const offer = hubUploadOffer({ namespace: "acme", bucket: "media" }, "clips/a.mp4", sealHubToken("acme", TOKEN));
	const auth = { authorization: offer.headers.Authorization };
	const params = { params: Promise.resolve({ namespace: "acme", bucket: "media" }) };
	const base = "https://app.test/api/huggingface/hub/api/buckets/acme/media";

	const pass = await withFetch(hub, () => passRoute(request(`${base}/xet-write-token`, { headers: { ...auth, "x-xet-session-id": "s1" } }), params));
	assert.equal(pass.result.status, 200);
	assert.equal(((await pass.result.json()) as { accessToken: string }).accessToken, "xet-pass");
	assert.equal(pass.calls[0].url, `${API}/xet-write-token`);
	assert.equal(pass.calls[0].headers.authorization, `Bearer ${TOKEN}`);
	assert.equal(pass.calls[0].headers["x-xet-session-id"], "s1");

	const post = (body: string, headers: Record<string, string> = auth, where = params) =>
		withFetch(hub, () => batchRoute(request(`${base}/batch`, { method: "POST", headers: { ...headers, "content-type": "application/x-ndjson" }, body }), where));
	const hash = "cd".repeat(32);
	const added = await post(JSON.stringify({ type: "addFile", path: "clips/a.mp4", xetHash: hash, mode: 33188 }));
	assert.equal(added.result.status, 200);
	assert.equal(added.calls.length, 1);
	assert.equal(added.calls[0].url, `${API}/batch`);
	assert.equal(added.calls[0].headers.authorization, `Bearer ${TOKEN}`);
	// Rebuilt from its checked parts: nothing else the page sent goes on.
	assert.equal(added.calls[0].body, JSON.stringify({ type: "addFile", path: "clips/a.mp4", xetHash: hash }));

	for (const [what, body] of [
		["another path", JSON.stringify({ type: "addFile", path: "clips/other.mp4", xetHash: hash })],
		["a delete", JSON.stringify({ type: "deleteFile", path: "clips/a.mp4" })],
		["a copy", JSON.stringify({ type: "copyFile", path: "clips/a.mp4", xetHash: hash, sourceRepoType: "bucket", sourceRepoId: "acme/media" })],
		["two lines", [JSON.stringify({ type: "addFile", path: "clips/a.mp4", xetHash: hash }), JSON.stringify({ type: "deleteFile", path: "x" })].join("\n")],
		["a hash that is not one", JSON.stringify({ type: "addFile", path: "clips/a.mp4", xetHash: "nope" })],
		["not JSON", "addFile clips/a.mp4"],
	] as const) {
		const refused = await post(body);
		assert.equal(refused.result.status, 403, what);
		assert.equal(refused.calls.length, 0, `${what}: Hugging Face is not asked`);
	}

	const good = JSON.stringify({ type: "addFile", path: "clips/a.mp4", xetHash: hash });
	for (const [what, headers, where] of [
		["no ticket", {}, params],
		["the token itself", { authorization: `Bearer ${TOKEN}` }, params],
		["another bucket's address", auth, { params: Promise.resolve({ namespace: "acme", bucket: "other" }) }],
	] as const) {
		const refused = await post(good, headers as Record<string, string>, where);
		assert.equal(refused.result.status, 401, what);
		assert.equal(refused.calls.length, 0, `${what}: Hugging Face is not asked`);
	}
	const noPass = await withFetch(hub, () => passRoute(request(`${base}/xet-write-token`), params));
	assert.equal(noPass.result.status, 401);
	assert.equal(noPass.calls.length, 0);
});

test("upload: the sender speaks Xet to the offer's address: a pass, the chunks to the store, then the file by its hash", async () => {
	const to = {
		upload_url: `https://app.test${HF_HUB_UPLOAD_PATH}`,
		upload_method: "POST" as const,
		upload_headers: { [XET_UPLOAD_HEADERS.protocol]: "xet", [XET_UPLOAD_HEADERS.repo]: "buckets/acme/media", [XET_UPLOAD_HEADERS.path]: encodeURIComponent("clips/a é.bin"), Authorization: "Bearer hf_ticket" },
	};
	const file = new Blob([new Uint8Array(70_000).map((_, i) => (i * 31) % 251)]);
	const ours = "https://app.test/api/huggingface/hub/api/buckets/acme/media";
	const sent = await withFetch(
		(c) => {
			if (c.url === `${ours}/xet-write-token`) return json({ accessToken: "xet-pass", casUrl: "https://cas.test", exp: Math.floor(Date.now() / 1000) + 900 });
			// The store is asked first whether it already holds a chunk (it does not), then sent the rest.
			if (c.url.startsWith("https://cas.test/")) return c.method === "GET" ? json({ error: "not found" }, 404) : json({ result: 0, was_inserted: true });
			if (c.url === `${ours}/batch`) return json({ success: true, processed: 1, succeeded: 1, failed: [] });
			return json({ error: "unexpected" }, 500);
		},
		() => sendDirectUpload(to, file),
	);
	assert.equal(sent.result.status, 200);
	const urls = sent.calls.map((c) => `${c.method} ${c.url.replace(/[0-9a-f]{64}/, "<hash>")}`);
	assert.equal(urls[0], `GET ${ours}/xet-write-token`);
	assert.ok(urls.includes("POST https://cas.test/v1/xorbs/default/<hash>"));
	assert.ok(urls.includes("POST https://cas.test/v1/shards"));
	assert.equal(urls.at(-1), `POST ${ours}/batch`);
	// This site's two requests carry the ticket; the store gets the pass.
	for (const c of sent.calls) assert.equal(c.headers.authorization, c.url.startsWith(ours) ? "Bearer hf_ticket" : "Bearer xet-pass");
	const line = JSON.parse(sent.calls.at(-1)?.body ?? "{}") as { type: string; path: string; xetHash: string };
	assert.equal(line.type, "addFile");
	assert.equal(line.path, "clips/a é.bin");
	assert.match(line.xetHash, /^[0-9a-f]{64}$/);

	// A refused ticket comes back as an answer to check, like a refused PUT.
	const refused = await withFetch(
		() => json({ error: "This upload address has run out. Start the upload again." }, 401),
		() => sendDirectUpload({ ...to, upload_headers: { ...to.upload_headers, [XET_UPLOAD_HEADERS.repo]: "buckets/acme/other" } }, file),
	);
	assert.equal(refused.result.ok, false);
	assert.equal(refused.result.status, 401);
});

// ── Reading ──────────────────────────────────────────────────────────────────

test("reader: a signed-in connection lists a private bucket through the Hub, hides folder markers, and reads by a signed address", async () => {
	const { fetch, calls } = stub((c) => {
		if (c.url.includes("/tree")) {
			return json([
				{ type: "directory", path: "clips/New folder" },
				{ type: "file", path: "clips/.keep", size: 0, xetHash: EMPTY_XET_HASH },
				{ type: "file", path: "clips/a.mp4", size: 1234, uploadedAt: "2026-12-22T17:52:34.805Z" },
			]);
		}
		return hub(c);
	});
	const reader = huggingFaceShareReader(
		{ provider: "huggingface", url: "hf://buckets/acme/media/clips/", kind: "bucket", namespace: "acme", name: "media", revision: null, path: "clips/" },
		{ fetch, token: TOKEN },
	);
	const items = await reader.list("clips/");
	assert.deepEqual(
		items.map((i) => `${i.type}:${i.id}`),
		["folder:clips/New folder/", "file:clips/a.mp4"],
	);
	assert.ok(calls.every((c) => c.headers.authorization === `Bearer ${TOKEN}`));
	assert.ok(calls.every((c) => c.url.startsWith("https://huggingface.co/")), "only the Hub is asked, never the S3 endpoint");
	const read = await reader.read({ id: "clips/a.mp4", name: "a.mp4" });
	assert.equal(read.url, "https://us.aws.cdn.hf.co/xet-bridge-us/signed?X-Amz-Signature=1");
	assert.equal(read.portable, true);
});

// ── What must not be handed a Xet upload ─────────────────────────────────────

test("wiring: an agent and the training form are never handed a Xet upload; the callback page forwards a storage sign-in; the server build leaves the library out", () => {
	const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
	assert.match(read("lib/mcp/tools/sources.ts"), /if \(isXetUpload\(offer\)\) \{\s*throw new McpToolError\(/);
	assert.match(read("lib/training/admin.ts"), /if \(direct\.form \|\| isXetUpload\(\{ upload_headers: direct\.headers \}\)\) \{\s*throw new TrainingInputError\(/);
	assert.match(read("public/oauth/hf-callback.html"), /indexOf\("srv\."\) === 0\) \{\s*location\.replace\("\/api\/huggingface\/callback" \+ location\.search\);/);
	assert.match(read("src/web/vite-browser-only.ts"), /"@huggingface\/hub",/);
	// Every client that sends an offer goes through the one sender, so each speaks Xet.
	for (const file of ["lib/editor/export-bridge.ts", "lib/storage/app-upload.ts", "app/(shared)/upload/upload-client.tsx", "packages/actioneditor-editor/services/model-save.ts"]) {
		assert.match(read(file), /sendDirectUpload\(/, file);
	}
});
