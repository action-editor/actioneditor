/**
 * The HighLevel half of Settings → Keys: the keys an agency or a
 * location connected for workflows, workflows run on a person's own key (a link, K2), and the keys a
 * scope's own Action Editor site reports when its workflows are forwarded there (stage 5).
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { mayUseSubaccount } from "@/lib/ghl/location-access";
import type { GhlSsoContext } from "@/lib/ghl/sso";
import { getComputeSecrets } from "@/lib/compute/store";
import { isComputeProviderId } from "@/lib/compute/providers";
import { OwnKeyAccountError, openOwnKeyForShare } from "@/lib/llm/own-keys";
import { isOwnKeyProviderId } from "@/lib/llm/own-keys/uses";
import { type PublicRequestDeps, requestPublicUrl } from "@/lib/rss/public-url";
import { getServiceSupabase } from "@/lib/supabase/service";
import { type BackendView, backendSecret, LINKED_USER, loadBackendViews, rowScope } from "./backend-store";
import { type BackendProvider, FORWARDED_HEADER } from "./backends";
import { WORKFLOW_SECRET_HEADER_NAME } from "./modules";
import { isClosing } from "./pool";
import { editRights, saveScopeBackend, saveWorkflowBackend } from "./settings";
import { loadLocationAccounts } from "./store";

/** What the other site said, or why it said nothing. */
export type RemoteKeys =
	| { site: string; ok: true; backends: BackendView[] }
	| { site: string; ok: false; reason: "old_site" | "refused" | "unreachable" };

export interface WorkflowKeysView {
	backends: BackendView[];
	canEditLocation: boolean;
	canEditCompany: boolean;
	hasAgency: boolean;
	/** Present when this location's or the agency's workflows are forwarded to their own site. */
	remote: RemoteKeys | null;
}

const REMOTE_TIMEOUT_MS = 10_000;

/** The keys for one location's workflows, as Settings → Keys shows them. Null when the location is not installed here. */
export async function workflowKeysForPage(
	locationId: string,
	sso: GhlSsoContext | null,
	supabase: SupabaseClient = getServiceSupabase(),
	deps: PublicRequestDeps = {},
	/** The person looking, so a link to their own key says "you". */
	viewerId: string | null = null,
): Promise<WorkflowKeysView | null> {
	const location = (await loadLocationAccounts(supabase, [locationId])).get(locationId);
	if (!location) return null;
	const companyId = location.companyId;
	const backends = await loadBackendViews(supabase, companyId, locationId, viewerId).catch(() => [] as BackendView[]);
	const rights = editRights(sso, locationId, companyId);
	let remote: RemoteKeys | null = null;
	if (backends.some((b) => b.provider === "site")) {
		const site = await backendSecret(supabase, companyId, locationId, "site").catch(() => null);
		if (site?.details.url) remote = await askSiteForKeys(site, locationId, companyId, deps);
	}
	return { backends, canEditLocation: rights.location, canEditCompany: rights.company, hasAgency: !!companyId, remote };
}

/** Ask the scope's own site which keys it keeps for this location (its `POST /api/highlevel-workflows/keys`). */
async function askSiteForKeys(
	site: { secret: string; details: Record<string, string> },
	locationId: string,
	companyId: string | null,
	deps: PublicRequestDeps,
): Promise<RemoteKeys> {
	const base = site.details.url as string;
	try {
		const res = await requestPublicUrl(
			`${base}/api/highlevel-workflows/keys`,
			{
				method: "POST",
				headers: { "content-type": "application/json", [WORKFLOW_SECRET_HEADER_NAME]: site.secret, [FORWARDED_HEADER]: "1" },
				body: JSON.stringify({ locationId, companyId }),
				signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
			},
			deps,
		);
		if (res.status === 404) return { site: base, ok: false, reason: "old_site" };
		if (res.status === 401 || res.status === 403) return { site: base, ok: false, reason: "refused" };
		const body = (await res.json().catch(() => null)) as { backends?: unknown } | null;
		if (!res.ok || !body || !Array.isArray(body.backends)) return { site: base, ok: false, reason: "old_site" };
		return { site: base, ok: true, backends: body.backends.filter(isBackendViewLike).map(cleanView) };
	} catch {
		// Not a public address, or no answer in time.
		return { site: base, ok: false, reason: "unreachable" };
	}
}

function isBackendViewLike(v: unknown): v is BackendView {
	if (!v || typeof v !== "object") return false;
	const r = v as Record<string, unknown>;
	return (r.scope === "company" || r.scope === "location") && typeof r.provider === "string";
}

/** What another site sent, kept to the fields a row shows, every value a short string. */
function cleanView(v: BackendView): BackendView {
	const str = (x: unknown, max = 200) => (typeof x === "string" ? x.slice(0, max) : "");
	return {
		scope: v.scope,
		provider: str(v.provider, 40) as BackendView["provider"],
		keyId: str(v.keyId, 10) || null,
		keyName: str(v.keyName, 40) || null,
		accountName: str(v.accountName) || null,
		hint: str(v.hint, 8),
		status: v.status === "needs_reconnect" ? "needs_reconnect" : v.status === "unchecked" ? "unchecked" : "ok",
		message: str(v.message, 500) || null,
		details: {},
		updatedAt: str(v.updatedAt, 40),
		linked: null,
		usage: null,
	};
}

/**
 * The receiving end of stage 5: this site is a scope's own site, and the site the scope's HighLevel
 * app is installed on asks which keys it keeps for that location. The caller proved itself with the
 * workflow secret, which already lets it run every action here. Hints and statuses only, never a
 * key; a forwarding row of this site's own is left out.
 */
export async function reportSiteKeys(
	locationId: string,
	companyIdHint: string | null,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<BackendView[]> {
	const location = (await loadLocationAccounts(supabase, [locationId]).catch(() => new Map())).get(locationId) as
		| { companyId: string | null }
		| undefined;
	const companyId = location ? location.companyId : companyIdHint;
	const views = await loadBackendViews(supabase, companyId, locationId);
	return views.filter((v) => v.provider !== "site").map((v) => ({ ...v, details: {}, linked: null, usage: null }));
}

/**
 * Run a location's or the whole agency's HighLevel workflows on a person's own key on the account.
 * Workflows start with nobody signed in, so someone has to choose whose key they run on. This keeps
 * a link, not a copy: each run reads that key (`connection`: which of the person's, lib/keys/named.ts) as it is then, the cost is on it, and
 * removing or replacing it there changes the workflows at once. Only an admin of that location or
 * agency may choose it (editRights). The key never reaches the page. Returns an error message, or null.
 */
export async function linkKeyToWorkflow(
	locationId: string,
	sso: GhlSsoContext | null,
	userId: string,
	provider: string,
	scope: "location" | "company",
	supabase: SupabaseClient = getServiceSupabase(),
	fetchImpl: typeof fetch = fetch,
	connection = "",
): Promise<string | null> {
	let values: Record<string, unknown>;
	if (isOwnKeyProviderId(provider)) {
		try {
			values = { apiKey: await openOwnKeyForShare(supabase, userId, provider, connection) };
		} catch (e) {
			return e instanceof OwnKeyAccountError ? e.message : "Your key could not be read.";
		}
	} else if (isComputeProviderId(provider) && (provider === "huggingface" || provider === "clore" || provider === "salad")) {
		const conn = await getComputeSecrets(supabase, userId, provider, { connection }).catch(() => null);
		if (!conn) return "That connection is gone or needs connecting again.";
		if (conn.method !== "key") return "A sign-in runs out: connect this with a pasted token to run workflows on it.";
		values = { ...conn.fields, ...conn.secrets };
	} else {
		return "This kind of key cannot run HighLevel workflows.";
	}
	const { data: me } = await supabase.from("users").select("name, email").eq("id", userId).maybeSingle();
	const person = me as { name: string | null; email: string | null } | null;
	const name = person?.name?.trim() || person?.email || null;
	// Checked with the provider exactly as a pasted key is; only the link is kept.
	return saveWorkflowBackend(locationId, sso, { scope, provider, values }, userId, supabase, fetchImpl, { name, connection });
}

/**
 * Take people's own keys out of the workflows of the places that they may not use any more: they cannot see it in
 * Settings and would go on paying for it. Either the keys of a person who was disconnected, from a location or from a
 * whole agency (`agency`), whose own connections end as well: somebody of one location does not end those. Or those of
 * a location that went over to another agency. A connection goes as when an admin removes it, the machines rented with
 * it first. Throws when one stays that is not turned off.
 */
export async function unlinkLostKeys(of: { userId: string; agency: boolean } | { locationId: string }, supabase: SupabaseClient = getServiceSupabase()): Promise<void> {
	const all = supabase.from("ghl_workflow_backends").select("id, company_id, location_id, key_id, provider, details");
	const { data, error } = await ("userId" in of ? all.eq(`details->>${LINKED_USER}`, of.userId) : all.eq("location_id", of.locationId));
	if (error) throw new Error(error.message);
	for (const row of (data ?? []) as Array<{ id: string; company_id: string | null; location_id: string | null; key_id: string; provider: BackendProvider; details: Record<string, string> | null }>) {
		const person = row.details?.[LINKED_USER];
		if (!person || (!row.location_id && "userId" in of && !of.agency)) continue;
		if (await mayUseSubaccount(supabase, person, row.company_id, row.location_id)) continue;
		const problem = await saveScopeBackend(supabase, { scope: rowScope(row), name: null }, row.provider, null, person);
		if (problem && (await staysOn(supabase, row))) throw new Error(problem);
	}
}

/**
 * Whether a connection goes on after its removal had something to say. That can be of one that is gone: its Space may not
 * be paused. Machines whose provider has not confirmed the end yet keep theirs, turned off: upkeep goes on closing them.
 */
async function staysOn(supabase: SupabaseClient, row: { id: string; provider: BackendProvider }): Promise<boolean> {
	const { data, error } = await supabase.from("ghl_workflow_backends").select("status, details").eq("id", row.id).maybeSingle();
	if (error) throw new Error(error.message);
	const left = data as { status: string; details: Record<string, string> | null } | null;
	return !!left && !((row.provider === "clore" || row.provider === "salad") && isClosing(left));
}
