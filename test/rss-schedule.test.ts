import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assertTimeSlotGaps,
	canScheduledCheck,
	calendarMatches,
	isDue,
	nextDueAt,
	RssScheduleError,
	validateRssSchedule,
	zonedParts,
} from "../lib/rss/schedule";
import type { RssScheduleInput } from "../lib/rss/types";

const daily = (slots: string[], extra: Partial<RssScheduleInput> = {}): RssScheduleInput =>
	validateRssSchedule({
		cadence: "daily",
		timeSlots: slots,
		timezone: "America/New_York",
		activeDays: [],
		monthDay: null,
		anchorAt: null,
		...extra,
	});

describe("rss schedule slots", () => {
	it("accepts 1–4 slots with a 6h circular gap", () => {
		assert.deepEqual(assertTimeSlotGaps(["09:00"]), ["09:00"]);
		assert.deepEqual(assertTimeSlotGaps(["06:00", "18:00"]), ["06:00", "18:00"]);
		assert.deepEqual(assertTimeSlotGaps(["00:00", "06:00", "12:00", "18:00"]), [
			"00:00",
			"06:00",
			"12:00",
			"18:00",
		]);
	});

	it("rejects slots closer than 6 hours, including wrap-around", () => {
		assert.throws(() => assertTimeSlotGaps(["09:00", "12:00"]), RssScheduleError);
		assert.throws(() => assertTimeSlotGaps(["22:00", "02:00"]), RssScheduleError);
		assert.throws(() => assertTimeSlotGaps(["09:00", "15:00", "21:00", "03:00", "10:00"]), RssScheduleError);
	});

	it("requires weekdays for weekly/biweekly and a 1–28 day for monthly", () => {
		assert.throws(
			() =>
				validateRssSchedule({
					cadence: "weekly",
					timeSlots: ["09:00"],
					timezone: "UTC",
					activeDays: [],
					monthDay: null,
					anchorAt: null,
				}),
			RssScheduleError,
		);
		const monthly = validateRssSchedule({
			cadence: "monthly",
			timeSlots: ["09:00"],
			timezone: "UTC",
			activeDays: [],
			monthDay: 15,
			anchorAt: null,
		});
		assert.equal(monthly.monthDay, 15);
	});
});

describe("rss due dates", () => {
	it("paused feeds are never due", () => {
		const schedule = daily(["09:00"], { pausedAt: "2026-01-01T00:00:00Z" });
		assert.equal(nextDueAt(schedule, new Date("2026-06-01T12:00:00Z")), null);
		assert.equal(isDue(schedule, new Date("2026-06-01T13:00:00-04:00")), false);
	});

	it("next daily slot is the next future HH:MM in the feed timezone", () => {
		const schedule = daily(["09:00", "21:00"]);
		const from = new Date("2026-06-02T14:30:00-04:00");
		const due = nextDueAt(schedule, from);
		assert.ok(due);
		const parts = zonedParts(due, "America/New_York");
		assert.equal(parts.hour, 21);
		assert.equal(parts.minute, 0);
	});

	it("weekly only matches selected weekdays", () => {
		const monday = validateRssSchedule({
			cadence: "weekly",
			timeSlots: ["09:00"],
			timezone: "UTC",
			activeDays: [1],
			monthDay: null,
			anchorAt: null,
		});
		const mon = zonedParts(new Date("2026-06-01T12:00:00Z"), "UTC");
		const tue = zonedParts(new Date("2026-06-02T12:00:00Z"), "UTC");
		assert.equal(mon.dow, 1);
		assert.equal(calendarMatches(monday, mon), true);
		assert.equal(calendarMatches(monday, tue), false);
	});

	it("monthly matches the 1–28 day in the feed timezone", () => {
		const sched = validateRssSchedule({
			cadence: "monthly",
			timeSlots: ["09:00"],
			timezone: "UTC",
			activeDays: [],
			monthDay: 15,
			anchorAt: null,
		});
		const mid = zonedParts(new Date("2026-06-15T12:00:00Z"), "UTC");
		const other = zonedParts(new Date("2026-06-16T12:00:00Z"), "UTC");
		assert.equal(calendarMatches(sched, mid), true);
		assert.equal(calendarMatches(sched, other), false);
	});

	it("biweekly uses the anchor week and does not replay missed slots as extra dues", () => {
		const sched = validateRssSchedule({
			cadence: "biweekly",
			timeSlots: ["09:00"],
			timezone: "UTC",
			activeDays: [1],
			monthDay: null,
			anchorAt: "2026-06-01",
		});
		const onWeek = zonedParts(new Date("2026-06-01T12:00:00Z"), "UTC");
		const offWeek = zonedParts(new Date("2026-06-08T12:00:00Z"), "UTC");
		assert.equal(calendarMatches(sched, onWeek), true);
		assert.equal(calendarMatches(sched, offWeek), false);
	});

	it("refuses a scheduled check inside 6h or after 4 checks, but allows first sync and catch-up", () => {
		const now = new Date("2026-06-02T18:00:00Z");
		const first = canScheduledCheck(
			{
				paused_at: null,
				first_sync_at: null,
				last_checked_at: null,
				checks_on_date: null,
				checks_on_date_count: 0,
				timezone: "UTC",
			},
			now,
		);
		assert.equal(first.ok, true);

		const tooSoon = canScheduledCheck(
			{
				paused_at: null,
				first_sync_at: now.toISOString(),
				last_checked_at: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(),
				checks_on_date: "2026-06-02",
				checks_on_date_count: 1,
				timezone: "UTC",
			},
			now,
		);
		assert.equal(tooSoon.ok, false);

		const atCap = canScheduledCheck(
			{
				paused_at: null,
				first_sync_at: now.toISOString(),
				last_checked_at: new Date(now.getTime() - 7 * 60 * 60 * 1000).toISOString(),
				checks_on_date: "2026-06-02",
				checks_on_date_count: 4,
				timezone: "UTC",
			},
			now,
		);
		assert.equal(atCap.ok, false);

		const catchUp = canScheduledCheck(
			{
				paused_at: null,
				first_sync_at: now.toISOString(),
				last_checked_at: new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(),
				checks_on_date: "2026-06-02",
				checks_on_date_count: 4,
				timezone: "UTC",
			},
			now,
			{ catchUp: true },
		);
		assert.equal(catchUp.ok, true);

		const paused = canScheduledCheck(
			{
				paused_at: now.toISOString(),
				first_sync_at: now.toISOString(),
				last_checked_at: null,
				checks_on_date: null,
				checks_on_date_count: 0,
				timezone: "UTC",
			},
			now,
		);
		assert.equal(paused.ok, false);
	});
});
