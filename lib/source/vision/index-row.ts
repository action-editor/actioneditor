/**
 * lib/source/vision/index-row.ts — whose a file's index is.
 *
 * A file has one row in source_vision_index and one in source_segment_index,
 * whoever asks for it, and `user_id` there says who had the file indexed.
 * That puts them on record for it (lib/media/named-files.ts). So the row stays
 * with the first of them: were it the last one's, a colleague's re-index would
 * leave a file's own people without it once the colleague is gone.
 *
 * As a transcript's `created_by` has it (lib/fleet/transcribe-persist.ts), it
 * changes hands in one case, when a pass starts: the row is of somebody the
 * starter has nothing to do with, and the file is in the starter's own folder
 * or location.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fileStanding } from "@/lib/media/access";

export type IndexTable = "source_vision_index" | "source_segment_index";
export type IndexRow = { user_id: string; provider: string; provider_file_id: string } & Record<string, unknown>;

const keyOf = (row: { provider: unknown; provider_file_id: unknown }) => `${row.provider}::${row.provider_file_id}`;
const IDS_PER_READ = 100;

/** These rows as they are to be written: each one there already keeps its `user_id`. Throws when that cannot be read. */
export async function keptByFirst<T extends IndexRow>(
	supabase: SupabaseClient,
	table: IndexTable,
	rows: readonly T[],
	opts: { starts?: boolean } = {},
): Promise<T[]> {
	const first = new Map<string, string>();
	const ids = [...new Set(rows.map((row) => row.provider_file_id))];
	for (let i = 0; i < ids.length; i += IDS_PER_READ) {
		const read = () => supabase.from(table).select("provider, provider_file_id, user_id").in("provider_file_id", ids.slice(i, i + IDS_PER_READ));
		let { data, error } = await read();
		if (error) ({ data, error } = await read());
		if (error) throw new Error(`${table}: ${error.message}`);
		for (const row of (data ?? []) as IndexRow[]) if (row.user_id) first.set(keyOf(row), String(row.user_id));
	}
	const others = rows.filter((row) => (first.get(keyOf(row)) ?? row.user_id) !== row.user_id);
	if (opts.starts && others.length > 0) {
		const standing = await fileStanding(supabase, others[0].user_id, others.map((row) => row.provider_file_id)).catch(() => null);
		for (const row of others) if (standing?.get(row.provider_file_id) === "held") first.delete(keyOf(row));
	}
	return rows.map((row) => ({ ...row, user_id: first.get(keyOf(row)) ?? row.user_id }));
}

/** Writes them (upsert by file), each kept by its first account. */
export async function saveIndexRows(
	supabase: SupabaseClient,
	table: IndexTable,
	rows: readonly IndexRow[],
	opts: { starts?: boolean } = {},
): Promise<{ error: { message: string } | null }> {
	if (rows.length === 0) return { error: null };
	let kept: IndexRow[];
	try {
		kept = await keptByFirst(supabase, table, rows, opts);
	} catch (err) {
		return { error: { message: err instanceof Error ? err.message : String(err) } };
	}
	const { error } = await supabase.from(table).upsert(kept, { onConflict: "provider,provider_file_id" });
	return { error };
}
