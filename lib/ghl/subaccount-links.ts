/**
 * Which of our connections stand for a HighLevel company or location, and whether an account
 * is linked to one of them. One reading for every route and page that asks.
 *
 * Usually one connection matches, but older data split teammates across several rows (a
 * company row, a location's own row, and the synthetic `loc:<id>` row a location-only install
 * made), so all of them are collected. A subaccount we hold no connection for has no linked
 * accounts: the answer is no, never "nothing to check".
 *
 * Which rows match depends on who names the company and the location together (`NamedBy`).
 *
 * A link (ghl_connection_users) is to the company. Which of its locations a linked account may
 * use is one rule, in lib/ghl/location-access.ts. Here are the link itself, and:
 *
 *  - `pickableFromSubaccount`: the account may be taken over, without signing in, by a viewer
 *    HighLevel's SSO payload places in that subaccount. The payload is weak proof (encrypted,
 *    not signed, never expires: lib/ghl/sso.ts), and a company holds many locations with
 *    different people in each, so this is narrower: the account must be linked AND must have
 *    been signed in inside that very location's frame before (ghl_subaccount_users, written
 *    by `recordSubaccountUser` when a request carried both a session for the account and
 *    HighLevel's payload for the place). A payload that names a location opens that location's
 *    accounts only; one that names only a company (the agency's own view) opens only accounts
 *    that were signed in from that agency view, never a location's.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { isPlaceholderGhlToken } from "@/lib/ghl/location-activation";
import { getServiceSupabase } from "@/lib/supabase/service";

/** Who says that the location is in the company: HighLevel itself (its payload), or only the address or body of the request. */
export type NamedBy = "highlevel" | "address";

/**
 * Our connections for a company, or for a location.
 *
 * HighLevel's payload names a location together with its company, so both count. A request may name any
 * two ids: there the location's own connections decide, and the company counts only when no location is
 * named or we hold no connection for it. Otherwise an account of one agency would reach another
 * agency's location by naming its own company beside it.
 *
 * Throws when a read fails: taken for "no connection", it would let the named company stand in.
 */
export async function subaccountConnectionIds(companyId: string | null, locationId: string | null, namedBy: NamedBy): Promise<string[]> {
	const supabase = getServiceSupabase();
	const ids = new Set<string>();
	const ofCompany = async (id: string) => {
		const { data, error } = await supabase.from("ghl_connections").select("id").eq("company_id", id);
		if (error) throw new Error(`The HighLevel connections could not be read: ${error.message}`);
		for (const c of data ?? []) ids.add(c.id as string);
	};
	if (locationId) {
		const { data, error } = await supabase.from("ghl_locations").select("connection_id").eq("location_id", locationId);
		if (error) throw new Error(`The HighLevel location could not be read: ${error.message}`);
		for (const l of data ?? []) {
			if (l.connection_id) ids.add(l.connection_id as string);
		}
		await ofCompany(`loc:${locationId}`);
	}
	if (companyId && (namedBy === "highlevel" || ids.size === 0)) await ofCompany(companyId);
	return Array.from(ids);
}

/** Whether the account is one of those linked to this HighLevel company or location. */
export async function linkedToSubaccount(
	userId: string,
	companyId: string | null,
	locationId: string | null,
	namedBy: NamedBy,
): Promise<boolean> {
	if (!userId || (!companyId && !locationId)) return false;
	const connectionIds = await subaccountConnectionIds(companyId, locationId, namedBy);
	if (connectionIds.length === 0) return false;
	const { data: access } = await getServiceSupabase()
		.from("ghl_connection_users")
		.select("id")
		.in("connection_id", connectionIds)
		.eq("user_id", userId)
		.limit(1);
	return Boolean(access && access.length > 0);
}

/** A place in ghl_subaccount_users: a location (company_id ''), or an agency's own view (location_id ''). */
type SubaccountPlace = { company_id: string; location_id: string };

/** The place a payload names: its location when it names one, otherwise its company's own view. */
function subaccountPlace(companyId: string | null, locationId: string | null): SubaccountPlace | null {
	if (locationId) return { company_id: "", location_id: locationId };
	if (companyId) return { company_id: companyId, location_id: "" };
	return null;
}

/**
 * Note that this account was signed in inside this location's frame (or this agency's view),
 * as this HighLevel user. Call it only when the request proved both: a session (or the
 * sign-in popup's grant) for the account, and HighLevel's payload for the place. The note is
 * what lets a linked account use the location (lib/ghl/location-access.ts) and be picked there.
 * A location that nobody's account runs yet becomes this one's (`giveLocationAccount`).
 * False when it could not be written.
 */
export async function recordSubaccountUser(input: {
	userId: string;
	companyId: string | null;
	locationId: string | null;
	hlUserId?: string | null;
}): Promise<boolean> {
	const place = subaccountPlace(input.companyId, input.locationId);
	if (!place || !input.userId) return false;
	try {
		await noteAt(getServiceSupabase(), { ...place, user_id: input.userId, hl_user_id: input.hlUserId ?? "" });
	} catch (err) {
		console.error("[ghl-subaccount-users] could not record", err instanceof Error ? err.message : err);
		return false;
	}
	if (input.locationId) await giveLocationAccount(input.userId, input.locationId);
	return true;
}

async function noteAt(supabase: SupabaseClient, row: SubaccountPlace & { user_id: string; hl_user_id: string }): Promise<void> {
	const { error } = await supabase
		.from("ghl_subaccount_users")
		.upsert(row, { onConflict: "company_id,location_id,user_id,hl_user_id", ignoreDuplicates: true });
	if (error) throw new Error(error.message);
}

/**
 * The company id under which ghl_subaccount_users holds who connected a location, or an agency, with this site's link.
 * They belong there like those signed in there, but nobody saw them inside HighLevel: the account picker, which reads
 * the plain id, does not offer them.
 */
export const installedAt = (id: string): string => `install:${id}`;

/** Note that this account connected this location, or installed the app for this agency. Throws when that cannot be written. */
export function recordInstaller(supabase: SupabaseClient, userId: string, id: string): Promise<void> {
	return noteAt(supabase, { company_id: installedAt(id), location_id: "", user_id: userId, hl_user_id: "" });
}

/**
 * The account of an agency's own install, or null: the workflows of its locations without an account of their own run
 * as this one (integrations/highlevel-workflows/store.ts). On a connection that one location's install or first
 * visitor made, the account is that location's, and no other location's workflows run as it.
 */
export function agencyAccount(conn: { user_id: string | null; user_type: string; access_token: string } | null | undefined): string | null {
	return conn?.user_type === "Company" && !isPlaceholderGhlToken(conn.access_token) ? conn.user_id : null;
}

/**
 * The account of a connection that one location's install or first visitor made, where it is this location's too: it is
 * still linked, and was signed in here or had steps of this location's workflows run as it. The database update
 * `location_accounts` writes it into such a location's row. Until an install has run that, after the new code is there,
 * this gives the same answer. Throws when it cannot be read.
 */
export async function visitorAccountAt(
	supabase: SupabaseClient,
	conn: { id: string; user_id: string | null; user_type: string; access_token: string } | null | undefined,
	locationId: string,
): Promise<string | null> {
	if (!conn?.user_id || agencyAccount(conn)) return null;
	const reads = await Promise.all([
		supabase.from("ghl_connection_users").select("user_id").eq("connection_id", conn.id).eq("user_id", conn.user_id).limit(1),
		supabase.from("ghl_subaccount_users").select("user_id").eq("location_id", locationId).eq("user_id", conn.user_id).limit(1),
		supabase.from("ghl_workflow_runs").select("user_id").eq("location_id", locationId).eq("user_id", conn.user_id).eq("kind", "action").eq("status", "done").limit(1),
	]);
	const failed = reads.find((r) => r.error);
	if (failed?.error) throw new Error(`Whose location this is could not be read: ${failed.error.message}`);
	const [linked, signedIn, ran] = reads.map((r) => (r.data ?? []).length > 0);
	return linked && (signedIn || ran) ? conn.user_id : null;
}

/**
 * The first account that was signed in at this location and is linked to its connection still. A location is left
 * without an account of its own when that one is deleted, or when the location goes to another company and comes back.
 * Throws when it cannot be read.
 */
async function firstSignedInAt(supabase: SupabaseClient, conn: { id: string } | null | undefined, locationId: string): Promise<string | null> {
	if (!conn) return null;
	const { data: seen, error } = await supabase.from("ghl_subaccount_users").select("user_id").eq("location_id", locationId).order("created_at").limit(100);
	if (error) throw new Error(`Whose location this is could not be read: ${error.message}`);
	const ids = ((seen ?? []) as Array<{ user_id: string }>).map((s) => s.user_id);
	if (ids.length === 0) return null;
	const { data: links, error: unread } = await supabase.from("ghl_connection_users").select("user_id").eq("connection_id", conn.id).in("user_id", [...new Set(ids)]);
	if (unread) throw new Error(`Whose location this is could not be read: ${unread.message}`);
	const linked = new Set((links ?? []).map((l) => l.user_id as string));
	return ids.find((id) => linked.has(id)) ?? null;
}

/**
 * The account a location's workflows run as: its own, the agency's, the one of a connection that its own install or
 * first visitor made, or the first of those signed in there. Throws when it cannot be read.
 */
export async function workflowAccount(
	supabase: SupabaseClient,
	conn: { id: string; user_id: string | null; user_type: string; access_token: string } | null | undefined,
	location: { location_id: string; user_id: string | null },
): Promise<string | null> {
	return (
		location.user_id ??
		agencyAccount(conn) ??
		(await visitorAccountAt(supabase, conn, location.location_id)) ??
		(await firstSignedInAt(supabase, conn, location.location_id))
	);
}

/**
 * Write a connection's account into its locations that have none of their own and whose workflows run as it, before the
 * connection gets another account or none: they go on as before. The database update `location_accounts` does the same
 * for the connections it finds. Throws when it cannot.
 */
export async function keepLocationAccounts(supabase: SupabaseClient, conn: { id: string; user_id: string | null; user_type: string; access_token: string }): Promise<void> {
	if (!conn.user_id) return;
	const ofConnection = () => supabase.from("ghl_locations").update({ user_id: conn.user_id }).eq("connection_id", conn.id).is("user_id", null);
	if (agencyAccount(conn)) {
		const { error } = await ofConnection();
		if (error) throw new Error(error.message);
		return;
	}
	const { data: locations, error } = await supabase.from("ghl_locations").select("location_id").eq("connection_id", conn.id).is("user_id", null);
	if (error) throw new Error(error.message);
	for (const { location_id } of (locations ?? []) as Array<{ location_id: string }>) {
		if (!(await visitorAccountAt(supabase, conn, location_id))) continue;
		const { error: notKept } = await ofConnection().eq("location_id", location_id);
		if (notKept) throw new Error(notKept.message);
	}
}

/**
 * Make this account the one a location's workflows run as, where the location has none and its agency's own install
 * gives it none. Call it only for a location HighLevel named. Best effort: the next visit does what this one could not.
 */
export async function giveLocationAccount(userId: string, locationId: string): Promise<void> {
	try {
		const supabase = getServiceSupabase();
		const { data: location, error: noLocation } = await supabase.from("ghl_locations").select("connection_id").eq("location_id", locationId).is("user_id", null).maybeSingle();
		if (noLocation) throw new Error(noLocation.message);
		if (!location) return;
		const { data: conn, error: noConnection } = await supabase.from("ghl_connections").select("id, user_id, user_type, access_token").eq("id", location.connection_id).maybeSingle();
		if (noConnection) throw new Error(noConnection.message);
		const agencys = agencyAccount(conn);
		if (agencys && agencys !== userId) return;
		const account = (await workflowAccount(supabase, conn, { location_id: locationId, user_id: null })) ?? userId;
		const { error } = await supabase.from("ghl_locations").update({ user_id: account }).eq("location_id", locationId).is("user_id", null);
		if (error) throw new Error(error.message);
	} catch (err) {
		console.error("[ghl-subaccount-users] a location was not given its account", err instanceof Error ? err.message : err);
	}
}

/**
 * Whether an account that is linked to a connection belongs to its agency: it installed the app for the agency, or was
 * signed in in the agency's own view in HighLevel. A link is not enough, since every client of the agency has one.
 * Throws when it cannot be read.
 */
export async function belongsToAgency(userId: string, conn: { user_id: string | null; company_id: string; user_type: string; access_token: string }): Promise<boolean> {
	if (agencyAccount(conn) === userId) return true;
	const { data, error } = await getServiceSupabase()
		.from("ghl_subaccount_users")
		.select("id")
		.in("company_id", [conn.company_id, installedAt(conn.company_id)])
		.eq("user_id", userId)
		.limit(1);
	if (error) throw new Error(`Whether this account belongs to the agency could not be read: ${error.message}`);
	return (data ?? []).length > 0;
}

/**
 * Whether this account, which is linked to the connection, may list an agency's sub-accounts and connect them with the
 * agency's token. What cannot be read is a no.
 */
export async function mayPickAgencyLocations(userId: string, conn: Parameters<typeof belongsToAgency>[1]): Promise<boolean> {
	return belongsToAgency(userId, conn).catch(() => false);
}

/** What somebody who may not is told. */
export const AGENCY_PICKER_REFUSAL =
	"Only the account that installed Action Editor for the agency, or one that has signed in to Action Editor from the agency's own view in HighLevel, can connect the agency's sub-accounts. To connect your own sub-account, install Action Editor on it in HighLevel.";

/** The accounts that have been signed in inside this place. Throws when that cannot be read. */
export async function subaccountUserIds(companyId: string | null, locationId: string | null): Promise<string[]> {
	const place = subaccountPlace(companyId, locationId);
	if (!place) return [];
	const { data, error } = await getServiceSupabase()
		.from("ghl_subaccount_users")
		.select("user_id")
		.eq("company_id", place.company_id)
		.eq("location_id", place.location_id);
	if (error) throw new Error(`Who has signed in here could not be read: ${error.message}`);
	return Array.from(new Set((data ?? []).map((r) => r.user_id as string)));
}

/**
 * Whether a viewer HighLevel places in this subaccount may become this account without
 * signing in: it is linked to the company, and it has been signed in inside this very place.
 * Anything that cannot be read is a no.
 */
export async function pickableFromSubaccount(
	userId: string,
	companyId: string | null,
	locationId: string | null,
): Promise<boolean> {
	const place = subaccountPlace(companyId, locationId);
	if (!userId || !place) return false;
	const { data: here } = await getServiceSupabase()
		.from("ghl_subaccount_users")
		.select("id")
		.eq("company_id", place.company_id)
		.eq("location_id", place.location_id)
		.eq("user_id", userId)
		.limit(1);
	if (!here || here.length === 0) return false;
	// Still linked: disconnecting an account takes it out of the picker everywhere.
	return linkedToSubaccount(userId, companyId, locationId, "highlevel").catch(() => false);
}
