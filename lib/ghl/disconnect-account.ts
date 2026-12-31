/**
 * Taking an account off a HighLevel location, or off a whole agency (app/api/ghl/disconnect-user).
 *
 * At a location the account loses that location only: the note that it was signed in there, and the location's
 * workflows if they run as it. Its link to the connection goes when nothing else of its is left on it. In the agency's
 * own view it loses every location of the agency, and the link.
 *
 * A location's own people and the agency's (lib/ghl/location-access.ts) may take somebody off the location, the
 * agency's people may take somebody off the agency, and everybody may take themselves off either.
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { IDS, type LocationTie, peopleOfLocations, rowsWhere, usableLocations } from "@/lib/ghl/location-access";
import { agencyAccount, belongsToAgency, installedAt, keepLocationAccounts } from "@/lib/ghl/subaccount-links";

type Connection = { id: string; user_id: string | null; company_id: string; user_type: string; access_token: string };
/** Who may use each location, as peopleOfLocations answers it. */
type People = Map<string, Map<string, LocationTie>>;

const CONNECTION = "id, user_id, company_id, user_type, access_token";

/**
 * Take `userId` off the place named, for `by`. False when `by` may not, or there is no such place: nothing was changed.
 * Throws when a read or a write failed: asking again does what is left, but for a link that opens nothing any more.
 */
export async function disconnectAccount(
	supabase: SupabaseClient,
	{ userId, by, companyId, locationId }: { userId: string; by: string; companyId: string | null; locationId: string | null },
): Promise<boolean> {
	if (locationId) {
		const people = await peopleOfLocations(supabase, [locationId]);
		const here = people.get(locationId);
		if (here?.has(by)) {
			if (!here.has(userId)) return true;
			const [{ connection_id }] = await rowsWhere<{ connection_id: string }>(supabase, "ghl_locations", "connection_id", "location_id", [locationId]);
			const [conn] = await rowsWhere<Connection>(supabase, "ghl_connections", CONNECTION, "id", [connection_id]);
			await passOn(supabase, conn, people, { userId, by });
			await forget(supabase, conn, [locationId], { userId });
			return true;
		}
	}
	// The agency's own view, or a location that is not there for `by`: there they can only take off themselves.
	const [conn] = companyId ? await rowsWhere<Connection>(supabase, "ghl_connections", CONNECTION, "company_id", [companyId]) : [];
	if (!conn || (locationId && by !== userId)) return false;
	const links = await rowsWhere<{ user_id: string }>(supabase, "ghl_connection_users", "user_id", "connection_id", [conn.id]);
	if (!links.some((l) => l.user_id === by) || (by !== userId && !(await belongsToAgency(by, conn)))) return false;
	if (locationId) {
		await forget(supabase, conn, [locationId], { userId });
		return true;
	}
	const ids = (await rowsWhere<{ location_id: string }>(supabase, "ghl_locations", "location_id", "connection_id", [conn.id])).map((l) => l.location_id);
	await passOn(supabase, conn, await peopleOfLocations(supabase, ids), { userId, by, everywhere: true });
	await forget(supabase, conn, ids, { userId, everywhere: true });
	return true;
}

/**
 * Give the locations that run as `userId` their next account at once, so that no step of their workflows fails
 * meanwhile: the account of the agency's own install (the row then names nobody), else `by`, else the first of the
 * others who were signed in there, else nobody.
 */
async function passOn(supabase: SupabaseClient, conn: Connection, people: People, { userId, by, everywhere = false }: { userId: string; by: string; everywhere?: boolean }): Promise<void> {
	let agencys = agencyAccount(conn);
	if (conn.user_id === userId && (everywhere || !agencys)) {
		agencys = agencys && by !== userId ? by : null;
		// With nobody next, the locations that run as this account by way of the connection get it into their rows first.
		if (!agencys) await keepLocationAccounts(supabase, conn);
		const { error } = await supabase.from("ghl_connections").update({ user_id: agencys }).eq("id", conn.id).eq("user_id", userId);
		if (error) throw new Error(error.message);
	}
	const locations = await rowsWhere<{ id: string; location_id: string; user_id: string | null }>(supabase, "ghl_locations", "id, location_id, user_id", "location_id", [...people.keys()], (query) => query.eq("connection_id", conn.id));
	const next = new Map<string | null, { named: string[]; unnamed: string[] }>();
	for (const location of locations) {
		if ((location.user_id ?? agencys) !== userId) continue;
		const others = new Map([...(people.get(location.location_id) ?? [])].filter(([id]) => id !== userId));
		const signedIn = [...others].find(([, tie]) => tie === "here")?.[0] ?? null;
		const account = agencys && agencys !== userId ? null : others.has(by) ? by : signedIn;
		const ids = next.get(account) ?? { named: [], unnamed: [] };
		(location.user_id ? ids.named : ids.unnamed).push(location.id);
		next.set(account, ids);
	}
	for (const [account, { named, unnamed }] of next) {
		const set = () => supabase.from("ghl_locations").update({ user_id: account });
		for (let i = 0; i < named.length; i += IDS) await done(set().in("id", named.slice(i, i + IDS)).eq("user_id", userId));
		if (account) for (let i = 0; i < unnamed.length; i += IDS) await done(set().in("id", unnamed.slice(i, i + IDS)).is("user_id", null));
	}
}

/** Delete the notes that `userId` was signed in at these locations or connected them, and the links that then open nothing. */
async function forget(supabase: SupabaseClient, conn: Connection, locationIds: readonly string[], { userId, everywhere = false }: { userId: string; everywhere?: boolean }): Promise<void> {
	const remove = async (table: string, column: string, values: readonly string[]) => {
		for (let i = 0; i < values.length; i += IDS) await done(supabase.from(table).delete().eq("user_id", userId).in(column, values.slice(i, i + IDS)));
	};
	await remove("ghl_subaccount_users", "location_id", locationIds);
	await remove("ghl_subaccount_users", "company_id", [...locationIds.map(installedAt), ...(everywhere ? [conn.company_id, installedAt(conn.company_id)] : [])]);
	const own = await rowsWhere<{ id: string }>(supabase, "ghl_connections", "id", "company_id", locationIds.map((id) => `loc:${id}`));
	await remove("ghl_connection_users", "connection_id", own.map((c) => c.id));
	const left = !everywhere && ((await belongsToAgency(userId, conn)) || (await usableLocations(supabase, userId)).some((l) => l.company_id === conn.company_id));
	if (!left) await remove("ghl_connection_users", "connection_id", [conn.id]);
}

async function done(write: PromiseLike<{ error: { message: string } | null }>): Promise<void> {
	const { error } = await write;
	if (error) throw new Error(error.message);
}
