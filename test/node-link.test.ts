/**
 * Node link stage 1: keys, signed requests, pairing,
 * the job queue and its leases, blobs that resume after a cut, and two nodes on
 * real loopback HTTP running a job A → B → A with a 50 MB input.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes as nodeRandom } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fromBase64Url, sha256Hex, toBase32, toBase64Url, ulid } from "../lib/node-link/bytes";
import { NodeClient, NodeLinkError } from "../lib/node-link/client";
import { generateIdentity, loadIdentity, nodeIdOf, saveIdentity } from "../lib/node-link/identity";
import { LinkNode, type ToolFn } from "../lib/node-link/node";
import { FileBlobStore, fileNodeState } from "../lib/node-link/node/files";
import { serveNode } from "../lib/node-link/node/http";
import { encodeInvite, PairingOffers, pairingLink, parseInvite } from "../lib/node-link/pairing";
import { JOB_ID, LEASE_MS, MAX_ATTEMPTS, NODE_ID, SIG_HEADER } from "../lib/node-link/protocol";
import { NonceCache, parseSigHeader, signRequest, verifyRequest } from "../lib/node-link/sign";
import { BlobHashError, BlobOffsetError, type BlobStore, JobConflict, JobQueue, MemoryBlobStore } from "../lib/node-link/stores";

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `node-link-${name}-`));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

test("bytes: base32, base64url and ULIDs", () => {
	assert.equal(toBase32(new Uint8Array([0xff, 0x00])), "74aa");
	const r = new Uint8Array(nodeRandom(37));
	assert.deepEqual(fromBase64Url(toBase64Url(r)), r);
	const a = ulid(1_700_000_000_000);
	const b = ulid(1_700_000_000_001);
	assert.match(a, JOB_ID);
	assert.ok(a.slice(0, 10) < b.slice(0, 10), "time part sorts");
});

test("identity: node id from the key, saved and loaded", async () => {
	const id = await generateIdentity({ extractable: true });
	assert.match(id.nodeId, NODE_ID);
	assert.equal(await nodeIdOf(id.pubkey), id.nodeId);
	const again = await loadIdentity(await saveIdentity(id));
	assert.equal(again.nodeId, id.nodeId);
	const header = await signRequest(again, id.nodeId, "GET", "/node/hello", null);
	const parts = parseSigHeader(header);
	assert.ok(parts);
	assert.equal(await verifyRequest({ parts, self: id.nodeId, publicKey: id.publicKey, method: "GET", pathAndQuery: "/node/hello", body: new Uint8Array(), nonces: new NonceCache() }), null);
});

test("signatures: body, target node, clock and replay are all checked", async () => {
	const a = await generateIdentity();
	const b = await generateIdentity();
	const body = new TextEncoder().encode('{"x":1}');
	const nonces = new NonceCache();
	const check = async (header: string, over: Partial<{ self: string; body: Uint8Array; path: string; now: number }> = {}) => {
		const parts = parseSigHeader(header);
		assert.ok(parts);
		return verifyRequest({ parts, self: over.self ?? b.nodeId, publicKey: a.publicKey, method: "POST", pathAndQuery: over.path ?? "/node/jobs", body: over.body ?? body, nonces, now: over.now });
	};
	assert.equal(await check(await signRequest(a, b.nodeId, "POST", "/node/jobs", body)), null);
	assert.equal(await check(await signRequest(a, b.nodeId, "POST", "/node/jobs", body), { body: new TextEncoder().encode('{"x":2}') }), "bad-signature");
	assert.equal(await check(await signRequest(a, b.nodeId, "POST", "/node/jobs", body), { path: "/node/jobs?x=1" }), "bad-signature");
	assert.equal(await check(await signRequest(a, a.nodeId, "POST", "/node/jobs", body)), "wrong-node");
	assert.equal(await check(await signRequest(a, b.nodeId, "POST", "/node/jobs", body, Date.now() - 10 * 60_000)), "clock");
	const once = await signRequest(a, b.nodeId, "POST", "/node/jobs", body);
	assert.equal(await check(once), null);
	assert.equal(await check(once), "replay");
	assert.equal(parseSigHeader("v1.nope"), null);
	assert.equal(parseSigHeader(null), null);
});

test("pairing links and one-time codes", () => {
	const invite = { v: 1 as const, u: "https://me-space.hf.space", n: "a".repeat(26), c: "c".repeat(24) };
	const link = pairingLink("https://www.actioneditor.com/", invite);
	assert.equal(link, `https://www.actioneditor.com/#pair=${encodeInvite(invite)}`);
	assert.deepEqual(parseInvite(link), invite);
	assert.deepEqual(parseInvite(encodeInvite(invite)), invite);
	assert.equal(parseInvite(encodeInvite({ ...invite, u: "http://example.com" })), null, "plain http only on loopback");
	assert.ok(parseInvite(encodeInvite({ ...invite, u: "http://127.0.0.1:4000" })));
	assert.equal(parseInvite("#pair=!!!"), null);
	const offers = new PairingOffers();
	const code = offers.create(["echo"], 1000, 500);
	assert.deepEqual(offers.take(code, 1200), ["echo"]);
	assert.equal(offers.take(code, 1200), null, "used once");
	const late = offers.create(["echo"], 1000, 500);
	assert.equal(offers.take(late, 1600), null, "ran out");
});

test("job queue: same id returns the same job, FIFO claims, leases, cancel, waits", async () => {
	const q = new JobQueue();
	const sub = { jobId: ulid(), tool: "echo", args: { a: 1 } };
	const first = await q.submit("peer", sub, 1000);
	assert.equal(first.created, true);
	assert.equal((await q.submit("peer", sub, 1001)).created, false);
	await assert.rejects(q.submit("peer", { ...sub, args: { a: 2 } }), JobConflict);
	await assert.rejects(q.submit("other", sub), JobConflict);
	const second = await q.submit("peer", { jobId: ulid(), tool: "echo", args: {} }, 2000);
	assert.equal(q.view(second.job).position, 1);

	assert.equal(q.claim((t) => t === "other"), null);
	const c = q.claim(() => true, 3000);
	assert.equal(c?.jobId, sub.jobId);
	assert.equal(c?.state, "running");

	// The runner goes quiet: the job goes back to the queue, and fails after MAX_ATTEMPTS.
	let now = 3000;
	for (let i = 1; i < MAX_ATTEMPTS; i++) {
		now += LEASE_MS + 1;
		q.sweep(now);
		assert.equal(q.get(sub.jobId)?.state, "queued");
		assert.equal(q.claim((t) => t === "echo", now)?.jobId, sub.jobId);
	}
	now += LEASE_MS + 1;
	q.sweep(now);
	assert.equal(q.get(sub.jobId)?.state, "failed");

	const before = q.get(second.job.jobId)?.version ?? 0;
	const waited = q.waitForChange(second.job.jobId, before, 5000);
	q.cancel(second.job.jobId);
	await waited;
	assert.equal(q.get(second.job.jobId)?.state, "cancelled");
});

async function blobStoreChecks(store: BlobStore) {
	const data = new Uint8Array(nodeRandom(1000));
	const h = sha(data);
	await store.begin(h, data.length);
	await store.write(h, 0, data.subarray(0, 400));
	await assert.rejects(store.write(h, 0, data.subarray(0, 400)), (e: unknown) => e instanceof BlobOffsetError && e.received === 400);
	assert.deepEqual(await store.stat(h), { size: 1000, received: 400, complete: false });
	assert.equal((await store.write(h, 400, data.subarray(400))).complete, true);
	assert.deepEqual(await store.read(h, 10, 20), data.subarray(10, 20));

	const bad = "0".repeat(64);
	await store.begin(bad, 3);
	await assert.rejects(store.write(bad, 0, new Uint8Array([1, 2, 3])), BlobHashError);
	assert.equal(await store.stat(bad), null, "a blob that failed its hash is dropped");

	const empty = sha(new Uint8Array());
	assert.equal((await store.begin(empty, 0)).complete, true);
	assert.equal(await store.putWhole(data), h);
}

test("blob stores fill in order and check the hash (memory and files)", async () => {
	await blobStoreChecks(new MemoryBlobStore());
	const dir = tmp("blobs");
	await blobStoreChecks(new FileBlobStore(dir));
	// The file store keeps a partial blob across a restart.
	const data = new Uint8Array(nodeRandom(100));
	const h = sha(data);
	await new FileBlobStore(dir).begin(h, 100);
	await new FileBlobStore(dir).write(h, 0, data.subarray(0, 60));
	assert.deepEqual(await new FileBlobStore(dir).stat(h), { size: 100, received: 60, complete: false });
	fs.rmSync(dir, { recursive: true, force: true });
});

/** A fetch that fails the n-th request matching `when`, the way a dropped connection does. */
function cutting(when: (url: string, init?: RequestInit) => boolean, failOn: number[]) {
	let seen = 0;
	const state = { cuts: 0 };
	const log: { url: string; bytes: number }[] = [];
	const f: typeof fetch = async (input, init) => {
		const url = String(input);
		if (when(url, init)) {
			seen++;
			if (failOn.includes(seen)) {
				state.cuts++;
				throw new TypeError("fetch failed (cut by test)");
			}
			log.push({ url, bytes: init?.body instanceof Uint8Array ? init.body.length : 0 });
		}
		return fetch(input, init);
	};
	return { fetch: f, log, state };
}

async function twoNodes(tools: Record<string, ToolFn>, fetchA?: typeof fetch) {
	const dirA = tmp("a");
	const dirB = tmp("b");
	const sa = await fileNodeState(dirA);
	const sb = await fileNodeState(dirB);
	const a = new LinkNode({ ...sa, name: "laptop", kind: "desktop", fetch: fetchA });
	const b = new LinkNode({ ...sb, name: "space", kind: "space", tools });
	const servedA = await serveNode((r) => a.handle(r));
	const servedB = await serveNode((r) => b.handle(r));
	b.start();
	const invite = b.invite(servedB.url, ["hash_and_reverse", "slow", "asks"]);
	const peerB = await a.join(parseInvite(pairingLink("https://www.actioneditor.com", invite)) ?? invite, { allowYou: [], urls: [servedA.url] });
	return {
		a,
		b,
		servedA,
		servedB,
		peerB,
		async close() {
			await b.stop();
			await servedA.close();
			await servedB.close();
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
		},
	};
}

const hashAndReverse: ToolFn = async (ctx) => {
	const ref = ctx.inputs[0];
	const bytes = await ctx.readInput(ref);
	ctx.progress(0.5, "hashed");
	const reversed = bytes.slice().reverse();
	const out = await ctx.putOutput(reversed, "application/octet-stream");
	return { inputSha: await sha256Hex(bytes), outputSha: out.sha256 };
};

test("A → B → A over loopback HTTP: 50 MB pushed with a cut, job run, result pulled with a cut", { timeout: 120_000 }, async () => {
	const SIZE = 50 * 1024 * 1024;
	const blob = new Uint8Array(nodeRandom(SIZE));
	const h = sha(blob);
	const cut = cutting((u, init) => u.includes("/node/blobs/") && !u.endsWith("/status") && (init?.method === "PUT" || init?.method === "GET"), [3, 9]);
	const t = await twoNodes({ hash_and_reverse: hashAndReverse }, cut.fetch);
	try {
		const b = t.a.client(t.peerB.nodeId);
		assert.equal((await b.hello()).name, "space");

		// Push: the 3rd piece is cut; the client asks what arrived and goes on from there.
		await b.pushBlob(h, SIZE, async (s, e) => blob.subarray(s, e), { backoffMs: 10 });
		const putBytes = cut.log.filter((l) => l.bytes > 0).reduce((n, l) => n + l.bytes, 0);
		assert.equal(putBytes, SIZE, "no byte was sent twice");
		assert.deepEqual(await b.blobStatus(h), { size: SIZE, received: SIZE, complete: true });

		const jobId = ulid();
		const sub = { jobId, tool: "hash_and_reverse", args: {}, inputs: [{ sha256: h, size: SIZE }] };
		const queued = await b.submit(sub);
		assert.ok(queued.state === "queued" || queued.state === "running");
		assert.equal((await b.submit(sub)).jobId, jobId, "sending again returns the same job");
		const seen: string[] = [];
		const done = await b.waitDone(jobId, { onChange: (v) => seen.push(v.state) });
		assert.equal(done.state, "done", done.result?.error);
		const value = done.result?.value as { inputSha: string; outputSha: string };
		assert.equal(value.inputSha, h);
		const out = done.result?.outputs?.[0];
		assert.ok(out);

		// Pull: the 9th blob request (a GET piece) is cut and resumed with a Range.
		const mine = new MemoryBlobStore();
		await b.pullBlob(out.sha256, out.size, mine, { backoffMs: 10 });
		const back = await mine.read(out.sha256, 0, out.size);
		assert.equal(sha(back), value.outputSha);
		assert.deepEqual(back.subarray(0, 16), blob.subarray(SIZE - 16).reverse());
		assert.equal(cut.state.cuts, 2, "both cuts happened");
	} finally {
		await t.close();
	}
});

test("B fetches an input from A when A only offered it", { timeout: 60_000 }, async () => {
	const t = await twoNodes({ hash_and_reverse: hashAndReverse });
	try {
		const data = new Uint8Array(nodeRandom(3 * 1024 * 1024));
		const h = await t.a.opts.blobs.putWhole(data);
		// B is paired with A (A trusts B through the pairing), and A offers the blob to B only.
		const b = t.a.client(t.peerB.nodeId);
		const jobId = ulid();
		await b.submit({ jobId, tool: "hash_and_reverse", args: {}, inputs: [{ sha256: h, size: data.length, at: [{ nodeId: t.a.nodeId, url: t.servedA.url }] }] });
		let done = await b.waitDone(jobId);
		assert.equal(done.state, "failed", "not offered yet: B may not read it");
		assert.match(done.result?.error ?? "", /could not be fetched/);
		t.a.offer(h, t.peerB.nodeId);
		const again = ulid();
		await b.submit({ jobId: again, tool: "hash_and_reverse", args: {}, inputs: [{ sha256: h, size: data.length, at: [{ nodeId: t.a.nodeId, url: t.servedA.url }] }] });
		done = await b.waitDone(again);
		assert.equal(done.state, "done", done.result?.error);
		assert.equal((done.result?.value as { inputSha: string }).inputSha, h);
	} finally {
		await t.close();
	}
});

test("refusals: unpaired caller, tool not allowed, unknown tool, replayed request, someone else's job", { timeout: 30_000 }, async () => {
	const t = await twoNodes({ hash_and_reverse: hashAndReverse, never_allowed: async () => 1 });
	try {
		const stranger = await generateIdentity();
		const s = new NodeClient(stranger, { nodeId: t.b.nodeId, url: t.servedB.url });
		await assert.rejects(s.hello(), (e: unknown) => e instanceof NodeLinkError && e.status === 401);

		const b = t.a.client(t.peerB.nodeId);
		await assert.rejects(b.submit({ jobId: ulid(), tool: "never_allowed", args: {} }), (e: unknown) => e instanceof NodeLinkError && e.status === 403);
		await assert.rejects(b.submit({ jobId: ulid(), tool: "slow", args: {} }), (e: unknown) => e instanceof NodeLinkError && e.status === 404);
		await assert.rejects(b.submit({ jobId: "not-a-ulid", tool: "hash_and_reverse", args: {} }), (e: unknown) => e instanceof NodeLinkError && e.status === 400);

		const header = await signRequest(t.a.identity, t.b.nodeId, "GET", "/node/hello", null);
		const first = await fetch(`${t.servedB.url}/node/hello`, { headers: { [SIG_HEADER]: header } });
		assert.equal(first.status, 200);
		const replay = await fetch(`${t.servedB.url}/node/hello`, { headers: { [SIG_HEADER]: header } });
		assert.equal(replay.status, 401);

		// A pairing link works once.
		const invite = t.b.invite(t.servedB.url, ["hash_and_reverse"]);
		const dirC = tmp("c");
		after(() => fs.rmSync(dirC, { recursive: true, force: true }));
		const third = new LinkNode({ ...(await fileNodeState(dirC)), name: "phone", kind: "tab" });
		await third.join(invite, { allowYou: [] });
		await assert.rejects(third.join(invite, { allowYou: [] }), (e: unknown) => e instanceof NodeLinkError && e.status === 403);
		// The phone cannot read the laptop's job.
		const jobId = ulid();
		await b.submit({ jobId, tool: "hash_and_reverse", args: {}, inputs: [] });
		await assert.rejects(third.client(t.b.nodeId).job(jobId, 0, 0), (e: unknown) => e instanceof NodeLinkError && e.status === 404);

		const pre = await fetch(`${t.servedB.url}/node/jobs`, { method: "OPTIONS", headers: { origin: "https://www.actioneditor.com", "access-control-request-headers": SIG_HEADER } });
		assert.equal(pre.status, 204);
		assert.equal(pre.headers.get("access-control-allow-origin"), "https://www.actioneditor.com");
		assert.equal(pre.headers.get("access-control-allow-credentials"), null);
	} finally {
		await t.close();
	}
});

test("a question goes to the sender and the answer comes back; cancel stops a running job", { timeout: 30_000 }, async () => {
	const t = await twoNodes({
		asks: async (ctx) => ((await ctx.ask("Download the 114 MB model?")) ? "downloaded" : "skipped"),
		slow: (ctx) =>
			new Promise((_, reject) => {
				ctx.progress(0.1, "working");
				ctx.signal.addEventListener("abort", () => reject(new Error("stopped")));
			}),
	});
	t.b.opts.trust.put({ ...t.b.opts.trust.get(t.a.nodeId)!, allow: ["asks", "slow"] });
	try {
		const b = t.a.client(t.peerB.nodeId);
		const jobId = ulid();
		await b.submit({ jobId, tool: "asks", args: {} });
		const done = await b.waitDone(jobId, {
			onChange: (v) => {
				if (v.ask) void b.answer(jobId, v.ask.askId, true);
			},
		});
		assert.equal(done.result?.value, "downloaded");

		const slowId = ulid();
		await b.submit({ jobId: slowId, tool: "slow", args: {} });
		let v = await b.job(slowId, 0, 5);
		while (v.state !== "running") v = await b.job(slowId, v.version, 5);
		await b.cancel(slowId);
		const end = await b.waitDone(slowId);
		assert.equal(end.state, "cancelled");
	} finally {
		await t.close();
	}
});

test("a question nobody answers counts as a no in time, and the next job runs", { timeout: 30_000 }, async () => {
	const t = await twoNodes({
		asks: async (ctx) => ((await ctx.ask("Download the 114 MB model?")) ? "downloaded" : "skipped"),
	});
	t.b.opts.trust.put({ ...t.b.opts.trust.get(t.a.nodeId)!, allow: ["asks"] });
	t.b.opts.askTimeoutMs = 300;
	try {
		const b = t.a.client(t.peerB.nodeId);
		const first = ulid();
		await b.submit({ jobId: first, tool: "asks", args: {} });
		let asked = false;
		const done = await b.waitDone(first, { onChange: (v) => void (asked ||= !!v.ask) });
		assert.ok(asked, "the question was put to the sender");
		assert.equal(done.state, "done");
		assert.equal(done.result?.value, "skipped");
		assert.equal(done.ask, undefined);
		// The queue is free again: the next job's question is answered.
		const second = ulid();
		await b.submit({ jobId: second, tool: "asks", args: {} });
		const next = await b.waitDone(second, { onChange: (v) => void (v.ask && b.answer(second, v.ask.askId, true)) });
		assert.equal(next.result?.value, "downloaded");
	} finally {
		await t.close();
	}
});

test("nothing in lib/node-link calls a server of ours", () => {
	const dir = path.resolve(import.meta.dirname, "../lib/node-link");
	const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
	assert.ok(files.length >= 8);
	for (const f of files) {
		const src = fs.readFileSync(path.join(dir, f), "utf8");
		assert.doesNotMatch(src, /fetch\(\s*["'`]\/api|actioneditor\.com\/api|supabase/i, f);
	}
});

test("env keys: AE_NODE_KEY round trip, bad keys refused, AE_TRUSTED_KEYS parsed", async () => {
	const { encodeNodeKey, formatTrustedKey, identityFromNodeKey, parseTrustedKeys } = await import("../lib/node-link/env-keys");
	const id = await generateIdentity({ extractable: true });
	const text = await encodeNodeKey(id);
	assert.match(text, /^nk1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/);
	const back = await identityFromNodeKey(text);
	assert.equal(back.nodeId, id.nodeId);
	const header = await signRequest(back, id.nodeId, "GET", "/node/hello", null);
	const parts = parseSigHeader(header);
	assert.ok(parts);
	assert.equal(await verifyRequest({ parts, self: id.nodeId, publicKey: id.publicKey, method: "GET", pathAndQuery: "/node/hello", body: new Uint8Array(), nonces: new NonceCache() }), null);

	const other = await generateIdentity();
	const [, d] = text.split(".");
	await assert.rejects(identityFromNodeKey(`nk1.${d}.${other.pubkey}`), /do not match/);
	await assert.rejects(identityFromNodeKey("nk1.short.short"), /not a node key/);

	const a = await generateIdentity();
	const list = [formatTrustedKey(a.pubkey, "John's laptop, upstairs"), other.pubkey, "not-a-key"].join(", ");
	const { keys, bad } = await parseTrustedKeys(list);
	assert.equal(keys.length, 2);
	assert.equal(keys[0].nodeId, a.nodeId);
	assert.equal(keys[0].name, "Johns-laptop-upstairs");
	assert.match(keys[1].name, /^Device /);
	assert.deepEqual(bad, ["not-a-key"]);
	assert.deepEqual(await parseTrustedKeys(undefined), { keys: [], bad: [] });
});

test("blob arguments: nl-blob:<sha> swapped anywhere, blob: addresses found anywhere", async () => {
	const { blobArg, blobUrlsIn, mapBlobArgs } = await import("../lib/node-link/blob-args");
	const h = "a".repeat(64);
	const args = { src: blobArg(h), list: [blobArg(h), "nl-blob:short", 3], deep: { x: blobArg(h) }, keep: "plain" };
	assert.deepEqual(mapBlobArgs(args, (s) => `http://127.0.0.1:1/input/${s}`), {
		src: `http://127.0.0.1:1/input/${h}`,
		list: [`http://127.0.0.1:1/input/${h}`, "nl-blob:short", 3],
		deep: { x: `http://127.0.0.1:1/input/${h}` },
		keep: "plain",
	});
	assert.deepEqual([...blobUrlsIn({ a: "blob:https://x/1", b: ["blob:https://x/2", { c: "blob:https://x/1" }], d: "https://x" })], ["blob:https://x/1", "blob:https://x/2"]);
});

test("Space direct mode: off unless AE_NODE_MODE=direct, and the image copies the bundle", () => {
	const root = path.resolve(import.meta.dirname, "..");
	const entry = fs.readFileSync(path.join(root, "workers/browser-editor-space/entry.sh"), "utf8");
	const direct = entry.indexOf('if [ "${AE_NODE_MODE:-}" = "direct" ]');
	assert.ok(direct > 0 && direct < entry.indexOf("AE_API_KEY:-"), "direct mode is decided before the account link");
	assert.match(entry, /exec node \/app\/node-direct\.mjs/);
	const dockerfile = fs.readFileSync(path.join(root, "workers/browser-editor-space/Dockerfile"), "utf8");
	assert.match(dockerfile, /COPY dist\/node-direct\.mjs \/app\/node-direct\.mjs/);
	assert.doesNotMatch(dockerfile, /^\s*(ENV\s+)?AE_NODE_MODE=/m, "the image does not switch it on");
	const workflow = fs.readFileSync(path.join(root, ".github/workflows/build-browser-editor-space.yml"), "utf8");
	assert.match(workflow, /node workers\/browser-editor-space\/node-direct\/build\.mjs/);
	assert.ok(workflow.indexOf("Bundle direct mode") < workflow.indexOf("Build and push"));
});

test("status is only for a trusted caller: in the signed hello, never on the Space's public /healthz", { timeout: 30_000 }, async () => {
	const dir = tmp("status");
	const state = await fileNodeState(dir);
	const node = new LinkNode({ ...state, name: "space", kind: "space", status: () => ({ ready: true, jobs: 2 }) });
	const served = await serveNode((r) => node.handle(r));
	try {
		const me = await generateIdentity();
		state.trust.put({ nodeId: me.nodeId, pubkey: me.pubkey, name: "me", kind: "desktop", allow: [], urls: [], addedAt: Date.now() });
		const hello = await new NodeClient(me, { nodeId: node.nodeId, url: served.url }).hello();
		assert.deepEqual(hello.status, { ready: true, jobs: 2 });
		// A stranger's hello is refused before any status is made.
		const stranger = await generateIdentity();
		await assert.rejects(new NodeClient(stranger, { nodeId: node.nodeId, url: served.url }).hello(), (e: unknown) => e instanceof NodeLinkError && e.status === 401);
	} finally {
		await served.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
	const main = fs.readFileSync(path.join(import.meta.dirname, "../workers/browser-editor-space/node-direct/main.ts"), "utf8");
	const healthz = main.slice(main.indexOf('url === "/healthz"'), main.indexOf("return;", main.indexOf('url === "/healthz"')));
	assert.match(healthz, /res\.end\('\{"ok":true\}'\)/);
	assert.doesNotMatch(healthz, /nodeId|pubkey|stats|trust/);
});

test("Space control page: Hugging Face sign-in with PKCE, the owner only, cookies that cannot be forged", { timeout: 30_000 }, async () => {
	const http = await import("node:http");
	const { PanelAuth, readCookie } = await import("../workers/browser-editor-space/node-direct/panel/auth");
	let verifier = "";
	let who = { sub: "u-1", preferred_username: "Owner" };
	const hf = http.createServer((req, res) => {
		let body = "";
		req.on("data", (c: Buffer) => {
			body += c;
		});
		req.on("end", () => {
			if (req.url === "/oauth/token") {
				verifier = new URLSearchParams(body).get("code_verifier") ?? "";
				return res.writeHead(200, { "content-type": "application/json" }).end('{"access_token":"t"}');
			}
			if (req.url === "/oauth/userinfo" && req.headers.authorization === "Bearer t") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(who));
			res.writeHead(404).end();
		});
	});
	await new Promise<void>((r) => hf.listen(0, "127.0.0.1", r));
	const provider = `http://127.0.0.1:${(hf.address() as { port: number }).port}`;
	const env = { SPACE_ID: "owner/space", OAUTH_CLIENT_ID: "cid", OPENID_PROVIDER_URL: provider, HF_SPACE_OWNER: "owner", SPACE_SIGNING_SECRET: "s", AE_PANEL_DEV_USER: "sneaky" };
	try {
		const auth = new PanelAuth("https://owner-space.hf.space", env);
		assert.ok(auth.enabled());
		assert.equal(auth.user(undefined), null, "AE_PANEL_DEV_USER means nothing on Hugging Face");
		const signIn = async () => {
			const { location, setCookie } = auth.start();
			const u = new URL(location);
			assert.equal(u.origin + u.pathname, `${provider}/oauth/authorize`);
			assert.equal(u.searchParams.get("redirect_uri"), "https://owner-space.hf.space/login/callback");
			assert.equal(u.searchParams.get("code_challenge_method"), "S256");
			assert.match(setCookie, /HttpOnly; SameSite=Lax; Max-Age=600; Secure/);
			const flow = setCookie.split(";")[0];
			const done = await auth.finish(new URL(`https://owner-space.hf.space/login/callback?code=c&state=${u.searchParams.get("state")}`), flow);
			assert.ok("user" in done);
			assert.equal(createHash("sha256").update(verifier).digest("base64url"), u.searchParams.get("code_challenge"), "the verifier matches the challenge");
			// A wrong state is refused.
			assert.ok("error" in (await auth.finish(new URL("https://owner-space.hf.space/login/callback?code=c&state=other"), flow)));
			return done;
		};
		const owner = await signIn();
		const session = `ae_panel=${readCookie(owner.setCookie[0].split(";")[0], "ae_panel")}`;
		const me = auth.user(session);
		assert.deepEqual(me && { name: me.name, id: me.id }, { name: "Owner", id: "u-1" });
		assert.ok(me && auth.allowed(me), "the owner's name, any case");
		// Someone else signs in: known, but not let in, unless AE_PANEL_USERS names them.
		who = { sub: "u-2", preferred_username: "visitor" };
		const visitor = await signIn();
		const them = auth.user(visitor.setCookie[0].split(";")[0]);
		assert.ok(them && !auth.allowed(them));
		assert.ok(them && new PanelAuth("https://x", { ...env, AE_PANEL_USERS: "friend, Visitor" }).allowed(them));
		assert.ok(new PanelAuth("https://x", { ...env, HF_SPACE_OWNER: "", SPACE_CREATOR_USER_ID: "u-2" }).allowed({ name: "visitor", id: "u-2" }));
		// A cookie edited to say "owner", or signed with another Space's secret, is nobody.
		const [body, sig] = (readCookie(session, "ae_panel") ?? "").split(".");
		const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), name: "owner" })).toString("base64url");
		assert.equal(auth.user(`ae_panel=${forged}.${sig}`), null);
		assert.equal(new PanelAuth("https://x", { ...env, SPACE_SIGNING_SECRET: "other" }).user(session), null);
		// No hf_oauth: locked. Off Hugging Face, the dev user is the local stand-in.
		assert.equal(new PanelAuth("https://x", { SPACE_ID: "a/b" }).enabled(), false);
		const local = new PanelAuth("http://127.0.0.1:1", { AE_PANEL_DEV_USER: "me" });
		assert.ok(local.enabled() && local.allowed(local.user(undefined) ?? { name: "", id: "" }));
	} finally {
		hf.close();
	}
});

test("Space front: the page takes the public port, the worker moves behind it, the README turns on sign-in", () => {
	const root = path.resolve(import.meta.dirname, "..");
	const entry = fs.readFileSync(path.join(root, "workers/browser-editor-space/entry.sh"), "utf8");
	const front = entry.indexOf("AE_SPACE_FRONT=1");
	assert.ok(front > entry.indexOf("AE_API_KEY:-"), "front mode is the account-linked path");
	assert.match(entry, /PORT="\$public_port" AE_SPACE_FRONT=1 AE_FRONT_UPSTREAM="http:\/\/127\.0\.0\.1:\$worker_port" node \/app\/node-direct\.mjs/);
	assert.match(entry, /PORT="\$worker_port" exec node src\/boot\.mjs/);
	assert.ok(front < entry.indexOf("exec node src/boot.mjs"), "the page starts before the worker takes over the shell");
	const readme = fs.readFileSync(path.join(root, "workers/browser-editor-space/hf-space/README.md"), "utf8");
	assert.match(readme.split("---")[1] ?? "", /^hf_oauth: true$/m);
	const main = fs.readFileSync(path.join(root, "workers/browser-editor-space/node-direct/main.ts"), "utf8");
	assert.match(main, /lazy: front/, "front mode opens its own editor only when a job needs it");
});
