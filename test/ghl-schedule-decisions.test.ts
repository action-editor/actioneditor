import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	canQueueSchedule,
	GHL_SCHEDULE_BUFFER_MS,
	ghlDeleteCountsAsCancelled,
	shouldPostImmediately,
} from "../lib/ghl/schedule-decisions";

describe("queue_schedule statuses", () => {
	it("allows reviewing, approved, scheduled, and failed", () => {
		for (const status of ["reviewing", "approved", "scheduled", "failed"]) {
			assert.equal(canQueueSchedule(status), true);
		}
	});

	it("rejects clips that are not ready or already published", () => {
		for (const status of ["pending", "trimming", "posting", "posted", null, undefined, ""]) {
			assert.equal(canQueueSchedule(status), false);
		}
	});
});

describe("HighLevel delete confirmation", () => {
	it("treats 2xx and 404 as cancelled", () => {
		assert.equal(ghlDeleteCountsAsCancelled(200), true);
		assert.equal(ghlDeleteCountsAsCancelled(204), true);
		assert.equal(ghlDeleteCountsAsCancelled(404), true);
	});

	it("does not treat other HTTP statuses as cancelled", () => {
		assert.equal(ghlDeleteCountsAsCancelled(401), false);
		assert.equal(ghlDeleteCountsAsCancelled(409), false);
		assert.equal(ghlDeleteCountsAsCancelled(500), false);
	});
});

describe("HighLevel 5-minute schedule buffer", () => {
	const now = Date.parse("2026-06-16T12:00:00.000Z");

	it("posts immediately inside the buffer, including the exact boundary", () => {
		assert.equal(shouldPostImmediately("2026-06-16T12:04:00.000Z", now), true);
		assert.equal(shouldPostImmediately(new Date(now + GHL_SCHEDULE_BUFFER_MS).toISOString(), now), true);
		assert.equal(shouldPostImmediately("2026-06-16T11:00:00.000Z", now), true);
		assert.equal(shouldPostImmediately(undefined, now), true);
	});

	it("keeps a future scheduleDate only when the lead is longer than 5 minutes", () => {
		assert.equal(
			shouldPostImmediately(new Date(now + GHL_SCHEDULE_BUFFER_MS + 1).toISOString(), now),
			false,
		);
		assert.equal(shouldPostImmediately("2026-06-16T18:00:00.000Z", now), false);
	});
});
