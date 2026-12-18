/**
 * 5-field UTC cron for fleet_agent_schedules. Minimum interval is 15 minutes.
 */

export const MIN_CRON_INTERVAL_MINUTES = 15;

export const CRON_PRESETS = {
	every_15m: "*/15 * * * *",
	hourly: "0 * * * *",
} as const;

export type CronPreset = keyof typeof CRON_PRESETS;

export function dailyCron(hour: number, minute: number): string {
	const h = Math.min(23, Math.max(0, Math.floor(hour)));
	const m = Math.min(59, Math.max(0, Math.floor(minute)));
	return `${m} ${h} * * *`;
}

export function resolveCronExpr(input: {
	preset?: string | null;
	cron?: string | null;
	hour?: number;
	minute?: number;
}): string {
	const preset = String(input.preset ?? "").trim();
	if (preset === "every_15m" || preset === "hourly") {
		return CRON_PRESETS[preset];
	}
	if (preset === "daily") {
		return dailyCron(input.hour ?? 0, input.minute ?? 0);
	}
	const cron = String(input.cron ?? "").trim();
	if (!cron) throw new Error("cron or preset is required");
	return cron;
}

export interface ParsedCron {
	minute: number[];
	hour: number[];
	dom: number[];
	month: number[];
	dow: number[];
}

function parseField(
	field: string,
	min: number,
	max: number,
): number[] {
	const out = new Set<number>();
	for (const part of field.split(",")) {
		const stepSplit = part.split("/");
		const range = stepSplit[0];
		const step = stepSplit[1] ? Number(stepSplit[1]) : 1;
		if (!Number.isFinite(step) || step < 1) {
			throw new Error(`invalid cron step: ${part}`);
		}
		let start = min;
		let end = max;
		if (range === "*") {
			// full
		} else if (range.includes("-")) {
			const [a, b] = range.split("-").map(Number);
			if (!Number.isFinite(a) || !Number.isFinite(b)) {
				throw new Error(`invalid cron range: ${part}`);
			}
			start = a;
			end = b;
		} else {
			const n = Number(range);
			if (!Number.isFinite(n)) throw new Error(`invalid cron field: ${part}`);
			start = n;
			end = n;
		}
		if (start < min || end > max || start > end) {
			throw new Error(`cron field out of range: ${part}`);
		}
		for (let v = start; v <= end; v += step) out.add(v);
	}
	return [...out].sort((a, b) => a - b);
}

export function parseCron5(expr: string): ParsedCron {
	const parts = String(expr ?? "").trim().split(/\s+/);
	if (parts.length !== 5) {
		throw new Error("cron must be 5 fields (UTC): m h dom mon dow");
	}
	return {
		minute: parseField(parts[0], 0, 59),
		hour: parseField(parts[1], 0, 23),
		dom: parseField(parts[2], 1, 31),
		month: parseField(parts[3], 1, 12),
		dow: parseField(parts[4], 0, 6),
	};
}

/** Smallest gap between matching minutes in a typical week. */
export function cronMinIntervalMinutes(expr: string): number {
	const p = parseCron5(expr);
	const hits: number[] = [];
	for (let dow = 0; dow < 7; dow++) {
		if (!p.dow.includes(dow)) continue;
		for (const h of p.hour) {
			for (const m of p.minute) {
				hits.push(dow * 24 * 60 + h * 60 + m);
			}
		}
	}
	if (hits.length <= 1) return 7 * 24 * 60;
	hits.sort((a, b) => a - b);
	let min = 7 * 24 * 60;
	for (let i = 1; i < hits.length; i++) {
		min = Math.min(min, hits[i] - hits[i - 1]);
	}
	const wrap = hits[0] + 7 * 24 * 60 - hits[hits.length - 1];
	return Math.min(min, wrap);
}

export function assertCronAllowed(expr: string): string {
	const parsed = parseCron5(expr);
	void parsed;
	const gap = cronMinIntervalMinutes(expr);
	if (gap < MIN_CRON_INTERVAL_MINUTES) {
		throw new Error(
			`Schedules cannot run more often than every ${MIN_CRON_INTERVAL_MINUTES} minutes (got ${gap}m)`,
		);
	}
	return expr;
}

export function cronMatchesUtc(expr: string, at: Date): boolean {
	const p = parseCron5(expr);
	return (
		p.minute.includes(at.getUTCMinutes()) &&
		p.hour.includes(at.getUTCHours()) &&
		p.dom.includes(at.getUTCDate()) &&
		p.month.includes(at.getUTCMonth() + 1) &&
		p.dow.includes(at.getUTCDay())
	);
}

/**
 * Due when any minute of this 15-minute slot matches the cron and last_run_at
 * is before the start of the current slot (or null).
 */
export function isScheduleDue(opts: {
	cronExpr: string;
	lastRunAt: string | null;
	now?: Date;
}): boolean {
	const now = opts.now ?? new Date();
	const slotStart = new Date(now);
	slotStart.setUTCSeconds(0, 0);
	slotStart.setUTCMinutes(Math.floor(slotStart.getUTCMinutes() / 15) * 15);
	let matches = false;
	for (let i = 0; i < 15 && !matches; i++) {
		matches = cronMatchesUtc(opts.cronExpr, new Date(slotStart.getTime() + i * 60_000));
	}
	if (!matches) return false;
	if (!opts.lastRunAt) return true;
	const last = new Date(opts.lastRunAt).getTime();
	if (!Number.isFinite(last)) return true;
	return last < slotStart.getTime();
}
