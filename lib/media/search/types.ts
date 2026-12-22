/**
 * lib/media/search/types.ts — shapes shared by media search on the server and
 * in the browser.
 *
 * A search runs several matchers over the files a caller can reach (name,
 * transcript, vision captions, on-screen text, object and entity tags, visual
 * embeddings). Each returns time-ranged `RawHit`s; `fuseHits` (fuse.ts) merges
 * hits that land close together in one file into a `MomentHit`; a file's
 * moments roll up into one `FileResult`.
 *
 * Pure types and two pure helpers: no imports, safe in browser bundles.
 */

/** Which matcher produced a hit. */
export type MatchSource =
	| "name"
	| "transcript"
	| "caption"
	| "ocr"
	| "object"
	| "entity"
	| "visual"
	/** A card that means what was searched for (lib/cards/meaning.ts): added by the search box, not a matcher of media_search. */
	| "meaning";

/** Why a file is in the caller's reachable set (reachable.ts). */
export type ReachableVia =
	| "pipeline"
	| "project"
	| "share"
	| "myfiles"
	| "indexed"
	| "template";

/** One file the caller may search, named the way the Sources tab names it. */
export interface ReachableKey {
	/** `HighLevel` | `SharedStorage` | … */
	provider: string;
	/** The provider's own file id. */
	fileId: string;
	/** HighLevel location id, `__shared_storage__`; "" when unknown. */
	sourceId: string;
	name?: string;
	url?: string | null;
	contentType?: string | null;
	via: ReachableVia;
}

/** A matcher's hit: a span of one file, scored 0..1 by that matcher. */
export interface RawHit {
	provider: string;
	fileId: string;
	/** Start, seconds on the source clock. */
	t0: number;
	/** End, seconds on the source clock. */
	t1: number;
	source: MatchSource;
	/** 0..1. */
	score: number;
	snippet: string;
	stillUrl?: string | null;
	/**
	 * A matcher that scores rank / best (caption, ocr): the hit's raw rank and
	 * what its share of the best is multiplied by (ocr: 0.6 + 0.4 × the line's
	 * confidence). Hits of one matcher read in parts (records and rows) are
	 * scored again against their joint best (fuse.ts rescoreRanks), as one
	 * read of every file would score them. fuseHits drops it.
	 */
	ranked?: { rank: number; scale: number };
}

/** Hits from one file that fall within a few seconds of each other, as one moment. */
export interface MomentHit {
	provider: string;
	fileId: string;
	sourceId: string;
	name: string;
	url?: string | null;
	t0: number;
	t1: number;
	/** Weighted sum of the best hit per source, plus a bonus per extra source that agrees. */
	score: number;
	/** Strongest source first. */
	matchedOn: MatchSource[];
	snippet: string;
	stillUrl?: string | null;
	/** A weak match by meaning, under the floor (lib/cards/meaning.ts): its line says so, and a reader decides whether it fits. */
	possible?: boolean;
	/** A matcher that covers most of the file, as one row (see FuseOptions.coverage). */
	standing?: boolean;
	/** On a standing moment: 0..1 of the file that matched. */
	coverage?: number;
}

/** One file in the results list. */
export interface FileResult {
	id: string;
	source: "shared" | "ghl" | "local";
	fileId: string;
	name: string;
	url: string | null;
	/** The strongest source of the file's best moment. */
	matchedOn: MatchSource;
	provider: string;
	/** HighLevel location id, `__shared_storage__`: what selecting the file on a pipeline takes. */
	sourceId?: string;
	snippet?: string;
	momentCount?: number;
	score?: number;
	/** 0..1 of the file that captions, on-screen text or tags matched. */
	coverage?: number;
	durationSec?: number;
}

/** Files that are mostly the query, or those that only contain it. */
export type FileMatch = "mostly" | "contains";

export interface MediaSearchOptions {
	q: string;
	/** Matchers to run; all of them when absent. */
	sources?: MatchSource[];
	/** Search only these files (provider file ids). */
	fileIds?: string[];
	/** Only files that are mostly the query, or only those that merely contain it. */
	fileMatch?: FileMatch;
	/** Search only this pipeline's selected files. */
	pipelineId?: string;
	/** Only moments touching fromSec..toSec on the source clock; null is open. */
	fromSec?: number | null;
	toSec?: number | null;
	limit?: number;
	/** Also start a visual (embedding) search job. */
	visual?: boolean;
	/** Return moments as well as files. */
	moments?: boolean;
}

/** What happened to the visual (embedding) part of a search. */
export type VisualOutcome =
	| { status: "running"; jobId: string; model: string; skippedFiles: number; skippedNote?: string }
	/** Finished inside the call; its hits are already fused into `moments`. */
	| { status: "done"; model: string; skippedFiles: number; skippedNote?: string }
	| { status: "none"; reason: string };

export interface MediaSearchOutput {
	results: FileResult[];
	moments: MomentHit[];
	/** Some files the caller can reach were not searched (too many). */
	truncated?: boolean;
	/** Every file was searched, but more matched than were ranked: narrow the words. */
	moreMatches?: boolean;
	/**
	 * Passes that did not answer (failed, or skipped after a timeout), and
	 * sources of files that could not be listed ("My Files" during a HighLevel
	 * rate limit, reachable.ts `reachNotSearched`): results from them are missing.
	 */
	notSearched?: string[];
	visual?: VisualOutcome;
	/** Every file with a coverage reading, listed or not, keyed by reachableKeyOf. */
	coverageByFile?: Record<string, { share: number; durationSec: number }>;
	/** How many files are mostly the query, and how many only contain it. */
	coverageCounts?: { mostly: number; contains: number };
}

/** The one key a file goes by across sources: `${provider}::${fileId}`. */
export function reachableKeyOf(provider: string, fileId: string): string {
	return `${provider}::${fileId}`;
}

/** The results-list origin for a Sources-accordion provider. */
export function sourceForProvider(provider: string): FileResult["source"] {
	switch (provider) {
		case "HighLevel":
			return "ghl";
		case "Local":
			return "local";
		default:
			return "shared";
	}
}
