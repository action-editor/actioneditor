/**
 * What an account upload answered before the storage chain (lib/storage/account),
 * and its ledger record. Shared by HighLevel's shared location
 * (integrations/highlevel/shared-storage.ts) and the My Files uploads (lib/my-files/upload.ts). Moved from lib/account/storage.ts.
 */

import { recordStorageObject } from "@/lib/storage/object-ledger";

export interface AccountUploadResult {
	url: string;
	/**
	 * Where the file was stored. `supabase` only when the shared HighLevel
	 * location failed or refused its type (lib/my-files/fallback.ts); a later
	 * account store's id when the install keeps My Files there.
	 */
	storage: "ghl" | "supabase" | (string & {});
	/** GHL-specific metadata. */
	ghl?: { mediaId: string; locationId: string };
	/** Set when the file fell back to Supabase. */
	supabase?: { bucket: string; path: string };
	/** The id My Files lists the file by, from a store that names one (a folder of the person's own: its key, path or id). */
	fileId?: string;
	/** Set when it was saved somewhere other than the usual store, for the person to be told ("Your storage is full — saved to … instead."). */
	fallbackMessage?: string;
}

/**
 * Note the object in the storage ledger so it can be deleted later.
 *
 * Every upload here returns a URL and nothing else useful for deletion, which is
 * exactly the gap the ledger closes: HighLevel needs the file id, and only this
 * function still has it. Best-effort and never awaited by callers — an upload
 * that worked must not fail on bookkeeping. Exported for integrations/highlevel/url-copy.ts.
 */
export async function ledgerRecord(
	internalUserId: string,
	result: AccountUploadResult,
	filename: string,
	contentType: string | null,
	sizeBytes: number | null,
	kind = "asset",
): Promise<void> {
	await recordStorageObject({
		userId: internalUserId,
		provider: result.storage,
		url: result.url,
		ghlMediaId: result.ghl?.mediaId ?? null,
		ghlLocationId: result.ghl?.locationId ?? null,
		filename,
		contentType,
		sizeBytes,
		kind,
	});
}

