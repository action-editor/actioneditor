/**
 * The Workflows section of the HighLevel settings page (/ext/settings): what
 * is offered, what this location's workflows use, this month's runs, the
 * limits and the recent runs. Server only.
 *
 * Who may change limits (D6) comes from HighLevel's own SSO payload, never
 * from the page: a location admin sets the location's limits; an agency admin
 * sets the agency's, which win for every location under it.
 */

import { randomBytes } from "node:crypto";
import { type MachineSetting, missingForMachines, noMachinesYet } from "@/lib/fleet/own-cloud";
import { isHouseScope, keyedScopeId } from "@/lib/fleet/workflow-stamp";
import { type ConnectedSpace, connectedSpace, disableWorkflowMachine, pauseSpace, prepareWorkflowSpace, spaceRepoFor } from "./space";
import { closeScopePoolsForUninstall, connectPool, type PoolDeps, prepareSaladGroup, resizePool, saladApi } from "./pool";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { GhlSsoContext } from "@/lib/ghl/sso";
import { mayUseLocation, peopleOfLocations } from "@/lib/ghl/location-access";
import { linkedToSubaccount } from "@/lib/ghl/subaccount-links";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	type BackendScope,
	type BackendView,
	checkBackend,
	listNamedKeys,
	listScopeModels,
	loadBackendDetails,
	loadBackendViews,
	removeBackend,
	renameNamedKey,
	saveBackend,
	setScopeModel,
} from "./backend-store";
import { OwnKeyAccountError } from "@/lib/llm/own-keys";
import type { WorkflowKeyRef } from "@/lib/llm/own-keys/job-tools";
import type { OwnKeyModel } from "@/lib/llm/own-keys/uses";
import { chosenWorkflowModel, cleanModelId, DEFAULT_MODEL_DETAIL, isWorkflowKeyJob, WORKFLOW_KEY_JOBS, workflowModelDetail } from "@/lib/llm/own-keys/workflow-models";
import { type BackendProvider, forwardingSite, isBackendProvider, isPayer, KEY_ID_RE, KEY_NAME_MAX, MACHINE_PROVIDERS, NAMED_KEY_PROVIDERS, type Payer, payerRows } from "./backends";
import { DEFAULT_PAYER, loadPayer, type PayerView, savePayer } from "./policy";
import { ACTIONS, TRIGGERS } from "./catalog";
import { resumeUrl } from "./fire";
import { monthStart } from "./logic";
import { HOUSE_AI, HOUSE_MACHINES, PAID_LIMITS } from "./paid";
import { loadPaidView, type PaidRunsView } from "./paid-run";
import { loadPaidRule, PAID_NEEDS_CAP, paidForNothing, savePaidRule } from "./paid-store";
import { loadRunPrice, type RunPriceView } from "./run-fee";
import { siteName } from "@/lib/site/name";
import { microsFromUsd } from "@/lib/site/workflow-paid";
import { loadLocationAccounts } from "./store";

export interface WorkflowLimitView {
	scope: "location" | "company";
	userId: string | null;
	userEmail: string | null;
	monthlyRuns: number | null;
}

export interface WorkflowSettingsView {
	configured: boolean;
	pauses: boolean;
	triggers: Array<{ key: string; name: string; workflows: number }>;
	actions: Array<{ key: string; name: string; runsThisMonth: number }>;
	runsThisMonth: number;
	limits: WorkflowLimitView[];
	canEditLocation: boolean;
	canEditCompany: boolean;
	recentRuns: Array<{ id: string; kind: string; key: string; status: string; error: string | null; createdAt: string; /** On this site's machines or AI, paid through HighLevel. */ paid: boolean }>;
	/** Connected backends that apply here: the agency's and this location's own. */
	backends: BackendView[];
	/** What this site's owner still has to set before any machine, theirs too, can work for it. */
	machinesMissing: MachineSetting[];
	hasAgency: boolean;
	/**
	 * Who pays for this location's workflow runs, as the agency set it: "agency" (this location may run
	 * on the agency's connections) or "location" (only on its own). Null when it could not be read.
	 */
	payer: PayerView | null;
	/** What a workflow run itself costs here, whatever its steps run on; null when nothing. */
	runPrice: RunPriceView | null;
	/** Paid runs on this site's own machines and AI; null when they are not offered here, or could not be read (`paidUnread`). */
	paid: PaidRunsView | null;
	/** This site offers paid runs, but what applies here could not be read now. */
	paidUnread: boolean;
}

/** What the SSO payload lets its user change here. */
export function editRights(sso: GhlSsoContext | null, locationId: string, companyId: string | null): { location: boolean; company: boolean } {
	if (!sso) return { location: false, company: false };
	const admin = String(sso.role ?? "").toLowerCase() === "admin";
	const agency = String(sso.type ?? "").toLowerCase() === "agency";
	const sameCompany = !!companyId && sso.companyId === companyId;
	const sameLocation = sso.activeLocation === locationId;
	return {
		location: admin && (sameLocation || (agency && sameCompany)),
		company: admin && agency && sameCompany,
	};
}

export async function loadWorkflowSettings(
	locationId: string,
	sso: GhlSsoContext | null,
	supabase: SupabaseClient = getServiceSupabase(),
	now = new Date(),
): Promise<WorkflowSettingsView | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return null;
	const companyId = location.companyId;
	const since = monthStart(now);
	const runsHere = () => supabase.from("ghl_workflow_runs").select("id, kind, key, status, error, created_at, charge:result->>charge, unresumed:result->>resumeError").eq("location_id", locationId);
	const [subs, monthRuns, limits, recent, backends] = await Promise.all([
		supabase.from("ghl_workflow_subscriptions").select("trigger_key").eq("location_id", locationId),
		supabase
			.from("ghl_workflow_runs")
			.select("key")
			.eq("kind", "action")
			.eq("location_id", locationId)
			.in("status", ["done", "paused", "failed"])
			.gte("created_at", since)
			.limit(10_000),
		supabase
			.from("ghl_workflow_limits")
			.select("company_id, location_id, user_id, monthly_runs")
			.or([`location_id.eq.${locationId}`, ...(companyId ? [`company_id.eq.${companyId}`] : [])].join(",")),
		runsHere().order("created_at", { ascending: false }).limit(50),
		loadBackendViews(supabase, companyId, locationId).catch(() => [] as BackendView[]),
	]);
	const payer = await loadPayer(supabase, companyId, locationId).catch(() => null);
	const subCounts = new Map<string, number>();
	for (const s of (subs.data ?? []) as Array<{ trigger_key: string }>) subCounts.set(s.trigger_key, (subCounts.get(s.trigger_key) ?? 0) + 1);
	const runCounts = new Map<string, number>();
	for (const r of (monthRuns.data ?? []) as Array<{ key: string }>) runCounts.set(r.key, (runCounts.get(r.key) ?? 0) + 1);
	const rights = editRights(sso, locationId, companyId);
	const applying = ((limits.data ?? []) as Array<{ company_id: string | null; location_id: string | null; user_id: string | null; monthly_runs: number | null }>).filter(
		(l) => l.location_id === locationId || (!l.location_id && l.company_id === companyId),
	);
	// The agency's limit for one account carries its email: at a client, only for the accounts of that client.
	const here = !rights.company && applying.some((l) => !l.location_id && l.user_id) ? (await peopleOfLocations(supabase, [locationId])).get(locationId) : null;
	const limitRows = applying.filter((l) => l.location_id || !l.user_id || rights.company || here?.has(l.user_id));
	const userIds = [...new Set(limitRows.map((l) => l.user_id).filter((x): x is string => !!x))];
	const emails = new Map<string, string>();
	if (userIds.length) {
		const { data } = await supabase.from("users").select("id, email").in("id", userIds);
		for (const u of (data ?? []) as Array<{ id: string; email: string | null }>) emails.set(u.id, u.email ?? "");
	}
	const forwards = forwardingSite(payerRows(backends, payer?.effective ?? DEFAULT_PAYER)) !== null;
	const paid = await loadPaidView(supabase, { companyId, locationId, admin: rights.company, forwards }).catch((e) => {
		console.warn("[highlevel-workflows] paid runs not read:", e instanceof Error ? e.message : e);
		return undefined;
	});
	const runPrice = await loadRunPrice(supabase, location, rights.company);
	type RunRow = { id: string; kind: string; key: string; status: string; error: string | null; created_at: string; charge?: string | null; unresumed?: string | null };
	// Paid runs that gave nothing are listed also when many newer ones were refused for them, with what each run's own
	// row does not say: it is Done when a file had no speech in it.
	const day = new Date(now.getTime() - 24 * 3600_000).toISOString();
	const fruitless = new Map((paid ? await paidForNothing(supabase, locationId, day).catch(() => []) : []).map((r) => [r.id, r.error]));
	const older = fruitless.size ? await runsHere().gte("created_at", day).in("result->>charge", [...fruitless.keys()]).order("created_at", { ascending: false }).limit(2 * PAID_LIMITS.failed) : null;
	const listed = new Map([...((recent.data ?? []) as RunRow[]), ...((older?.data ?? []) as RunRow[])].map((r) => [r.id, r]));
	return {
		configured: !!process.env.GHL_WORKFLOW_ACTION_SECRET,
		pauses: resumeUrl() !== null,
		triggers: TRIGGERS.map((t) => ({ key: t.key, name: t.name, workflows: subCounts.get(t.key) ?? 0 })),
		actions: ACTIONS.map((a) => ({ key: a.key, name: a.name, runsThisMonth: runCounts.get(a.key) ?? 0 })),
		runsThisMonth: (monthRuns.data ?? []).length,
		limits: limitRows.map((l) => ({
			scope: l.location_id ? "location" : "company",
			userId: l.user_id,
			userEmail: l.user_id ? (emails.get(l.user_id) ?? null) : null,
			monthlyRuns: l.monthly_runs,
		})),
		canEditLocation: rights.location,
		canEditCompany: rights.company,
		recentRuns: [...listed.values()].map((r) => ({
			id: r.id,
			kind: r.kind,
			key: r.key,
			status: r.status,
			error: [r.error ?? fruitless.get(r.charge ?? ""), r.unresumed && `Resume failed: ${r.unresumed}`].filter(Boolean).join(" ") || null,
			createdAt: r.created_at,
			paid: !!r.charge,
		})),
		backends,
		machinesMissing: missingForMachines(),
		hasAgency: !!companyId,
		payer,
		runPrice,
		paid: paid ?? null,
		paidUnread: paid === undefined,
	};
}

export interface PayerChange {
	/** "company": the agency's default for every location. "location": this location alone. */
	scope: "location" | "company";
	/** null: remove the rule (a location then follows the agency's default; the default goes back to "agency"). */
	payer: Payer | null;
}

/**
 * Set who pays for workflow runs: only an agency admin, for the agency's default or for one of its
 * locations. A location's own admin cannot move its cost onto the agency. An error message, or null.
 */
export async function saveWorkflowPayer(
	locationId: string,
	sso: GhlSsoContext | null,
	change: PayerChange,
	setBy: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<string | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return "This location is not connected.";
	if (!location.companyId) return "This location has no agency.";
	if (!editRights(sso, locationId, location.companyId).company) return "Only an agency admin can set who pays for workflow runs.";
	if (change.payer !== null && !isPayer(change.payer)) return "Choose the agency or the sub-account.";
	return savePayer(supabase, location.companyId, change.scope === "company" ? null : locationId, change.payer, setBy);
}

export interface PaidChange {
	/** "company": the agency's switch for every location. "location": this location's own. */
	scope: "location" | "company";
	/** null: this location follows the agency's switch again. Absent: the agency's switch stays as it is saved. */
	on?: boolean | null;
	/** The most the agency's paid runs may cost in a calendar month, in dollars as typed; null or empty: none. Absent: it stays as it is saved. The agency's only. */
	capUsd?: unknown;
}

/**
 * Turn paid runs on or off: only an agency admin, for the whole agency with its monthly limit, or for one
 * of its locations. An error message, or null.
 */
export async function saveWorkflowPaid(
	locationId: string,
	sso: GhlSsoContext | null,
	change: PaidChange,
	setBy: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<string | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return "This location is not connected.";
	if (!location.companyId) return "This location has no agency.";
	if (!editRights(sso, locationId, location.companyId).company) return "Only an agency admin can turn paid runs on or off.";
	const rule = await loadPaidRule(supabase, location.companyId, locationId).catch(() => undefined);
	if (rule === undefined) return "The setting could not be read. Try again in a minute.";
	if (rule === null) return "Paid runs are not offered on this site yet.";
	const { on, capUsd } = change;
	if (change.scope === "location") {
		if (on === undefined) return "Choose on or off.";
		if (on && rule.capMicros === null) return "Set the agency's monthly limit for paid runs first.";
		return savePaidRule(supabase, location.companyId, locationId, { allowed: on }, setBy);
	}
	if (on === undefined && capUsd === undefined) return null;
	const emptied = capUsd === null || capUsd === "";
	const capMicros = capUsd === undefined ? undefined : emptied ? null : microsFromUsd(capUsd);
	if (capMicros === null && !emptied) return "Enter the monthly limit as an amount in dollars, for example 50.";
	if ((on ?? rule.agencyOn) && (capMicros === undefined ? rule.capMicros : capMicros) === null) return PAID_NEEDS_CAP;
	return savePaidRule(supabase, location.companyId, null, { allowed: on, capMicros }, setBy);
}

export interface BackendChange {
	scope: "location" | "company";
	provider: string;
	/** What was pasted: apiKey, token, organization, url, secret. Empty to remove the connection. */
	values: Record<string, unknown> | null;
	/** A named key to replace or remove; absent for the scope's default connection, or for a new named key. */
	keyId?: string | null;
	/** With `values` and no keyId: add a named key with this name. */
	name?: string | null;
}

/** A named key's name as it is kept: one line, no longer than the dropdown shows. Null when it is empty or too long. */
export function cleanKeyName(v: unknown): string | null {
	const name = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
	return name && [...name].length <= KEY_NAME_MAX ? name : null;
}

const NAME_HINT = `Give the key a name of 1 to ${KEY_NAME_MAX} characters.`;

/**
 * The scope with the named key a change is for: an existing one by its id, or a new one by its name.
 * The scope as it is when the change is for its default connection.
 */
export async function namedScope(
	supabase: SupabaseClient,
	scope: BackendScope,
	provider: BackendProvider,
	change: Pick<BackendChange, "keyId" | "name" | "values">,
): Promise<{ scope: BackendScope; name: string | null } | { error: string }> {
	if (!change.keyId && !change.name) return { scope, name: null };
	// This site's own can be several of any provider they can be of: no step names one (house.ts).
	if (!(isHouseScope(scope) ? HOUSE_PROVIDERS : NAMED_KEY_PROVIDERS).includes(provider)) return { error: "Only Claude, OpenAI, Gemini and Hugging Face keys can have names." };
	const keys = await listNamedKeys(supabase, scope, provider);
	if (change.keyId) {
		const key = keys.find((k) => k.keyId === change.keyId);
		return key ? { scope: { ...scope, id: keyedScopeId(scope.id, key.keyId) }, name: key.name } : { error: "That named key is gone. Reload the page." };
	}
	const name = cleanKeyName(change.name);
	if (!name) return { error: NAME_HINT };
	if (!change.values) return { error: "Paste the key." };
	if (keys.some((k) => k.name.toLowerCase() === name.toLowerCase())) return { error: `There is already a key named ${name}. Choose another name, or replace that key.` };
	return { scope: { ...scope, id: keyedScopeId(scope.id, randomBytes(5).toString("hex")) }, name };
}

/** Rename a named key. Steps that chose it keep it. An error message, or null. */
export async function renameWorkflowKey(
	locationId: string,
	sso: GhlSsoContext | null,
	change: { scope: "location" | "company"; provider: string; keyId: string; name: string },
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<string | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return "This location is not connected.";
	if (!isBackendProvider(change.provider)) return "Unknown backend.";
	const rights = editRights(sso, locationId, location.companyId);
	if (change.scope === "company" ? !rights.company : !rights.location) {
		return change.scope === "company" ? "Only an agency admin can set the agency's backends." : "Only an admin of this location can set its backends.";
	}
	const own: BackendScope = change.scope === "company" ? { scope: "company", id: location.companyId as string } : { scope: "location", id: locationId };
	return renameScopeKey(supabase, own, change.provider, change.keyId, change.name);
}

/** The same for one of a scope's keys, once it is known who asks. */
export async function renameScopeKey(supabase: SupabaseClient, own: BackendScope, provider: BackendProvider, keyId: string, raw: unknown): Promise<string | null> {
	const name = cleanKeyName(raw);
	if (!name) return NAME_HINT;
	const keys = await listNamedKeys(supabase, own, provider);
	if (!keys.some((k) => k.keyId === keyId)) return "That named key is gone. Reload the page.";
	if (keys.some((k) => k.keyId !== keyId && k.name.toLowerCase() === name.toLowerCase())) return `There is already a key named ${name}.`;
	return renameNamedKey(supabase, { ...own, id: keyedScopeId(own.id, keyId) }, provider, name);
}

/** Connect, replace or remove one backend. Returns an error message, or null. */
export async function saveWorkflowBackend(
	locationId: string,
	sso: GhlSsoContext | null,
	change: BackendChange,
	setBy: string,
	supabase: SupabaseClient = getServiceSupabase(),
	fetchImpl: typeof fetch = fetch,
	/** Run on setBy's own key, read at each run, instead of keeping a copy (keys.ts linkKeyToWorkflow). */
	link: { name: string | null; connection?: string } | null = null,
): Promise<string | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return "This location is not connected.";
	if (!isBackendProvider(change.provider)) return "Unknown backend.";
	const rights = editRights(sso, locationId, location.companyId);
	if (change.scope === "company" ? !rights.company : !rights.location) {
		return change.scope === "company" ? "Only an agency admin can set the agency's backends." : "Only an admin of this location can set its backends.";
	}
	if (change.scope === "company" && !location.companyId) return "This location has no agency.";
	const target = await namedScope(
		supabase,
		change.scope === "company" ? { scope: "company", id: location.companyId as string } : { scope: "location", id: locationId },
		change.provider,
		change,
	);
	if ("error" in target) return target.error;
	return saveScopeBackend(supabase, target, change.provider, change.values, setBy, fetchImpl, link);
}

const HOUSE_PROVIDERS: readonly BackendProvider[] = [...HOUSE_MACHINES, ...HOUSE_AI];

/** Remove a scope's Hugging Face connection: its Space is no machine of the scope any more, and is paused in its account. An error message, or null. */
async function disconnectSpace(supabase: SupabaseClient, scope: BackendScope, fetchImpl: typeof fetch): Promise<string | null> {
	const still = `Hugging Face is still connected: ${siteName()}'s database did not answer. Try again in a minute.`;
	let space: ConnectedSpace | null;
	try {
		space = await connectedSpace(supabase, scope.scope, scope.id);
	} catch {
		return still;
	}
	if (!(await disableWorkflowMachine(supabase, scope.scope, scope.id))) return still;
	const paused = !space || (await pauseSpace(space, fetchImpl));
	const problem = await removeBackend(supabase, scope, "huggingface");
	if (problem) return problem;
	return space && !paused
		? `Hugging Face is disconnected and its Space gets no more work, but Hugging Face did not confirm that the Space is paused. If it runs on paid hardware, pause it there: huggingface.co/spaces/${space.repo}`
		: null;
}

/**
 * Connect, replace or remove (no `values`) one backend of a scope: an agency's, a location's, or one of this
 * site's own for paid runs (houseScope). The caller has checked who may. An error message, or null.
 */
export async function saveScopeBackend(
	supabase: SupabaseClient,
	target: { scope: BackendScope; name: string | null },
	provider: BackendProvider,
	values: Record<string, unknown> | null,
	setBy: string,
	fetchImpl: typeof fetch = fetch,
	link: { name: string | null } | null = null,
	/** Their accounts at Clore and SaladCloud: a test puts something of its own in their place. */
	pools: PoolDeps = {},
): Promise<string | null> {
	const scope = target.scope;
	const deps: PoolDeps = {
		salad: (key, organization, project) => saladApi(key, organization, project, fetchImpl),
		prepareSalad: (group) => prepareSaladGroup(group, fetchImpl),
		...pools,
	};
	const house = isHouseScope(scope);
	if (house && (link || !HOUSE_PROVIDERS.includes(provider))) return "Paid runs use Claude, OpenAI, Gemini, Clore or Hugging Face, each with a key pasted here.";
	if (!values) {
		if (provider === "huggingface") return disconnectSpace(supabase, scope, fetchImpl);
		if (provider === "clore" || provider === "salad") {
			// Their Clore rentals are cancelled and their SaladCloud group deleted, and the connection goes only
			// once the provider confirmed it. Until then it is kept, turned off and marked closing: its key is the
			// only way to cancel what is left, and upkeep tries again every few minutes, then removes it.
			// Forgetting it now would leave machines billing them.
			const { closing, stillOn, elsewhere } = await closeScopePoolsForUninstall(supabase, scope, deps, Date.now(), { provider, why: "Disconnected" });
			const label = provider === "clore" ? "Clore" : "SaladCloud";
			if (closing.length === 0) return elsewhere ? `${label} is disconnected. ${elsewhere}` : null;
			if (stillOn.length > 0) return `${label} is still connected and its machines go on: ${siteName()}'s database did not answer. Try again in a minute.`;
			return `${label} did not confirm that every machine was cancelled. The connection is turned off and kept so ${siteName()} can keep trying; it disappears here once they are gone. Check your ${label} account if it is still listed in an hour.`;
		}
		return removeBackend(supabase, scope, provider);
	}
	// An agency or a location also keeps files in its Hugging Face account, which needs no machine: there the
	// address its Space is told is enough (prepareWorkflowSpace).
	const wait = MACHINE_PROVIDERS.includes(provider) && (house || provider !== "huggingface") ? noMachinesYet() : null;
	if (wait) return `The key was not saved. ${wait}`;
	const checked = await checkBackend(provider, values, fetchImpl);
	if ("error" in checked) return checked.error;
	if (HOUSE_AI.includes(provider)) {
		// The models a person chose stay when the key is replaced by one that can use them too: what a run costs is the
		// model's price. With a list that could not be read they stay as well: the first run shows it.
		const before = await loadBackendDetails(supabase, scope, provider).catch(() => null);
		if (!before) return `The key was not saved: ${siteName()} could not read which models were chosen for the earlier one. Try again in a minute.`;
		const { [DEFAULT_MODEL_DETAIL]: newest, ...rest } = checked.details;
		const keep = (detail: string, model: string | null | undefined) => (model && (checked.models?.includes(model) ?? true) ? { [detail]: model } : {});
		checked.details = {
			...rest,
			// Paid runs have no model that nobody picked.
			...(house ? keep(DEFAULT_MODEL_DETAIL, before[DEFAULT_MODEL_DETAIL]) : newest ? { [DEFAULT_MODEL_DETAIL]: newest } : {}),
			...Object.assign({}, ...WORKFLOW_KEY_JOBS.map((job) => keep(workflowModelDetail(job), chosenWorkflowModel(before, job)))),
		};
	}
	let earlier: ConnectedSpace | null = null;
	if (provider === "huggingface") {
		// Their own copy of our worker Space, made in their account with their token (stage 3).
		if (!checked.accountName) return "Hugging Face did not say whose token this is. Try again in a minute.";
		let repo: string;
		try {
			earlier = await connectedSpace(supabase, scope.scope, scope.id);
			repo = await spaceRepoFor(supabase, checked.accountName, scope.scope, scope.id, earlier);
		} catch {
			return `The key was not saved: ${siteName()}'s database did not answer. Try again in a minute.`;
		}
		const space = await prepareWorkflowSpace({ token: checked.secret, account: checked.accountName, scope: scope.scope, id: scope.id, repo }, fetchImpl);
		if ("error" in space) return space.error;
		checked.details = { ...checked.details, ...space.details };
	}
	let undo: (() => Promise<void>) | undefined;
	if (provider === "clore" || provider === "salad") {
		// Their machines (stage 4): how many to keep ready, at most, and an optional monthly cap.
		const pool = await connectPool(supabase, provider, scope, { key: checked.secret, organization: checked.details.organization, typed: values }, deps);
		if ("error" in pool) return pool.error;
		checked.details = { ...checked.details, ...pool.details };
		undo = pool.undo;
	}
	const problem = await saveBackend(supabase, scope, provider, checked, setBy, link, target.name);
	if (problem) {
		await undo?.();
		return problem;
	}
	if (provider === "huggingface") {
		// The Space that worked until now may be in somebody else's account. After the save: the site then calls the new one.
		const off = await disableWorkflowMachine(supabase, scope.scope, scope.id);
		// Its key was in the connection that is replaced: nothing can pause it later.
		if (earlier && earlier.repo !== checked.details.space && !(await pauseSpace(earlier, fetchImpl))) {
			console.warn(`[highlevel-workflows] the earlier Space ${earlier.repo} of ${scope.scope} ${scope.id} was not paused`);
		}
		if (!off) {
			return `Hugging Face is connected, but ${siteName()}'s database did not answer when the Space of the earlier connection was to be turned off, so it may still be given work. Connect the same account again in a minute.`;
		}
	}
	return null;
}

/** A scope's AI key, for one who may change that scope's backends; an error message otherwise. */
async function editableKeyRef(
	supabase: SupabaseClient,
	locationId: string,
	sso: GhlSsoContext | null,
	scope: "location" | "company",
	provider: string,
	keyId: string | null = null,
): Promise<WorkflowKeyRef | { error: string }> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return { error: "This location is not connected." };
	if (provider !== "anthropic" && provider !== "openai" && provider !== "gemini") return { error: "Only AI keys have models to choose." };
	const rights = editRights(sso, locationId, location.companyId);
	if (scope === "company" ? !rights.company : !rights.location) {
		return { error: scope === "company" ? "Only an agency admin can set the agency's backends." : "Only an admin of this location can set its backends." };
	}
	if (scope === "company" && !location.companyId) return { error: "This location has no agency." };
	if (keyId && !KEY_ID_RE.test(keyId)) return { error: "That named key is gone. Reload the page." };
	return { scope, id: keyedScopeId(scope === "company" ? (location.companyId as string) : locationId, keyId), provider };
}

/** The models a scope's AI key can use, for choosing one per job. */
export async function listWorkflowKeyModels(
	locationId: string,
	sso: GhlSsoContext | null,
	scope: "location" | "company",
	provider: string,
	supabase: SupabaseClient = getServiceSupabase(),
	keyId: string | null = null,
): Promise<{ models: OwnKeyModel[] } | { error: string }> {
	const ref = await editableKeyRef(supabase, locationId, sso, scope, provider, keyId);
	if ("error" in ref) return ref;
	try {
		return { models: await listScopeModels(supabase, ref) };
	} catch (e) {
		return { error: e instanceof OwnKeyAccountError ? e.message : "The provider did not list its models; try again in a minute." };
	}
}

export interface ModelChange {
	scope: "location" | "company";
	provider: string;
	/** clipping, contentWriting or translation. */
	job: string;
	/** A model the key can use; null or empty for the key's default. */
	model: string | null;
	/** A named key of the scope's; absent for its default one. */
	keyId?: string | null;
}

/** Choose the model a scope's AI key writes one kind of workflow job with. An error message, or null. */
export async function saveWorkflowKeyModel(
	locationId: string,
	sso: GhlSsoContext | null,
	change: ModelChange,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<string | null> {
	if (!isWorkflowKeyJob(change.job)) return "Unknown kind of work.";
	const model = change.model ? cleanModelId(change.model) : null;
	if (change.model && !model) return "That is not a model name.";
	const ref = await editableKeyRef(supabase, locationId, sso, change.scope, change.provider, change.keyId);
	if ("error" in ref) return ref.error;
	if (model) {
		// Only a model the key can use; when the list cannot be read now, the choice is kept and a bad one fails at the run.
		const listed = await listScopeModels(supabase, ref).catch(() => null);
		if (listed && listed.length > 0 && !listed.some((m) => m.id === model)) return "This key cannot use that model.";
	}
	return setScopeModel(supabase, ref, change.job, model);
}

export interface PoolChange {
	scope: "location" | "company";
	provider: string;
	/** keep, max, cap (empty for none). */
	values: Record<string, unknown>;
}

/** Change a Clore or SaladCloud pool's sizes or cap without pasting the key again. */
export async function saveWorkflowPool(
	locationId: string,
	sso: GhlSsoContext | null,
	change: PoolChange,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<string | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return "This location is not connected.";
	if (change.provider !== "clore" && change.provider !== "salad") return "Only Clore and SaladCloud have machines to size.";
	const rights = editRights(sso, locationId, location.companyId);
	if (change.scope === "company" ? !rights.company : !rights.location) {
		return change.scope === "company" ? "Only an agency admin can set the agency's backends." : "Only an admin of this location can set its backends.";
	}
	if (change.scope === "company" && !location.companyId) return "This location has no agency.";
	return resizePool(
		supabase,
		change.provider,
		change.scope === "company" ? { scope: "company", id: location.companyId as string } : { scope: "location", id: locationId },
		change.values,
	);
}

export interface LimitChange {
	scope: "location" | "company";
	/** Empty: the total for the location (or agency). An email: that account's share. */
	userEmail?: string | null;
	/** null or empty: no limit (the row is removed). */
	monthlyRuns: number | null;
}

/** Save one limit. Returns an error message, or null. */
export async function saveWorkflowLimit(
	locationId: string,
	sso: GhlSsoContext | null,
	change: LimitChange,
	setBy: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<string | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return "This location is not connected.";
	const rights = editRights(sso, locationId, location.companyId);
	if (change.scope === "company" ? !rights.company : !rights.location) {
		return change.scope === "company" ? "Only an agency admin can set the agency's limits." : "Only an admin of this location can set its limits.";
	}
	const runs = change.monthlyRuns;
	if (runs !== null && (!Number.isInteger(runs) || runs < 0 || runs > 10_000_000)) return "The limit must be a whole number of runs.";
	let userId: string | null = null;
	let unlinked: string | null = null;
	const email = change.userEmail?.trim().toLowerCase();
	if (email) {
		const { data } = await supabase.from("users").select("id").ilike("email", email).limit(1).maybeSingle();
		userId = (data as { id?: string } | null)?.id ?? null;
		// The agency's limit may be for an account of any of its locations.
		const agencys = change.scope === "company";
		const linked = !!userId && ((await mayUseLocation(supabase, userId, locationId)) || (agencys && (await linkedToSubaccount(userId, location.companyId, null, "address"))));
		if (!linked) unlinked = `No account with that email is linked to this ${agencys ? "agency" : "location"}.`;
		// A limit can still be taken from an account that has left.
		if (unlinked && (!userId || runs !== null)) return unlinked;
	}
	const scope =
		change.scope === "company"
			? { company_id: location.companyId, location_id: null }
			: { company_id: null, location_id: locationId };
	if (change.scope === "company" && !location.companyId) return "This location has no agency.";
	// Remove the old row for this scope, then write the new one (the unique index is on expressions).
	let del = supabase.from("ghl_workflow_limits").delete();
	del = scope.location_id ? del.eq("location_id", scope.location_id) : del.eq("company_id", scope.company_id as string).is("location_id", null);
	del = userId ? del.eq("user_id", userId) : del.is("user_id", null);
	const { data: removed, error: delError } = await del.select("id");
	if (delError) return delError.message;
	if (runs === null) return removed?.length ? null : unlinked;
	const { error } = await supabase.from("ghl_workflow_limits").insert({ ...scope, user_id: userId, monthly_runs: runs, set_by: setBy });
	return error ? error.message : null;
}
