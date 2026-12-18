/**
 * The one place that reads a file's transcript (plan D6): the heavy columns,
 * the transcript body (`transcript_json`), the clip ideas
 * (`clip_analysis_json`) and the vision lines (`vision_frames`) of
 * external_media_transcripts and library_items, and a person's own edits of
 * the words (transcript_user_edits). test/file-transcript-reads.test.ts
 * refuses a read of them anywhere else in the source tree. Writes (update,
 * upsert, insert) and filters that only name a column are not reads of it.
 *
 * - `fileTranscriptRow`: one file's row, read to show it, search it or hand
 *   it to a model. Callers only await it, so when a file's transcript is
 *   read from its segment records the change is made here.
 * - `fileTranscript`: every other read, filters chained on as after
 *   `.from(table).select(columns)`: lists, library items, and a row a write
 *   is made from (a merge, a copy, a resume, an edit applied for everyone),
 *   which must stay rows.
 * - `fileTranscriptEdits` and `pickEffectiveWords`: a person's own word
 *   edits, and the rule that applies them on read.
 *
 * Each is the same query as before. What reads the records: the card
 * build's stamp check (lib/cards/store.ts stampWords, behind
 * SOURCE_STORE_READ=transcript; lib/source/store/read.ts).
 */

import type { SupabaseClient } from "@supabase/supabase-js";

export const TRANSCRIPT_TABLES = ["external_media_transcripts", "library_items"] as const;
export type TranscriptTable = (typeof TRANSCRIPT_TABLES)[number];
export const HEAVY_COLUMNS = ["transcript_json", "clip_analysis_json", "vision_frames"] as const;
/** A person's own edits of a file's transcript words: the preview modal's and source_edit_transcript's "save". */
export const TRANSCRIPT_EDITS_TABLE = "transcript_user_edits";

export function isTranscriptTable(table: string): table is TranscriptTable {
	return (TRANSCRIPT_TABLES as readonly string[]).includes(table);
}

/** `columns` of one of the tables that keep a file's transcript, ideas or vision lines; chain filters on as after `.from(table).select(columns)`. */
export function fileTranscript(db: SupabaseClient, table: TranscriptTable, columns: string) {
	// Typed as a select of every column: a row is loose (any), as a direct select's is on this untyped client.
	return db.from(table).select(columns as "*");
}

/** A file as its transcript row names it. */
export interface TranscriptFile {
	provider: string;
	fileId: string;
}

/**
 * One file's transcript row: `columns` of the external_media_transcripts row
 * with this provider and file id, or null (the pair is unique). For a reader
 * that shows, searches or hands on what it reads, never one a write is made
 * from (use `fileTranscript` for that).
 */
export function fileTranscriptRow(db: SupabaseClient, file: TranscriptFile, columns: string) {
	return fileTranscript(db, "external_media_transcripts", columns)
		.eq("provider", file.provider)
		.eq("provider_file_id", file.fileId)
		.maybeSingle();
}

/** Whose edits of which file's transcript: transcript_user_edits' key. */
export interface TranscriptEditsKey {
	userId: string;
	/** "external" for a source file (lib/mcp/tools/transcripts.ts overlaySourceType). */
	sourceType: string;
	/** The file id its transcript is kept under: part 1 of a split upload. */
	sourceId: string;
}

/** A person's own edits of one file's transcript: `columns` of their transcript_user_edits row, or null. */
export function fileTranscriptEdits(db: SupabaseClient, key: TranscriptEditsKey, columns: string) {
	return db
		.from(TRANSCRIPT_EDITS_TABLE)
		.select(columns as "*")
		.eq("user_id", key.userId)
		.eq("source_type", key.sourceType)
		.eq("source_id", key.sourceId)
		.maybeSingle();
}

/** "effective": the person's own edits when they have any; "shared": the words everyone reads. */
export type TranscriptLayer = "effective" | "shared";

/**
 * The words a reader shows: the person's own edited words for the effective
 * layer when they have any, otherwise the shared words. `hasEdits` says
 * whether they have edits, whichever layer is asked.
 */
export function pickEffectiveWords<W>(shared: W[], overlay: W[] | null, layer: TranscriptLayer): { words: W[]; hasEdits: boolean } {
	const hasEdits = Boolean(overlay && overlay.length > 0);
	if (layer === "shared") return { words: shared, hasEdits };
	return { words: hasEdits && overlay ? overlay : shared, hasEdits };
}
