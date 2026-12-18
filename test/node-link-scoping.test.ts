/**
 * Node link: what one paired machine may reach of another's. Blobs are kept
 * per sender (a hash names a blob, it does not give it), a job's input is
 * fetched only from the addresses its node was paired with, and a blob piece's
 * range, size and offset travel in the signed query.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes as nodeRandom } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { blobArg } from "../lib/node-link/blob-args";
import { ulid } from "../lib/node-link/bytes";
import { NodeLinkError } from "../lib/node-link/client";
import { isNodeUrl, LinkNode, type ToolFn } from "../lib/node-link/node";
import { fileNodeState } from "../lib/node-link/node/files";
import { serveNode } from "../lib/node-link/node/http";
import { MemoryBlobStore } from "../lib/node-link/stores";

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `node-link-scope-${name}-`));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const echo: ToolFn = async (ctx) => {
	const ref = ctx.inputs[0];
	const bytes = ref ? await ctx.readInput(ref) : new Uint8Array();
	const out = await ctx.putOutput(bytes);
	return { sha: out.sha256, args: ctx.args };
};

async function threeNodes() {
	const dirs = [tmp("a"), tmp("b"), tmp("c")];
	const calls: string[] = [];
	const recording: typeof fetch = async (input, init) => {
		calls.push(String(input));
		return fetch(input, init);
	};
	const a = new LinkNode({ ...(await fileNodeState(dirs[0])), name: "laptop", kind: "desktop" });
	const b = new LinkNode({ ...(await fileNodeState(dirs[1])), name: "space", kind: "space", tools: { echo }, fetch: recording });
	const c = new LinkNode({ ...(await fileNodeState(dirs[2])), name: "friend", kind: "tab" });
	const servedA = await serveNode((r) => a.handle(r));
	const servedB = await serveNode((r) => b.handle(r));
	b.start();
	await a.join(b.invite(servedB.url, ["echo"]), { allowYou: [], urls: [servedA.url, "http://10.0.0.5:7860", "ftp://x.example"] });
	await c.join(b.invite(servedB.url, ["echo"]), { allowYou: [] });
	return {
		a,
		b,
		c,
		servedA,
		servedB,
		calls,
		async close() {
			await b.stop();
			await servedA.close();
			await servedB.close();
			for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
		},
	};
}

test("a paired machine cannot read, use or claim another machine's blob by its hash", { timeout: 60_000 }, async () => {
	const t = await threeNodes();
	try {
		const secret = new Uint8Array(nodeRandom(300_000));
		const h = sha(secret);
		const fromA = t.a.client(t.b.nodeId);
		const fromC = t.c.client(t.b.nodeId);
		await fromA.pushBlob(h, secret.length, async (s, e) => secret.subarray(s, e));
		assert.equal((await fromA.blobStatus(h))?.complete, true, "the sender sees its own blob");

		// C knows the hash: the blob is not there for it, by status or by download.
		assert.equal(await fromC.blobStatus(h), null);
		await assert.rejects(fromC.pullBlob(h, secret.length, new MemoryBlobStore()), (e: unknown) => e instanceof NodeLinkError && e.status === 404);

		// Naming it as a job input, or as an argument, does not hand it over.
		const jobId = ulid();
		await fromC.submit({ jobId, tool: "echo", args: {}, inputs: [{ sha256: h, size: secret.length }] });
		let done = await fromC.waitDone(jobId);
		assert.equal(done.state, "failed");
		assert.match(done.result?.error ?? "", /could not be fetched/);
		await assert.rejects(fromC.pullBlob(h, secret.length, new MemoryBlobStore()), (e: unknown) => e instanceof NodeLinkError && e.status === 404);
		const argJob = ulid();
		await fromC.submit({ jobId: argJob, tool: "echo", args: { src: blobArg(h) } });
		done = await fromC.waitDone(argJob);
		assert.equal(done.state, "failed");
		assert.match(done.result?.error ?? "", /did not get from the sender/);

		// A piece sent to the finished blob is compared with it: wrong bytes give nothing.
		const wrong = new Uint8Array(secret.length);
		await assert.rejects(fromC.pushBlob(h, secret.length, async (s, e) => wrong.subarray(s, e)), (e: unknown) => e instanceof NodeLinkError && e.status === 422);
		await assert.rejects(fromC.pullBlob(h, secret.length, new MemoryBlobStore()), (e: unknown) => e instanceof NodeLinkError && e.status === 404);

		// Sending every byte of it again proves C has it: from then on it is C's to use too.
		await fromC.pushBlob(h, secret.length, async (s, e) => secret.subarray(s, e), { chunkBytes: 100_000 });
		const mine = new MemoryBlobStore();
		await fromC.pullBlob(h, secret.length, mine);
		assert.equal(sha(await mine.read(h, 0, secret.length)), h);
		const again = ulid();
		await fromC.submit({ jobId: again, tool: "echo", args: { src: blobArg(h) }, inputs: [{ sha256: h, size: secret.length }] });
		done = await fromC.waitDone(again);
		assert.equal(done.state, "done", done.result?.error);

		// The sender's own job still reads its own blob, and gets its output back.
		const own = ulid();
		await fromA.submit({ jobId: own, tool: "echo", args: {}, inputs: [{ sha256: h, size: secret.length }] });
		done = await fromA.waitDone(own);
		assert.equal(done.state, "done", done.result?.error);
		assert.equal((done.result?.value as { sha: string }).sha, h);
	} finally {
		await t.close();
	}
});

test("an input is fetched only from the addresses its node was paired with", { timeout: 60_000 }, async () => {
	const t = await threeNodes();
	const trap = await serveNode(async () => new Response("{}", { status: 200 }));
	try {
		// Only https, or http on this computer, is kept from a pairing.
		assert.deepEqual(t.b.opts.trust.get(t.a.nodeId)?.urls, [t.servedA.url]);
		assert.equal(isNodeUrl("https://me.hf.space"), true);
		assert.equal(isNodeUrl("http://127.0.0.1:9"), true);
		assert.equal(isNodeUrl("http://192.168.1.1/admin"), false);
		assert.equal(isNodeUrl("file:///etc/passwd"), false);

		const data = new Uint8Array(nodeRandom(50_000));
		const h = await t.a.opts.blobs.putWhole(data);
		t.a.offer(h, t.b.nodeId);
		const fromA = t.a.client(t.b.nodeId);

		// A job names A, but at another address: B calls A where it was paired, never there.
		const jobId = ulid();
		await fromA.submit({ jobId, tool: "echo", args: {}, inputs: [{ sha256: h, size: data.length, at: [{ nodeId: t.a.nodeId, url: `${trap.url}/?x=` }] }] });
		const done = await fromA.waitDone(jobId);
		assert.equal(done.state, "done", done.result?.error);
		assert.ok(t.calls.length > 0);
		assert.ok(t.calls.every((u) => u.startsWith(`${t.servedA.url}/node/`)), t.calls.join("\n"));

		// A node with no address of its own (C) cannot be made to point B anywhere.
		const other = new Uint8Array(nodeRandom(1000));
		const fromC = t.c.client(t.b.nodeId);
		const cJob = ulid();
		t.calls.length = 0;
		await fromC.submit({ jobId: cJob, tool: "echo", args: {}, inputs: [{ sha256: sha(other), size: other.length, at: [{ nodeId: t.c.nodeId, url: trap.url }] }] });
		const failed = await fromC.waitDone(cJob);
		assert.equal(failed.state, "failed");
		assert.match(failed.result?.error ?? "", /no address this machine was paired with/);
		assert.equal(t.calls.length, 0);
	} finally {
		await trap.close();
		await t.close();
	}
});

test("a blob piece's range, size and offset are signed; a first-version client's headers still work", { timeout: 60_000 }, async () => {
	const t = await threeNodes();
	try {
		const data = new Uint8Array(nodeRandom(4000));
		const h = sha(data);
		const fromA = t.a.client(t.b.nodeId);

		// The first version's way: size and offset only in headers.
		await fromA.request("PUT", `/blobs/${h}`, { raw: data.subarray(0, 1000), headers: { "x-blob-size": "4000", "x-blob-offset": "0" } });
		// A header that disagrees with the signed query is refused.
		await assert.rejects(
			fromA.request("PUT", `/blobs/${h}?size=4000&offset=1000`, { raw: data.subarray(1000, 2000), headers: { "x-blob-size": "4000", "x-blob-offset": "2000" } }),
			(e: unknown) => e instanceof NodeLinkError && e.status === 400,
		);
		await fromA.pushBlob(h, data.length, async (s, e) => data.subarray(s, e));

		// Range: signed query, header only (first version), and the two disagreeing.
		const q = await fromA.request<Uint8Array>("GET", `/blobs/${h}?start=10&end=20`, { binary: true, headers: { range: "bytes=10-19" } });
		assert.equal(q.status, 206);
		assert.deepEqual(q.data, data.subarray(10, 20));
		const old = await fromA.request<Uint8Array>("GET", `/blobs/${h}`, { binary: true, headers: { range: "bytes=0-9" } });
		assert.equal(old.status, 206);
		assert.deepEqual(old.data, data.subarray(0, 10));
		await assert.rejects(
			fromA.request("GET", `/blobs/${h}?start=10&end=20`, { binary: true, headers: { range: "bytes=0-3999" } }),
			(e: unknown) => e instanceof NodeLinkError && e.status === 416,
		);
		const whole = await fromA.request<Uint8Array>("GET", `/blobs/${h}`, { binary: true });
		assert.equal(whole.status, 200);
		assert.equal(sha(whole.data), h);
	} finally {
		await t.close();
	}
});
