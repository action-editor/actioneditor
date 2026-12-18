/**
 * The address a job fetches a file from when the caller sends one with it.
 *
 * A HighLevel or My Files file has the address our own listing of it last saw
 * (lib/storage/provider-file-index.ts indexedFileUrls). The one a caller
 * sends can be older: frozen into a selection before the file moved. A file
 * id is all it takes to name a file, though, so our address is used only for
 * someone who may open the file; anyone else's job runs on what they sent,
 * as before.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveMediaAccess } from "@/lib/media/access";
import { indexedFileUrls } from "@/lib/storage/provider-file-index";

export interface IndexFirstUrlDeps {
	indexedFileUrls?: typeof indexedFileUrls;
	resolveMediaAccess?: typeof resolveMediaAccess;
}

/**
 * Our own listing's address for this file when it differs from `sent` and
 * the caller may open the file, else `sent`. Never throws.
 */
export async function indexFirstUrl(
	supabase: SupabaseClient,
	userId: string,
	ref: { provider: string; fileId: string; sourceId?: string | null },
	sent: string,
	deps: IndexFirstUrlDeps = {},
): Promise<string> {
	if (!userId || !ref.fileId) return sent;
	if (ref.provider !== "HighLevel" && ref.provider !== "SharedStorage") return sent;
	try {
		const listed = (await (deps.indexedFileUrls ?? indexedFileUrls)(supabase, [ref.fileId])).get(ref.fileId);
		if (!listed || listed === sent) return sent;
		const access = await (deps.resolveMediaAccess ?? resolveMediaAccess)(supabase, userId, {
			provider: ref.provider,
			fileId: ref.fileId,
			sourceId: ref.sourceId ?? "",
		});
		return access ? listed : sent;
	} catch {
		return sent;
	}
}
