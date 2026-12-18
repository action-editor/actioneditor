/**
 * Backfill users.ghl_shared_folder_id for existing users.
 *
 * Usage:
 *   npx tsx scripts/backfill-user-folder-ids.ts [--dry-run]
 *
 * Why: `ensureGhlUserFolder` (integrations/highlevel/shared-storage.ts) resolves a per-user root
 * folder inside the shared GHL Media Library. With no cached folder ID it
 * re-scans the shared location root (paginated, up to ~20 GHL calls) on every
 * browse/upload, and concurrent first-time calls burst into a rate-limit
 * (surfaced as 500s on /api/ghl/media/browse-shared). Pre-populating the cache
 * for existing users means that scan never has to run for them.
 *
 * This script does ONE paginated scan of the shared location root, builds a
 * map of folder-name -> folder-id (the per-user folder is named after the
 * user's internal id), then caches the match for each user that still has a
 * NULL ghl_shared_folder_id. It never CREATES folders — users who never used
 * shared storage are simply skipped (their folder is created lazily on first
 * real upload).
 *
 * Pass --dry-run to see what would change without writing.
 */

import { config } from "dotenv";
config({ path: ".env.local" });

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const MEDIAS_API_VERSION = "2021-07-28";
const SHARED_GHL_LOCATION_ID = process.env.GHL_SHARED_LOCATION_ID?.trim() ?? "";
if (!SHARED_GHL_LOCATION_ID) {
	console.error("Set GHL_SHARED_LOCATION_ID to the shared HighLevel location this runs against.");
	process.exit(1);
}

const DRY_RUN = process.argv.includes("--dry-run");

function getSupabaseClient() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
	if (!url || !key) throw new Error("Missing Supabase env vars");
	// Dynamic import keeps this script dependency-light when only type-checked.
	return import("@supabase/supabase-js").then(({ createClient }) =>
		createClient(url, key),
	);
}

async function getToken(
	supabase: Awaited<ReturnType<typeof getSupabaseClient>>,
): Promise<string> {
	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", SHARED_GHL_LOCATION_ID)
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();
	if (!loc) throw new Error("Shared GHL location not found in DB");
	const { getValidLocationToken } = await import("../lib/ghl");
	return getValidLocationToken(loc.id);
}

interface GhlFile {
	id: string;
	name: string;
	type: string;
}

/** Scan all root-level folders in the shared location (paginated). */
async function listAllRootFolders(token: string): Promise<GhlFile[]> {
	const PAGE_SIZE = 100;
	const MAX_PAGES = 50; // safety: up to 5000 folders
	const out: GhlFile[] = [];

	for (let page = 0; page < MAX_PAGES; page++) {
		const url = new URL(`${GHL_API_BASE}/medias/files`);
		url.searchParams.set("altType", "location");
		url.searchParams.set("altId", SHARED_GHL_LOCATION_ID);
		url.searchParams.set("type", "folder");
		url.searchParams.set("limit", String(PAGE_SIZE));
		url.searchParams.set("offset", String(page * PAGE_SIZE));
		url.searchParams.set("sortBy", "createdAt");
		url.searchParams.set("sortOrder", "asc");

		const res = await fetch(url.toString(), {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				Version: MEDIAS_API_VERSION,
			},
		});
		if (!res.ok) {
			const text = await res.text();
			throw new Error(`List folders failed (${res.status}): ${text}`);
		}

		const data = await res.json();
		const files = (
			(data.files ?? data.medias ?? []) as Record<string, unknown>[]
		).map((f) => ({
			id: String(f.id || f._id || ""),
			name: String(f.name || ""),
			type: String(f.type || ""),
		}));

		out.push(...files.filter((f) => f.type === "folder"));
		if (files.length < PAGE_SIZE) break; // last page

		// Be gentle on the GHL API between pages.
		await new Promise((r) => setTimeout(r, 200));
	}

	return out;
}

async function main() {
	console.log("\n📁 Backfill users.ghl_shared_folder_id");
	console.log(
		`   Mode: ${DRY_RUN ? "DRY RUN (no writes)" : "LIVE (will update users)"}\n`,
	);

	const supabase = await getSupabaseClient();
	const token = await getToken(supabase);
	console.log("✅ Got GHL token\n");

	// 1. Users still missing a cached folder id.
	const { data: users, error: usersErr } = await supabase
		.from("users")
		.select("id, ghl_shared_folder_id");
	if (usersErr) throw new Error(`Failed to load users: ${usersErr.message}`);

	const missing = (users ?? []).filter((u) => !u.ghl_shared_folder_id);
	console.log(
		`   Users: ${users?.length ?? 0} total, ${missing.length} missing a cached folder id\n`,
	);
	if (missing.length === 0) {
		console.log("✨ Nothing to backfill.");
		return;
	}

	// 2. One scan of the shared root → name (user id) -> folder id.
	console.log("📂 Scanning shared location root folders...");
	const folders = await listAllRootFolders(token);
	const byName = new Map<string, string>();
	for (const f of folders) {
		// Keep the first (oldest, since sorted asc) match for a given name.
		if (!byName.has(f.name)) byName.set(f.name, f.id);
	}
	console.log(`   Found ${folders.length} root folder(s)\n`);

	// 3. Backfill matches.
	let updated = 0;
	let skipped = 0;
	for (const user of missing) {
		const folderId = byName.get(user.id);
		if (!folderId) {
			skipped++;
			continue;
		}
		if (DRY_RUN) {
			console.log(`   [dry-run] ${user.id} -> ${folderId}`);
			updated++;
			continue;
		}
		const { error } = await supabase
			.from("users")
			.update({ ghl_shared_folder_id: folderId } as Record<string, unknown>)
			.eq("id", user.id);
		if (error) {
			console.warn(`   ⚠️  Failed to update ${user.id}: ${error.message}`);
			continue;
		}
		console.log(`   ✅ ${user.id} -> ${folderId}`);
		updated++;
	}

	console.log(
		`\n📊 Summary: ${updated} ${DRY_RUN ? "would be " : ""}backfilled, ${skipped} skipped (no existing folder)\n`,
	);
	if (DRY_RUN) console.log("🏁 DRY RUN complete. Re-run without --dry-run to write.\n");
}

main().catch((err) => {
	console.error("❌ Error:", err);
	process.exit(1);
});
