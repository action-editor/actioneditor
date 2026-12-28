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
import { OwnKeyAccountError, openOwnKeyForShare, ownKeyFailure } from "@/lib/llm/own-keys";
import type { WorkflowKeyRef } from "@/lib/llm/own-keys/job-tools";
import { type OwnKeyCompletion, OwnKeyProviderError } from "@/lib/llm/own-keys/provider";
import { isOwnKeyProviderId, type OwnKeyModel, type OwnKeyRequest } from "@/lib/llm/own-keys/uses";
import {
	DEFAULT_MODEL_DETAIL,
	type WorkflowKeyJob,
	type WorkflowKeyUsage,
	workflowBilledTo,
	workflowJobModel,
	workflowModelDetail,
} from "@/lib/llm/own-keys/workflow-models";
import { defaultModelOf } from "@/lib/llm/own-keys/default-model";
import { keyedScopeId, splitKeyedScopeId } from "@/lib/fleet/workflow-stamp";
import { ownKeyProvider } from "@/lib/llm/own-keys/providers";
import { PublicUrlRefused, requestPublicUrl } from "@/lib/rss/public-url";
import { type BackendProvider, type BackendRow, FORWARDED_HEADER } from "./backends";
import { WORKFLOW_SECRET_HEADER_NAME } from "./modules";

const PURPOSE = "ghl-workflow-backends";
const FORWARD_TIMEOUT_MS = 25_000;

export interface BackendScope {
	scope: "company" | "location";
	/** The company id or the location id, by scope; a named key of the scope's as keyedScopeId. */
	id: string;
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

/** Who a linked connection runs on, as a page shows it: their name and whether it is the viewer. */
export interface LinkedKey {
	name: string | null;
	you: boolean;
}

function linkedUserOf(details: Record<string, string> | null | undefined): string | null {
	const id = details?.[LINKED_USER];
	return typeof id === "string" && id ? id : null;
}

const LINK_LABEL: Record<string, string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini", huggingface: "Hugging Face", clore: "Clore", salad: "SaladCloud" };

/** The linked person's key as it is now; OwnKeyAccountError "no_key" when they removed it. */
async function openLinkedKey(supabase: SupabaseClient, userId: string, provider: BackendProvider): Promise<string> {
	const gone = () => new OwnKeyAccountError("no_key", `The ${LINK_LABEL[provider] ?? provider} key these workflows ran on was removed by its owner.`);
	if (isOwnKeyProviderId(provider)) {
		try {
			return await openOwnKeyForShare(supabase, userId, provider);
		} catch (e) {
			if (e instanceof OwnKeyAccountError && e.code === "no_key") throw gone();
			throw e;
		}
	}
	if (provider === "huggingface" || provider === "clore" || provider === "salad") {
		const conn = await getComputeSecrets(supabase, userId, provider).catch(() => null);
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
	if (linked) return openLinkedKey(supabase, linked, provider);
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
}

async function loadStored(supabase: SupabaseClient, companyId: string | null, locationId: string): Promise<StoredRow[]> {
	const filters = [`location_id.eq.${locationId}`];
	if (companyId) filters.push(`company_id.eq.${companyId}`);
	const { data, error } = await supabase
		.from("ghl_workflow_backends")
		.select("company_id, location_id, key_id, key_name, provider, secret_sealed, details, account_name, hint, status, message, updated_at")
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
	const [ai, compute] = await Promise.all([
		supabase.from("user_llm_keys").select("user_id, provider, hint, status, last_error").in("user_id", users),
		supabase.from("compute_connections").select("user_id, provider, method, hint, status").in("user_id", users),
	]);
	const live = new Map<string, { hint: string | null; ok: boolean; message: string | null }>();
	for (const k of (ai.data ?? []) as Array<{ user_id: string; provider: string; hint: string | null; status: string; last_error: string | null }>) {
		live.set(`${k.user_id}:${k.provider}`, { hint: k.hint, ok: k.status !== "refused", message: k.status === "refused" ? k.last_error : null });
	}
	for (const c of (compute.data ?? []) as Array<{ user_id: string; provider: string; method: string; hint: string | null; status: string }>) {
		if (c.method === "key") live.set(`${c.user_id}:${c.provider}`, { hint: c.hint, ok: c.status !== "needs_reconnect", message: null });
	}
	// A failed read leaves the rows as they are rather than calling every link broken.
	if (ai.error || compute.error) return rows;
	return rows.map((r) => {
		const user = linkedUserOf(r.details);
		if (!user) return r;
		const key = live.get(`${user}:${r.provider}`);
		const label = LINK_LABEL[r.provider] ?? r.provider;
		if (!key) return { ...r, status: "needs_reconnect", message: `The ${label} key these workflows ran on was removed by its owner.` };
		const hint = key.hint ? (key.hint.startsWith("…") ? key.hint : `…${key.hint.slice(-4)}`) : r.hint;
		return key.ok ? { ...r, hint, status: "ok", message: null } : { ...r, hint, status: "needs_reconnect", message: key.message ?? `${label} did not accept the key.` };
	});
}

/** The rows that apply to a location, for the action handler. */
export async function loadBackendRows(supabase: SupabaseClient, companyId: string | null, locationId: string): Promise<BackendRow[]> {
	return (await loadStored(supabase, companyId, locationId)).map((r) => ({
		scope: rowScope(r).scope,
		provider: r.provider,
		status: r.status,
		...(r.key_id ? { keyId: r.key_id, keyName: r.key_name } : {}),
	}));
}

export async function loadBackendViews(
	supabase: SupabaseClient,
	companyId: string | null,
	locationId: string,
	/** The person looking, so a link to their own key says "you". */
	viewerId: string | null = null,
): Promise<BackendView[]> {
	const stored = await loadStored(supabase, companyId, locationId);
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
		// The page sees only what a person reads: a Space's link-code hash and machine id stay here.
		details: Object.fromEntries(
			Object.entries(r.details ?? {}).filter(([k]) => k !== "linkHash" && k !== "mediaLinkHash" && k !== "machine" && k !== LINKED_USER),
		),
		updatedAt: r.updated_at,
		linked: linkedUserOf(r.details) ? { name: r.account_name, you: !!viewerId && linkedUserOf(r.details) === viewerId } : null,
		usage: isOwnKeyProviderId(r.provider) && usage ? (usage.get(`${workflowBilledTo(rowScope(r).scope, rowScope(r).id)}|${r.provider}`) ?? ZERO_USAGE) : null,
	}));
}

const ZERO_USAGE: WorkflowKeyUsage = { calls: 0, inputTokens: 0, outputTokens: 0 };
const USAGE_DAYS = 30;
/** More rows than this in 30 days are not summed: the count says "at least". */
const USAGE_ROWS = 20_000;

/** The workflow calls on these rows' AI keys over the last 30 days, by `billed_to|provider`; null when unreadable. */
async function loadWorkflowUsage(supabase: SupabaseClient, stored: readonly StoredRow[]): Promise<Map<string, WorkflowKeyUsage> | null> {
	const billed = [...new Set(stored.filter((r) => isOwnKeyProviderId(r.provider)).map((r) => workflowBilledTo(rowScope(r).scope, rowScope(r).id)))];
	if (billed.length === 0) return new Map();
	const since = new Date(Date.now() - USAGE_DAYS * 86_400_000).toISOString();
	const { data, error } = await supabase
		.from("provider_usage")
		.select("billed_to, provider, input_units, output_units")
		.in("billed_to", billed)
		.gte("created_at", since)
		.limit(USAGE_ROWS);
	if (error) return null;
	const sums = new Map<string, WorkflowKeyUsage>();
	for (const u of (data ?? []) as Array<{ billed_to: string; provider: string; input_units: number | string; output_units: number | string }>) {
		const k = `${u.billed_to}|${u.provider}`;
		const s = sums.get(k) ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
		s.calls += 1;
		s.inputTokens += Number(u.input_units) || 0;
		s.outputTokens += Number(u.output_units) || 0;
		sums.set(k, s);
	}
	return sums;
}

type Checked = { secret: string; details: Record<string, string>; accountName: string | null; hint: string; status: "ok" | "unchecked" };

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
				return { secret: key, details: model ? { model } : {}, accountName: null, hint: lastFour(key), status: "ok" };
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
	/** Run on setBy's own key instead of keeping a copy: `name` is shown with the connection. */
	link: { name: string | null } | null = null,
	/** A named key's name, when the scope's id carries one. */
	keyName: string | null = null,
): Promise<string | null> {
	const { id, keyId } = splitKeyedScopeId(scope.id);
	const scopeCols = {
		...(scope.scope === "company" ? { company_id: id, location_id: null } : { company_id: null, location_id: id }),
		key_id: keyId,
		key_name: keyId ? keyName : null,
	};
	const del = await removeBackend(supabase, scope, provider);
	if (del) return del;
	const { error } = await supabase.from("ghl_workflow_backends").insert({
		...scopeCols,
		provider,
		secret_sealed: link ? "" : seal(PURPOSE, aad(scope, provider), checked.secret),
		details: link ? { ...checked.details, [LINKED_USER]: setBy } : checked.details,
		// A link shows whose key it is; the provider account's name is that person's to know.
		account_name: link ? link.name : checked.accountName,
		hint: checked.hint,
		status: checked.status,
		set_by: setBy,
	});
	return error ? error.message : null;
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

/**
 * Send an action call on to the scope's own Action Editor site (W6) and give
 * back its answer as it is. The site runs it on its own backends.
 */
export async function forwardToSite(
	site: { secret: string; details: Record<string, string> },
	key: string,
	body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const base = site.details.url;
	const failed = (reason: string) => ({ status: 200, body: { ok: false, branchId: "failed", reason } });
	if (!base) return failed("Your Action Editor site's address is missing; connect it again.");
	try {
		const res = await requestPublicUrl(`${base}/api/highlevel-workflows/actions?action=${encodeURIComponent(key)}`, {
			method: "POST",
			headers: { "content-type": "application/json", [WORKFLOW_SECRET_HEADER_NAME]: site.secret, [FORWARDED_HEADER]: "1" },
			body: JSON.stringify(body ?? {}),
			signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
		});
		const answer = (await res.json().catch(() => null)) as Record<string, unknown> | null;
		if (res.status === 401) return failed("Your Action Editor site refused the call: its workflow secret changed. Connect it again.");
		if (!answer || typeof answer !== "object") return failed(`Your Action Editor site answered ${res.status} without a reply.`);
		return { status: res.status, body: answer };
	} catch {
		return failed("Your Action Editor site did not answer in time.");
	}
}

const PROVIDER_LABEL: Record<WorkflowKeyRef["provider"], string> = { anthropic: "Claude", openai: "OpenAI", gemini: "Gemini" };

/** The name a person reads for a workflow key's provider ("Claude"). */
export function workflowKeyLabel(ref: WorkflowKeyRef): string {
	return PROVIDER_LABEL[ref.provider];
}

type ScopeKeyRow = {
	company_id: string | null;
	location_id: string | null;
	key_id: string;
	provider: string;
	secret_sealed: string;
	details: Record<string, string> | null;
	status: string;
	set_by: string | null;
};

/** One scope's AI key and the model it writes this job with; OwnKeyAccountError "no_key" when the connection is gone. */
async function openScopeKey(
	supabase: SupabaseClient,
	ref: WorkflowKeyRef,
	job: WorkflowKeyJob | null,
): Promise<{ key: string; model: string; row: ScopeKeyRow }> {
	let q = supabase.from("ghl_workflow_backends").select("company_id, location_id, key_id, provider, secret_sealed, details, status, set_by").eq("provider", ref.provider);
	q = onlyScope(q, ref);
	const { data, error } = await q.maybeSingle();
	if (error) throw new OwnKeyAccountError("unavailable", "The workflow's AI key could not be read.");
	const row = data as ScopeKeyRow | null;
	if (!row) throw new OwnKeyAccountError("no_key", `The ${PROVIDER_LABEL[ref.provider]} key this workflow used was removed.`);
	if (row.status === "needs_reconnect") throw new OwnKeyAccountError("key_refused", `The ${PROVIDER_LABEL[ref.provider]} key needs connecting again.`);
	const key = await openRowSecret(supabase, row);
	let model = job ? workflowJobModel(row.details, job) : (row.details?.[DEFAULT_MODEL_DETAIL] ?? "");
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
	return new OwnKeyAccountError(code, f.error);
}

/** The model a scope's key writes this job with, for the job runner's step. */
export async function workflowKeyModel(supabase: SupabaseClient, ref: WorkflowKeyRef, job: WorkflowKeyJob = "contentWriting"): Promise<string> {
	return (await openScopeKey(supabase, ref, job)).model;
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

/**
 * One answer through an agency's or a location's own AI key. Throws
 * OwnKeyAccountError, as completeForUser does, so the job runner's waits and
 * retries treat both alike. A refused key is marked to connect again.
 */
export async function completeWithWorkflowKey(
	supabase: SupabaseClient,
	ref: WorkflowKeyRef,
	request: OwnKeyRequest,
	signal?: AbortSignal,
	/** The kind of work, which picks the model, and the queued job it is for, if any. */
	work: { job: WorkflowKeyJob; jobId?: string | null } = { job: "contentWriting" },
): Promise<OwnKeyCompletion> {
	const { key, model, row } = await openScopeKey(supabase, ref, work.job);
	try {
		const answer = await ownKeyProvider(ref.provider).complete(key, model, request, signal);
		await recordWorkflowCall(supabase, ref, row, work, model, answer);
		return answer;
	} catch (e) {
		const err = asAccountError(e);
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
	work: { job: WorkflowKeyJob; jobId?: string | null },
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
