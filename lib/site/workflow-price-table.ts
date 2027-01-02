/**
 * The prices of paid workflow runs as people read them: a line for each step that can be one, with what it
 * costs on this site's machines and with its AI (./workflow-paid.ts). The public price page
 * (/ext/workflow-prices) shows the lines; /admin → Paid workflow runs shows what one run can cost.
 *
 * Captions, clip ideas and translations are written by this site's own open models, on the machine the run
 * is on and for that machine's price alone, unless the site's owner gave the step to an AI account
 * (`AiSteps`): then the account has a price of its own.
 *
 * The run of a workflow itself can have a price too, once and whatever its steps run on (`runFee`).
 *
 * Pure, and safe in a browser.
 */

import { parseWorkflowMeter, priceEnds, type WorkflowMeter, type WorkflowPrice, type WorkflowPriceKey, type WorkflowPrices } from "@/lib/site/workflow-paid";

/**
 * The steps in the order they are shown, with the action each one is and the price of each part, as the integration
 * charges them (paid.ts): the machine's, and for one that is written the AI account's. `aiAlone`: with an account it
 * needs no machine.
 */
const STEPS = [
	{ step: "render", action: "render_template", machine: "render" },
	{ step: "pipeline", action: "generate_pipeline_videos", machine: "pipeline" },
	{ step: "transcribe", action: "add_source", machine: "transcribe" },
	{ step: "voice", action: "narrate", machine: "voice" },
	{ step: "copy", action: "write_social_copy", machine: "copyMachine", ai: "copyAi" },
	{ step: "clips", action: "generate_clip_ideas", machine: "clipsMachine", ai: "clipsAi" },
	{ step: "translate", action: "translate", machine: "translateMachine", ai: "translateAi", aiAlone: true },
] as const satisfies ReadonlyArray<{ step: string; action: string; machine: WorkflowPriceKey; ai?: AiPriceKey; aiAlone?: true }>;

type AiPriceKey = "copyAi" | "clipsAi" | "translateAi";
export type PricedStep = (typeof STEPS)[number]["step"];
/** An entry of STEPS, with the parts that not all of them have. */
interface Step {
	step: PricedStep;
	action: string;
	machine: WorkflowPriceKey;
	ai?: AiPriceKey;
	aiAlone?: true;
}
const stepOf = (step: PricedStep): Step => STEPS.find((s) => s.step === step) as Step;
export const PRICED_STEPS: readonly PricedStep[] = STEPS.map((s) => s.step);

/** A step whose result is a text that a model writes. */
export type WrittenStep = Extract<(typeof STEPS)[number], { ai: string }>["step"];
export const WRITTEN_STEPS: readonly WrittenStep[] = STEPS.flatMap((s) => ("ai" in s ? [s.step] : []));

/** The steps that an AI account of this site's writes (the `workflowPaidAiSteps` setting). Its own open models write the others. */
export type AiSteps = readonly WrittenStep[];

/** Those steps, each once, when each is one that is written; undefined when one is not. */
export function parseAiSteps(raw: unknown): WrittenStep[] | undefined {
	if (!Array.isArray(raw) || !raw.every((s) => WRITTEN_STEPS.includes(s))) return undefined;
	return WRITTEN_STEPS.filter((s) => raw.includes(s));
}

/** What a run is made of that is all this site's: the prices of its machine and of the AI account that writes it. */
export interface StepParts {
	machine?: WorkflowPriceKey;
	ai?: WorkflowPriceKey;
	/** This site's own models write it on that machine, for the machine's price. */
	own?: true;
}

export function stepParts(step: PricedStep, aiSteps: AiSteps): StepParts {
	const { machine, ai, aiAlone } = stepOf(step);
	if (!ai) return { machine };
	if (!(aiSteps as readonly string[]).includes(step)) return { machine, own: true };
	return aiAlone ? { ai } : { machine, ai };
}

/** The steps these actions are, in the order they are shown. */
export function pricedSteps(actions: readonly string[]): PricedStep[] {
	return STEPS.filter((s) => actions.includes(s.action)).map((s) => s.step);
}

export interface WorkflowPriceLine {
	step: PricedStep;
	/** The price of a run on this site's machines. Null: it is not offered there. */
	machine: WorkflowPrice | null;
	/** Micros for this site's AI account, added to the machine's when the step needs one. Null: it is not offered. */
	ai: number | null;
	/** The machine's price is also for the text: this site's own models write it there. */
	own: boolean;
}

/**
 * Whether an AI account's price counts for a step. It writes captions and clip ideas on the site's machine only, and its
 * price is added to that one's: with none, or with one by the minute, which has its own least and most, it is not offered.
 */
export function aiOffered(parts: StepParts, prices: WorkflowPrices | null): boolean {
	return !parts.machine || typeof prices?.[parts.machine] === "number";
}

/** Whether a step's price is for each language: a translation's, unless it is by the minute, which counts the work on all of them together. */
export function perLanguage({ step, machine }: Pick<WorkflowPriceLine, "step" | "machine">): boolean {
	return step === "translate" && (machine === null || typeof machine === "number");
}

/** The name a step has beside its price, as a text of highLevelWorkflows.json: a translation's says what its price is for. */
export function priceName(line: Pick<WorkflowPriceLine, "step" | "machine">): `paidPrice_${PricedStep}` | "paidPrice_translateMinute" {
	return line.step === "translate" && !perLanguage(line) ? "paidPrice_translateMinute" : `paidPrice_${line.step}`;
}

/** The steps offered at these prices. */
export function workflowPriceLines(prices: WorkflowPrices | null, aiSteps: AiSteps): WorkflowPriceLine[] {
	return PRICED_STEPS.map((step) => {
		const parts = stepParts(step, aiSteps);
		const machine = (parts.machine && prices?.[parts.machine]) ?? null;
		const ai = (parts.ai && aiOffered(parts, prices) && (prices?.[parts.ai] as number | undefined)) || null;
		return { step, machine, ai, own: parts.own === true };
	}).filter((line) => line.machine !== null || line.ai !== null);
}

/** The action a step is in a HighLevel workflow. A run is written down under its name, whichever way it is sold. */
export function stepAction(step: PricedStep): string {
	return stepOf(step).action;
}

/** Whether the step asks where it runs. One that only writes does not: it is chosen under AI key, whoever writes it. */
export function stepHasPlace(step: PricedStep): boolean {
	return !stepOf(step).aiAlone;
}

/** The step an action is. Null: a run of it is never paid. */
export function stepOfAction(action: string): PricedStep | null {
	return STEPS.find((s) => s.action === action)?.step ?? null;
}

/** Every part a step can have, whoever writes it. */
export function stepJobs(step: PricedStep): WorkflowPriceKey[] {
	const { machine, ai } = stepOf(step);
	return ai ? [machine, ai] : [machine];
}

/** The prices a whole run is made of: its machine's, its AI account's, or both. */
export function stepPriceKeys(step: PricedStep, aiSteps: AiSteps): WorkflowPriceKey[] {
	const { machine, ai } = stepParts(step, aiSteps);
	return [machine, ai].filter((key) => key !== undefined);
}

/** What of a whole run is this site's: its machine, an AI account, or both. */
export function wholeRunParts(step: PricedStep, aiSteps: AiSteps): { machine: boolean; ai: boolean } {
	const { machine, ai } = stepParts(step, aiSteps);
	return { machine: !!machine, ai: !!ai };
}

/**
 * Micros for a run that is all this site's: its machine, and the AI account that writes it when one does (a
 * translation: for each language). Null when a part has no price, or one by the minute: this is asked before the run,
 * when nobody knows how long it takes.
 */
export function wholeRunPrice(step: PricedStep, prices: WorkflowPrices | null, aiSteps: AiSteps): number | null {
	return stepPriceKeys(step, aiSteps)
		.map((key) => prices?.[key])
		.reduce<number | null>((sum, part) => (sum === null || typeof part !== "number" ? null : sum + part), 0);
}

/** What one run can cost at these prices (a translation: into one language), lowest first: of one step, or of any. The meter it is charged on must take each of them. */
export function workflowRunPrices(prices: WorkflowPrices | null, aiSteps: AiSteps, step?: PricedStep): number[] {
	const amounts = workflowPriceLines(prices, aiSteps).flatMap(({ step: s, machine, ai }) => {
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

/** The same by the action the step is, or by RUN_ACTION. */
export function meterOfAction(action: string, saved: SiteMeters & Pick<SiteRunFee, "workflowPaidRunMeter">): WorkflowMeter | null {
	if (action === RUN_ACTION) return meterOfRun(saved);
	const step = stepOfAction(action);
	return step && meterOfStep(step, saved);
}

/** The prices that count: without those of the steps that have no meter to be charged on, and of whoever does not write a step. */
export function pricesInUse(prices: WorkflowPrices | null, saved: SiteMeters & { workflowPaidAiSteps: AiSteps }): WorkflowPrices | null {
	const keys = PRICED_STEPS.filter((step) => meterOfStep(step, saved)).flatMap((step) => stepPriceKeys(step, saved.workflowPaidAiSteps));
	const out = Object.fromEntries(keys.flatMap((key) => (prices?.[key] === undefined ? [] : [[key, prices[key]]]))) as WorkflowPrices;
	return Object.keys(out).length ? out : null;
}

// ── The price of a workflow run itself ──────────────────────────────────────

/** What the charge for a workflow run itself is written down under (paid_runs.action), where a step's has its own action. */
export const RUN_ACTION = "workflow_run";

/** What the site's owner saved for it (./settings.ts). */
export interface SiteRunFee {
	/** Micros for each workflow run. Null: it costs nothing itself. */
	workflowPaidRunMicros: number | null;
	/** Its own meter. Null: it is charged on the one of the steps. */
	workflowPaidRunMeter: WorkflowMeter | null;
}

/** The meter a workflow run itself is charged on. */
export function meterOfRun(saved: Pick<SiteMeters, "workflowPaidMeter"> & Pick<SiteRunFee, "workflowPaidRunMeter">): WorkflowMeter | null {
	return saved.workflowPaidRunMeter ?? saved.workflowPaidMeter;
}

/** What HighLevel charges for each workflow run itself, and on which meter. Null: nothing, because paid runs are off, there is no such price, or no meter that takes it. */
export function runFee(saved: Pick<SiteMeters, "workflowPaidMeter"> & SiteRunFee & { workflowPaid: boolean }): { micros: number; meterId: string } | null {
	const micros = saved.workflowPaid ? saved.workflowPaidRunMicros : null;
	const meter = meterOfRun(saved);
	return micros !== null && meter && micros >= meter.minMicros && micros <= meter.maxMicros ? { micros, meterId: meter.id } : null;
}
