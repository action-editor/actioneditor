/**
 * The prices of paid workflow runs as people read them: a line for each step that can be one, with what it
 * costs on this site's machines and with its AI (./workflow-paid.ts). The public price page
 * (/ext/workflow-prices) shows the lines; /admin → Paid workflow runs shows what one run can cost.
 *
 * Pure, and safe in a browser.
 */

import type { WorkflowPriceKey, WorkflowPrices } from "@/lib/site/workflow-paid";

/** The steps in the order they are shown, with the action each one is and the price of each part, as the integration charges them (paid.ts). */
const STEPS = [
	{ step: "render", action: "render_template", machine: "render" },
	{ step: "transcribe", action: "add_source", machine: "transcribe" },
	{ step: "voice", action: "narrate", machine: "voice" },
	{ step: "copy", action: "write_social_copy", machine: "copyMachine", ai: "copyAi" },
	{ step: "clips", action: "generate_clip_ideas", machine: "clipsMachine", ai: "clipsAi" },
	{ step: "translate", action: "translate", ai: "translateAi" },
] as const satisfies ReadonlyArray<{ step: string; action: string; machine?: WorkflowPriceKey; ai?: WorkflowPriceKey }>;

export type PricedStep = (typeof STEPS)[number]["step"];
export const PRICED_STEPS: readonly PricedStep[] = STEPS.map((s) => s.step);

/** The steps these actions are, in the order they are shown. */
export function pricedSteps(actions: readonly string[]): PricedStep[] {
	return STEPS.filter((s) => actions.includes(s.action)).map((s) => s.step);
}

export interface WorkflowPriceLine {
	step: PricedStep;
	/** Micros for a run on this site's machines. Null: it is not offered there. */
	machine: number | null;
	/** Micros for this site's AI, added to the machine's when a step has one. Null: it is not offered. */
	ai: number | null;
}

/** The steps offered at these prices. */
export function workflowPriceLines(prices: WorkflowPrices | null): WorkflowPriceLine[] {
	const price = (key: WorkflowPriceKey | undefined) => (key && prices?.[key]) ?? null;
	return STEPS.map((s: { step: PricedStep; machine?: WorkflowPriceKey; ai?: WorkflowPriceKey }) => {
		const machine = price(s.machine);
		// The site's AI writes captions and clip ideas on the site's machine only: with no price for that, its own counts for nothing.
		return { step: s.step, machine, ai: s.machine && machine === null ? null : price(s.ai) };
	}).filter((line) => line.machine !== null || line.ai !== null);
}

/** The action a step is in a HighLevel workflow. A run is written down under its name, whichever way it is sold. */
export function stepAction(step: PricedStep): string {
	return (STEPS.find((s) => s.step === step) as (typeof STEPS)[number]).action;
}

/** What of a whole run is this site's: its machine, its AI, or both. */
export function wholeRunParts(step: PricedStep): { machine: boolean; ai: boolean } {
	const parts: { machine?: WorkflowPriceKey; ai?: WorkflowPriceKey } | undefined = STEPS.find((s) => s.step === step);
	return { machine: !!parts?.machine, ai: !!parts?.ai };
}

/** Micros for a run that is all this site's: its machine, and its AI when the step has one (a translation: for each language). Null when a part has no price. */
export function wholeRunPrice(step: PricedStep, prices: WorkflowPrices | null): number | null {
	const { machine, ai }: { machine?: WorkflowPriceKey; ai?: WorkflowPriceKey } = STEPS.find((s) => s.step === step) ?? {};
	const parts = [machine, ai].flatMap((key) => (key ? [prices?.[key]] : []));
	return parts.reduce<number | null>((sum, part) => (sum === null || part === undefined ? null : sum + part), parts.length ? 0 : null);
}

/** What one run can cost at these prices (a translation: into one language), lowest first. HighLevel's meter must take each of them. */
export function workflowRunPrices(prices: WorkflowPrices | null): number[] {
	const amounts = workflowPriceLines(prices).flatMap(({ machine, ai }) => {
		if (machine === null) return ai === null ? [] : [ai];
		return ai === null ? [machine] : [machine, machine + ai];
	});
	return [...new Set(amounts)].sort((a, b) => a - b);
}
