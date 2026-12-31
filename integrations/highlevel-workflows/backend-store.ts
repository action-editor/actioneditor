/**
 * The workflow backends an agency or a location connected:
 * kept in
 * ghl_workflow_backends, secrets sealed per row. Who may change them is
 * decided by the caller (settings.ts, editRights). Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { checkComputeKey, readKeyFields } from "@/lib/compute/providers";
import { getComputeSecrets } from "@/lib/compute/store";
import { open as openSealed, seal } from "@/lib/credentials/seal";
import { readKeyRows } from "@/lib/keys/named";
import { OwnKeyAccountError, openOwnKeyForShare, ownKeyFailure } from "@/lib/llm/own-keys";
import { isHouseKeyRef, type WorkflowKeyRef } from "@/lib/llm/own-keys/job-tools";
import { clampMaxTokens, type OwnKeyCompletion, OwnKeyProviderError, REASONING_HEADROOM_TOKENS } from "@/lib/llm/own-keys/provider";
import { isOwnKeyProviderId, type OwnKeyModel, type OwnKeyRequest } from "@/lib/llm/own-keys/uses";
import {
	DEFAULT_MODEL_DETAIL,
	WORKFLOW_KEY_JOBS,
	type WorkflowKeyJob,
	type WorkflowKeyUsage,
	workflowBilledTo,
	workflowJobModel,
	workflowModelDetail,
} from "@/lib/llm/own-keys/workflow-models";
import { defaultModelOf } from "@/lib/llm/own-keys/default-model";
import { missingForMachines, noMachinesYet } from "@/lib/fleet/own-cloud";
import { keyedScopeId, splitKeyedScopeId, WORKFLOW_HOUSE } from "@/lib/fleet/workflow-stamp";
import { ownKeyProvider } from "@/lib/llm/own-keys/providers";
import { type PublicRequestDeps, PublicUrlRefused, requestPublicUrl } from "@/lib/rss/public-url";
import { accountRef } from "@/lib/site/paid-accounts";
import { HIGHLEVEL_WAY } from "@/lib/site/paid-ways";
import { refreshSiteSettings, siteSettings, siteSettingsLoaded } from "@/lib/site/settings";
import type { WorkflowPriceKey } from "@/lib/site/workflow-paid";
import { type BackendProvider, type BackendRow, FORWARDED_HEADER, MACHINE_PROVIDERS, SENDS_ON_HEADER } from "./backends";
import { text } from "./logic";
import { WORKFLOW_SECRET_HEADER_NAME } from "./modules";
import { HOUSE_AI, type House, type HouseRow, houseAccounts, houseOf, PAID_AI_LOST_ANSWER, spendMonthOf } from "./paid";
import { beginAiCall, endAiCall, noteAiAccount, paidAccountLoad } from "./paid-store";

const PURPOSE = "ghl-workflow-backends";
const FORWARD_TIMEOUT_MS = 25_000;

export interface BackendScope {
	scope: "company" | "location";
	/** The company id or the location id, by scope; a named key of the scope's as keyedScopeId. */
	id: string;
}

/** This site's own connections, which only paid runs use (paid.ts). The site's owner keeps them in /admin → Paid workflow runs. */
export const HOUSE_SCOPE: BackendScope = { scope: "company", id: WORKFLOW_HOUSE };

/** One of them: the first at its provider, or a further account by its key id (lib/site/paid-accounts.ts). */
export function houseScope(keyId?: string | null): BackendScope {
	return { ...HOUSE_SCOPE, id: keyedScopeId(HOUSE_SCOPE.id, keyId) };
}

type ScopedQuery<Q> = { eq(column: string, value: string): Q; is(column: string, value: null): Q };

/** Narrow a query on ghl_workflow_backends to one scope's own rows: its default connections, or the named key in its id. */
export function onlyScope<Q extends ScopedQuery<Q>>(q: Q, scope: BackendScope): Q {
	const { id, keyId } = splitKeyedScopeId(scope.id);
	const own = scope.scope === "company" ? q.eq("company_id", id).is("location_id", null) : q.eq("location_id", id);
	return own.eq("key_id", keyId);
}

/** A stored row's scope, with its named key in the id. */
export function rowScope(row: { company_id: string | null; location_id: string | null; key_id?: string | null }): BackendScope {
	return row.location_id
		? { scope: "location", id: keyedScopeId(row.location_id, row.key_id) }
		: { scope: "company", id: keyedScopeId(row.company_id as string, row.key_id) };
}

function aad(scope: BackendScope, provider: BackendProvider): string {
	return `${scope.scope}:${scope.id}:${provider}`;
}

/**
 * In a row's details: the person whose own key on the account the connection runs on. Such a row
 * keeps no copy (its secret_sealed is empty): every run reads that person's key as it is now, so
 * removing or replacing it there changes the workflows at once, and the cost is on their key.
 */
export const LINKED_USER = "linkedUser";
/** Beside it: which of that person's keys (lib/keys/named.ts); absent for their first one. */
export const LINKED_KEY = "linkedKey";

/** Who a linked connection runs on, as a page shows it: their name and whether it is the viewer. */
export interface LinkedKey {
	name: string | null;
	you: boolean;
	/** Which of the viewer's own keys it is; absent for somebody else's. */
	connection?: string;
}

function linkedUserOf(details: Record<string, string> | null | undefined): string | null {
	const id = details?.[LINKED_USER];
	return typeof id === "string" && id ? id : null;
}

const LINK_LABEL: Record<string, string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini", huggingface: "Hugging Face", clore: "Clore", salad: "SaladCloud" };

/** The linked person's key as it is now; OwnKeyAccountError "no_key" when they removed it. */
async function openLinkedKey(supabase: SupabaseClient, userId: string, provider: BackendProvider, connection: string): Promise<string> {
	const gone = () => new OwnKeyAccountError("no_key", `The ${LINK_LABEL[provider] ?? provider} key these workflows ran on was removed by its owner.`);
	if (isOwnKeyProviderId(provider)) {
		try {
			return await openOwnKeyForShare(supabase, userId, provider, connection);
		} catch (e) {
			if (e instanceof OwnKeyAccountError && e.code === "no_key") throw gone();
			throw e;
		}
	}
	if (provider === "huggingface" || provider === "clore" || provider === "salad") {
		const conn = await getComputeSecrets(supabase, userId, provider, { connection }).catch(() => null);
		const secret = conn?.method === "key" ? conn.secrets[provider === "huggingface" ? "token" : "apiKey"] : undefined;
		if (!secret) throw gone();
		return secret;
	}
	throw new Error(`A ${provider} connection cannot run on a person's key.`);
}

/** A stored row's key: its own sealed copy, or the linked person's key read now. */
export async function openRowSecret(
	supabase: SupabaseClient,
	row: { company_id: string | null; location_id: string | null; key_id?: string | null; provider: string; secret_sealed: string; details: Record<string, string> | null },
): Promise<string> {
	const provider = row.provider as BackendProvider;
	const linked = linkedUserOf(row.details);
	if (linked) return openLinkedKey(supabase, linked, provider, row.details?.[LINKED_KEY] ?? "");
	return openSealed(PURPOSE, aad(rowScope(row), provider), row.secret_sealed);
}

/** One connection as the settings page shows it: never the secret. */
export interface BackendView {
	scope: "company" | "location";
	provider: BackendProvider;
	/** A named key's id and name; null for the scope's default connection. */
	keyId: string | null;
	keyName: string | null;
	accountName: string | null;
	hint: string;
	status: "ok" | "unchecked" | "needs_reconnect";
	message: string | null;
	/** Non-secret fields: a site's address, SaladCloud's organization. */
	details: Record<string, string>;
	updatedAt: string;
	/** Runs on a person's own key (a link, not a copy); null for a key pasted for the scope. */
	linked: LinkedKey | null;
	/** An AI key's workflow calls over the last 30 days; null for other providers or when it could not be read. */
	usage: WorkflowKeyUsage | null;
}

interface StoredRow {
	company_id: string | null;
	location_id: string | null;
	key_id: string;
	key_name: string | null;
	provider: BackendProvider;
	secret_sealed: string;
	details: Record<string, string> | null;
	account_name: string | null;
	hint: string | null;
	status: BackendView["status"];
	message: string | null;
	updated_at: string;
	set_by: string | null;
}

const STORED_COLUMNS = "company_id, location_id, key_id, key_name, provider, secret_sealed, details, account_name, hint, status, message, updated_at, set_by";

async function loadStored(supabase: SupabaseClient, companyId: string | null, locationId: string): Promise<StoredRow[]> {
	const filters = [`location_id.eq.${locationId}`];
	if (companyId) filters.push(`company_id.eq.${companyId}`);
	const { data, error } = await supabase
		.from("ghl_workflow_backends")
		.select(STORED_COLUMNS)
		.or(filters.join(","));
	if (error) throw new Error(`workflow backends: ${error.message}`);
	const rows = ((data ?? []) as StoredRow[]).filter((r) => r.location_id === locationId || (!r.location_id && !!companyId && r.company_id === companyId));
	return markLinkedRows(supabase, rows);
}

/**
 * A linked row is only as good as the person's key it points at: its hint and status are read
 * from that key now. When they removed it, the row needs a new key and workflows end at Limit reached.
 */
async function markLinkedRows(supabase: SupabaseClient, rows: StoredRow[]): Promise<StoredRow[]> {
	const users = [...new Set(rows.map((r) => linkedUserOf(r.details)).filter((u): u is string => !!u))];
	if (users.length === 0) return rows;
	type AiRow = { user_id: string; provider: string; hint: string | null; status: string; last_error: string | null };
	type ComputeRow = { user_id: string; provider: string; method: string; hint: string | null; status: string };
	const [ai, compute] = await Promise.all([
		readKeyRows<AiRow>(supabase, "user_llm_keys", users, null, "user_id, provider, hint, status, last_error"),
		readKeyRows<ComputeRow>(supabase, "compute_connections", users, null, "user_id, provider, method, hint, status"),
	]);
	const live = new Map<string, { hint: string | null; ok: boolean; message: string | null }>();
	for (const k of ai.rows) {
		live.set(`${k.user_id}:${k.provider}:${k.connection ?? ""}`, { hint: k.hint, ok: k.status !== "refused", message: k.status === "refused" ? k.last_error : null });
	}
	for (const c of compute.rows) {
		if (c.method === "key") live.set(`${c.user_id}:${c.provider}:${c.connection ?? ""}`, { hint: c.hint, ok: c.status !== "needs_reconnect", message: null });
	}
	// A failed read leaves the rows as they are rather than calling every link broken.
	if (ai.error || compute.error) return rows;
	return rows.map((r) => {
		const user = linkedUserOf(r.details);
		if (!user) return r;
		const key = live.get(`${user}:${r.provider}:${r.details?.[LINKED_KEY] ?? ""}`);
		const label = LINK_LABEL[r.provider] ?? r.provider;
		if (!key) return { ...r, status: "needs_reconnect", message: `The ${label} key these workflows ran on was removed by its owner.` };
		const hint = key.hint ? (key.hint.startsWith("…") ? key.hint : `…${key.hint.slice(-4)}`) : r.hint;
		return key.ok ? { ...r, hint, status: "ok", message: null } : { ...r, hint, status: "needs_reconnect", message: key.message ?? `${label} did not accept the key.` };
	});
}

/** The rows that apply to a location, for the action handler. */
export async function loadBackendRows(supabase: SupabaseClient, companyId: string | null, locationId: string): Promise<BackendRow[]> {
	// The address may be one of the site's settings. Until this server could read those, no step is refused for it.
	const wait = siteSettingsLoaded() ? noMachinesYet() : null;
	return (await loadStored(supabase, companyId, locationId)).map((r) => ({
		scope: rowScope(r).scope,
		provider: r.provider,
		status: r.status,
		...(r.key_id ? { keyId: r.key_id, keyName: r.key_name } : {}),
		...(wait && MACHINE_PROVIDERS.includes(r.provider) ? { wait } : {}),
	}));
}

export async function loadBackendViews(
	supabase: SupabaseClient,
	companyId: string | null,
	locationId: string,
	/** The person looking, so a link to their own key says "you". */
	viewerId: string | null = null,
): Promise<BackendView[]> {
	return asViews(supabase, await loadStored(supabase, companyId, locationId), viewerId);
}

/**
 * This site's own accounts for paid runs that are sold in one way, as a step needs them: without its machines while they
 * could not work for it (missingForMachines), so they are not offered and nothing is put aside for them. `stored`: the
 * rows they were made of, in the same places. Throws when they, or what the site's owner set for them, cannot be read.
 */
async function readHouse(supabase: SupabaseClient, way: string): Promise<{ house: House; stored: StoredRow[] }> {
	await refreshSiteSettings();
	// By the defaults, which are all a new server has until its first read, an account that is switched off would be used.
	if (!siteSettingsLoaded()) throw new Error("the site's settings could not be read");
	const saved = siteSettings().workflowPaidAccounts;
	const there = await loadHouseStored(supabase);
	const stored = missingForMachines().length > 0 ? there.filter((r) => !MACHINE_PROVIDERS.includes(r.provider)) : there;
	const accounts = stored.map((r) => ({ ...r, keyId: r.key_id }));
	const limited = accounts.some((a) => saved?.rules?.[accountRef(a.provider, a.keyId)]?.runs !== undefined);
	return { house: houseOf(accounts, limited ? await paidAccountLoad(supabase) : null, saved, way), stored };
}

export async function loadHouse(supabase: SupabaseClient, way: string = HIGHLEVEL_WAY): Promise<House> {
	return (await readHouse(supabase, way)).house;
}

/** The same as /admin shows them: hints and statuses, never a key. */
export async function loadHouseViews(supabase: SupabaseClient): Promise<BackendView[]> {
	return asViews(supabase, await loadHouseStored(supabase), null);
}

/** The names of all that are connected (accountRef), also while this site's machines could not work. */
export async function houseRefs(supabase: SupabaseClient): Promise<Set<string>> {
	return new Set((await loadHouseStored(supabase)).map((r) => accountRef(r.provider, r.key_id)));
}

/** Every one of them, oldest first. */
async function loadHouseStored(supabase: SupabaseClient): Promise<StoredRow[]> {
	const { data, error } = await supabase
		.from("ghl_workflow_backends")
		.select(STORED_COLUMNS)
		.eq("company_id", WORKFLOW_HOUSE)
		.is("location_id", null)
		.order("created_at", { ascending: true });
	if (error) throw new Error(`workflow backends of this site: ${error.message}`);
	return (data ?? []) as StoredRow[];
}

/** What is kept with a scope's connection, the parts no page shows too; empty when it has none. Throws when it cannot be read. */
export async function loadBackendDetails(supabase: SupabaseClient, scope: BackendScope, provider: BackendProvider): Promise<Record<string, string>> {
	let q = supabase.from("ghl_workflow_backends").select("details").eq("provider", provider);
	q = onlyScope(q, scope);
	const { data, error } = await q.maybeSingle();
	if (error) throw new Error(`workflow backend not read: ${error.message}`);
	return (data as { details: Record<string, string> | null } | null)?.details ?? {};
}

/** What a page may show of a connection's details, besides the model chosen for each job. The rest is upkeep's own: link codes, marks, times. */
const SHOWN_DETAILS: ReadonlySet<string> = new Set([
	"url",
	"space",
	"organization",
	"project",
	DEFAULT_MODEL_DETAIL,
	// Rented machines (pool.ts): their sizes, what they are and cost, and what upkeep last said.
	"keep",
	"max",
	"mediaKeep",
	"mediaMax",
	"cap",
	"spendUsd",
	"spendMonth",
	"gpu",
	"mediaGpu",
	"closing",
	"note",
	"rentError",
	"cancelError",
	"mediaNote",
	"mediaRentError",
	"mediaCancelError",
	"otherAccountNote",
	// When one of this site's own last lost a run by being late, and when it last had no graphics-card minutes left (house.ts).
	"lateAt",
	"minutesOutAt",
	...WORKFLOW_KEY_JOBS.map(workflowModelDetail),
]);

/** The rent kept from an earlier month is not this month's: a page shows none until upkeep has counted. */
function shownDetails(details: Record<string, string> | null): Record<string, string> {
	const old = details?.spendMonth !== spendMonthOf(Date.now());
	return Object.fromEntries(Object.entries(details ?? {}).filter(([k]) => SHOWN_DETAILS.has(k) && !(old && k === "spendUsd")));
}

async function asViews(supabase: SupabaseClient, stored: StoredRow[], viewerId: string | null): Promise<BackendView[]> {
	const usage = await loadWorkflowUsage(supabase, stored);
	return stored.map((r) => ({
		scope: rowScope(r).scope,
		provider: r.provider,
		keyId: r.key_id || null,
		keyName: r.key_name,
		accountName: r.account_name,
		hint: r.hint ?? "",
		status: r.status,
		message: r.message,
		details: shownDetails(r.details),
		updatedAt: r.updated_at,
		linked: linkedView(r, viewerId),
		usage: isOwnKeyProviderId(r.provider) && usage ? (usage.get(`${workflowBilledTo(rowScope(r).scope, rowScope(r).id)}|${r.provider}`) ?? ZERO_USAGE) : null,
	}));
}

function linkedView(r: StoredRow, viewerId: string | null): LinkedKey | null {
	const user = linkedUserOf(r.details);
	if (!user) return null;
	const you = !!viewerId && user === viewerId;
	return { name: r.account_name, you, ...(you ? { connection: r.details?.[LINKED_KEY] ?? "" } : {}) };
}

const ZERO_USAGE: WorkflowKeyUsage = { calls: 0, inputTokens: 0, outputTokens: 0 };
const USAGE_DAYS = 30;
/** More rows than this in 30 days are not summed: the count says "at least". */
const USAGE_ROWS = 20_000;
/** The most rows the database answers at once. */
const USAGE_PAGE = 1_000;

/** The workflow calls on these rows' AI keys over the last 30 days, by `billed_to|provider`; null when unreadable. */
async function loadWorkflowUsage(supabase: SupabaseClient, stored: readonly StoredRow[]): Promise<Map<string, NonNullable<BackendView["usage"]>> | null> {
	const billed = [...new Set(stored.filter((r) => isOwnKeyProviderId(r.provider)).map((r) => workflowBilledTo(rowScope(r).scope, rowScope(r).id)))];
	if (billed.length === 0) return new Map();
	const since = new Date(Date.now() - USAGE_DAYS * 86_400_000).toISOString();
	const sums = new Map<string, NonNullable<BackendView["usage"]>>();
	for (let from = 0; from < USAGE_ROWS; from += USAGE_PAGE) {
		const { data, error } = await supabase
			.from("provider_usage")
			.select("billed_to, provider, input_units, output_units")
			.in("billed_to", billed)
			.gte("created_at", since)
			.order("id")
			.range(from, from + USAGE_PAGE - 1);
		if (error) return null;
		const rows = (data ?? []) as Array<{ billed_to: string; provider: string; input_units: number | string; output_units: number | string }>;
		for (const u of rows) {
			const k = `${u.billed_to}|${u.provider}`;
			const s = sums.get(k) ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
			s.calls += 1;
			s.inputTokens += Number(u.input_units) || 0;
			s.outputTokens += Number(u.output_units) || 0;
			sums.set(k, s);
		}
		if (rows.length < USAGE_PAGE) return sums;
	}
	for (const s of sums.values()) s.atLeast = true;
	return sums;
}

type Checked = { secret: string; details: Record<string, string>; accountName: string | null; hint: string; status: "ok" | "unchecked"; /** What an AI key can use; absent when its list could not be read. */ models?: string[] };

function lastFour(v: string): string {
	return v.length >= 8 ? `…${v.slice(-4)}` : "";
}

/** Check what was pasted with the provider itself; an error message when it is refused. */
export async function checkBackend(
	provider: BackendProvider,
	input: Record<string, unknown>,
	fetchImpl: typeof fetch = fetch,
): Promise<Checked | { error: string }> {
	const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string).trim() : "");
	switch (provider) {
		case "anthropic":
		case "openai":
		case "gemini": {
			const key = str("apiKey");
			const p = ownKeyProvider(provider);
			if (!key || !p.looksLikeKey(key)) return { error: `That does not look like a ${p.label} key.` };
			try {
				const models = await p.listModels(key);
				// Claude starts on its newest Opus, other providers on the first model they list; each job can pick another.
				const model = defaultModelOf(provider, models);
				return { secret: key, details: model ? { model } : {}, accountName: null, hint: lastFour(key), status: "ok", models: models.map((m) => m.id) };
			} catch (e) {
				if (e instanceof OwnKeyProviderError && e.kind === "key_refused") return { error: `${p.label} did not accept that key.` };
				return { secret: key, details: {}, accountName: null, hint: lastFour(key), status: "unchecked" };
			}
		}
		case "huggingface":
		case "clore":
		case "salad": {
			const fields = readKeyFields(provider, input);
			if (!fields.ok) return { error: `Check the ${fields.field} field.` };
			const check = await checkComputeKey(provider, fields.values, fetchImpl);
			if (!check.ok) return { error: check.message };
			const secretField = provider === "huggingface" ? "token" : "apiKey";
			const details: Record<string, string> = {};
			if (provider === "salad") details.organization = fields.values.organization;
			return {
				secret: fields.values[secretField],
				details,
				accountName: check.account?.name ?? null,
				hint: lastFour(fields.values[secretField]),
				status: check.checked ? "ok" : "unchecked",
			};
		}
		case "site": {
			let url: URL;
			try {
				url = new URL(str("url"));
			} catch {
				return { error: "Give your Action Editor site's address, starting with https://." };
			}
			if (url.protocol !== "https:") return { error: "The site's address must start with https://." };
			const secret = str("secret");
			if (secret.length < 16) return { error: "Paste your site's workflow secret (GHL_WORKFLOW_ACTION_SECRET)." };
			const site = url.origin;
			// The portal-test shape: a site that knows it answers 200 with test: true and runs nothing.
			try {
				const res = await requestPublicUrl(`${site}/api/highlevel-workflows/actions?action=account_status`, {
					method: "POST",
					headers: { "content-type": "application/json", [WORKFLOW_SECRET_HEADER_NAME]: secret, [FORWARDED_HEADER]: "1" },
					body: "{}",
					signal: AbortSignal.timeout(15_000),
				});
				const body = (await res.json().catch(() => null)) as { test?: unknown } | null;
				if (res.status === 401) return { error: "Your site did not accept that secret." };
				if (res.status === 404) return { error: "That site has no HighLevel workflow actions. Is it an Action Editor site?" };
				if (!res.ok || body?.test !== true) return { error: `Your site answered ${res.status}; it may need updating to the latest Action Editor.` };
			} catch (e) {
				if (e instanceof PublicUrlRefused) return { error: "That address is not a public website." };
				return { error: "Could not reach that site; try again in a minute." };
			}
			return { secret, details: { url: site }, accountName: url.host, hint: lastFour(secret), status: "ok" };
		}
	}
}

/** Keep a checked connection for a scope, replacing the scope's earlier one for that provider (and, for a named key, that key). */
export async function saveBackend(
	supabase: SupabaseClient,
	scope: BackendScope,
	provider: BackendProvider,
	checked: Checked,
	setBy: string,
	/** Run on setBy's own key instead of keeping a copy: `name` is shown with the connection, `connection` is which key. */
	link: { name: string | null; connection?: string } | null = null,
	/** A named key's name, when the scope's id carries one. */
	keyName: string | null = null,
): Promise<string | null> {
	const { id, keyId } = splitKeyedScopeId(scope.id);
	const values = {
		key_name: keyId ? keyName : null,
		secret_sealed: link ? "" : seal(PURPOSE, aad(scope, provider), checked.secret),
		details: link ? { ...checked.details, [LINKED_USER]: setBy, ...(link.connection ? { [LINKED_KEY]: link.connection } : {}) } : checked.details,
		// A link shows whose key it is; the provider account's name is that person's to know.
		account_name: link ? link.name : checked.accountName,
		hint: checked.hint,
		status: checked.status,
		message: null,
		set_by: setBy,
		updated_at: new Date().toISOString(),
	};
	// Written over the earlier one, never removed first: machines rented with that key can be cancelled only while there is a row.
	const { data, error } = await onlyScope(supabase.from("ghl_workflow_backends").update(values).eq("provider", provider), scope).select("provider");
	if (error) return error.message;
	if (data?.length) return null;
	const { error: addError } = await supabase
		.from("ghl_workflow_backends")
		.insert({ ...(scope.scope === "company" ? { company_id: id, location_id: null } : { company_id: null, location_id: id }), key_id: keyId, provider, ...values });
	return addError ? addError.message : null;
}

export async function removeBackend(supabase: SupabaseClient, scope: BackendScope, provider: BackendProvider): Promise<string | null> {
	const { error } = await onlyScope(supabase.from("ghl_workflow_backends").delete().eq("provider", provider), scope);
	return error ? error.message : null;
}

/** A scope's named keys at one provider. */
export async function listNamedKeys(supabase: SupabaseClient, scope: BackendScope, provider: BackendProvider): Promise<Array<{ keyId: string; name: string }>> {
	const { id } = splitKeyedScopeId(scope.id);
	let q = supabase.from("ghl_workflow_backends").select("key_id, key_name").eq("provider", provider).neq("key_id", "");
	q = scope.scope === "company" ? q.eq("company_id", id).is("location_id", null) : q.eq("location_id", id);
	const { data, error } = await q;
	if (error) throw new Error(error.message);
	return ((data ?? []) as Array<{ key_id: string; key_name: string | null }>).map((r) => ({ keyId: r.key_id, name: r.key_name ?? "" }));
}

/** Rename one named key; steps keep pointing at it. */
export async function renameNamedKey(supabase: SupabaseClient, scope: BackendScope, provider: BackendProvider, name: string): Promise<string | null> {
	const { error } = await onlyScope(
		supabase.from("ghl_workflow_backends").update({ key_name: name, updated_at: new Date().toISOString() }).eq("provider", provider),
		scope,
	);
	return error ? error.message : null;
}

/** The secret and non-secret fields of the connection that applies to a location. */
export async function backendSecret(
	supabase: SupabaseClient,
	companyId: string | null,
	locationId: string,
	provider: BackendProvider,
	/** Whose connection, when the caller already picked one (the payer rule, a step's choice); else the location's own, then the agency's. */
	scope?: "company" | "location",
): Promise<{ secret: string; details: Record<string, string> } | null> {
	const rows = (await loadStored(supabase, companyId, locationId)).filter((r) => r.provider === provider && !r.key_id);
	const row = scope ? rows.find((r) => (scope === "location" ? !!r.location_id : !r.location_id)) : (rows.find((r) => r.location_id) ?? rows[0]);
	if (!row) return null;
	return { secret: await openRowSecret(supabase, row), details: row.details ?? {} };
}

/** What a site's host answers when it broke off, or waited too long: the site may be at work on the call all the same. */
const BROKE_OFF = new Set([500, 502, 504, 520, 524]);

/**
 * Send an action call on to the scope's own Action Editor site (W6) and give back its answer as it is. The site runs it
 * on its own backends.
 *
 * `sendsOn`: that site sends the contact on, if HighLevel holds it at the step. It does so when the step's job has ended,
 * and after an answer given at once when it says that it will (SENDS_ON_HEADER). One that never got the call does not.
 * One that got it and gave no answer may be at work on it, so it is left to do so: a contact sent on from here as failed
 * would be sent on again from there.
 */
export async function forwardToSite(
	site: { secret: string; details: Record<string, string> },
	key: string,
	body: unknown,
	deps: PublicRequestDeps = {},
): Promise<{ status: number; body: Record<string, unknown>; sendsOn: boolean }> {
	const base = site.details.url;
	const failed = (reason: string, sendsOn = false) => ({ status: 200, body: { ok: false, branchId: "failed", reason }, sendsOn });
	if (!base) return failed("Your Action Editor site's address is missing; connect it again.");
	let out = false;
	try {
		const res = await requestPublicUrl(`${base}/api/highlevel-workflows/actions?action=${encodeURIComponent(key)}`, {
			method: "POST",
			headers: { "content-type": "application/json", [WORKFLOW_SECRET_HEADER_NAME]: site.secret, [FORWARDED_HEADER]: "1" },
			body: JSON.stringify(body ?? {}),
			signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
			onOpen: () => {
				out = true;
			},
		}, deps);
		const answer = readAnswer(await res.text());
		if (res.status === 401) return failed("Your Action Editor site refused the call: its workflow secret changed. Connect it again.");
		// Every answer to a step names its branch.
		if (typeof answer.branchId !== "string") return failed(text(answer.error) || `Your Action Editor site answered ${res.status} without a reply.`, BROKE_OFF.has(res.status));
		return { status: res.status, body: answer, sendsOn: answer.status === "running" || res.headers.get(SENDS_ON_HEADER) === "1" };
	} catch {
		return failed(out ? "Your Action Editor site did not answer in time." : "Your Action Editor site could not be reached.", out);
	}
}

/** What such a site said; nothing when it is no answer of ours, such as its host's error page. */
function readAnswer(said: string): Record<string, unknown> {
	try {
		const answer: unknown = JSON.parse(said);
		return answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

const PROVIDER_LABEL: Record<WorkflowKeyRef["provider"], string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini" };

/** The name a person reads for a workflow key's provider ("Claude"); null for this site's own key, which is not theirs to check. */
export function workflowKeyLabel(ref: WorkflowKeyRef): string | null {
	return isHouseKeyRef(ref) ? null : PROVIDER_LABEL[ref.provider];
}

type ScopeKeyRow = Pick<StoredRow, "company_id" | "location_id" | "key_id" | "provider" | "secret_sealed" | "details" | "status" | "set_by">;

interface OpenKey {
	key: string;
	model: string;
	row: ScopeKeyRow;
}

/** One scope's AI key and the model it writes this job with; OwnKeyAccountError "no_key" when the connection is gone. `known`: its row, when it was read already. */
async function openScopeKey(supabase: SupabaseClient, ref: WorkflowKeyRef, job: WorkflowKeyJob | null, known?: ScopeKeyRow): Promise<OpenKey> {
	let row: ScopeKeyRow | null = known ?? null;
	if (!row) {
		let q = supabase.from("ghl_workflow_backends").select("company_id, location_id, key_id, provider, secret_sealed, details, status, set_by").eq("provider", ref.provider);
		q = onlyScope(q, ref);
		const { data, error } = await q.maybeSingle();
		if (error) throw new OwnKeyAccountError("unavailable", "The workflow's AI key could not be read.");
		row = data as ScopeKeyRow | null;
	}
	if (!row) throw new OwnKeyAccountError("no_key", `The ${PROVIDER_LABEL[ref.provider]} key this workflow used was removed.`);
	if (row.status === "needs_reconnect") throw new OwnKeyAccountError("key_refused", `The ${PROVIDER_LABEL[ref.provider]} key needs connecting again.`);
	const key = await openRowSecret(supabase, row);
	let model = job ? workflowJobModel(row.details, job) : (row.details?.[DEFAULT_MODEL_DETAIL] ?? "");
	// Paid runs cost what the model costs: the site's owner names it, and nothing is chosen for them.
	if (!model && job && isHouseKeyRef(ref)) throw new OwnKeyAccountError("unavailable", "No model is chosen for paid runs.");
	if (!model) {
		try {
			model = defaultModelOf(ref.provider, await ownKeyProvider(ref.provider).listModels(key)) ?? "";
		} catch (e) {
			throw asAccountError(e);
		}
		if (!model) throw new OwnKeyAccountError("unavailable", `${PROVIDER_LABEL[ref.provider]} listed no model for this key.`);
	}
	return { key, model, row };
}

function asAccountError(e: unknown): OwnKeyAccountError {
	if (e instanceof OwnKeyAccountError) return e;
	const f = ownKeyFailure(e);
	const code = (["key_refused", "rate_limited", "bad_request", "unavailable"] as const).find((c) => c === f.code) ?? "unavailable";
	return Object.assign(new OwnKeyAccountError(code, f.error), { cause: e });
}

/**
 * Whether a question to an AI failed because its service did not work: it was not reached, took no more questions (its
 * limits, an account without credit) or had a fault, or this site could not ask it (its key, its model, the run's row).
 * Not so when the answer took too long or was of no use: the text that was asked about may be the reason.
 */
export function aiServiceFailed(e: unknown): boolean {
	const said = e instanceof OwnKeyAccountError ? (e.cause ?? e) : e;
	if (said instanceof OwnKeyProviderError) {
		if (said.kind === "key_refused" || said.kind === "rate_limited") return true;
		// 504 is an answer that took too long, and so is 524, from Cloudflare in front of a provider.
		return said.status === 0 || (said.status >= 500 && ![504, 524].includes(said.status));
	}
	// "rate_limited" without a word of the provider's: the run used what one run may.
	return said instanceof OwnKeyAccountError && said.code !== "rate_limited";
}

/** Whose key writes this job, and with which model, for the job runner's step. This site's own: the first of its accounts, though another may answer (askHouse). */
export async function workflowKeyModel(supabase: SupabaseClient, ref: WorkflowKeyRef, job: WorkflowKeyJob = "contentWriting"): Promise<{ provider: WorkflowKeyRef["provider"]; model: string }> {
	if (!isHouseKeyRef(ref)) return { provider: ref.provider, model: (await openScopeKey(supabase, ref, job)).model };
	const [first] = await houseKeys(supabase, ref, job);
	return { provider: first.ref.provider, model: first.model };
}

/** The models a scope's key can use, newest first, for the settings page's choice per job. */
export async function listScopeModels(supabase: SupabaseClient, ref: WorkflowKeyRef): Promise<OwnKeyModel[]> {
	const { key } = await openScopeKey(supabase, ref, null);
	try {
		return await ownKeyProvider(ref.provider).listModels(key);
	} catch (e) {
		throw asAccountError(e);
	}
}

/** Choose the model a scope's key writes one job with; null goes back to the default. An error message, or null. */
export async function setScopeModel(supabase: SupabaseClient, ref: WorkflowKeyRef, job: WorkflowKeyJob, model: string | null): Promise<string | null> {
	let q = supabase.from("ghl_workflow_backends").select("details").eq("provider", ref.provider);
	q = onlyScope(q, ref);
	const { data, error } = await q.maybeSingle();
	if (error) return error.message;
	if (!data) return "Connect the key first.";
	const details: Record<string, string> = { ...((data as { details: Record<string, string> | null }).details ?? {}) };
	if (model) details[workflowModelDetail(job)] = model;
	else delete details[workflowModelDetail(job)];
	let up = supabase.from("ghl_workflow_backends").update({ details, updated_at: new Date().toISOString() }).eq("provider", ref.provider);
	up = onlyScope(up, ref);
	const { error: upError } = await up;
	return upError ? upError.message : null;
}

/** Choose the one model a key of this site's own writes paid runs with; null: the key is not used. An error message, or null. */
export async function setHouseModel(supabase: SupabaseClient, provider: BackendProvider, keyId: string, model: string | null): Promise<string | null> {
	if (!HOUSE_AI.includes(provider)) return "Only AI keys have models to choose.";
	const scope = houseScope(keyId);
	let q = supabase.from("ghl_workflow_backends").select("details").eq("provider", provider);
	q = onlyScope(q, scope);
	const { data, error } = await q.maybeSingle();
	if (error) return error.message;
	if (!data) return "Connect the key first.";
	const details: Record<string, string> = { ...((data as { details: Record<string, string> | null }).details ?? {}) };
	if (model) details[DEFAULT_MODEL_DETAIL] = model;
	else delete details[DEFAULT_MODEL_DETAIL];
	const { error: upError } = await onlyScope(
		supabase.from("ghl_workflow_backends").update({ details, updated_at: new Date().toISOString() }).eq("provider", provider),
		scope,
	);
	return upError ? upError.message : null;
}

/** The kind of work, which picks the model, and the queued job it is for, if any. */
type KeyWork = { job: WorkflowKeyJob; jobId?: string | null };

/**
 * One answer through an agency's or a location's own AI key, or for a paid run through one of this
 * site's own (askHouse). Throws OwnKeyAccountError, as completeForUser does, so the job runner's
 * waits and retries treat both alike. A refused key is marked to connect again.
 */
export async function completeWithWorkflowKey(
	supabase: SupabaseClient,
	ref: WorkflowKeyRef,
	request: OwnKeyRequest,
	signal?: AbortSignal,
	work: KeyWork = { job: "contentWriting" },
): Promise<OwnKeyCompletion> {
	if (isHouseKeyRef(ref)) return askHouse(supabase, ref, request, signal, work);
	return ask(supabase, ref, await openScopeKey(supabase, ref, work.job), request, signal, work);
}

/** What each kind of writing is priced as in a paid run. */
const HOUSE_JOBS: Record<WorkflowKeyJob, WorkflowPriceKey> = { clipping: "clipsAi", contentWriting: "copyAi", translation: "translateAi" };

/** When the service of an account last did not work, by accountRef. For a while it is asked after the others: each run would wait for it first. */
const failedAt = new Map<string, number>();
const FAILED_LATELY_MS = 2 * 60_000;

/** Forget which accounts did not work (tests). */
export function forgetFailedAccounts(): void {
	failedAt.clear();
}

/** This site's own keys for a job of a paid run, in the order they are asked. Throws when there is none. */
async function houseKeys(supabase: SupabaseClient, ref: WorkflowKeyRef, job: WorkflowKeyJob): Promise<Array<OpenKey & { ref: WorkflowKeyRef; account: string }>> {
	const part = HOUSE_JOBS[job];
	let read: Awaited<ReturnType<typeof readHouse>>;
	try {
		read = await readHouse(supabase, ref.way ?? HIGHLEVEL_WAY);
	} catch (e) {
		throw Object.assign(new OwnKeyAccountError("unavailable", "This site's AI accounts could not be read."), { cause: e });
	}
	const { house, stored } = read;
	const nameOf = (a: HouseRow) => accountRef(a.provider, a.keyId);
	const rows = [...house.rows];
	let accounts = houseAccounts(part, house, true);
	// An account that takes no new run still finishes those it was given when they began.
	const began = ref.charge && rows.some((r) => r.model && !accounts.includes(r)) ? await aiAccountOf(supabase, ref.charge) : null;
	const i = rows.findIndex((r) => nameOf(r) === began);
	if (i >= 0) {
		// It has as many this month as it may, and this is one of them.
		rows[i] = { ...rows[i], capped: false };
		accounts = houseAccounts(part, { ...house, rows }, true);
		// Switched off since, or kept for something else: only when no other can.
		if (!accounts.includes(rows[i])) accounts.push(...houseAccounts(part, { ...house, rows: [rows[i]], saved: null }));
	}
	const lately = (a: HouseRow) => Number(Date.now() - (failedAt.get(nameOf(a)) ?? 0) < FAILED_LATELY_MS);
	accounts.sort((a, b) => lately(a) - lately(b));
	const keys = [];
	let problem: unknown = null;
	for (const account of accounts) {
		const own: WorkflowKeyRef = { ...ref, id: houseScope(account.keyId).id, provider: account.provider as WorkflowKeyRef["provider"] };
		try {
			keys.push({ ...(await openScopeKey(supabase, own, job, stored[rows.indexOf(account)])), ref: own, account: nameOf(account) });
		} catch (e) {
			problem = e;
		}
	}
	if (keys.length === 0) throw problem ?? new OwnKeyAccountError("no_key", "No AI account is there for paid runs.");
	return keys;
}

/** Which account writes a run, by the run: a write less for each of its questions. */
const wrote = new Map<string, string>();

async function aiAccountOf(supabase: SupabaseClient, run: string): Promise<string | null> {
	const known = wrote.get(run);
	if (known) return known;
	const { data } = await supabase.from("paid_runs").select("ai_on").eq("id", run).maybeSingle();
	return (data as { ai_on?: string | null } | null)?.ai_on ?? null;
}

/**
 * One answer for a paid run through this site's own AI accounts: the first in the owner's order, and the next one when
 * the service of the one before did not work (aiServiceFailed). A question is counted on the run's row before each is
 * asked, and refused once the run used what one run may (paid.ts PAID_AI_LIMITS).
 */
async function askHouse(supabase: SupabaseClient, ref: WorkflowKeyRef, request: OwnKeyRequest, signal: AbortSignal | undefined, work: KeyWork): Promise<OwnKeyCompletion> {
	let failure: unknown;
	for (const { account, ref: own, ...open } of await houseKeys(supabase, ref, work.job)) {
		try {
			const answer = await ask(supabase, own, open, request, signal, work);
			failedAt.delete(account);
			if (ref.charge && wrote.get(ref.charge) !== account) {
				if (wrote.size > 2_000) wrote.clear();
				wrote.set(ref.charge, account);
				await noteAiAccount(supabase, ref.charge, account);
			}
			return answer;
		} catch (e) {
			// Without a word of the provider's it was the run's row: it could not be read, or one run may ask no more. The next
			// would find the same. When a service failed this question before, that service is to blame.
			const itsRow = !(e as Error).cause;
			if (itsRow && failure) throw failure;
			if (signal?.aborted || itsRow || !aiServiceFailed(e)) throw e;
			failedAt.set(account, Date.now());
			failure = e;
		}
	}
	throw failure;
}

async function ask(supabase: SupabaseClient, ref: WorkflowKeyRef, { key, model, row }: OpenKey, request: OwnKeyRequest, signal: AbortSignal | undefined, work: KeyWork): Promise<OwnKeyCompletion> {
	const charge = isHouseKeyRef(ref) ? (ref.charge ?? "") : null;
	if (charge !== null) {
		const may = charge ? await beginAiCall(supabase, charge, request) : "no";
		if (may === "unread") throw new OwnKeyAccountError("unavailable", "The paid run could not be read.");
		if (may === "no") throw new OwnKeyAccountError("rate_limited", "This run asked for as much as one paid run may.");
	}
	// Until the answer says how much it wrote: the most it can have.
	let used = { input: 0, output: clampMaxTokens(request.maxTokens) + REASONING_HEADROOM_TOKENS };
	try {
		const answer = await ownKeyProvider(ref.provider).complete(key, model, request, signal);
		used = { input: answer.inputTokens, output: answer.outputTokens || used.output };
		await recordWorkflowCall(supabase, ref, row, work, model, answer);
		return answer;
	} catch (e) {
		const err = asAccountError(e);
		if (e instanceof OwnKeyProviderError) {
			// The provider refused or failed the call: it wrote nothing. Not so when it took too long (504), which may cost as much as an answer.
			if (e.status >= 400 && e.status !== 504) used = { input: 0, output: 0 };
			// Not reached, or it broke off. Mostly nothing was written; as the most, a run's few questions would leave no room for the next account's.
			else if (e.status === 0) used = { input: 0, output: Math.min(used.output, PAID_AI_LOST_ANSWER) };
			// An answer of no use is billed like any other, so it counts as one, whatever the provider says it wrote.
			else if (e.wrote !== null) used = { input: 0, output: Math.max(1, e.wrote) };
		}
		// A linked row shows the person's key's own status, so only a pasted copy is marked here.
		if (err.code === "key_refused" && !linkedUserOf(row.details)) {
			let up = supabase
				.from("ghl_workflow_backends")
				.update({ status: "needs_reconnect", message: err.message, updated_at: new Date().toISOString() })
				.eq("provider", ref.provider);
			up = onlyScope(up, ref);
			await up.then(undefined, () => undefined);
		}
		throw err;
	} finally {
		if (charge) await endAiCall(supabase, charge, request, used);
	}
}

/**
 * The record of one answered workflow call, so the scope can see what its key spent. Kept under the
 * person whose key it is (a link) or who connected it (a copy); billed_to names the scope. A failed
 * insert never loses the answer, which the key's owner has already paid for.
 */
async function recordWorkflowCall(
	supabase: SupabaseClient,
	ref: WorkflowKeyRef,
	row: ScopeKeyRow,
	work: KeyWork,
	model: string,
	answer: OwnKeyCompletion,
): Promise<void> {
	const userId = linkedUserOf(row.details) ?? row.set_by;
	if (!userId) return;
	const { error } = await supabase.from("provider_usage").insert({
		user_id: userId,
		provider: ref.provider,
		capability: work.job,
		model,
		job_id: work.jobId ?? null,
		input_units: answer.inputTokens,
		output_units: answer.outputTokens,
		cost_cents: 0,
		billed_to: workflowBilledTo(ref.scope, ref.id),
	});
	if (error) console.warn("[highlevel-workflows] recording a workflow call failed:", error.message);
}
