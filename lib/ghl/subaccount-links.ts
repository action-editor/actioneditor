/**
 * Which of our connections stand for a HighLevel company or location, and whether an account
 * is linked to one of them. One reading for every route that asks (set-active-user,
 * page-context, connected-users).
 *
 * Usually one connection matches, but older data split teammates across several rows (a
 * company row, a location's own row, and the synthetic `loc:<id>` row a location-only install
 * made), so all of them are collected. A subaccount we hold no connection for has no linked
 * accounts: the answer is no, never "nothing to check".
 *
 * Two readings, for two kinds of proof:
 *
 *  - `linkedToSubaccount`: the account is linked to the company (ghl_connection_users, which
 *    covers every location under it). For a caller who has proven the account itself, with a
 *    session.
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
import { getServiceSupabase } from "@/lib/supabase/service";

export async function subaccountConnectionIds(companyId: string | null, locationId: string | null): Promise<string[]> {
	const supabase = getServiceSupabase();
	const ids = new Set<string>();
	if (companyId) {
		const { data } = await supabase.from("ghl_connections").select("id").eq("company_id", companyId);
		for (const c of data ?? []) ids.add(c.id as string);
	}
	if (locationId) {
		const { data } = await supabase.from("ghl_locations").select("connection_id").eq("location_id", locationId);
		for (const l of data ?? []) {
			if (l.connection_id) ids.add(l.connection_id as string);
		}
		const { data: bySynthetic } = await supabase
			.from("ghl_connections")
			.select("id")
			.eq("company_id", `loc:${locationId}`);
		for (const c of bySynthetic ?? []) ids.add(c.id as string);
	}
	return Array.from(ids);
}

/** Whether the account is one of those linked to this HighLevel company or location. */
export async function linkedToSubaccount(
	userId: string,
	companyId: string | null,
	locationId: string | null,
): Promise<boolean> {
	if (!userId || (!companyId && !locationId)) return false;
	const connectionIds = await subaccountConnectionIds(companyId, locationId);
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
 * sign-in popup's grant) for the account, and HighLevel's payload for the place. Best effort:
 * a failure only means the account is not offered in the picker there yet.
 */
export async function recordSubaccountUser(input: {
	userId: string;
	companyId: string | null;
	locationId: string | null;
	hlUserId?: string | null;
}): Promise<void> {
	const place = subaccountPlace(input.companyId, input.locationId);
	if (!place || !input.userId) return;
	try {
		await getServiceSupabase()
			.from("ghl_subaccount_users")
			.upsert(
				{ ...place, user_id: input.userId, hl_user_id: input.hlUserId ?? "" },
				{ onConflict: "company_id,location_id,user_id,hl_user_id", ignoreDuplicates: true },
			);
	} catch (err) {
		console.error("[ghl-subaccount-users] could not record", err instanceof Error ? err.message : err);
	}
}

/** The accounts that have been signed in inside this place. Empty when the table cannot be read. */
export async function subaccountUserIds(companyId: string | null, locationId: string | null): Promise<string[]> {
	const place = subaccountPlace(companyId, locationId);
	if (!place) return [];
	const { data } = await getServiceSupabase()
		.from("ghl_subaccount_users")
		.select("user_id")
		.eq("company_id", place.company_id)
		.eq("location_id", place.location_id);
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
	return linkedToSubaccount(userId, companyId, locationId);
}

/**
 * Forget where an account was signed in, for every place under these connections: it was
 * disconnected from them, and linking it again later should not bring the old places back.
 */
export async function forgetSubaccountUser(userId: string, connectionIds: string[]): Promise<void> {
	if (!userId || connectionIds.length === 0) return;
	try {
		const supabase = getServiceSupabase();
		const [{ data: locations }, { data: connections }] = await Promise.all([
			supabase.from("ghl_locations").select("location_id").in("connection_id", connectionIds),
			supabase.from("ghl_connections").select("company_id").in("id", connectionIds),
		]);
		const locationIds = Array.from(new Set((locations ?? []).map((l) => l.location_id as string).filter(Boolean)));
		const companyIds = Array.from(new Set((connections ?? []).map((c) => c.company_id as string).filter(Boolean)));
		if (locationIds.length > 0) {
			await supabase.from("ghl_subaccount_users").delete().eq("user_id", userId).in("location_id", locationIds);
		}
		if (companyIds.length > 0) {
			await supabase.from("ghl_subaccount_users").delete().eq("user_id", userId).in("company_id", companyIds);
		}
	} catch (err) {
		console.error("[ghl-subaccount-users] could not forget", err instanceof Error ? err.message : err);
	}
}
