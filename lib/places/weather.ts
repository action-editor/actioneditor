/**
 * Hourly forecast matching and outdoor clothes. Pure; the fetch lives next to the hour run.
 */

export type ForecastSample = {
	/** ISO time from the forecast, UTC. */
	time: string;
	tempC: number;
	precipMm: number;
	windMps: number;
};

const OUTDOOR = /\b(street|park|beach|outdoor|hiking|exercis\w*|shop\w*|walk\w*)\b/i;
const INDOOR = /\b(cook\w*|eat\w*|read\w*|work\w*|rest\w*|kitchen|office|bedroom|gym|indoor)\b/i;

/** Explicit outdoor words only. Anything else, including a mix, stays indoors. */
export function isOutdoorHour(activity: string, placeLabel = ""): boolean {
	const text = `${activity} ${placeLabel}`;
	if (INDOOR.test(text)) return false;
	return OUTDOOR.test(text);
}

export function zoneParts(iso: string, timezone: string): { day: string; hour: number } | null {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return null;
	try {
		const parts = new Intl.DateTimeFormat("en-CA", {
			timeZone: timezone || "UTC",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "numeric",
			hourCycle: "h23",
		}).formatToParts(date);
		const day = ["year", "month", "day"]
			.map((type) => parts.find((part) => part.type === type)?.value ?? "")
			.join("-");
		const hour = Number(parts.find((part) => part.type === "hour")?.value);
		if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isInteger(hour)) return null;
		return { day, hour };
	} catch {
		return null;
	}
}

/** The sample for that clock hour on that calendar day. Null when the series does not cover it. */
export function forecastSampleForHour(
	samples: readonly ForecastSample[],
	day: string,
	hour: number,
	timezone: string,
): ForecastSample | null {
	let best: ForecastSample | null = null;
	let bestDelta = Number.POSITIVE_INFINITY;
	for (const sample of samples) {
		const parts = zoneParts(sample.time, timezone);
		if (!parts || parts.day !== day) continue;
		const delta = Math.abs(parts.hour - hour);
		if (delta < bestDelta) {
			best = sample;
			bestDelta = delta;
		}
	}
	return bestDelta <= 1 ? best : null;
}

export type WeatherClothes = { top?: string; bottom?: string };

/** Outfit suggestion from one hour's sample. Null when the weather should not change clothes. */
export function clothesForWeather(sample: ForecastSample): WeatherClothes | null {
	if (sample.precipMm >= 0.5 || sample.tempC <= 0) return { top: "coat" };
	if (sample.tempC < 12 || sample.windMps >= 8) return { top: "jacket" };
	if (sample.tempC >= 24 && sample.windMps < 6 && sample.precipMm < 0.2) return { top: "t-shirt" };
	return null;
}

export function parseMetSeries(body: unknown): ForecastSample[] {
	const series = (body as { properties?: { timeseries?: unknown[] } })?.properties?.timeseries;
	if (!Array.isArray(series)) return [];
	const out: ForecastSample[] = [];
	for (const row of series) {
		if (!row || typeof row !== "object") continue;
		const item = row as {
			time?: string;
			data?: {
				instant?: { details?: { air_temperature?: number; wind_speed?: number } };
				next_1_hours?: { details?: { precipitation_amount?: number } };
			};
		};
		if (typeof item.time !== "string") continue;
		const temp = item.data?.instant?.details?.air_temperature;
		const wind = item.data?.instant?.details?.wind_speed;
		if (typeof temp !== "number" || typeof wind !== "number") continue;
		const precip = item.data?.next_1_hours?.details?.precipitation_amount;
		out.push({
			time: item.time,
			tempC: temp,
			precipMm: typeof precip === "number" ? precip : 0,
			windMps: wind,
		});
	}
	return out;
}
