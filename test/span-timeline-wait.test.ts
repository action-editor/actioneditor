/**
 * A clip-ideas run waits on one scene timeline at most, and stops waiting on
 * an optional span timeline after SPAN_TIMELINE_WAIT_MAX_MS (lib/fleet/vision-wait.ts).
 * Jobs 5991a97c and f0fa2ee4 (2026-11-09) spent 10–21 of 25–29 min parked on
 * timelines, three in a row for the second.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	clipJobReadyAfterVision,
	priorVisionWaits,
	SPAN_TIMELINE_WAIT_MAX_MS,
	spanTimelineWaitExpired,
	visionGaveUpArgs,
} from "../lib/fleet/vision-wait";

const NOW = 1_800_000_000_000;
const parked = (agoMs: number) => ({ __visionWait: "v1", __requeuedAt: NOW - agoMs, __visionWaits: 1 });

test("a span timeline holds the run until the cap, then lets it through", () => {
	assert.equal(clipJobReadyAfterVision(parked(60_000), "running", { optional: true, now: NOW }), false);
	assert.equal(clipJobReadyAfterVision(parked(SPAN_TIMELINE_WAIT_MAX_MS), "running", { optional: true, now: NOW }), true);
	assert.equal(clipJobReadyAfterVision(parked(SPAN_TIMELINE_WAIT_MAX_MS), "pending", { optional: true, now: NOW }), true);
});

test("a speechless file's timeline is never capped", () => {
	assert.equal(clipJobReadyAfterVision(parked(60 * 60_000), "running", { optional: false, now: NOW }), false);
	assert.equal(spanTimelineWaitExpired(parked(60 * 60_000), false, NOW), false);
});

test("a finished, failed or missing timeline lets the run through as before", () => {
	assert.equal(clipJobReadyAfterVision(parked(0), "done"), true);
	assert.equal(clipJobReadyAfterVision(parked(0), "error"), true);
	assert.equal(clipJobReadyAfterVision(parked(0), null), true);
	assert.equal(clipJobReadyAfterVision({}, "running"), true);
});

test("giving up drops the wait marker and records the timeline", () => {
	const next = visionGaveUpArgs({ provider: "Campaign", ...parked(0) });
	assert.equal(next.__visionWait, undefined);
	assert.equal(next.__visionGaveUp, "v1");
	assert.equal(next.provider, "Campaign");
	assert.equal(priorVisionWaits(next), 1, "a run that gave up does not wait again");
});

test("waits are counted, including rows parked before the count", () => {
	assert.equal(priorVisionWaits({}), 0);
	assert.equal(priorVisionWaits({ __visionWait: "v1" }), 1);
	assert.equal(priorVisionWaits({ __visionWaits: 2 }), 2);
});

test("the routes and the runs follow the rule", () => {
	const jobs = readFileSync("app/api/worker/jobs/route.ts", "utf8");
	assert.match(jobs, /\[VISION_WAITS_ARG\]: priorVisionWaits\(prev\) \+ 1/);
	const pending = readFileSync("app/api/worker/pending/route.ts", "utf8");
	assert.match(pending, /clipJobReadyAfterVision\(args, status, \{ optional: seen\?\.optional === true \}\)/);
	assert.match(pending, /visionGaveUpArgs\(args\)/);
	// The run is lib/clip/ideas-run.ts since stage 4b; a page's port starts the timeline.
	const run = ["packages/actioneditor-editor/services/clip-ideas-browser-run.ts", "lib/clip/ideas-job-data.ts", "lib/clip/ideas-run.ts"]
		.map((p) => readFileSync(p, "utf8"))
		.join("\n");
	assert.match(run, /if \(priorVisionWaits\(args\) >= 1\) return undefined;/);
	assert.match(run, /\[SPAN_TIMELINE_ARG\]: true/);
	// A timeline the run gave up on is still used if it finished meanwhile
	// (job ec5f7d30 was let go 5 s before its timeline finished).
	assert.match(run, /if \(!input\.waited && input\.gaveUp\) \{\s*try \{\s*const late = await port\.timelineFrames\(input\.gaveUp\)/);
	assert.match(run, /frames: await framesFromVisionJob\(supabase, timelineId, 0\)/);
});
