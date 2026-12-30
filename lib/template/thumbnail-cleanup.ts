/**
 * The thumbnail a template had before a save put a new one in its place.
 *
 * Every save uploads the canvas as a new file (a store such as HighLevel
 * cannot overwrite one), and the template row keeps only the newest address.
 * The one before stayed where it was: in the person's My Files, counted
 * against their storage, one more for every save (found 2026-12-14: 1,363
 * thumbnails of one template).
 *
 * Removed only when all of this holds, and left for the storage reconcile
 * (scripts/reconcile-storage-orphans.ts) otherwise:
 *   - the ledger has it as a thumbnail that this server saved for this account,
 *     named as one of this template. A browser reports its own uploads to the
 *     ledger, and could report anybody's file as the thumbnail of a template it
 *     imported: no report has this kind (lib/storage/object-ledger.ts,
 *     TEMPLATE_THUMBNAIL_KIND). A thumbnail from before there was one stays,
 *     one file a template;
 *   - no other template shows it;
 *   - its store can delete.
 *
 * Server only. Never throws: the new thumbnail is saved either way.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { AccountStore } from "@/lib/storage/account/types";
import { markStorageObjectDeleted, TEMPLATE_THUMBNAIL_KIND } from "@/lib/storage/object-ledger";
import { markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import { getServiceSupabase } from "@/lib/supabase/service";

export type ReplacedThumbnailOutcome = "removed" | "none" | "not-ours" | "in-use" | "cannot-delete" | "failed";

/** The names the thumbnail routes give a template's file: `thumb_{id}.png` (editor), `{id}.png` (HighLevel page). */
export function isThumbnailNameOf(templateId: string, filename: string | null | undefined): boolean {
	if (!filename || !templateId) return false;
	return new RegExp(`^(?:thumb_)?${templateId.replace(/[^a-zA-Z0-9-]/g, "")}\\.(?:png|webp|jpg)$`).test(filename);
}

export async function removeReplacedThumbnail(
	params: { userId: string; templateId: string; previousUrl: string | null | undefined; newUrl: string },
	deps: {
		supabase?: Pick<SupabaseClient, "from">;
		/** The install's account stores, for the delete. */
		stores?: readonly AccountStore[];
		markDeleted?: typeof markStorageObjectDeleted;
	} = {},
): Promise<ReplacedThumbnailOutcome> {
	const { userId, templateId, previousUrl, newUrl } = params;
	// The same address again (a Supabase path that is overwritten): nothing was left behind.
	if (!previousUrl || previousUrl === newUrl) return "none";
	try {
		const db = (deps.supabase ?? getServiceSupabase()) as SupabaseClient;
		const { data: row, error } = await db
			.from("storage_objects")
			.select("id, provider, store, ref, filename, ghl_location_id, created_at, kind")
			.eq("user_id", userId)
			.eq("url", previousUrl)
			.is("deleted_at", null)
			.maybeSingle();
		if (error) throw new Error(error.message);
		if (!row || row.kind !== TEMPLATE_THUMBNAIL_KIND || !isThumbnailNameOf(templateId, row.filename as string | null)) return "not-ours";

		const { data: others, error: othersError } = await db
			.from("shotstack_templates")
			.select("id")
			.eq("thumbnail_url", previousUrl)
			.neq("id", templateId)
			.limit(1);
		if (othersError) throw new Error(othersError.message);
		if (others && others.length > 0) return "in-use";

		const stores = deps.stores ?? (await import("@/lib/storage/account")).ALL_ACCOUNT_STORES;
		const store = stores.find((s) => s.id === (row.store ?? row.provider));
		const ref = row.ref as Record<string, unknown> | null;
		if (!store?.deleteObject || !ref || Object.keys(ref).length === 0) return "cannot-delete";

		await store.deleteObject(ref, { userId, url: previousUrl, kind: row.kind, createdAt: String(row.created_at) });
		await (deps.markDeleted ?? markStorageObjectDeleted)(row.id as string, "thumbnail replaced", db);
		if (row.provider === "ghl") await markGhlStorageChanged(db, userId, (row.ghl_location_id as string | null) ?? "");
		return "removed";
	} catch (err) {
		console.warn(`[thumbnail] The thumbnail before this one was not removed (${templateId}):`, err instanceof Error ? err.message : err);
		return "failed";
	}
}
