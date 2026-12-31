/**
 * Which accounts a HighLevel location stands for, and the subscription rows.
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { WORKFLOW_HOUSE } from "@/lib/fleet/workflow-stamp";
import { sharedGhlLocationId } from "@/lib/ghl/shared-location";
import { peopleOfLocations } from "@/lib/ghl/location-access";
import { workflowAccount } from "@/lib/ghl/subaccount-links";
import type { SubscriptionChange, SubscriptionFilter } from "./logic";

export interface LocationAccounts {
	locationId: string;
	/** ghl_locations.id, for the location's token. */
	locationRowId: string | null;
	companyId: string | null;
	/** The account its workflows run as: its own, else the one of its agency's own install, else the first signed in there (workflowAccount). */
	primaryUserId: string | null;
	/** Whose events start its workflows: that account, and with `people` those signed in at this location. Not the agency's other clients. */
	userIds: Set<string>;
	/** The site's shared location, open to every account's events (when allowed). */
	shared: boolean;
}

/** Whether the site lets its shared HighLevel location use the triggers and actions. */
export function sharedLocationAllowed(): boolean {
	return process.env.GHL_WORKFLOWS_ON_SHARED_LOCATION === "1";
}

/** Whether a location is the site's shared one. */
export function isSharedLocation(locationId: string): boolean {
	const shared = sharedGhlLocationId();
	return !!shared && shared === locationId;
}

/** The accounts behind each location (active installs only). Unknown locations are left out. `people`: read also who else its triggers listen to. */
export async function loadLocationAccounts(
	supabase: SupabaseClient,
	locationIds: readonly string[],
	{ people = false }: { people?: boolean } = {},
): Promise<Map<string, LocationAccounts>> {
	const out = new Map<string, LocationAccounts>();
	const ids = [...new Set(locationIds)];
	if (ids.length === 0) return out;
	const { data: locs, error } = await supabase
		.from("ghl_locations")
		.select("id, location_id, connection_id, user_id, updated_at")
		.in("location_id", ids)
		.eq("is_active", true)
		.order("updated_at", { ascending: false });
	if (error) throw new Error(`ghl_locations read failed: ${error.message}`);
	const rows = (locs ?? []) as Array<{ id: string; location_id: string; connection_id: string; user_id: string | null }>;
	const connectionIds = [...new Set(rows.map((r) => r.connection_id).filter(Boolean))];
	const [{ data: conns, error: noConns }, linked] = await Promise.all([
		connectionIds.length
			? supabase.from("ghl_connections").select("id, user_id, company_id, user_type, access_token").in("id", connectionIds)
			: { data: [], error: null },
		people ? peopleOfLocations(supabase, ids) : null,
	]);
	if (noConns) throw new Error(`ghl_connections read failed: ${noConns.message}`);
	type Conn = { id: string; user_id: string | null; company_id: string; user_type: string; access_token: string };
	const connById = new Map(((conns ?? []) as Conn[]).map((c) => [c.id, c]));
	for (const r of rows) {
		const entry = out.get(r.location_id) ?? {
			locationId: r.location_id,
			locationRowId: r.id,
			companyId: null,
			primaryUserId: null,
			userIds: new Set<string>(),
			shared: isSharedLocation(r.location_id),
		};
		const conn = connById.get(r.connection_id);
		if (!entry.companyId && conn?.company_id && !conn.company_id.startsWith("loc:") && conn.company_id !== WORKFLOW_HOUSE) entry.companyId = conn.company_id;
		const account = await workflowAccount(supabase, conn, r);
		entry.primaryUserId = entry.primaryUserId ?? account;
		if (account) entry.userIds.add(account);
		for (const [userId, tie] of linked?.get(r.location_id) ?? []) if (tie !== "agency") entry.userIds.add(userId);
		out.set(r.location_id, entry);
	}
	return out;
}

/**
 * Whether workflows may be used at a location: this site's app is installed
 * and connected there, and the site's shared location only when the site
 * allows it (GHL_WORKFLOWS_ON_SHARED_LOCATION).
 */
export function workflowsOnAt(location: LocationAccounts | undefined | null): location is LocationAccounts {
	return !!location && (!location.shared || sharedLocationAllowed());
}

/** The account an action on this location runs as (D8), or null when there is none. */
export async function accountForAction(
	supabase: SupabaseClient,
	location: LocationAccounts,
	contactId: string | null,
): Promise<string | null> {
	if (location.shared && contactId) {
		const { data } = await supabase.from("users").select("id").eq("ghl_contact_id", contactId).limit(1).maybeSingle();
		const id = (data as { id?: string } | null)?.id;
		if (id) return id;
	}
	return location.primaryUserId;
}

export interface SubscriptionRow {
	subscription_id: string;
	location_id: string;
	company_id: string | null;
	workflow_id: string | null;
	trigger_key: string;
	target_url: string;
	filters: SubscriptionFilter[];
}

/**
 * Store what HighLevel said about a trigger in a workflow.
 *
 * A trigger is kept only for a location where workflows may be used
 * (workflowsOnAt): "refused" otherwise, and nothing is written. A removal
 * takes the row only when it belongs to the location the call names, so a
 * call about one location never removes another's trigger.
 */
export async function applySubscriptionChange(
	supabase: SupabaseClient,
	change: SubscriptionChange,
	locations: (ids: string[]) => Promise<Map<string, LocationAccounts>> = (ids) => loadLocationAccounts(supabase, ids),
): Promise<"saved" | "deleted" | "refused"> {
	if (change.eventType === "DELETED") {
		const { error } = await supabase
			.from("ghl_workflow_subscriptions")
			.delete()
			.eq("subscription_id", change.subscriptionId)
			.eq("location_id", change.locationId);
		if (error) throw new Error(`subscription delete failed: ${error.message}`);
		return "deleted";
	}
	if (!workflowsOnAt((await locations([change.locationId])).get(change.locationId))) return "refused";
	// A trigger id that another location already holds is not moved here.
	const { data: held, error: readError } = await supabase
		.from("ghl_workflow_subscriptions")
		.select("location_id")
		.eq("subscription_id", change.subscriptionId)
		.maybeSingle();
	if (readError) throw new Error(`subscription read failed: ${readError.message}`);
	const heldBy = (held as { location_id?: string } | null)?.location_id;
	if (heldBy && heldBy !== change.locationId) return "refused";
	const { error } = await supabase.from("ghl_workflow_subscriptions").upsert(
		{
			subscription_id: change.subscriptionId,
			location_id: change.locationId,
			company_id: change.companyId,
			workflow_id: change.workflowId,
			trigger_key: change.triggerKey,
			target_url: change.targetUrl,
			filters: change.filters,
			updated_at: new Date().toISOString(),
		},
		{ onConflict: "subscription_id" },
	);
	if (error) throw new Error(`subscription save failed: ${error.message}`);
	return "saved";
}

/** Every subscription (the sweep reads them all; there are few per location). */
export async function loadSubscriptions(supabase: SupabaseClient, limit = 2000): Promise<SubscriptionRow[]> {
	const { data, error } = await supabase
		.from("ghl_workflow_subscriptions")
		.select("subscription_id, location_id, company_id, workflow_id, trigger_key, target_url, filters")
		.limit(limit);
	if (error) throw new Error(`subscriptions read failed: ${error.message}`);
	return (data ?? []) as SubscriptionRow[];
}

/** Drop a location's subscriptions (the app was uninstalled there). */
export async function forgetLocation(supabase: SupabaseClient, locationId: string): Promise<void> {
	await supabase.from("ghl_workflow_subscriptions").delete().eq("location_id", locationId);
}
