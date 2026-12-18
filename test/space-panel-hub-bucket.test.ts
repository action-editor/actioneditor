// The Space control page's bucket through Hugging Face sign-in (workers/browser-editor-space/node-direct/panel/hub-bucket.ts
// and the grant in panel/auth.ts): the token is kept in an encrypted cookie and in memory, the owner's buckets are
// listed, one is picked, checked with a small write, files go up through @huggingface/hub (faked here) and come back
// through /buckets/<id>/resolve. Hugging Face itself is faked.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PanelAuth } from "../workers/browser-editor-space/node-direct/panel/auth";
import { bucketId, HubBucket, listBuckets } from "../workers/browser-editor-space/node-direct/panel/hub-bucket";

const ENV = { SPACE_ID: "me/space", OAUTH_CLIENT_ID: "cid", OAUTH_CLIENT_SECRET: "csecret", SPACE_SIGNING_SECRET: "sign", HF_SPACE_OWNER: "me" };

function fakeHub(opts: { buckets?: string[]; status?: number } = {}) {
	const stored = new Map<string, Uint8Array>();
	const uploads: string[] = [];
	const fetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
		const auth = new Headers(init.headers).get("authorization");
		if (auth !== "Bearer hf_oauth_token") return new Response("", { status: 401 });
		const url = new URL(input);
		assert.equal(url.host, "huggingface.co");
		if (opts.status) return new Response("", { status: opts.status });
		const list = /^\/api\/buckets\/([^/]+)$/.exec(url.pathname);
		if (list) return Response.json((opts.buckets ?? []).filter((b) => b.startsWith(`${list[1]}/`)).map((id) => ({ id, private: true })));
		const info = /^\/api\/buckets\/([^/]+\/[^/]+)$/.exec(url.pathname);
		if (info) return (opts.buckets ?? []).includes(info[1]) ? Response.json({ id: info[1] }) : new Response("", { status: 404 });
		const get = /^\/buckets\/([^/]+\/[^/]+)\/resolve\/(.+)$/.exec(url.pathname);
		if (get) {
			const b = stored.get(`${get[1]}:${decodeURIComponent(get[2])}`);
			return b ? new Response(b as BodyInit) : new Response("", { status: 404 });
		}
		return new Response("", { status: 400 });
	};
	const hub = async () => ({
		uploadFile: async (p: { repo: { type: string; name: string }; accessToken: string; file: { path: string; content: Blob } }) => {
			assert.equal(p.repo.type, "bucket");
			assert.equal(p.accessToken, "hf_oauth_token");
			uploads.push(`${p.repo.name}:${p.file.path}`);
			stored.set(`${p.repo.name}:${p.file.path}`, new Uint8Array(await p.file.content.arrayBuffer()));
		},
	});
	return { fetch, hub, stored, uploads };
}

function cookieOf(setCookie: string): string {
	return setCookie.split(";")[0];
}

test("bucket ids: owner/name only", () => {
	assert.equal(bucketId("me/my-videos"), "me/my-videos");
	assert.equal(bucketId(" me/my-videos "), "me/my-videos");
	for (const bad of ["my-videos", "me/a/b", "../x", "me/..", "me/a--b", "", "me/"]) assert.equal(bucketId(bad), null, bad);
});

test("the grant cookie is encrypted, read back, carries the picked bucket and ends", () => {
	const auth = new PanelAuth("https://me-space.hf.space", ENV);
	const exp = Math.floor(Date.now() / 1000) + 3600;
	const set = auth.grantCookie({ token: "hf_oauth_token", exp, user: "me" });
	assert.ok(!set.includes("hf_oauth_token"), "the token is not readable in the cookie");
	assert.match(set, /HttpOnly/);
	assert.match(set, /Secure/);
	const g = auth.grant(cookieOf(set));
	assert.equal(g?.token, "hf_oauth_token");
	assert.equal(auth.latestGrant()?.token, "hf_oauth_token", "kept in memory for jobs with nobody on the page");
	assert.ok(g);
	const picked = auth.pickBucket(g, "me/my-videos");
	assert.equal(auth.grant(cookieOf(picked))?.bucket, "me/my-videos");
	// Another Space (another secret) cannot read it.
	const other = new PanelAuth("https://me-space.hf.space", { ...ENV, SPACE_SIGNING_SECRET: "other" });
	assert.equal(other.grant(cookieOf(set)), null);
	// Tampered or expired: nothing.
	const v = cookieOf(set);
	assert.equal(auth.grant(`${v.slice(0, -3)}AAA`), null);
	const old = new PanelAuth("https://me-space.hf.space", ENV);
	assert.equal(old.grant(cookieOf(old.grantCookie({ token: "t", exp: Math.floor(Date.now() / 1000) - 5, user: "me" }))), null);
	// Signing out clears both cookies.
	const out = auth.signOut();
	assert.equal(out.length, 2);
	assert.ok(out.every((c) => /Max-Age=0/.test(c)));
});

test("sign-in asks to write repos", () => {
	const auth = new PanelAuth("https://me-space.hf.space", ENV);
	const { location } = auth.start();
	assert.equal(new URL(location).searchParams.get("scope"), "openid profile write-repos");
});

test("listing: the user's buckets, sorted; an ended sign-in says so", async () => {
	const h = fakeHub({ buckets: ["me/zz", "me/action-editor-studio", "other/x"] });
	assert.deepEqual(await listBuckets("hf_oauth_token", "me", h.fetch), ["me/action-editor-studio", "me/zz"]);
	assert.deepEqual(await listBuckets("hf_oauth_token", "nobody", h.fetch), []);
	await assert.rejects(listBuckets("hf_wrong", "me", h.fetch), /sign-in has ended/);
});

test("pick, check, save from disk, read back, and the job list", async () => {
	const h = fakeHub({ buckets: ["me/my-videos"] });
	const logs: string[] = [];
	const b = new HubBucket("me/my-videos", () => "hf_oauth_token", (l) => logs.push(l), { fetch: h.fetch, hub: h.hub });
	assert.equal(b.ready(), false);
	assert.equal((await b.check()).state, "ready");
	assert.deepEqual(h.uploads, ["me/my-videos:.action-editor/write-check"]);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hubb-"));
	const file = path.join(dir, "blob");
	fs.writeFileSync(file, "video bytes");
	const never = (): AsyncIterable<Uint8Array> => ({
		[Symbol.asyncIterator]() {
			throw new Error("read from disk, not the stream");
		},
	});
	const key = await b.save("2026-12-06/120000-narrate-abc/narration.mp3", 11, "audio/mpeg", never(), file);
	assert.equal(key, "2026-12-06/120000-narrate-abc/narration.mp3");
	async function* chunks(): AsyncGenerator<Uint8Array> {
		yield new TextEncoder().encode("ab");
		yield new TextEncoder().encode("c");
	}
	await b.save("x/streamed.txt", 3, "text/plain", chunks());
	await assert.rejects(b.save("x/short.txt", 5, "text/plain", chunks()), /not 5/);
	const got = await b.open(key);
	assert.equal(await got.response.text(), "video bytes");
	await b.saveHistory([{ id: "1" }]);
	assert.deepEqual(await b.loadHistory(), [{ id: "1" }]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("no bucket, an ended sign-in, or no sign-in after a restart: a reason, not a crash", async () => {
	const h = fakeHub({ buckets: [] });
	const missing = new HubBucket("me/gone", () => "hf_oauth_token", () => {}, { fetch: h.fetch, hub: h.hub });
	const s1 = await missing.check();
	assert.equal(s1.state, "error");
	assert.match(s1.state === "error" ? s1.error : "", /no bucket me\/gone.*new-bucket/);
	const ended = new HubBucket("me/my-videos", () => "hf_wrong", () => {}, { fetch: h.fetch, hub: h.hub });
	const s2 = await ended.check();
	assert.match(s2.state === "error" ? s2.error : "", /sign-in has ended/);
	const none = new HubBucket("me/my-videos", () => null, () => {}, { fetch: h.fetch, hub: h.hub });
	const s3 = await none.check();
	assert.match(s3.state === "error" ? s3.error : "", /sign in again/);
	assert.equal(await none.loadHistory(), null);
	await none.saveHistory([]); // no token: skipped quietly
	await assert.rejects(none.save("a", 1, "text/plain", (async function* () {})()), /No bucket is ready/);
	// A refused write is said plainly.
	const refusing = new HubBucket("me/my-videos", () => "hf_oauth_token", () => {}, {
		fetch: fakeHub({ buckets: ["me/my-videos"] }).fetch,
		hub: async () => ({
			uploadFile: async () => {
				throw new Error("Forbidden: 403");
			},
		}),
	});
	const s4 = await refusing.check();
	assert.match(s4.state === "error" ? s4.error : "", /may not write to me\/my-videos/);
});
