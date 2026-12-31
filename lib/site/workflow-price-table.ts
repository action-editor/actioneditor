/**
 * The prices of paid workflow runs as people read them: a line for each step that can be one, with what it
 * costs on this site's machines and with its AI (./workflow-paid.ts). The public price page
 * (/ext/workflow-prices) shows the lines; /admin → Paid workflow runs shows what one run can cost.
 *
 * Pure, and safe in a browser.
 */

import { parseWorkflowMeter, priceEnds, type WorkflowMeter, type WorkflowPrice, type WorkflowPriceKey, type WorkflowPrices } from "@/lib/site/workflow-paid";

/** The steps in the order they are shown, with the action each one is and the price of each part, as the integration charges them (paid.ts). */
const STEPS = [
	{ step: "render", action: "render_template", machine: "render" },
	{ step: "transcribe", action: "add_source", machine: "transcribe" },
	{ step: "voice", action: "narrate", machine: "voice" },
	{ step: "copy", action: "write_social_copy", machine: "copyMachine", ai: "copyAi" },
	{ step: "clips", action: "generate_clip_ideas", machine: "clipsMachine", ai: "clipsAi" },
	{ step: "translate", action: "translate", ai: "translateAi" },
] as const satisfies ReadonlyArray<{ step: string; action: string; machine?: WorkflowPriceKey; ai?: AiPriceKey }>;

type AiPriceKey = "copyAi" | "clipsAi" | "translateAi";
export type PricedStep = (typeof STEPS)[number]["step"];
/** An entry of STEPS, with the parts that not all of them have. */
interface Step {
	step: PricedStep;
	action: string;
	machine?: WorkflowPriceKey;
	ai?: AiPriceKey;
}
export const PRICED_STEPS: readonly PricedStep[] = STEPS.map((s) => s.step);

/** The steps these actions are, in the order they are shown. */
export function pricedSteps(actions: readonly string[]): PricedStep[] {
	return STEPS.filter((s) => actions.includes(s.action)).map((s) => s.step);
}

export interface WorkflowPriceLine {
	step: PricedStep;
	/** The price of a run on this site's machines. Null: it is not offered there. */
	machine: WorkflowPrice | null;
	/** Micros for this site's AI, added to the machine's when a step has one. Null: it is not offered. */
	ai: number | null;
}

/** The steps offered at these prices. */
export function workflowPriceLines(prices: WorkflowPrices | null): WorkflowPriceLine[] {
	return STEPS.map((s: Step) => {
		const machine = (s.machine && prices?.[s.machine]) ?? null;
		// The site's AI writes captions and clip ideas on the site's machine only: with no price for that, its own counts for nothing.
		return { step: s.step, machine, ai: s.machine && machine === null ? null : ((s.ai && prices?.[s.ai]) ?? null) };
	}).filter((line) => line.machine !== null || line.ai !== null);
}

/** The action a step is in a HighLevel workflow. A run is written down under its name, whichever way it is sold. */
export function stepAction(step: PricedStep): string {
	return (STEPS.find((s) => s.step === step) as (typeof STEPS)[number]).action;
}

/** The prices a whole run is made of: its machine's, its AI's, or both. */
export function stepPriceKeys(step: PricedStep): WorkflowPriceKey[] {
	const { machine, ai }: Partial<Step> = STEPS.find((s) => s.step === step) ?? {};
	return [machine, ai].filter((key) => key !== undefined);
}

/** What of a whole run is this site's: its machine, its AI, or both. */
export function wholeRunParts(step: PricedStep): { machine: boolean; ai: boolean } {
	const parts: Step | undefined = STEPS.find((s) => s.step === step);
	return { machine: !!parts?.machine, ai: !!parts?.ai };
}

/**
 * Micros for a run that is all this site's: its machine, and its AI when the step has one (a translation: for each
 * language). Null when a part has no price, or one by the minute: this is asked before the run, when nobody knows its length.
 */
export function wholeRunPrice(step: PricedStep, prices: WorkflowPrices | null): number | null {
	const parts = stepPriceKeys(step).map((key) => prices?.[key]);
	return parts.reduce<number | null>((sum, part) => (sum === null || typeof part !== "number" ? null : sum + part), parts.length ? 0 : null);
}

/** What one run can cost at these prices (a translation: into one language), lowest first: of one step, or of any. The meter it is charged on must take each of them. */
export function workflowRunPrices(prices: WorkflowPrices | null, step?: PricedStep): number[] {
	const amounts = workflowPriceLines(prices).flatMap(({ step: s, machine, ai }) => {
		if (step && s !== step) return [];
		const { least, most } = priceEnds(machine ?? ai ?? 0);
		return machine === null || ai === null ? [least, most] : [least, most, least + ai, most + ai];
	});
	return [...new Set(amounts)].sort((a, b) => a - b);
}

// ── The meters runs are charged on ──────────────────────────────────────────

/** Meters that are one step's alone. HighLevel lets an agency add one markup to a meter, so such a step can have a markup of its own. */
export type WorkflowMeters = Partial<Record<PricedStep, WorkflowMeter>>;

/** The meters when each is of a step and makes sense; null when there is none; undefined when one is wrong. */
export function parseWorkflowMeters(raw: unknown): WorkflowMeters | null | undefined {
	if (raw === null) return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: WorkflowMeters = {};
	for (const [step, value] of Object.entries(raw)) {
		const meter = parseWorkflowMeter(value);
		if (!(PRICED_STEPS as readonly string[]).includes(step) || !meter) return undefined;
		out[step as PricedStep] = meter;
	}
	return Object.keys(out).length ? out : null;
}

/** What the site's owner saved (./settings.ts): a meter for every step that has none of its own, and those. */
export interface SiteMeters {
	workflowPaidMeter: WorkflowMeter | null;
	workflowPaidMeters: WorkflowMeters | null;
}

/** The meter a step's runs are charged on. */
export function meterOfStep(step: PricedStep, saved: SiteMeters): WorkflowMeter | null {
	return saved.workflowPaidMeters?.[step] ?? saved.workflowPaidMeter;
}

/** The same by the action the step is. */
export function meterOfAction(action: string, saved: SiteMeters): WorkflowMeter | null {
	const [step] = pricedSteps([action]);
	return step ? meterOfStep(step, saved) : null;
}

/** The prices without those of the steps that have no meter to be charged on. */
export function pricesWithMeter(prices: WorkflowPrices | null, saved: SiteMeters): WorkflowPrices | null {
	const out = Object.fromEntries(
		STEPS.filter((s) => meterOfStep(s.step, saved)).flatMap((s: Step) => [s.machine, s.ai].flatMap((key) => (key && prices?.[key] !== undefined ? [[key, prices[key]]] : []))),
	) as WorkflowPrices;
	return Object.keys(out).length ? out : null;
}
