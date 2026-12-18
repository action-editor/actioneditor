/**
 * schedule-utils.ts — Computes next available posting slots from posting rules.
 *
 * Given a set of rules (posts_per_day, time_slots, timezone, active_days)
 * and a list of already-scheduled timestamps, returns the next N open slots.
 *
 * Days are walked in the rule's IANA timezone. Already-pinned `scheduled_for`
 * values are not rewritten here; callers only use these slots for new picks.
 */

export interface PostingRules {
	posts_per_day: number;
	time_slots: string[]; // ["10:00", "15:00"] in 24h format
	timezone: string;     // IANA timezone e.g. "America/New_York"
	active_days: number[]; // 0=Sun, 6=Sat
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

interface ZonedParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	dow: number;
	dateKey: string;
}

/**
 * Get the next `count` available posting slots that aren't already taken.
 *
 * Each active day contributes at most `posts_per_day` slots, taken from the
 * earliest configured `time_slots`. When there are fewer slots than the
 * frequency, every slot is used.
 */
export function getNextAvailableSlots(
	rules: PostingRules,
	taken: Array<Date | string>,
	count: number,
	after?: Date,
): Date[] {
	const takenSet = new Set(
		taken.map((t) => utcMinuteKey(typeof t === "string" ? new Date(t) : t)),
	);

	const slots: Date[] = [];
	const now = after || new Date();
	const sortedTimeSlots = [...rules.time_slots].filter((slot) => /^\d{2}:\d{2}$/.test(slot)).sort();
	const cap = Number.isFinite(rules.posts_per_day) && rules.posts_per_day > 0
		? rules.posts_per_day
		: sortedTimeSlots.length;
	const dailySlots = sortedTimeSlots.slice(0, cap);
	if (dailySlots.length === 0 || count <= 0) return slots;

	const start = zonedParts(now, rules.timezone);
	let dateKey = start.dateKey;

	for (let dayOffset = 0; dayOffset < 90 && slots.length < count; dayOffset++) {
		const noon = zonedDateTime(dateKey, "12:00", rules.timezone);
		const dow = noon ? zonedParts(noon, rules.timezone).dow : start.dow;
		if (rules.active_days.includes(dow)) {
			for (const slot of dailySlots) {
				if (slots.length >= count) break;
				const candidate = zonedDateTime(dateKey, slot, rules.timezone);
				if (!candidate || candidate.getTime() <= now.getTime()) continue;
				const key = utcMinuteKey(candidate);
				if (takenSet.has(key)) continue;
				slots.push(candidate);
				takenSet.add(key);
			}
		}
		dateKey = dateKeyPlusDays(dateKey, 1);
	}

	return slots;
}

/**
 * Format a posting rules summary string for display.
 */
export function formatPostingRulesSummary(rules: PostingRules): {
	frequency: string;
	timeSlots: string;
	timezone: string;
	activeDays: string;
} {
	const frequency = `${rules.posts_per_day} post${rules.posts_per_day !== 1 ? "s" : ""}/day`;

	const timeSlots = rules.time_slots
		.map((slot) => {
			const [h, m] = slot.split(":").map(Number);
			const period = h >= 12 ? "PM" : "AM";
			const displayHour = h === 0 ? 12 : h > 12 ? h - 12 : h;
			return `${displayHour}:${m.toString().padStart(2, "0")} ${period}`;
		})
		.join(", ");

	const tzShort = getTimezoneShortLabel(rules.timezone);

	const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const activeDays = rules.active_days.length === 7
		? "Every day"
		: rules.active_days.length === 5 && !rules.active_days.includes(0) && !rules.active_days.includes(6)
			? "Weekdays"
			: rules.active_days.map((d) => dayNames[d]).join(", ");

	return { frequency, timeSlots, timezone: tzShort, activeDays };
}

/**
 * Common timezones for the dropdown picker.
 */
export const COMMON_TIMEZONES = [
	{ value: "America/New_York", label: "Eastern (ET)" },
	{ value: "America/Chicago", label: "Central (CT)" },
	{ value: "America/Denver", label: "Mountain (MT)" },
	{ value: "America/Los_Angeles", label: "Pacific (PT)" },
	{ value: "America/Anchorage", label: "Alaska (AKT)" },
	{ value: "Pacific/Honolulu", label: "Hawaii (HT)" },
	{ value: "Europe/London", label: "London (GMT/BST)" },
	{ value: "Europe/Paris", label: "Central Europe (CET)" },
	{ value: "Europe/Berlin", label: "Berlin (CET)" },
	{ value: "Asia/Tokyo", label: "Tokyo (JST)" },
	{ value: "Asia/Shanghai", label: "Shanghai (CST)" },
	{ value: "Asia/Kolkata", label: "India (IST)" },
	{ value: "Australia/Sydney", label: "Sydney (AEST)" },
	{ value: "UTC", label: "UTC" },
];

function utcMinuteKey(d: Date): string {
	if (Number.isNaN(d.getTime())) return "";
	return d.toISOString().slice(0, 16);
}

function dateKeyPlusDays(dateKey: string, days: number): string {
	const [y, m, d] = dateKey.split("-").map(Number);
	const utc = new Date(Date.UTC(y, m - 1, d + days));
	return utc.toISOString().slice(0, 10);
}

function zonedParts(date: Date, timeZone: string): ZonedParts {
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
	const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
	let hour = Number(get("hour"));
	let year = Number(get("year"));
	let month = Number(get("month"));
	let day = Number(get("day"));
	// Some engines emit hour "24" at midnight. Roll that to 00:00 the next day.
	if (hour === 24) {
		hour = 0;
		const rolled = new Date(Date.UTC(year, month - 1, day + 1));
		year = rolled.getUTCFullYear();
		month = rolled.getUTCMonth() + 1;
		day = rolled.getUTCDate();
	}
	const dateKey = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
	return {
		year,
		month,
		day,
		hour,
		minute: Number(get("minute")),
		dow: DOW_MAP[get("weekday")] ?? 0,
		dateKey,
	};
}

/**
 * UTC instant for YYYY-MM-DD + HH:MM in `timeZone`.
 * A second probe corrects DST folds. Returns null when the local time does
 * not exist (spring-forward gap) so the caller skips it instead of duplicating
 * a neighboring slot.
 */
function zonedDateTime(dateKey: string, slot: string, timeZone: string): Date | null {
	const [year, month, day] = dateKey.split("-").map(Number);
	const [hour, minute] = slot.split(":").map(Number);
	if (![year, month, day, hour, minute].every((n) => Number.isFinite(n))) return null;
	const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
	const corrected = applyZoneDrift(utcGuess, dateKey, hour, minute, timeZone);
	const verified = applyZoneDrift(corrected.getTime(), dateKey, hour, minute, timeZone);
	const check = zonedParts(verified, timeZone);
	if (check.dateKey !== dateKey || check.hour !== hour || check.minute !== minute) return null;
	return verified;
}

function applyZoneDrift(
	utcMs: number,
	dateKey: string,
	hour: number,
	minute: number,
	timeZone: string,
): Date {
	const probe = zonedParts(new Date(utcMs), timeZone);
	const wanted = Date.parse(`${dateKey}T00:00:00Z`) + (hour * 60 + minute) * 60_000;
	const got = Date.parse(`${probe.dateKey}T00:00:00Z`) + (probe.hour * 60 + probe.minute) * 60_000;
	return new Date(utcMs - (got - wanted));
}

function getTimezoneShortLabel(tz: string): string {
	try {
		const date = new Date();
		const formatted = new Intl.DateTimeFormat("en-US", {
			timeZone: tz,
			timeZoneName: "short",
		}).format(date);
		const parts = formatted.split(" ");
		return parts[parts.length - 1] || tz;
	} catch {
		return tz;
	}
}
