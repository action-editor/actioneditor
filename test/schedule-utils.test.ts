import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getNextAvailableSlots, type PostingRules } from "../lib/posting/schedule-utils";

const eastern: PostingRules = {
	posts_per_day: 2,
	time_slots: ["10:00", "15:00"],
	timezone: "America/New_York",
	active_days: [0, 1, 2, 3, 4, 5, 6],
};

describe("posting slot math", () => {
	it("caps each day at posts_per_day, using the earliest slots", () => {
		const after = new Date("2026-06-16T02:30:00.000Z");
		const slots = getNextAvailableSlots({ ...eastern, posts_per_day: 1 }, [], 3, after);
		assert.deepEqual(
			slots.map((d) => d.toISOString()),
			[
				"2026-06-16T14:00:00.000Z",
				"2026-06-17T14:00:00.000Z",
				"2026-06-18T14:00:00.000Z",
			],
		);
	});

	it("still hits the next local morning after a late Eastern evening", () => {
		const after = new Date("2026-06-16T02:30:00.000Z");
		const slots = getNextAvailableSlots(eastern, [], 2, after);
		assert.deepEqual(
			slots.map((d) => d.toISOString()),
			["2026-06-16T14:00:00.000Z", "2026-06-16T19:00:00.000Z"],
		);
	});

	it("skips the spring-forward gap without throwing or duplicating a slot", () => {
		const after = new Date("2026-03-08T05:00:00.000Z");
		const slots = getNextAvailableSlots(
			{
				posts_per_day: 3,
				time_slots: ["01:30", "02:30", "03:30"],
				timezone: "America/New_York",
				active_days: [0, 1, 2, 3, 4, 5, 6],
			},
			[],
			4,
			after,
		);
		const isos = slots.map((d) => d.toISOString());
		assert.equal(new Set(isos).size, isos.length);
		assert.equal(isos[0], "2026-03-08T06:30:00.000Z");
		assert.equal(isos.filter((iso) => iso === "2026-03-08T07:30:00.000Z").length, 1);
	});

	it("treats a taken slot as the same UTC minute regardless of how the Date was built", () => {
		const after = new Date("2026-06-16T02:30:00.000Z");
		const taken = [new Date("2026-06-16T14:00:00.000Z")];
		const slots = getNextAvailableSlots(eastern, taken, 1, after);
		assert.equal(slots[0]?.toISOString(), "2026-06-16T19:00:00.000Z");
	});
});
