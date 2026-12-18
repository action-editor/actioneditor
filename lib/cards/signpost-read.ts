/**
 * Hubs and related moments by signpost, behind the store read flags (plan D5;
 * SOURCE_STORE_READ and SOURCE_STORE_READ_SHADOW name `hubs` and `related`).
 * Drop-ins for lib/cards/store.ts scopeSignposts and relatedByCards: the same
 * answer in the same shape, given the person and the scope's pipeline as well
 * so the store gate can seal the scope (the gate lists the reach itself, as
 * recentReachableKeys' cached listing; `files` only narrows it).
 *
 *   flags off   the row reader, and nothing else: no store, mark or gate call
 *   read        the files whose records are current from records, the rest
 *               from rows, in one answer (lib/cards/signpost-records.ts)
 *   shadow      the row reader's answer; after the reply, the records half
 *               scored against the rows over the same files
 *
 * Imports only the flags and the row readers: the store modules load with
 * `await import` once a flag wants them.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { LinkNote, RelatedNote } from "@/lib/clip/links/types";
import { storeReadOn, storeShadowOn } from "@/lib/source/store/read-flags";
import { relatedByCards, type ScopeSignpost, scopeSignposts } from "./store";
import type { PersonAliases, SignpostKind } from "./types";

interface FileRef {
	provider: string;
	fileId: string;
	name?: string;
}

interface ReadScope {
	/** The scope's pipeline, when the files are a pipeline's. */
	pipelineId?: string;
}

/** scopeSignposts behind the `hubs` flags. */
export async function scopeSignpostsRead(
	supabase: SupabaseClient,
	userId: string,
	files: readonly FileRef[],
	opts: ReadScope & { kinds?: readonly SignpostKind[]; max?: number; aliases?: PersonAliases | null } = {},
): Promise<ScopeSignpost[]> {
	if (storeReadOn("hubs")) return (await import("./signpost-records")).hubsFromRecords(supabase, userId, files, opts);
	const rows = await scopeSignposts(supabase, files, { kinds: opts.kinds, max: opts.max, aliases: opts.aliases });
	if (storeShadowOn("hubs")) await (await import("./signpost-records")).shadowHubs(supabase, userId, files, opts);
	return rows;
}

/** relatedByCards behind the `related` flags. */
export async function relatedByCardsRead(
	supabase: SupabaseClient,
	userId: string,
	note: LinkNote & { fileName?: string },
	files: readonly FileRef[],
	limit = 12,
	aliases?: PersonAliases | null,
	opts: ReadScope = {},
): Promise<RelatedNote[]> {
	if (storeReadOn("related")) return (await import("./signpost-records")).relatedFromRecords(supabase, userId, note, files, limit, aliases, opts);
	const rows = await relatedByCards(supabase, note, files, limit, aliases);
	if (storeShadowOn("related")) await (await import("./signpost-records")).shadowRelated(supabase, userId, note, files, limit, aliases, opts);
	return rows;
}
