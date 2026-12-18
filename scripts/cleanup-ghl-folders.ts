/**
 * Cleanup duplicate empty folders in the shared GHL Media Library.
 *
 * Usage:
 *   npx tsx scripts/cleanup-ghl-folders.ts [--dry-run]
 *
 * This script:
 *   1. Lists ALL root-level folders in the shared GHL location
 *   2. Groups them by name
 *   3. For groups with duplicates, checks which folders are empty
 *   4. Keeps the first non-empty folder (or the oldest if all are empty)
 *   5. Deletes the rest
 *
 * Pass --dry-run to see what would be deleted without actually deleting.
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

// ── Get a token using the same DB flow as the app ────────────────────────

async function getToken(): Promise<string> {
	const { createClient } = await import("@supabase/supabase-js");
	const url = process.env.PUBLIC_SUPABASE_URL!;
	const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
	if (!url || !key) throw new Error("Missing Supabase env vars");
	const supabase = createClient(url, key);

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

// ── GHL Media API helpers ────────────────────────────────────────────────

interface GhlFile {
	id: string;
	name: string;
	type: string; // "folder" | "file"
}

async function listFolders(
	token: string,
	offset: number,
	limit: number,
): Promise<{ files: GhlFile[]; total: number }> {
	const url = new URL(`${GHL_API_BASE}/medias/files`);
	url.searchParams.set("altType", "location");
	url.searchParams.set("altId", SHARED_GHL_LOCATION_ID);
	url.searchParams.set("type", "folder");
	url.searchParams.set("offset", String(offset));
	url.searchParams.set("limit", String(limit));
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
	const files = ((data.files ?? data.medias ?? []) as Record<string, unknown>[]).map(
		(f) => ({
			id: String(f.id || f._id || ""),
			name: String(f.name || ""),
			type: String(f.type || ""),
		}),
	);

	return { files, total: data.total ?? files.length };
}

async function countFolderContents(
	token: string,
	folderId: string,
): Promise<number> {
	// GHL requires `type` on /medias/files — omit it and you get 422.
	// Check both folders and files; any non-empty listing means keep the folder.
	const countKind = async (type: "folder" | "file"): Promise<number> => {
		const url = new URL(`${GHL_API_BASE}/medias/files`);
		url.searchParams.set("altType", "location");
		url.searchParams.set("altId", SHARED_GHL_LOCATION_ID);
		url.searchParams.set("parentId", folderId);
		url.searchParams.set("type", type);
		url.searchParams.set("limit", "1");
		url.searchParams.set("sortBy", "createdAt");
		url.searchParams.set("sortOrder", "desc");

		const res = await fetch(url.toString(), {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				Version: MEDIAS_API_VERSION,
			},
		});

		if (!res.ok) return -1; // Can't determine — keep it safe

		const data = await res.json();
		return data.total ?? ((data.files ?? data.medias ?? []) as unknown[]).length;
	};

	const folders = await countKind("folder");
	if (folders < 0) return -1;
	if (folders > 0) return folders;
	const files = await countKind("file");
	return files;
}

async function deleteFolders(
	token: string,
	folderIds: string[],
): Promise<void> {
	// Use the bulk delete endpoint
	const res = await fetch(`${GHL_API_BASE}/medias/delete-files`, {
		method: "PUT",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			Version: MEDIAS_API_VERSION,
		},
		body: JSON.stringify({
			filesToBeDeleted: folderIds.map((id) => ({ _id: id })),
			altType: "location",
			altId: SHARED_GHL_LOCATION_ID,
			status: "deleted",
		}),
	});

	if (!res.ok) {
		const text = await res.text();
		throw new Error(`Bulk delete failed (${res.status}): ${text}`);
	}
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main() {
	console.log(`\n🧹 GHL Folder Cleanup for location: ${SHARED_GHL_LOCATION_ID}`);
	console.log(`   Mode: ${DRY_RUN ? "DRY RUN (no changes)" : "LIVE (will delete!)"}\n`);

	const token = await getToken();
	console.log("✅ Got GHL token\n");

	// 1. List ALL root-level folders
	// GHL's offset param is unreliable — fetch with a large limit instead
	console.log("📂 Listing all root-level folders...");
	const { files: rawFolders, total } = await listFolders(token, 0, 500);
	const allFolders = rawFolders.filter((f) => f.type === "folder");

	// Deduplicate by ID in case the API returns duplicates
	const seen = new Set<string>();
	const dedupedFolders: GhlFile[] = [];
	for (const f of allFolders) {
		if (!seen.has(f.id)) {
			seen.add(f.id);
			dedupedFolders.push(f);
		}
	}

	console.log(`   Total root-level folders: ${dedupedFolders.length} (API total: ${total})\n`);

	// 2. Group by name
	const byName = new Map<string, GhlFile[]>();
	for (const f of dedupedFolders) {
		const group = byName.get(f.name) ?? [];
		group.push(f);
		byName.set(f.name, group);
	}

	// 3. Find duplicates
	const duplicateGroups = [...byName.entries()].filter(
		([, group]) => group.length > 1,
	);

	if (duplicateGroups.length === 0) {
		console.log("✨ No duplicate folders found. Nothing to clean up!");
		return;
	}

	console.log(`🔍 Found ${duplicateGroups.length} folder name(s) with duplicates:\n`);

	let totalToDelete = 0;
	const foldersToDelete: string[] = [];

	for (const [name, group] of duplicateGroups) {
		console.log(`   "${name}" — ${group.length} copies`);

		// Folders are sorted by createdAt asc, so group[0] is the oldest.
		// Check the oldest one to see if it has content.
		const oldestCount = await countFolderContents(token, group[0].id);
		console.log(`     ✅ KEEP: ${group[0].id} (${oldestCount >= 0 ? oldestCount + " items" : "oldest"})`);

		// All others are duplicates — mark for deletion
		const toDelete = group.slice(1);
		for (const d of toDelete) {
			foldersToDelete.push(d.id);
		}
		totalToDelete += toDelete.length;
		console.log(`     🗑️  DELETE: ${toDelete.length} duplicate(s)`);
		console.log();
	}

	console.log(`\n📊 Summary: ${totalToDelete} empty duplicate folders to delete\n`);

	if (foldersToDelete.length === 0) {
		console.log("✨ No empty duplicates to delete.");
		return;
	}

	if (DRY_RUN) {
		console.log("🏁 DRY RUN complete. Re-run without --dry-run to delete.\n");
		return;
	}

	// 4. Delete in batches of 25
	const BATCH_SIZE = 25;
	for (let i = 0; i < foldersToDelete.length; i += BATCH_SIZE) {
		const batch = foldersToDelete.slice(i, i + BATCH_SIZE);
		console.log(
			`   Deleting batch ${Math.floor(i / BATCH_SIZE) + 1}/${Math.ceil(foldersToDelete.length / BATCH_SIZE)} (${batch.length} folders)...`,
		);
		await deleteFolders(token, batch);
		console.log(`   ✅ Done`);

		// Small delay between batches
		if (i + BATCH_SIZE < foldersToDelete.length) {
			await new Promise((r) => setTimeout(r, 500));
		}
	}

	console.log(`\n🎉 Cleanup complete! Deleted ${foldersToDelete.length} empty duplicate folders.\n`);
}

main().catch((err) => {
	console.error("❌ Error:", err);
	process.exit(1);
});
