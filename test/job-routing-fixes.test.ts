import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DEAD_PIN_AFTER_MS, dropDeadPin } from "../lib/fleet/retry-pin";
import {
	TRANSCRIBE_ORPHAN_AFTER_MS,
	transcribeClaimIsLive,
} from "../lib/fleet/transcribe-replica";
import { readJobFollowingRetries, retryJobIdOf } from "../lib/mcp/retry-chain";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("a retry drops the pin of a box that has gone silent and keeps a live one", () => {
	const now = 1_000_000_000;
	const machines = [
		{ instanceId: "live", lastSeenAt: now - 10_000 },
		{ instanceId: "gone", lastSeenAt: now - DEAD_PIN_AFTER_MS - 1 },
	];
	assert.deepEqual(dropDeadPin({ a: 1, __instanceId: "live" }, machines, now), {
		a: 1,
		__instanceId: "live",
	});
	assert.deepEqual(dropDeadPin({ a: 1, __instanceId: "gone", instanceId: "gone" }, machines, now), {
		a: 1,
	});
	assert.deepEqual(dropDeadPin({ a: 1, __instanceId: "never-seen" }, machines, now), { a: 1 });
	assert.deepEqual(dropDeadPin({ a: 1 }, machines, now), { a: 1 });
});

test("a transcription with recent progress is live even with no box holding it", () => {
	const now = 5_000_000;
	assert.equal(transcribeClaimIsLive(null, [], now, now - 12_000), true);
	assert.equal(
		transcribeClaimIsLive(null, [], now, now - TRANSCRIBE_ORPHAN_AFTER_MS - 1),
		false,
	);
	assert.equal(transcribeClaimIsLive(null, [], now), false);
	assert.equal(transcribeClaimIsLive("clore-1", [], now, Number.NaN), false);
});

test("retryJobIdOf only follows an errored row that names its retry", () => {
	assert.equal(retryJobIdOf({ status: "error", args: { __retryJobId: "b" } }), "b");
	assert.equal(retryJobIdOf({ status: "running", args: { __retryJobId: "b" } }), null);
	assert.equal(retryJobIdOf({ status: "error", args: { __retried: true } }), null);
	assert.equal(retryJobIdOf({ status: "error", args: null }), null);
});

function fakeJobs(rows: Record<string, Record<string, unknown>>) {
	return {
		from() {
			let id = "";
			const q = {
				select: () => q,
				eq: (col: string, value: string) => {
					if (col === "id") id = value;
					return q;
				},
				maybeSingle: async () => ({ data: rows[id] ?? null, error: null }),
			};
			return q;
		},
	} as unknown as Parameters<typeof readJobFollowingRetries>[0];
}

test("a poll of a retried job reports the retry and its id", async () => {
	const supabase = fakeJobs({
		a: { status: "error", error: "local model failed", args: { __retryJobId: "b" } },
		b: { status: "error", error: "box died", args: { __retryJobId: "c" } },
		c: { status: "done", error: null, args: {} },
	});
	const out = await readJobFollowingRetries(supabase, "a", "u", "status, error");
	assert.equal(out.jobId, "c");
	assert.equal(out.row?.status, "done");
});

test("a retry row that is missing leaves the last row found as the answer", async () => {
	const supabase = fakeJobs({
		a: { status: "error", error: "local model failed", args: { __retryJobId: "gone" } },
	});
	const out = await readJobFollowingRetries(supabase, "a", "u", "status, error");
	assert.equal(out.jobId, "a");
	assert.equal(out.row?.error, "local model failed");
});

test("cloud-only requests cannot land on the user's tab", () => {
	assert.match(
		read("app/api/editor/export/offload/route.ts"),
		/preferContainer: true,[\s\S]{0,200}__workerOnly: true/,
	);
	assert.match(
		read("app/api/social/[socialId]/route.ts"),
		/\{ preferContainer: true, __workerOnly: true \}/,
	);
	const relay = read("lib/mcp/relay.ts");
	assert.match(
		relay,
		/enqueueOnBrowserEditor\(supabase, opts\);\s*if \(onEditor\) return onEditor;[\s\S]{0,400}__workerOnly === true\)\s*\{\s*throw new McpToolError/,
	);
	assert.match(relay, /const named = await sessionStartHost\(supabase, opts\);\s*const pageless = named\?\.host \? null : await sessionStartWithoutPage\(supabase, opts\);\s*const start = [^\n]*\n\s*const host = start\?\.host \?\? null;/);
	const claim = read("app/api/mcp/jobs/route.ts");
	assert.match(claim, /args\.__workerOnly === true && body\.worker === false/);
	assert.match(read("packages/actioneditor-editor/services/mcp-relay-client.ts"), /worker: isSaladWorker\(\),/);
});

test("every relay and drain retry records the new job id on the original", () => {
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /args\.__retryJobId = retryJobId/);
	assert.match(relay, /const retry = await enqueueForWorker\([\s\S]{0,80}\);\s*await markRetried\(supabase, jobId, retry\);/);
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(pending, /__retried: true, __retryJobId: inserted\.id/);
	assert.match(pending, /dropDeadPin\(cleanArgs, retryMachines, now\)/);
	for (const p of [
		"app/api/mcp/jobs/[jobId]/route.ts",
		"app/api/source-transcribe/offload/route.ts",
		"app/api/clip-ideas/offload/route.ts",
		"app/api/social-meta/offload/route.ts",
	]) {
		assert.match(read(p), /readJobFollowingRetries/, p);
	}
});

test("background jobs are not hidden forever behind an idle worker Chrome", () => {
	const pending = read("app/api/worker/pending/route.ts");
	assert.match(
		pending,
		/const workerPageFirst = \([^)]*\) =>\s*onlineWorker\.has\(j\.user_id as string\) &&\s*leftToWorkerPage\(j\.tool as string, now - new Date\(j\.created_at as string\)\.getTime\(\), STALLED_MS\);/,
	);
	assert.match(pending, /let backgroundJobs: PendingJob\[\] = backgroundJobsRaw\s*\.filter\(\(j\) => !workerPageFirst\(j\)\)/);
	// A pipeline's render asked for by name waits the same few seconds.
	assert.match(pending, /if \(needsPipelinePage\(j\.tool as string\) && workerPageFirst\(j\)\) continue;\s*interactiveJobs\.push\(\{/);
});

test("a render with no sound is saved without asking for its words", () => {
	// Live 2026-12-25 (d73be2d4): the transcript of a silent render failed in the page and again as a job.
	const run = read("packages/actioneditor-editor/editor/generate/use-generate-run.ts");
	const add = run.slice(run.indexOf("const addToReviewQueue"), run.indexOf('fetch("/api/pipeline-queue"'));
	const skip = add.indexOf('if (!entry && r.renderCheck?.hasAudioTrack === false) entry = { words: [], text: "" };');
	assert.ok(skip > 0, "a file with no sound track has no words");
	assert.ok(skip < add.indexOf("await transcribeVideo(r.videoUrl)"), "decided before the transcript starts");
});

test("a machine's page writing clip ideas or social copy is not closed for other work", () => {
	const pending = read("app/api/worker/pending/route.ts");
	// Only a job this machine runs: one in the person's own tab says nothing about the machine's page.
	assert.match(pending, /if \(row\.instance_id === instanceId && isPageLanguageTool\(row\.tool as string\)\) \{\s*writingUserIds\.add/);
	assert.match(pending, /\.select\("user_id, tool, instance_id"\)/);
	assert.match(pending, /if \(now - connected >= STALLED_MS && !writingUserIds\.has\(u\.userId\)\) u\.stalled = true;/);
});

test("a job that finishes while paused keeps its result", () => {
	const route = read("app/api/worker/jobs/route.ts");
	assert.match(route, /finishedWhilePaused = row\?\.status === "paused" && body\.status === "done"/);
	assert.match(route, /\.in\("status", finishedWhilePaused \? \["paused"\] : gate\.statuses\)/);
});

test("the unclaimed reaper counts from when a job went back to pending", async () => {
	const { isPendingUnclaimed } = await import("../lib/mcp/job-staleness");
	const now = Date.parse("2026-10-25T12:00:00Z");
	const old = "2026-10-25T09:00:00Z";
	assert.equal(
		isPendingUnclaimed({ status: "pending", created_at: old, updated_at: old, tool: "media_understand" }, now),
		true,
	);
	assert.equal(
		isPendingUnclaimed(
			{
				status: "pending",
				created_at: old,
				updated_at: old,
				tool: "clip_generate_ideas",
				args: { __requeuedAt: now - 5 * 60_000 },
			},
			now,
		),
		false,
	);
});

test("the reaper leaves waiting jobs alone and resubmits without a dead pin", () => {
	const src = read("lib/mcp/job-staleness.ts");
	assert.match(src, /if \(await waitingOnLiveJob\(supabase, row\)\) \{\s*return \{ failed: false/);
	assert.match(src, /dropDeadPin\(args, await loadMachines\(supabase\), Date\.now\(\)\)/);
	assert.match(src, /const retryArgs = await withoutDeadPin\(supabase, cleanArgs\)/);
	assert.match(read("lib/mcp/job-pause.ts"), /__requeuedAt: Date\.now\(\)/);
	const jobs = read("app/api/worker/jobs/route.ts");
	assert.match(jobs, /__visionWait: wait,\s*__requeuedAt: Date\.now\(\)/);
	assert.match(jobs, /__qwenCompletions: body\.completions, __requeuedAt: Date\.now\(\)/);
});

test("editor components take the cancel check from the client-safe module", () => {
	for (const p of [
		"packages/actioneditor-editor/editor/PipelineAiContentSection.tsx",
		"packages/actioneditor-editor/editor/ComposeStillSection.tsx",
		"packages/actioneditor-editor/editor/GenerateImagePanel.tsx",
		"packages/actioneditor-editor/editor/inspector/AiSceneInspectorSection.tsx",
		"packages/actioneditor-editor/editor/inspector/AiImageInspectorSection.tsx",
	]) {
		const src = read(p);
		// lib/mcp/job-cancel imports the server job graph, which pulls sharp into the browser build.
		assert.doesNotMatch(src, /from "@\/lib\/mcp\/job-cancel"/, p);
		assert.match(src, /from "@\/lib\/mcp\/job-cancelled"/, p);
	}
	assert.doesNotMatch(read("lib/mcp/job-cancelled.ts"), /^import /m);
});

test("an unclaimed layout check fails after ten minutes and is resubmitted only to a tab that can run it", async () => {
	const { isPendingUnclaimed, pendingUnclaimedMessage, pendingUnclaimedMs, QC_PENDING_UNCLAIMED_MS, PENDING_UNCLAIMED_MS } =
		await import("../lib/mcp/job-staleness");
	assert.equal(QC_PENDING_UNCLAIMED_MS, 10 * 60_000);
	assert.equal(pendingUnclaimedMs("queue_qc_render"), QC_PENDING_UNCLAIMED_MS);
	assert.equal(pendingUnclaimedMs("media_understand"), PENDING_UNCLAIMED_MS);
	const now = Date.parse("2026-10-28T02:11:00Z");
	const created = "2026-10-28T02:00:00Z";
	assert.equal(
		isPendingUnclaimed({ status: "pending", created_at: created, updated_at: created, tool: "queue_qc_render" }, now),
		true,
	);
	assert.equal(
		isPendingUnclaimed({ status: "pending", created_at: created, updated_at: created, tool: "media_understand" }, now),
		false,
	);
	assert.match(pendingUnclaimedMessage(11 * 60_000, "queue_qc_render"), /No checking machine came online in 11m/);
	assert.match(pendingUnclaimedMessage(61 * 60_000), /Queued for 61m without a machine/);
	const src = read("lib/mcp/job-staleness.ts");
	// No checking machine came: the user's own tab is the only second chance (lib/mcp/vision-fallback.ts).
	assert.match(src, /if \(row\.tool === "queue_qc_render" && !tabFallback\) return false;/);
	assert.match(src, /new Date\(now - QC_PENDING_UNCLAIMED_MS\)\.toISOString\(\)/);
	assert.match(src, /\.lt\("created_at", new Date\(now - pendingUnclaimedMs\(row\.tool, row\.args\)\)\.toISOString\(\)\)/);
});

test("a question is not held for the user's fleet Chrome page, which cannot answer it", () => {
	// The page claims no Qwen text job (packages/actioneditor-editor/services/mcp-relay-client.ts
	// has no director_ask handler); the controller runs them. Treating the page as
	// cover cost every ask STALLED_MS while the user had an index or editor open.
	assert.match(
		read("app/api/worker/pending/route.ts"),
		/!shouldStampComfyJob\(\(j\.tool as string\) \?\? "", args\) &&\s*!isQwen38TextTool\(\(j\.tool as string\) \?\? ""\) &&\s*isCovered\(userId, \(j\.tool as string\) \?\? "", args\)/,
	);
});

test("a worker-only retry keeps the failed job's queue place and restarts its wait clock", async () => {
	const { isPendingUnclaimed, workerRetryArgs, workerRetryPlace } = await import("../lib/mcp/job-staleness");
	const now = Date.parse("2026-11-08T20:10:27Z");
	const row = {
		id: "10a8bd28",
		user_id: "u",
		tool: "source_index_segments",
		args: { files: [], __requeuedAt: now - 4 * 3600_000 },
		attempts: 0,
		progress: null,
		status: "error",
		created_at: "2026-11-08T01:24:34.081Z",
		updated_at: "2026-11-08T20:10:27Z",
	};
	assert.deepEqual(workerRetryPlace(row, false), { created_at: row.created_at });
	const args = workerRetryArgs(row, { ...row.args }, now);
	assert.equal(args.__workerOnly, true);
	assert.equal(args.__requeuedAt, now);
	// The old created_at does not expire it: the hour counts from the retry.
	const retry = { status: "pending", created_at: row.created_at, updated_at: row.updated_at, tool: row.tool, args };
	assert.equal(isPendingUnclaimed(retry, now + 30 * 60_000), false);
	assert.equal(isPendingUnclaimed(retry, now + 66 * 60_000), true);

	// Offered to the tab, or a transcription: today's created_at, no clock stamp.
	assert.deepEqual(workerRetryPlace(row, true), {});
	const tr = { ...row, tool: "source_transcribe" };
	assert.deepEqual(workerRetryPlace(tr, false), {});
	assert.equal(workerRetryArgs(tr, { a: 1 }, now).__requeuedAt, undefined);
	// No readable created_at: today's behavior.
	assert.deepEqual(workerRetryPlace({ ...row, created_at: undefined }, false), {});
});
