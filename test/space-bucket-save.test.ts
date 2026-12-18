/**
 * A render on the person's own Space kept in their Hugging Face bucket:
 * workers/browser-editor-space/node-direct/bucket-save.ts (the Space's
 * bucket_save tool) and the browser's side in
 * packages/actioneditor-editor/services/space-render.ts. The folder must be one
 * "Open a saved job" reads back (lib/compute/hf-saved-jobs.ts).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { groupSavedJobs } from "../lib/compute/hf-saved-jobs";
import { blobArg } from "../lib/node-link/blob-args";
import type { ToolContext } from "../lib/node-link/node";
import { JobQueue } from "../lib/node-link/stores";
import { renderJobFolder, renderOutputName } from "../packages/actioneditor-editor/services/space-render";
import { BucketSaveError, bucketSaveTool, JOB_FOLDER, parseBucketSaveArgs } from "../workers/browser-editor-space/node-direct/bucket-save";

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8");
const TOKEN = "hf_abcdefghijklmnop";
const FOLDER = "2026-12-11/051500-render-01abcdef12";

function ctx(args: Record<string, unknown>, jobId = "job1"): ToolContext & { lines: string[] } {
	const lines: string[] = [];
	return {
		jobId,
		from: "browser",
		args,
		inputs: [],
		readInput: async () => new Uint8Array(),
		progress: (_p, m) => m && lines.push(m),
		ask: async () => true,
		putOutput: async () => ({ sha256: "", size: 0 }),
		signal: new AbortController().signal,
		lines,
	};
}

test("the job folder is the studio's layout, read back as a render job", () => {
	const folder = renderJobFolder("01abcdef12", new Date("2026-12-11T05:15:00.123Z"));
	assert.equal(folder, FOLDER);
	assert.match(folder, JOB_FOLDER);
	const [job] = groupSavedJobs([
		{ type: "file", path: `${folder}/job.json` },
		{ type: "file", path: `${folder}/settings.json` },
		{ type: "file", path: `${folder}/outputs/My video.mp4` },
	]);
	assert.equal(job.kind, "render");
	assert.equal(job.id, "01abcdef12");
	assert.equal(job.hasSettings, true);
	assert.deepEqual(job.outputs, [`${folder}/outputs/My video.mp4`]);
});

test("output names: the export's own, else the project's, never a path", () => {
	assert.equal(renderOutputName("Sent from a device.mp4", "x", "mp4"), "Sent from a device.mp4");
	assert.equal(renderOutputName(undefined, "Holiday / cut", "mp4"), "Holiday cut.mp4");
	assert.equal(renderOutputName("", "", "webm"), "render.webm");
	assert.equal(renderOutputName("../../etc", "", "mp4"), ".. .. etc.mp4");
});

test("bucket_save arguments: only job.json, settings.json and outputs/ inside a job folder", () => {
	const ok = { token: TOKEN, bucket: "jo/action-editor-studio", folder: FOLDER, files: [{ path: "job.json", text: "{}" }] };
	assert.equal(parseBucketSaveArgs(ok).bucket, "jo/action-editor-studio");
	const bad = (patch: Record<string, unknown>, why: RegExp) => assert.throws(() => parseBucketSaveArgs({ ...ok, ...patch }), (e: Error) => e instanceof BucketSaveError && why.test(e.message));
	bad({ token: "" }, /sign-in/);
	bad({ bucket: "../x" }, /owner\/name/);
	bad({ bucket: "jo" }, /owner\/name/);
	bad({ folder: "../../x" }, /folder/);
	bad({ folder: "2026-12-11/051500-render-01abcdef12/outputs" }, /folder/);
	bad({ files: [] }, /1 to 20/);
	bad({ files: [{ path: "../job.json", text: "{}" }] }, /not job\.json/);
	bad({ files: [{ path: "outputs/a/b.mp4", text: "x" }] }, /not job\.json/);
	bad({ files: [{ path: ".action-editor/space-jobs.json", text: "x" }] }, /not job\.json/);
	bad({ files: [{ path: "job.json" }] }, /one of them/);
	bad({ files: [{ path: "job.json", text: "{}", blob: blobArg("a".repeat(64)) }] }, /one of them/);
	bad({ files: [{ path: "outputs/v.mp4", blob: "nl-blob:xyz" }] }, /nl-blob/);
});

test("bucket_save: checks the bucket, uploads into the folder, and forgets the token", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bucket-save-"));
	const sha = "b".repeat(64);
	fs.writeFileSync(path.join(dir, sha), Buffer.from("video bytes"));
	const uploads: Array<{ name: string; path: string; size: number; type: string; token: string }> = [];
	const asked: string[] = [];
	const forgot: string[] = [];
	const tool = bucketSaveTool({
		pathOf: (s) => path.join(dir, s),
		forgetToken: (id) => forgot.push(id),
		hub: async () => ({
			uploadFile: async (p) => {
				uploads.push({ name: p.repo.name, path: p.file.path, size: p.file.content.size, type: p.file.content.type, token: p.accessToken });
			},
		}),
		fetch: async (url, init) => {
			asked.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
			return new Response("{}", { status: 200 });
		},
	});
	const c = ctx({
		token: TOKEN,
		bucket: "jo/action-editor-studio",
		folder: FOLDER,
		files: [
			{ path: "outputs/My video.mp4", blob: blobArg(sha), mime: "video/mp4" },
			{ path: "job.json", text: '{"state":"done"}' },
		],
	});
	const r = (await tool(c)) as { saved: Array<{ path: string; size: number }> };
	assert.deepEqual(asked, [`https://huggingface.co/api/buckets/jo/action-editor-studio Bearer ${TOKEN}`]);
	assert.deepEqual(
		uploads.map((u) => [u.name, u.path, u.size, u.type, u.token]),
		[
			["jo/action-editor-studio", `${FOLDER}/outputs/My video.mp4`, 11, "video/mp4", TOKEN],
			["jo/action-editor-studio", `${FOLDER}/job.json`, 16, "application/json", TOKEN],
		],
	);
	assert.equal(r.saved.length, 2);
	assert.deepEqual(forgot, ["job1"]);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("bucket_save: a missing bucket, an ended sign-in or a file it does not hold says so, and the token is still forgotten", async () => {
	const forgot: string[] = [];
	const make = (status: number, upload?: () => Promise<unknown>) =>
		bucketSaveTool({
			pathOf: (s) => path.join(os.tmpdir(), "no-such-dir", s),
			forgetToken: (id) => forgot.push(id),
			hub: async () => ({ uploadFile: upload ?? (async () => ({})) }),
			fetch: async () => new Response("{}", { status }),
		});
	const args = { token: TOKEN, bucket: "jo/b", folder: FOLDER, files: [{ path: "job.json", text: "{}" }] };
	await assert.rejects(make(404)(ctx(args, "a")), /no bucket jo\/b/);
	await assert.rejects(make(401)(ctx(args, "b")), /sign-in has ended/);
	await assert.rejects(make(200, async () => Promise.reject(new Error("403 Forbidden")))(ctx(args, "c")), /may not write to jo\/b/);
	await assert.rejects(make(200)(ctx({ ...args, files: [{ path: "outputs/v.mp4", blob: blobArg("c".repeat(64)) }] }, "d")), /does not hold that file/);
	await assert.rejects(make(200)(ctx({ ...args, bucket: "nope" }, "e")), /owner\/name/);
	assert.deepEqual(forgot, ["a", "b", "c", "d", "e"]);
});

test("the job queue forgets a used sign-in but keeps the job", async () => {
	const saves: unknown[] = [];
	const q = new JobQueue([], (jobs) => saves.push(JSON.parse(JSON.stringify(jobs))));
	await q.submit("peer", { jobId: "j", tool: "bucket_save", args: { token: TOKEN, bucket: "jo/b" } });
	q.forgetArgs("j", ["token"]);
	assert.deepEqual(q.get("j")?.args, { bucket: "jo/b" });
	assert.ok(!JSON.stringify(saves.at(-1)).includes(TOKEN), "the saved queue no longer has it");
	const before = saves.length;
	q.forgetArgs("j", ["token"]);
	assert.equal(saves.length, before, "nothing to forget: no save");
});

test("wiring: the Space registers bucket_save; the browser keeps the job before rendering and the video after", () => {
	const main = read("workers/browser-editor-space/node-direct/main.ts");
	assert.match(main, /tab\.addOwnTool\(\s*"bucket_save"/);
	assert.match(main, /forgetToken: \(jobId\) => jobs\.forgetArgs\(jobId, \["token"\]\)/);
	const tab = read("workers/browser-editor-space/node-direct/editor-tab.ts");
	assert.match(tab, /!names\.includes\(k\) && !this\.ownTools\.has\(k\)/);
	const src = read("packages/actioneditor-editor/services/space-render.ts");
	const check = src.indexOf('report("bucketCheck"');
	const render = src.indexOf('"editor_export_video"');
	const save = src.indexOf('report("bucketSave"');
	assert.ok(check > 0 && check < src.indexOf('"project_put_local"') && render < save, "bucket written before sending, video saved after rendering");
	assert.match(src, /throw new SpaceRenderBucketError\(kept\.bucket/);
	// The vault's password question comes when Export is pressed, not after the Space wakes,
	// and closing it still renders (the video comes back, not kept).
	const ask = src.indexOf("opts.bucket.token(signal)");
	assert.ok(ask > 0 && ask < src.indexOf('report("saving"') && ask < src.indexOf("wakeSpace(space"), "sign-in asked before saving and waking");
	assert.match(src, /if \(signal\?\.aborted\) throw e;\s*bucketError = /);
	assert.match(src, /opts\.bucket && bucketToken/);
	const bar = read("packages/actioneditor-editor/editor/Toolbar.tsx");
	assert.match(bar, /bucket: await spaceRenderBucket\(\)/);
	assert.match(bar, /exportRun\.space\.bucketFailed/);
	assert.match(bar, /exportRun\.space\.savedToBucket/);
});
