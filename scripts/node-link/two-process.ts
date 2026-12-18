// Node link stage 1 proof: two separate processes pair, A pushes a 50 MB
// blob to B, B is killed (SIGKILL) partway and started again from its folder, A carries on from
// what arrived, B runs a job on the blob, and A pulls the result back and checks it.
//
//   pnpm exec tsx scripts/node-link/two-process.ts            run the proof
//   pnpm exec tsx scripts/node-link/two-process.ts serve <dir> <port>   (B, started by the proof)
import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256Hex, ulid } from "../../lib/node-link/bytes";
import { LinkNode, type ToolFn } from "../../lib/node-link/node";
import { fileNodeState } from "../../lib/node-link/node/files";
import { serveNode } from "../../lib/node-link/node/http";
import { MemoryBlobStore } from "../../lib/node-link/stores";

const hashAndReverse: ToolFn = async (ctx) => {
	const ref = ctx.inputs[0];
	const bytes = await ctx.readInput(ref);
	ctx.progress(0.5, "hashed");
	const out = await ctx.putOutput(bytes.slice().reverse(), "application/octet-stream");
	return { inputSha: await sha256Hex(bytes), outputSha: out.sha256, pid: process.pid };
};

async function serve(dir: string, port: number) {
	const state = await fileNodeState(dir);
	const node = new LinkNode({ ...state, name: "B", kind: "script", tools: { hash_and_reverse: hashAndReverse }, log: (l) => console.error(l) });
	const served = await serveNode((r) => node.handle(r), { port });
	node.start();
	const invite = state.trust.list().length === 0 ? node.invite(served.url, ["hash_and_reverse"]) : null;
	console.log(JSON.stringify({ ready: served.url, pid: process.pid, invite }));
}

function startB(dir: string, port: number): Promise<{ child: ChildProcess; line: { ready: string; pid: number; invite: unknown } }> {
	const child = spawn(process.execPath, [...process.execArgv, import.meta.filename, "serve", dir, String(port)], { stdio: ["ignore", "pipe", "inherit"] });
	return new Promise((resolve, reject) => {
		let buf = "";
		child.stdout?.on("data", (d) => {
			buf += d;
			const nl = buf.indexOf("\n");
			if (nl >= 0) resolve({ child, line: JSON.parse(buf.slice(0, nl)) });
		});
		child.once("exit", (code) => reject(new Error(`B exited early (${code})`)));
	});
}

async function proof() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "node-link-two-"));
	const dirA = path.join(root, "a");
	const dirB = path.join(root, "b");
	const port = 47700 + Math.floor(Math.random() * 200);
	const t0 = Date.now();
	const say = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s  ${s}`);

	let b = await startB(dirB, port);
	say(`B started (pid ${b.line.pid}) at ${b.line.ready}`);
	const a = new LinkNode({ ...(await fileNodeState(dirA)), name: "A", kind: "script" });
	const peer = await a.join(b.line.invite as Parameters<LinkNode["join"]>[0], { allowYou: [] });
	say(`A paired with ${peer.name} (${peer.nodeId})`);
	const client = a.client(peer.nodeId);

	const SIZE = 50 * 1024 * 1024;
	const blob = new Uint8Array(randomBytes(SIZE));
	const h = createHash("sha256").update(blob).digest("hex");
	let sent = 0;
	let killed = false;
	let restarting: Promise<void> | null = null;
	await client.pushBlob(
		h,
		SIZE,
		async (s, e) => {
			sent += e - s;
			return blob.subarray(s, e);
		},
		{
			backoffMs: 400,
			onProgress: (done) => {
				if (!killed && done >= 20 * 1024 * 1024) {
					killed = true;
					say(`${(done / 1048576).toFixed(0)} MB arrived; killing B (SIGKILL)`);
					b.child.kill("SIGKILL");
					restarting = (async () => {
						await new Promise((r) => setTimeout(r, 1500));
						b = await startB(dirB, port);
						say(`B started again (pid ${b.line.pid}), same folder, invite ${b.line.invite ? "NEW (pairing lost!)" : "none (pairing kept)"}`);
					})();
				}
			},
		},
	);
	await restarting;
	const st = await client.blobStatus(h);
	say(`upload complete: ${JSON.stringify(st)}; bytes read for sending ${(sent / 1048576).toFixed(1)} MB of ${SIZE / 1048576} MB`);

	const jobId = ulid();
	await client.submit({ jobId, tool: "hash_and_reverse", args: {}, inputs: [{ sha256: h, size: SIZE }] });
	const done = await client.waitDone(jobId, { onChange: (v) => say(`job ${v.state}${v.message ? ` (${v.message})` : ""}`) });
	if (done.state !== "done") throw new Error(`job ${done.state}: ${done.result?.error}`);
	const value = done.result?.value as { inputSha: string; outputSha: string; pid: number };
	const out = done.result?.outputs?.[0];
	if (!out) throw new Error("no output");

	const mine = new MemoryBlobStore();
	await client.pullBlob(out.sha256, out.size, mine);
	const back = await mine.read(out.sha256, 0, out.size);
	const ok = value.inputSha === h && (await sha256Hex(back)) === value.outputSha && back[0] === blob[SIZE - 1] && back[SIZE - 1] === blob[0];
	say(`result pulled back to A: ${(out.size / 1048576).toFixed(0)} MB, ran in pid ${value.pid}; checks ${ok ? "PASS" : "FAIL"}`);

	b.child.kill("SIGTERM");
	fs.rmSync(root, { recursive: true, force: true });
	if (!ok || !killed) process.exit(1);
	process.exit(0);
}

if (process.argv[2] === "serve") void serve(process.argv[3], Number(process.argv[4]));
else
	void proof().catch((e) => {
		console.error(e);
		process.exit(1);
	});
