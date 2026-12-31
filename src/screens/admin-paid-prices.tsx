/**
 * /admin → Paid workflow runs: what a run costs, and the meters in HighLevel it is charged on
 * (lib/site/workflow-paid.ts). The prices of the other ways a run is sold are here too (lib/site/paid-ways.ts).
 */
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { PaidAdminView } from "@/integrations/highlevel-workflows/paid-admin";
import type { PaidWayState } from "@/lib/site/paid-runs";
import { OTHER_WAYS, type PaidWay, type WayPrices } from "@/lib/site/paid-ways";
import { type MinutePriceKey, microsFromUsd, parseWorkflowMeter, priceEnds, type WorkflowMeter, type WorkflowPrice, type WorkflowPriceKey, type WorkflowPrices, workflowUsd } from "@/lib/site/workflow-paid";
import { PRICED_STEPS, type PricedStep, type WorkflowMeters, wholeRunParts, wholeRunPrice, workflowPriceLines, workflowRunPrices } from "@/lib/site/workflow-price-table";
import { amount, dollars, Field, type PaidActions, range, Section, useWork, when } from "@/src/screens/admin-paid-parts";
import { CODE, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const PORTAL_APPS = "https://marketplace.gohighlevel.com/apps";

// ── 1. Prices ───────────────────────────────────────────────────────────────

const WITH_MACHINE = "Added to the machine's price, and offered only when that is set too.";

/** `byMinute`: what a minute is of, for the prices that can be set by it. */
const PRICE_FIELDS: ReadonlyArray<{ key: Exclude<WorkflowPriceKey, MinutePriceKey>; label: string; hint?: string; byMinute?: undefined } | { key: MinutePriceKey; label: string; hint?: string; byMinute: string }> = [
	{ key: "render", label: "Render a template", byMinute: "Of the finished video. An image has no length, so it costs the lowest price." },
	{ key: "transcribe", label: "Add a source and transcribe it", hint: "A recording of up to 2 hours.", byMinute: "Of the recording, which can be up to 2 hours long." },
	{ key: "voice", label: "Narrate text", hint: "Up to 400 characters.", byMinute: "Of the finished audio. 400 characters, the most a step takes, are about half a minute." },
	{ key: "translateAi", label: "Translate text, for each language", hint: "Up to 5,000 characters. Written by the AI; it needs no machine." },
	{ key: "copyMachine", label: "Write a caption: the machine" },
	{ key: "copyAi", label: "Write a caption: the AI", hint: WITH_MACHINE },
	{ key: "clipsMachine", label: "Generate clip ideas: the machine", hint: "Up to 10 ideas." },
	{ key: "clipsAi", label: "Generate clip ideas: the AI", hint: WITH_MACHINE },
];

/** The runs by name; the other ways sell them whole, on this site's machine and with its AI. */
export const RUNS: Record<PricedStep, { name: string; unit?: string }> = {
	render: { name: "Render a template" },
	transcribe: { name: "Transcribe a source" },
	voice: { name: "Narrate text" },
	copy: { name: "Write a caption" },
	clips: { name: "Generate clip ideas" },
	translate: { name: "Translate text", unit: "For each language." },
};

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

/** One price: an amount for each run or, where a run has a length, for each minute. */
function PriceField({ field: { label, hint, byMinute }, typed, busy, onChange }: { field: (typeof PRICE_FIELDS)[number]; typed: TypedPrice; busy: boolean; onChange: (change: Partial<TypedPrice>) => void }) {
	if (!byMinute) return <Field label={label} hint={hint} value={typed.amount} busy={busy} onChange={(value) => onChange({ amount: value })} />;
	const per = (
		<select className={`${INPUT} w-40`} aria-label={`${label}: what the price is for`} value={typed.byMinute ? "minute" : "run"} disabled={busy} onChange={(e) => onChange({ byMinute: e.target.value === "minute" })}>
			<option value="run">for each run</option>
			<option value="minute">for each minute</option>
		</select>
	);
	return (
		<div className="flex flex-col gap-2">
			<Field label={label} hint={typed.byMinute ? byMinute : hint} value={typed.amount} busy={busy} onChange={(value) => onChange({ amount: value })} after={per} />
			{typed.byMinute && (
				<fieldset className="flex min-w-0 flex-wrap gap-3 pl-3" aria-label={label}>
					<Field label="Lowest for a run ($)" value={typed.least} busy={busy} onChange={(least) => onChange({ least })} />
					<Field label="Highest for a run ($)" value={typed.most} busy={busy} onChange={(most) => onChange({ most })} />
				</fieldset>
			)}
		</div>
	);
}

export function Prices({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	const { prices } = view;
	const { busy, run, line } = useWork();
	/** The prices that were changed and not saved yet, each whole: its parts mean something only together. */
	const [draft, setDraft] = useState<Partial<Record<WorkflowPriceKey, TypedPrice>>>({});
	const [wayDraft, setWayDraft] = useState<WayDraft>({});
	const shown = (key: WorkflowPriceKey) => draft[key] ?? typedPrice(prices?.[key]);
	const runs = workflowRunPrices(prices);
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			// Only the prices that were changed are laid over those saved by now: another page may have changed the others since this one was read.
			const now = await actions.reload();
			const next: Partial<Record<WorkflowPriceKey, WorkflowPrice>> = { ...now.prices };
			for (const { key, label } of PRICE_FIELDS) {
				const typed = draft[key];
				if (!typed) continue;
				const price = priceFrom(typed, label);
				if (price === undefined) delete next[key];
				else next[key] = price;
			}
			await actions.save({ workflowPaidPrices: Object.keys(next).length > 0 ? (next as WorkflowPrices) : null, workflowPaidWays: waysWith(wayDraft, now.ways) });
			setDraft({});
			setWayDraft({});
			return "Saved.";
		});
	};
	return (
		<Section title="1. Prices">
			<p className={MUTED}>
				In dollars, for one finished run, up to the limit under a field. A field left empty is not offered. A run that fails or finds nothing is free, but its machine and AI still cost this site money, so leave room for those in the prices.
			</p>
			<p className={MUTED}>
				{new Intl.ListFormat("en").format(PRICE_FIELDS.filter((f) => f.byMinute).map((f) => f.label))} can have a price for each minute instead: not of the time a machine works, but of the video, audio or recording. Every second counts, up to a whole cent, and a run never costs less than its lowest price or more than its highest. Until it has finished, its highest price counts toward the agency's monthly limit.
			</p>
			<form className="flex flex-col gap-3" onSubmit={save}>
				<div className="grid gap-3 sm:grid-cols-2">
					{PRICE_FIELDS.map((field) => (
						<PriceField key={field.key} field={field} typed={shown(field.key)} busy={busy} onChange={(change) => setDraft((d) => ({ ...d, [field.key]: { ...(d[field.key] ?? typedPrice(prices?.[field.key])), ...change } }))} />
					))}
				</div>
				{OTHER_WAYS.map((way) => (
					<OtherWay
						key={way.id}
						way={way}
						view={view}
						actions={actions}
						typed={Object.fromEntries(PRICE_FIELDS.map(({ key }) => [key, shown(key).byMinute ? null : microsFromUsd(shown(key).amount)]).filter(([, micros]) => micros !== null))}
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
					{prices?.translateAi ? " (a translation: for each language)" : ""}.
				</p>
			)}
		</Section>
	);
}

/** What of this site's a whole run needs, in words. */
function wholeSiteParts(step: PricedStep): string {
	const { machine, ai } = wholeRunParts(step);
	return [machine && "machines", ai && "AI"].filter(Boolean).join(" and ");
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
	typed,
	draft,
	busy,
	onChange,
}: {
	way: PaidWay;
	view: PaidAdminView;
	actions: PaidActions;
	/** HighLevel's prices for a whole run, as the fields above show them now. */
	typed: WorkflowPrices;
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
			{way.runs
				.filter((step) => shop?.runs[step]?.not === "house")
				.map((step) => (
					<p key={step} className="text-2 text-amber-12">
						“{RUNS[step].name}” is not sold over {way.label} right now: it needs this site's {wholeSiteParts(step)}, and nothing that works is connected for that. Set it up in step 4.
					</p>
				))}
			{shop?.state && <TooManyLost way={way} state={shop.state} busy={opening.busy} open={open} />}
			{opening.line}
			{way.runs.map((step) => {
				const { name, unit } = RUNS[step];
				const changed = draft[draftKey(way, step)];
				const own = saved?.[step];
				const same = wholeRunPrice(step, typed);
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

/** One meter: of a step alone, or of every step that has none of its own (`step` null). `close`: of one that is only being added, with whether it was saved. */
function MeterForm({
	step,
	view,
	actions,
	removing,
	remove,
	close,
}: {
	step: PricedStep | null;
	view: PaidAdminView;
	actions: PaidActions;
	removing: boolean;
	remove: (step: PricedStep | null) => void;
	close?: (saved: boolean) => void;
}) {
	const work = useWork();
	const busy = work.busy || removing;
	const saved = (step ? view.meters?.[step] : view.meter) ?? null;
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
			await actions.save(step ? { workflowPaidMeters: metersWith(now.meters, step, next) } : { workflowPaidMeter: next });
			setDraft(null);
			close?.(true);
			return "Saved.";
		});
	};
	return (
		<form className="flex flex-col gap-3" aria-label={step ? `The meter of “${RUNS[step].name}”` : "The meter"} onSubmit={save}>
			<Field wide label="Meter id" value={shown.id} busy={busy} onChange={(id) => type({ id })} />
			<div className="grid gap-3 sm:grid-cols-2">
				<Field label="Lowest price ($)" hint="The meter's minimum price." value={shown.min} busy={busy} onChange={(min) => type({ min })} />
				<Field label="Highest price ($)" hint="The meter's maximum price." value={shown.max} busy={busy} onChange={(max) => type({ max })} />
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<button type="submit" className={step ? SECONDARY : PRIMARY} disabled={busy}>
					Save the meter
				</button>
				{saved && (
					<button
						type="button"
						className={SECONDARY}
						disabled={busy}
						onClick={() => {
							setDraft(null);
							remove(step);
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

/** Steps that are charged on a meter of their own, and the choice to give another step one. */
function StepMeters({ view, actions, removing, remove, line }: { view: PaidAdminView; actions: PaidActions; removing: boolean; remove: (step: PricedStep | null) => void; line: ReactNode }) {
	const id = useId();
	const [picked, setPicked] = useState("");
	/** The step whose form is open and not saved yet. */
	const [adding, setAdding] = useState<PricedStep | null>(null);
	const list = useRef<HTMLDivElement>(null);
	const pick = useRef<HTMLSelectElement>(null);
	const givenUp = useRef(false);
	// The field to fill in next, once it is there; and back to where the step was picked when it is not added after all.
	useEffect(() => {
		if (adding) list.current?.querySelector<HTMLInputElement>(`[data-step="${adding}"] input`)?.focus();
		else if (givenUp.current) pick.current?.focus();
		givenUp.current = false;
	}, [adding]);
	const close = (saved: boolean) => {
		givenUp.current = !saved;
		setAdding(null);
	};
	const shown = PRICED_STEPS.filter((step) => view.meters?.[step] || step === adding);
	const left = PRICED_STEPS.filter((step) => !shown.includes(step));
	return (
		<div className="flex flex-col gap-3 border-t border-gray-a4 pt-3">
			<h3 className="text-3 font-semibold">A meter for one step</h3>
			<p className={MUTED}>
				One meter is enough for all steps. In HighLevel an agency adds its own profit to a meter (App Reselling → Pricing → Usage-Based), and it holds for every step charged on that meter. For a step that agencies should be able to set a profit for by itself, make a second meter the same way and save it here.
			</p>
			<div ref={list} className="flex flex-col gap-3 empty:hidden">
				{shown.map((step) => {
					const runs = workflowRunPrices(view.prices, step);
					return (
						<div key={step} data-step={step} className="flex flex-col gap-2 rounded-md border border-gray-a5 p-3">
							<h4 className="text-2 font-semibold">{RUNS[step].name}</h4>
							<p className={MUTED}>{runs.length > 0 ? `At the prices of step 1 a run costs ${range(runs)}.` : "This step has no price in step 1 yet."}</p>
							<MeterForm step={step} view={view} actions={actions} removing={removing} remove={remove} close={step === adding ? close : undefined} />
						</div>
					);
				})}
			</div>
			{line}
			{left.length > 0 && (
				<div className="flex flex-wrap items-end gap-2">
					<div className="flex min-w-0 flex-col gap-1">
						<label htmlFor={`${id}-step`} className="text-2 font-medium">
							Give a step its own meter
						</label>
						<select ref={pick} id={`${id}-step`} className={INPUT} value={left.some((step) => step === picked) ? picked : ""} disabled={removing} onChange={(e) => setPicked(e.target.value)}>
							<option value="">Pick a step</option>
							{left.map((step) => (
								<option key={step} value={step}>
									{RUNS[step].name}
								</option>
							))}
						</select>
					</div>
					<button
						type="button"
						className={SECONDARY}
						disabled={removing || !left.some((step) => step === picked)}
						onClick={() => {
							setAdding(picked as PricedStep);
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
	const others = workflowPriceLines(view.prices).filter((line) => !view.meters?.[line.step]);
	const runs = [...new Set(others.flatMap((line) => workflowRunPrices(view.prices, line.step)))].sort((a, b) => a - b);
	const remove = (step: PricedStep | null) =>
		void (step ? single : shared).run(
			async () => {
				if (step) {
					const now = await actions.reload();
					await actions.save({ workflowPaidMeters: metersWith(now.meters, step, null) });
					return now.meter ? `Removed. “${RUNS[step].name}” is charged on the meter above again.` : `Removed. “${RUNS[step].name}” is not offered as a paid run without a meter.`;
				}
				await actions.save({ workflowPaidMeter: null });
				return view.meters ? "Removed. Only a step with a meter of its own is still offered as a paid run." : "Removed. No step is offered as a paid run without a meter.";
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
					<li>Daily usage limit: 0, which means none</li>
				</ul>
			</div>
			<p className={MUTED}>
				The price range of a live meter cannot be changed. For another range make a new meter: it gets a new id, which you paste here. HighLevel moves locations that are already installed to the new meter after 30 days, so until then keep the prices inside the old range too.
			</p>
			<MeterForm step={null} view={view} actions={actions} removing={shared.busy} remove={remove} />
			{shared.line}
			<StepMeters view={view} actions={actions} removing={single.busy} remove={remove} line={single.line} />
		</Section>
	);
}
