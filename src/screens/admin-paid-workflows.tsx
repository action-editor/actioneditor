/**
 * /admin → Paid workflow runs. In English, like Site AI: HighLevel workflow steps on this site's own
 * machines and AI, for a price that HighLevel charges (integrations/highlevel-workflows/paid.ts). What
 * sets them up, in the order it has to be done, the switch, and the runs with their charges. The same runs
 * can be sold in other ways too, each for its own price (lib/site/paid-ways.ts).
 */
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import type { PaidAdminView, PaidChargeView, PaidMissing } from "@/integrations/highlevel-workflows/paid-admin";
import type { OwnKeyModel } from "@/lib/llm/own-keys/uses";
import { accountRef, accountTakes } from "@/lib/site/paid-accounts";
import { HIGHLEVEL_WAY, OTHER_WAYS, PAID_WAYS, wayPrice } from "@/lib/site/paid-ways";
import { publicSite } from "@/lib/site/public-site";
import type { SiteSettings } from "@/lib/site/settings";
import { timeInWords, workflowUsd } from "@/lib/site/workflow-paid";
import { meterOfRun, meterOfStep, type PricedStep, runFee, wholeRunParts, workflowPriceLines, workflowRunPrices } from "@/lib/site/workflow-price-table";
import { Accounts, Broken } from "@/src/screens/admin-paid-accounts";
import { amount, dollars, Field, type FocusNext, NotReadAgain, type PaidActions, range, Section, useWork, when } from "@/src/screens/admin-paid-parts";
import { Meters, Prices, RUNS } from "@/src/screens/admin-paid-prices";
import { Copy } from "@/src/screens/admin-webhooks";
import { CODE, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const ROUTE = "/api/highlevel-workflows/paid-admin";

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
					setView(
						(v) =>
							v && {
								...v,
								on: now.workflowPaid,
								meter: now.workflowPaidMeter,
								meters: now.workflowPaidMeters,
								prices: now.workflowPaidPrices,
								runMicros: now.workflowPaidRunMicros,
								runMeter: now.workflowPaidRunMeter,
								aiSteps: now.workflowPaidAiSteps,
								ways: now.workflowPaidWays,
								unpaidMicros: now.workflowPaidUnpaidMicros,
								accounts: now.workflowPaidAccounts,
							},
					);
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
				models: async (provider, keyId) => (await ask<{ models: OwnKeyModel[] }>(`${ROUTE}?models=${provider}&key=${keyId ?? ""}`)).models,
				reload: load,
			}}
		/>
	);
}

/** The whole page, from what the route answered. */
export function PaidWorkflows({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	/** As HighLevel's steps and the agency's card say it (options.ts, siteName). */
	const { name: site } = publicSite();
	/** What a workflow run itself costs, in words. */
	const once = view.runMicros === null ? null : workflowUsd(view.runMicros);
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
			<Meters view={view} actions={actions} />
			<Section title="4. This site's machines and AI">
				<Accounts view={view} actions={actions} />
			</Section>
			<Section title={`5. Locations that already have ${site}`}>
				<p className={MUTED}>
					A location that installed {site} before the meter was saved must reinstall it to allow charges. Until then a paid step there takes the Limit reached branch and says so.{once ? " Its other steps work all the same, but HighLevel refuses the charge for the workflow run itself." : ""} Reinstalling removes the keys and triggers saved for that location's workflows, so note them first. Uninstalling for the whole agency also turns paid runs off and removes the agency's own keys and machines; the monthly limit is kept.
				</p>
			</Section>
			<Switch view={view} actions={actions} />
			<Section title="7. Test it">
				<ol className={`flex list-decimal flex-col gap-1.5 pl-5 ${MUTED}`}>
					<li>Take a location of your own. The wallet HighLevel bills for it needs funds.</li>
					<li>Open {site}'s settings there as an admin of its agency. Under “HighLevel workflows”, in “Paid runs”, turn them on with a small monthly limit.</li>
					<li>Run a workflow with one step, for example Narrate text, with “{site}'s machines (paid)” chosen under Where it runs.</li>
					<li>
						When it has finished, its charge is in the list at the end of this page{once ? `, and the ${once} of the workflow run in the list under it` : ""}. Press Cancel this charge to give the money back.
					</li>
				</ol>
			</Section>
			<Charges charges={view.charges} actions={actions} />
		</div>
	);
}

// ── What does not work, and what is missing ─────────────────────────────────

const MISSING: Record<PaidMissing, ReactNode> = {
	database: "The database does not have everything that paid runs need yet. Open the Database tab, press Check database, then Update database.",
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
	machine: "This site has no machine account that runs the steps. Connect Clore or Hugging Face in step 4, or turn on one that is there. Without one only Translate text can be a paid run, and only when an AI account writes it (step 1).",
};

/** Without these a workflow run itself cannot be charged either. The others are for the steps that run on this site's machines and AI. */
const NEEDED_BY_ALL: readonly PaidMissing[] = ["database", "secret", "app"];

/** What a run can cost that its meter does not take, by the step whose own meter that is; "all" is the meter of the others. */
function refusedByMeter({ prices, aiSteps, meter, meters }: PaidAdminView): Array<{ step: PricedStep | "all"; cost: string; takes: string }> {
	const steps = workflowPriceLines(prices, aiSteps).map((line) => line.step);
	const own = steps.filter((step) => meters?.[step]);
	const shared = steps.filter((step) => !meters?.[step]);
	return [{ step: "all" as const, on: meter, runs: shared }, ...own.map((step) => ({ step, on: meters?.[step] ?? null, runs: [step] }))].flatMap(({ step, on, runs }) => {
		const refused = on ? runs.flatMap((s) => workflowRunPrices(prices, aiSteps, s)).filter((micros) => micros < on.minMicros || micros > on.maxMicros) : [];
		return on && refused.length > 0 ? [{ step, cost: range(refused.sort((a, b) => a - b)), takes: range([on.minMicros, on.maxMicros]) }] : [];
	});
}

const quoted = (steps: readonly PricedStep[]) => new Intl.ListFormat("en").format(steps.map((step) => `“${RUNS[step].name}”`));

/** Whether a workflow run itself is charged, at which price, or why not. Nothing while it has no price. */
function RunPrice({ view }: { view: PaidAdminView }) {
	if (view.runMicros === null) return null;
	const usd = workflowUsd(view.runMicros);
	const saved = { workflowPaidMeter: view.meter, workflowPaidRunMeter: view.runMeter, workflowPaidRunMicros: view.runMicros };
	if (runFee({ ...saved, workflowPaid: true })) {
		return (
			<p className="text-2">
				{view.on
					? `Each workflow run with a step of this site in it is charged ${usd} itself, once, at every location, also where the steps run on an agency's own machines and keys.`
					: `Each workflow run with a step of this site in it will be charged ${usd} itself, once, at every location, as soon as you turn paid runs on in step 6.`}
			</p>
		);
	}
	const meter = meterOfRun(saved);
	return (
		<p className="text-2 text-amber-12">
			{meter
				? `A workflow run itself costs ${usd}, but its meter takes ${range([meter.minMicros, meter.maxMicros])}, so HighLevel does not charge it. Change the price in step 1 or the meter in step 3.`
				: `A workflow run itself costs ${usd}, but there is no meter to charge that on, so HighLevel does not charge it. Save one in step 3.`}
		</p>
	);
}

function State({ view }: { view: PaidAdminView }) {
	const { on, missing, prices, aiSteps, meter, meters } = view;
	const runs = workflowRunPrices(prices, aiSteps);
	const lines = workflowPriceLines(prices, aiSteps);
	const chargesRuns = !missing.some((what) => NEEDED_BY_ALL.includes(what));
	const unmetered = lines.flatMap(({ step }) => (meterOfStep(step, { workflowPaidMeter: meter, workflowPaidMeters: meters }) ? [] : [step]));
	/** The ways that sell something an AI account writes. */
	const aiPriced = [...(lines.some((line) => line.ai !== null) ? [HIGHLEVEL_WAY] : []), ...OTHER_WAYS.filter((way) => way.runs.some((step) => wholeRunParts(step, aiSteps).ai && wayPrice(way.id, step, view) !== null)).map((way) => way.id)];
	const aiReady = (way: string) => view.house.some((b) => b.status !== "needs_reconnect" && !!b.details.model && accountTakes(b, way, view.accounts));
	return (
		<Section title="Paid workflow runs">
			<p className="text-2">
				HighLevel workflow steps can run on this site's own machines and AI for a price that HighLevel charges to the wallet it bills for the location. It is off until everything below is set and an agency turns it on.
			</p>
			{OTHER_WAYS.length > 0 && <p className={MUTED}>Runs can also be sold over {new Intl.ListFormat("en").format(OTHER_WAYS.map((way) => way.label))}, for the same price or for one of their own. That is set in step 1 too.</p>}
			{view.house
				.filter((b) => b.status === "needs_reconnect")
				.map((b) => (
					<Broken key={accountRef(b.provider, b.keyId)} row={b} />
				))}
			<p className="text-2 font-medium">
				{on ? "Paid runs are turned on" : "Paid runs are turned off"}
				{missing.length === 0 ? (on ? ", and nothing is missing." : ". Nothing is missing: turn them on in step 6.") : chargesRuns && view.runMicros !== null ? ". Still missing for steps on this site's machines and AI:" : ". Still missing:"}
			</p>
			{missing.length > 0 && (
				<ul className="flex list-disc flex-col gap-1.5 pl-5 text-2" data-testid="paid-missing">
					{missing.map((what) => (
						<li key={what}>{MISSING[what]}</li>
					))}
				</ul>
			)}
			{chargesRuns && <RunPrice view={view} />}
			{!aiPriced.every(aiReady) && (
				<p className="text-2 text-amber-12">
					An AI account is to write {quoted(aiSteps)}, but there is no AI key that works, has a model picked and is used for those runs, so that is not offered. Connect one in step 4, or let this site's own models write it in step 1.
				</p>
			)}
			{unmetered.length > 0 && !missing.includes("meter") && (
				<p className="text-2 text-amber-12">
					{quoted(unmetered)} {unmetered.length > 1 ? "have" : "has"} a price but no meter to charge on, so HighLevel does not offer {unmetered.length > 1 ? "them" : "it"} as a paid run. Save a meter for {unmetered.length > 1 ? "them" : "it"} in step 3.
				</p>
			)}
			{refusedByMeter(view).map(({ step, cost, takes }) => (
				<p key={step} className="text-2 text-amber-12">
					{step === "all" ? `A run can cost ${cost}, but the meter takes ${takes}.` : `${quoted([step])} can cost ${cost}, but its own meter takes ${takes}.`} Such a run is refused. Change the price in step 1 or the meter in step 3.
				</p>
			))}
			{view.dearestMicros > view.unpaidMicros && (
				<p className="text-2 text-amber-12">
					A run can cost {workflowUsd(view.dearestMicros)}
					{runs.includes(view.dearestMicros) ? "" : " (a translation into every language)"}, but one agency may have only {workflowUsd(view.unpaidMicros)} started and not paid. Such a run is always refused. Raise that limit in step 6 or lower the price in step 1.
				</p>
			)}
			{view.machinesCapped && (
				<p className="text-2 text-amber-12">
					Every machine account has reached its limit for the month, so a step that needs a machine takes the Limit reached branch. They take runs again next month, or when you raise a limit in step 4.
				</p>
			)}
		</Section>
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
						{view.runMicros === null ? "" : ` The ${workflowUsd(view.runMicros)} for each workflow run itself goes on and off with this too, but for every location at once: no agency turns that on.`}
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
	const rows = useRef<HTMLDivElement>(null);
	const whole = charges.filter((c) => c.wholeRun);
	const table = (listed: PaidChargeView[], label: string) => (
		<div className="overflow-x-auto">
			<table className="w-full text-left text-2" aria-label={label}>
				<thead className="text-gray-11">
					<tr>
						{["When", "Paid by", "Run", "Amount", "What happened"].map((name) => (
							<th key={name} scope="col" className="py-1 pr-3 font-medium">
								{name}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{listed.map((c) => (
						<Charge key={c.id} charge={c} busy={busy} asking={asking === c.id} ask={() => setAsking(c.id)} keep={() => keep(c.id)} act={act} said={acted === c.id ? { line, text } : null} />
					))}
				</tbody>
			</table>
		</div>
	);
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
			<div ref={rows} className="flex flex-col gap-3">
				{charges.length === whole.length ? <p className={MUTED}>No paid run yet.</p> : table(charges.filter((c) => !c.wholeRun), "Paid runs")}
				{whole.length > 0 && (
					<>
						<h3 className="text-3 font-semibold">Workflow runs themselves</h3>
						<p className={MUTED}>
							The newest 100 of these charges, and the older ones that HighLevel has not taken yet, at most 1,000 of those. Each is for one contact's way through a workflow, whatever its steps ran on. While one says “Not paid yet”, its location gets no further one, and its steps go on working.
						</p>
						{table(whole, "Workflow runs themselves")}
					</>
				)}
			</div>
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
				<div className="text-gray-11">{c.wholeRun ? "Once for all its steps" : c.machine && c.ai ? "Machine and AI" : c.ai ? "AI" : "Machine"}</div>
			</td>
			<td className="whitespace-nowrap py-2 pr-3">
				<div>
					{c.minuteMicros !== null && c.status === "held" ? "At most " : ""}
					{workflowUsd(c.micros)}
				</div>
				{(c.seconds !== null || c.minuteMicros !== null) && (
					<div className="text-gray-11">{[c.seconds === null ? "" : `${timeInWords(c.seconds)} of work`, c.minuteMicros === null ? "" : `${workflowUsd(c.minuteMicros)} a minute`].filter(Boolean).join(", ")}</div>
				)}
				{(c.units > 1 || c.feeMicros > 0) && (
					<div className="text-gray-11">
						{c.units > 1 ? `${c.units} × ` : ""}
						{workflowUsd((c.micros - c.feeMicros) / c.units)}
					</div>
				)}
				{c.feeMicros > 0 && <div className="text-gray-11">+ {workflowUsd(c.feeMicros)} once</div>}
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
