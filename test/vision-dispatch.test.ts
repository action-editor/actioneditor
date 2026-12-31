import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { cancelJob, runWithJobCancel } from "../workers/ai-image-video/src/job-cancel.mjs";
import { resumeWindowList, runSegmentIndex } from "../workers/ai-image-video/src/segment-embed.mjs";
import {
	SEGMENT_SAVE_EVERY,
	VISION_DISPATCH_TOOLS,
	fileKey,
	isVisionDispatchTool,
	makeVisionProgressReporter,
	resumeFileKeys,
	runVisionTool,
	splitResumedFiles,
} from "../workers/ai-image-video/src/vision-dispatch.mjs";
import { isUnansweredPatch, patchUntilAnswered } from "../workers/ai-image-video/src/wake-cadence.mjs";
import { VISION_PENDING_TOOLS } from "../lib/fleet/pending-scan";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the dispatcher covers exactly the app's vision pending tools", () => {
	// Card meaning vectors are in the app's list with their lane only: no box
	// runs one (a person's own tab does), so the dispatcher does not know the job.
	const boxTools = VISION_PENDING_TOOLS.filter((tool) => tool !== "source_embed_cards");
	assert.deepEqual([...VISION_DISPATCH_TOOLS].sort(), [...boxTools].sort());
	for (const tool of boxTools) assert.ok(isVisionDispatchTool(tool), tool);
	assert.equal(isVisionDispatchTool("source_embed_cards"), false);
	assert.equal(isVisionDispatchTool("set_generate_room"), false);
});

test("resume keys skip the files a previous holder finished", () => {
	const files = [
		{ provider: "supabase", fileId: "a", url: "u" },
		{ provider: "supabase", fileId: "b", url: "u" },
		{ provider: "box", fileId: "a", url: "u" },
	];
	const resume = { files: [{ provider: "supabase", fileId: "a" }, "box::a", { provider: "x" }] };
	assert.deepEqual([...resumeFileKeys(resume)].sort(), ["box::a", "supabase::a"]);
	const { todo, skipped } = splitResumedFiles(files, resume);
	assert.deepEqual(todo.map(fileKey), ["supabase::b"]);
	assert.deepEqual(skipped, [
		{ provider: "supabase", fileId: "a", resumed: true },
		{ provider: "box", fileId: "a", resumed: true },
	]);
	assert.deepEqual(splitResumedFiles(files, undefined).todo.length, 3);
	assert.deepEqual(splitResumedFiles(undefined, resume), { todo: [], skipped: [] });
});

test("a non-vision tool is not handled; a fully resumed segment pass finishes without a model", async () => {
	const patches: Array<Record<string, unknown>> = [];
	const deps = {
		patchJob: async (body: Record<string, unknown>) => {
			patches.push(body);
			return { ok: true, saved: true };
		},
		instanceId: "salad-vision-1",
		appBaseUrl: "https://app.example",
		controlToken: "t",
	};
	assert.deepEqual(await runVisionTool({ jobId: "j0", tool: "set_generate_room", args: {} }, deps), {
		handled: false,
	});
	assert.equal(patches.length, 0);
	let gpuCalls = 0;
	const out = await runVisionTool(
		{
			jobId: "j1",
			tool: "source_index_segments",
			args: {
				files: [{ provider: "supabase", fileId: "a", url: "u" }],
				resume: { files: [{ provider: "supabase", fileId: "a" }] },
			},
		},
		{
			...deps,
			withGpu: async (fn: () => Promise<unknown>) => {
				gpuCalls += 1;
				return fn();
			},
		},
	);
	assert.equal(out.handled, true);
	assert.equal(gpuCalls, 1, "the caller's GPU hand-over wraps the embed");
	const done = patches.find((p) => p.status === "done");
	assert.ok(done, "a done patch was sent");
	const result = done.result as { ok: boolean; files: Array<Record<string, unknown>> };
	assert.equal(result.ok, true, "nothing left to do is a success");
	assert.deepEqual(result.files, [{ provider: "supabase", fileId: "a", resumed: true }]);
});

/** A fake embedder: `count` windows of 4 s, calling onWindow for each one not skipped, like indexOne. */
function fakeIndexOne(count: number) {
	return async (
		file: { provider: string; fileId: string },
		hooks: { skipWindows?: Set<number>; onWindow?: (w: Record<string, unknown>) => Promise<void> },
	) => {
		const windows: Array<{ t0: number; t1: number; embedding: number[] }> = [];
		let resumedWindows = 0;
		for (let index = 0; index < count; index++) {
			const t0 = index * 4;
			if (hooks.skipWindows?.has(t0)) {
				resumedWindows += 1;
				continue;
			}
			const window = { t0, t1: t0 + 8, embedding: [index] };
			windows.push(window);
			await hooks.onWindow?.({ file, window, index, total: count, durationSec: count * 4 + 4 });
		}
		return { provider: file.provider, fileId: file.fileId, durationSec: count * 4 + 4, windows, windowCount: count, resumedWindows };
	};
}

test("a segment pass reports every window, saves every few and lists the saved starts for the next holder", async () => {
	const patches: Array<Record<string, unknown>> = [];
	const out = await runVisionTool(
		{
			jobId: "j3",
			tool: "source_index_segments",
			args: { files: [{ provider: "supabase", fileId: "a", url: "u", name: "clip.mp4" }] },
		},
		{
			patchJob: async (body: Record<string, unknown>) => {
				patches.push(body);
				return { ok: true, saved: true };
			},
			instanceId: "salad-vision-1",
			appBaseUrl: "https://app.example",
			controlToken: "t",
			segmentIndexOne: fakeIndexOne(SEGMENT_SAVE_EVERY + 3),
		},
	);
	assert.equal(out.handled, true);
	const progress = patches.filter((p) => p.progress).map((p) => p.progress as Record<string, unknown>);
	assert.equal(progress.length, SEGMENT_SAVE_EVERY + 3, "one progress patch per window");
	assert.equal(progress[0].message, "clip.mp4: window 1/15 (t=0s)");
	assert.deepEqual([progress[0].value, progress[0].max, progress.at(-1)?.progress], [1, 15, 100]);
	const chunks = patches.filter((p) => p.segmentChunk).map((p) => p as { segmentChunk: Record<string, unknown>; result: Record<string, unknown> });
	assert.equal(chunks.length, 2, "one save at SEGMENT_SAVE_EVERY windows and the complete one at the end");
	const first = chunks[0].segmentChunk as { windows: Array<{ t0: number }>; incremental: boolean; complete: boolean };
	assert.equal(first.windows.length, SEGMENT_SAVE_EVERY);
	assert.deepEqual([first.incremental, first.complete], [true, false]);
	assert.deepEqual(chunks[0].result, { partial: true, doneFiles: [], doneWindows: { "supabase::a": first.windows.map((w) => w.t0) } });
	const last = chunks[1].segmentChunk as { windows: Array<{ t0: number }>; complete: boolean; durationSec: number };
	assert.equal(last.windows.length, 3);
	assert.equal(last.complete, true);
	assert.equal(last.durationSec, 64);
	assert.deepEqual((chunks[1].result as { doneWindows: Record<string, number[]> }).doneWindows["supabase::a"].length, 15, "every start saved so far");
	const done = patches.find((p) => p.status === "done") as { result: { files: Array<Record<string, unknown>> } };
	assert.deepEqual(done.result.files, [{ provider: "supabase", fileId: "a", durationSec: 64, windowCount: 15, resumedWindows: 0, chunked: true }]);
	// The file is noted done after its last chunk, with no stale window list.
	const noted = patches.filter((p) => !p.segmentChunk && !p.progress && p.status === "running").at(-1);
	assert.deepEqual(noted?.result, { partial: true, doneFiles: [{ provider: "supabase", fileId: "a" }] });
});

test("a resumed segment pass skips the saved windows and a refused save stops the pass", async () => {
	const embedded: number[] = [];
	const result = await runSegmentIndex(
		{ files: [{ provider: "supabase", fileId: "a" }], resume: { files: [], windows: { "supabase::a": [0, 4, 8.0001, 40] } } },
		{
			indexOne: fakeIndexOne(5),
			onWindow: async ({ window }: { window: { t0: number } }) => {
				embedded.push(window.t0);
			},
			onFile: async () => true,
		},
	);
	assert.deepEqual(embedded, [12, 16], "windows 0, 4 and 8 were saved by the dead holder; 40 is past the file");
	assert.deepEqual(result.files, [{ provider: "supabase", fileId: "a", durationSec: 24, windowCount: 5, resumedWindows: 3, chunked: true }]);
	assert.deepEqual(resumeWindowList({ windows: { "supabase::a": [4, "x", null] } }, { provider: "supabase", fileId: "a" }), [4]);
	assert.deepEqual(resumeWindowList(undefined, { provider: "supabase", fileId: "a" }), []);

	await assert.rejects(
		runVisionTool(
			{ jobId: "j4", tool: "source_index_segments", args: { files: [{ provider: "supabase", fileId: "a", url: "u" }] } },
			{
				patchJob: async (body: Record<string, unknown>) => (body.segmentChunk ? { ok: false, error: "not the holder" } : { ok: true }),
				instanceId: "salad-vision-1",
				appBaseUrl: "https://app.example",
				controlToken: "t",
				segmentIndexOne: fakeIndexOne(2),
			},
		),
		/not the holder/,
	);
});

test("an index pass notes its reach after each saved chunk, keeps finished files, and notes nothing after a refused save", async () => {
	const key = "supabase::b";
	const run = async (replies: boolean[]) => {
		const patches: Array<Record<string, unknown>> = [];
		const seen: Array<Record<string, unknown>> = [];
		await runVisionTool(
			{
				jobId: "j9",
				tool: "source_index_vision",
				args: {
					files: [
						{ provider: "supabase", fileId: "a", url: "u" },
						{ provider: "supabase", fileId: "b", url: "u" },
					],
					resume: { files: ["supabase::a"], stills: { [key]: 28 } },
				},
			},
			{
				instanceId: "salad-vision-1",
				patchJob: async (body: Record<string, unknown>) => {
					patches.push(body);
					return body.visionChunk ? { ok: true, saved: replies.shift() } : { ok: true };
				},
				runVisionIndex: async (
					args: Record<string, unknown>,
					_report: unknown,
					onChunk: (chunk: unknown, reach: unknown) => Promise<boolean>,
					onFileDone: (summary: unknown) => unknown,
				) => {
					seen.push(args);
					const b = { provider: "supabase", fileId: "b" };
					await onChunk(b, { stills: 60, text: null });
					await onChunk(b, { stills: 92, text: 300 });
					await onFileDone(b);
					return { ok: true, files: [], chunked: true };
				},
			},
		);
		const notes = patches.filter((p) => !p.visionChunk && p.status === "running" && p.result).map((p) => p.result);
		return { notes, seen };
	};
	const a = { provider: "supabase", fileId: "a" };
	const b = { provider: "supabase", fileId: "b" };
	const clean = await run([true, true]);
	assert.deepEqual((clean.seen[0].files as Array<{ fileId: string }>).map((f) => f.fileId), ["b"]);
	assert.deepEqual((clean.seen[0].resume as { stills: unknown }).stills, { [key]: 28 }, "the runner gets the reach");
	assert.deepEqual(clean.notes, [
		{ partial: true, doneFiles: [a], doneStills: { [key]: 60 } },
		{ partial: true, doneFiles: [a], doneStills: { [key]: 92 }, doneText: { [key]: 300 } },
		{ partial: true, doneFiles: [a, b] },
	]);
	const refused = await run([false, true]);
	assert.deepEqual(refused.notes, [], "a hole in the saves is never noted past, nor the file called done");
});

test("a save the app did not answer is sent again; a refusal is not", async () => {
	// No answer: a transport failure, a 5xx, a body that is not the app's.
	for (const reply of [{ ok: false, status: 0, error: "UND_ERR_SOCKET" }, { ok: false, status: 502 }, { ok: false, status: 429 }, {}, null]) {
		assert.equal(isUnansweredPatch(reply), true, JSON.stringify(reply));
	}
	// An answer, whatever it says.
	for (const reply of [{ ok: true, saved: true }, { ok: true, skipped: true, lost: true }, { ok: false, error: "not the holder" }, { ok: false, status: 409 }]) {
		assert.equal(isUnansweredPatch(reply), false, JSON.stringify(reply));
	}

	const slept: number[] = [];
	const retry = { waitsMs: [1, 2, 3], sleep: async (ms: number) => void slept.push(ms), log: () => {} };
	const replies: unknown[] = [{ ok: false, status: 0, error: "The operation was aborted due to timeout" }, { ok: false, status: 503 }, { ok: true, saved: true }];
	let sent = 0;
	const answered = await patchUntilAnswered(async () => replies[sent++], { jobId: "j" }, retry);
	assert.deepEqual(answered, { ok: true, saved: true });
	assert.deepEqual([sent, slept], [3, [1, 2]]);

	sent = 0;
	const refused = await patchUntilAnswered(async () => (sent++, { ok: true, skipped: true, lost: true }), { jobId: "j" }, retry);
	assert.deepEqual([refused.lost, sent], [true, 1], "a refusal is not asked twice");

	sent = 0;
	const never = await patchUntilAnswered(async () => (sent++, { ok: false, status: 0 }), { jobId: "j" }, retry);
	assert.deepEqual([isUnansweredPatch(never), sent], [true, 4], "one try and one per wait, then the last non-answer");
});

test("a segment pass survives a dropped save and a dropped done; a done that never lands fails the run", async () => {
	const retry = { waitsMs: [0, 0], sleep: async () => {}, log: () => {} };
	const job = { jobId: "j5", tool: "source_index_segments", args: { files: [{ provider: "supabase", fileId: "a", url: "u" }] } };
	const base = { instanceId: "salad-vision-1", appBaseUrl: "https://app.example", controlToken: "t", segmentIndexOne: fakeIndexOne(2), saveRetry: retry };
	const dropped = new Set(["segment", "done"]);
	const sent: string[] = [];
	const out = await runVisionTool(job, {
		...base,
		patchJob: async (body: Record<string, unknown>) => {
			const kind = body.segmentChunk ? "segment" : body.status === "done" ? "done" : "other";
			sent.push(kind);
			// The first save and the first done get no answer (2026-11-11: a 20 s timeout, a socket reset).
			if (dropped.delete(kind)) return { ok: false, status: 0, error: "UND_ERR_SOCKET" };
			return { ok: true, saved: true };
		},
	});
	assert.equal(out.handled, true);
	assert.equal(sent.filter((k) => k === "segment").length, 2, "the save went out again");
	assert.equal(sent.filter((k) => k === "done").length, 2, "the last write went out again");

	await assert.rejects(
		runVisionTool(job, {
			...base,
			patchJob: async (body: Record<string, unknown>) =>
				body.status === "done" ? { ok: false, status: 0, error: "fetch failed" } : { ok: true, saved: true },
		}),
		// `unanswered`: the machine then reports no error (salad-job-loop.mjs shouldReportError), so the job is run again.
		(e: Error & { unanswered?: boolean }) => /the finished result did not reach the app: fetch failed/.test(e.message) && e.unanswered === true,
	);

	// Cancelled while the last write waits for its answer: it is not sent again.
	let finishes = 0;
	await assert.rejects(
		runWithJobCancel("j5", () =>
			runVisionTool(job, {
				...base,
				saveRetry: { ...retry, sleep: async () => void cancelJob("j5") },
				patchJob: async (body: Record<string, unknown>) => {
					if (body.status !== "done") return { ok: true, saved: true };
					finishes += 1;
					return { ok: false, status: 503 };
				},
			}),
		),
		/Cancelled by caller/,
	);
	assert.equal(finishes, 1);
});

test("the progress reporter sends one patch per distinct blob with the claim", async () => {
	const patches: Array<Record<string, unknown>> = [];
	const report = makeVisionProgressReporter("j2", {
		patchJob: async (body: Record<string, unknown>) => {
			patches.push(body);
			return {};
		},
		instanceId: "salad-vision-1",
	});
	await report({ progress: 10, message: "a" });
	await report({ progress: 10, message: "a" });
	await report({ progress: 20, message: "b" });
	report(null);
	assert.equal(patches.length, 2);
	assert.equal(patches[0].claimed_by, "salad-vision-1");
	assert.equal(patches[0].status, "running");
});

test("the controller and the Salad vision server call the same dispatcher", () => {
	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /import \{ isVisionDispatchTool, runVisionTool \} from "\.\/vision-dispatch\.mjs"/);
	assert.match(controller, /if \(isVisionDispatchTool\(job\.tool\)\) \{[\s\S]*?await runVisionTool\(job, \{[\s\S]*?withGpu: \(fn\) => withSegmentGpu\(pool, fn\)/);
	// Both hand it the write that goes out once: it sends its own saves again.
	assert.match(controller, /await runVisionTool\(job, \{[^}]*?patchJob: patchOnce,/);
	for (const gone of [
		'import { runQcOnVideo } from "./qc-job.mjs"',
		'import { runVisionUnderstand } from "./vision-job.mjs"',
		"async function patchMomentChunk(",
		"async function savedMomentFrames(",
		'if (job.tool === "source_index_moments")',
		'if (job.tool === "source_index_segments" || job.tool === "source_search_vision")',
	]) {
		assert.ok(!controller.includes(gone), `controller still has: ${gone}`);
	}
	assert.match(controller, /params\.set\("faceCompare", faceCompareReady\(\) \? "1" : "0"\)/);
	const server = read("workers/vision/src/server.mjs");
	assert.match(server, /from "\.\.\/\.\.\/ai-image-video\/src\/vision-dispatch\.mjs"/);
	assert.match(server, /runVisionTool\(job, \{[\s\S]*?patchJob: ctx\.patchOnce/);
	assert.match(server, /accept: \(job\) => isVisionDispatchTool\(job\.tool\)/);
	assert.doesNotMatch(server, /[Tt]ranscribe\w*\(|cpu-transcribe|stt:/);
	assert.match(server, /pendingKeys: \["comfyJobs"\]/);
	assert.ok(!server.includes("withGpu:"), "the thin server does not stop llama around an embed");
});

test("the index and segment runners report each finished file", () => {
	const index = read("workers/ai-image-video/src/vision-index.mjs");
	assert.match(index, /export async function runVisionIndex\(args = \{\}, onProgress, onChunk, onFileDone\)/);
	assert.match(index, /if \(chunked && typeof onFileDone === "function"\) \{\s*await onFileDone\(\{ provider: file\.provider, fileId: file\.fileId \}\);/);
	const segments = read("workers/ai-image-video/src/segment-embed.mjs");
	assert.match(segments, /export async function runSegmentIndex\(args = \{\}, hooks = \{\}\)/);
	assert.match(segments, /\(await hooks\.onFile\(result\)\) === true/);
	assert.match(segments, /chunked: true,/);
	const dispatch = read("workers/ai-image-video/src/vision-dispatch.mjs");
	assert.match(dispatch, /result: \{ partial: true, doneFiles: \[\.\.\.doneFiles\] \}/);
	assert.match(dispatch, /segmentChunk: \{/);
	assert.match(dispatch, /incremental: true,\s*complete,/);
	assert.match(dispatch, /doneWindows: \{ \[fileKey\(file\)\]:/);
	assert.match(segments, /if \(e\?\.stopPass === true\) throw e;/, "a refused save ends the pass instead of becoming a per-file error");
	const route = read("app/api/worker/jobs/route.ts");
	assert.match(route, /persistSegmentChunk\(\{/, "the jobs route hands every segmentChunk, incremental or not, to the persist layer");
});

test("a box runs its own capability check once, when ready and idle", async () => {
	const { bootProbeDue, bootProbeTick, newBootProbeState, BOOT_PROBE_MAX_TRIES, BOOT_PROBE_RETRY_MS } = await import(
		"../workers/ai-image-video/src/boot-probe.mjs"
	);
	const idle = { gate: "pass", payload: "ready", contexts: 0, activeJobs: 0, gpuMode: "chrome", llmPinned: false, livestream: "off" };
	assert.equal(bootProbeDue(newBootProbeState(), idle, 1000), true);
	assert.equal(bootProbeDue(newBootProbeState(), { ...idle, payload: "n/a", gpuMode: "idle" }, 1000), true, "a box that loads no weights");
	for (const busy of [
		{ gate: "pending" },
		{ payload: "loading" },
		{ payload: "retrying" },
		{ contexts: 1 },
		{ activeJobs: 1 },
		{ gpuMode: "llm" },
		{ gpuMode: "comfy" },
		{ llmPinned: true },
		{ livestream: "live" },
	]) {
		assert.equal(bootProbeDue(newBootProbeState(), { ...idle, ...busy }, 1000), false, JSON.stringify(busy));
	}

	// Runs once; a second look does nothing.
	const quiet = { log() {}, warn() {} } as unknown as Console;
	let runs = 0;
	const state = newBootProbeState();
	const ok = { read: async () => idle, run: async () => void (runs += 1), now: () => 1000, log: quiet };
	assert.equal(await bootProbeTick(state, ok), true);
	assert.equal(await bootProbeTick(state, ok), false);
	assert.equal(runs, 1);
	assert.equal(state.done, true);

	// A try that fails waits, then is repeated, a few times at most.
	let clock = 1000;
	let tries = 0;
	const failing = newBootProbeState();
	const bad = {
		read: async () => idle,
		run: async () => {
			tries += 1;
			throw new Error("the marks did not reach the server");
		},
		now: () => clock,
		log: quiet,
	};
	assert.equal(await bootProbeTick(failing, bad), true);
	assert.equal(await bootProbeTick(failing, bad), false, "inside the wait");
	for (let i = 0; i < 6; i++) {
		clock += BOOT_PROBE_RETRY_MS;
		await bootProbeTick(failing, bad);
	}
	assert.equal(tries, BOOT_PROBE_MAX_TRIES);
	assert.equal(failing.done, false);

	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /if \(config\.browserEditor\) startBootProbe\(\{/, "the editor image only, never the ai-image-video box");
	assert.match(controller, /runCapabilityProbe\(\{ pool, comfy: false \}\)/, "the Comfy workflows stay on request");
});
