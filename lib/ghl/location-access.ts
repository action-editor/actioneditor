/**
 * Which HighLevel locations an account may use. One rule for every route, list and store that reaches a location for
 * somebody. The clients of one agency do not see each other: each of them is linked to the agency's connection
 * (ghl_connection_users), so the link alone does not say which of its locations are theirs.
 *
 * An account may use a location when it is linked to the location's connection and one of these is true (`LocationTie`):
 *   account  the location's row names it: its workflows run as this account (ghl_locations.user_id);
 *   here     it was signed in at that location, or connected it with this site's link (ghl_subaccount_users). A link to
 *            the connection a location has of its own (`loc:<location id>`), which stands for no other, is enough;
 *   agency   it belongs to the agency: it installed the app for the agency (`agencyAccount`), or was signed in in the
 *            agency's own view in HighLevel. It may use all of the agency's locations.
 *
 * A read that fails throws: it opens nothing, and does not read as "nobody is linked".
 *
 * Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { PLACEHOLDER_TOKENS } from "@/lib/ghl/location-activation";
import { isSharedGhlLocation } from "@/lib/ghl/shared-location";
import { agencyAccount, installedAt, subaccountConnectionIds } from "@/lib/ghl/subaccount-links";

type Db = Pick<SupabaseClient, "from">;
type Query = ReturnType<ReturnType<Db["from"]>["select"]>;

/** Why an account may use a location, the closest reason first. */
export type LocationTie = "account" | "here" | "agency";

type Connection = { id: string; company_id: string; user_id: string | null; user_type: string; access_token: string };
type Location = { id: string; connection_id: string; location_id: string; location_name: string | null; user_id: string | null; is_active: boolean; created_at: string };
type Link = { connection_id: string; user_id: string };
type SignIn = { company_id: string; location_id: string; user_id: string; created_at: string };

const CONNECTION = "id, company_id, user_id, user_type, access_token";
const LOCATION = "id, connection_id, location_id, location_name, user_id, is_active, created_at";
const LINK = "connection_id, user_id";
const SIGN_IN = "company_id, location_id, user_id, created_at";

/** PostgREST answers one read with at most this many rows. */
const ROWS = 1000;
/** Ids named in one request's address. */
export const IDS = 100;

/** Every row whose `column` is one of `values`, however many there are. */
export async function rowsWhere<T>(
	db: Db,
	table: string,
	columns: string,
	column: string,
	values: readonly string[],
	narrow: (query: Query) => Query = (query) => query,
): Promise<T[]> {
	const ids = [...new Set(values)];
	const out: T[] = [];
	for (let i = 0; i < ids.length; i += IDS) {
		for (let from = 0, read = ROWS; read === ROWS; from += ROWS) {
			const { data, error } = await narrow(db.from(table).select(columns).in(column, ids.slice(i, i + IDS)) as unknown as Query)
				.order("id")
				.range(from, from + ROWS - 1);
			if (error) throw new Error(`Who may use a HighLevel location could not be read: ${error.message}`);
			const rows = (data ?? []) as unknown as T[];
			read = rows.length;
			out.push(...rows);
		}
	}
	return out;
}

/** The rule, for what was read about some accounts and locations. */
function ruleFrom(connections: readonly Connection[], links: readonly Link[], signIns: readonly SignIn[]) {
	const byId = new Map(connections.map((c) => [c.id, c]));
	const linked = new Set(links.map((l) => `${l.connection_id} ${l.user_id}`));
	// A location's own connection stands for it also when its row is on its agency's by now.
	const linkedToItsOwn = new Set(links.map((l) => `${byId.get(l.connection_id)?.company_id} ${l.user_id}`));
	const seen = new Set(signIns.map((s) => `${s.company_id} ${s.location_id} ${s.user_id}`));
	const connected = (id: string, userId: string) => seen.has(`${installedAt(id)}  ${userId}`);
	const tie = (location: Location, userId: string): LocationTie | null => {
		const own = linkedToItsOwn.has(`loc:${location.location_id} ${userId}`);
		if (!own && !linked.has(`${location.connection_id} ${userId}`)) return null;
		if (location.user_id === userId) return "account";
		if (own || seen.has(` ${location.location_id} ${userId}`) || connected(location.location_id, userId)) return "here";
		const conn = byId.get(location.connection_id);
		if (!conn) return null;
		return agencyAccount(conn) === userId || seen.has(`${conn.company_id}  ${userId}`) || connected(conn.company_id, userId) ? "agency" : null;
	};
	const owned = (location: Location, userId: string): boolean =>
		location.user_id === userId || byId.get(location.connection_id)?.user_id === userId || connected(location.location_id, userId);
	return { byId, tie, owned };
}

/** `only`: no other locations than these. `state`: only those switched on, or of those only the ones with a token of their own. */
interface Which {
	only?: readonly string[];
	state?: "on" | "connected";
}

/** The rule for these accounts, with every location it can say yes to: those of the connections they are linked to. */
async function forAccounts(db: Db, userIds: readonly string[], { only, state }: Which) {
	const links = await rowsWhere<Link>(db, "ghl_connection_users", LINK, "user_id", userIds);
	if (links.length === 0) return { locations: [], ...ruleFrom([], [], []) };
	const linkedTo = links.map((l) => l.connection_id);
	const inState = (query: Query): Query => {
		if (!state) return query;
		const on = query.eq("is_active", true);
		return state === "on" ? on : [...PLACEHOLDER_TOKENS].reduce((q, token) => q.neq("access_token", token), on);
	};
	const locationsWhere = (column: string, values: readonly string[]) => rowsWhere<Location>(db, "ghl_locations", LOCATION, column, values, inState);
	const [signIns, connections, found] = await Promise.all([
		rowsWhere<SignIn>(db, "ghl_subaccount_users", SIGN_IN, "user_id", userIds),
		rowsWhere<Connection>(db, "ghl_connections", CONNECTION, "id", linkedTo),
		only ? locationsWhere("location_id", only) : locationsWhere("connection_id", linkedTo),
	]);
	const own = only ? [] : await locationsWhere("location_id", connections.filter((c) => c.company_id.startsWith("loc:")).map((c) => c.company_id.slice(4)));
	const locations = [...new Map([...found, ...own].map((l) => [l.id, l])).values()];
	const read = new Set(linkedTo);
	const others = await rowsWhere<Connection>(db, "ghl_connections", CONNECTION, "id", locations.map((l) => l.connection_id).filter((id) => !read.has(id)));
	return { locations, ...ruleFrom([...connections, ...others], links, signIns) };
}

export interface UsableLocation {
	/** ghl_locations.id: the row whose token asks HighLevel. */
	id: string;
	location_id: string;
	location_name: string | null;
	company_id: string | null;
	is_active: boolean;
	created_at: string;
	tie: LocationTie;
	/** Listed as the account's own: its row names it, it connected it, or the connection is its. The others are listed as shared with it. */
	owned: boolean;
}

/** The locations this account may use, the newest first. */
export async function usableLocations(db: Db, userId: string, which: Which = {}): Promise<UsableLocation[]> {
	const { locations, byId, tie, owned } = await forAccounts(db, [userId], which);
	return locations
		.flatMap((l) => {
			const why = tie(l, userId);
			if (!why) return [];
			const { id, location_id, location_name, is_active, created_at } = l;
			return [{ id, location_id, location_name, is_active, created_at, company_id: byId.get(l.connection_id)?.company_id ?? null, tie: why, owned: owned(l, userId) }];
		})
		.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || a.id.localeCompare(b.id));
}

/** This location, if the account may use it and it is switched on; null otherwise, as for one that is not there. */
export async function usableLocation(db: Db, userId: string, locationId: string): Promise<UsableLocation | null> {
	return (await usableLocations(db, userId, { only: [locationId], state: "on" }))[0] ?? null;
}

/** Whether an account may use this location, switched on or not. */
export async function mayUseLocation(db: Db, userId: string, locationId: string): Promise<boolean> {
	return (await usableLocations(db, userId, { only: [locationId] })).length > 0;
}

/**
 * Where an account's files go when it has not chosen a location: the connected ones whose row names it, or if there are
 * none those where it was signed in, the newest first. Never one it may use only because it belongs to the agency: that
 * is a client's library.
 */
export async function uploadLocations(db: Db, userId: string): Promise<UsableLocation[]> {
	const usable = (await usableLocations(db, userId, { state: "connected" })).filter((l) => !isSharedGhlLocation(l.location_id));
	const named = usable.filter((l) => l.tie === "account");
	return named.length > 0 ? named : usable.filter((l) => l.tie === "here");
}

/**
 * Whether an account may act in the place that a request's address or body names; null when we hold nothing of that
 * place. A location we hold decides by itself, whatever company stands beside it. With no location, or one we hold
 * nothing of, the account must be linked to the company named: such a request reaches the account's own things and no
 * location.
 */
export async function mayUseSubaccount(db: Db, userId: string, companyId: string | null, locationId: string | null): Promise<boolean | null> {
	const held = await subaccountConnectionIds(companyId, locationId, "address");
	if (held.length === 0) return null;
	if (locationId) {
		const { locations, tie } = await forAccounts(db, [userId], { only: [locationId] });
		if (locations.length > 0) return locations.some((l) => tie(l, userId) !== null);
	}
	return (await rowsWhere<Link>(db, "ghl_connection_users", LINK, "connection_id", held, (query) => query.eq("user_id", userId))).length > 0;
}

/** The ids of the locations each of these accounts may use. */
export async function locationsOfAccounts(db: Db, userIds: readonly string[]): Promise<Map<string, Set<string>>> {
	const { locations, tie } = await forAccounts(db, userIds, {});
	return new Map(userIds.map((userId) => [userId, new Set(locations.filter((l) => tie(l, userId)).map((l) => l.location_id))]));
}

/**
 * Who may use each of these locations, and why: first those who were signed in there, in that order. A location we hold
 * nothing of is not in the answer.
 */
export async function peopleOfLocations(db: Db, locationIds: readonly string[]): Promise<Map<string, Map<string, LocationTie>>> {
	const locations = await rowsWhere<Location>(db, "ghl_locations", LOCATION, "location_id", locationIds);
	const ids = locations.map((l) => l.location_id);
	const [theirs, own] = await Promise.all([
		rowsWhere<Connection>(db, "ghl_connections", CONNECTION, "id", locations.map((l) => l.connection_id)),
		rowsWhere<Connection>(db, "ghl_connections", CONNECTION, "company_id", ids.map((id) => `loc:${id}`)),
	]);
	const connections = [...new Map([...theirs, ...own].map((c) => [c.id, c])).values()];
	const [links, here, elsewhere] = await Promise.all([
		rowsWhere<Link>(db, "ghl_connection_users", LINK, "connection_id", connections.map((c) => c.id)),
		rowsWhere<SignIn>(db, "ghl_subaccount_users", SIGN_IN, "location_id", ids),
		rowsWhere<SignIn>(db, "ghl_subaccount_users", SIGN_IN, "company_id", [...theirs.flatMap((c) => [c.company_id, installedAt(c.company_id)]), ...ids.map(installedAt)]),
	]);
	const signIns = [...here, ...elsewhere].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
	const { tie } = ruleFrom(connections, links, signIns);
	const linkedUsers = links.map((l) => l.user_id);
	return new Map(
		locations.map((l) => {
			const signedIn = signIns.filter((s) => s.location_id === l.location_id || s.company_id === installedAt(l.location_id)).map((s) => s.user_id);
			const people = new Map<string, LocationTie>();
			for (const userId of new Set([...signedIn, ...linkedUsers])) {
				const why = tie(l, userId);
				if (why) people.set(userId, why);
			}
			return [l.location_id, people];
		}),
	);
}
