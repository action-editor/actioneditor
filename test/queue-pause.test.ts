/**
 * A paused post (lib/pipeline/queue-pause.ts): it leaves the calendar with a
 * note of when it was due, and comes back at that time only while it is ahead.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	isQueueItemPaused,
	queuePauseOf,
	resumeTimeOf,
	withQueuePause,
	withoutQueuePause,
} from "../lib/pipeline/queue-pause";

const NOW = new Date("2026-12-01T12:00:00Z");

test("pausing notes when the post was due and keeps the rest of its copy", () => {
	const meta = withQueuePause({ per_account: { a1: { caption: "Hi" } } }, "2026-12-02T15:00:00Z", NOW);
	assert.deepEqual(meta.per_account, { a1: { caption: "Hi" } });
	assert.deepEqual(queuePauseOf(meta), { at: "2026-12-02T15:00:00.000Z", pausedAt: NOW.toISOString() });
	assert.deepEqual(withoutQueuePause(meta), { per_account: { a1: { caption: "Hi" } } });
	assert.equal(queuePauseOf({ per_account: {} }), null);
	assert.equal(queuePauseOf(null), null);
	assert.equal(queuePauseOf({ paused: true }), null);
});

test("only an approved post with no time counts as paused", () => {
	const social_meta = withQueuePause({}, "2026-12-02T15:00:00Z", NOW);
	assert.ok(isQueueItemPaused({ status: "approved", scheduled_for: null, social_meta }));
	assert.ok(!isQueueItemPaused({ status: "scheduled", scheduled_for: "2026-12-02T15:00:00Z", social_meta }));
	assert.ok(!isQueueItemPaused({ status: "posted", scheduled_for: null, social_meta }));
	assert.ok(!isQueueItemPaused({ status: "approved", scheduled_for: null, social_meta: {} }));
});

test("resume goes back to its time only when that is still far enough ahead", () => {
	const pause = (at: string | null) => queuePauseOf(withQueuePause({}, at, NOW));
	assert.equal(resumeTimeOf(pause("2026-12-02T15:00:00Z"), NOW), "2026-12-02T15:00:00.000Z");
	// Passed, or inside HighLevel's five-minute buffer (it would post at once): pick a time instead.
	assert.equal(resumeTimeOf(pause("2026-12-01T11:00:00Z"), NOW), null);
	assert.equal(resumeTimeOf(pause("2026-12-01T12:03:00Z"), NOW), null);
	assert.equal(resumeTimeOf(pause(null), NOW), null);
	assert.equal(resumeTimeOf(null, NOW), null);
});
