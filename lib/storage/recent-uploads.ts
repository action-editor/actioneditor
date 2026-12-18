/**
 * The account's recent uploads, for the Uploads page (/app/uploads): files
 * it put in My Files (ledger kind `asset` or `recording`), wherever they are
 * kept (HighLevel or a folder of the person's own), newest first. Read from
 * the storage ledger (lib/storage/object-ledger.ts), so the page needs no
 * store of its own. People's files are no longer kept in this install's
 * Supabase.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type PostMediaFolder, POST_MEDIA_FOLDERS, resolvePostMediaFolder } from "@/lib/storage/post-media";

export interface RecentUpload {
	id: string;
	name: string;
	url: string;
	sizeBytes: number;
	contentType: string | null;
	createdAt: string;
	/** Kept in a folder of the person's own storage, not account storage. */
	own: boolean;
}

export interface RecentUploadGroup {
	folder: PostMediaFolder;
	files: RecentUpload[];
}

const UPLOAD_KINDS = ["asset", "recording"];

export async function listRecentUploads(supabase: SupabaseClient, userId: string, limit = 200): Promise<RecentUpload[]> {
	if (!userId) return [];
	const { data, error } = await supabase
		.from("storage_objects")
		.select("id, url, filename, content_type, size_bytes, created_at, store")
		.eq("user_id", userId)
		.is("deleted_at", null)
		.in("kind", UPLOAD_KINDS)
		.order("created_at", { ascending: false })
		.limit(limit);
	if (error) {
		console.error("[recent-uploads] read failed:", error.message);
		return [];
	}
	return (data ?? []).map((r) => ({
		id: String(r.id),
		name: String(r.filename || String(r.url).split("/").pop() || "file"),
		url: String(r.url ?? ""),
		sizeBytes: r.size_bytes == null ? 0 : Number(r.size_bytes),
		contentType: (r.content_type as string | null) ?? null,
		createdAt: String(r.created_at),
		own: r.store === "own",
	}));
}

/** Pure: uploads by kind (photos, videos, documents, other), in that order, empty kinds left out. */
export function groupRecentUploads(files: RecentUpload[]): RecentUploadGroup[] {
	const by = new Map<PostMediaFolder, RecentUpload[]>();
	for (const f of files) {
		const folder = resolvePostMediaFolder(f.contentType);
		by.set(folder, [...(by.get(folder) ?? []), f]);
	}
	return POST_MEDIA_FOLDERS.filter((f) => by.has(f)).map((folder) => ({ folder, files: by.get(folder) ?? [] }));
}
