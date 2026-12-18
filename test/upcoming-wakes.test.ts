/**
 * Upcoming in the bottom bar: the
 * projected Auto generation / Auto post wakes follow mintAgentWakes' rules,
 * and a wake skipped from the list is not minted while the next one is.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizePipelineAgent, normalizeSkipWakes } from "../lib/pipeline/agent/settings";
import { pausedWakeKinds, projectUpcomingWakes } from "../lib/pipeline/agent/upcoming-wakes";
import { isWakeSkipped, mintAgentWakes, wakeHourStart } from "../lib/pipeline/agent/wake-queue";

// Far in the future: a pipeline's skipped wakes are cleaned against the real clock
// (normalizePipelineAgent), so a date that passes would empty them and fail these tests.
const NOW = new Date("2099-12-01T06:30:00Z"); // a Tuesday

function agent(raw: Record<string, unknown>) {
	return normalizePipelineAgent({ timezone: "UTC", activeDays: [0, 1, 2, 3, 4, 5, 6], ...raw });
}

test("Auto generation hours project one generate wake a day", () => {
	const wakes = projectUpcomingWakes(agent({ enabled: true, slots: [{ hour: 9 }] }), NOW, 2);
	assert.deepEqual(
		wakes.map((w) => [w.kind, w.reason, w.at]),
		[
			["generate", "auto_generation", "2099-12-01T09:00:00.000Z"],
			["generate", "auto_generation", "2099-12-02T09:00:00.000Z"],
		],
	);
});

test("Leave in review has no post wakes; a disabled pipeline has none at all", () => {
	assert.equal(
		projectUpcomingWakes(agent({ enabled: true, slots: [], posting: { publish: "review", slots: [{ hour: 15 }] } }), NOW, 2).length,
		0,
	);
	assert.equal(projectUpcomingWakes(agent({ enabled: false, slots: [{ hour: 9 }] }), NOW, 2).length, 0);
});

test("auto posting adds a post wake and a generate wake the lead before it, one per hour", () => {
	const a = agent({
		enabled: true,
		slots: [{ hour: 14 }],
		generateLeadMinutes: 60,
		posting: { publish: "next_slot", slots: [{ hour: 15 }], timezone: "UTC" },
	});
	const day = projectUpcomingWakes(a, NOW, 1).filter((w) => w.at.startsWith("2099-12-01"));
	assert.deepEqual(
		day.map((w) => [w.kind, w.reason, w.at.slice(11, 16)]),
		[
			["generate", "auto_generation", "14:00"],
			["post", "auto_post", "15:00"],
		],
	);
});

test("a midnight post's lead wake is the evening before", () => {
	const a = agent({
		enabled: true,
		slots: [],
		generateLeadMinutes: 60,
		posting: { publish: "post_now", slots: [{ hour: 0 }], timezone: "UTC" },
	});
	const wakes = projectUpcomingWakes(a, NOW, 1);
	assert.deepEqual(
		wakes.map((w) => [w.reason, w.at]),
		[
			["before_post", "2099-12-01T23:00:00.000Z"],
			["auto_post", "2099-12-02T00:00:00.000Z"],
		],
	);
});

test("projections walk the pipeline's own clock and active days", () => {
	const a = agent({ enabled: true, slots: [{ hour: 9 }], timezone: "America/New_York", activeDays: [3] });
	const wakes = projectUpcomingWakes(a, NOW, 7);
	assert.deepEqual(wakes.map((w) => w.at), ["2099-12-02T14:00:00.000Z"]); // Wednesday 09:00 EST
});

test("a skipped wake is marked, is not minted, and the next one still is", () => {
	const base = agent({ enabled: true, slots: [{ hour: 9 }], skipWakes: [{ kind: "generate", at: "2099-12-01T09:00:00Z" }] });
	const wakes = projectUpcomingWakes(base, NOW, 2);
	assert.deepEqual(wakes.map((w) => w.skipped), [true, false]);

	const skippedHour = mintAgentWakes(base, new Date("2099-12-01T09:05:00Z"));
	assert.equal(skippedHour.queuedSlot, null);
	const nextDay = mintAgentWakes(base, new Date("2099-12-02T09:05:00Z"));
	assert.equal(nextDay.queuedSlot?.hour, 9);
});

test("a skipped post wake is not minted; the generate wake beside it is", () => {
	const a = agent({
		enabled: true,
		slots: [{ hour: 15 }],
		posting: { publish: "next_slot", slots: [{ hour: 15 }], timezone: "UTC" },
		skipWakes: [{ kind: "post", at: "2099-12-01T15:00:00Z" }],
	});
	const minted = mintAgentWakes(a, new Date("2099-12-01T15:10:00Z"));
	assert.equal(minted.posting.queuedSlot, null);
	assert.equal(minted.queuedSlot?.hour, 15);
});

test("hour starts follow zones with half-hour offsets", () => {
	const at = wakeHourStart(new Date("2099-12-01T04:10:00Z"), "Asia/Kolkata"); // 09:40 IST
	assert.equal(at.toISOString(), "2099-12-01T03:30:00.000Z");
	assert.ok(isWakeSkipped({ skipWakes: [{ kind: "generate", at: at.toISOString() }] }, "generate", "Asia/Kolkata", new Date("2099-12-01T04:20:00Z")));
	assert.ok(!isWakeSkipped({ skipWakes: [{ kind: "generate", at: at.toISOString() }] }, "post", "Asia/Kolkata", new Date("2099-12-01T04:20:00Z")));
});

test("skips are cleaned: bad entries, duplicates and passed hours go", () => {
	assert.deepEqual(
		normalizeSkipWakes(
			[
				{ kind: "generate", at: "2099-12-01T09:00:00Z" },
				{ kind: "generate", at: "2099-12-01T09:00:00.000Z" },
				{ kind: "post", at: "2099-11-30T09:00:00Z" },
				{ kind: "other", at: "2099-12-01T10:00:00Z" },
				{ kind: "post", at: "not a date" },
			],
			NOW,
		),
		[{ kind: "generate", at: "2099-12-01T09:00:00.000Z" }],
	);
	assert.deepEqual(normalizePipelineAgent({}).skipWakes, []);
});

test("a paused kind mints no wake and projects none, while the other kind goes on", () => {
	const both = {
		enabled: true,
		slots: [{ hour: 9 }],
		posting: { publish: "next_slot", slots: [{ hour: 15 }], timezone: "UTC", activeDays: [0, 1, 2, 3, 4, 5, 6] },
	};
	const postHeld = agent({ ...both, pausedWakes: { post: true } });
	assert.deepEqual(pausedWakeKinds(postHeld), ["post"]);
	assert.ok(projectUpcomingWakes(postHeld, NOW, 1).every((w) => w.kind === "generate"));
	assert.ok(projectUpcomingWakes(postHeld, NOW, 1).length > 0);
	assert.equal(mintAgentWakes(postHeld, new Date("2099-12-01T15:05:00Z")).posting.queuedSlot ?? null, null);
	assert.ok(mintAgentWakes(postHeld, new Date("2099-12-01T09:05:00Z")).queuedSlot, "Auto generation still wakes");

	const generateHeld = agent({ ...both, pausedWakes: { generate: true } });
	assert.deepEqual(pausedWakeKinds(generateHeld), ["generate"]);
	assert.deepEqual(projectUpcomingWakes(generateHeld, NOW, 1).map((w) => w.kind), ["post"]);
	assert.equal(mintAgentWakes(generateHeld, new Date("2099-12-01T09:05:00Z")).queuedSlot ?? null, null);
	// The generate-before-post wake is a generate wake: held too.
	assert.equal(mintAgentWakes(generateHeld, new Date("2099-12-01T14:05:00Z")).queuedSlot ?? null, null);
	assert.ok(mintAgentWakes(generateHeld, new Date("2099-12-01T15:05:00Z")).posting.queuedSlot, "Auto post still wakes");

	// Resumed, or never paused: nothing is stored and everything runs.
	assert.equal(agent({ ...both, pausedWakes: { post: false } }).pausedWakes, undefined);
	assert.deepEqual(pausedWakeKinds(agent(both)), []);
	// A pause on a schedule that is off anyway is not listed.
	assert.deepEqual(pausedWakeKinds(agent({ enabled: false, pausedWakes: { generate: true, post: true } })), []);
});
