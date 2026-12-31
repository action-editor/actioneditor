import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import {
	isMcpJobCancelled,
	MCP_JOB_CANCELLED,
} from "../lib/mcp/job-cancel";
import { workerJobWriteGate } from "../lib/fleet/job-claim";
import { jobIsOver } from "../lib/job/poll";
import { mayRunAgain } from "../lib/mcp/retry-chain";
import {
	estimateJobProgress,
	isSamplerProgress,
	jobLipSyncFailed,
	jobProgressCaption,
	assignedJobMessage,
	jobProgressLabel,
	jobProgressStage,
	jobStageCopy,
	jobTalkingError,
	mapSamplerToBand,
	mergeWorkerJobProgress,
	parkedJobProgress,
	progressForStatus,
	settledJobProgress,
	type McpJobSnapshot,
} from "../lib/mcp/job-progress";

function snap(partial: Partial<McpJobSnapshot>): McpJobSnapshot {
	return {
		jobId: "job-1",
		status: "running",
		done: false,
		failed: false,
		progress: null,
		message: null,
		phase: null,
		error: null,
		url: null,
		glbUrl: null,
		mediaId: null,
		createdAt: "2026-08-20T16:00:00.000Z",
		startedAt: "2026-08-20T16:00:00.000Z",
		updatedAt: "2026-08-20T16:00:00.000Z",
		...partial,
	};
}

test("mapSamplerToBand interpolates Comfy value/max into a job band", () => {
	assert.equal(mapSamplerToBand(0, 20, 12, 72), 12);
	assert.equal(mapSamplerToBand(10, 20, 12, 72), 42);
	assert.equal(mapSamplerToBand(20, 20, 12, 72), 72);
	assert.equal(mapSamplerToBand(0, 0, 12, 72), 12);
});

test("mergeWorkerJobProgress never lets a later stamp go backward", () => {
	const merged = mergeWorkerJobProgress(
		{ progress: 40, message: "Wan sampling 8/20", source: "comfy" },
		{ progress: 6, message: "GPU box found — starting Wan…", phase: "assigned" },
	);
	assert.equal(merged.progress, 40);
	assert.equal(merged.message, "GPU box found — starting Wan…");
});

test("assign stamp crawls 6→14 instead of jumping the five-minute clock", () => {
	const t0 = Date.parse("2026-08-20T16:00:00.000Z");
	const assigned = snap({ progress: 6, phase: "assigned", message: "GPU box found — starting Wan…" });
	assert.equal(estimateJobProgress(assigned, 5 * 60_000, 0, t0), 6);
	const later = estimateJobProgress(assigned, 5 * 60_000, 0, t0 + 60_000);
	assert.ok(later > 6 && later <= 14, `expected a loading crawl, got ${later}`);
	assert.equal(estimateJobProgress(assigned, 5 * 60_000, 0, t0 + 10 * 60_000), 14);
});

test("sampler percent wins and the UI floor stays monotonic", () => {
	const sampling = snap({
		progress: 42,
		phase: "i2v",
		source: "comfy",
		value: 10,
		max: 20,
		message: "Wan sampling 10/20",
	});
	assert.equal(isSamplerProgress(sampling), true);
	assert.equal(estimateJobProgress(sampling, 5 * 60_000, 14), 42);
	assert.equal(estimateJobProgress(snap({ progress: 6, phase: "assigned" }), 5 * 60_000, 42), 42);
	assert.equal(jobProgressLabel(sampling), "Wan sampling 10/20");
});

test("fallback clock caps at 28 so it cannot claim almost-done", () => {
	const t0 = Date.parse("2026-08-20T16:00:00.000Z");
	const running = snap({ progress: null, status: "running" });
	assert.equal(estimateJobProgress(running, 5 * 60_000, 0, t0), 8);
	assert.equal(estimateJobProgress(running, 5 * 60_000, 0, t0 + 5 * 60_000), 28);
	assert.equal(estimateJobProgress(running, 5 * 60_000, 14, t0), 14);
});

test("the stage reads as plain language and names the medium", () => {
	assert.equal(
		jobProgressStage(snap({ tool: "editor_animate_scene", stage: "creating" })),
		"Creating your video",
	);
	assert.equal(
		jobProgressStage(snap({ tool: "editor_generate_image", stage: "creating" })),
		"Creating your image",
	);
	assert.equal(
		jobProgressStage(snap({ tool: "editor_generate_mesh", stage: "saving" })),
		"Saving your 3D model",
	);
	// Stages that are the same whatever is being made stay medium-neutral.
	assert.equal(jobProgressStage(snap({ tool: "editor_generate_image", stage: "warmup" })), "Warming up");
	assert.equal(
		jobProgressStage(snap({ tool: "editor_generate_image", stage: "polishing" })),
		"Adding the final details",
	);
	// No engine jargon reaches the user.
	for (const stage of ["queued", "warmup", "creating", "polishing", "saving"] as const) {
		const copy = jobProgressStage(snap({ tool: "editor_animate_scene", stage })) ?? "";
		assert.doesNotMatch(copy, /wan|comfy|sampl|vae|gpu|latent/i, `jargon in "${copy}"`);
	}
});

test("stage falls back to the job status for rows written without one", () => {
	assert.equal(jobProgressStage(snap({ status: "pending" })), "Waiting for a free machine");
	assert.equal(jobProgressStage(snap({ phase: "assigned" })), "Waiting for a free machine");
	assert.equal(
		jobProgressStage(snap({ status: "running", tool: "editor_animate_scene" })),
		"Creating your video",
	);
	assert.equal(jobProgressStage(snap({ done: true, status: "done" })), "Done");
	assert.equal(jobProgressStage(snap({ failed: true, status: "error" })), null);
	assert.equal(jobProgressStage(null), null);
	// A stage the app does not know must not crash or leak through.
	assert.equal(
		jobProgressStage(snap({ status: "running", stage: "nonsense" as never })),
		"Creating your video",
	);
});

test("caption puts the stage in parentheses after the percentage", () => {
	assert.equal(jobProgressCaption(42, "Creating your video"), "42% (Creating your video)");
	assert.equal(jobProgressCaption(33.4, null), "33%", "no stage leaves the percentage alone");
	assert.equal(jobProgressCaption(140, "Warming up"), "100% (Warming up)");
	assert.equal(
		jobProgressCaption(0, jobStageCopy("queued")),
		"0% (Waiting for a free machine)",
		"a job whose first poll has not landed still reads as queued",
	);
});

test("a stage survives later stamps that omit it", () => {
	const merged = mergeWorkerJobProgress(
		{ progress: 40, stage: "creating", source: "comfy" },
		{ progress: 45, message: "Motion clip ready" },
	);
	assert.equal(merged.stage, "creating");
	assert.equal(
		mergeWorkerJobProgress({ stage: "creating" }, { stage: "polishing" }).stage,
		"polishing",
	);
});

test("lip-sync failure is a done i2v job with talkingError", () => {
	assert.equal(jobTalkingError(snap({ done: true, status: "done" })), null);
	assert.equal(
		jobTalkingError(
			snap({
				done: true,
				status: "done",
				result: { mode: "i2v", talkingError: "Face not detected" },
			}),
		),
		"Face not detected",
	);
	assert.equal(
		jobLipSyncFailed(
			snap({
				done: true,
				status: "done",
				result: { mode: "i2v", talkingError: "Face not detected" },
			}),
		),
		true,
	);
	assert.equal(
		jobLipSyncFailed(
			snap({
				done: true,
				status: "done",
				result: { mode: "talking_scene", talkingError: "stale" },
			}),
		),
		false,
	);
});

test("done is 100 and failed keeps the last number", () => {
	assert.equal(estimateJobProgress(snap({ done: true, status: "done", progress: 40 }), 5 * 60_000, 40), 100);
	assert.equal(
		estimateJobProgress(snap({ failed: true, status: "error", progress: 33 }), 5 * 60_000, 40),
		33,
	);
});

test("Cancelled by caller is a quiet cancel, not a generate failure", () => {
	assert.equal(isMcpJobCancelled(MCP_JOB_CANCELLED), true);
	assert.equal(isMcpJobCancelled("Generate failed"), false);
	assert.equal(isMcpJobCancelled(null), false);
});

test("the owner can cancel a pending job before a box claims it", () => {
	const cancel = readFileSync("lib/mcp/job-cancel.ts", "utf8");
	assert.match(cancel, /in\("status", \["pending", "running", "paused"\]\)/);
	// Generation segments (and other domain rows) fail through the shared sync.
	assert.match(cancel, /syncDomainOnJobEnd\(/);
	assert.match(
		readFileSync("lib/mcp/job-domain-sync.ts", "utf8"),
		/avatar_generation_segments/,
	);
	assert.match(cancel, /MCP_JOB_CANCELLED/);

	const http = readFileSync("app/api/mcp/jobs/[jobId]/route.ts", "utf8");
	assert.match(http, /export async function DELETE/);
	assert.match(http, /deleteOwnedMcpJobs/);

	const userPatch = readFileSync("app/api/mcp/jobs/route.ts", "utf8");
	assert.match(userPatch, /\.in\("status", WRITABLE\)/, "a cancelled row must not be marked done by a later PATCH");
	assert.match(userPatch, /const WRITABLE = \["pending", "running"\];/);

	const worker = readFileSync("app/api/worker/jobs/route.ts", "utf8");
	assert.match(worker, /skipped: true/);
	assert.match(
		worker,
		/\.in\("status", finishedWhilePaused \? \["paused"\] : gate\.statuses\)/,
		"a worker must not overwrite a cancelled job",
	);
	for (const nextStatus of [undefined, "running", "done", "error"]) {
		for (const rowStatus of ["pending", "running", "paused", "done", "error"]) {
			for (const heldBy of [null, "this-box", "another"]) {
				const gate = workerJobWriteGate({ nextStatus, rowStatus, heldBy, caller: "this-box" });
				const written: string[] = gate.action === "write" ? gate.statuses : [];
				assert.deepEqual(written.filter((status) => status !== "pending" && status !== "running"), []);
			}
		}
	}

	const mcp = readFileSync("lib/mcp/tools/jobs.ts", "utf8");
	assert.match(mcp, /cancelOwnedMcpJob/);

	const panel = readFileSync(
		"packages/actioneditor-editor/editor/GenerateImagePanel.tsx",
		"utf8",
	);
	assert.match(panel, /cancelMcpJob/);
	assert.match(panel, /cancelCloud/);

	const storyline = readFileSync(
		"packages/actioneditor-editor/editor/PipelineAiContentSection.tsx",
		"utf8",
	);
	assert.match(storyline, /cancelMcpJob/);
	assert.match(storyline, /cancelledJobIdsRef/);
	assert.match(storyline, /cancelRunningJob/);

	const hook = readFileSync(
		"packages/actioneditor-editor/editor/use-mcp-job-progress.ts",
		"utf8",
	);
	assert.match(hook, /const over = jobIsOver\(json\);/);
	assert.match(hook, /clearInterval\(t\)/);
	// A cancelled job is over at once: nothing runs it again, so its poller stops.
	const cancelled = { tool: "editor_generate_image", status: "error", error: MCP_JOB_CANCELLED, args: {}, attempts: 0 };
	assert.equal(mayRunAgain(cancelled), false);
	assert.equal(jobIsOver({ status: "error", failed: true, retrying: false }), true);
});

test("a language job's assign stamp says Qwen, not Wan", () => {
	assert.equal(assignedJobMessage("director_ask"), "Editor box found — loading Qwen…");
	assert.equal(assignedJobMessage("generate_social_meta"), "Editor box found — loading Qwen…");
	assert.equal(assignedJobMessage("editor_animate_image"), "GPU box found — starting Wan…");
	assert.equal(assignedJobMessage("source_index_speakers"), "Vision box found — starting…");
	assert.equal(assignedJobMessage("source_index_moments"), "Vision box found — starting…");
	const fresh = snap({ status: "pending", tool: "director_ask", updatedAt: new Date().toISOString() });
	assert.equal(jobProgressLabel(fresh), "Editor box found — loading Qwen…");
});

// Job 967b2bd9 (2026-11-09): generate_social_meta finished on clore-8f0f90ca2c14
// with the pending route's assign stamp still on the row.
const ASSIGN_STAMP = { phase: "assigned", stage: "queued", message: "Editor box found — loading Qwen…", progress: 6 };

test("a finished job never keeps the assign stamp", () => {
	assert.deepEqual(settledJobProgress(ASSIGN_STAMP, "done"), { progress: 100, phase: "done", message: "Done" });
	assert.deepEqual(settledJobProgress(null, "done"), { progress: 100, phase: "done", message: "Done" });
	// The finishing write's own message is the last word.
	assert.equal(settledJobProgress(ASSIGN_STAMP, "done", "Transcribed")?.message, "Transcribed");
	// An error keeps its percentage, drops the running message and stage.
	assert.deepEqual(settledJobProgress({ ...ASSIGN_STAMP, progress: 42 }, "error"), { progress: 42, phase: "error" });
	assert.equal(settledJobProgress(null, "error"), null);
	// An interview's parts and chunk counts stay.
	const parts = [{ kind: "clip" as const, url: "https://x/1.mp4" }];
	const kept = settledJobProgress({ ...ASSIGN_STAMP, parts, chunksDone: 3, chunksTotal: 3 }, "done");
	assert.deepEqual(kept?.parts, parts);
	assert.equal(kept?.chunksDone, 3);
});

test("readers settle rows finished before the write side did", () => {
	assert.deepEqual(progressForStatus("done", ASSIGN_STAMP), { progress: 100, phase: "done", message: "Done" });
	assert.deepEqual(progressForStatus("done", { progress: 100, phase: "done", message: "Transcribed" }), {
		progress: 100,
		phase: "done",
		message: "Transcribed",
	});
	assert.deepEqual(progressForStatus("error", ASSIGN_STAMP), { progress: 6, phase: "error" });
	assert.equal(progressForStatus("running", ASSIGN_STAMP), ASSIGN_STAMP);
	assert.equal(progressForStatus("pending", undefined), null);
});

// Job 5991a97c (2026-11-09): clip ideas released its box to wait on the vision
// job 77cbd937 and sat pending ten minutes reading "loading Qwen".
test("a job parked on a vision pass says so, not loading Qwen", () => {
	const parked = parkedJobProgress(ASSIGN_STAMP, "vision");
	assert.equal(parked.phase, "pending");
	assert.equal(parked.stage, "queued");
	assert.equal(parked.progress, 6);
	assert.match(parked.message ?? "", /scene timeline/);
	assert.doesNotMatch(parked.message ?? "", /loading Qwen/);
	assert.match(parkedJobProgress(null, "yield").message ?? "", /Back in the queue/);
	// Not mistaken for sampler work, so the bar stays a loading crawl.
	assert.equal(isSamplerProgress({ progress: parked.progress ?? null, phase: parked.phase ?? null }), false);
	const label = jobProgressLabel(
		snap({ status: "pending", tool: "clip_generate_ideas", message: parked.message ?? null, phase: "pending", progress: 6 }),
	);
	assert.match(label, /scene timeline/);
});

test("a language job past the assign window reads loading Qwen, not Wan", () => {
	const old = new Date(Date.now() - 60_000).toISOString();
	const row = { status: "running", phase: "assigned", progress: 6, startedAt: old, updatedAt: old, createdAt: old };
	assert.equal(jobProgressLabel(snap({ ...row, tool: "clip_generate_ideas" })), "Loading Qwen on the editor box…");
	assert.equal(jobProgressLabel(snap({ ...row, tool: "editor_animate_image" })), "Loading Wan on the box…");
});

test("the worker route parks and settles progress", () => {
	const route = readFileSync("app/api/worker/jobs/route.ts", "utf8");
	assert.match(route, /body\.release === true\) update\.progress = parkedJobProgress\(row\?\.progress, "vision"\)/);
	assert.match(route, /body\.questionYield === true\) update\.progress = parkedJobProgress\(row\?\.progress, "yield"\)/);
	assert.match(route, /settledJobProgress\(\s*update\.progress \?\? row\?\.progress,\s*body\.status,/);
	const status = readFileSync("lib/mcp/tools/jobs.ts", "utf8");
	assert.match(status, /progress: await progressWithVisionWait\(ctx\.supabase, data, progressForStatus\(data\.status, data\.progress\)\)/);
	const poll = readFileSync("app/api/mcp/jobs/[jobId]/route.ts", "utf8");
	assert.match(poll, /progressWithVisionWait\(supabase, data, progressForStatus\(data\.status, data\.progress\)\)/);
});

test("a row parked on its scene timeline shows the timeline's progress, not a frozen 6 %", async () => {
	const { visionWaitProgress } = await import("../lib/mcp/job-progress");
	const parked = parkedJobProgress({ progress: 6, phase: "assigned", message: "Editor box found — loading Qwen…" }, "vision");
	const running = visionWaitProgress(parked, {
		status: "running",
		progress: { phase: "understand", message: "Describing 348.88s", progress: 99 },
	}) as Record<string, unknown>;
	// The bar climbs with the timeline from where it parked (6 % → 28 %), not only the message.
	assert.equal(running.progress, 28);
	assert.equal(running.phase, "pending");
	const early = visionWaitProgress(parked, { status: "running", progress: { progress: 20 } }) as Record<string, unknown>;
	assert.equal(early.progress, 10);
	assert.equal(running.message, "Waiting for the scene timeline (99% · Describing 348.88s)…");
	const queued = visionWaitProgress(parked, { status: "pending", progress: null }) as Record<string, unknown>;
	assert.match(String(queued.message), /queued for a vision runner/);
	const done = visionWaitProgress(parked, { status: "done", progress: { progress: 100 } }) as Record<string, unknown>;
	assert.match(String(done.message), /done, back on an editor box next/);
	// Not parked, or no child row: unchanged.
	const live = { progress: 40, phase: "llm", message: "Scoring" };
	assert.deepEqual(visionWaitProgress(live, { status: "running", progress: { progress: 50 } }), live);
	assert.deepEqual(visionWaitProgress(parked, null), parked);
});

test("only a pending row with __visionWait reads a child", async () => {
	const { visionWaitJobId } = await import("../lib/mcp/vision-wait-progress");
	assert.equal(visionWaitJobId({ status: "pending", args: { __visionWait: "e1a030c6" } }), "e1a030c6");
	assert.equal(visionWaitJobId({ status: "running", args: { __visionWait: "e1a030c6" } }), null);
	assert.equal(visionWaitJobId({ status: "pending", args: {} }), null);
});

test("a language job's steps say how many answers are in and climb toward 95 %", async () => {
	const { languageStepProgress, VISION_WAIT_PROGRESS_MAX } = await import("../lib/mcp/job-progress");
	const start = languageStepProgress(0, false, "clip_generate_ideas");
	assert.equal(start.progress, 10);
	assert.equal(start.message, "Writing clip ideas…");
	const mid = languageStepProgress(40, false, "clip_generate_ideas");
	assert.ok(Number(mid.progress) > 60 && Number(mid.progress) < 95);
	assert.equal(mid.message, "Writing clip ideas — 40 answers so far…");
	// After a timeline wait the bar goes on from where the wait left it.
	assert.ok(Number(languageStepProgress(0, true, "clip_generate_ideas").progress) < VISION_WAIT_PROGRESS_MAX);
	assert.ok(Number(languageStepProgress(400, true).progress) <= 95);
	assert.equal(languageStepProgress(1, false, "generate_social_meta").message, "Writing social copy — 1 answer so far…");
	const route = readFileSync("app/api/worker/text-llm/route.ts", "utf8");
	assert.match(route, /languageStepProgress\(answers\.size, priorVisionWaits\(args\) >= 1, tool\)/);
});

// QA 2026-11-09 (job 99ab7e0d): the webinar read every chunk, then waited on
// its timeline: the bar went 69 % → 8 % → 78 %.
test("a clip-ideas bar only goes up across a timeline wait taken after the answers", async () => {
	const { languageStepProgress, visionWaitProgress } = await import("../lib/mcp/job-progress");
	const before = languageStepProgress(42, false, "clip_generate_ideas");
	const parked = parkedJobProgress(before, "vision");
	assert.equal(parked.progress, before.progress);
	const seen = [Number(before.progress), Number(parked.progress)];
	for (const pct of [0, 20, 54, 99]) {
		const p = visionWaitProgress(parked, { status: "running", progress: { progress: pct } }) as Record<string, unknown>;
		seen.push(Number(p.progress));
	}
	const done = visionWaitProgress(parked, { status: "done", progress: { progress: 100 } }) as Record<string, unknown>;
	seen.push(Number(done.progress));
	seen.push(Number(languageStepProgress(42, true, "clip_generate_ideas").progress));
	seen.push(Number(languageStepProgress(76, true, "clip_generate_ideas").progress));
	for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1], `went back: ${seen.join(" → ")}`);
	// The wait's end and the next step agree.
	assert.equal(Number(done.progress), Number(languageStepProgress(42, true).progress));
	assert.ok(seen[seen.length - 1] <= 95);
});
