/**
 * After an agency (Company) install: ask HighLevel which sub-accounts the app
 * was installed on, and connect each one, so nobody types a location id.
 *
 * HighLevel: GET /oauth/installedLocations (agency token, Version 2021-07-28)
 * lists the company's locations with `isInstalled`; isInstalled=true keeps
 * only those the person ticked on HighLevel's install screen.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { getLocationTokenFromAgency } from "@/lib/ghl";
import { isPlaceholderGhlToken, PLACEHOLDER_TOKENS } from "@/lib/ghl/location-activation";
import { workflowAccount } from "@/lib/ghl/subaccount-links";
import { ghlAppId } from "@/lib/ghl/webhook-event";

const GHL_API_BASE = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const API_VERSION = "2021-07-28";
const PAGE = 100;
/** A company with more installed sub-accounts than this is listed in part. */
const MAX_PAGES = 20;

export type InstalledLocation = { id: string; name: string | null };

type InstalledLocationsPage = {
	locations?: Array<{ _id?: unknown; id?: unknown; name?: unknown; isInstalled?: unknown }>;
	count?: unknown;
};

/** The sub-accounts of this company that have our app installed. */
export async function listInstalledLocations(
	agencyToken: string,
	companyId: string,
	opts: { appId?: string | null; fetchImpl?: typeof fetch } = {},
): Promise<InstalledLocation[]> {
	const appId = opts.appId !== undefined ? opts.appId : ghlAppId();
	if (!appId) throw new Error("GHL_CLIENT_ID is not set, so the app id is unknown.");
	const doFetch = opts.fetchImpl ?? fetch;
	const out = new Map<string, InstalledLocation>();
	for (let page = 0; page < MAX_PAGES; page++) {
		const params = new URLSearchParams({
			companyId,
			appId,
			isInstalled: "true",
			limit: String(PAGE),
			skip: String(page * PAGE),
		});
		const res = await doFetch(`${GHL_API_BASE}/oauth/installedLocations?${params}`, {
			headers: { Accept: "application/json", Version: API_VERSION, Authorization: `Bearer ${agencyToken}` },
		});
		if (!res.ok) throw new Error(`HighLevel installed locations failed: ${res.status} ${await res.text()}`);
		const body = (await res.json()) as InstalledLocationsPage;
		const rows = Array.isArray(body.locations) ? body.locations : [];
		for (const row of rows) {
			const id = typeof row._id === "string" ? row._id : typeof row.id === "string" ? row.id : "";
			// isInstalled=true already filters; a row that says false is still left out.
			if (!id || row.isInstalled === false) continue;
			out.set(id, { id, name: typeof row.name === "string" && row.name.trim() ? row.name.trim() : null });
		}
		const total = typeof body.count === "number" ? body.count : null;
		if (rows.length < PAGE || (total !== null && (page + 1) * PAGE >= total)) break;
	}
	return [...out.values()];
}

export type AgencyConnection = {
	id: string;
	user_id: string | null;
	company_id: string;
	access_token: string;
};

/**
 * Which locations that are on here with a token of their own stay as they are: another account's, for somebody who
 * picks locations; or all, for what connects them by itself, since a location's own install may come in between.
 */
type KeepConnected = "others" | "all";

/** `taken`: the location stayed as it is, because it is on and another account's. */
export type LocationConnectResult = { locationId: string; ok: boolean; error?: string; taken?: true };

type LocationToConnect = { id: string; name?: string | null };

/** The ones of these that are not on here with a token of their own, those with a row first: their workflows wait. */
export async function notConnectedHere(supabase: SupabaseClient, locations: readonly LocationToConnect[]): Promise<LocationToConnect[]> {
	const here = new Map<string, boolean>();
	for (let i = 0; i < locations.length; i += PAGE) {
		const ids = locations.slice(i, i + PAGE).map((l) => l.id);
		const { data, error } = await supabase.from("ghl_locations").select("location_id, is_active, access_token").in("location_id", ids);
		if (error) throw new Error(error.message);
		for (const row of data ?? []) here.set(row.location_id as string, row.is_active === true && !isPlaceholderGhlToken(row.access_token as string));
	}
	return [...locations.filter((l) => here.get(l.id) === false), ...locations.filter((l) => !here.has(l.id))];
}

/**
 * Mint a location token from the agency token for each id and keep it active. A location keeps the account it has
 * (`saveLocation`); one without gets `conn.user_id`. Where the locations are connected by themselves (`keep: "all"`)
 * nobody chose them, so they get none: they run as the agency's account all the same, and that account's own uploads
 * do not start to go to the newest client's library (`uploadLocations`).
 */
export async function connectAgencyLocations(
	supabase: SupabaseClient,
	conn: AgencyConnection,
	locations: readonly LocationToConnect[],
	opts: { mintToken?: typeof getLocationTokenFromAgency; keep?: KeepConnected } = {},
): Promise<LocationConnectResult[]> {
	const mint = opts.mintToken ?? getLocationTokenFromAgency;
	const results: LocationConnectResult[] = [];
	for (const loc of locations) {
		try {
			const token = await mint(conn.access_token, conn.company_id, loc.id);
			const now = Date.now();
			const row = {
				connection_id: conn.id,
				location_id: loc.id,
				...(loc.name ? { location_name: loc.name } : {}),
				access_token: token.access_token,
				refresh_token: token.refresh_token,
				token_expires_at: new Date(now + token.expires_in * 1000).toISOString(),
				is_active: true,
				updated_at: new Date(now).toISOString(),
			};
			const saved = await saveLocation(supabase, row, opts.keep === "all" ? null : conn.user_id, { keep: opts.keep });
			results.push(saved || opts.keep === "all" ? { locationId: loc.id, ok: true } : { locationId: loc.id, ok: false, taken: true, error: "It changed while it was being connected. Try again." });
		} catch (err) {
			results.push({ locationId: loc.id, ok: false, error: err instanceof Error ? err.message : "Unknown error" });
		}
	}
	return results;
}

/** What an install writes about a location: the connection it is on, and its new tokens. */
type LocationRow = {
	connection_id: string;
	location_id: string;
	access_token: string;
	refresh_token: string;
	token_expires_at: string;
	is_active: boolean;
	updated_at: string;
};
type LocationBefore = { id: string; connection_id: string; user_id: string | null; is_active: boolean; access_token: string };

/** A row that somebody else writes at every try is given up. */
const TRIES = 5;

/**
 * Write what an install brought into a location's row. `given`: the account it gets when it has none (`accountAfter`).
 * The row is written only as it was read, and read again when it changed: two requests at once cannot give a location
 * to both or take it from one another. The same goes for what `keep` leaves alone. False when it stays as it was.
 */
export async function saveLocation(
	supabase: SupabaseClient,
	row: LocationRow,
	given: string | null,
	{ keep, agencys }: { keep?: KeepConnected; agencys?: string | null } = {},
): Promise<boolean> {
	const table = () => supabase.from("ghl_locations");
	for (let attempt = 0; attempt < TRIES; attempt++) {
		const { data, error } = await table().select("id, connection_id, user_id, is_active, access_token").eq("location_id", row.location_id).maybeSingle();
		if (error) throw new Error(error.message);
		const before = data as LocationBefore | null;
		if (!before) {
			const added = await table().upsert({ ...row, user_id: given }, { onConflict: "location_id", ignoreDuplicates: true }).select("id");
			if (added.error) throw new Error(added.error.message);
			if (added.data?.length) return true;
			continue;
		}
		const off = !before.is_active || isPlaceholderGhlToken(before.access_token);
		if (!off && (keep === "all" || (keep === "others" && before.user_id && before.user_id !== given))) return false;
		let write = table()
			.update({ ...row, user_id: await accountAfter(supabase, before, row, given, agencys ?? null) })
			.eq("id", before.id)
			.eq("connection_id", before.connection_id);
		write = before.user_id ? write.eq("user_id", before.user_id) : write.is("user_id", null);
		if (keep && off) write = write.or(`is_active.eq.false,access_token.in.(${[...PLACEHOLDER_TOKENS].join(",")})`);
		const written = await write.select("id");
		if (written.error) throw new Error(written.error.message);
		if (written.data?.length) {
			if (before.connection_id !== row.connection_id) await leaveKeysBehind(supabase, row.location_id);
			return true;
		}
	}
	throw new Error("It changed while it was being connected. Try again.");
}

/** People's own keys do not go along to another agency. Best effort: the location is connected whatever happens here. */
async function leaveKeysBehind(supabase: SupabaseClient, locationId: string): Promise<void> {
	await import("@/integrations/highlevel-workflows")
		.then((m) => m.unlinkLostKeys({ locationId }, supabase))
		.catch((err) => console.warn(`[ghl-installed-locations] the keys for the workflows of location ${locationId} were not looked at:`, err instanceof Error ? err.message : err));
}

/**
 * The account of a location once it is on `row`'s connection. Its workflows run as this one and find only what this
 * one made (integrations/highlevel-workflows/store.ts), so it keeps the account it has while that one is linked. From
 * another company's connection an account that is not linked to the new one stays behind; from the connection the
 * location had of its own (`loc:`) it comes along. `agencys`: the account it runs as now where its row names none.
 */
async function accountAfter(supabase: SupabaseClient, before: LocationBefore, row: LocationRow, given: string | null, agencys: string | null): Promise<string | null> {
	const moves = before.connection_id !== row.connection_id;
	let fromAnotherCompany = moves;
	const linkedTo = [row.connection_id];
	let account = before.user_id;
	if (moves) {
		const { data: from, error } = await supabase.from("ghl_connections").select("id, company_id, user_id, user_type, access_token").eq("id", before.connection_id).maybeSingle();
		if (error) throw new Error(error.message);
		if (from?.company_id === `loc:${row.location_id}`) {
			fromAnotherCompany = false;
			linkedTo.push(from.id);
			account = await workflowAccount(supabase, from, { location_id: row.location_id, user_id: account });
		}
	}
	if (!account) return !moves && agencys && agencys !== given ? null : given;
	const { data: links, error } = await supabase.from("ghl_connection_users").select("id").in("connection_id", linkedTo).eq("user_id", account).limit(1);
	if (error) throw new Error(error.message);
	if (links?.length) return account;
	return given ?? (fromAnotherCompany ? null : account);
}
