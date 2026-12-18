/**
 * A file's voices, from the source store (lib/source/store/people.ts), and
 * the mark a who-is-talking pass leaves once it has saved them there.
 *
 * Face, appearance and voice vectors live only in the store: the copies of
 * the ones saved in Postgres before the move are done (every file marked
 * 2026-11-17), and the Postgres vector columns are dropped by
 * supabase/schema.sql. Nothing here reads them.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { readSpeakers, type SpeakerVector } from "@/lib/source/store/people";

type FileRef = { provider: string; fileId: string };

/** File ids named in one mark. */
const FILE_IDS = 40;

/** File ids by provider, each once. */
function idsByProvider(files: FileRef[]): Map<string, string[]> {
	const out = new Map<string, Set<string>>();
	for (const f of files) {
		const ids = out.get(f.provider) ?? new Set<string>();
		ids.add(f.fileId);
		out.set(f.provider, ids);
	}
	return new Map([...out].map(([provider, ids]) => [provider, [...ids]]));
}

/** Mark these files: the store holds their voices. */
export async function markSpeakersCopied(supabase: SupabaseClient, files: FileRef[]): Promise<void> {
	const at = new Date().toISOString();
	for (const [provider, ids] of idsByProvider(files)) {
		for (let i = 0; i < ids.length; i += FILE_IDS) {
			const { error } = await supabase
				.from("source_vision_index")
				.update({ speakers_store_at: at })
				.eq("provider", provider)
				.in("provider_file_id", ids.slice(i, i + FILE_IDS));
			if (error) throw new Error(error.message);
		}
	}
}

/**
 * A file's voices that have a face, from the store. `failFast: false` sends
 * the read while the store's breaker holds reads (lib/source/store/people.ts).
 */
export async function storedSpeakers(_supabase: SupabaseClient, file: FileRef, opts: { failFast?: boolean } = {}): Promise<SpeakerVector[]> {
	return readSpeakers(file, opts);
}
