/**
 * What HighLevel workflow steps on this site's own machines and AI cost: the prices and the HighLevel
 * meter its owner sets in /admin → Paid workflow runs (the `workflowPaid…` settings, ./settings.ts).
 * How a paid run is held, run and charged is the integration's: integrations/highlevel-workflows/paid.ts.
 *
 * Amounts are millionths of a US dollar ("micros"), the smallest step of a HighLevel price. Pure, and
 * safe in a browser.
 */

export const MICROS_PER_USD = 1_000_000;
/** HighLevel takes no price above $200 a unit. */
export const WORKFLOW_PRICE_MAX_MICROS = 200 * MICROS_PER_USD;

/** What has a price: each part of a job this site can do. One without a price is not offered. */
export const WORKFLOW_PRICE_KEYS = ["render", "transcribe", "voice", "copyMachine", "copyAi", "clipsMachine", "clipsAi", "translateMachine", "translateAi"] as const;
export type WorkflowPriceKey = (typeof WORKFLOW_PRICE_KEYS)[number];

/**
 * The parts that may be priced by the minute: their run ends with a length (the video or audio it made, the recording
 * it wrote down), and this site's AI, whose price is one for a run, adds nothing to them.
 */
export const MINUTE_PRICE_KEYS = ["render", "transcribe", "voice"] as const satisfies readonly WorkflowPriceKey[];
export type MinutePriceKey = (typeof MINUTE_PRICE_KEYS)[number];

/** A price by the minute, in micros, with the least and the most that one run costs. */
export interface MinutePrice {
	minute: number;
	least: number;
	most: number;
}

/** Micros for one finished run, whatever its length (a translation: for each language), or a price by the minute. */
export type WorkflowPrice = number | MinutePrice;
export type WorkflowPrices = Partial<Record<MinutePriceKey, WorkflowPrice> & Record<Exclude<WorkflowPriceKey, MinutePriceKey>, number>>;

/** The meter made for these runs in the HighLevel app, with its range: a charge outside it is refused by HighLevel. */
export interface WorkflowMeter {
	id: string;
	/** The lowest and highest price of one unit, as set on the meter. */
	minMicros: number;
	maxMicros: number;
}

const METER_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Whether this is an amount as prices are kept: a whole number of micros that HighLevel would take. */
export function isWorkflowPrice(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= WORKFLOW_PRICE_MAX_MICROS;
}

/** A price by the minute when its three amounts make sense together, or null. */
export function parseMinutePrice(raw: unknown): MinutePrice | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const { minute, least, most } = raw as Record<string, unknown>;
	return isWorkflowPrice(minute) && isWorkflowPrice(least) && isWorkflowPrice(most) && least <= most ? { minute, least, most } : null;
}

/** The least and the most that one run costs at this price. */
export function priceEnds(price: WorkflowPrice): { least: number; most: number } {
	return typeof price === "number" ? { least: price, most: price } : price;
}

const MICROS_PER_CENT = MICROS_PER_USD / 100;

/** What a run of this length costs by the minute: every second counts, up to a whole cent. The least when it has no length that is known, such as an image. */
export function priceOfLength({ minute, least, most }: MinutePrice, seconds: number | null): number {
	const micros = seconds !== null && Number.isFinite(seconds) && seconds > 0 ? Math.round((seconds * minute) / 60) : 0;
	return Math.min(most, Math.max(least, Math.ceil(micros / MICROS_PER_CENT) * MICROS_PER_CENT));
}

/** A length as people read it: "1 min 32 s", a part of a second counted as a whole one. Empty when there is none. */
export function lengthInWords(seconds: number | null): string {
	const whole = seconds === null ? 0 : Math.ceil(seconds);
	return [whole >= 60 ? `${Math.floor(whole / 60)} min` : "", whole % 60 ? `${whole % 60} s` : ""].filter(Boolean).join(" ");
}

/** The prices when every one is a whole number of micros, or a price by the minute, under a name above that takes it; null when there is none; undefined when one is wrong. */
export function parseWorkflowPrices(raw: unknown): WorkflowPrices | null | undefined {
	if (raw === null) return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, WorkflowPrice> = {};
	for (const [key, value] of Object.entries(raw)) {
		const price = isWorkflowPrice(value) ? value : (MINUTE_PRICE_KEYS as readonly string[]).includes(key) ? parseMinutePrice(value) : null;
		if (!(WORKFLOW_PRICE_KEYS as readonly string[]).includes(key) || price === null) return undefined;
		out[key] = price;
	}
	return Object.keys(out).length ? (out as WorkflowPrices) : null;
}

/** The meter when its id and range make sense; null for none; undefined when something is wrong. */
export function parseWorkflowMeter(raw: unknown): WorkflowMeter | null | undefined {
	if (raw === null) return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const { id, minMicros, maxMicros } = raw as Record<string, unknown>;
	const cleanId = typeof id === "string" ? id.trim() : "";
	if (!METER_ID.test(cleanId) || !isWorkflowPrice(minMicros) || !isWorkflowPrice(maxMicros) || minMicros > maxMicros) return undefined;
	return { id: cleanId, minMicros, maxMicros };
}

/** Dollars a person typed ("0.10", "$5") as micros, or null when that is not an amount above zero. */
export function microsFromUsd(typed: unknown): number | null {
	const text = typeof typed === "number" ? String(typed) : typeof typed === "string" ? typed.trim().replace(/^\$\s*/, "") : "";
	if (!/^\d{1,9}(\.\d{1,6})?$/.test(text)) return null;
	const micros = Math.round(Number(text) * MICROS_PER_USD);
	return micros > 0 ? micros : null;
}

/** "$0.10", "$0.0125", "$1,250.00": at least two decimals, and as many more as the amount has. */
export function workflowUsd(micros: number): string {
	return `$${(micros / MICROS_PER_USD).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}
