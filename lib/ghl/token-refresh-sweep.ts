/**
 * Refresh HighLevel tokens before they expire: every agency connection and
 * location whose access token ends within six hours. Run from the upkeep pass
 * (lib/fleet/scheduled-upkeep.ts) and by hand from /api/cron/ghl-token-refresh.
 *
 * With a `deadline` it starts no refresh after it and counts what it left,
 * soonest to expire first, so a short run takes the urgent ones.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { GhlGrantRevokedError, getValidLocationToken, refreshAccessToken } from "@/lib/ghl";

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

export interface GhlTokenRefreshRun {
	connections: { refreshed: number; revoked: number; errors: string[] };
	locations: { refreshed: number; errors: string[] };
	/** Tokens due that the deadline left for the next run. */
	left: number;
}

export async function refreshExpiringGhlTokens(supabase: SupabaseClient, opts: { deadline?: number } = {}): Promise<GhlTokenRefreshRun> {
	const late = () => opts.deadline != null && Date.now() >= opts.deadline;
	const sixHoursFromNow = new Date(Date.now() + SIX_HOURS_MS).toISOString();
	let left = 0;

	// Agency connections (skip placeholders, and connections HighLevel already
	// refused: those wait for a reinstall to clear revoked_at). Only an agency's own
	// install: after an install on one location the connection holds that location's
	// refresh_token, which can be used once. Used here, the location's own refresh
	// below is refused, and the location is marked inactive.
	const { data: connections } = await supabase
		.from("ghl_connections")
		.select("id, refresh_token, user_type, token_expires_at")
		.eq("user_type", "Company")
		.lt("token_expires_at", sixHoursFromNow)
		.neq("access_token", "pending-link")
		.is("revoked_at", null)
		.order("token_expires_at", { ascending: true });

	let connRefreshed = 0;
	let connRevoked = 0;
	const connErrors: string[] = [];
	for (const conn of connections ?? []) {
		if (late()) {
			left++;
			continue;
		}
		try {
			const refreshed = await refreshAccessToken(conn.refresh_token, conn.user_type as "Company" | "Location");
			await supabase
				.from("ghl_connections")
				.update({
					access_token: refreshed.access_token,
					refresh_token: refreshed.refresh_token || conn.refresh_token,
					token_expires_at: new Date(Date.now() + refreshed.expires_in * 1000).toISOString(),
					updated_at: new Date().toISOString(),
				})
				.eq("id", conn.id);
			connRefreshed++;
		} catch (err) {
			if (err instanceof GhlGrantRevokedError) {
				await supabase
					.from("ghl_connections")
					.update({ revoked_at: new Date().toISOString() })
					.eq("id", conn.id)
					.eq("refresh_token", conn.refresh_token);
				console.error(
					`[ghl] HighLevel revoked agency connection ${conn.id} ("${err.description}") — skipped until the app is reinstalled on that agency.`,
				);
				connRevoked++;
				continue;
			}
			connErrors.push(`conn:${conn.id}: ${err instanceof Error ? err.message : "Unknown"}`);
		}
	}

	// Locations go through getValidLocationToken, not a direct refresh: it
	// holds the refresh lease (HighLevel rotates the refresh_token on every
	// refresh, so this racing a request would persist a dead one), keeps the
	// old refresh_token when none comes back, and marks a location HighLevel
	// has revoked inactive instead of retrying it every run.
	const { data: locations } = await supabase
		.from("ghl_locations")
		.select("id, token_expires_at")
		.eq("is_active", true)
		.neq("access_token", "pending")
		.neq("access_token", "pending-link")
		.lt("token_expires_at", sixHoursFromNow)
		.order("token_expires_at", { ascending: true });

	let locRefreshed = 0;
	const locErrors: string[] = [];
	for (const loc of locations ?? []) {
		if (late()) {
			left++;
			continue;
		}
		try {
			await getValidLocationToken(loc.id, { refreshWithinMs: SIX_HOURS_MS });
			locRefreshed++;
		} catch (err) {
			locErrors.push(`loc:${loc.id}: ${err instanceof Error ? err.message : "Unknown"}`);
		}
	}

	return {
		connections: { refreshed: connRefreshed, revoked: connRevoked, errors: connErrors },
		locations: { refreshed: locRefreshed, errors: locErrors },
		left,
	};
}
