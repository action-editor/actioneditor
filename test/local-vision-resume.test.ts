/**
 * A local vision index that survives a reload: what a stopped pass says, what
 * the next run carries on from, what the control and the work list are told,
 * and a model download that stops moving.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileIndexResume, planIndexStills } from "../lib/source/vision/shared/index-resume";
import { visionProgress } from "../lib/source/vision/passes";
import { createStallWatch, describeLoadError, isNoRoomError, LOAD_STALL_MS, loadStallMessage } from "../lib/llm/backends/load-stall";
import { getModelsForBackend } from "../lib/llm/backends/model-catalog";
import {
	LOCAL_STOPPED_ERROR,
	localCaptionsPass,
	localIndexResume,
	localResumeArgs,
	localVisionStatus,
	settleStoppedVision,
} from "../packages/actioneditor-editor/services/local-vision";
import { withProgress, type LocalVisionJob } from "../packages/actioneditor-editor/services/local-vision-jobs";

const src = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const counts = { faces: 3, appearance: 3, objects: 4, text: 1 };

test("a pass that says running with nothing behind it becomes a stop the next press finishes", () => {
	const index = settleStoppedVision({ status: "running", updatedAt: 1, faces: [1], partial: { stills: 8, text: 6, counts } }, false);
	assert.equal(index?.status, "failed");
	assert.equal(index?.error, LOCAL_STOPPED_ERROR);
	// What was saved stays, with how far it got.
	assert.deepEqual(index?.faces, [1]);
	assert.equal(index?.partial?.stills, 8);

	const captions = settleStoppedVision({ status: "done", updatedAt: 1, momentsStatus: "running", moments: [] }, false);
	assert.equal(captions?.status, "done");
	assert.equal(captions?.momentsStatus, "failed");
	assert.equal(captions?.momentsError, LOCAL_STOPPED_ERROR);

	// A pass some tab is running, and a record that is already true, are left alone.
	assert.equal(settleStoppedVision({ status: "running", updatedAt: 1 }, true), null);
	assert.equal(settleStoppedVision({ status: "done", updatedAt: 1, momentsStatus: "done" }, false), null);
	assert.equal(settleStoppedVision(null, false), null);
});

test("the next run carries on after the saved stills, and a re-index or a finished file starts clean", () => {
	const stopped = { status: "failed" as const, updatedAt: 1, durationSec: 40, faces: ["a"], objects: ["o"], partial: { stills: 8, text: 6, counts } };
	const resume = localIndexResume(stopped, false);
	assert.deepEqual(resume?.rows.faces, ["a"]);
	assert.deepEqual(resume?.rows.text, []);
	assert.equal(resume?.durationSec, 40);
	assert.equal(localIndexResume(stopped, true), null);
	assert.equal(localIndexResume({ ...stopped, status: "done" }, false), null);
	assert.equal(localIndexResume({ status: "failed", updatedAt: 1 }, false), null);
	assert.equal(localIndexResume({ ...stopped, partial: { stills: null, text: null, counts } }, false), null);

	// The saved reach reads back through the indexer's own resume rules.
	const from = fileIndexResume(localResumeArgs("f1", stopped.partial), { provider: "Local", fileId: "f1" });
	assert.equal(from.active, true);
	assert.equal(from.stills, 8);
	assert.equal(from.text, 6);
	assert.deepEqual(from.counts, counts);
	assert.deepEqual(
		planIndexStills([0, 2, 4, 6, 7, 8, 10, 12], from),
		[
			{ t: 7, textOnly: true },
			{ t: 8, textOnly: true },
			{ t: 10, textOnly: false },
			{ t: 12, textOnly: false },
		],
	);
	// Another file's reach is not this file's.
	assert.equal(fileIndexResume(localResumeArgs("f1", stopped.partial), { provider: "Local", fileId: "f2" }).active, false);
});

test("the control counts the captions pass, and a stopped file offers to finish", () => {
	assert.equal(localCaptionsPass({ status: "running" }), undefined);
	assert.equal(localCaptionsPass({ status: "done" }), "none");
	assert.equal(localCaptionsPass({ status: "done", momentsStatus: "done" }), "done");
	assert.equal(localCaptionsPass({ status: "done", momentsStatus: "failed" }), "failed");
	// This device's own answer: asking again would give the same one.
	assert.equal(localCaptionsPass({ status: "done", momentsStatus: "skipped" }), undefined);

	const done = localVisionStatus("f1", { status: "done", updatedAt: 1, momentsStatus: "done" });
	assert.equal(visionProgress(done.passes ?? { index: "none", segments: "none" }).phase, "done");
	const stopped = localVisionStatus("f1", { status: "done", updatedAt: 1, momentsStatus: "failed", momentsError: LOCAL_STOPPED_ERROR });
	assert.equal(visionProgress(stopped.passes ?? { index: "none", segments: "none" }).phase, "partial");
	assert.equal(stopped.error, LOCAL_STOPPED_ERROR);
	const noPicture = localVisionStatus("f1", { status: "done", updatedAt: 1, momentsStatus: "skipped" });
	assert.equal(visionProgress(noPicture.passes ?? { index: "none", segments: "none" }).phase, "done");
});

test("a job's progress line changes only when the words or the share do", () => {
	const job: LocalVisionJob = { fileId: "f1", name: "a.mp4", pass: "index", message: "Starting the index", pct: null, since: 1 };
	const next = withProgress(job, "Indexing still 3 of 40", 16.4);
	assert.equal(next.message, "Indexing still 3 of 40");
	assert.equal(next.pct, 16);
	assert.equal(withProgress(next, "Indexing still 3 of 40", 16), next);
	assert.equal(withProgress(next, undefined, undefined), next);
	assert.equal(withProgress(next, "x", 250).pct, 100);
});

test("the local index saves slices, holds a lock, reports to the work list, and the previewer has a length before any index", () => {
	const vision = src("packages/actioneditor-editor/services/local-vision.ts");
	assert.doesNotMatch(vision, /persistChunk: async \(\) => false/);
	assert.match(vision, /loadResume: async \(\) => \(resume \? localResumeArgs\(fileId, resume\.reach\) : null\)/);
	assert.match(vision, /locks\.request\(LOCK_PREFIX \+ fileId, \{ ifAvailable: true \}/);
	assert.match(vision, /await settleStoppedFiles\(rows\)/);
	const work = src("packages/actioneditor-editor/services/local-work.ts");
	assert.match(work, /for \(const job of listLocalVisionJobs\(\)\)/);
	assert.match(work, /subscribeLocalVisionJobs\(fn\)/);
	assert.match(src("packages/actioneditor-editor/editor/VisionIndexControl.tsx"), /useLocalVisionJob\(isLocal \? file\.fileId : null\)/);
	assert.match(src("packages/actioneditor-editor/editor/use-source-vision.ts"), /indexLocalSourceVision\(f\.fileId, \{ reindex: opts\.reindex === true \}\)/);
	assert.match(src("packages/actioneditor-editor/editor/VisionTimeline.tsx"), /overview\.durationSec > 0 \? overview\.durationSec : \(mediaDurationSec \?\? 0\)/);
});

test("a model download that stops moving ends with a reason, and a finished one is never called stalled", () => {
	const watch = createStallWatch(0);
	watch.progress(0.2, "Downloading: 600 / 2650 MB", 1_000);
	assert.equal(watch.stalled(1_000 + LOAD_STALL_MS - 1), false);
	// The same line again is no progress.
	watch.progress(0.2, "Downloading: 600 / 2650 MB", 100_000);
	assert.equal(watch.stalled(1_000 + LOAD_STALL_MS), true);
	watch.progress(0.21, "Downloading: 640 / 2650 MB", 200_000);
	assert.equal(watch.stalled(200_000 + LOAD_STALL_MS - 1), false);
	// The read into memory after the download says nothing, however long it takes.
	watch.progress(0.95, "Downloading: 2650 / 2650 MB", 300_000);
	assert.equal(watch.stalled(300_000 + LOAD_STALL_MS * 10), false);

	assert.match(loadStallMessage("Qwen2.5-VL 3B", "~2.8 GB"), /^Qwen2\.5-VL 3B \(~2\.8 GB\) stopped downloading: no progress for 3 minutes\. The disk may be full/);
	assert.equal(isNoRoomError("QuotaExceededError: The quota has been exceeded."), true);
	assert.equal(isNoRoomError("write failed: ENOSPC"), true);
	assert.equal(isNoRoomError("404 Not Found"), false);
	assert.match(describeLoadError("QuotaExceededError", "Qwen2.5-VL 3B", "~2.8 GB"), /out of storage\. Free some space/);
	assert.equal(describeLoadError("404 Not Found", "x"), "404 Not Found");
	const backend = src("lib/llm/backends/wllama-backend.ts");
	assert.match(backend, /reject\(new Error\(loadStallMessage\(modelEntry\?\.label, modelEntry\?\.sizeLabel\)\)\)/);
});

test("a download that did not give the model says why and what to do, in the 160 characters the model picker shows", () => {
	// As the engine and llm-worker.js say it (test/browser/model-download.spec.ts has the real ones).
	const said = (why: string, label = "Qwen 3.5 4B") => describeLoadError(`model download: ${why} from huggingface.co`, label, "~2.7 GB");
	const site = "Qwen 3.5 4B was not downloaded: huggingface.co";
	for (const code of [408, 429, 500, 503]) assert.equal(said(`HTTP ${code}`), `${site} cannot send it right now (error ${code}). Try again in a few minutes.`);
	for (const code of [404, 410]) assert.equal(said(`HTTP ${code}`), `${site} no longer has the file (error ${code}). Choose another model.`);
	for (const code of [400, 401, 403]) assert.equal(said(`HTTP ${code}`), `${site} refused to send it (error ${code}). Choose another model.`);
	assert.equal(said("not a model file"), `${site} sent something else, not the model. If this network asks you to sign in, do that and try again.`);
	assert.equal(said("cut off at 10 of 20"), "Qwen 3.5 4B was not downloaded: the connection to huggingface.co ended too early. Try again.");
	for (const { label } of getModelsForBackend("wllama")) {
		for (const why of ["HTTP 429", "HTTP 404", "HTTP 403", "not a model file", "cut off at 10 of 20"]) assert.ok(said(why, label).length <= 160, said(why, label));
	}
	// A site whose name reads like a full disk.
	assert.equal(describeLoadError("model download: HTTP 404 from quota.example.com"), "The model was not downloaded: quota.example.com no longer has the file (error 404). Choose another model.");
});
