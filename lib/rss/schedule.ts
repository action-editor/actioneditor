/**
 * RSS check cadence: monthly floor through 4×/day with ≥6h gaps.
 * Times are interpreted in the feed's IANA timezone.
 */

import {
	type RssCadence,
	type RssScheduleInput,
	MAX_CHECKS_PER_DAY,
	MIN_GAP_HOURS,
} from "./types";

const TIME_SLOT_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export class RssScheduleError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RssScheduleError";
	}
}

export function parseTimeSlot(slot: string): { hour: number; minute: number } {
	const m = TIME_SLOT_RE.exec(slot.trim());
	if (!m) throw new RssScheduleError(`Invalid time slot '${slot}' (use HH:MM)`);
	return { hour: Number(m[1]), minute: Number(m[2]) };
}

function minutesOfDay(slot: string): number {
	const { hour, minute } = parseTimeSlot(slot);
	return hour * 60 + minute;
}

/** Sorted slots; circular gap (including last → first+24h) is at least 6 hours. */
export function assertTimeSlotGaps(slots: string[]): string[] {
	if (slots.length < 1 || slots.length > MAX_CHECKS_PER_DAY) {
		throw new RssScheduleError(
			`Use 1–${MAX_CHECKS_PER_DAY} time slots per day`,
		);
	}
	const unique = [...new Set(slots.map((s) => s.trim()))];
	if (unique.length !== slots.length) {
		throw new RssScheduleError("Time slots must be unique");
	}
	const sorted = [...unique].sort(
		(a, b) => minutesOfDay(a) - minutesOfDay(b),
	);
	if (sorted.length === 1) return sorted;
	const mins = sorted.map(minutesOfDay);
	for (let i = 0; i < mins.length; i++) {
		const next = i + 1 < mins.length ? mins[i + 1] : mins[0] + 24 * 60;
		if (next - mins[i] < MIN_GAP_HOURS * 60) {
			throw new RssScheduleError(
				`Time slots must be at least ${MIN_GAP_HOURS} hours apart`,
			);
		}
	}
	return sorted;
}

export function validateRssSchedule(input: RssScheduleInput): RssScheduleInput {
	const cadence = input.cadence;
	if (!["daily", "weekly", "biweekly", "monthly"].includes(cadence)) {
		throw new RssScheduleError("cadence must be daily, weekly, biweekly, or monthly");
	}
	const timeSlots = assertTimeSlotGaps(input.timeSlots);
	const timezone = input.timezone.trim() || "America/New_York";
	assertValidTimeZone(timezone);

	const activeDays = [...new Set(input.activeDays)]
		.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
		.sort((a, b) => a - b);

	if (cadence === "weekly" || cadence === "biweekly") {
		if (activeDays.length === 0) {
			throw new RssScheduleError("Pick at least one weekday");
		}
	}

	let monthDay = input.monthDay;
	if (cadence === "monthly") {
		const day = monthDay ?? 1;
		if (!Number.isInteger(day) || day < 1 || day > 28) {
			throw new RssScheduleError("Monthly day must be 1–28");
		}
		monthDay = day;
	} else {
		monthDay = null;
	}

	let anchorAt = input.anchorAt;
	if (cadence === "biweekly") {
		anchorAt = (anchorAt ?? new Date().toISOString().slice(0, 10)).slice(0, 10);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(anchorAt)) {
			throw new RssScheduleError("biweekly schedule needs an anchor date");
		}
	} else {
		anchorAt = null;
	}

	return {
		cadence,
		timeSlots,
		timezone,
		activeDays: cadence === "daily" || cadence === "monthly" ? [] : activeDays,
		monthDay,
		anchorAt,
		pausedAt: input.pausedAt ?? null,
	};
}

export function assertValidTimeZone(timezone: string): void {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format(new Date());
	} catch {
		throw new RssScheduleError(`Unknown timezone '${timezone}'`);
	}
}

export interface ZonedParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	dow: number;
	dateKey: string;
}

const DOW_MAP: Record<string, number> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

export function zonedParts(date: Date, timeZone: string): ZonedParts {
	const fmt = new Intl.DateTimeFormat("en-US", {
		timeZone,
		weekday: "short",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const parts = fmt.formatToParts(date);
	const get = (type: string) =>
		parts.find((p) => p.type === type)?.value ?? "";
	const year = Number(get("year"));
	const month = Number(get("month"));
	const day = Number(get("day"));
	return {
		year,
		month,
		day,
		hour: Number(get("hour")),
		minute: Number(get("minute")),
		dow: DOW_MAP[get("weekday")] ?? 0,
		dateKey: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
	};
}

/** Instant for YYYY-MM-DD + HH:MM in a timezone (best-effort via offset probe). */
export function zonedDateTime(
	dateKey: string,
	slot: string,
	timeZone: string,
): Date {
	const [year, month, day] = dateKey.split("-").map(Number);
	const { hour, minute } = parseTimeSlot(slot);
	const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
	const probe = zonedParts(new Date(utcGuess), timeZone);
	const wanted = hour * 60 + minute;
	const got = probe.hour * 60 + probe.minute;
	const driftMin = got - wanted;
	return new Date(utcGuess - driftMin * 60_000);
}

function dateKeyPlusDays(dateKey: string, days: number): string {
	const [y, m, d] = dateKey.split("-").map(Number);
	const utc = new Date(Date.UTC(y, m - 1, d + days));
	return utc.toISOString().slice(0, 10);
}

function weeksBetween(anchorKey: string, dateKey: string): number {
	const a = Date.parse(`${anchorKey}T00:00:00Z`);
	const b = Date.parse(`${dateKey}T00:00:00Z`);
	return Math.floor((b - a) / (7 * DAY_MS));
}

export function calendarMatches(
	schedule: RssScheduleInput,
	parts: ZonedParts,
): boolean {
	if (schedule.cadence === "daily") return true;
	if (schedule.cadence === "monthly") {
		return parts.day === (schedule.monthDay ?? 1);
	}
	if (!schedule.activeDays.includes(parts.dow)) return false;
	if (schedule.cadence === "weekly") return true;
	const anchor = schedule.anchorAt ?? parts.dateKey;
	const weeks = weeksBetween(anchor, parts.dateKey);
	return weeks % 2 === 0 || weeks === 0;
}

export function nextDueAt(
	schedule: RssScheduleInput,
	from: Date = new Date(),
): Date | null {
	if (schedule.pausedAt) return null;
	const slots = assertTimeSlotGaps(schedule.timeSlots);
	for (let dayOffset = 0; dayOffset < 400; dayOffset++) {
		const probe = new Date(from.getTime() + dayOffset * DAY_MS);
		const parts = zonedParts(probe, schedule.timezone);
		const dateKey =
			dayOffset === 0
				? parts.dateKey
				: dateKeyPlusDays(zonedParts(from, schedule.timezone).dateKey, dayOffset);
		const dayParts: ZonedParts = {
			...zonedParts(zonedDateTime(dateKey, "12:00", schedule.timezone), schedule.timezone),
			dateKey,
		};
		if (!calendarMatches(schedule, dayParts)) continue;
		for (const slot of slots) {
			const at = zonedDateTime(dateKey, slot, schedule.timezone);
			if (at.getTime() > from.getTime()) return at;
		}
	}
	return null;
}

export function isDue(schedule: RssScheduleInput, now: Date = new Date()): boolean {
	if (schedule.pausedAt) return false;
	const due = nextDueAt(schedule, new Date(now.getTime() - 15 * 60_000));
	if (!due) return false;
	return due.getTime() <= now.getTime();
}

export function scheduleFromFeedRow(row: {
	cadence: RssCadence;
	time_slots: string[];
	timezone: string;
	active_days: number[];
	month_day: number | null;
	anchor_at: string | null;
	paused_at?: string | null;
}): RssScheduleInput {
	return validateRssSchedule({
		cadence: row.cadence,
		timeSlots: row.time_slots,
		timezone: row.timezone,
		activeDays: row.active_days ?? [],
		monthDay: row.month_day,
		anchorAt: row.anchor_at,
		pausedAt: row.paused_at ?? null,
	});
}

export function localDateKey(now: Date, timeZone: string): string {
	return zonedParts(now, timeZone).dateKey;
}

export function canScheduledCheck(
	row: {
		paused_at: string | null;
		first_sync_at: string | null;
		last_checked_at: string | null;
		checks_on_date: string | null;
		checks_on_date_count: number;
		timezone: string;
	},
	now: Date = new Date(),
	opts: { catchUp?: boolean } = {},
): { ok: true } | { ok: false; reason: string; status: number } {
	if (row.paused_at) {
		return { ok: false, reason: "Feed is paused", status: 409 };
	}
	if (opts.catchUp) return { ok: true };
	if (!row.first_sync_at && !row.last_checked_at) return { ok: true };
	const dateKey = localDateKey(now, row.timezone);
	const count =
		row.checks_on_date === dateKey ? row.checks_on_date_count : 0;
	if (count >= MAX_CHECKS_PER_DAY) {
		return {
			ok: false,
			reason: `Already checked ${MAX_CHECKS_PER_DAY} times today`,
			status: 429,
		};
	}
	if (row.last_checked_at) {
		const elapsed = now.getTime() - new Date(row.last_checked_at).getTime();
		if (elapsed < MIN_GAP_HOURS * 60 * 60 * 1000) {
			return {
				ok: false,
				reason: `Wait ${MIN_GAP_HOURS} hours between checks`,
				status: 429,
			};
		}
	}
	return { ok: true };
}

export function bumpCheckCounters(
	row: {
		timezone: string;
		checks_on_date: string | null;
		checks_on_date_count: number;
	},
	now: Date,
	opts: { countTowardDaily?: boolean } = {},
): { checks_on_date: string; checks_on_date_count: number } {
	const dateKey = localDateKey(now, row.timezone);
	if (!opts.countTowardDaily) {
		return {
			checks_on_date: row.checks_on_date ?? dateKey,
			checks_on_date_count: row.checks_on_date_count,
		};
	}
	const prev = row.checks_on_date === dateKey ? row.checks_on_date_count : 0;
	return { checks_on_date: dateKey, checks_on_date_count: prev + 1 };
}
