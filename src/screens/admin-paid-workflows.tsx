/**
 * /admin → Paid workflow runs. In English, like Site AI: HighLevel workflow steps on this site's own
 * machines and AI, for a price that HighLevel charges (integrations/highlevel-workflows/paid.ts). What
 * sets them up, in the order it has to be done, the switch, and the runs with their charges. The same runs
 * can be sold in other ways too, each for its own price (lib/site/paid-ways.ts).
 */
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type { BackendView } from "@/integrations/highlevel-workflows/backend-store";
import type { PaidAdminView, PaidChargeView, PaidMissing } from "@/integrations/highlevel-workflows/paid-admin";
import { COMPUTE_PROVIDER_INFO } from "@/lib/compute/providers";
import { OWN_KEY_PROVIDERS } from "@/lib/llm/own-keys/providers";
import type { OwnKeyModel } from "@/lib/llm/own-keys/uses";
import type { PaidWayState } from "@/lib/site/paid-runs";
import { HIGHLEVEL_WAY, OTHER_WAYS, PAID_WAYS, type PaidWay, type WayPrices, wayPrice } from "@/lib/site/paid-ways";
import { publicSite } from "@/lib/site/public-site";
import type { SiteSettings } from "@/lib/site/settings";
import { microsFromUsd, parseWorkflowMeter, WORKFLOW_PRICE_MAX_MICROS, type WorkflowPriceKey, type WorkflowPrices, workflowUsd } from "@/lib/site/workflow-paid";
import { type PricedStep, wholeRunParts, wholeRunPrice, workflowPriceLines, workflowRunPrices } from "@/lib/site/workflow-price-table";
import { Copy } from "@/src/screens/admin-webhooks";
import { CARD, CODE, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const ROUTE = "/api/highlevel-workflows/paid-admin";
const PORTAL_APPS = "https://marketplace.gohighlevel.com/apps";

/** What the page does; a failed one throws the error to show. */
export interface PaidActions {
	/** Site settings: the switch, the prices, those of the other ways, the meter, the unpaid limit. */
	save: (settings: Partial<Pick<SiteSettings, "workflowPaid" | "workflowPaidMeter" | "workflowPaidPrices" | "workflowPaidWays" | "workflowPaidUnpaidMicros">>) => Promise<void>;
	/** One of this site's connections, its model or its sizes, one run's charge, or a way that is to sell again: a PUT of the page's own route. */
	change: (body: Record<string, unknown>) => Promise<PaidAdminView>;
	/** The models an AI key can use. */
	models: (provider: string) => Promise<OwnKeyModel[]>;
	reload: () => Promise<PaidAdminView>;
}

/** Thrown for a change that went through when the page could not be read again after it. */
class NotReadAgain extends Error {
	constructor() {
		super("That went through, but this page could not be read again. Reload it to see how things are now.");
	}
}

/** GET, or PUT when there is a body. */
async function ask<T>(url: string, body?: unknown): Promise<T> {
	const res = await fetch(url, {
		credentials: "same-origin",
		cache: "no-store",
		...(body ? { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
	});
	const data = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(data.error ?? `The site answered ${res.status}.`);
	return data;
}

/**
 * What gets the focus when some work is done, because what was pressed may be gone: found in the page as it is
 * then. `line` says what came of the work.
 */
type FocusNext = (line: HTMLElement | null) => HTMLElement | null | undefined;
type Run = (work: () => Promise<string>, focusNext?: FocusNext) => Promise<void>;

/** One thing at a time for a part of the page, and what came of it, said beside what was pressed. */
function useWork(): { busy: boolean; run: Run; line: ReactNode; text: string } {
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<{ bad: boolean; text: string } | null>(null);
	const said = useRef<HTMLParagraphElement>(null);
	const next = useRef<FocusNext | undefined>(undefined);
	const run = useCallback<Run>(async (work, focusNext) => {
		setBusy(true);
		setStatus(null);
		try {
			setStatus({ bad: false, text: await work() });
		} catch (e) {
			setStatus({ bad: !(e instanceof NotReadAgain), text: e instanceof Error ? e.message : "That did not work." });
		} finally {
			next.current = focusNext;
			setBusy(false);
		}
	}, []);
	useEffect(() => {
		if (status) next.current?.(said.current)?.focus();
	}, [status]);
	const line = status?.text ? (
		<p ref={said} tabIndex={-1} role={status.bad ? "alert" : "status"} className={status.bad ? "text-2 text-red-11" : MUTED}>
			{status.text}
		</p>
	) : null;
	return { busy, run, line, text: status?.text ?? "" };
}

export function PaidWorkflowsSection() {
	const [view, setView] = useState<PaidAdminView | null>(null);
	const { run, line } = useWork();
	const load = useCallback(async () => {
		const now = await ask<PaidAdminView>(ROUTE);
		setView(now);
		return now;
	}, []);
	useEffect(
		() =>
			void run(async () => {
				await load();
				return "";
			}),
		[load, run],
	);
	if (!view) return <div className="mt-6">{line || <p className={MUTED}>Loading…</p>}</div>;
	return (
		<PaidWorkflows
			view={view}
			actions={{
				save: async (settings) => {
					const { settings: now } = await ask<{ settings: SiteSettings }>("/api/site/settings", settings);
					setView((v) => v && { ...v, on: now.workflowPaid, meter: now.workflowPaidMeter, prices: now.workflowPaidPrices, ways: now.workflowPaidWays, unpaidMicros: now.workflowPaidUnpaidMicros });
					await load().catch(() => {
						throw new NotReadAgain();
					});
				},
				change: async (body) => {
					const now = await ask<PaidAdminView | { unread: true }>(ROUTE, body).catch(async (e) => {
						// Something may have changed all the same: a Clore connection that is being closed, or what HighLevel now says of a charge.
						await load().catch(() => undefined);
						throw e;
					});
					if ("unread" in now) throw new NotReadAgain();
					setView(now);
					return now;
				},
				models: async (provider) => (await ask<{ models: OwnKeyModel[] }>(`${ROUTE}?models=${provider}`)).models,
				reload: load,
			}}
		/>
	);
}

/** The whole page, from what the route answered. */
export function PaidWorkflows({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	const house = (provider: string) => view.house.find((b) => b.provider === provider);
	/** As HighLevel's steps and the agency's card say it (options.ts, siteName). */
	const { name: site } = publicSite();
	return (
		<div className="mt-6 flex flex-col gap-6" data-testid="admin-paid-workflows">
			<State view={view} />
			<Prices view={view} actions={actions} />
			<Section title="2. The price page">
				<p className="flex flex-wrap items-center gap-2 text-2">
					<code className={`${CODE} min-w-0 break-all`}>{view.pricesUrl}</code>
					<Copy text={view.pricesUrl} label="Copy the address" />
					<a className={LINK} href={view.pricesUrl} target="_blank" rel="noopener noreferrer">
						Open it
					</a>
				</p>
				<p className={MUTED}>HighLevel asks for this address when the meter is made. It must open for anyone.</p>
				<p className={MUTED}>
					{view.on
						? "It shows the prices of step 1."
						: "Paid runs are turned off, so it says that this site does not offer them. Turn them on in step 6 before you give HighLevel the address, and it shows the prices of step 1. Without a meter no step can run or be charged yet."}
				</p>
			</Section>
			<Meter meter={view.meter} prices={view.prices} actions={actions} />
			<Section title="4. This site's machines and AI">
				<Clore row={house("clore")} usdPerDay={view.cloreUsdPerDay} actions={actions} />
				<HuggingFace row={house("huggingface")} actions={actions} />
				<SiteAi rows={view.house.filter((b) => OWN_KEY_PROVIDERS.some((p) => p.id === b.provider))} actions={actions} />
			</Section>
			<Section title={`5. Locations that already have ${site}`}>
				<p className={MUTED}>
					A location that installed {site} before the meter was saved must reinstall it to allow charges. Until then a paid step there takes the Limit reached branch and says so. Reinstalling removes the keys and triggers saved for that location's workflows, so note them first. Uninstalling for the whole agency also turns paid runs off and removes the agency's own keys and machines; the monthly limit is kept.
				</p>
			</Section>
			<Switch view={view} actions={actions} />
			<Section title="7. Test it">
				<ol className={`flex list-decimal flex-col gap-1.5 pl-5 ${MUTED}`}>
					<li>Take a location of your own. The wallet HighLevel bills for it needs funds.</li>
					<li>Open {site}'s settings there as an admin of its agency. Under “HighLevel workflows”, in “Paid runs”, turn them on with a small monthly limit.</li>
					<li>Run a workflow with one step, for example Narrate text, with “{site}'s machines (paid)” chosen under Where it runs.</li>
					<li>When it has finished, its charge is in the list at the end of this page. Press Cancel this charge to give the money back.</li>
				</ol>
			</Section>
			<Charges charges={view.charges} actions={actions} />
		</div>
	);
}

function Section({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className={`${CARD} flex flex-col gap-3`}>
			<h2 className="text-4 font-semibold">{title}</h2>
			{children}
		</section>
	);
}

/** One field that is typed into, with its label and what it does. */
function Field({ label, hint, warn, value, busy, onChange, wide }: { label: string; hint?: string; warn?: boolean; value: string; busy: boolean; onChange: (value: string) => void; wide?: boolean }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-2 font-medium">
				{label}
			</label>
			<input
				id={id}
				className={wide ? INPUT : `${INPUT} w-32`}
				inputMode={wide ? undefined : "decimal"}
				autoComplete="off"
				spellCheck={false}
				aria-describedby={hint ? `${id}-hint` : undefined}
				value={value}
				disabled={busy}
				onChange={(e) => onChange(e.target.value)}
			/>
			{hint && (
				<p id={`${id}-hint`} className={warn ? "text-2 text-amber-12" : MUTED}>
					{hint}
				</p>
			)}
		</div>
	);
}

/** A key is typed here and never shown again. */
function KeyField({ label, page, value, busy, onChange }: { label: string; page: string; value: string; busy: boolean; onChange: (value: string) => void }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1">
			<div className="flex flex-wrap items-baseline justify-between gap-2">
				<label htmlFor={id} className="text-2 font-medium">
					{label}
				</label>
				<a className={`text-2 ${LINK}`} href={page} target="_blank" rel="noopener noreferrer">
					Make one
				</a>
			</div>
			<input id={id} type="password" autoComplete="off" spellCheck={false} className={INPUT} value={value} disabled={busy} onChange={(e) => onChange(e.target.value)} />
		</div>
	);
}

/** What was typed, as millionths of a dollar. */
function amount(typed: string, label: string, max = WORKFLOW_PRICE_MAX_MICROS): number {
	const micros = microsFromUsd(typed);
	if (micros === null || micros > max) throw new Error(`“${label}” needs an amount in dollars above 0 and at most ${workflowUsd(max)}, for example 0.10.`);
	return micros;
}

/** A saved amount as a field shows it: "0.10". */
const dollars = (micros: number | undefined) => (micros === undefined ? "" : workflowUsd(micros).replace(/[$,]/g, ""));

/** "$0.05", or "$0.05 to $0.60". Lowest first. */
const range = (micros: readonly number[]) => [...new Set([micros[0], micros[micros.length - 1]])].map(workflowUsd).join(" to ");

const when = (iso: string) => new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" });

const LABEL: Record<string, string> = { clore: "Clore", huggingface: "Hugging Face", ...Object.fromEntries(OWN_KEY_PROVIDERS.map((p) => [p.id, p.label])) };

// ── What does not work, and what is missing ─────────────────────────────────

function Broken({ row }: { row: BackendView }) {
	const label = LABEL[row.provider];
	if (row.details.closing) {
		return (
			<p className="text-2 text-amber-12">
				{label} is turned off, but it has not confirmed yet that every machine rented with it is cancelled. This site asks again every few minutes, and the connection is removed once they are gone. Until then they may still be billed: check your {label} account.
			</p>
		);
	}
	return (
		<div className="text-2">
			<p className="text-red-11">
				The {label} key saved here does not work any more, so no paid run uses it. Paste one that works in step 4.
			</p>
			{row.message && <p className="text-gray-11">{row.message}</p>}
		</div>
	);
}

const MISSING: Record<PaidMissing, ReactNode> = {
	database: "The database has no tables for paid runs yet. Open the Database tab, press Check database, then Update database.",
	secret: (
		<>
			<code className={CODE}>GHL_WORKFLOW_ACTION_SECRET</code> is not set, so this site refuses every call of a HighLevel workflow. The Webhooks tab says how to make it.
		</>
	),
	app: (
		<>
			<code className={CODE}>GHL_CLIENT_ID</code> is not set, so this site has no HighLevel app to charge through. Add it in the Keys tab.
		</>
	),
	prices: "No step has a price it can be offered at. Set the prices in step 1.",
	meter: "There is no meter to charge on. Make it in HighLevel and save its id in step 3.",
	address: (
		<>
			This site has no public https address that its machines could call. Fill in Address in the Site tab, or set <code className={CODE}>PUBLIC_APP_URL</code> in the Keys tab. Until then no machine can be connected or used.
		</>
	),
	workerSecret: (
		<>
			<code className={CODE}>WORKER_TOKEN_SECRET</code> is not set, so no machine can sign in to this site. Add it in the Keys tab: any long random string, different from <code className={CODE}>GHL_SHARED_SECRET</code>. Until then no machine can be connected or used.
		</>
	),
	machine: "This site has no machine to run the steps on. Connect Clore or Hugging Face in step 4. Without one only Translate text can be a paid run, with this site's AI.",
};

function State({ view }: { view: PaidAdminView }) {
	const { on, missing, prices, meter } = view;
	const runs = workflowRunPrices(prices);
	const refused = meter ? runs.filter((micros) => micros < meter.minMicros || micros > meter.maxMicros) : [];
	const aiPriced = workflowPriceLines(prices).some((line) => line.ai !== null) || OTHER_WAYS.some((way) => way.runs.some((step) => wholeRunParts(step).ai && wayPrice(way.id, step, view) !== null));
	const aiReady = view.house.some((b) => b.status !== "needs_reconnect" && !!b.details.model);
	return (
		<Section title="Paid workflow runs">
			<p className="text-2">
				HighLevel workflow steps can run on this site's own machines and AI for a price that HighLevel charges to the wallet it bills for the location. It is off until everything below is set and an agency turns it on.
			</p>
			{OTHER_WAYS.length > 0 && <p className={MUTED}>Runs can also be sold over {new Intl.ListFormat("en").format(OTHER_WAYS.map((way) => way.label))}, for the same price or for one of their own. That is set in step 1 too.</p>}
			{view.house
				.filter((b) => b.status === "needs_reconnect")
				.map((b) => (
					<Broken key={b.provider} row={b} />
				))}
			<p className="text-2 font-medium">
				{on ? "Paid runs are turned on" : "Paid runs are turned off"}
				{missing.length > 0 ? ". Still missing:" : on ? ", and nothing is missing." : ". Nothing is missing: turn them on in step 6."}
			</p>
			{missing.length > 0 && (
				<ul className="flex list-disc flex-col gap-1.5 pl-5 text-2" data-testid="paid-missing">
					{missing.map((what) => (
						<li key={what}>{MISSING[what]}</li>
					))}
				</ul>
			)}
			{aiPriced && !aiReady && <p className="text-2 text-amber-12">There is a price for this site's AI, but no AI key that works with a model picked, so the AI is not offered. Set that in step 4.</p>}
			{meter && refused.length > 0 && (
				<p className="text-2 text-amber-12">
					A run can cost {range(refused)}, but the meter takes {range([meter.minMicros, meter.maxMicros])}. Such a run is refused. Change the price in step 1 or the meter in step 3.
				</p>
			)}
			{view.dearestMicros > view.unpaidMicros && (
				<p className="text-2 text-amber-12">
					A run can cost {workflowUsd(view.dearestMicros)}
					{runs.includes(view.dearestMicros) ? "" : " (a translation into every language)"}, but one agency may have only {workflowUsd(view.unpaidMicros)} started and not paid. Such a run is always refused. Raise that limit in step 6 or lower the price in step 1.
				</p>
			)}
			{view.machinesCapped && (
				<p className="text-2 text-amber-12">
					This site's machines have reached their monthly cap, so a step that needs one takes the Limit reached branch. They run again next month, or when you raise the cap in step 4.
				</p>
			)}
		</Section>
	);
}

// ── 1. Prices ───────────────────────────────────────────────────────────────

const WITH_MACHINE = "Added to the machine's price, and offered only when that is set too.";

const PRICE_FIELDS: ReadonlyArray<{ key: WorkflowPriceKey; label: string; hint?: string }> = [
	{ key: "render", label: "Render a template" },
	{ key: "transcribe", label: "Add a source and transcribe it", hint: "A recording of up to 2 hours." },
	{ key: "voice", label: "Narrate text", hint: "Up to 400 characters." },
	{ key: "translateAi", label: "Translate text, for each language", hint: "Up to 5,000 characters. Written by the AI; it needs no machine." },
	{ key: "copyMachine", label: "Write a caption: the machine" },
	{ key: "copyAi", label: "Write a caption: the AI", hint: WITH_MACHINE },
	{ key: "clipsMachine", label: "Generate clip ideas: the machine", hint: "Up to 10 ideas." },
	{ key: "clipsAi", label: "Generate clip ideas: the AI", hint: WITH_MACHINE },
];

/** The runs as the other ways sell them: whole, on this site's machine and with its AI. */
const RUNS: Record<PricedStep, { name: string; unit?: string }> = {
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

function Prices({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	const { prices } = view;
	const { busy, run, line } = useWork();
	/** What was typed and not saved yet. */
	const [draft, setDraft] = useState<Partial<Record<WorkflowPriceKey, string>>>({});
	const [wayDraft, setWayDraft] = useState<WayDraft>({});
	const shown = (key: WorkflowPriceKey) => draft[key] ?? dollars(prices?.[key]);
	const runs = workflowRunPrices(prices);
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			// Only what was typed is laid over the prices as they are now: another page may have changed them since this one was read.
			const now = await actions.reload();
			const next: WorkflowPrices = { ...now.prices };
			for (const { key, label } of PRICE_FIELDS) {
				const typed = draft[key]?.trim();
				if (typed) next[key] = amount(typed, label);
				else if (typed === "") delete next[key];
			}
			await actions.save({ workflowPaidPrices: Object.keys(next).length > 0 ? next : null, workflowPaidWays: waysWith(wayDraft, now.ways) });
			setDraft({});
			setWayDraft({});
			return "Saved.";
		});
	};
	return (
		<Section title="1. Prices">
			<p className={MUTED}>
				In dollars, for one finished run: the same for a short and a long one, up to the limit under a field. A field left empty is not offered. A run that fails or finds nothing is free, but its machine and AI still cost this site money, so leave room for those in the prices.
			</p>
			<form className="flex flex-col gap-3" onSubmit={save}>
				<div className="grid gap-3 sm:grid-cols-2">
					{PRICE_FIELDS.map(({ key, label, hint }) => (
						<Field key={key} label={label} hint={hint} value={shown(key)} busy={busy} onChange={(value) => setDraft((d) => ({ ...d, [key]: value }))} />
					))}
				</div>
				{OTHER_WAYS.map((way) => (
					<OtherWay
						key={way.id}
						way={way}
						view={view}
						actions={actions}
						typed={Object.fromEntries(PRICE_FIELDS.flatMap(({ key }) => [[key, microsFromUsd(shown(key))]]).filter(([, micros]) => micros !== null))}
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
	/** HighLevel's prices as the fields above show them now. */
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
								hint={`${unit ? `${unit} ` : ""}${same === null ? "Empty: the same as HighLevel's. That has no price above yet, so type one here to sell it." : `Empty: the same as HighLevel's, ${workflowUsd(same)}.`}`}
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

// ── 3. The meter ────────────────────────────────────────────────────────────

function Meter({ meter, prices, actions }: { meter: PaidAdminView["meter"]; prices: WorkflowPrices | null; actions: PaidActions }) {
	const { busy, run, line } = useWork();
	const [draft, setDraft] = useState<{ id?: string; min?: string; max?: string }>({});
	const typedOver = (saved: PaidAdminView["meter"]) => ({ id: draft.id ?? saved?.id ?? "", min: draft.min ?? dollars(saved?.minMicros), max: draft.max ?? dollars(saved?.maxMicros) });
	const shown = typedOver(meter);
	const runs = workflowRunPrices(prices);
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			const { id, min, max } = typedOver((await actions.reload()).meter);
			const minMicros = amount(min, "Lowest price");
			const maxMicros = amount(max, "Highest price");
			if (minMicros > maxMicros) throw new Error("The lowest price is above the highest.");
			const next = parseWorkflowMeter({ id, minMicros, maxMicros });
			if (!next) throw new Error("That is not a meter id. It is 8 to 64 letters, digits, dashes and underscores.");
			await actions.save({ workflowPaidMeter: next });
			setDraft({});
			return "Saved.";
		});
	};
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
			<form className="flex flex-col gap-3" onSubmit={save}>
				<Field wide label="Meter id" value={shown.id} busy={busy} onChange={(value) => setDraft((d) => ({ ...d, id: value }))} />
				<div className="grid gap-3 sm:grid-cols-2">
					<Field label="Lowest price ($)" hint="The meter's minimum price." value={shown.min} busy={busy} onChange={(value) => setDraft((d) => ({ ...d, min: value }))} />
					<Field label="Highest price ($)" hint="The meter's maximum price." value={shown.max} busy={busy} onChange={(value) => setDraft((d) => ({ ...d, max: value }))} />
				</div>
				<div className="flex flex-wrap items-center gap-3">
					<button type="submit" className={PRIMARY} disabled={busy}>
						Save the meter
					</button>
					{meter && (
						<button
							type="button"
							className={SECONDARY}
							disabled={busy}
							onClick={() =>
								void run(
									async () => {
										await actions.save({ workflowPaidMeter: null });
										setDraft({});
										return "Removed. No step is offered as a paid run without a meter.";
									},
									(line) => line,
								)
							}
						>
							Remove the meter
						</button>
					)}
					{line}
				</div>
			</form>
		</Section>
	);
}

// ── 4. This site's machines and AI ──────────────────────────────────────────

/** Which key is saved, whose it is, and whether it works. */
function Saved({ row }: { row: BackendView }) {
	const label = LABEL[row.provider];
	const state = row.details.closing
		? ` ${label} is turned off, and the key is removed once its machines are cancelled. Paste a key to turn it on again.`
		: row.status === "needs_reconnect"
			? " It does not work any more."
			: row.status === "unchecked"
				? ` ${label} could not check it, so the first run will show whether it works.`
				: "";
	return (
		<p className="text-2">
			{row.hint ? `A key ending in ${row.hint.replace("…", "")} is saved` : "A key is saved"}
			{row.accountName ? ` (${row.accountName})` : ""}.{state}
		</p>
	);
}

function Clore({ row, usdPerDay, actions }: { row: BackendView | undefined; usdPerDay: number; actions: PaidActions }) {
	const { busy, run, line } = useWork();
	const [key, setKey] = useState("");
	const [draft, setDraft] = useState<{ keep?: string; max?: string; cap?: string }>({});
	const d = row?.details ?? {};
	const typedOver = (saved: Record<string, string>) => ({ keep: draft.keep ?? saved.keep ?? "0", max: draft.max ?? saved.max ?? "2", cap: draft.cap ?? saved.cap ?? "" });
	const shown = typedOver(d);
	// While its machines are being cancelled it takes no new sizes, only a key that turns it on again.
	const connected = !!row && !d.closing;
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			const apiKey = key.trim();
			const saved = (await actions.reload()).house.find((b) => b.provider === "clore");
			// All three as they are on the page. An empty cap is none.
			const sizes = typedOver(saved?.details ?? {});
			await actions.change(apiKey ? { backend: { provider: "clore", values: { ...sizes, apiKey } } } : { pool: { provider: "clore", values: sizes } });
			setKey("");
			setDraft({});
			return "Saved.";
		});
	};
	return (
		<form className="flex flex-col gap-3 border-t border-gray-a4 pt-3" aria-label="Clore" onSubmit={save}>
			<h3 className="text-3 font-semibold">Machines: Clore</h3>
			<p className={MUTED}>
				Rents a machine with a graphics card in your Clore account when a paid run waits, for at most ${usdPerDay} a day, and gives it back after 30 minutes without work. A machine can take an hour or two to start. A run that has waited 3 hours for one fails, and nothing is charged.
			</p>
			{row && <Saved row={row} />}
			{connected && d.spendUsd && <p className="text-2">Rented this month: about ${d.spendUsd}.</p>}
			{connected &&
				[d.note, d.otherAccountNote, d.rentError, d.cancelError]
					.filter((x): x is string => !!x)
					.map((x) => (
						<p key={x} className="text-2 text-amber-12">
							{x}
						</p>
					))}
			<KeyField label={connected ? "Another key (leave empty to keep the one saved)" : "Clore API key"} page={COMPUTE_PROVIDER_INFO.clore.keyPage} value={key} busy={busy} onChange={setKey} />
			<div className="grid gap-3 sm:grid-cols-2">
				<Field
					label="Keep ready"
					hint="Above 0, that many machines are rented and billed all the time while paid runs are turned on, also when nothing runs."
					warn={Number(shown.keep) > 0}
					value={shown.keep}
					busy={busy}
					onChange={(keep) => setDraft((x) => ({ ...x, keep }))}
				/>
				<Field label="At most" hint="How many may be rented at the same time, from 1 to 10. An account's runs go one after the other on one machine: another is rented only while a second account's run waits." value={shown.max} busy={busy} onChange={(max) => setDraft((x) => ({ ...x, max }))} />
				<Field
					label="Monthly cap ($)"
					hint="Empty: none. When this month's rent reaches it, runs that wait fail and each machine is cancelled once it runs no job, until next month or a higher cap."
					value={shown.cap}
					busy={busy}
					onChange={(cap) => setDraft((x) => ({ ...x, cap }))}
				/>
			</div>
			<div className="flex flex-wrap items-center gap-3">
				<button type="submit" className={PRIMARY} disabled={busy || (!connected && !key.trim())}>
					{connected && !key.trim() ? "Save" : "Check and save"}
				</button>
				{connected && <Remove provider="clore" busy={busy} run={run} actions={actions} />}
				{line}
			</div>
			{connected && <p className={MUTED}>Removing the key also cancels every machine rented for paid runs.</p>}
		</form>
	);
}

function HuggingFace({ row, actions }: { row: BackendView | undefined; actions: PaidActions }) {
	const { busy, run, line } = useWork();
	const [token, setToken] = useState("");
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			await actions.change({ backend: { provider: "huggingface", values: { token: token.trim() } } });
			setToken("");
			return "Saved. The Space takes a few minutes to start.";
		});
	};
	return (
		<form className="flex flex-col gap-3 border-t border-gray-a4 pt-3" aria-label="Hugging Face" onSubmit={save}>
			<h3 className="text-3 font-semibold">Machines: Hugging Face</h3>
			<p className={MUTED}>
				Makes a private copy of the worker Space in the token's account, on Hugging Face's free machine (CPU Basic). Hugging Face allows that for PRO and team accounts only, and the token needs write access. It is used when Clore is not connected or has reached its monthly cap.
			</p>
			<p className="text-2 text-amber-12">That machine is slow and has no graphics card. A step with a cloned voice cannot run on it.</p>
			{row && <Saved row={row} />}
			{row?.details.space && (
				<p className="text-2">
					Its Space:{" "}
					<a className={LINK} href={`https://huggingface.co/spaces/${row.details.space}`} target="_blank" rel="noopener noreferrer">
						{row.details.space}
					</a>
				</p>
			)}
			<KeyField label={row ? "Replace the token with" : "Hugging Face access token"} page={COMPUTE_PROVIDER_INFO.huggingface.keyPage} value={token} busy={busy} onChange={setToken} />
			<div className="flex flex-wrap items-center gap-3">
				<button type="submit" className={PRIMARY} disabled={busy || !token.trim()}>
					Check and save
				</button>
				{row && <Remove provider="huggingface" busy={busy} run={run} actions={actions} />}
				{line}
			</div>
		</form>
	);
}

/** `run`: of a part of the page that stays when the key is gone, since it says that it was removed. */
function Remove({ provider, busy, run, actions }: { provider: string; busy: boolean; run: Run; actions: PaidActions }) {
	return (
		<button
			type="button"
			className={SECONDARY}
			disabled={busy}
			onClick={() =>
				void run(
					async () => {
						await actions.change({ backend: { provider, values: null } });
						return "Removed.";
					},
					(line) => line,
				)
			}
		>
			Remove the {LABEL[provider]} key
		</button>
	);
}

function SiteAi({ rows, actions }: { rows: BackendView[]; actions: PaidActions }) {
	const id = useId();
	const { busy, run, line } = useWork();
	const [provider, setProvider] = useState<string>(OWN_KEY_PROVIDERS[0].id);
	const [key, setKey] = useState("");
	const page = OWN_KEY_PROVIDERS.find((p) => p.id === provider)?.keyUrl ?? "";
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			const { house } = await actions.change({ backend: { provider, values: { apiKey: key.trim() } } });
			setKey("");
			return house.find((b) => b.provider === provider)?.details.model ? "Saved." : "Saved. Now pick its model above.";
		});
	};
	return (
		<div className="flex flex-col gap-3 border-t border-gray-a4 pt-3">
			<h3 className="text-3 font-semibold">AI</h3>
			<p className={MUTED}>
				Writes captions, clip ideas and translations. Until you pick a model it is not offered. With more than one ready, Claude is used before OpenAI, and OpenAI before Gemini.
			</p>
			<p className="text-2 text-amber-12">What a model costs is this site's cost: its provider bills you for all it reads and writes. Pick one that costs less for a run than what you charge for it in step 1.</p>
			{rows.map((row) => (
				<AiKey key={row.provider} row={row} actions={actions} removing={busy} remove={run} />
			))}
			<form className="flex flex-col gap-3" aria-label="AI key" onSubmit={save}>
				<div className="flex flex-col gap-1">
					<label htmlFor={`${id}-provider`} className="text-2 font-medium">
						{rows.length > 0 ? "Add or replace a key" : "Connect a key"}
					</label>
					<select id={`${id}-provider`} className={`${INPUT} max-w-48`} value={provider} disabled={busy} onChange={(e) => setProvider(e.target.value)}>
						{OWN_KEY_PROVIDERS.map((p) => (
							<option key={p.id} value={p.id}>
								{p.label}
							</option>
						))}
					</select>
				</div>
				<KeyField label={`${LABEL[provider]} API key`} page={page} value={key} busy={busy} onChange={setKey} />
				<div className="flex flex-wrap items-center gap-3">
					<button type="submit" className={PRIMARY} disabled={busy || !key.trim()}>
						Check and save
					</button>
					{line}
				</div>
			</form>
		</div>
	);
}

/** One AI key: the model it writes with, what it used, and removing it, which `remove` runs. */
function AiKey({ row, actions, removing, remove }: { row: BackendView; actions: PaidActions; removing: boolean; remove: Run }) {
	const id = useId();
	const { busy: working, run, line } = useWork();
	const busy = working || removing;
	const [models, setModels] = useState<OwnKeyModel[] | null>(null);
	const [picked, setPicked] = useState("");
	const list = useRef<HTMLSelectElement>(null);
	const open = useRef<HTMLButtonElement>(null);
	const model = row.details.model;
	const used = row.usage;
	return (
		<div className="flex flex-col gap-2 rounded-md border border-gray-a5 p-3">
			<h4 className="text-2 font-semibold">{LABEL[row.provider]}</h4>
			<Saved row={row} />
			{model ? (
				<p className="text-2">
					Model: <code className={CODE}>{model}</code>
				</p>
			) : (
				<p className="text-2 text-amber-12">No model is picked, so no paid run uses this key.</p>
			)}
			{used && used.calls > 0 && (
				<p className={MUTED}>
					In the last 30 days: {used.atLeast ? "at least " : ""}
					{used.calls.toLocaleString("en")} questions, {used.inputTokens.toLocaleString("en")} tokens read, {used.outputTokens.toLocaleString("en")} written.
				</p>
			)}
			{models && (
				<div className="flex flex-wrap items-end gap-2">
					<div className="flex min-w-0 flex-col gap-1">
						<label htmlFor={`${id}-model`} className="text-2 font-medium">
							Model for paid runs
						</label>
						<select ref={list} id={`${id}-model`} className={INPUT} value={picked} disabled={busy} onChange={(e) => setPicked(e.target.value)}>
							<option value="">Pick one</option>
							{models.map((m) => (
								<option key={m.id} value={m.id}>
									{m.label}
								</option>
							))}
						</select>
					</div>
					<button
						type="button"
						className={PRIMARY}
						disabled={busy || !picked}
						onClick={() =>
							void run(
								async () => {
									await actions.change({ model: { provider: row.provider, model: picked } });
									setModels(null);
									return "Saved.";
								},
								() => open.current ?? list.current,
							)
						}
					>
						Use this model
					</button>
				</div>
			)}
			<div className="flex flex-wrap items-center gap-3">
				{!models && (
					<button
						ref={open}
						type="button"
						className={model ? SECONDARY : PRIMARY}
						disabled={busy}
						onClick={() =>
							void run(
								async () => {
									setModels(await actions.models(row.provider));
									setPicked("");
									return "";
								},
								() => list.current ?? open.current,
							)
						}
					>
						{model ? "Change the model" : "Pick a model"}
					</button>
				)}
				<Remove provider={row.provider} busy={busy} run={remove} actions={actions} />
				{line}
			</div>
		</div>
	);
}

// ── The switch, and the limit ───────────────────────────────────────────────

/** The largest limit a site can set (lib/site/settings.ts). */
const UNPAID_MAX_MICROS = 1e11;

function Switch({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	const { busy, run, line } = useWork();
	const [draft, setDraft] = useState<string | null>(null);
	const limit = draft ?? dollars(view.unpaidMicros);
	const label = "Most one agency may have started and not paid ($)";
	return (
		<Section title="6. Turn it on">
			<label className="flex items-start gap-2 text-2">
				<input
					type="checkbox"
					className="mt-1"
					checked={view.on}
					disabled={busy}
					onChange={(e) => {
						const on = e.target.checked;
						void run(async () => {
							await actions.save({ workflowPaid: on });
							return on ? "Paid runs are turned on." : "Paid runs are turned off.";
						});
					}}
				/>
				<span>
					<span className="font-medium">Offer paid workflow runs on this site</span>
					<span className={`block ${MUTED}`}>
						Agencies then turn them on for their own locations, with a monthly limit, in {publicSite().name}'s settings in HighLevel. Turned off, no new paid run starts; one that has started still finishes and is charged.
					</span>
				</span>
			</label>
			<form
				className="flex flex-col gap-3"
				onSubmit={(e) => {
					e.preventDefault();
					void run(async () => {
						await actions.save({ workflowPaidUnpaidMicros: amount(limit, label, UNPAID_MAX_MICROS) });
						setDraft(null);
						return "Saved.";
					});
				}}
			>
				<Field
					label={label}
					hint="Counts runs that have not ended and charges HighLevel has not taken yet. A new run that would go above it is refused until some of them are charged."
					value={limit}
					busy={busy}
					onChange={setDraft}
				/>
				<div className="flex flex-wrap items-center gap-3">
					<button type="submit" className={SECONDARY} disabled={busy}>
						Save the limit
					</button>
					{line}
				</div>
			</form>
		</Section>
	);
}

// ── Charges ─────────────────────────────────────────────────────────────────

const STATE: Record<PaidChargeView["status"], string> = {
	held: "Not finished. Nothing is charged yet.",
	due: "Finished. To be charged in a few minutes.",
	sending: "Sent to HighLevel. It has not said yet whether it took the charge.",
	charged: "Charged",
	owed: "Not paid yet.",
	released: "Nothing is charged for this run.",
	refunded: "Charged, then given back",
};

/** The same for a run of another way, which is paid while its buyer waits for the answer. */
const OTHER_STATE: Partial<typeof STATE> = {
	sending: "Finished. Whether it was paid is not known.",
	charged: "Paid",
};

/** What cancelling does to a run of HighLevel's in each state; the others have nothing left to cancel. */
const cancelling = (site: string): Partial<Record<PaidChargeView["status"], string>> => ({
	held: "The run is stopped, its step ends as failed, and nothing is charged.",
	due: "Nothing is charged for this run.",
	sending: `If HighLevel took the charge, it gives the money back to the wallet it came from, as long as ${site} is still installed at that location. If it did not take it, nothing is charged.`,
	charged: "HighLevel gives the money back to the wallet it came from.",
	owed: `It is not tried again. If HighLevel took it after all, the money is given back, as long as ${site} is still installed at that location.`,
});

type RunAct = "cancel" | "retry" | "paid" | "unpaid";

function Charges({ charges, actions }: { charges: PaidChargeView[]; actions: PaidActions }) {
	const { busy, run, line, text } = useWork();
	const [asking, setAsking] = useState<string | null>(null);
	/** The run that was last acted on: what came of it stands in its row. */
	const [acted, setActed] = useState<string | null>(null);
	const rows = useRef<HTMLTableSectionElement>(null);
	/** The button of the run's row that was pressed, else the one it has left, else the line. */
	const rowButton =
		(id: string, what: string): FocusNext =>
		(said) => {
			const buttons = [...(rows.current?.querySelectorAll<HTMLButtonElement>(`[data-run="${id}"] button`) ?? [])];
			return buttons.find((b) => b.dataset.do === what) ?? buttons[0] ?? said;
		};
	const act = (id: string, what: RunAct, done: string) =>
		void run(async () => {
			setAsking(null);
			setActed(id);
			await actions.change({ charge: { id, do: what } });
			return done;
		}, rowButton(id, what));
	const keep = (id: string) =>
		void run(async () => {
			setAsking(null);
			return "";
		}, rowButton(id, "cancel"));
	return (
		<Section title="Charges">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className={MUTED}>
					The newest 100 paid runs, and the older ones that are still running, whose charge HighLevel has not taken yet, or of which it is not known whether they were paid, at most 1,000 of those. While a run says “Not paid yet”, no new paid run starts at its location.
				</p>
				<button
					type="button"
					className={SECONDARY}
					disabled={busy}
					onClick={() =>
						void run(async () => {
							setActed(null);
							await actions.reload();
							return "";
						})
					}
				>
					Refresh
				</button>
			</div>
			{OTHER_WAYS.filter((way) => way.shop && charges.some((c) => c.way === way.id)).map((way) => (
				<p key={way.id} className={MUTED}>
					A run sold over {way.label} is paid straight into {way.shop?.paidTo}. It cannot be cancelled here: to give the money back, send it from there.
				</p>
			))}
			{!charges.some((c) => c.id === acted) && line}
			{charges.length === 0 ? (
				<p className={MUTED}>No paid run yet.</p>
			) : (
				<div className="overflow-x-auto">
					<table className="w-full text-left text-2">
						<thead className="text-gray-11">
							<tr>
								{["When", "Paid by", "Run", "Amount", "What happened"].map((name) => (
									<th key={name} scope="col" className="py-1 pr-3 font-medium">
										{name}
									</th>
								))}
							</tr>
						</thead>
						<tbody ref={rows}>
							{charges.map((c) => (
								<Charge key={c.id} charge={c} busy={busy} asking={asking === c.id} ask={() => setAsking(c.id)} keep={() => keep(c.id)} act={act} said={acted === c.id ? { line, text } : null} />
							))}
						</tbody>
					</table>
				</div>
			)}
		</Section>
	);
}

function Charge({
	charge: c,
	busy,
	asking,
	ask,
	keep,
	act,
	said,
}: {
	charge: PaidChargeView;
	busy: boolean;
	/** The question whether to cancel it is open. */
	asking: boolean;
	ask: () => void;
	keep: () => void;
	act: (id: string, what: RunAct, done: string) => void;
	/** What came of the last thing done with this run. */
	said: { line: ReactNode; text: string } | null;
}) {
	const other = c.way === HIGHLEVEL_WAY ? null : (PAID_WAYS.find((way) => way.id === c.way) ?? { label: c.way, shop: undefined });
	const cancel = other ? undefined : cancelling(publicSite().name)[c.status];
	const name = `${c.actionName}, ${when(c.createdAt)}`;
	return (
		<tr data-run={c.id} className="border-t border-gray-a4 align-top">
			<td className="whitespace-nowrap py-2 pr-3">{when(c.createdAt)}</td>
			<td className="break-words py-2 pr-3">
				{other ? (
					<>
						<div>{other.label}</div>
						<div className="min-w-32 break-all text-gray-11">{c.payer}</div>
					</>
				) : (
					(c.locationName ?? c.locationId)
				)}
			</td>
			<td className="py-2 pr-3">
				<div>{c.actionName}</div>
				<div className="text-gray-11">{c.machine && c.ai ? "Machine and AI" : c.ai ? "AI" : "Machine"}</div>
			</td>
			<td className="whitespace-nowrap py-2 pr-3">
				<div>{workflowUsd(c.micros)}</div>
				{c.units > 1 && (
					<div className="text-gray-11">
						{c.units} × {workflowUsd(c.micros / c.units)}
					</div>
				)}
			</td>
			<td className="py-2">
				<div className={c.status === "owed" ? "text-red-11" : c.status === "sending" ? "text-amber-12" : undefined}>
					{(other && OTHER_STATE[c.status]) ?? STATE[c.status]}
					{other?.shop && c.status === "sending" ? ` Look for the payment in ${other.shop.paidTo}, then say here what you found. That moves no money.` : ""}
					{c.status === "owed" && c.nextTryAt ? ` It is tried again after ${when(c.nextTryAt)}.` : ""}
					{c.status === "released" && c.ran ? " It had used this site's machine or AI." : ""}
				</div>
				{other && c.chargeId && <div className="min-w-32 break-all text-gray-11">{c.chargeId}</div>}
				{c.error && c.error !== said?.text && <div className="wrap-anywhere text-gray-11">{c.error}</div>}
				{asking && cancel ? (
					<Confirm amount={workflowUsd(c.micros)} consequence={cancel} busy={busy} yes={() => act(c.id, "cancel", "Cancelled.")} no={keep} />
				) : (
					<div className="mt-1.5 flex flex-wrap gap-2 empty:hidden">
						{!other && c.status === "owed" && (
							<button type="button" data-do="retry" className={SECONDARY} disabled={busy} aria-label={`Try again now: ${name}`} onClick={() => act(c.id, "retry", "HighLevel took the charge.")}>
								Try again now
							</button>
						)}
						{cancel && (
							<button type="button" data-do="cancel" className={SECONDARY} disabled={busy} aria-label={`Cancel this charge: ${name}`} onClick={ask}>
								Cancel this charge
							</button>
						)}
						{other && c.status === "sending" && (
							<>
								<button type="button" data-do="paid" className={SECONDARY} disabled={busy} aria-label={`It was paid: ${name}`} onClick={() => act(c.id, "paid", "Written down as paid.")}>
									It was paid
								</button>
								<button type="button" data-do="unpaid" className={SECONDARY} disabled={busy} aria-label={`It was not paid: ${name}`} onClick={() => act(c.id, "unpaid", "Written down as not paid.")}>
									It was not paid
								</button>
							</>
						)}
					</div>
				)}
				{said?.line}
			</td>
		</tr>
	);
}

/** The question before a charge is cancelled, where its button was: focused, and read out with either answer. */
function Confirm({ amount: usd, consequence, busy, yes, no }: { amount: string; consequence: string; busy: boolean; yes: () => void; no: () => void }) {
	const id = useId();
	const first = useRef<HTMLButtonElement>(null);
	useEffect(() => first.current?.focus(), []);
	return (
		<div className="mt-1.5 flex flex-col gap-2 rounded-md border border-gray-a5 p-3">
			<p id={id}>
				Cancel this charge of {usd}? {consequence}
			</p>
			<div className="flex flex-wrap gap-2">
				<button ref={first} type="button" aria-describedby={id} className={SECONDARY} disabled={busy} onClick={no}>
					Keep it
				</button>
				<button type="button" aria-describedby={id} className={PRIMARY} disabled={busy} onClick={yes}>
					Yes, cancel it
				</button>
			</div>
		</div>
	);
}
