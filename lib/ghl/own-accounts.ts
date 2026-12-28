/**
 * Social accounts from the user's own HighLevel (its Social Planner), made
 * postable here.
 *
 * Posting now, auto-posting and the Social page pick accounts from
 * `user_social_connections`. Connecting through our shared location writes
 * those rows (app/api/social-connections); this writes them for every other
 * location the user has linked by signing in to HighLevel, with
 * `ghl_location_id` set to that location. They post with the user's own link
 * (ghlFetch), never count toward the plan's social limit
 * (lib/posting/connect-quota.ts counts the shared location only), and are
 * imported after HighLevel sign-in and whenever Social Accounts asks.
 *
 * Accounts later removed in HighLevel are reported as `missing`, not deleted:
 * pipelines may still name them, and the user can disconnect them here.
 */

import { socialAccountsChanged } from "@/lib/social/accounts-changed";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ghlFetch, sharedGhlLocationId, sanitizeLocationId } from "@/lib/ghl";

export interface GhlSocialAccount {
	id: string;
	platform: string;
	name: string;
	avatar: string;
	originId: string;
	type: string;
}

const PLATFORM_KEYS = [
	"facebook",
	"instagram",
	"youtube",
	"linkedin",
	"tiktok",
	"google",
	"pinterest",
	"threads",
	"twitter",
	"bluesky",
] as const;

function str(v: unknown): string {
	return typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
}

function toAccount(raw: unknown, platformHint?: string): GhlSocialAccount | null {
	if (!raw || typeof raw !== "object") return null;
	const a = raw as Record<string, unknown>;
	const id = str(a.id) || str(a._id);
	if (!id) return null;
	const platform = (str(a.platform) || platformHint || str(a.type) || "unknown").toLowerCase();
	return {
		id,
		platform,
		name: str(a.name) || str(a.displayName) || str(a.username),
		avatar: str(a.avatar) || str(a.avatarUrl),
		originId: str(a.originId) || str(a.origin_id) || str(a.profileId) || id,
		type: str(a.type) || "account",
	};
}

/**
 * Pure: the accounts in a reply from GET /social-media-posting/:locationId/accounts.
 * HighLevel wraps them in `results` or not, as one `accounts` list or one list
 * per platform; each id appears once.
 */
export function parseGhlSocialAccounts(reply: unknown): GhlSocialAccount[] {
	if (!reply || typeof reply !== "object") return [];
	const top = reply as Record<string, unknown>;
	const root =
		top.results && typeof top.results === "object" && !Array.isArray(top.results)
			? (top.results as Record<string, unknown>)
			: top;
	const out: GhlSocialAccount[] = [];
	const seen = new Set<string>();
	const take = (items: unknown, hint?: string) => {
		if (!Array.isArray(items)) return;
		for (const item of items) {
			const account = toAccount(item, hint);
			if (!account || seen.has(account.id)) continue;
			seen.add(account.id);
			out.push(account);
		}
	};
	take(root.accounts);
	for (const key of PLATFORM_KEYS) take(root[key], key);
	return out;
}

/** Pure: the `user_social_connections` rows for a location's accounts. */
export function ownAccountRows(
	userId: string,
	locationId: string,
	accounts: readonly GhlSocialAccount[],
	nowIso: string,
): Array<Record<string, unknown>> {
	return accounts.map((a) => ({
		user_id: userId,
		platform: a.platform,
		ghl_account_id: a.id,
		origin_id: a.originId,
		display_name: a.name || `${a.platform} account`,
		account_type: a.type,
		avatar_url: a.avatar || null,
		ghl_location_id: locationId,
		// The person's own HighLevel: posts on any plan (lib/posting/accounts.ts postingAbility). Without it the row reads as the site's shared location.
		hosting: "own",
		updated_at: nowIso,
	}));
}

/** Pure: whether a location is the user's own (not our shared one). */
export function isOwnLocation(locationId: string): boolean {
	return sanitizeLocationId(locationId) !== sharedGhlLocationId();
}

export interface OwnLocationImport {
	locationId: string;
	locationName: string | null;
	imported: number;
	/** Accounts imported before that HighLevel no longer lists. */
	missing: number;
	error?: string;
}

/** The user's own linked locations: active, with a real token, not our shared one. */
export async function ownHighLevelLocations(
	supabase: SupabaseClient,
	userId: string,
	onlyLocationIds?: readonly string[],
): Promise<Array<{ location_id: string; location_name: string | null }>> {
	return ownLocations(supabase, userId, onlyLocationIds);
}

async function ownLocations(
	supabase: SupabaseClient,
	userId: string,
	onlyLocationIds?: readonly string[],
): Promise<Array<{ location_id: string; location_name: string | null }>> {
	const { data: access, error } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);
	if (error) throw new Error(error.message);
	const connIds = (access ?? []).map((a) => a.connection_id as string);
	if (connIds.length === 0) return [];
	let query = supabase
		.from("ghl_locations")
		.select("location_id, location_name")
		.in("connection_id", connIds)
		.eq("is_active", true)
		.neq("access_token", "pending")
		.neq("access_token", "pending-link");
	if (onlyLocationIds?.length) query = query.in("location_id", onlyLocationIds.map((id) => sanitizeLocationId(id)));
	const { data: locs, error: locErr } = await query;
	if (locErr) throw new Error(locErr.message);
	return ((locs ?? []) as Array<{ location_id: string; location_name: string | null }>).filter((l) =>
		isOwnLocation(l.location_id),
	);
}

/**
 * Imports the Social Planner accounts of the user's own HighLevel locations
 * (all of them, or `locationIds`). One location failing does not stop the rest.
 */
export async function importOwnHighLevelAccounts(
	supabase: SupabaseClient,
	userId: string,
	opts: { locationIds?: readonly string[] } = {},
): Promise<OwnLocationImport[]> {
	const results: OwnLocationImport[] = [];
	for (const loc of await ownLocations(supabase, userId, opts.locationIds)) {
		const locationId = sanitizeLocationId(loc.location_id);
		const result: OwnLocationImport = {
			locationId,
			locationName: loc.location_name ?? null,
			imported: 0,
			missing: 0,
		};
		try {
			const res = await ghlFetch(
				userId,
				locationId,
				`/social-media-posting/${encodeURIComponent(locationId)}/accounts`,
				{ method: "GET" },
			);
			if (!res.ok) {
				const body = await res.text().catch(() => "");
				throw new Error(`HighLevel ${res.status}: ${body.slice(0, 200)}`);
			}
			const accounts = parseGhlSocialAccounts(await res.json());
			if (accounts.length > 0) {
				const { error } = await supabase
					.from("user_social_connections")
					.upsert(ownAccountRows(userId, locationId, accounts, new Date().toISOString()), {
						onConflict: "user_id,platform,ghl_account_id,origin_id",
					});
				if (error) throw new Error(error.message);
				await socialAccountsChanged(supabase, userId);
			}
			result.imported = accounts.length;
			const { data: existing } = await supabase
				.from("user_social_connections")
				.select("ghl_account_id")
				.eq("user_id", userId)
				.eq("ghl_location_id", locationId);
			const live = new Set(accounts.map((a) => a.id));
			result.missing = (existing ?? []).filter((r) => !live.has(r.ghl_account_id as string)).length;
		} catch (err) {
			result.error = err instanceof Error ? err.message : "Import failed";
			console.warn("[own-highlevel] import failed", { userId, locationId, error: result.error });
		}
		results.push(result);
	}
	return results;
}

/**
 * After a location is linked (HighLevel sign-in, agency location pick,
 * activation): imports its accounts. Never throws, so a HighLevel hiccup
 * cannot break the sign-in itself; Social Accounts can import again.
 */
export async function importAfterLink(
	supabase: SupabaseClient,
	userId: string | null | undefined,
	locationIds: readonly string[],
): Promise<void> {
	if (!userId || locationIds.length === 0) return;
	try {
		await importOwnHighLevelAccounts(supabase, userId, { locationIds });
	} catch (err) {
		console.warn("[own-highlevel] import after link failed", userId, err instanceof Error ? err.message : err);
	}
}
