import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
	renderedVideosIn,
	backgroundJobNote,
	backgroundJobsFromDetails,
	QC_UNCLAIMED_MS,
	qcSkippedOutcome,
	readJobPoll,
} from "../lib/ai-director/background-jobs";
import { buildDirectorContinuePrompt } from "../lib/ai-director/director-runtime";
import { directorYieldsTool } from "../lib/ai-director/run-mcp-tool";

const require = createRequire(import.meta.url);

test("a running image job is handed back so the chat can keep answering", () => {
	const jobs = backgroundJobsFromDetails([
		'editor_generate_image: {"status":"running","jobId":"job-1","note":"Queued"}',
		'editor_set_text: {"ok":true}',
	]);
	assert.deepEqual(jobs, [{ jobId: "job-1", tool: "editor_generate_image" }]);
});

test("a finished job yields the image or video URL", () => {
	const image = readJobPoll({
		status: "done",
		result: { imageUrl: "https://cdn.example/still.png" },
	});
	assert.equal(image.kind, "ready");
	if (image.kind !== "ready") return;
	assert.equal(image.url, "https://cdn.example/still.png");
	const video = readJobPoll({
		status: "done",
		result: { samples: [{ videoUrl: "https://cdn.example/clip.mp4" }] },
	});
	assert.equal(video.kind, "ready");
	if (video.kind !== "ready") return;
	assert.equal(video.url, "https://cdn.example/clip.mp4");
	assert.equal(readJobPoll({ status: "running", jobId: "job-1" }).kind, "wait");
});

test("a finished job tells the director to insert it or fix a failed layout check", () => {
	const insert = backgroundJobNote("editor_generate_image", "job-1", {
		url: "https://cdn.example/still.png",
		error: null,
		detail: "{}",
	});
	assert.match(insert, /BACKGROUND JOB done/);
	assert.match(insert, /mediaUrl/);
	const qc = backgroundJobNote("queue_qc_render", "job-2", {
		url: null,
		error: null,
		detail: '{"verdict":{"pass":false}}',
	});
	assert.match(qc, /verdict.pass is false/);
	const render = backgroundJobNote("generate_run", "job-3", {
		url: null,
		error: null,
		detail: '{"ok":true}',
	});
	assert.match(render, /video finished rendering/);
	assert.match(render, /queue_qc_render/);
	// An export is a file, not a review item: the note carries its link and
	// does not send the chat on to check or publish it.
	const videos = renderedVideosIn({ ok: true, videoUrl: "https://cdn.example/out.mp4" });
	assert.equal(videos[0]?.url, "https://cdn.example/out.mp4", "a single videoUrl is read as the video");
	const exported = backgroundJobNote("editor_export_video", "job-4", {
		url: null,
		error: null,
		detail: '{"ok":true}',
		videos,
	});
	assert.match(exported, /cdn\.example\/out\.mp4/);
	assert.ok(!/queue_qc_render/.test(exported));
	assert.match(exported, /not in the review queue/);
});

test("a video render frees the director chat", () => {
	assert.equal(directorYieldsTool("generate_run"), true);
	assert.equal(directorYieldsTool("generate_videos_from_clips"), true);
	assert.equal(directorYieldsTool("editor_animate_image"), true);
	assert.equal(directorYieldsTool("editor_ai_scene"), true);
	assert.equal(directorYieldsTool("template_render_video"), true);
	assert.equal(directorYieldsTool("editor_set_text"), false);
});

test("the director keeps going after a generation and still runs the layout check", () => {
	const prompt = buildDirectorContinuePrompt(["editor_generate_image: running"]);
	assert.match(prompt, /Do not call mcp_job_status/);
	assert.match(prompt, /BACKGROUND JOB/);
	assert.match(prompt, /queue_qc_render/);
	assert.match(prompt, /verdict.pass is false/);
});

test("a finished render carries its files whole, ahead of the clipped detail", () => {
	const { renderedVideosFromNote } = require("../lib/ai-director/background-jobs") as typeof import("../lib/ai-director/background-jobs");
	const long = "x".repeat(900);
	const poll = readJobPoll({
		status: "done",
		result: {
			ok: true,
			videos: [
				{ title: "row 1", videoUrl: "https://cdn.example/a.mp4", queueItemId: "q-1", ratioId: "9:16", durationSec: 40 },
				{ title: "row 1", videoUrl: "https://cdn.example/b.mp4", queueItemId: "q-2", ratioId: "16:9", note: long },
			],
		},
	});
	assert.equal(poll.kind, "ready");
	if (poll.kind !== "ready") return;
	assert.deepEqual(
		poll.videos.map((v) => [v.url, v.queueItemId, v.ratioId]),
		[
			["https://cdn.example/a.mp4", "q-1", "9:16"],
			["https://cdn.example/b.mp4", "q-2", "16:9"],
		],
	);
	const note = backgroundJobNote("generate_run", "job-9", poll);
	assert.match(note, /^BACKGROUND JOB done tool=generate_run jobId=job-9 videos=\[/);
	const back = renderedVideosFromNote(note);
	assert.deepEqual(back.map((v) => v.queueItemId), ["q-1", "q-2"]);
	assert.equal([...note.matchAll(/"queueItemId"\s*:\s*"([^"]+)"/g)].length >= 2, true, "both queue items survive the clip");
	assert.deepEqual(renderedVideosFromNote("BACKGROUND JOB done tool=generate_run jobId=j {}"), []);
});

test("a check nobody claimed is let go and the copy goes ahead", () => {
	const pending = readJobPoll({ status: "pending" });
	assert.equal(pending.kind, "wait");
	if (pending.kind !== "wait") return;
	assert.equal(pending.status, "pending");
	const running = readJobPoll({ status: "running" });
	assert.equal(running.kind === "wait" ? running.status : null, "running");
	assert.ok(QC_UNCLAIMED_MS >= 2 * 60_000 && QC_UNCLAIMED_MS <= 10 * 60_000);

	const outcome = qcSkippedOutcome("no checking machine came online");
	assert.equal(outcome.skipped, true);
	assert.deepEqual(JSON.parse(outcome.detail), { skipped: true, reason: "no checking machine came online" });
	const note = backgroundJobNote("queue_qc_render", "job-qc", outcome);
	assert.match(note, /^BACKGROUND JOB qc tool=queue_qc_render jobId=job-qc \{"skipped":true/);
	assert.match(note, /was not checked/);
	assert.match(note, /continue to the title and description/);
	assert.doesNotMatch(note, /fix the edit and render again/);

	// The panel gives up on an unclaimed check after the window and cancels it;
	// the storyboard turns the skipped verdict into an approvable card that says so.
	const hub = readFileSync(join(process.cwd(), "packages/actioneditor-editor/tour/TourHub.tsx"), "utf8");
	assert.match(hub, /read\.status === "pending" &&\s*Date\.now\(\) - startedAt > QC_UNCLAIMED_MS/);
	assert.match(hub, /tool: "mcp_job_cancel", args: \{ jobId \}/);
	assert.match(hub, /qcSkippedOutcome\("no checking machine came online"\)/);
	const flow = readFileSync(join(process.cwd(), "lib/ai-director/storyboard-flow.ts"), "utf8");
	assert.match(flow, /verdict\?\.skipped === true/);
	assert.match(flow, /Not checked: \$\{reason\}/);
	// One clip, one check: the tool rides a check already queued for the item.
	const queue = readFileSync(join(process.cwd(), "lib/mcp/tools/queue.ts"), "utf8");
	assert.match(queue, /const active = await activeQcJob\(ctx, id, effectiveUserId\);\s*if \(active\) return active;/);
	assert.match(queue, /\.eq\("args->>queueItemId", queueItemId\)/);
});
