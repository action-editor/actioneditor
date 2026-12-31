/**
 * /admin → Paid workflow runs, step 4: this site's own accounts that the runs use, for machines and for AI, and the order
 * they are tried in (lib/site/paid-accounts.ts).
 */
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import type { BackendView } from "@/integrations/highlevel-workflows/backend-store";
import type { PaidAdminView } from "@/integrations/highlevel-workflows/paid-admin";
import { COMPUTE_PROVIDER_INFO } from "@/lib/compute/providers";
import { OWN_KEY_PROVIDERS } from "@/lib/llm/own-keys/providers";
import type { OwnKeyModel } from "@/lib/llm/own-keys/uses";
import {
	ACCOUNT_RUNS_MAX,
	type AccountKind,
	type AccountRule,
	accountRef,
	inOrder,
	kindOfJob,
	ownAccountsOf,
	PAID_AI_PROVIDERS,
	PAID_MACHINE_PROVIDERS,
	type PaidAccounts,
	waysOf,
	withJobOrder,
	withOrder,
	withRule,
} from "@/lib/site/paid-accounts";
import type { WorkflowPriceKey } from "@/lib/site/workflow-paid";
import { type AiSteps, PRICED_STEPS, stepPriceKeys } from "@/lib/site/workflow-price-table";
import { Field, type FocusNext, KeyField, LABEL, type PaidActions, type Run, useWork, when } from "@/src/screens/admin-paid-parts";
import { RUNS } from "@/src/screens/admin-paid-prices";
import { CODE, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const refOf = (row: Pick<BackendView, "provider" | "keyId">) => accountRef(row.provider, row.keyId);

/** What the page calls an account: its provider, and for a further one there also the name it was given. */
const nameOf = (row: BackendView) => (row.keyName ? `${LABEL[row.provider]}: ${row.keyName}` : LABEL[row.provider]);

/** A request for one account: the first at its provider has no key id. */
const at = (row: BackendView) => ({ provider: row.provider, ...(row.keyId ? { keyId: row.keyId } : {}) });

export function Broken({ row }: { row: BackendView }) {
	const label = LABEL[row.provider];
	if (row.details.closing) {
		return (
			<p className="text-2 text-amber-12">
				{nameOf(row)} is turned off, but it has not confirmed yet that every machine rented with it is cancelled. This site asks again every few minutes, and the connection is removed once they are gone. Until then they may still be billed: check your {label} account.
			</p>
		);
	}
	return (
		<div className="text-2">
			<p className="text-red-11">
				The {nameOf(row)} key saved here does not work any more, so no paid run uses it. Paste one that works in step 4.
			</p>
			{row.message && <p className="text-gray-11">{row.message}</p>}
		</div>
	);
}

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

// ── What is typed for an account ────────────────────────────────────────────

/** What was typed and not saved yet. */
interface Typed {
	name?: string;
	key?: string;
	keep?: string;
	max?: string;
	cap?: string;
	runs?: string;
}

/** How many machines a Clore account rents: all three, as they are on the page. An empty cap is none. */
const sizesWith = (typed: Typed, saved: Record<string, string>) => ({ keep: typed.keep ?? saved.keep ?? "0", max: typed.max ?? saved.max ?? "2", cap: typed.cap ?? saved.cap ?? "" });

/** What connects an account, as its provider's fields are called. */
function valuesWith(provider: string, typed: Typed, saved: Record<string, string>): Record<string, string> {
	const key = typed.key?.trim() ?? "";
	if (provider === "huggingface") return { token: key };
	return provider === "clore" ? { ...sizesWith(typed, saved), apiKey: key } : { apiKey: key };
}

const KEY_LABEL: Record<string, string> = { clore: "Clore API key", huggingface: "Hugging Face access token", ...Object.fromEntries(OWN_KEY_PROVIDERS.map((p) => [p.id, `${p.label} API key`])) };
const KEY_PAGE: Record<string, string> = {
	...Object.fromEntries(PAID_MACHINE_PROVIDERS.map((id) => [id, COMPUTE_PROVIDER_INFO[id].keyPage])),
	...Object.fromEntries(OWN_KEY_PROVIDERS.map((p) => [p.id, p.keyUrl])),
};

/** An account's key and, for Clore, how many machines it rents. */
function KeyAndSizes({ provider, keyLabel, typed, saved, busy, set }: { provider: string; keyLabel: string; typed: Typed; saved: Record<string, string>; busy: boolean; set: (change: Typed) => void }) {
	const { keep, max, cap } = sizesWith(typed, saved);
	return (
		<>
			<KeyField label={keyLabel} page={KEY_PAGE[provider]} value={typed.key ?? ""} busy={busy} onChange={(key) => set({ key })} />
			{provider === "clore" && (
				<div className="grid gap-3 sm:grid-cols-2">
					<Field
						label="Keep ready"
						hint="Above 0, that many machines are rented and billed all the time while paid runs are turned on, also when nothing runs."
						warn={Number(keep) > 0}
						value={keep}
						busy={busy}
						onChange={(value) => set({ keep: value })}
					/>
					<Field
						label="At most"
						hint="How many may be rented at the same time, from 1 to 10. The runs of one customer go one after the other on one machine: another is rented only while a second customer's run waits."
						value={max}
						busy={busy}
						onChange={(value) => set({ max: value })}
					/>
					<Field
						label="Monthly cap ($)"
						hint="Empty: none. When this month's rent reaches it, waiting runs go on to another account, or fail when there is none, and each machine is cancelled once it runs no job, until next month or a higher cap."
						value={cap}
						busy={busy}
						onChange={(value) => set({ cap: value })}
					/>
				</div>
			)}
		</>
	);
}

// ── The accounts of one kind ────────────────────────────────────────────────

/** What became of the runs that an account had when it was switched off. */
const OFF_NOTE: Record<AccountKind, string> = {
	machine: "Runs that waited here went on to another account, or ended when there was none, and nothing was charged for those.",
	ai: "Runs that had begun are written by another account or, when there is none, still by this one. To end that, remove it.",
};

const KINDS: Record<AccountKind, { title: string; one: string; providers: readonly string[]; about: ReactNode }> = {
	machine: {
		title: "Machines",
		one: "Add a machine account",
		providers: PAID_MACHINE_PROVIDERS,
		about: (
			<p className={MUTED}>
				Every run needs one, except a translation that an AI account writes. A Clore account rents one for a run when no account before it has a free one. While machines are only busy, a run waits 10 minutes before another is rented for it.
			</p>
		),
	},
	ai: {
		title: "AI",
		one: "Add an AI account",
		providers: PAID_AI_PROVIDERS,
		about: (
			<>
				<p className={MUTED}>
					Not needed: this site's own models write captions, clip ideas and translations on the machines above. An account here writes only the steps that you give to an AI account in step 1, once you have picked its model.
				</p>
				<p className="text-2 text-amber-12">What a model costs is this site's cost: its provider bills you for all it reads and writes. Pick one that costs less for a run than what you charge for it in step 1.</p>
			</>
		),
	},
};

export function Accounts({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	return (
		<>
			<p className={MUTED}>
				A run goes to the first account in the list. The next one takes it when the one before is busy, cannot start a machine, does not answer, or has reached its limit for the month. The run is charged once, whichever account does it.
			</p>
			<p className={MUTED}>
				These accounts do paid runs and nothing else. People on the website never use them, with or without a plan. What this site runs for them is set in the Site tab, with the switch “This site runs work on its own machines”.
			</p>
			<Kind kind="machine" view={view} actions={actions} />
			<Kind kind="ai" view={view} actions={actions} />
			<JobOrders view={view} actions={actions} />
		</>
	);
}

/** A change of the order or of what is set for one account, laid over what is saved by then. */
type ChangeAccount = (row: BackendView, pressed: string, change: (now: PaidAdminView) => PaidAccounts | null, done: string) => void;

function Kind({ kind, view, actions }: { kind: AccountKind; view: PaidAdminView; actions: PaidActions }) {
	const { title, one, about } = KINDS[kind];
	const { busy, run, line } = useWork();
	const list = useRef<HTMLOListElement>(null);
	const rows = inOrder(kind, view.house, view.accounts?.order);
	/** What was pressed at an account, else the first thing there that can be pressed, else the line. */
	const next =
		(row: BackendView, pressed: string): FocusNext =>
		(said) => {
			const own = [...(list.current?.querySelectorAll<HTMLInputElement | HTMLButtonElement>(`[data-account="${refOf(row)}"] [data-do]`) ?? [])].filter((el) => !el.disabled);
			return own.find((el) => el.dataset.do === pressed) ?? own[0] ?? said;
		};
	const change: ChangeAccount = (row, pressed, how, done) =>
		void run(
			async () => {
				await actions.save({ workflowPaidAccounts: how(await actions.reload()) });
				return done;
			},
			next(row, pressed),
		);
	const remove = (row: BackendView) =>
		void run(
			async () => {
				await actions.change({ backend: { ...at(row), values: null } });
				return "Removed.";
			},
			(said) => said,
		);
	return (
		<div className="flex flex-col gap-3 border-t border-gray-a4 pt-3">
			<h3 className="text-3 font-semibold">{title}</h3>
			{about}
			{rows.length > 0 && (
				<ol ref={list} className="flex flex-col gap-3" aria-label={title}>
					{rows.map((row, i) => (
						<Account key={refOf(row)} kind={kind} row={row} first={i === 0} last={i === rows.length - 1} view={view} busy={busy} change={change} remove={remove} actions={actions} />
					))}
				</ol>
			)}
			{line}
			<Add kind={kind} label={one} open={rows.length === 0 && (kind === "machine" || view.aiSteps.length > 0)} busy={busy} run={run} view={view} actions={actions} />
		</div>
	);
}

function Account({
	kind,
	row,
	first,
	last,
	view,
	busy,
	change,
	remove,
	actions,
}: {
	kind: AccountKind;
	row: BackendView;
	first: boolean;
	last: boolean;
	view: PaidAdminView;
	busy: boolean;
	change: ChangeAccount;
	remove: (row: BackendView) => void;
	actions: PaidActions;
}) {
	const [ref, name, d] = [refOf(row), nameOf(row), row.details];
	const rule = view.accounts?.rules?.[ref];
	const load = view.load[ref] ?? { open: 0, runs: 0 };
	// While its machines are being cancelled it takes nothing, only a key that turns it on again.
	const connected = !d.closing;
	const move = (by: 1 | -1) =>
		change(
			row,
			by < 0 ? "up" : "down",
			(now) => {
				const order = inOrder(kind, now.house, now.accounts?.order).map(refOf);
				const from = order.indexOf(ref);
				const to = from + by;
				if (from >= 0 && order[to]) [order[from], order[to]] = [order[to], order[from]];
				return withOrder(now.accounts, kind, order);
			},
			"Saved.",
		);
	const set = (pressed: string, rules: AccountRule, done: string) => change(row, pressed, (now) => withRule(now.accounts, ref, rules), done);
	const ways = waysOf(kind);
	const usedFor = ways.filter((way) => rule?.ways?.includes(way.id) ?? true).map((way) => way.id);
	return (
		<li data-account={ref} className="flex flex-col gap-2 rounded-md border border-gray-a5 p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 className="text-2 font-semibold">{name}</h4>
				{!(first && last) && (
					<div className="flex gap-2">
						<button type="button" data-do="up" className={SECONDARY} disabled={busy || first} aria-label={`Move up: ${name}`} onClick={() => move(-1)}>
							Move up
						</button>
						<button type="button" data-do="down" className={SECONDARY} disabled={busy || last} aria-label={`Move down: ${name}`} onClick={() => move(1)}>
							Move down
						</button>
					</div>
				)}
			</div>
			<Saved row={row} />
			{connected && (
				<>
					<p className="text-2">
						Runs this month: {load.runs.toLocaleString("en")}
						{rule?.runs ? ` of at most ${rule.runs.toLocaleString("en")}` : ""}. Not finished yet: {load.open.toLocaleString("en")}.
						{d.spendUsd ? ` Rented this month: about $${d.spendUsd}${d.cap ? ` of at most $${d.cap}` : ""}.` : ""}
					</p>
					{[d.note, d.otherAccountNote, d.rentError, d.cancelError]
						.filter((x): x is string => !!x)
						.map((x) => (
							<p key={x} className="text-2 text-amber-12">
								{x}
							</p>
						))}
					{d.lateAt && <p className={MUTED}>A run last went on from here to another account on {when(new Date(Number(d.lateAt)).toISOString())}, because no machine came up in time.</p>}
					{d.minutesOutAt && <p className={MUTED}>It last ran out of minutes for Hugging Face's graphics cards on {when(new Date(Number(d.minutesOutAt)).toISOString())}. For an hour after that, cloned voices are made with another account.</p>}
					{d.space && (
						<p className="text-2">
							Its Space:{" "}
							<a className={LINK} href={`https://huggingface.co/spaces/${d.space}`} target="_blank" rel="noopener noreferrer">
								{d.space}
							</a>
						</p>
					)}
					{kind === "ai" && <Model row={row} actions={actions} busy={busy} />}
					<label className="flex items-start gap-2 text-2">
						<input
							type="checkbox"
							data-do="use"
							className="mt-1"
							checked={!rule?.off}
							disabled={busy}
							aria-label={`Use it for paid runs: ${name}`}
							onChange={(e) => set("use", { off: e.target.checked ? undefined : true }, e.target.checked ? "It takes runs again." : "It takes no new run.")}
						/>
						<span>
							Use it for paid runs
							{rule?.off && <span className={`block ${MUTED}`}>{OFF_NOTE[kind]}</span>}
						</span>
					</label>
					{ways.length > 1 && !rule?.off && (
						<fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1 text-2">
							<legend className="float-left">Used for runs sold over</legend>
							{ways.map((way) => {
								const on = usedFor.includes(way.id);
								return (
									<label key={way.id} className="flex items-center gap-2">
										<input
											type="checkbox"
											data-do={way.id}
											checked={on}
											// One is left: an account for nothing is one that is not used.
											disabled={busy || (on && usedFor.length === 1)}
											onChange={(e) => {
												const now = ways.map((w) => w.id).filter((id) => (id === way.id ? e.target.checked : usedFor.includes(id)));
												set(way.id, { ways: now.length === ways.length ? undefined : now }, "Saved.");
											}}
										/>
										{way.label}
									</label>
								);
							})}
						</fieldset>
					)}
				</>
			)}
			<Edit row={row} view={view} connected={connected} actions={actions} />
			{connected && (
				<div className="flex flex-wrap items-center gap-3">
					<button type="button" className={SECONDARY} disabled={busy} aria-label={`Remove this account: ${name}`} onClick={() => remove(row)}>
						Remove this account
					</button>
					{row.provider === "clore" && <p className={MUTED}>That also cancels every machine rented in it for paid runs.</p>}
				</div>
			)}
		</li>
	);
}

/** An account's name, key and limits, all saved at once. */
function Edit({ row, view, connected, actions }: { row: BackendView; view: PaidAdminView; connected: boolean; actions: PaidActions }) {
	const { busy, run, line } = useWork();
	const [typed, setTyped] = useState<Typed>({});
	const set = (change: Typed) => setTyped((before) => ({ ...before, ...change }));
	const ref = refOf(row);
	const key = typed.key?.trim();
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(async () => {
			const runs = typed.runs === undefined ? null : { runs: mostRuns(typed.runs) };
			const now = await actions.reload();
			const saved = now.house.find((b) => refOf(b) === ref);
			if (!saved) throw new Error("This account was removed.");
			if (typed.name !== undefined && typed.name.trim() !== saved.keyName) await actions.change({ rename: { ...at(row), name: typed.name } });
			if (key) await actions.change({ backend: { ...at(row), values: valuesWith(row.provider, typed, saved.details) } });
			else if ([typed.keep, typed.max, typed.cap].some((size) => size !== undefined)) await actions.change({ pool: { ...at(row), values: sizesWith(typed, saved.details) } });
			// Read again: a key takes seconds to check, and the other accounts can be changed meanwhile.
			if (runs) await actions.save({ workflowPaidAccounts: withRule((await actions.reload()).accounts, ref, runs) });
			setTyped({});
			return "Saved.";
		});
	};
	return (
		<details open={!connected || undefined}>
			<summary className="cursor-pointer text-2 font-medium">{connected ? "Change its key or its limits" : "Turn it on again"}</summary>
			<form className="mt-3 flex flex-col gap-3" aria-label={nameOf(row)} onSubmit={save}>
				{row.keyId && connected && <Field wide label="Name" value={typed.name ?? row.keyName ?? ""} busy={busy} onChange={(name) => set({ name })} />}
				<KeyAndSizes provider={row.provider} keyLabel={connected ? "Another key (leave empty to keep the one saved)" : KEY_LABEL[row.provider]} typed={typed} saved={row.details} busy={busy} set={set} />
				{connected && (
					<Field
						label="Most runs a month"
						hint="Empty: no limit. Runs that start in the same moment can go a little above it."
						value={typed.runs ?? String(view.accounts?.rules?.[ref]?.runs ?? "")}
						busy={busy}
						onChange={(runs) => set({ runs })}
					/>
				)}
				<div className="flex flex-wrap items-center gap-3">
					<button type="submit" className={PRIMARY} disabled={busy || (!connected && !key)}>
						{key ? "Check and save" : "Save"}
					</button>
					{line}
				</div>
			</form>
		</details>
	);
}

/** The limit that was typed; undefined when there is to be none. */
function mostRuns(typed: string): number | undefined {
	if (!typed.trim()) return undefined;
	const runs = Number(typed.replace(/,/g, ""));
	if (!Number.isInteger(runs) || runs < 1 || runs > ACCOUNT_RUNS_MAX) throw new Error(`“Most runs a month” needs a whole number from 1 to ${ACCOUNT_RUNS_MAX.toLocaleString("en")}, or nothing for no limit.`);
	return runs;
}

/** What an account at each provider does, and what it needs. */
function About({ provider, usdPerDay }: { provider: string; usdPerDay: number }) {
	if (provider === "clore") {
		return (
			<p className={MUTED}>
				Rents a machine with a graphics card in your Clore account when a paid run waits, for at most ${usdPerDay} a day, and gives it back after 30 minutes without work. A machine can take an hour or two to start. A run that has waited an hour goes on to another account when there is one. After 3 hours it fails, and nothing is charged.
			</p>
		);
	}
	if (provider !== "huggingface") return null;
	return (
		<>
			<p className={MUTED}>
				Makes a private copy of the worker Space in the token's account, on Hugging Face's free machine (CPU Basic). Hugging Face allows that for PRO and team accounts only, and the token needs write access. Each account has one such machine, which does one run at a time.
			</p>
			<p className="text-2 text-amber-12">
				That machine is slow and has no graphics card: a caption takes about 3 minutes there, and three clip ideas from a short talk about 15. A cloned voice is made on Hugging Face's graphics cards instead, with the account's daily minutes for them.
			</p>
		</>
	);
}

/** Connect one more account. A second one at a provider needs a name. `run`: the list's, which says what came of it, since this closes. */
function Add({ kind, label, open, busy, run, view, actions }: { kind: AccountKind; label: string; open: boolean; busy: boolean; run: Run; view: PaidAdminView; actions: PaidActions }) {
	const id = useId();
	const { providers } = KINDS[kind];
	const [provider, setProvider] = useState(providers[0]);
	const [typed, setTyped] = useState<Typed>({});
	const set = (change: Typed) => setTyped((before) => ({ ...before, ...change }));
	const hasFirst = (house: readonly BackendView[]) => house.some((b) => b.provider === provider && !b.keyId);
	const save = (e: FormEvent) => {
		e.preventDefault();
		void run(
			async () => {
				const { house: before } = await actions.reload();
				const name = hasFirst(before) ? { name: typed.name?.trim() ?? "" } : {};
				if (name.name === "") throw new Error(`There is a ${LABEL[provider]} account already. Give this one a name.`);
				const { house } = await actions.change({ backend: { provider, ...name, values: valuesWith(provider, typed, {}) } });
				setTyped({});
				const added = house.find((b) => !before.some((old) => refOf(old) === refOf(b)));
				if (kind === "ai") return added?.details.model ? "Saved." : "Saved. Now pick its model above.";
				return provider === "huggingface" ? "Saved. The Space takes a few minutes to start." : "Saved.";
			},
			(said) => said,
		);
	};
	return (
		<details open={open}>
			<summary className="cursor-pointer text-2 font-medium">{label}</summary>
			<form className="mt-3 flex flex-col gap-3" aria-label={label} onSubmit={save}>
				<div className="flex flex-col gap-1">
					<label htmlFor={`${id}-provider`} className="text-2 font-medium">
						Where
					</label>
					<select id={`${id}-provider`} className={`${INPUT} max-w-48`} value={provider} disabled={busy} onChange={(e) => setProvider(e.target.value)}>
						{providers.map((p) => (
							<option key={p} value={p}>
								{LABEL[p]}
							</option>
						))}
					</select>
				</div>
				<About provider={provider} usdPerDay={view.cloreUsdPerDay} />
				{hasFirst(view.house) && <Field wide label="Name of this account" hint="So that you can tell your accounts apart. Nobody else sees it." value={typed.name ?? ""} busy={busy} onChange={(name) => set({ name })} />}
				<KeyAndSizes provider={provider} keyLabel={KEY_LABEL[provider]} typed={typed} saved={{}} busy={busy} set={set} />
				<div>
					<button type="submit" className={PRIMARY} disabled={busy || !typed.key?.trim()}>
						Check and save
					</button>
				</div>
			</form>
		</details>
	);
}

/** The model an AI account writes with, and what it used. */
function Model({ row, actions, busy: saving }: { row: BackendView; actions: PaidActions; busy: boolean }) {
	const id = useId();
	const { busy: working, run, line } = useWork();
	const busy = working || saving;
	const [models, setModels] = useState<OwnKeyModel[] | null>(null);
	const [picked, setPicked] = useState("");
	const list = useRef<HTMLSelectElement>(null);
	const open = useRef<HTMLButtonElement>(null);
	const model = row.details.model;
	const used = row.usage;
	return (
		<>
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
									await actions.change({ model: { ...at(row), model: picked } });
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
			<div className="flex flex-wrap items-center gap-3 empty:hidden">
				{!models && (
					<button
						ref={open}
						type="button"
						className={model ? SECONDARY : PRIMARY}
						disabled={busy}
						onClick={() =>
							void run(
								async () => {
									setModels(await actions.models(row.provider, row.keyId));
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
				{line}
			</div>
		</>
	);
}

// ── One job on accounts of its own ──────────────────────────────────────────

/** The jobs that are priced, in the order step 1 names them: a step's machine and the AI account that writes it are two. */
const jobsOf = (aiSteps: AiSteps) =>
	PRICED_STEPS.flatMap((step) => stepPriceKeys(step, aiSteps).map((job, _i, both) => ({ job, name: `${RUNS[step].name}${both.length < 2 ? "" : kindOfJob(job) === "ai" ? ": the AI" : ": the machine"}` })));

/** Shown once there is something to choose: two accounts of a kind, or a job that keeps to some. */
function JobOrders({ view, actions }: { view: PaidAdminView; actions: PaidActions }) {
	const id = useId();
	const { busy, run, line } = useWork();
	const accounts = (job: WorkflowPriceKey) => inOrder(kindOfJob(job), view.house, view.accounts?.order);
	const jobs = jobsOf(view.aiSteps);
	const own = jobs.flatMap(({ job, name }) => {
		const refs = ownAccountsOf(job, view.house, view.accounts);
		return refs ? [{ job, name, refs }] : [];
	});
	const free = jobs.filter(({ job }) => accounts(job).length > 1);
	const [job, setJob] = useState<WorkflowPriceKey | "">("");
	const [picks, setPicks] = useState<string[]>([]);
	if (free.length === 0 && own.length === 0) return null;
	const rows = job ? accounts(job) : [];
	const named = (ref: string) => view.house.find((b) => refOf(b) === ref);
	const save = (what: WorkflowPriceKey, refs: readonly string[], done: string) =>
		void run(
			async () => {
				await actions.save({ workflowPaidAccounts: withJobOrder((await actions.reload()).accounts, what, refs) });
				setJob("");
				setPicks([]);
				return done;
			},
			(said) => said,
		);
	return (
		<div className="flex flex-col gap-3 border-t border-gray-a4 pt-3">
			<h3 className="text-3 font-semibold">One job on accounts of its own</h3>
			<p className={MUTED}>Every job goes by the lists above. One that you give its own accounts here uses only those, in the order you pick. When none of them can take a run, its step takes the Limit reached branch.</p>
			{own.length > 0 && (
				<ul className="flex flex-col gap-2 text-2">
					{own.map(({ job: what, name, refs }) => (
						<li key={what} className="flex flex-wrap items-center gap-3">
							<span>
								{name}: {refs.map((ref) => nameOf(named(ref) as BackendView)).join(", then ")}
							</span>
							<button type="button" className={SECONDARY} disabled={busy} aria-label={`Go by the lists above again: ${name}`} onClick={() => save(what, [], `${name} goes by the lists above again.`)}>
								Go by the lists above again
							</button>
						</li>
					))}
				</ul>
			)}
			{free.length > 0 && (
				<form
					className="flex flex-col gap-3"
					aria-label="One job on accounts of its own"
					onSubmit={(e) => {
						e.preventDefault();
						if (job) save(job, picks, "Saved.");
					}}
				>
					<div className="flex flex-wrap gap-3">
						<Pick
							id={`${id}-job`}
							label="Job"
							none="Choose one"
							value={job}
							busy={busy}
							options={free.map((j) => ({ value: j.job, label: j.name }))}
							onChange={(value) => {
								setJob(value as WorkflowPriceKey | "");
								setPicks([]);
							}}
						/>
						{/* One more than are picked, until every account is. */}
						{rows.slice(0, picks.length + 1).map((row, i) => (
							<Pick
								key={refOf(row)}
								id={`${id}-${i}`}
								label={i === 0 ? "First" : `Then (${i + 1})`}
								none={i === 0 ? "Choose one" : "Nobody else"}
								value={picks[i] ?? ""}
								busy={busy}
								options={rows.filter((r) => refOf(r) === picks[i] || !picks.includes(refOf(r))).map((r) => ({ value: refOf(r), label: nameOf(r) }))}
								onChange={(ref) => setPicks(ref ? [...picks.slice(0, i), ref, ...picks.slice(i + 1)] : picks.slice(0, i))}
							/>
						))}
					</div>
					<div className="flex flex-wrap items-center gap-3">
						<button type="submit" className={SECONDARY} disabled={busy || picks.length === 0}>
							Save its accounts
						</button>
						{line}
					</div>
				</form>
			)}
			{free.length === 0 && line}
		</div>
	);
}

function Pick({ id, label, none, value, options, busy, onChange }: { id: string; label: string; none: string; value: string; options: ReadonlyArray<{ value: string; label: string }>; busy: boolean; onChange: (value: string) => void }) {
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-2 font-medium">
				{label}
			</label>
			<select id={id} className={INPUT} value={value} disabled={busy} onChange={(e) => onChange(e.target.value)}>
				<option value="">{none}</option>
				{options.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		</div>
	);
}
