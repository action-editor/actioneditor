import type { PhotoTimeOfDay, PhotoTimeOfDaySettings } from "./types";

const LINES: Record<PhotoTimeOfDay, string> = {
	sunrise: "The light is sunrise: a low warm sun.",
	morning: "The light is morning: bright daylight.",
	midday: "The light is mid-day: the sun is high overhead.",
	afternoon: "The light is afternoon: a warm sun.",
	evening: "The light is evening: dim warm light.",
	sunset: "The light is sunset: a low orange sun.",
	night: "The light is night: a dark sky.",
};

const OUTDOOR: Partial<Record<PhotoTimeOfDay, string>> = {
	sunrise: "the sunrise",
	evening: "the evening light",
	sunset: "the sunset",
	night: "the night",
};

/** Local hour 0–23 in the pipeline timezone. */
export function hourInTimeZone(at: Date, timezone: string): number {
	try {
		const hour = new Intl.DateTimeFormat("en-US", {
			timeZone: timezone || "UTC",
			hour: "numeric",
			hourCycle: "h23",
		})
			.formatToParts(at)
			.find((part) => part.type === "hour")?.value;
		const n = Number(hour);
		if (Number.isInteger(n) && n >= 0 && n <= 23) return n;
	} catch {
		/* fall through */
	}
	return at.getUTCHours();
}

/** Part of the day for a clock hour. Night covers late evening through before sunrise. */
export function photoTimeOfDayFromHour(hour: number): PhotoTimeOfDay {
	if (hour >= 5 && hour < 7) return "sunrise";
	if (hour >= 7 && hour < 11) return "morning";
	if (hour >= 11 && hour < 14) return "midday";
	if (hour >= 14 && hour < 17) return "afternoon";
	if (hour >= 17 && hour < 19) return "evening";
	if (hour >= 19 && hour < 21) return "sunset";
	return "night";
}

export function resolvePhotoTimeOfDay(
	settings: PhotoTimeOfDaySettings | undefined,
	at: Date,
	timezone: string,
): PhotoTimeOfDay | null {
	if (!settings?.enabled) return null;
	if (settings.source === "set") return settings.value;
	return photoTimeOfDayFromHour(hourInTimeZone(at, timezone));
}

export function applyPhotoTimeOfDay(prompt: string, period: PhotoTimeOfDay | null): string {
	if (!period) return prompt;
	const outdoor = OUTDOOR[period];
	const base = outdoor ? prompt.replace("the daylight", outdoor) : prompt;
	const line = LINES[period];
	if (base.includes(line)) return base;
	return `${base} ${line}`;
}
