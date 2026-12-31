/**
 * The accounts this site's paid runs use, when its owner connected more than one: the order they are tried in, the ones
 * a job keeps to, and what each is used for (the `workflowPaidAccounts` setting, ./settings.ts, made in /admin → Paid
 * workflow runs). The connections themselves are rows of ghl_workflow_backends (integrations/highlevel-workflows/
 * backend-store.ts); this holds nothing secret, only their names: `clore` for the first at a provider, and
 * `clore:<key id>` for any further one.
 *
 * An account that is named nowhere is used all the same, after those that are. One that is named and gone counts for
 * nothing.
 *
 * Pure, and safe in a browser.
 */

import { PAID_WAYS, type PaidWay } from "@/lib/site/paid-ways";
import { WORKFLOW_PRICE_KEYS, type WorkflowPriceKey } from "@/lib/site/workflow-paid";
import { stepPriceKeys } from "@/lib/site/workflow-price-table";

/** Whose machines and whose AI a paid run can use, in the order they are tried until the owner sets another. SaladCloud is not among them: its machines share one link code. */
export const PAID_MACHINE_PROVIDERS = ["clore", "huggingface"] as const;
export const PAID_AI_PROVIDERS = ["anthropic", "openai", "gemini"] as const;
const PROVIDERS: readonly string[] = [...PAID_MACHINE_PROVIDERS, ...PAID_AI_PROVIDERS];

/** The most accounts the owner can put in an order. */
export const PAID_ACCOUNTS_MAX = 50;
/** The most runs a month a limit can name. */
export const ACCOUNT_RUNS_MAX = 1_000_000;

export type AccountKind = "machine" | "ai";

/** Null: a provider that paid runs do not use. */
export function kindOfProvider(provider: string): AccountKind | null {
	if ((PAID_AI_PROVIDERS as readonly string[]).includes(provider)) return "ai";
	return (PAID_MACHINE_PROVIDERS as readonly string[]).includes(provider) ? "machine" : null;
}

const AI_JOBS: ReadonlySet<WorkflowPriceKey> = new Set(["copyAi", "clipsAi", "translateAi"]);

/** What does a priced part of a run: a machine, or an AI. */
export function kindOfJob(job: WorkflowPriceKey): AccountKind {
	return AI_JOBS.has(job) ? "ai" : "machine";
}

/** The ways to sell a run that takes an account of this kind. */
export function waysOf(kind: AccountKind): PaidWay[] {
	return PAID_WAYS.filter((way) => way.runs.some((run) => stepPriceKeys(run).some((job) => kindOfJob(job) === kind)));
}

/** An account's name in the setting. */
export function accountRef(provider: string, keyId?: string | null): string {
	return keyId ? `${provider}:${keyId}` : provider;
}

/** The provider and key id in such a name; null when it is none. */
export function parseAccountRef(ref: unknown): { provider: string; keyId: string } | null {
	const [, provider, keyId = ""] = (typeof ref === "string" && /^([a-z]+)(?::([a-z0-9]{10}))?$/.exec(ref)) || [];
	return provider && PROVIDERS.includes(provider) ? { provider, keyId } : null;
}

/** What the owner set for one account. */
export interface AccountRule {
	/** It takes no new run. */
	off?: true;
	/** Only runs sold in these ways (./paid-ways.ts). Missing: in any. */
	ways?: string[];
	/** The most runs it takes in a calendar month (UTC). Missing: no limit. */
	runs?: number;
}

export interface PaidAccounts {
	/** Machines and AI accounts, in the order they are tried. */
	order?: string[];
	/** The accounts one job keeps to, in the order they are tried for it. */
	jobs?: Partial<Record<WorkflowPriceKey, string[]>>;
	rules?: Partial<Record<string, AccountRule>>;
}

const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** Names of accounts, each once; null when one is none, or of the other kind than `kind`. */
function refs(raw: unknown, kind?: AccountKind): string[] | null {
	if (!Array.isArray(raw) || raw.length > PAID_ACCOUNTS_MAX) return null;
	const right = raw.every((ref) => {
		const account = parseAccountRef(ref);
		return account && (!kind || kindOfProvider(account.provider) === kind);
	});
	return right ? [...new Set(raw as string[])] : null;
}

function rule(raw: unknown): AccountRule | null {
	const { off, ways, runs, ...other } = record(raw) ?? { other: true };
	if (Object.keys(other).length || (off !== undefined && off !== true)) return null;
	const known = Array.isArray(ways) && ways.length > 0 && ways.every((id) => PAID_WAYS.some((w) => w.id === id));
	if (ways !== undefined && !known) return null;
	if (runs !== undefined && !(typeof runs === "number" && Number.isInteger(runs) && runs > 0 && runs <= ACCOUNT_RUNS_MAX)) return null;
	return { ...(off ? { off } : {}), ...(known ? { ways: [...new Set(ways as string[])] } : {}), ...(runs === undefined ? {} : { runs: runs as number }) };
}

/** What was set when all of it makes sense; null when nothing is set; undefined when something is wrong. */
export function parsePaidAccounts(raw: unknown): PaidAccounts | null | undefined {
	if (raw === null) return null;
	const given = record(raw);
	if (!given || Object.keys(given).some((k) => !["order", "jobs", "rules"].includes(k))) return undefined;
	const out: PaidAccounts = {};
	if (given.order !== undefined) {
		const order = refs(given.order);
		if (!order) return undefined;
		if (order.length) out.order = order;
	}
	if (given.jobs !== undefined) {
		const jobs: PaidAccounts["jobs"] = {};
		for (const [job, list] of Object.entries(record(given.jobs) ?? { "": null })) {
			if (!(WORKFLOW_PRICE_KEYS as readonly string[]).includes(job)) return undefined;
			const own = refs(list, kindOfJob(job as WorkflowPriceKey));
			if (!own) return undefined;
			if (own.length) jobs[job as WorkflowPriceKey] = own;
		}
		if (Object.keys(jobs).length) out.jobs = jobs;
	}
	if (given.rules !== undefined) {
		const rules: PaidAccounts["rules"] = {};
		for (const [ref, value] of Object.entries(record(given.rules) ?? { "": null })) {
			const own = parseAccountRef(ref) && rule(value);
			if (!own) return undefined;
			if (Object.keys(own).length) rules[ref] = own;
		}
		if (Object.keys(rules).length > PAID_ACCOUNTS_MAX) return undefined;
		if (Object.keys(rules).length) out.rules = rules;
	}
	return Object.keys(out).length ? out : null;
}

/** Every account that something is set for. */
export function namedAccounts(saved: PaidAccounts | null): Set<string> {
	return new Set([...(saved?.order ?? []), ...Object.values(saved?.jobs ?? {}).flat(), ...Object.keys(saved?.rules ?? {})]);
}

/** What is set without one account: it was removed, and another may get its name. */
export function withoutAccount(saved: PaidAccounts | null, ref: string): PaidAccounts | null {
	const others = (list: readonly string[] = []) => list.filter((r) => r !== ref);
	const { [ref]: _gone, ...rules } = saved?.rules ?? {};
	const jobs = Object.fromEntries(Object.entries(saved?.jobs ?? {}).map(([job, list]) => [job, others(list)]));
	return parsePaidAccounts({ order: others(saved?.order), jobs, rules }) ?? null;
}

/** The same with the accounts of one kind in this order; those of the other kind keep theirs. */
export function withOrder(saved: PaidAccounts | null, kind: AccountKind, order: readonly string[]): PaidAccounts | null {
	const others = (saved?.order ?? []).filter((ref) => kindOfProvider(parseAccountRef(ref)?.provider ?? "") !== kind);
	return parsePaidAccounts({ ...saved, order: [...order, ...others] }) ?? null;
}

/** The same with something else said of one account; what is undefined there says nothing of it any more. */
export function withRule(saved: PaidAccounts | null, ref: string, change: AccountRule): PaidAccounts | null {
	const rule = Object.fromEntries(Object.entries({ ...saved?.rules?.[ref], ...change }).filter(([, value]) => value !== undefined));
	return parsePaidAccounts({ ...saved, rules: { ...saved?.rules, [ref]: rule } }) ?? null;
}

/** The same with the accounts that one job keeps to; none: it goes by the order for all. */
export function withJobOrder(saved: PaidAccounts | null, job: WorkflowPriceKey, order: readonly string[]): PaidAccounts | null {
	return parsePaidAccounts({ ...saved, jobs: { ...saved?.jobs, [job]: order } }) ?? null;
}

/** A connected account, as far as its place in the order goes. */
export interface OrderedAccount {
	provider: string;
	/** Empty or null for the first at its provider. */
	keyId: string | null;
}

const refOf = (a: OrderedAccount) => accountRef(a.provider, a.keyId);

/** The accounts a job keeps to, out of those that are there; null: it goes by the order for all, also when the ones it kept to are all gone. */
export function ownAccountsOf(job: WorkflowPriceKey, accounts: readonly OrderedAccount[], saved: PaidAccounts | null): string[] | null {
	const own = (saved?.jobs?.[job] ?? []).filter((ref) => accounts.some((a) => refOf(a) === ref));
	return own.length ? own : null;
}

/** Accounts of one kind in the order they are tried when no job says otherwise. `accounts`: oldest first. */
export function inOrder<T extends OrderedAccount>(kind: AccountKind, accounts: readonly T[], order: readonly string[] | undefined): T[] {
	const place = (list: readonly string[], what: string) => (list.includes(what) ? list.indexOf(what) : list.length);
	return accounts
		.filter((a) => kindOfProvider(a.provider) === kind)
		.sort(
			(a, b) =>
				place(order ?? [], refOf(a)) - place(order ?? [], refOf(b)) ||
				place(PROVIDERS, a.provider) - place(PROVIDERS, b.provider) ||
				Number(!!a.keyId) - Number(!!b.keyId),
		);
}

/** The accounts that may do a job, in the order they are tried. `accounts`: oldest first. */
export function accountsFor<T extends OrderedAccount>(job: WorkflowPriceKey, accounts: readonly T[], saved: PaidAccounts | null): T[] {
	const own = ownAccountsOf(job, accounts, saved);
	return inOrder(kindOfJob(job), own ? accounts.filter((a) => own.includes(refOf(a))) : accounts, own ?? saved?.order);
}

/** Whether an account takes a new run that is sold this way, as far as the owner's switches go. */
export function accountTakes(account: OrderedAccount, way: string, saved: PaidAccounts | null): boolean {
	const own = saved?.rules?.[refOf(account)];
	return !own?.off && (own?.ways?.includes(way) ?? true);
}

/** What has to be known of a machine account to give it a run. */
export interface MachineAccountLoad {
	/** Its machines that are up. A Space counts as one, asleep or not. */
	up: number;
	/** Runs it has not finished. */
	open: number;
	/** Its last machine could not be started, and none is up. */
	stuck?: boolean;
}

/** Whether a machine of the account has nothing to do. */
export const hasFreeMachine = (a: MachineAccountLoad): boolean => a.open < a.up;

/**
 * The account that takes a run now: the first in the order that has a machine with nothing to do. One with no machine
 * up has to start one first, which takes minutes and may cost rent: it is taken when no earlier one is only busy. With
 * nothing free, the one with the fewest runs for each machine. One that could not start a machine is the last choice.
 */
export function chooseMachineAccount<T extends MachineAccountLoad>(accounts: readonly T[]): T | null {
	let busy: T | null = null;
	const runsEach = (a: T) => a.open / Math.max(1, a.up);
	for (const a of accounts) {
		if (a.stuck) continue;
		if (hasFreeMachine(a)) return a;
		if (a.up === 0 && a.open === 0) {
			if (!busy) return a;
		} else if (!busy || runsEach(a) < runsEach(busy)) busy = a;
	}
	return busy ?? accounts[0] ?? null;
}
