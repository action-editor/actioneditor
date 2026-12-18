import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { isSupportAdminUser } from "@/lib/livestream/admin";
import { getServiceSupabase } from "@/lib/supabase/service";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";

/**
 * POST /api/social-connections/recover
 *
 * One-off recovery endpoint: pulls all attached social accounts from the
 * shared GHL location and re-creates any that are missing from our DB.
 *
 * This fixes the issue where the stale-row cleanup was incorrectly
 * deleting sibling pages/profiles under the same ghl_account_id.
 *
 * Support admin only. The shared location holds every user's social
 * accounts, and this saves each missing one under the caller, so anyone else
 * calling it would gain posting access to other people's accounts.
 */
export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();
	if (!(await isSupportAdminUser(supabase, userId))) {
		return Response.json({ error: "Not available for this account" }, { status: 403 });
	}

	// Get valid location token for the shared GHL location
	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", requireSharedGhlLocationId())
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();

	if (!loc) {
		return Response.json(
			{ error: "Shared location not found" },
			{ status: 500 },
		);
	}

	const { getValidLocationToken } = await import("@/lib/ghl");
	const token = await getValidLocationToken(loc.id);

	// Fetch all attached accounts from GHL
	const res = await fetch(
		`${GHL_API_BASE}/social-media-posting/oauth/${requireSharedGhlLocationId()}/accounts`,
		{
			headers: {
				Accept: "application/json",
				Version: "2021-07-28",
				Authorization: `Bearer ${token}`,
			},
		},
	);

	if (!res.ok) {
		const err = await res.text();
		return Response.json(
			{ error: `GHL fetch failed: ${res.status}`, details: err.slice(0, 500) },
			{ status: 502 },
		);
	}

	const data = (await res.json()) as Record<string, unknown>;

	// GHL returns accounts grouped by platform or as a flat array
	// e.g. { accounts: [...] } or { facebook: [...], instagram: [...] }
	const allAccounts: Array<{
		id: string;
		platform: string;
		name: string;
		avatar: string;
		originId: string;
		type: string;
	}> = [];

	// Try flat accounts array first
	const accountsArray = data.accounts;
	if (Array.isArray(accountsArray)) {
		for (const acct of accountsArray) {
			if (!acct || typeof acct !== "object") continue;
			const a = acct as Record<string, unknown>;
			allAccounts.push({
				id: String(a.id || ""),
				platform: String(a.platform || a.type || "unknown"),
				name: String(a.name || a.displayName || ""),
				avatar: String(a.avatar || a.avatarUrl || ""),
				originId: String(a.originId || a.origin_id || a.profileId || a.id || ""),
				type: String(a.type || "account"),
			});
		}
	}

	// Also try platform-keyed format
	const platformKeys = ["facebook", "instagram", "youtube", "linkedin", "tiktok", "google", "pinterest", "threads"];
	for (const platform of platformKeys) {
		const items = data[platform];
		if (!Array.isArray(items)) continue;
		for (const item of items) {
			if (!item || typeof item !== "object") continue;
			const a = item as Record<string, unknown>;
			allAccounts.push({
				id: String(a.id || ""),
				platform,
				name: String(a.name || a.displayName || a.username || ""),
				avatar: String(a.avatar || a.avatarUrl || ""),
				originId: String(a.originId || a.origin_id || a.profileId || a.id || ""),
				type: String(a.type || "account"),
			});
		}
	}

	console.log(
		`[recover] Found ${allAccounts.length} GHL accounts:`,
		allAccounts.map((a) => `${a.platform}/${a.name}/${a.originId}`),
	);

	// Fetch existing DB connections for this user
	const { data: existing } = await supabase
		.from("user_social_connections")
		.select("id, platform, ghl_account_id, origin_id")
		.eq("user_id", userId);

	const existingKeys = new Set(
		(existing ?? []).map((e) => `${e.platform}:${e.ghl_account_id}:${e.origin_id}`),
	);

	// Upsert any missing accounts
	let recovered = 0;
	let skipped = 0;
	const results: Array<{ platform: string; name: string; status: string }> = [];

	for (const acct of allAccounts) {
		if (!acct.id || !acct.originId) {
			results.push({ platform: acct.platform, name: acct.name, status: "skipped:no-id" });
			skipped++;
			continue;
		}

		const key = `${acct.platform}:${acct.id}:${acct.originId}`;
		if (existingKeys.has(key)) {
			results.push({ platform: acct.platform, name: acct.name, status: "exists" });
			skipped++;
			continue;
		}

		const { error } = await supabase
			.from("user_social_connections")
			.upsert(
				{
					user_id: userId,
					platform: acct.platform,
					ghl_account_id: acct.id,
					origin_id: acct.originId,
					display_name: acct.name || `${acct.platform} account`,
					account_type: acct.type,
					avatar_url: acct.avatar || null,
					profile_url: null, // Will be populated on next full connect
					ghl_location_id: requireSharedGhlLocationId(),
					updated_at: new Date().toISOString(),
				},
				{
					onConflict: "user_id,platform,ghl_account_id,origin_id",
				},
			);

		if (error) {
			results.push({ platform: acct.platform, name: acct.name, status: `error:${error.message}` });
		} else {
			results.push({ platform: acct.platform, name: acct.name, status: "recovered" });
			existingKeys.add(key);
			recovered++;
		}
	}

	return Response.json({
		ok: true,
		totalGhlAccounts: allAccounts.length,
		recovered,
		skipped,
		results,
		rawKeys: Object.keys(data),
	});
}
