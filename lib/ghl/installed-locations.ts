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

export type LocationConnectResult = { locationId: string; ok: boolean; error?: string };

/** Mint a location token from the agency token for each id and keep it active. */
export async function connectAgencyLocations(
	supabase: SupabaseClient,
	conn: AgencyConnection,
	locations: ReadonlyArray<{ id: string; name?: string | null }>,
	deps: { mintToken?: typeof getLocationTokenFromAgency } = {},
): Promise<LocationConnectResult[]> {
	const mint = deps.mintToken ?? getLocationTokenFromAgency;
	const results: LocationConnectResult[] = [];
	for (const loc of locations) {
		try {
			const token = await mint(conn.access_token, conn.company_id, loc.id);
			const now = Date.now();
			const { error } = await supabase.from("ghl_locations").upsert(
				{
					connection_id: conn.id,
					user_id: conn.user_id,
					location_id: loc.id,
					...(loc.name ? { location_name: loc.name } : {}),
					access_token: token.access_token,
					refresh_token: token.refresh_token,
					token_expires_at: new Date(now + token.expires_in * 1000).toISOString(),
					is_active: true,
					updated_at: new Date(now).toISOString(),
				},
				{ onConflict: "location_id" },
			);
			if (error) throw new Error(error.message);
			results.push({ locationId: loc.id, ok: true });
		} catch (err) {
			results.push({ locationId: loc.id, ok: false, error: err instanceof Error ? err.message : "Unknown error" });
		}
	}
	return results;
}
