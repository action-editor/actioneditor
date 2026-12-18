/**
 * lib/source/transcript-search.ts — finding a source by what was said in it.
 *
 * Filename search is what provider APIs give us, and it is the wrong tool for
 * the question people actually have about a library of video: not "what is this
 * file called" but "which clip is the one where they talk about X". Transcripts
 * already exist for anything that has been through the transcriber, so this
 * searches their text and hands back the source file the match came from.
 *
 * The corpus is HighLevel / My Files, restricted to the files
 * `listReachableFileRefs` says the caller can reach. `external_media_transcripts`
 * is keyed only by (provider, provider_file_id) and has no owner column, so
 * searching it unscoped would return other people's transcript text. Drawing the
 * candidate ids from the caller's own reach fixes that and also supplies the
 * provider + source id a hit needs to be selectable, which the transcript row
 * itself does not carry. It costs little coverage: a file gets a transcript by
 * being transcribed from the Sources tab, which requires selecting it first.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { listReachableFileRefs } from "@/lib/media/access";

/** A transcript hit, shaped so the Sources tab can select it directly. */
export interface TranscriptMatch {
	/** Sources-accordion provider: HighLevel | SharedStorage. */
	provider: string;
	/** Sources-accordion source id (location id). */
	sourceId: string;
	fileId: string;
	name: string;
	/** Display name of the source the file lives in. */
	accountName: string;
	contentType?: string | null;
	size?: number | null;
	url?: string | null;
	/** Text around the first matching word, for showing why this matched. */
	snippet: string;
}

/**
 * `websearch` gives the query the syntax people already type — quoted phrases,
 * OR, leading `-` to exclude.
 *
 * `config` is not optional in practice. Without it PostgREST emits the one-arg
 * `to_tsvector(col)`, which depends on a session GUC and so cannot match the
 * GIN index's expression; the search then scans every transcript. Both must stay
 * in step with the index in
 * supabase/schema.sql.
 */
const TEXT_SEARCH = { type: "websearch", config: "english" } as const;

/** Chars of transcript either side of the match. */
const SNIPPET_PAD = 70;

/**
 * Text around the first query word found, with ellipses where it was cut.
 * Falls back to the head of the transcript when no single word matches — a
 * websearch query can match on stems that a substring scan won't find.
 */
export function buildSnippet(text: string, q: string): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return "";

	const words = q
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((w) => w.length > 2);
	const lower = clean.toLowerCase();

	let at = -1;
	for (const word of words) {
		const found = lower.indexOf(word);
		if (found !== -1 && (at === -1 || found < at)) at = found;
	}
	if (at === -1) {
		return clean.length > SNIPPET_PAD * 2
			? `${clean.slice(0, SNIPPET_PAD * 2)}…`
			: clean;
	}

	const start = Math.max(0, at - SNIPPET_PAD);
	const end = Math.min(clean.length, at + SNIPPET_PAD);
	return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
}

/** Ids per `.in()` filter, so request URLs stay short. */
const FILE_ID_CHUNK = 100;

function chunked<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

// ── HighLevel / My Files ────────────────────────────────────────────────────

async function searchExternalTranscripts(
	supabase: SupabaseClient,
	userId: string,
	q: string,
	limit: number,
	accountNameFor: (provider: string, sourceId: string) => string,
): Promise<TranscriptMatch[]> {
	const reachable = await listReachableFileRefs(supabase, userId);
	const externalIds = [...reachable.keys()];
	if (externalIds.length === 0) return [];

	const pages = await Promise.all(
		chunked(externalIds, FILE_ID_CHUNK).map(async (ids) => {
			const { data, error } = await supabase
				.from("external_media_transcripts")
				.select(
					"provider, provider_file_id, filename, content_type, transcript_text",
				)
				.in("provider_file_id", ids)
				.eq("transcript_status", "done")
				.textSearch("transcript_text", q, TEXT_SEARCH)
				.limit(limit);
			if (error) console.warn("[source-transcript-search] file chunk failed:", error.message);
			return (data ?? []) as Record<string, unknown>[];
		}),
	);
	const rows = pages.flat().slice(0, limit);
	if (rows.length === 0) return [];

	const out: TranscriptMatch[] = [];
	for (const row of rows) {
		const fileId = row.provider_file_id as string;
		const known = reachable.get(fileId);
		if (!known) continue;
		out.push({
			provider: known.provider,
			sourceId: known.sourceId,
			fileId,
			name: known.name || (row.filename as string) || "Untitled",
			accountName: accountNameFor(known.provider, known.sourceId),
			contentType: (row.content_type as string) ?? known.contentType ?? null,
			size: null,
			url: known.url ?? null,
			snippet: buildSnippet(String(row.transcript_text ?? ""), q),
		});
	}
	return out;
}

// ── Entry point ─────────────────────────────────────────────────────────────

export interface SearchTranscriptsOptions {
	supabase: SupabaseClient;
	userId: string;
	q: string;
	/** Most matches returned. */
	limit?: number;
	/**
	 * Resolves a display name for an external source. The caller knows its
	 * HighLevel locations; this module does not.
	 */
	accountNameFor?: (provider: string, sourceId: string) => string;
}

export async function searchTranscripts({
	supabase,
	userId,
	q,
	limit = 20,
	accountNameFor = (provider) => provider,
}: SearchTranscriptsOptions): Promise<TranscriptMatch[]> {
	const query = q.trim();
	if (!query) return [];

	return searchExternalTranscripts(supabase, userId, query, limit, accountNameFor).catch((err) => {
		console.warn("[source-transcript-search] search failed:", err);
		return [] as TranscriptMatch[];
	});
}
