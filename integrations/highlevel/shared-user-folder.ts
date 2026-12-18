/**
 * The per-user folder in our shared HighLevel location: finding it (never
 * creating it), remembering which one it is, and the duplicates HighLevel made
 * beside it. Moved from lib/ghl/shared-storage.ts so that readers, among them lib/ghl/shared-walk.ts, which client
 * code reaches, do not load the whole upload chain. Making the folder stays
 * in lib/ghl/shared-storage.ts (`ensureGhlUserFolder`).
 *
 * Server only (it asks HighLevel and the database), but safe to bundle.
 */

import { sharedFolderCheckTrusted, sharedUserFolderRank } from "./media-list";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";
import { getServiceSupabase } from "@/lib/supabase/service";

const GHL_API_BASE = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const MEDIAS_API_VERSION = "2021-07-28";

export type SharedRootFolder = { id: string; name: string };

/**
 * Folders at the root of the shared location. Nested folders are not in this
 * list — HighLevel only returns parentless folders when parentId is omitted.
 * `null` means the request failed, which is different from an empty library.
 */
export async function listSharedRootFolders(
	token: string,
): Promise<SharedRootFolder[] | null> {
	const folders: SharedRootFolder[] = [];
	// HighLevel answers 1,000 rows a call (lib/ghl/media-list.ts GHL_MEDIA_BIG_PAGE).
	const pageSize = 1000;
	try {
		for (let page = 0; page < 20; page++) {
			const url = new URL(`${GHL_API_BASE}/medias/files`);
			url.searchParams.set("altType", "location");
			url.searchParams.set("altId", requireSharedGhlLocationId());
			url.searchParams.set("type", "folder");
			url.searchParams.set("limit", String(pageSize));
			url.searchParams.set("offset", String(page * pageSize));
			url.searchParams.set("sortBy", "createdAt");
			url.searchParams.set("sortOrder", "desc");
			const res = await fetch(url.toString(), {
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${token}`,
					Version: MEDIAS_API_VERSION,
				},
			});
			if (!res.ok) {
				console.warn(
					`[listSharedRootFolders] GHL listing failed (${res.status})`,
				);
				return null;
			}
			const data = await res.json();
			const files = (data.files ?? data.medias ?? []) as Record<
				string,
				unknown
			>[];
			for (const file of files) {
				if (file.type !== "folder") continue;
				const id = String(file.id || file._id || "");
				if (!id) continue;
				folders.push({ id, name: String(file.name ?? "") });
			}
			if (files.length < pageSize) break;
		}
		return folders;
	} catch (err) {
		console.warn("[listSharedRootFolders] Search failed:", err);
		return null;
	}
}

/**
 * The folder named with this user id, plus any "{user id} (n)" duplicates
 * HighLevel created beside it. `ok: false` means the listing failed.
 */
export async function pickSharedUserFolder(
	token: string,
	userId: string,
): Promise<
	{ ok: true; rootId: string | null; duplicateIds: string[] } | { ok: false }
> {
	const folders = await listSharedRootFolders(token);
	if (!folders) return { ok: false };
	const ranked = folders
		.map((folder) => ({
			id: folder.id,
			rank: sharedUserFolderRank(folder.name, userId),
		}))
		.filter(
			(folder): folder is { id: string; rank: number } => folder.rank != null,
		)
		.sort((a, b) => a.rank - b.rank);
	if (ranked.length === 0) return { ok: true, rootId: null, duplicateIds: [] };
	return {
		ok: true,
		rootId: ranked[0].id,
		duplicateIds: ranked.slice(1).map((folder) => folder.id),
	};
}

/**
 * Other folders in the shared location that belong to this user, besides the
 * one My Files opens. Their files were uploaded into a HighLevel duplicate.
 */
export async function listSharedUserFolderCopies(
	token: string,
	userId: string,
	rootId: string,
): Promise<string[]> {
	const picked = await pickSharedUserFolderRemembered(getServiceSupabase(), token, userId);
	if (!picked.ok) return [];
	return picked.duplicateIds.filter((id) => id && id !== rootId);
}

/**
 * {@link pickSharedUserFolder}, answered from what the last root listing found
 * while that is recent (lib/ghl/media-list.ts `sharedFolderCheckTrusted`).
 * Listing the root reads every account's folder, a hundred a call, and it ran
 * on every upload and every browse. `fresh` lists now; so does a caller whose
 * folder was refused (`ensureGhlUserFolder` with `forceRefresh`).
 */
export async function pickSharedUserFolderRemembered(
	supabase: ReturnType<typeof getServiceSupabase>,
	token: string,
	userId: string,
	fresh = false,
): Promise<{ ok: true; rootId: string | null; duplicateIds: string[] } | { ok: false }> {
	if (!fresh) {
		try {
			const { data, error } = await supabase
				.from("users")
				.select("ghl_shared_folder_id, ghl_shared_folder_checked_at, ghl_shared_folder_copies")
				.eq("id", userId)
				.maybeSingle();
			const row = (error ? null : data) as Record<string, unknown> | null;
			const rootId = typeof row?.ghl_shared_folder_id === "string" ? row.ghl_shared_folder_id : "";
			const checked = typeof row?.ghl_shared_folder_checked_at === "string" ? Date.parse(row.ghl_shared_folder_checked_at) : Number.NaN;
			if (rootId && sharedFolderCheckTrusted(Number.isFinite(checked) ? checked : null, Date.now())) {
				const copies = Array.isArray(row?.ghl_shared_folder_copies) ? row.ghl_shared_folder_copies : [];
				return {
					ok: true,
					rootId,
					duplicateIds: copies.filter((id): id is string => typeof id === "string" && id !== ""),
				};
			}
		} catch {
			// Unreadable: ask HighLevel.
		}
	}
	const checkedAt = new Date().toISOString();
	const picked = await pickSharedUserFolder(token, userId);
	if (picked.ok && picked.rootId) {
		await cacheSharedUserFolder(supabase, userId, picked.rootId, {
			checkedAt,
			copies: picked.duplicateIds,
		});
	}
	return picked;
}

export async function cacheSharedUserFolder(
	supabase: ReturnType<typeof getServiceSupabase>,
	internalUserId: string,
	folderId: string,
	/** Set when a root listing picked this folder; without it the next call lists. */
	checked?: { checkedAt: string; copies: string[] },
): Promise<void> {
	try {
		let { error } = await supabase
			.from("users")
			.update({
				ghl_shared_folder_id: folderId,
				ghl_shared_folder_checked_at: checked?.checkedAt ?? null,
				ghl_shared_folder_copies: checked?.copies ?? null,
			} as Record<string, unknown>)
			.eq("id", internalUserId);
		if (error && /ghl_shared_folder_(checked_at|copies)|schema cache/i.test(error.message)) {
			// The newer columns are not there yet: keep the id as before.
			({ error } = await supabase
				.from("users")
				.update({ ghl_shared_folder_id: folderId } as Record<string, unknown>)
				.eq("id", internalUserId));
		}
		if (error) {
			console.warn(
				`[ensureGhlUserFolder] Failed to cache folder ID for user ${internalUserId}:`,
				error.message,
			);
		}
	} catch (cacheErr) {
		console.warn("[ensureGhlUserFolder] Cache write threw:", cacheErr);
	}
}

/**
 * The user's root folder if they have one, for anything that only reads: it
 * never creates a folder, so a search or an access check has no side effect
 * in HighLevel. When the listing fails it answers with the cached id, and null
 * means no folder is known (nothing to read).
 */
export async function findGhlUserFolder(
	token: string,
	internalUserId: string,
): Promise<string | null> {
	const supabase = getServiceSupabase();
	const { data: user } = await supabase
		.from("users")
		.select("ghl_shared_folder_id")
		.eq("id", internalUserId)
		.maybeSingle();
	const cached = (user?.ghl_shared_folder_id as string | null) ?? null;
	const picked = await pickSharedUserFolderRemembered(supabase, token, internalUserId);
	if (!picked.ok) return cached;
	return picked.rootId;
}
