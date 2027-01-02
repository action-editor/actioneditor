/**
 * /admin → Paid workflow runs: what a run costs, and the meters in HighLevel it is charged on
 * (lib/site/workflow-paid.ts). The prices of the other ways a run is sold are here too (lib/site/paid-ways.ts).
 */
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { PaidAdminView } from "@/integrations/highlevel-workflows/paid-admin";
import type { NotSold } from "@/integrations/highlevel-workflows/sale";
import type { PaidWayState } from "@/lib/site/paid-runs";
import { OTHER_WAYS, type PaidWay, type WayPrices } from "@/lib/site/paid-ways";
import { microsFromUsd, parseWorkflowMeter, priceEnds, type WorkflowMeter, type WorkflowPrice, type WorkflowPriceKey, type WorkflowPrices, workflowUsd } from "@/lib/site/workflow-paid";
import {
	type AiSteps,
	perLanguage,
	PRICED_STEPS,
	type PricedStep,
	stepParts,
	stepPriceKeys,
	type WorkflowMeters,
	WRITTEN_STEPS,
	type WrittenStep,
	wholeRunParts,
	wholeRunPrice,
	workflowPriceLines,
	workflowRunPrices,
} from "@/lib/site/workflow-price-table";
import { amount, dollars, Field, type PaidActions, range, Section, useWork, when } from "@/src/screens/admin-paid-parts";
import { CODE, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const PORTAL_APPS = "https://marketplace.gohighlevel.com/apps";

// ── 1. Prices ───────────────────────────────────────────────────────────────

/**
 * What a step's price is called here, and the most that one run is. `each`: what one price is for, where that is not a run.
 * `minute`: what is said instead for a price by the minute. `own`: what is to be done before this site's own models write it.
 */
const PRICE_OF: Record<PricedStep, { label: string; hint?: string; each?: string; minute?: { label?: string; hint: string }; own?: string }> = {
	render: { label: "Render a template" },
	pipeline: { label: "Generate videos in a pipeline", hint: "All the videos of a run together, up to 8 hours of work.", minute: { hint: "All the videos of a run together." } },
	transcribe: { label: "Add a source and transcribe it", hint: "A recording of up to 2 hours.", minute: { hint: "Also a recording of more than 2 hours." } },
	voice: { label: "Narrate text", hint: "Up to 400 characters." },
	copy: { label: "Write a caption" },
	clips: { label: "Generate clip ideas", hint: "Up to 10 ideas." },
	translate: {
		label: "Translate text, for each language",
		hint: "Up to 5,000 characters.",
		each: "language",
		minute: { label: "Translate text", hint: "Up to 5,000 characters, into all languages of the run together." },
		own: "First turn on Pause execution for “Translate text” in HighLevel's developer portal. Without it a contact goes on before its text is there, and the run is charged all the same.",
	},
};

const isWritten = (step: PricedStep): step is WrittenStep => (WRITTEN_STEPS as readonly string[]).includes(step);

/** The prices a step has fields for, with their labels: one, or for a text that an AI account writes on a machine one for each of the two. */
function priceFields(step: PricedStep, aiSteps: AiSteps, shown: (key: WorkflowPriceKey) => TypedPrice): Array<{ key: WorkflowPriceKey; label: string }> {
	const { label: name, minute } = PRICE_OF[step];
	const { machine, ai } = stepParts(step, aiSteps);
	const label = (machine && shown(machine).byMinute && minute?.label) || name;
	const [first, second] = machine && ai ? [`${label}: the machine`, `${label}: the AI account`] : [label, label];
	return [...(machine ? [{ key: machine, label: first }] : []), ...(ai ? [{ key: ai, label: second }] : [])];
}

/** The runs by name; the other ways sell them whole, all of it this site's. */
export const RUNS: Record<PricedStep, { name: string; unit?: string }> = {
	render: { name: "Render a template" },
	pipeline: { name: "Generate videos in a pipeline" },
	transcribe: { name: "Transcribe a source" },
	voice: { name: "Narrate text" },
	copy: { name: "Write a caption" },
	clips: { name: "Generate clip ideas" },
	translate: { name: "Translate text", unit: "For each language." },
};

/** What is charged on a meter: a step, or the workflow run itself. */
export type Metered = PricedStep | "run";
export const METERED: readonly Metered[] = [...PRICED_STEPS, "run"];
export const nameOf = (what: Metered) => (what === "run" ? "Each workflow run" : RUNS[what].name);
const RUN_PRICE = "Each workflow run, once ($)";

/** What was changed for a run of another way and not saved yet: whether it is sold, and what was typed as its price. */
type WayDraft = Partial<Record<string, { sold?: boolean; price?: string }>>;
const draftKey = (way: PaidWay, step: PricedStep) => `${way.id}.${step}`;
const wayPriceLabel = (way: PaidWay, step: PricedStep) => `${RUNS[step].name} over ${way.label} ($)`;

/** The prices of the other ways, with what was changed laid over those that are saved. */
function waysWith(draft: WayDraft, saved: WayPrices | null): WayPrices | null {
	const next: WayPrices = {};
	for (const way of OTHER_WAYS) {
		for (const step of way.runs) {
			const changed = draft[draftKey(way, step)];
			const was = saved?.[way.id]?.[step];
			if (!(changed?.sold ?? was !== undefined)) continue;
			const typed = changed?.price?.trim();
			const own = typed === undefined ? (was ?? null) : typed ? amount(typed, wayPriceLabel(way, step)) : null;
			next[way.id] = { ...next[way.id], [step]: own };
		}
	}
	return Object.keys(next).length > 0 ? next : null;
}

/** A price as it is typed: for a run, or by the minute with the lowest and the highest of a run. */
interface TypedPrice {
	byMinute: boolean;
	amount: string;
	least: string;
	most: string;
}
/** The saved price as the fields show it. */
function typedPrice(saved: WorkflowPrice | undefined): TypedPrice {
	const byMinute = typeof saved === "object";
	const ends = byMinute ? priceEnds(saved) : null;
	return { byMinute, amount: dollars(byMinute ? saved.minute : saved), least: dollars(ends?.least), most: dollars(ends?.most) };
}

/** The price that was typed; undefined when its field was left empty, which means it is not offered. */
function priceFrom(typed: TypedPrice, label: string): WorkflowPrice | undefined {
	if (!typed.amount.trim()) return undefined;
	const minute = amount(typed.amount, label);
	if (!typed.byMinute) return minute;
	const [least, most] = [amount(typed.least, `${label}: lowest for a run`), amount(typed.most, `${label}: highest for a run`)];
	if (least > most) throw new Error(`“${label}”: the lowest price for a run is above the highest.`);
	return { minute, least, most };
}

/**
 * The price of a step: an amount for each run or, for what a machine does, for each minute that it works. For a text that
 * a model writes also whose model that is, and what an AI account adds when it writes on a machine.
 */
function StepPrice({
	step,
	aiSteps,
	shown,
	busy,
	onChange,
	onWriter,
}: {
	step: PricedStep;
	aiSteps: AiSteps;
	shown: (key: WorkflowPriceKey) => TypedPrice;
	busy: boolean;
	onChange: (key: WorkflowPriceKey, change: Partial<TypedPrice>) => void;
	onWriter: (byAccount: boolean) => void;
}) {
	const { label, hint, each = "run", minute, own } = PRICE_OF[step];
	const [first, second] = priceFields(step, aiSteps, shown);
	const typed = shown(first.key);
	const byOwn = isWritten(step) && !aiSteps.includes(step);
	const hints = [(typed.byMinute && minute?.hint) || hint, byOwn ? own : undefined].filter((line) => line !== undefined);
	const choices = (
		<>
			{stepParts(step, aiSteps).machine && (
				<select className={`${INPUT} w-40`} aria-label={`${label}: what the price is for`} value={typed.byMinute ? "minute" : "run"} disabled={busy} onChange={(e) => onChange(first.key, { byMinute: e.target.value === "minute" })}>
					<option value="run">{`for each ${each}`}</option>
					<option value="minute">for each minute</option>
				</select>
			)}
			{isWritten(step) && (
				<select className={`${INPUT} w-52`} aria-label={`${label}: who writes it`} value={byOwn ? "own" : "account"} disabled={busy} onChange={(e) => onWriter(e.target.value === "account")}>
					<option value="own">by this site's own models</option>
					<option value="account">by an AI account</option>
				</select>
			)}
		</>
	);
	return (
		<div className="flex flex-col gap-2">
			<Field label={first.label} hint={hints.join(" ")} value={typed.amount} busy={busy} onChange={(amount) => onChange(first.key, { amount })} after={choices} />
			{typed.byMinute && (
				<fieldset className="flex min-w-0 flex-wrap gap-3 pl-3" aria-label={first.label}>
					<Field label="Lowest for a run ($)" value={typed.least} busy={busy} onChange={(least) => onChange(first.key, { least })} />
					<Field label="Highest for a run ($)" value={typed.most} busy={busy} onChange={(most) => onChange(first.key, { most })} />
				</fieldset>
			)}
			{second && (
				<div className="pl-3">
					<Field
						label={second.label}
						hint={typed.byMinute ? "Not offered beside a price for each minute of the machine: this one is for a run." : "Added to the machine's price, and offered only when that is set too."}
						value={shown(second.key).amount}
						busy={busy}
						onChange={(amount) => onChange(second.key, { amount })}
					/>
				</div>
			)}
		</div>
	);
}

export function Prices({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	const { prices } = view;
	const { busy, run, line } = useWork();
	/** The prices that were changed and not saved yet, each whole: its parts mean something only together. */
	const [draft, setDraft] = useState<Partial<Record<WorkflowPriceKey, TypedPrice>>>({});
	/** The same for the price of a workflow run itself. */
	const [runDraft, setRunDraft] = useState<string | null>(null);
	const runPrice = runDraft ?? dollars(view.runMicros ?? undefined);
	const [wayDraft, setWayDraft] = useState<WayDraft>({});
	/** The steps whose writer was changed and not saved yet: true is an AI account. */
	const [writers, setWriters] = useState<Partial<Record<WrittenStep, boolean>>>({});
	const aiStepsNow = (saved: AiSteps) => WRITTEN_STEPS.filter((step) => writers[step] ?? saved.includes(step));
	const aiSteps = aiStepsNow(view.aiSteps);
	const shown = (key: WorkflowPriceKey) => draft[key] ?? typedPrice(prices?.[key]);
	const type = (key: WorkflowPriceKey, change: Partial<TypedPrice>) => setDraft((d) => ({ ...d, [key]: { ...(d[key] ?? typedPrice(prices?.[key])), ...change } }));
	const runs = workflowRunPrices(prices, view.aiSteps);
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			// Only the prices that were changed are laid over those saved by now: another page may have changed the others since this one was read.
			const now = await actions.reload();
			const next: Partial<Record<WorkflowPriceKey, WorkflowPrice>> = { ...now.prices };
			// What was typed for a writer that is not chosen any more has no field, and is not saved.
			for (const { key, label } of PRICED_STEPS.flatMap((step) => priceFields(step, aiSteps, shown))) {
				const typed = draft[key];
				if (!typed) continue;
				const price = priceFrom(typed, label);
				if (price === undefined) delete next[key];
				else next[key] = price;
			}
			await actions.save({
				workflowPaidPrices: Object.keys(next).length > 0 ? (next as WorkflowPrices) : null,
				...(runDraft === null ? {} : { workflowPaidRunMicros: runDraft.trim() ? amount(runDraft, RUN_PRICE) : null }),
				workflowPaidAiSteps: aiStepsNow(now.aiSteps),
				workflowPaidWays: waysWith(wayDraft, now.ways),
			});
			setDraft({});
			setRunDraft(null);
			setWriters({});
			setWayDraft({});
			return "Saved.";
		});
	};
	return (
		<Section title="1. Prices">
			<p className={MUTED}>
				In dollars, for one finished run, up to the limit under a field. A field left empty is not offered. A run that fails or finds nothing is free, but its machine and its AI account still cost this site money, so leave room for those in the prices.
			</p>
			<p className={MUTED}>
				{new Intl.ListFormat("en").format(WRITTEN_STEPS.map((step) => RUNS[step].name))} are written by this site's own open models, on the machine that does the run: they need no AI account, and the machine's price is all that a run costs. For each of them you can choose an AI account instead, which bills you for what it reads and writes.
			</p>
			<p className={MUTED}>
				What a machine does can have a price for each minute instead: for the time that the machine works on a run, not for the wait before it. Every second counts, up to a whole cent, and a run never costs less than its lowest price or more than its highest. Such a run may take up to a day, and costs more the longer it takes; at one price for a run, the machine is stopped after 8 hours. Until a run has finished, its highest price counts toward the agency's monthly limit. The charges at the end of this page say how long each run took.
			</p>
			<form className="flex flex-col gap-3" onSubmit={save}>
				<Field
					label={RUN_PRICE}
					hint="Beside the steps' prices, and charged separately: once for a contact's way through a workflow, however many steps of this site are in it and whatever they run on, also an agency's own machines and AI keys. The same contact in the same workflow within 24 hours is one run; a step that comes later than that can be charged again. It is charged when the first of those steps has worked, at every location, also where paid runs are off. Left empty, a workflow run costs nothing itself."
					value={runPrice}
					busy={busy}
					onChange={setRunDraft}
				/>
				<div className="grid gap-3 sm:grid-cols-2">
					{PRICED_STEPS.map((step) => (
						<StepPrice key={step} step={step} aiSteps={aiSteps} shown={shown} busy={busy} onChange={type} onWriter={(byAccount) => setWriters((w) => ({ ...w, [step]: byAccount }))} />
					))}
				</div>
				{OTHER_WAYS.map((way) => (
					<OtherWay
						key={way.id}
						way={way}
						view={view}
						actions={actions}
						sameAs={(step) => {
							const keys = stepPriceKeys(step, aiSteps);
							return wholeRunPrice(step, Object.fromEntries(keys.flatMap((key) => [[key, shown(key).byMinute ? null : microsFromUsd(shown(key).amount)]]).filter(([, micros]) => micros !== null)), aiSteps);
						}}
						once={microsFromUsd(runPrice)}
						draft={wayDraft}
						busy={busy}
						onChange={(step, change) => setWayDraft((d) => ({ ...d, [draftKey(way, step)]: { ...d[draftKey(way, step)], ...change } }))}
					/>
				))}
				<div className="flex flex-wrap items-center gap-3">
					<button type="submit" className={PRIMARY} disabled={busy}>
						Save the prices
					</button>
					{line}
				</div>
			</form>
			{runs.length > 0 && (
				<p className="text-2">
					At the saved prices one run costs {range(runs)}
					{workflowPriceLines(prices, view.aiSteps).some(perLanguage) ? " (a translation: for each language)" : ""}.
				</p>
			)}
		</Section>
	);
}

/** Why a run is not sold in another way, when that is for this site's owner to put right in step 4 or in the settings. */
function notSold(step: PricedStep, not: NotSold | null | undefined, aiSteps: AiSteps): ReactNode {
	if (not === "secret") {
		return (
			<>
				it runs on this site's machines, which take such work only when <code className={CODE}>GHL_WORKFLOW_ACTION_SECRET</code> is set. The Webhooks tab says how to make it.
			</>
		);
	}
	if (not !== "house") return null;
	const { machine, ai } = wholeRunParts(step, aiSteps);
	const needs = [machine && "a machine account of this site", ai && "an AI account of this site with a model picked"].filter((part) => part !== false);
	return `it needs ${needs.join(" and ")}, and none that can begin it now is used for these runs. Set it up in step 4.`;
}

/** Said while no run of a way is started for anybody, and the button that ends that. Nothing while runs are started. */
function TooManyLost({ way, state, busy, open }: { way: PaidWay; state: PaidWayState; busy: boolean; open: () => void }) {
	if (!state.closed) return null;
	const { lost, paid, going, since, until } = state;
	if (!since) {
		return (
			<p className="text-2 text-amber-12">
				No more runs are started over {way.label} at this moment: {going} are going on{lost > 0 ? `, and ${lost} of the last 24 hours brought nothing in` : ""}. They are started again when some have ended.
			</p>
		);
	}
	return (
		<div className="flex flex-col items-start gap-2 text-2">
			<p className="text-amber-12">
				Since {when(since)} no run is started over {way.label}, whoever orders it, and none is offered. In the last 24 hours this site worked for {lost} runs that brought nothing in: they gave nothing, their buyer went away, or they were not paid for. {paid === 0 ? "None was" : paid === 1 ? "1 was" : `${paid} were`} paid for.
				{until ? ` Runs start again by themselves when enough of those are a day old, at the latest ${when(until)}.` : ""}
			</p>
			<p className={MUTED}>Look at them under Charges first. When you start runs again now, those count only for who ordered them, and no longer for everybody.</p>
			<button type="button" className={SECONDARY} disabled={busy} onClick={open}>
				Start runs over {way.label} again
			</button>
		</div>
	);
}

/** The runs one other way can sell: a tick for each, and its price when it is not to be HighLevel's. */
function OtherWay({
	way,
	view,
	actions,
	sameAs,
	once,
	draft,
	busy,
	onChange,
}: {
	way: PaidWay;
	view: PaidAdminView;
	actions: PaidActions;
	/** HighLevel's price for a whole run, as the fields above show it now. */
	sameAs: (step: PricedStep) => number | null;
	/** The same of a workflow run itself. Null: it costs nothing. */
	once: number | null;
	draft: WayDraft;
	busy: boolean;
	onChange: (step: PricedStep, change: { sold?: boolean; price?: string }) => void;
}) {
	const shop = view.shops.find((s) => s.way === way.id);
	const saved = view.ways?.[way.id];
	const opening = useWork();
	const open = () =>
		void opening.run(
			async () => {
				await actions.change({ way: { id: way.id, do: "open" } });
				return `Runs over ${way.label} are started again.`;
			},
			(line) => line,
		);
	return (
		<fieldset className="flex min-w-0 flex-col gap-3 border-t border-gray-a4 pt-3">
			<legend className="contents">
				<span className="text-3 font-semibold">Also sold over {way.label}</span>
			</legend>
			<p className={MUTED}>
				{way.shop?.about} It is sold as soon as it is ticked and saved: the switch in step 6 is for HighLevel only.
				{shop && (
					<>
						{" "}
						Buyers read what they can order at{" "}
						<a className={`${LINK} break-all`} href={shop.ordersUrl} target="_blank" rel="noopener noreferrer">
							{shop.ordersUrl}
						</a>
						.
					</>
				)}
			</p>
			{once !== null && <p className={MUTED}>An order is one run, so it also costs the {workflowUsd(once)} of a workflow run, once, whether paid runs are turned on in step 6 or not. Buyers see and pay one amount for both.</p>}
			{saved && shop && !shop.ready && (
				<p className="text-2 text-amber-12">
					No payment can be taken over {way.label} yet, so nothing is sold there. It needs{" "}
					{shop.needs.map((name, n) => (
						<span key={name}>
							{n === 0 ? "" : n === shop.needs.length - 1 ? " and " : ", "}
							<code className={CODE}>{name}</code>
						</span>
					))}{" "}
					(Keys tab).
				</p>
			)}
			{way.runs.map((step) => {
				const why = notSold(step, shop?.runs[step]?.not, view.aiSteps);
				return (
					why && (
						<p key={step} className="text-2 text-amber-12">
							“{RUNS[step].name}” is not sold over {way.label} right now: {why}
						</p>
					)
				);
			})}
			{shop?.state && <TooManyLost way={way} state={shop.state} busy={opening.busy} open={open} />}
			{opening.line}
			{way.runs.map((step) => {
				const { name, unit } = RUNS[step];
				const changed = draft[draftKey(way, step)];
				const own = saved?.[step];
				const same = sameAs(step);
				return (
					<div key={step} className="flex flex-col gap-2">
						<label className="flex items-start gap-2 text-2 font-medium">
							<input type="checkbox" className="mt-1" checked={changed?.sold ?? own !== undefined} disabled={busy} onChange={(e) => onChange(step, { sold: e.target.checked })} />
							Sell “{name}” over {way.label}
						</label>
						{(changed?.sold ?? own !== undefined) && (
							<Field
								label={wayPriceLabel(way, step)}
								hint={`${unit ? `${unit} ` : ""}${same === null ? "Empty: the same as HighLevel's. That has no price for a run above, so type one here to sell it." : `Empty: the same as HighLevel's, ${workflowUsd(same)}.`}`}
								warn={same === null && !(changed?.price ?? dollars(own ?? undefined)).trim()}
								value={changed?.price ?? dollars(own ?? undefined)}
								busy={busy}
								onChange={(price) => onChange(step, { price })}
							/>
						)}
					</div>
				);
			})}
		</fieldset>
	);
}

// ── 3. The meters ───────────────────────────────────────────────────────────

/** The saved meter as its fields show it. */
const typedMeter = (saved: WorkflowMeter | null | undefined) => ({ id: saved?.id ?? "", min: dollars(saved?.minMicros), max: dollars(saved?.maxMicros) });
type TypedMeter = ReturnType<typeof typedMeter>;

/** The meters of single steps with one of them changed, or taken out. */
function metersWith(meters: WorkflowMeters | null, step: PricedStep, meter: WorkflowMeter | null): WorkflowMeters | null {
	const { [step]: _was, ...rest } = meters ?? {};
	const next = meter ? { ...rest, [step]: meter } : rest;
	return Object.keys(next).length > 0 ? next : null;
}

/** The meter something has of its own. */
const ownMeter = (view: PaidAdminView, of: Metered) => (of === "run" ? view.runMeter : view.meters?.[of]) ?? null;
/** The setting that keeps it, with that one changed or taken out. `now`: the page as it was just read. */
const ownMeterSetting = (now: PaidAdminView, of: Metered, meter: WorkflowMeter | null) => (of === "run" ? { workflowPaidRunMeter: meter } : { workflowPaidMeters: metersWith(now.meters, of, meter) });

/** One meter: of something alone, or of everything that has none of its own (`of` null). `close`: of one that is only being added, with whether it was saved. */
function MeterForm({
	of,
	view,
	actions,
	removing,
	remove,
	close,
}: {
	of: Metered | null;
	view: PaidAdminView;
	actions: PaidActions;
	removing: boolean;
	remove: (of: Metered | null) => void;
	close?: (saved: boolean) => void;
}) {
	const work = useWork();
	const busy = work.busy || removing;
	const saved = of ? ownMeter(view, of) : view.meter;
	/** What was typed and not saved yet: the whole meter, as a price's limits say nothing about another meter. */
	const [draft, setDraft] = useState<TypedMeter | null>(null);
	const shown = draft ?? typedMeter(saved);
	const type = (change: Partial<TypedMeter>) => setDraft((d) => ({ ...(d ?? typedMeter(saved)), ...change }));
	const save = (e: FormEvent) => {
		e.preventDefault();
		void work.run(async () => {
			const now = await actions.reload();
			const { id, min, max } = shown;
			const minMicros = amount(min, "Lowest price");
			const maxMicros = amount(max, "Highest price");
			if (minMicros > maxMicros) throw new Error("The lowest price is above the highest.");
			const next = parseWorkflowMeter({ id, minMicros, maxMicros });
			if (!next) throw new Error("That is not a meter id. It is 8 to 64 letters, digits, dashes and underscores.");
			await actions.save(of ? ownMeterSetting(now, of, next) : { workflowPaidMeter: next });
			setDraft(null);
			close?.(true);
			return "Saved.";
		});
	};
	return (
		<form className="flex flex-col gap-3" aria-label={of ? `The meter of “${nameOf(of)}”` : "The meter"} onSubmit={save}>
			<Field wide label="Meter id" value={shown.id} busy={busy} onChange={(id) => type({ id })} />
			<div className="grid gap-3 sm:grid-cols-2">
				<Field label="Lowest price ($)" hint="The meter's minimum price." value={shown.min} busy={busy} onChange={(min) => type({ min })} />
				<Field label="Highest price ($)" hint="The meter's maximum price." value={shown.max} busy={busy} onChange={(max) => type({ max })} />
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<button type="submit" className={of ? SECONDARY : PRIMARY} disabled={busy}>
					Save the meter
				</button>
				{saved && (
					<button
						type="button"
						className={SECONDARY}
						disabled={busy}
						onClick={() => {
							setDraft(null);
							remove(of);
						}}
					>
						Remove the meter
					</button>
				)}
				{!saved && close && (
					<button type="button" className={SECONDARY} disabled={busy} onClick={() => close(false)}>
						Do not add it
					</button>
				)}
				{work.line}
			</div>
		</form>
	);
}

/** What is charged on a meter of its own, and the choice to give something else one. */
function OwnMeters({ view, actions, removing, remove, line }: { view: PaidAdminView; actions: PaidActions; removing: boolean; remove: (of: Metered | null) => void; line: ReactNode }) {
	const id = useId();
	const [picked, setPicked] = useState("");
	/** What the form is open for that is not saved yet. */
	const [adding, setAdding] = useState<Metered | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const pick = useRef<HTMLSelectElement>(null);
	const givenUp = useRef(false);
	// The field to fill in next, once it is there; and back to where it was picked when it is not added after all.
	useEffect(() => {
		if (adding) list.current?.querySelector<HTMLInputElement>(`[data-meter="${adding}"] input`)?.focus();
		else if (givenUp.current) pick.current?.focus();
		givenUp.current = false;
	}, [adding]);
	const close = (saved: boolean) => {
		givenUp.current = !saved;
		setAdding(null);
	};
	const shown = METERED.filter((of) => ownMeter(view, of) || of === adding);
	const left = METERED.filter((of) => !shown.includes(of));
	return (
		<div className="flex flex-col gap-3 border-t border-gray-a4 pt-3">
			<h3 className="text-3 font-semibold">A meter of its own</h3>
			<p className={MUTED}>
				One meter is enough for all steps. In HighLevel an agency adds its own profit to a meter (App Reselling → Pricing → Usage-Based), and it holds for everything charged on that meter. For a step that agencies should be able to set a profit for by itself, make a second meter the same way and save it here.
			</p>
			<p className={MUTED}>
				Give “{nameOf("run")}” one too when a workflow run has a price of its own. It is charged far more often than the steps, so a daily limit on their meter would be used up by it, and an agency could not set a profit for the steps alone. Name that meter for example “Workflow run”.
			</p>
			<div ref={list} className="flex flex-col gap-3 empty:hidden">
				{shown.map((of) => {
					const runs = of === "run" ? (view.runMicros === null ? [] : [view.runMicros]) : workflowRunPrices(view.prices, view.aiSteps, of);
					return (
						<div key={of} data-meter={of} className="flex flex-col gap-2 rounded-md border border-gray-a5 p-3">
							<h4 className="text-2 font-semibold">{nameOf(of)}</h4>
							<p className={MUTED}>{runs.length === 0 ? `${of === "run" ? "A workflow run" : "This step"} has no price in step 1 yet.` : `At the ${of === "run" ? "price" : "prices"} of step 1 a ${of === "run" ? "workflow run" : "run"} costs ${range(runs)}.`}</p>
							<MeterForm of={of} view={view} actions={actions} removing={removing} remove={remove} close={of === adding ? close : undefined} />
						</div>
					);
				})}
			</div>
			{line}
			{left.length > 0 && (
				<div className="flex flex-wrap items-end gap-2">
					<div className="flex min-w-0 flex-col gap-1">
						<label htmlFor={`${id}-of`} className="text-2 font-medium">
							What gets its own meter
						</label>
						<select ref={pick} id={`${id}-of`} className={INPUT} value={left.some((of) => of === picked) ? picked : ""} disabled={removing} onChange={(e) => setPicked(e.target.value)}>
							<option value="">Pick one</option>
							{left.map((of) => (
								<option key={of} value={of}>
									{nameOf(of)}
								</option>
							))}
						</select>
					</div>
					<button
						type="button"
						className={SECONDARY}
						disabled={removing || !left.some((of) => of === picked)}
						onClick={() => {
							setAdding(picked as Metered);
							setPicked("");
						}}
					>
						Add its meter
					</button>
				</div>
			)}
		</div>
	);
}

export function Meters({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	const shared = useWork();
	const single = useWork();
	const others = workflowPriceLines(view.prices, view.aiSteps).filter((line) => !view.meters?.[line.step]);
	// Everything charged on the shared meter: the steps with none of their own and, when that has none either, the workflow run itself.
	const runs = [...new Set([...others.flatMap((line) => workflowRunPrices(view.prices, view.aiSteps, line.step)), ...(view.runMicros !== null && !view.runMeter ? [view.runMicros] : [])])].sort((a, b) => a - b);
	const remove = (of: Metered | null) =>
		void (of ? single : shared).run(
			async () => {
				if (of) {
					const now = await actions.reload();
					await actions.save(ownMeterSetting(now, of, null));
					if (now.meter) return `Removed. “${nameOf(of)}” is charged on the meter above again.`;
					return of === "run" ? "Removed. A workflow run itself is not charged without a meter." : `Removed. “${nameOf(of)}” is not offered as a paid run without a meter.`;
				}
				await actions.save({ workflowPaidMeter: null });
				return `${view.meters ? "Removed. Only a step with a meter of its own is still offered as a paid run." : "Removed. No step is offered as a paid run without a meter."}${view.runMicros !== null && !view.runMeter ? " A workflow run itself is not charged either." : ""}`;
			},
			(line) => line,
		);
	return (
		<Section title="3. The meter in HighLevel">
			<p className={MUTED}>
				First add the scopes <code className={CODE}>charges.readonly</code> and <code className={CODE}>charges.write</code> to your app (Webhooks tab, Set up). Once a meter is saved here, this site's install link asks for both, and HighLevel refuses a link that names a scope the app does not have. A live version's scopes cannot be changed: make a new version with both, and when it is live put its id in{" "}
				<code className={CODE}>GHL_APP_VERSION_ID</code> (Keys tab) before you save a meter.
			</p>
			<div className={MUTED}>
				<p>
					Then open your app in{" "}
					<a className={LINK} href={PORTAL_APPS} target="_blank" rel="noopener noreferrer">
						the developer portal
					</a>
					, go to Pricing → Billing Meters, and make a meter:
				</p>
				<ul className="mt-1.5 flex list-disc flex-col gap-1.5 pl-5">
					<li>Module type: Custom Event (API)</li>
					<li>Price type: Dynamic</li>
					<li>
						Minimum and maximum price: the least and the most that one run may cost.{runs.length > 0 ? ` At the prices of step 1 that is ${range(runs)}.` : ""} Leave room for later changes.
					</li>
					<li>Default price: any amount between the two. This site sends the price of each run itself.</li>
					<li>Pricing page URL: the address of step 2</li>
					<li>Daily usage limit: none, or the highest that HighLevel takes</li>
				</ul>
			</div>
			<p className={MUTED}>
				The price range of a live meter cannot be changed. For another range make a new meter: it gets a new id, which you paste here. HighLevel moves locations that are already installed to the new meter after 30 days, so until then keep the prices inside the old range too.
			</p>
			<MeterForm of={null} view={view} actions={actions} removing={shared.busy} remove={remove} />
			{shared.line}
			<OwnMeters view={view} actions={actions} removing={single.busy} remove={remove} line={single.line} />
		</Section>
	);
}
