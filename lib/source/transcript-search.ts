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
import { wordsIn } from "@/lib/text/words";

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
	/** Text around the matching words, for showing why this matched. */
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

/** One or two Latin letters or digits ("a", "of"): found in any line. In other scripts that is a word like 面包 or घर. */
const SHORT_LATIN = /^[\p{sc=Latin}\p{N}]{1,2}$/u;

/**
 * Where the most of these words stand close together, a longer word counting for more, so "है" and
 * "the" do not decide it. -1 when none of them is there.
 */
function whereTogether(text: string, words: readonly string[]): number {
	const hits: Array<{ at: number; word: string }> = [];
	for (const word of words) {
		for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) hits.push({ at, word });
	}
	hits.sort((a, b) => a.at - b.at);
	let best = -1;
	let most = 0;
	hits.forEach((first, i) => {
		const near = new Set([first.word]);
		for (let j = i + 1; j < hits.length && hits[j].at + hits[j].word.length <= first.at + SNIPPET_PAD; j++) near.add(hits[j].word);
		const weight = [...near].join("").length;
		if (weight > most) {
			most = weight;
			best = first.at;
		}
	});
	return best;
}

/**
 * Text around the query's words, with ellipses where it was cut.
 * Falls back to the head of the transcript when no single word matches — a
 * websearch query can match on stems that a substring scan won't find.
 */
export function buildSnippet(text: string, q: string): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return "";

	const words = [...new Set(wordsIn(q))].filter((word) => !SHORT_LATIN.test(word));
	const at = whereTogether(clean.toLowerCase(), words);
	if (at === -1) {
		return clean.length > SNIPPET_PAD * 2
			? `${clean.slice(0, SNIPPET_PAD * 2)}…`
			: clean;
	}

	const start = Math.max(0, at - SNIPPET_PAD);
	const end = Math.min(clean.length, at + SNIPPET_PAD);
	// Not from the middle of a letter: a vowel sign of हिन्दी would stand alone.
	const shown = clean.slice(start, end).replace(/^\p{M}+/u, "");
	return `${start > 0 ? "…" : ""}${shown}${end < clean.length ? "…" : ""}`;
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
