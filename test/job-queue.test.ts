import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	canStepReorder,
	cascadeDeleteIds,
	compareJobOrder,
	inferDependsOn,
	isBlockedByDependency,
	isBlockedByPrerequisite,
	jobDependsOn,
	jobQueueItemFromRow,
	pendingClaimable,
	sortJobQueue,
	validateReorder,
	waitingOn,
	type JobQueueItem,
} from "../lib/mcp/job-queue";
import {
	estimateJobProgress,
	jobProgressLabel,
	jobProgressStage,
	type McpJobSnapshot,
} from "../lib/mcp/job-progress";

function item(
	partial: Partial<JobQueueItem> & Pick<JobQueueItem, "id" | "tool">,
): JobQueueItem {
	return {
		status: "pending",
		args: {},
		queuePosition: null,
		createdAt: "2026-08-29T12:00:00.000Z",
		priority: 0,
		...partial,
	};
}

test("compareJobOrder: queue_position then priority then created_at; nulls last", () => {
	const a = item({ id: "a", tool: "x", queuePosition: 2, createdAt: "2026-08-29T12:00:00.000Z" });
	const b = item({ id: "b", tool: "x", queuePosition: 1, createdAt: "2026-08-29T13:00:00.000Z" });
	const c = item({ id: "c", tool: "x", queuePosition: null, createdAt: "2026-08-29T11:00:00.000Z" });
	assert.deepEqual(
		sortJobQueue([a, c, b]).map((j) => j.id),
		["b", "a", "c"],
	);
	const hi = item({ id: "hi", tool: "x", priority: 1, createdAt: "2026-08-29T14:00:00.000Z" });
	const lo = item({ id: "lo", tool: "x", priority: -1, createdAt: "2026-08-29T10:00:00.000Z" });
	assert.equal(compareJobOrder(hi, lo) < 0, true);
});

test("two renders queued in the same millisecond: one is ahead, the other waits", () => {
	// The pending route rebuilds a job's created_at through toISOString() and
	// keeps its siblings' raw Postgres strings. Compared as text the raw form
	// sorted first, so two audio exports queued together on 2026-11-05 each saw
	// the other ahead in the render lane and the box never claimed either.
	const raw = "2026-11-05T00:19:15.775874+00:00";
	const iso = new Date(raw).toISOString();
	const aac = item({ id: "f7e6d8f9", tool: "template_render_audio", createdAt: iso });
	const flac = item({ id: "abedb7f4", tool: "template_render_audio", createdAt: iso });
	const siblings = [
		item({ id: "f7e6d8f9", tool: "template_render_audio", createdAt: raw }),
		item({ id: "abedb7f4", tool: "template_render_audio", createdAt: raw }),
	];
	assert.equal(compareJobOrder(siblings[0]!, aac), 0, "the same job in both forms ties");
	const blocked = [aac, flac].filter((j) => isBlockedByPrerequisite(j, siblings));
	assert.deepEqual(
		blocked.map((j) => j.id),
		["f7e6d8f9"],
		"exactly one of the two waits, and it is the higher id",
	);
	assert.equal(sortJobQueue([aac, flac])[0]?.id, "abedb7f4", "the lower id is ahead");
	// A later job still goes behind an earlier one, whatever the text forms.
	const later = item({ id: "00000000", tool: "template_render_audio", createdAt: "2026-11-05T00:19:15.776Z" });
	assert.ok(compareJobOrder(siblings[1]!, later) < 0, "a microsecond string before a later millisecond");
	assert.ok(isBlockedByPrerequisite(later, siblings), "the later render waits on both");
});

test("isBlockedByDependency: prerequisites only, no render rule (v2); v1's isBlockedByPrerequisite keeps it", () => {
	// Owner decision 2026-11-08: in v2 a user may run any number of renders at once.
	const running = item({ id: "r1", tool: "template_render_video", status: "running", args: { templateId: "t1" } });
	const first = item({ id: "r2", tool: "editor_export_video", args: { templateId: "t2" }, createdAt: "2026-08-29T12:00:00.000Z" });
	const second = item({ id: "r3", tool: "generate_run", args: { templateId: "t3" }, createdAt: "2026-08-29T12:01:00.000Z" });
	const siblings = [running, first, second];
	for (const job of [first, second]) {
		assert.equal(isBlockedByDependency(job, siblings), false, `${job.id}: v2 holds no render behind another`);
		assert.equal(isBlockedByPrerequisite(job, siblings), true, `${job.id}: v1 still does`);
	}
	// A real prerequisite still holds a job in v2: the upscale before the render of the same media.
	const upscale = item({ id: "u", tool: "editor_upscale_video", status: "running", args: { mediaId: "m1" } });
	const render = item({ id: "r", tool: "generate_run", args: { mediaId: "m1" } });
	assert.equal(isBlockedByDependency(render, [upscale, render]), true);
	assert.equal(isBlockedByDependency(render, [{ ...upscale, status: "done" }, render]), false);
	assert.equal(isBlockedByPrerequisite(render, [upscale, render]), true);
});

test("inferDependsOn requires a shared resource key and a known pair", () => {
	const upscale = item({
		id: "u",
		tool: "editor_upscale_video",
		args: { mediaId: "m1" },
	});
	const render = item({
		id: "r",
		tool: "generate_run",
		args: { mediaId: "m1" },
	});
	const other = item({
		id: "o",
		tool: "generate_run",
		args: { mediaId: "m2" },
	});
	assert.equal(jobDependsOn(render, upscale), true);
	assert.equal(jobDependsOn(upscale, render), false);
	assert.equal(inferDependsOn(render, [upscale, other]), "u");
	assert.equal(inferDependsOn(other, [upscale]), null);
});

test("validateReorder rejects a dependent before its prerequisite", () => {
	const upscale = item({ id: "u", tool: "editor_upscale_video", args: { mediaId: "m1" } });
	const render = item({ id: "r", tool: "generate_run", args: { mediaId: "m1" } });
	assert.equal(validateReorder(["u", "r"], [upscale, render]).ok, true);
	const bad = validateReorder(["r", "u"], [upscale, render]);
	assert.equal(bad.ok, false);
	assert.equal(canStepReorder(["u", "r"], [upscale, render], 1, 0), false);
	assert.equal(canStepReorder(["u", "r"], [upscale, render], 0, 1), false);
	const other = item({ id: "t", tool: "source_transcribe", args: { sourceId: "s1" } });
	assert.equal(
		canStepReorder(["u", "t", "r"], [upscale, other, render], 0, 1),
		true,
	);
});

test("transcribe only blocks clip ideas on the same file; generate is not blocked", () => {
	const transcribeA = item({
		id: "ta",
		tool: "source_transcribe",
		args: { pipelineId: "p1", fileId: "a" },
	});
	const transcribeB = item({
		id: "tb",
		tool: "source_transcribe",
		args: { pipelineId: "p1", fileId: "b" },
	});
	const clipsA = item({
		id: "ca",
		tool: "clip_generate_ideas",
		args: { pipelineId: "p1", fileId: "a" },
	});
	const generate = item({
		id: "g",
		tool: "generate_run",
		args: { pipelineId: "p1" },
	});
	assert.equal(jobDependsOn(clipsA, transcribeA), true);
	assert.equal(jobDependsOn(clipsA, transcribeB), false);
	assert.equal(jobDependsOn(generate, clipsA), false);
	assert.equal(jobDependsOn(generate, transcribeA), false);
	assert.deepEqual(
		pendingClaimable([generate], [transcribeA, transcribeB, clipsA, generate]).map(
			(j) => j.id,
		),
		["g"],
	);
	const campaignTranscribe = item({
		id: "tc",
		tool: "source_transcribe",
		args: { pipelineId: "p1", sourceId: "campaign:x", fileId: "m2" },
	});
	const campaignClips = item({
		id: "cc",
		tool: "clip_generate_ideas",
		args: { pipelineId: "p1", sourceId: "campaign:x", fileId: "m1" },
	});
	assert.equal(jobDependsOn(campaignClips, campaignTranscribe), false);
});

test("generate_run waits on editor_generate_image for the same pipeline", () => {
	const still = item({
		id: "img",
		tool: "editor_generate_image",
		args: { pipelineId: "p1" },
	});
	const render = item({
		id: "g",
		tool: "generate_run",
		args: { pipelineId: "p1" },
	});
	assert.equal(jobDependsOn(render, still), true);
	assert.equal(jobDependsOn(still, render), false);
});

test("unrelated jobs may sit between a prerequisite pair", () => {
	const upscale = item({ id: "u", tool: "editor_upscale_video", args: { mediaId: "m1" } });
	const transcribe = item({ id: "t", tool: "source_transcribe", args: { sourceId: "s1" } });
	const render = item({ id: "r", tool: "generate_run", args: { mediaId: "m1" } });
	assert.equal(
		validateReorder(["u", "t", "r"], [upscale, transcribe, render]).ok,
		true,
	);
});

test("claim-skip while prerequisite is pending or paused", () => {
	const upscale = item({
		id: "u",
		tool: "editor_upscale_video",
		status: "paused",
		args: { mediaId: "m1" },
	});
	const render = item({
		id: "r",
		tool: "generate_run",
		args: { mediaId: "m1" },
	});
	assert.equal(isBlockedByPrerequisite(render, [upscale, render]), true);
	const wait = waitingOn(render, [upscale, render]);
	assert.equal(wait?.jobId, "u");
	assert.match(wait?.label ?? "", /upscal/i);
	assert.deepEqual(
		pendingClaimable([render], [upscale, render]).map((j) => j.id),
		[],
	);
	const doneUpscale = { ...upscale, status: "done" };
	assert.equal(isBlockedByPrerequisite(render, [doneUpscale, render]), false);
});

test("cascade delete takes dependents, not the prerequisite", () => {
	const upscale = item({
		id: "u",
		tool: "editor_upscale_video",
		args: { mediaId: "m1" },
	});
	const render = item({
		id: "r",
		tool: "generate_run",
		args: { mediaId: "m1" },
	});
	const qc = item({
		id: "q",
		tool: "queue_qc_render",
		args: { mediaId: "m1" },
	});
	assert.deepEqual(new Set(cascadeDeleteIds(upscale, [upscale, render, qc])), new Set(["u", "r", "q"]));
	assert.deepEqual(cascadeDeleteIds(render, [upscale, render, qc]).sort(), ["q", "r"]);
});

test("hop tools chain on avatarId + hop index", () => {
	const h0 = item({
		id: "h0",
		tool: "avatar_expand_clip",
		args: { avatarId: "av", hopIndex: 0 },
	});
	const h1 = item({
		id: "h1",
		tool: "avatar_regenerate_segment",
		args: { avatarId: "av", hopIndex: 1 },
	});
	assert.equal(jobDependsOn(h1, h0), true);
	assert.equal(jobDependsOn(h0, h1), false);
});

test("jobQueueItemFromRow reads __priority and queue_position", () => {
	const row = jobQueueItemFromRow({
		id: "x",
		tool: "source_transcribe",
		status: "paused",
		args: { __priority: -1, sourceId: "s" },
		queue_position: 3,
		created_at: "2026-08-29T12:00:00.000Z",
	});
	assert.equal(row.priority, -1);
	assert.equal(row.queuePosition, 3);
	assert.equal(row.status, "paused");
});

test("paused progress is frozen and labeled Paused", () => {
	const snap: McpJobSnapshot = {
		jobId: "j",
		tool: "editor_animate_scene",
		status: "paused",
		done: false,
		failed: false,
		progress: 40,
		message: "Wan sampling 8/20",
		phase: "i2v",
		source: "comfy",
		error: null,
		url: null,
		glbUrl: null,
		mediaId: null,
		createdAt: "2026-08-29T12:00:00.000Z",
		startedAt: "2026-08-29T12:00:00.000Z",
		updatedAt: "2026-08-29T12:05:00.000Z",
	};
	assert.equal(estimateJobProgress(snap, 5 * 60_000, 40, Date.now()), 40);
	assert.equal(jobProgressLabel(snap), "Paused");
	assert.equal(jobProgressStage(snap), "Paused");
});

test("pause, resume, cascade delete, and drain skip paused rows", () => {
	const pause = readFileSync("lib/mcp/job-pause.ts", "utf8");
	assert.match(pause, /pauseOwnedMcpJob/);
	assert.match(pause, /resumeOwnedMcpJob/);
	assert.match(pause, /pauseAllOwnedMcpJobs/);
	assert.match(pause, /in\("status", \["pending", "running"\]\)/);
	assert.match(pause, /eq\("status", "paused"\)/);

	const del = readFileSync("lib/mcp/job-delete.ts", "utf8");
	assert.match(del, /cascadeDeleteIds/);
	assert.match(del, /cancelOwnedMcpJob/);

	const jobs = readFileSync("lib/mcp/tools/jobs.ts", "utf8");
	assert.match(jobs, /name: "mcp_job_pause"/);
	assert.match(jobs, /name: "mcp_job_resume"/);
	assert.match(jobs, /name: "mcp_job_reorder"/);
	assert.match(jobs, /name: "mcp_job_delete"/);
	assert.match(jobs, /nextStepResumeJob/);

	const getJob = readFileSync("app/api/mcp/jobs/[jobId]/route.ts", "utf8");
	assert.match(getJob, /status: data.status/);

	const drain = readFileSync("app/api/mcp/jobs/route.ts", "utf8");
	assert.match(drain, /pendingClaimable/);

	const controller = readFileSync("workers/ai-image-video/src/controller.mjs", "utf8");
	assert.match(
		controller,
		/const outcome = await runWithJobCancel\(job\.jobId, \(\) => runComfyJob\(job, pool\)\);\s*\n\s*if \(outcome\?\.skipped\) continue;\s*\n\s*started = true;\s*\n\s*break;/,
	);
	assert.match(controller, /another box already has it/);
	assert.match(controller, /return \{ skipped: true \}/);

	const panel = readFileSync(
		"app/(workspace)/workspace/job-queue-panel.tsx",
		"utf8",
	);
	// The panel polls: fast while open or while a job is live, slowly otherwise.
	assert.match(panel, /const ms = open \|\| live \? 2500 : 15_000;/);
	assert.ok(!/\.channel\(/.test(panel));
});

test("help collapses the Available queue and restores only a prior expansion", async () => {
	const { queueOpenForHelp } = await import("../lib/help/panel-queue");

	const collapsed = queueOpenForHelp(true, true, null);
	assert.equal(collapsed.open, false);
	assert.equal(collapsed.savedBeforeHelp, true);

	const restored = queueOpenForHelp(false, false, collapsed.savedBeforeHelp);
	assert.equal(restored.open, true);
	assert.equal(restored.savedBeforeHelp, null);

	const stayed = queueOpenForHelp(true, false, null);
	assert.equal(stayed.open, false);
	assert.equal(stayed.savedBeforeHelp, false);
	const stillClosed = queueOpenForHelp(false, false, stayed.savedBeforeHelp);
	assert.equal(stillClosed.open, false);

	const idle = queueOpenForHelp(false, true, null);
	assert.equal(idle.open, true, "a help-closed event with no snapshot leaves the queue alone");

	const bar = readFileSync("app/(workspace)/workspace/automation-status-bar.tsx", "utf8");
	const hub = readFileSync("packages/actioneditor-editor/tour/TourHub.tsx", "utf8");
	assert.match(bar, /HELP_PANEL_EVENT/);
	assert.match(bar, /requestCloseHelp\(\)/);
	assert.match(hub, /dispatchHelpPanel\(isOpen\)/);
	assert.match(hub, /HELP_PANEL_CLOSE_EVENT/);
});
