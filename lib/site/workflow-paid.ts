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
export const WORKFLOW_PRICE_KEYS = ["render", "transcribe", "voice", "copyMachine", "copyAi", "clipsMachine", "clipsAi", "translateAi"] as const;
export type WorkflowPriceKey = (typeof WORKFLOW_PRICE_KEYS)[number];

/** Micros for one finished run, whatever its length (for `translateAi`: for each language). */
export type WorkflowPrices = Partial<Record<WorkflowPriceKey, number>>;

/** The meter made for these runs in the HighLevel app, with its range: a charge outside it is refused by HighLevel. */
export interface WorkflowMeter {
	id: string;
	/** The lowest and highest price of one unit, as set on the meter. */
	minMicros: number;
	maxMicros: number;
}

const METER_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Whether this is a price as they are kept: a whole number of micros that HighLevel would take. */
export function isWorkflowPrice(v: unknown): v is number {
	return typeof v === "number" && Number.isInteger(v) && v > 0 && v <= WORKFLOW_PRICE_MAX_MICROS;
}

/** The prices when every one is a whole number of micros under a name above; null when there is none; undefined when one is wrong. */
export function parseWorkflowPrices(raw: unknown): WorkflowPrices | null | undefined {
	if (raw === null) return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: WorkflowPrices = {};
	for (const [key, value] of Object.entries(raw)) {
		if (!(WORKFLOW_PRICE_KEYS as readonly string[]).includes(key) || !isWorkflowPrice(value)) return undefined;
		out[key as WorkflowPriceKey] = value;
	}
	return Object.keys(out).length ? out : null;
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
