/**
 * lib/media/search/search.ts — media_search: one query over every file the
 * caller can reach, by name, spoken words, vision captions, on-screen text,
 * object and entity tags and, on request, how the footage looks.
 *
 * Every matcher runs over the reachable set (reachable.ts), never over the
 * whole index, and returns time-ranged RawHits. fuse.ts merges hits that land
 * close together in one file into moments; the moments roll up per file, and
 * files whose name matches come first. A matcher that fails is logged and
 * left out, so a search degrades to fewer sources instead of failing.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { listOwnSharedStorageFiles, ownSharedStorageListing } from "@/lib/media/access";
import type { DispatchOptions } from "@/lib/mcp/relay";
import { parseTranscriptWords, type TimedWord } from "@/lib/mcp/tools/transcripts";
import { normalizeSelectedFileSource } from "@/lib/pipeline/selected-files";
import { buildSnippet, searchTranscripts } from "@/lib/source/transcript-search";
import { isCocoLabel, normalizeCocoLabel } from "@/lib/source/vision/coco-labels";
import {
	finishSegmentSearch,
	SEGMENT_CLIP_MODEL,
	storedSegmentModel,
	type SegmentModel,
	transcriptHits,
} from "@/lib/source/vision/segments";
import { COVERAGE_SOURCES, type FileCoverage, filterByFileMatch, MOSTLY_SHARE, mostlySources } from "./coverage";
import {
	cutJointly,
	DEFAULT_LIMIT,
	fuseHits,
	MAX_LIMIT,
	type MatcherCut,
	rankFiles,
	rescoreRanks,
	SOURCE_WEIGHT,
	tokenizeQuery,
} from "./fuse";
import { bareWord, singularForms as singular, wordKey } from "@/lib/linking/text";
import { fileTranscript } from "@/lib/transcript/file";
import type { CurrentFiles, ReachDeps } from "@/lib/source/store/reach-read";
import { storeReadOn, storeShadowOn } from "@/lib/source/store/read-flags";
import { isStoreUnavailable, StoreUnavailableError, storeReadsHeld } from "@/lib/source/store/turbopuffer";
import { rpcWithTimeoutHold } from "@/lib/supabase/rpc-timeout-retry";
import { listReachableKeys, type ReachableSet, reachNotSearched } from "./reachable";
import {
	type DirectEmbedOutcome,
	describeSearchFailure,
	dropUnclaimedJob,
	embedClipQueryOnFleet,
	loadBoxRunnerView,
	skippedFilesNote,
	VISUAL_CLAIM_BUDGET_MS,
	type VisualRunnerView,
	visualSkipReason,
} from "./visual-runner";
import {
	type FileMatch,
	type FileResult,
	type MatchSource,
	type MediaSearchOptions,
	type MediaSearchOutput,
	type MomentHit,
	type RawHit,
	type ReachableKey,
	reachableKeyOf,
	sourceForProvider,
	type VisualOutcome,
} from "./types";

/** Every matcher, in the order the tool lists them. */
export const MATCH_SOURCES: readonly MatchSource[] = [
	"name",
	"transcript",
	"caption",
	"ocr",
	"object",
	"entity",
	"visual",
];

/** What runs when the caller names no sources: everything but the looks-like pass, which is a job. */
const DEFAULT_SOURCES: readonly MatchSource[] = MATCH_SOURCES.filter(
	(s) => s !== "visual",
);

/** Ids per `.in()`, so a request URL stays short. */
const ID_CHUNK = 100;
/** `.in()` chunks in flight at once. */
const CHUNK_CONCURRENCY = 4;
/** Transcript matches asked for per corpus (searchTranscripts' own cap). */
const TRANSCRIPT_MATCH_LIMIT = 20;
/** Files whose word timings are read to place transcript hits in time. */
const TRANSCRIPT_WORD_FILES = 12;
/** My Files the direct transcript pass looks in, in chunks of ID_CHUNK. */
const TRANSCRIPT_GAP_MAX_CHUNKS = 10;
/** The SQL functions' own row caps; a full page means more were left out. */
const MOMENTS_ROW_LIMIT = 400;
const TEXT_ROW_LIMIT = 400;
const TAG_ROW_LIMIT = 1000;
/**
 * Those caps as the functions cut (search_moments and search_text_regions:
 * `order by rank desc, t_sec`; search_tags: `order by score desc, t_sec`, objects
 * and names together). A search read in parts (D5) cuts the parts' hits
 * together by them (fuse.ts cutJointly), so it keeps what one read of every
 * file keeps, not each part's own best.
 */
const ROW_CUTS: readonly MatcherCut[] = [
	{ sources: ["caption"], max: MOMENTS_ROW_LIMIT, by: "rank" },
	{ sources: ["ocr"], max: TEXT_ROW_LIMIT, by: "rank" },
	{ sources: ["object", "entity"], max: TAG_ROW_LIMIT, by: "score" },
];
/** Query words found within this many seconds of each other count as one spoken hit. */
const WORD_WINDOW_SEC = 8;
/** Spoken hits one file adds when the words are found apart rather than as a phrase. */
const MAX_WORD_WINDOW_HITS = 5;
/** Words of context either side of a spoken hit's snippet. */
const SNIPPET_WORDS = 8;
/** A matcher slower than this is logged. */
const SLOW_SOURCE_MS = 3000;

/**
 * Same setting the transcript search uses (lib/source/transcript-search.ts),
 * so the query matches the GIN index expression on transcript_text.
 */
const TRANSCRIPT_TEXT_SEARCH = { type: "websearch", config: "english" } as const;

/** Why there is no looks-like pass. */
const NO_SENTENCE_INDEX = "no file has a sentence index";

/** What a search needs that tests replace. Each defaults to the real one. */
export interface MediaSearchDeps {
	listReachableKeys?: typeof listReachableKeys;
	searchTranscripts?: typeof searchTranscripts;
	listOwnSharedStorageFiles?: typeof listOwnSharedStorageFiles;
	/** My Files with whether the listing was whole; used before `listOwnSharedStorageFiles`. */
	ownSharedStorageListing?: typeof ownSharedStorageListing;
	/** Starts the looks-like job; the relay's dispatchBrowserJob. */
	dispatchBrowserJob?: (opts: DispatchOptions) => Promise<unknown>;
	/** The boxes that could embed the query right now (visual-runner.ts); null when unread. */
	boxRunnerView?: () => Promise<VisualRunnerView | null>;
	/** Read a job's status (the looks-like job after its claim budget). */
	jobStatus?: (jobId: string) => Promise<string | null>;
	/** End a job still unclaimed with this reason; true when it was dropped. */
	dropUnclaimedJob?: (jobId: string, reason: string) => Promise<boolean>;
	/** Embed the query on a box's control route, beside its job slot (visual-runner.ts). */
	embedClipQuery?: (query: string) => Promise<DirectEmbedOutcome>;
	/** Turns a query embedding into moments (segments.ts); a test double in tests. */
	finishSegmentSearch?: typeof finishSegmentSearch;
	now?: () => number;
}

/* ------------------------------------------------------------------ */
/*  Arguments                                                          */
/* ------------------------------------------------------------------ */

function isMatchSource(value: unknown): value is MatchSource {
	return (
		typeof value === "string" &&
		(MATCH_SOURCES as readonly string[]).includes(value)
	);
}

function listArg(value: unknown): string[] {
	const items = Array.isArray(value)
		? value
		: typeof value === "string"
			? value.split(",")
			: [];
	const out: string[] = [];
	for (const item of items) {
		if (typeof item !== "string" && typeof item !== "number") continue;
		const text = String(item).trim();
		if (text && !out.includes(text)) out.push(text);
	}
	return out;
}

function boolArg(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const v = value.trim().toLowerCase();
		if (v === "true" || v === "1" || v === "yes") return true;
		if (v === "false" || v === "0" || v === "no") return false;
	}
	return undefined;
}

function secArg(value: unknown): number | null {
	const n = typeof value === "string" && value.trim() ? Number(value) : value;
	return typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : null;
}

function clampLimit(limit: unknown): number {
	const n = typeof limit === "string" && limit.trim() ? Number(limit) : limit;
	if (typeof n !== "number" || !Number.isFinite(n)) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)));
}

export function fileMatchArg(value: unknown): FileMatch | undefined {
	return value === "mostly" || value === "contains" ? value : undefined;
}

/**
 * The tool's arguments as search options. `sources` takes a list or a comma
 * string; the old `transcripts` flag still works: false leaves transcripts
 * out, true adds them to an explicit list.
 */
export function mediaSearchOptionsFromArgs(
	args: Record<string, unknown>,
): MediaSearchOptions {
	let sources: MatchSource[] | undefined = listArg(args.sources).filter(
		isMatchSource,
	);
	if (sources.length === 0) sources = undefined;
	const transcripts = boolArg(args.transcripts);
	if (transcripts === false) {
		sources = (sources ?? [...DEFAULT_SOURCES]).filter(
			(s) => s !== "transcript",
		);
		if (sources.length === 0) sources = ["name"];
	} else if (transcripts === true && sources && !sources.includes("transcript")) {
		sources = [...sources, "transcript"];
	}
	let fromSec = secArg(args.fromSec);
	let toSec = secArg(args.toSec);
	if (fromSec !== null && toSec !== null && fromSec > toSec) {
		[fromSec, toSec] = [toSec, fromSec];
	}
	const fileIds = listArg(args.fileIds);
	const pipelineId =
		typeof args.pipelineId === "string" ? args.pipelineId.trim() : "";
	const fileMatch = fileMatchArg(args.fileMatch);
	return {
		q: typeof args.q === "string" ? args.q.trim() : "",
		...(sources ? { sources } : {}),
		...(fileIds.length ? { fileIds } : {}),
		...(pipelineId ? { pipelineId } : {}),
		...(fileMatch ? { fileMatch } : {}),
		fromSec,
		toSec,
		limit: clampLimit(args.limit),
		visual: boolArg(args.visual) === true,
		moments: boolArg(args.moments) !== false,
	};
}

/* ------------------------------------------------------------------ */
/*  The query                                                          */
/* ------------------------------------------------------------------ */

/**
 * Words that say what kind of search this is rather than what to find
 * ("where does she say", "find the shot with"). Left in, they would have to
 * appear in the transcript or caption too.
 */
const INTENT_WORDS = new Set([
	"any",
	"appear",
	"appeared",
	"appearing",
	"appears",
	"can",
	"clip",
	"clips",
	"could",
	"did",
	"does",
	"doing",
	"find",
	"finds",
	"footage",
	"get",
	"got",
	"locate",
	"look",
	"looking",
	"mention",
	"mentioned",
	"mentioning",
	"mentions",
	"moment",
	"moments",
	"part",
	"parts",
	"said",
	"say",
	"saying",
	"says",
	"scene",
	"scenes",
	"search",
	"searching",
	"see",
	"shot",
	"shots",
	"should",
	"show",
	"showing",
	"shown",
	"shows",
	"some",
	"talk",
	"talked",
	"talking",
	"talks",
	"video",
	"videos",
	"when",
	"where",
	"which",
	"will",
	"would",
]);

/** Words a looks-like phrase does not start with once the intent words are gone. */
const LEADING_FILLER = new Set([
	"a",
	"about",
	"an",
	"are",
	"at",
	"for",
	"he",
	"in",
	"is",
	"it",
	"of",
	"on",
	"she",
	"that",
	"the",
	"there",
	"they",
	"this",
	"to",
	"we",
	"who",
	"with",
]);

/** The query split the way websearch syntax reads it. */
export interface QueryParts {
	/** "Quoted phrases", without the quotes. */
	phrases: string[];
	/** Everything else, in order, minus `or` and `-excluded` words. */
	words: string[];
	/** Words after a leading `-`, tokenized. */
	excluded: string[];
	/** The query joins terms with `or`, so one of them is enough. */
	any: boolean;
}

export function queryParts(text: string): QueryParts {
	const phrases: string[] = [];
	const rest = text.replace(/"([^"]*)"/g, (_, phrase: string) => {
		if (phrase.trim()) phrases.push(phrase.trim());
		return " ";
	});
	const words: string[] = [];
	const excluded: string[] = [];
	let any = false;
	for (const word of rest.split(/\s+/)) {
		if (!word || word === '"') continue;
		if (word.toLowerCase() === "or") {
			any = true;
			continue;
		}
		if (word.length > 1 && word.startsWith("-")) {
			excluded.push(...tokenizeQuery(word.slice(1)));
			continue;
		}
		words.push(word);
	}
	return { phrases, words, excluded, any };
}

/**
 * The query with the intent words taken out, outside quotes. `or` and
 * `-excluded` words stay, so websearch syntax keeps working. The query as
 * given when nothing searchable would be left.
 */
export function contentQuery(q: string): string {
	const pieces = q.split(/("[^"]*")/);
	const kept = pieces.map((piece) => {
		if (piece.length >= 2 && piece.startsWith('"') && piece.endsWith('"')) {
			return piece;
		}
		return piece
			.split(/\s+/)
			.filter((word) => {
				if (!word) return false;
				if (word.startsWith("-")) return true;
				const bare = bareWord(word);
				return bare === "or" || (bare !== "" && !INTENT_WORDS.has(bare));
			})
			.join(" ");
	});
	const text = kept.join(" ").replace(/\s+/g, " ").trim();
	return tokenizeQuery(text).length > 0 ? text : q.trim();
}

/**
 * The words to try one at a time when no moment has all of a typed phrase:
 * "factory tour footage" gives factory and tour. Empty for a single word (the
 * search already tried it) and for websearch syntax, which says what it means.
 */
export function anyWordTerms(q: string): string[] {
	if (/"|(^|\s)-\S|(^|\s)or(\s|$)/i.test(q)) return [];
	const asked = contentTokens(queryParts(contentQuery(q)));
	return asked.length < 2 ? [] : asked;
}

/** A phrase to embed for the looks-like pass: the content words, without quotes or exclusions. */
export function visualQuery(q: string): string {
	const parts = queryParts(contentQuery(q));
	const words = [...parts.phrases, ...parts.words]
		.join(" ")
		.split(/\s+/)
		.map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}']+$/gu, ""))
		.filter(Boolean);
	while (words.length > 1 && LEADING_FILLER.has(words[0].toLowerCase())) {
		words.shift();
	}
	return words.join(" ") || q.trim();
}

/** Tokens the query is about: content words, quoted ones included, exclusions out. */
export function contentTokens(parts: QueryParts): string[] {
	const excluded = new Set(parts.excluded);
	return tokenizeQuery([...parts.phrases, ...parts.words].join(" ")).filter(
		(t) => !excluded.has(t),
	);
}

/* ------------------------------------------------------------------ */
/*  Object words                                                       */
/* ------------------------------------------------------------------ */

/** Words people use for things the detector names differently (COCO 80). */
const COCO_SYNONYMS: Record<string, string> = {
	aeroplane: "airplane",
	automobile: "car",
	bag: "handbag",
	ball: "sports ball",
	basketball: "sports ball",
	bike: "bicycle",
	cellphone: "cell phone",
	computer: "laptop",
	doughnut: "donut",
	football: "sports ball",
	fridge: "refrigerator",
	glass: "wine glass",
	hairdryer: "hair drier",
	hotdog: "hot dog",
	iphone: "cell phone",
	kitten: "cat",
	luggage: "suitcase",
	motorbike: "motorcycle",
	mug: "cup",
	notebook: "laptop",
	people: "person",
	persons: "person",
	phone: "cell phone",
	plane: "airplane",
	plant: "potted plant",
	puppy: "dog",
	purse: "handbag",
	smartphone: "cell phone",
	soccer: "sports ball",
	sofa: "couch",
	table: "dining table",
	teddy: "teddy bear",
	television: "tv",
};

function cocoFor(word: string): string | null {
	for (const form of singular(normalizeCocoLabel(word))) {
		if (isCocoLabel(form)) return form;
		const synonym = COCO_SYNONYMS[form];
		if (synonym) return synonym;
	}
	return null;
}

/** The COCO labels a query's words name, two-word labels ("hot dog") included. */
export function cocoTermsFor(tokens: string[]): string[] {
	const out = new Set<string>();
	for (let i = 0; i < tokens.length; i++) {
		const one = cocoFor(tokens[i]);
		if (one) out.add(one);
		if (i + 1 < tokens.length) {
			for (const second of singular(tokens[i + 1])) {
				const pair = `${tokens[i]} ${second}`;
				if (isCocoLabel(pair)) out.add(normalizeCocoLabel(pair));
			}
		}
	}
	return [...out];
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function chunked<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

async function mapLimit<T, R>(
	items: readonly T[],
	concurrency: number,
	run: (item: T) => Promise<R>,
): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const workers = Array.from(
		{ length: Math.min(concurrency, items.length) },
		async () => {
			while (next < items.length) {
				const at = next++;
				out[at] = await run(items[at]);
			}
		},
	);
	await Promise.all(workers);
	return out;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
	const n = Number(value);
	return Number.isFinite(n) ? n : 0;
}

function clamp01(n: number): number {
	return Math.min(1, Math.max(0, n));
}

function clip(value: string, max: number): string {
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

interface TimeWindow {
	from: number | null;
	to: number | null;
}

/** Whether t0..t1 touches the window, as the SQL functions decide it. */
function touches(t0: number, t1: number, window: TimeWindow): boolean {
	if (window.from !== null && Math.max(t0, t1) < window.from) return false;
	if (window.to !== null && t0 > window.to) return false;
	return true;
}

/**
 * The reachable file a match names. Transcript rows carry the provider they
 * were written under, which can differ from the Sources-tab provider (a
 * HighLevel row for a My Files file), so the normalized provider is tried,
 * then the file id alone when exactly one reachable file has it.
 */
function keyLookup(reach: ReachableSet) {
	let byFileId: Map<string, ReachableKey[]> | null = null;
	return (
		provider: string,
		fileId: string,
		sourceId?: string | null,
		url?: string | null,
	): ReachableKey | null => {
		if (!fileId) return null;
		const exact = reach.keys.get(reachableKeyOf(provider, fileId));
		if (exact) return exact;
		const normalized = normalizeSelectedFileSource(provider, sourceId, url);
		const viaNormalized = reach.keys.get(
			reachableKeyOf(normalized.provider, fileId),
		);
		if (viaNormalized) return viaNormalized;
		if (!byFileId) {
			byFileId = new Map();
			for (const key of reach.keys.values()) {
				const list = byFileId.get(key.fileId);
				if (list) list.push(key);
				else byFileId.set(key.fileId, [key]);
			}
		}
		const same = byFileId.get(fileId);
		return same?.length === 1 ? same[0] : null;
	};
}

/* ------------------------------------------------------------------ */
/*  Matchers                                                           */
/* ------------------------------------------------------------------ */

interface SearchContext {
	supabase: SupabaseClient;
	userId: string;
	q: string;
	/** The query without intent words (contentQuery). */
	text: string;
	parts: QueryParts;
	tokens: string[];
	reach: ReachableSet;
	lookup: ReturnType<typeof keyLookup>;
	window: TimeWindow;
	limit: number;
	sources: Set<MatchSource>;
	wantMoments: boolean;
	deps: MediaSearchDeps;
}

/** A file that matched with no time to point at (moments:false). */
interface FileLevelMatch {
	key: ReachableKey;
	source: MatchSource;
	snippet: string;
	score: number;
}

interface SourceOutcome {
	hits: RawHit[];
	/** A row cap was reached: more matched than were ranked. Every file was still looked in. */
	capped?: boolean;
	/** Some reachable files were not looked in by this matcher. */
	filesCut?: boolean;
	files?: FileLevelMatch[];
	visual?: VisualOutcome;
	coverage?: Map<string, FileCoverage>;
}

/** A file whose name matches; `prefix` when the name starts with the match. */
interface NameMatch {
	key: ReachableKey;
	name: string;
	prefix: boolean;
}

function normalizeName(value: string): string {
	return value
		.toLowerCase()
		.replace(/[_\-.]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** The whole query inside the name, or every content word of it. */
function matchNames(ctx: SearchContext): NameMatch[] {
	const whole = normalizeName(ctx.q);
	const out: NameMatch[] = [];
	for (const key of ctx.reach.keys.values()) {
		const name = key.name || "";
		const n = normalizeName(name);
		if (!n) continue;
		if (whole.length >= 2 && n.includes(whole)) {
			out.push({ key, name, prefix: n.startsWith(whole) });
			continue;
		}
		if (ctx.tokens.length && ctx.tokens.every((t) => n.includes(t))) {
			out.push({ key, name, prefix: n.startsWith(ctx.tokens[0]) });
		}
	}
	return out;
}

/** My Files nobody selected, and files only indexed: searchTranscripts does not look in them. */
async function transcriptGapMatches(
	ctx: SearchContext,
): Promise<{ matches: Array<{ key: ReachableKey; snippet: string }>; capped: boolean; filesCut: boolean }> {
	const gapKeys = [...ctx.reach.keys.values()].filter(
		(k) => k.via === "myfiles" || k.via === "indexed",
	);
	if (gapKeys.length === 0) return { matches: [], capped: false, filesCut: false };
	const byFileId = new Map<string, ReachableKey[]>();
	for (const key of gapKeys) {
		const list = byFileId.get(key.fileId);
		if (list) list.push(key);
		else byFileId.set(key.fileId, [key]);
	}
	const chunks = chunked([...byFileId.keys()], ID_CHUNK);
	const pages = await mapLimit(
		chunks.slice(0, TRANSCRIPT_GAP_MAX_CHUNKS),
		CHUNK_CONCURRENCY,
		async (ids) => {
			const { data, error } = await ctx.supabase
				.from("external_media_transcripts")
				.select("provider, provider_file_id, transcript_text")
				.in("provider_file_id", ids)
				.eq("transcript_status", "done")
				.textSearch("transcript_text", ctx.text, TRANSCRIPT_TEXT_SEARCH)
				.limit(TRANSCRIPT_MATCH_LIMIT);
			if (error) {
				console.warn("[media_search] My Files transcripts failed", error.message);
				return [] as Record<string, unknown>[];
			}
			return (data ?? []) as Record<string, unknown>[];
		},
	);
	const filesCut = chunks.length > TRANSCRIPT_GAP_MAX_CHUNKS;
	let capped = false;
	const matches: Array<{ key: ReachableKey; snippet: string }> = [];
	for (const rows of pages) {
		if (rows.length >= TRANSCRIPT_MATCH_LIMIT) capped = true;
		for (const row of rows) {
			const candidates = byFileId.get(text(row.provider_file_id)) ?? [];
			const key =
				candidates.find((k) => k.provider === text(row.provider)) ??
				(candidates.length === 1 ? candidates[0] : null);
			if (!key) continue;
			matches.push({
				key,
				snippet: buildSnippet(text(row.transcript_text), ctx.text),
			});
		}
	}
	return { matches, capped, filesCut };
}

/** Word timings for a few files, keyed by reachableKeyOf. */
async function loadTranscriptWords(
	supabase: SupabaseClient,
	keys: ReachableKey[],
): Promise<Map<string, TimedWord[]>> {
	const out = new Map<string, TimedWord[]>();
	const others = keys;
	const external = others.length
		? await fileTranscript(supabase, "external_media_transcripts", "provider, provider_file_id, transcript_json").in(
				"provider_file_id",
				[...new Set(others.map((k) => k.fileId))],
			)
		: { data: [], error: null };
	if (external.error) console.warn("[media_search] transcript words failed", external.error.message);
	const rows = (external.data ?? []) as Record<string, unknown>[];
	for (const key of others) {
		const mine = rows.filter((r) => text(r.provider_file_id) === key.fileId);
		const row =
			mine.find((r) => text(r.provider) === key.provider) ??
			mine.find(
				(r) =>
					normalizeSelectedFileSource(text(r.provider), key.sourceId, key.url ?? null)
						.provider === key.provider,
			) ??
			(mine.length === 1 ? mine[0] : undefined);
		if (row) out.set(reachableKeyOf(key.provider, key.fileId), parseTranscriptWords(row.transcript_json));
	}
	return out;
}

/** The words around words[i0..i1], the match in **bold**. */
function spokenSnippet(words: TimedWord[], i0: number, i1: number): string {
	const start = Math.max(0, i0 - SNIPPET_WORDS);
	const end = Math.min(words.length, i1 + 1 + SNIPPET_WORDS);
	const join = (from: number, to: number) =>
		words
			.slice(from, to)
			.map((w) => w.text)
			.join(" ");
	const before = join(start, i0);
	const match = join(i0, i1 + 1);
	const after = join(i1 + 1, end);
	return [
		start > 0 ? "…" : "",
		before ? `${before} ` : "",
		`**${match}**`,
		after ? ` ${after}` : "",
		end < words.length ? "…" : "",
	].join("");
}

/** Index of the word a transcriptHits hit starts at, and the one it ends at. */
function hitIndexes(
	words: TimedWord[],
	hit: { t0: number; t1: number },
): [number, number] | null {
	const i0 = words.findIndex((w) => w.start === hit.t0);
	if (i0 === -1) return null;
	let i1 = i0;
	for (let k = i0; k < Math.min(words.length, i0 + 40); k++) {
		if (words[k].end === hit.t1) {
			i1 = k;
			break;
		}
	}
	return [i0, i1];
}

/** The query's phrases said as written: the quoted ones, else its content words in order. */
export function spokenPhraseHits(
	words: TimedWord[],
	parts: QueryParts,
): Array<{ t0: number; t1: number; score: number; snippet: string }> {
	const phrases = parts.phrases.length ? parts.phrases : [trimFiller(parts.words)];
	const out: Array<{ t0: number; t1: number; score: number; snippet: string }> = [];
	for (const phrase of phrases) {
		if (!phrase) continue;
		for (const hit of transcriptHits(words, phrase)) {
			const at = hitIndexes(words, hit);
			out.push({
				t0: hit.t0,
				t1: hit.t1,
				score: 1,
				snippet: at ? spokenSnippet(words, at[0], at[1]) : `**${hit.text}**`,
			});
		}
	}
	return out;
}

/** The query's words said together, phrases first; else the words found near each other. */
function spokenHits(
	words: TimedWord[],
	parts: QueryParts,
	tokens: string[],
): Array<{ t0: number; t1: number; score: number; snippet: string }> {
	const out = spokenPhraseHits(words, parts);
	if (out.length) return out;
	return wordWindows(words, tokens, parts.any);
}

/** Phrase words without the stopwords at either end ("she we are open late" → "open late"). */
function trimFiller(words: string[]): string {
	let from = 0;
	let to = words.length;
	while (from < to && tokenizeQuery(words[from]).length === 0) from++;
	while (to > from && tokenizeQuery(words[to - 1]).length === 0) to--;
	return words.slice(from, to).join(" ");
}

/**
 * Query words said within WORD_WINDOW_SEC of each other, scored by how many
 * of them: two words (or all, when there are fewer) at least, one with `or`.
 */
export function wordWindows(
	words: TimedWord[],
	tokens: string[],
	any: boolean,
): Array<{ t0: number; t1: number; score: number; snippet: string }> {
	if (!tokens.length || !words.length) return [];
	const keys = words.map((w) => wordKey(w.text));
	const tokenAt = (i: number) => tokens.find((t) => keys[i].includes(t)) ?? null;
	const need = any ? 1 : Math.min(2, tokens.length);
	const candidates: Array<{ i0: number; i1: number; score: number }> = [];
	for (let i = 0; i < words.length; i++) {
		if (!tokenAt(i)) continue;
		const covered = new Set<string>();
		let last = i;
		for (let j = i; j < words.length && words[j].start <= words[i].start + WORD_WINDOW_SEC; j++) {
			const token = tokenAt(j);
			if (!token) continue;
			covered.add(token);
			last = j;
		}
		if (covered.size < need) continue;
		candidates.push({ i0: i, i1: last, score: 0.5 + 0.4 * (covered.size / tokens.length) });
	}
	candidates.sort((a, b) => b.score - a.score || a.i0 - b.i0);
	const picked: typeof candidates = [];
	for (const c of candidates) {
		if (picked.length >= MAX_WORD_WINDOW_HITS) break;
		if (picked.some((p) => c.i0 <= p.i1 && c.i1 >= p.i0)) continue;
		picked.push(c);
	}
	return picked.map((c) => ({
		t0: words[c.i0].start,
		t1: words[c.i1].end,
		score: c.score,
		snippet: spokenSnippet(words, c.i0, c.i1),
	}));
}

async function transcriptSource(ctx: SearchContext): Promise<SourceOutcome> {
	const search = ctx.deps.searchTranscripts ?? searchTranscripts;
	const [matches, gap] = await Promise.all([
		search({
			supabase: ctx.supabase,
			userId: ctx.userId,
			q: ctx.text,
			limit: TRANSCRIPT_MATCH_LIMIT,
		}),
		transcriptGapMatches(ctx),
	]);
	const found = new Map<string, { key: ReachableKey; snippet: string }>();
	for (const match of matches) {
		const key = ctx.lookup(match.provider, match.fileId, match.sourceId, match.url);
		if (!key) continue;
		const k = reachableKeyOf(key.provider, key.fileId);
		if (!found.has(k)) found.set(k, { key, snippet: match.snippet });
	}
	for (const match of gap.matches) {
		const k = reachableKeyOf(match.key.provider, match.key.fileId);
		if (!found.has(k)) found.set(k, match);
	}
	const capped =
		gap.capped || matches.length >= TRANSCRIPT_MATCH_LIMIT;
	const entries = [...found.values()];
	if (!ctx.wantMoments) {
		return {
			hits: [],
			capped,
			filesCut: gap.filesCut,
			files: entries.map((entry, i) => ({
				key: entry.key,
				source: "transcript" as const,
				snippet: entry.snippet,
				score: Math.max(0.3, 0.5 - i * 0.005),
			})),
		};
	}
	const head = entries.slice(0, TRANSCRIPT_WORD_FILES);
	const words = await loadTranscriptWords(
		ctx.supabase,
		head.map((e) => e.key),
	);
	const windowed = ctx.window.from !== null || ctx.window.to !== null;
	const hits: RawHit[] = [];
	entries.forEach((entry, i) => {
		const key = entry.key;
		const list = i < head.length ? (words.get(reachableKeyOf(key.provider, key.fileId)) ?? []) : [];
		const spoken = list.length ? spokenHits(list, ctx.parts, ctx.tokens) : [];
		for (const hit of spoken) {
			if (!touches(hit.t0, hit.t1, ctx.window)) continue;
			hits.push({
				provider: key.provider,
				fileId: key.fileId,
				t0: hit.t0,
				t1: hit.t1,
				source: "transcript",
				score: hit.score,
				snippet: hit.snippet,
			});
		}
		// The file says it, but not where: a moment at the start, unless the
		// caller asked about a span the start may not be in.
		if (spoken.length === 0 && !windowed) {
			hits.push({
				provider: key.provider,
				fileId: key.fileId,
				t0: 0,
				t1: 0,
				source: "transcript",
				score: i < head.length ? 0.45 : 0.4,
				snippet: entry.snippet,
			});
		}
	});
	return { hits, capped, filesCut: gap.filesCut };
}

async function captionSource(ctx: SearchContext): Promise<SourceOutcome> {
	const { data, error } = await rpcWithTimeoutHold(ctx.supabase, "search_moments", {
		p_providers: ctx.reach.providers,
		p_file_ids: ctx.reach.fileIds,
		p_q: ctx.text,
		p_from: ctx.window.from,
		p_to: ctx.window.to,
		p_limit: MOMENTS_ROW_LIMIT,
	});
	if (error) throw new Error(`search_moments: ${error.message}`);
	const rows = (Array.isArray(data) ? data : []) as Record<string, unknown>[];
	const best = Math.max(0, ...rows.map((r) => num(r.rank)));
	const hits: RawHit[] = [];
	for (const row of rows) {
		const provider = text(row.provider);
		const fileId = text(row.file_id);
		if (!ctx.reach.keys.has(reachableKeyOf(provider, fileId))) continue;
		hits.push({
			provider,
			fileId,
			t0: num(row.t0),
			t1: num(row.t1),
			source: "caption",
			score: best > 0 ? clamp01(num(row.rank) / best) : 0.5,
			snippet: clip(text(row.snippet), 300),
			stillUrl: text(row.still_url) || null,
			ranked: { rank: num(row.rank), scale: 1 },
		});
	}
	return { hits, capped: rows.length >= MOMENTS_ROW_LIMIT };
}

/**
 * On-screen text is indexed with the `simple` config, which keeps stopwords, so it gets the content words.
 * The query search_text_regions is sent; the records' on-screen matcher reads the same one.
 */
export function screenQuery(parts: QueryParts): string {
	const quoted = parts.phrases.map((p) => `"${p}"`);
	const words = tokenizeQuery(parts.words.join(" ")).filter((t) => !parts.excluded.includes(t));
	const terms = [...quoted, ...words];
	const joined = terms.join(parts.any ? " or " : " ");
	const excluded = parts.excluded.map((t) => `-${t}`);
	return [joined, ...excluded].filter(Boolean).join(" ");
}

function ocrQuery(ctx: SearchContext): string {
	return screenQuery(ctx.parts);
}

async function ocrSource(ctx: SearchContext): Promise<SourceOutcome> {
	const query = ocrQuery(ctx);
	if (!query || ctx.tokens.length === 0) return { hits: [] };
	const { data, error } = await rpcWithTimeoutHold(ctx.supabase, "search_text_regions", {
		p_providers: ctx.reach.providers,
		p_file_ids: ctx.reach.fileIds,
		p_q: query,
		p_from: ctx.window.from,
		p_to: ctx.window.to,
		p_limit: TEXT_ROW_LIMIT,
	});
	if (error) throw new Error(`search_text_regions: ${error.message}`);
	const rows = (Array.isArray(data) ? data : []) as Record<string, unknown>[];
	const best = Math.max(0, ...rows.map((r) => num(r.rank)));
	const hits: RawHit[] = [];
	for (const row of rows) {
		const provider = text(row.provider);
		const fileId = text(row.file_id);
		if (!ctx.reach.keys.has(reachableKeyOf(provider, fileId))) continue;
		const confidence =
			typeof row.score === "number" && Number.isFinite(row.score) ? clamp01(row.score) : 1;
		const rank = best > 0 ? num(row.rank) / best : 0.5;
		const scale = 0.6 + 0.4 * confidence;
		hits.push({
			provider,
			fileId,
			t0: num(row.t0),
			t1: num(row.t1),
			source: "ocr",
			score: clamp01(rank * scale),
			snippet: `on screen: "${clip(text(row.snippet), 120)}"`,
			ranked: { rank: num(row.rank), scale },
		});
	}
	return { hits, capped: rows.length >= TEXT_ROW_LIMIT };
}

async function tagSource(ctx: SearchContext): Promise<SourceOutcome> {
	const wantObjects = ctx.sources.has("object");
	const wantEntities = ctx.sources.has("entity");
	const objectLabels = new Set(wantObjects ? cocoTermsFor(ctx.tokens) : []);
	// A name holds the word or its singular ("shoes" finds "Nike shoe").
	const entityTerms = wantEntities
		? [
				...new Set(
					ctx.tokens.flatMap((t) =>
						singular(t).filter((form) => form === t || form.length >= 3),
					),
				),
			]
		: [];
	const terms = [...new Set([...entityTerms, ...objectLabels])];
	if (terms.length === 0) return { hits: [] };
	const { data, error } = await rpcWithTimeoutHold(ctx.supabase, "search_tags", {
		p_providers: ctx.reach.providers,
		p_file_ids: ctx.reach.fileIds,
		p_terms: terms,
		p_from: ctx.window.from,
		p_to: ctx.window.to,
		p_limit: TAG_ROW_LIMIT,
	});
	if (error) throw new Error(`search_tags: ${error.message}`);
	const rows = (Array.isArray(data) ? data : []) as Record<string, unknown>[];
	const hits: RawHit[] = [];
	for (const row of rows) {
		const provider = text(row.provider);
		const fileId = text(row.file_id);
		if (!ctx.reach.keys.has(reachableKeyOf(provider, fileId))) continue;
		const kind = text(row.kind);
		const label = text(row.label);
		const tSec = num(row.t_sec);
		if (kind === "object") {
			if (!objectLabels.has(normalizeCocoLabel(label))) continue;
			hits.push({
				provider,
				fileId,
				t0: tSec,
				t1: tSec,
				source: "object",
				score: clamp01(num(row.score)),
				snippet: `object: ${label}`,
			});
			continue;
		}
		if (!wantEntities) continue;
		// A COCO word (added for the object tags) inside a name is not a match.
		const lower = label.toLowerCase();
		if (!entityTerms.some((t) => lower.includes(t))) continue;
		hits.push({
			provider,
			fileId,
			t0: tSec,
			t1: tSec,
			source: "entity",
			score: clamp01(num(row.score)),
			snippet: `${kind || "entity"}: ${label}`,
		});
	}
	return { hits, capped: rows.length >= TAG_ROW_LIMIT };
}

/**
 * The model each file's finished sentence index was made with, for the given
 * files only. Rows without a model predate CLIP and count as the retired one.
 */
export async function readSegmentModels(
	supabase: SupabaseClient,
	files: Iterable<{ provider: string; fileId: string }>,
): Promise<Array<{ provider: string; fileId: string; model: SegmentModel }>> {
	const wanted = new Set<string>();
	const ids = new Set<string>();
	for (const f of files) {
		if (!f.provider || !f.fileId) continue;
		wanted.add(reachableKeyOf(f.provider, f.fileId));
		ids.add(f.fileId);
	}
	if (ids.size === 0) return [];
	const pages = await mapLimit(
		chunked([...ids], ID_CHUNK),
		CHUNK_CONCURRENCY,
		async (chunk) => {
			const { data, error } = await supabase
				.from("source_segment_index")
				.select("provider, provider_file_id, model")
				.in("provider_file_id", chunk)
				.eq("status", "done");
			if (error) throw new Error(`source_segment_index: ${error.message}`);
			return (data ?? []) as Record<string, unknown>[];
		},
	);
	const out: Array<{ provider: string; fileId: string; model: SegmentModel }> = [];
	const seen = new Set<string>();
	for (const row of pages.flat()) {
		const provider = text(row.provider);
		const fileId = text(row.provider_file_id);
		const key = reachableKeyOf(provider, fileId);
		if (!wanted.has(key) || seen.has(key)) continue;
		seen.add(key);
		out.push({ provider, fileId, model: storedSegmentModel(row.model) });
	}
	return out;
}

/**
 * The looks-like pass: the query as a CLIP vector against every file with
 * CLIP windows. Files that have only windows of the retired model are left
 * out and counted. A box embeds the query directly when one can; otherwise
 * one job is queued for a tab or an editor's Chrome, and a job that finishes
 * inside the hand-off wait is fused in here (the caller polls a slower one).
 */
async function visualSource(ctx: SearchContext): Promise<SourceOutcome> {
	const indexed = await readSegmentModels(ctx.supabase, ctx.reach.keys.values());
	if (indexed.length === 0) {
		return { hits: [], visual: { status: "none", reason: NO_SENTENCE_INDEX } };
	}
	const model: SegmentModel = SEGMENT_CLIP_MODEL;
	const chosen = indexed.filter((f) => f.model === model);
	const skippedFiles = indexed.length - chosen.length;
	if (chosen.length === 0) {
		return { hits: [], visual: { status: "none", reason: skippedFilesNote(skippedFiles) ?? NO_SENTENCE_INDEX } };
	}
	// The store's breaker holds reads after repeated failures
	// (lib/source/store/turbopuffer.ts): no box embeds the query and no job is
	// queued for a search that would not be sent. The pass is not searched.
	const held = storeReadsHeld();
	if (held) throw held;
	const args: Record<string, unknown> = {
		query: visualQuery(ctx.q),
		model,
		crossFile: true,
		providers: chosen.map((f) => f.provider),
		fileIds: chosen.map((f) => f.fileId),
		...(ctx.window.from !== null ? { fromSec: ctx.window.from } : {}),
		...(ctx.window.to !== null ? { toSec: ctx.window.to } : {}),
		limit: ctx.limit,
		preferContainer: true,
	};
	const finish = ctx.deps.finishSegmentSearch ?? finishSegmentSearch;
	// The query first goes straight to a box's embed route, which runs beside
	// its one job slot: an index holds that slot for hours.
	const direct = await (ctx.deps.embedClipQuery ?? ((query) => embedClipQueryOnFleet(ctx.supabase, query)))(
		String(args.query),
	);
	if ("embedding" in direct) {
		const found = await finish({ supabase: ctx.supabase, args, result: { ok: true, embedding: direct.embedding } });
		return visualMomentsOutcome(ctx, found, model, skippedFiles);
	}
	const dispatch =
		ctx.deps.dispatchBrowserJob ?? (await import("@/lib/mcp/relay")).dispatchBrowserJob;
	const outcome = (await dispatch({
		userId: ctx.userId,
		tool: "source_search_vision",
		args,
		handoff: true,
		claimTimeoutMs: VISUAL_CLAIM_BUDGET_MS,
		idleTimeoutMs: 5 * 60_000,
		hardCapMs: 6 * 60_000,
	})) as Record<string, unknown> | null;
	if (outcome?.status === "running" && typeof outcome.jobId === "string") {
		// Still unclaimed after the budget: no runner is free. Drop the job and
		// return the other matches with the reason, not a handle that sits
		// pending (a busy vision replica runs one index for hours).
		const jobId = outcome.jobId;
		const status = await (ctx.deps.jobStatus ?? ((id) => readJobStatus(ctx.supabase, id)))(jobId);
		if (status === "pending") {
			const view = await (ctx.deps.boxRunnerView ?? (() => loadBoxRunnerView(ctx.supabase, ctx.userId)))();
			const reason = visualSkipReason(view);
			const dropped = await (
				ctx.deps.dropUnclaimedJob ?? ((id, why) => dropUnclaimedJob(ctx.supabase, id, why))
			)(jobId, reason);
			if (dropped) return { hits: [], visual: { status: "none", reason } };
		}
		return {
			hits: [],
			visual: { status: "running", jobId, model, skippedFiles, ...skippedNoteField(skippedFiles) },
		};
	}
	// Finished inside the wait. The result route swaps the embedding for
	// moments after it marks the job done, so a fast read can still see the
	// embedding: finish it here the same way.
	let finished = outcome;
	if (outcome && !Array.isArray(outcome.moments) && Array.isArray(outcome.embedding)) {
		finished = await finish({
			supabase: ctx.supabase,
			args,
			result: outcome,
		});
	}
	return visualMomentsOutcome(ctx, finished, model, skippedFiles);
}

/** A finished cross-file search as this pass's hits, or the reason it has none. */
function visualMomentsOutcome(
	ctx: SearchContext,
	finished: Record<string, unknown> | null,
	model: SegmentModel,
	skippedFiles: number,
): SourceOutcome {
	if (finished && finished.ok !== false && Array.isArray(finished.moments)) {
		const hits: RawHit[] = [];
		for (const m of finished.moments as MomentHit[]) {
			if (!ctx.reach.keys.has(reachableKeyOf(m.provider, m.fileId))) continue;
			hits.push({
				provider: m.provider,
				fileId: m.fileId,
				t0: num(m.t0),
				t1: num(m.t1),
				source: "visual",
				// A one-source moment scores weight × hit; undo the weight to fuse it again.
				score: clamp01(num(m.score) / SOURCE_WEIGHT.visual),
				snippet: text(m.snippet),
				stillUrl: text(m.stillUrl) || null,
			});
		}
		return {
			hits,
			visual: { status: "done", model, skippedFiles, ...skippedNoteField(skippedFiles) },
		};
	}
	const why = text(finished?.error);
	// The search over the files was made and did not answer (segments.ts): the
	// pass was not searched, and the answer names it as it names a failed or
	// held text matcher; as skipped when the store's breaker did not send it.
	if (finished?.ok === false && finished.crossFile === true) {
		if (finished.storeUnavailable === true) throw new StoreUnavailableError(why || "the vector store is not answering", null);
		throw new Error(why || "the look-alike search failed");
	}
	return {
		hits: [],
		visual: {
			status: "none",
			reason: why ? `the looks-like pass failed: ${why}` : "the looks-like pass did not start",
		},
	};
}

function skippedNoteField(skipped: number): { skippedNote?: string } {
	const note = skippedFilesNote(skipped);
	return note ? { skippedNote: note } : {};
}

async function readJobStatus(supabase: SupabaseClient, jobId: string): Promise<string | null> {
	const { data } = await supabase.from("mcp_jobs").select("status").eq("id", jobId).maybeSingle();
	return typeof data?.status === "string" ? data.status : null;
}

/**
 * The tag terms a query's coverage counts. Search lists a tag that has any one
 * word, but "a computer screen" is not covered by every tag holding "screen":
 * several words have to appear together, unless the query says `or`.
 */
export function coverageTagTerms(tokens: string[], any: boolean): string[] {
	if (tokens.length === 0) return [];
	if (tokens.length > 1 && !any) return [tokens.join(" ")];
	return [
		...new Set(
			tokens.flatMap((t) => [
				...singular(t).filter((form) => form === t || form.length >= 3),
				...cocoTermsFor([t]),
			]),
		),
	];
}

/** How much of each file matched, read over every row rather than the capped hits. */
async function coverageSource(ctx: SearchContext): Promise<SourceOutcome> {
	const { data, error } = await rpcWithTimeoutHold(ctx.supabase, "search_file_coverage", {
		p_providers: ctx.reach.providers,
		p_file_ids: ctx.reach.fileIds,
		p_caption_q: ctx.sources.has("caption") ? ctx.text : "",
		p_ocr_q: ctx.sources.has("ocr") && ctx.tokens.length > 0 ? ocrQuery(ctx) : "",
		p_terms:
			ctx.sources.has("object") || ctx.sources.has("entity")
				? coverageTagTerms(ctx.tokens, ctx.parts.any)
				: [],
	});
	if (error) throw new Error(`search_file_coverage: ${error.message}`);
	const coverage = new Map<string, FileCoverage>();
	for (const row of (Array.isArray(data) ? data : []) as Record<string, unknown>[]) {
		const key = reachableKeyOf(text(row.provider), text(row.file_id));
		if (!ctx.reach.keys.has(key)) continue;
		let held = coverage.get(key);
		if (!held) {
			held = { durationSec: num(row.duration_sec), share: 0, bySource: {} };
			coverage.set(key, held);
		}
		const source = text(row.source);
		if (source === "all") held.share = clamp01(num(row.share));
		else if (COVERAGE_SOURCES.includes(source as MatchSource)) {
			held.bySource[source as MatchSource] = {
				share: clamp01(num(row.share)),
				t0: num(row.t0),
				t1: num(row.t1),
			};
		}
	}
	return { hits: [], coverage };
}

/**
 * Row caps can leave a matcher with no hit in a file it covers, and a file a
 * search should be able to call whole would go missing. It gets one hit to stand on.
 */
function coverageStandIns(
	raw: readonly RawHit[],
	coverage: ReadonlyMap<string, FileCoverage>,
): RawHit[] {
	const have = new Set(raw.map((hit) => `${reachableKeyOf(hit.provider, hit.fileId)}|${hit.source}`));
	const out: RawHit[] = [];
	for (const [key, file] of coverage) {
		const [provider, fileId] = [key.slice(0, key.indexOf("::")), key.slice(key.indexOf("::") + 2)];
		for (const source of mostlySources(file)) {
			if (have.has(`${key}|${source}`)) continue;
			const span = file.bySource[source];
			if (span) out.push({ provider, fileId, t0: span.t0, t1: span.t1, source, score: 0.5, snippet: "" });
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/*  Results                                                            */
/* ------------------------------------------------------------------ */

function resultId(key: ReachableKey): string {
	if (key.provider === "SharedStorage") return `shared:${key.fileId}`;
	return `${key.provider.toLowerCase()}:${key.fileId}`;
}

/** One file in a results list, named and keyed the way the Sources tab selects it. */
export function fileResult(
	key: ReachableKey,
	matchedOn: MatchSource,
	extra: { snippet?: string; momentCount?: number; score?: number; coverage?: FileCoverage },
): FileResult {
	const out: FileResult = {
		id: resultId(key),
		source: sourceForProvider(key.provider),
		fileId: key.fileId,
		name: key.name || key.fileId,
		url: key.url ?? null,
		matchedOn,
		provider: key.provider,
	};
	if (key.sourceId) out.sourceId = key.sourceId;
	if (extra.snippet) out.snippet = extra.snippet;
	if (extra.momentCount) out.momentCount = extra.momentCount;
	if (typeof extra.score === "number" && Number.isFinite(extra.score)) {
		out.score = Number(extra.score.toFixed(4));
	}
	if (extra.coverage) {
		out.coverage = Number(extra.coverage.share.toFixed(3));
		out.durationSec = extra.coverage.durationSec;
	}
	return out;
}

function compareNames(a: NameMatch, b: NameMatch): number {
	if (a.prefix !== b.prefix) return a.prefix ? -1 : 1;
	const x = a.name.toLowerCase();
	const y = b.name.toLowerCase();
	return x < y ? -1 : x > y ? 1 : 0;
}

function resolveSources(sources: MatchSource[] | undefined): Set<MatchSource> {
	const list = (sources ?? []).filter(isMatchSource);
	return new Set(list.length ? list : DEFAULT_SOURCES);
}

export { filterByFileMatch };

/** Why a visual search with moments:false has no visual section. */
export const VISUAL_NEEDS_MOMENTS =
	"visual search finds moments, and moments is off for this search; search again with moments on to see visual matches";

/* ------------------------------------------------------------------ */
/*  Records (D5 search switch)                                         */
/* ------------------------------------------------------------------ */

/**
 * The matchers that answer from the source store's records for the files
 * whose records are current (SOURCE_STORE_READ=search; records.ts). Names,
 * the looks-like pass and coverage read as before over the whole reach.
 */
const RECORD_SOURCES: ReadonlySet<MatchSource> = new Set<MatchSource>(["transcript", "caption", "ocr", "object", "entity"]);

/** The files of this request that answer from records, with the modules that read them. */
interface RecordsSplit {
	rr: typeof import("@/lib/source/store/reach-read");
	matchers: typeof import("./records");
	deps: ReachDeps;
	current: CurrentFiles;
}

/** What the records answered, and the files they gave back to rows. */
interface RecordsRun {
	hits: RawHit[];
	files: FileLevelMatch[];
	capped: boolean;
	/** reachableKeyOf of the addresses whose text matchers read rows after all. */
	again: Set<string>;
	/** reachableKeyOf of the addresses answered from records whose objects and names read rows (records.ts tagsFromRows). */
	tagsAgain: Set<string>;
}

/** The matchers search_tags answers for: read from rows together when the records cannot cut them. */
const TAG_SOURCES: ReadonlySet<MatchSource> = new Set(["object", "entity"]);

/** What the matchers of a request gathered. */
interface Gathered {
	raw: RawHit[];
	fileLevel: Map<string, FileLevelMatch>;
	notSearched: string[];
	truncated: boolean;
	moreMatches: boolean;
	visual?: VisualOutcome;
	coverage: Map<string, FileCoverage>;
}

/** Whether this request runs a matcher that can read records. */
function recordsWanted(ctx: SearchContext): boolean {
	if (ctx.tokens.length === 0) return false;
	if (ctx.sources.has("transcript")) return true;
	return ctx.wantMoments && [...RECORD_SOURCES].some((s) => ctx.sources.has(s));
}

/**
 * Which files of the reach answer the text matchers from records: those
 * whose records are current (reach-read.ts currentFiles). Null when none do:
 * the request reads rows as before, and why is counted.
 */
async function recordsSplit(ctx: SearchContext, pipelineId: string | undefined): Promise<RecordsSplit | null> {
	const [rr, matchers] = await Promise.all([import("@/lib/source/store/reach-read"), import("./records")]);
	const deps = rr.reachDeps();
	// Whether a file's whole transcript lacks a word is not known from the segments holding the others.
	if (ctx.parts.excluded.length > 0) {
		rr.reachCount("search", "rows: excluded words", deps);
		return null;
	}
	try {
		const current = await rr.currentFiles(ctx.supabase, ctx.userId, ctx.reach, { pipelineId }, deps);
		rr.reachCount("search", "files: records", deps, current.files.length);
		rr.reachCount("search", "files: rows", deps, Math.max(0, ctx.reach.keys.size - current.addresses.size));
		rr.countNotCurrent("search", current, deps);
		if (current.files.length === 0) {
			rr.reachCount("search", "rows: nothing current", deps);
			return null;
		}
		return { rr, matchers, deps, current };
	} catch (e) {
		rr.reachCount("search", `rows: ${rr.whyRows(e)}`, deps);
		return null;
	}
}

/**
 * The text matchers over the current files' records. A file whose marks
 * moved while they were read, or that holds a record of a shape this code
 * does not know, goes back to rows (`again`); so does every current file
 * when the store does not answer. Objects and names the records could not
 * cut as search_tags does are read from rows for the files they answered
 * (`tagsAgain`), counted as `tags: rows (<why>)`. Never throws.
 */
async function runRecords(ctx: SearchContext, split: RecordsSplit): Promise<RecordsRun> {
	const { rr, matchers, deps, current } = split;
	try {
		const got = await matchers.searchRecords({
			store: rr.storeOf(deps),
			scope: current.scope,
			files: current.files,
			text: ctx.text,
			parts: ctx.parts,
			tokens: ctx.tokens,
			window: ctx.window,
			sources: ctx.sources,
			wantMoments: ctx.wantMoments,
		});
		// A write that began while the records were read: those files answer from rows.
		const moved = await rr.changedSince(ctx.supabase, current);
		const drop = new Set([...got.odd, ...moved.files]);
		const kept = rr.withoutFiles(current, drop);
		const again = new Set([...current.addresses].filter((k) => !kept.addresses.has(k)));
		if (got.odd.size) rr.reachCount("search", "files: rows (shape)", deps, got.odd.size);
		if (moved.files.size) rr.reachCount("search", "files: rows (changed)", deps, moved.files.size);
		if (got.tagsFromRows && kept.addresses.size) rr.reachCount("search", `tags: rows (${got.tagsFromRows})`, deps);
		rr.reachCount("search", "records", deps);
		const hits: RawHit[] = [];
		for (const { file, ...hit } of got.hits) if (!drop.has(file)) hits.push(hit);
		const files: FileLevelMatch[] = [];
		for (const spoken of got.spoken) {
			if (drop.has(spoken.file)) continue;
			const key = ctx.reach.keys.get(reachableKeyOf(spoken.address.provider, spoken.address.fileId));
			if (key) files.push({ key, source: "transcript", snippet: spoken.snippet, score: Math.max(0.3, 0.5 - files.length * 0.005) });
		}
		return { hits, files, capped: got.capped, again, tagsAgain: got.tagsFromRows ? new Set(kept.addresses) : new Set() };
	} catch (e) {
		rr.reachCount("search", `rows: ${rr.whyRows(e)}`, deps);
		return { hits: [], files: [], capped: false, again: new Set(current.addresses), tagsAgain: new Set() };
	}
}

/** search_tags over these addresses of the reach (rows), as the request's tags matcher. */
function tagsJob(ctx: SearchContext, keep: ReadonlySet<string>, rr: RecordsSplit["rr"]): [string, () => Promise<SourceOutcome>] {
	const reach = rr.onlyReach(ctx.reach, keep);
	return ["tags", () => tagSource({ ...ctx, reach, lookup: keyLookup(reach) })];
}

/** The text matchers this request runs over `ctx.reach` (rows). */
function textJobs(ctx: SearchContext): Array<[string, () => Promise<SourceOutcome>]> {
	const jobs: Array<[string, () => Promise<SourceOutcome>]> = [];
	if (ctx.reach.keys.size === 0) return jobs;
	if (ctx.sources.has("transcript")) jobs.push(["transcript", () => transcriptSource(ctx)]);
	if (ctx.wantMoments) {
		if (ctx.sources.has("caption")) jobs.push(["caption", () => captionSource(ctx)]);
		if (ctx.sources.has("ocr")) jobs.push(["ocr", () => ocrSource(ctx)]);
		if (ctx.sources.has("object") || ctx.sources.has("entity")) {
			jobs.push(["tags", () => tagSource(ctx)]);
		}
	}
	return jobs;
}

/** Run matchers side by side, each timed; one that is slow is logged. */
function settleJobs(jobs: Array<[string, () => Promise<SourceOutcome>]>, now: () => number): Promise<PromiseSettledResult<SourceOutcome>[]> {
	return Promise.allSettled(
		jobs.map(async ([label, run]) => {
			const started = now();
			try {
				return await run();
			} finally {
				const took = now() - started;
				if (took > SLOW_SOURCE_MS) {
					console.warn(`[media_search] ${label} took ${took}ms`);
				}
			}
		}),
	);
}

/** Fold the matchers' outcomes into what the answer is made of. A matcher that failed is named in `notSearched`. */
function gather(into: Gathered, jobs: Array<[string, () => Promise<SourceOutcome>]>, settled: PromiseSettledResult<SourceOutcome>[]): void {
	for (let i = 0; i < settled.length; i++) {
		const outcome = settled[i];
		const label = jobs[i][0];
		if (outcome.status === "rejected") {
			const unavailable = isStoreUnavailable(outcome.reason);
			if (unavailable) console.warn(`[media_search] ${label} skipped: ${outcome.reason.message}`);
			else console.warn(`[media_search] ${label} failed`, outcome.reason);
			const notSearched = into.notSearched;
			if (!notSearched.includes(label)) notSearched.push(label);
			if (label === "visual") {
				into.visual = {
					status: "none",
					reason: unavailable
						? `the looks-like pass was skipped: ${outcome.reason.message}`
						: `the looks-like pass failed: ${describeSearchFailure(outcome.reason)}`,
				};
			}
			continue;
		}
		const value = outcome.value;
		into.raw.push(...value.hits);
		if (value.filesCut) into.truncated = true;
		if (value.capped) into.moreMatches = true;
		if (value.visual) into.visual = value.visual;
		if (value.coverage) into.coverage = value.coverage;
		for (const match of value.files ?? []) {
			const k = reachableKeyOf(match.key.provider, match.key.fileId);
			if (!into.fileLevel.has(k)) into.fileLevel.set(k, match);
		}
	}
}

/** Moments as the baselines compare them (scripts/store-baselines rows-reader). */
function shadowAnswer(matchers: typeof import("./records"), moments: readonly MomentHit[]) {
	return matchers.momentsAnswer("search", moments);
}

/**
 * SOURCE_STORE_READ_SHADOW=search: after the reply, the same request with
 * the current files' text matchers read from records, fused the same way,
 * scored against the rows' moments with the baselines' metrics (file and
 * moment recall, top-1, rank shift). Objects and names the records could not
 * cut as search_tags does keep the rows' hits, as the split would read them
 * from rows (counted `shadow: tags from rows (<why>)`); the hits of both halves
 * are cut together by the rows functions' caps (ROW_CUTS, fuse.ts cutJointly)
 * and captions and on-screen lines scored against the joint best (fuse.ts
 * rescoreRanks), as the split does. Logs metrics only. Never throws.
 */
async function shadowSearch(
	ctx: SearchContext,
	pipelineId: string | undefined,
	rows: { raw: readonly RawHit[]; coverage: Map<string, FileCoverage>; fused: MomentHit[] },
): Promise<void> {
	const rr = await import("@/lib/source/store/reach-read");
	const deps = rr.reachDeps();
	await rr.afterReply(async () => {
		try {
			const matchers = await import("./records");
			const current = await rr.currentFiles(ctx.supabase, ctx.userId, ctx.reach, { pipelineId }, deps);
			if (current.files.length === 0) {
				rr.reachCount("search", "shadow: rows only (nothing current)", deps);
				return;
			}
			const got = await matchers.searchRecords({
				store: rr.storeOf(deps),
				scope: current.scope,
				files: current.files,
				text: ctx.text,
				parts: ctx.parts,
				tokens: ctx.tokens,
				window: ctx.window,
				sources: ctx.sources,
				wantMoments: ctx.wantMoments,
			});
			const moved = await rr.changedSince(ctx.supabase, current);
			const kept = rr.withoutFiles(current, new Set([...got.odd, ...moved.files]));
			const answered = new Set(kept.files.map((f) => f.key));
			// Objects and names the records could not cut stay the rows' (what the split reads from rows for them).
			if (got.tagsFromRows && kept.addresses.size) rr.reachCount("search", `shadow: tags from rows (${got.tagsFromRows})`, deps);
			const fromRecords = (s: MatchSource) => RECORD_SOURCES.has(s) && !(got.tagsFromRows && TAG_SOURCES.has(s));
			const parts = rows.raw.filter((h) => !(fromRecords(h.source) && kept.addresses.has(reachableKeyOf(h.provider, h.fileId))));
			for (const { file, ...hit } of got.hits) if (answered.has(file)) parts.push(hit);
			const mixed = rescoreRanks(cutJointly(parts, ROW_CUTS).hits);
			mixed.push(...coverageStandIns(mixed, rows.coverage));
			const fused = fuseHits(mixed, { limit: MAX_LIMIT, names: ctx.reach.names, coverage: rows.coverage });
			rr.shadowReport("search", shadowAnswer(matchers, rows.fused), shadowAnswer(matchers, fused), { current: kept.files.length, files: current.scope.files.size }, deps);
		} catch (e) {
			rr.reachCount("search", `shadow: rows only (${rr.whyRows(e)})`, deps);
		}
	}, deps);
}

/**
 * Search the caller's media. Name matches come first (names that start with
 * the query first, then by name), then files by their best moment's score.
 * `moments` are the fused, time-ranged hits, best first. With `moments:false`
 * only names and whole-file transcript matches are looked at, and nothing
 * runs per moment.
 */
export async function mediaSearch(
	supabase: SupabaseClient,
	userId: string,
	opts: MediaSearchOptions,
	deps: MediaSearchDeps = {},
): Promise<MediaSearchOutput> {
	const now = deps.now ?? Date.now;
	const q = typeof opts.q === "string" ? opts.q.trim() : "";
	const limit = clampLimit(opts.limit);
	const sources = resolveSources(opts.sources);
	const wantMoments = opts.moments !== false;
	const askedVisual = opts.visual === true || sources.has("visual");
	const wantVisual = wantMoments && askedVisual;
	// The looks-like pass only finds moments, so moments:false turns it off;
	// say so rather than leave the visual section out (QA 2026-11-09).
	const visualOffNote: { visual?: VisualOutcome } =
		askedVisual && !wantMoments ? { visual: { status: "none", reason: VISUAL_NEEDS_MOMENTS } } : {};
	if (!q) return { results: [], moments: [], truncated: false, ...visualOffNote };

	const reach = await (deps.listReachableKeys ?? listReachableKeys)(
		supabase,
		userId,
		{
			pipelineId: opts.pipelineId || undefined,
			fileIds: opts.fileIds?.length ? opts.fileIds : undefined,
		},
		{
			...(deps.listOwnSharedStorageFiles ? { listOwnSharedStorageFiles: deps.listOwnSharedStorageFiles } : {}),
			...(deps.ownSharedStorageListing ? { ownSharedStorageListing: deps.ownSharedStorageListing } : {}),
		},
	);
	// A source of the set that failed (My Files during a HighLevel rate limit):
	// its files were not searched, and the answer says so.
	const unlisted = reachNotSearched(reach);
	if (reach.keys.size === 0) {
		return {
			results: [],
			moments: [],
			truncated: reach.truncated,
			...(unlisted.length > 0 ? { notSearched: unlisted } : {}),
			...(wantVisual ? { visual: { status: "none", reason: NO_SENTENCE_INDEX } } : visualOffNote),
		};
	}

	const textQuery = contentQuery(q);
	const parts = queryParts(textQuery);
	const ctx: SearchContext = {
		supabase,
		userId,
		q,
		text: textQuery,
		parts,
		tokens: contentTokens(parts),
		reach,
		lookup: keyLookup(reach),
		window: { from: secArg(opts.fromSec), to: secArg(opts.toSec) },
		limit,
		sources,
		wantMoments,
		deps,
	};

	const names = sources.has("name") ? matchNames(ctx) : [];
	// D5 (SOURCE_STORE_READ=search): the files whose records are current answer
	// the text matchers from records, every other file from rows, in one ranking.
	const pipelineId = opts.pipelineId || undefined;
	const split = storeReadOn("search") && recordsWanted(ctx) ? await recordsSplit(ctx, pipelineId) : null;
	const rowsReach = split ? split.rr.narrowReach(reach, split.current.addresses) : reach;
	const textCtx: SearchContext = split ? { ...ctx, reach: rowsReach, lookup: keyLookup(rowsReach) } : ctx;
	const jobs = textJobs(textCtx);
	if (wantMoments) {
		if (wantVisual) jobs.push(["visual", () => visualSource(ctx)]);
		// A share of the file means nothing for a search of one span of it.
		if (
			ctx.window.from === null &&
			ctx.window.to === null &&
			COVERAGE_SOURCES.some((source) => sources.has(source))
		) {
			jobs.push(["coverage", () => coverageSource(ctx)]);
		}
	}
	const records = split ? runRecords(ctx, split) : null;
	const settled = await settleJobs(jobs, now);

	const got: Gathered = {
		raw: [],
		fileLevel: new Map(),
		notSearched: [...unlisted],
		truncated: reach.truncated,
		moreMatches: false,
		visual: visualOffNote.visual,
		coverage: new Map(),
	};
	gather(got, jobs, settled);
	if (split && records) {
		const run = await records;
		got.raw.push(...run.hits);
		if (run.capped) got.moreMatches = true;
		for (const match of run.files) {
			const k = reachableKeyOf(match.key.provider, match.key.fileId);
			if (!got.fileLevel.has(k)) got.fileLevel.set(k, match);
		}
		// Files the records gave back (a write began, a shape this code does not know, the store did not answer): rows now.
		// And the objects and names of the files they answered, when the records could not cut those as search_tags does:
		// one search_tags read for both.
		const later: Array<[string, () => Promise<SourceOutcome>]> = [];
		if (run.again.size > 0) {
			const againReach = split.rr.onlyReach(reach, run.again);
			later.push(...textJobs({ ...ctx, reach: againReach, lookup: keyLookup(againReach) }).filter(([name]) => name !== "tags" || run.tagsAgain.size === 0));
		}
		if (run.tagsAgain.size > 0) later.push(tagsJob(ctx, new Set([...run.again, ...run.tagsAgain]), split.rr));
		if (later.length > 0) gather(got, later, await settleJobs(later, now));
		// Hits read in parts, cut by each function's own cap and order, and captions and on-screen lines scored against one
		// best, as one read of every file would cut and score them. A cut that leaves hits out is more matched than kept.
		const joint = cutJointly(got.raw, ROW_CUTS);
		if (joint.left > 0) got.moreMatches = true;
		got.raw = rescoreRanks(joint.hits);
	}
	const { raw, fileLevel, notSearched, coverage, truncated, moreMatches, visual } = got;

	const textRaw = [...raw];
	raw.push(...coverageStandIns(raw, coverage));
	const fused = fuseHits(raw, {
		limit: MAX_LIMIT,
		names: reach.names,
		coverage,
	});
	if (!split && wantMoments && recordsWanted(ctx) && ctx.parts.excluded.length === 0 && storeShadowOn("search")) {
		await shadowSearch(ctx, pipelineId, { raw: textRaw, coverage, fused });
	}
	const ranked = rankFiles(fused);
	const results: FileResult[] = [];
	const listed = new Set<string>();
	for (const match of [...names].sort(compareNames)) {
		const k = reachableKeyOf(match.key.provider, match.key.fileId);
		if (listed.has(k)) continue;
		listed.add(k);
		const best = ranked.get(k);
		const level = fileLevel.get(k);
		results.push(
			fileResult(match.key, "name", {
				snippet: best?.best.snippet || level?.snippet,
				momentCount: best?.count,
				score: best?.score ?? SOURCE_WEIGHT.name,
				coverage: coverage.get(k),
			}),
		);
	}
	const rest: Array<{ result: FileResult; score: number }> = [];
	for (const [k, entry] of ranked) {
		if (listed.has(k)) continue;
		const key = reach.keys.get(k);
		if (!key) continue;
		listed.add(k);
		rest.push({
			result: fileResult(key, entry.best.matchedOn[0] ?? "transcript", {
				snippet: entry.best.snippet,
				momentCount: entry.count,
				score: entry.score,
				coverage: coverage.get(k),
			}),
			score: entry.score,
		});
	}
	for (const [k, match] of fileLevel) {
		if (listed.has(k)) continue;
		listed.add(k);
		rest.push({
			result: fileResult(match.key, match.source, {
				snippet: match.snippet,
				score: match.score,
			}),
			score: match.score,
		});
	}
	// The moments' cap can leave out a file whose coverage was still read.
	for (const [k, file] of coverage) {
		if (listed.has(k)) continue;
		const key = reach.keys.get(k);
		if (!key) continue;
		listed.add(k);
		const source = COVERAGE_SOURCES.find((s) => file.bySource[s]) ?? "caption";
		rest.push({
			result: fileResult(key, source, { score: file.share, coverage: file }),
			score: file.share,
		});
	}
	rest.sort((a, b) => b.score - a.score);
	results.push(...rest.map((r) => r.result));
	const kept = opts.fileMatch ? filterByFileMatch(results, opts.fileMatch) : results;

	const coverageByFile: NonNullable<MediaSearchOutput["coverageByFile"]> = {};
	for (const [k, file] of coverage) {
		coverageByFile[k] = { share: Number(file.share.toFixed(3)), durationSec: file.durationSec };
	}
	const mostly = results.filter((r) => (r.coverage ?? 0) >= MOSTLY_SHARE).length;

	return {
		results: kept.slice(0, limit),
		moments: wantMoments ? fused.slice(0, limit) : [],
		truncated,
		...(moreMatches ? { moreMatches: true } : {}),
		...(notSearched.length > 0 ? { notSearched } : {}),
		...(visual ? { visual } : {}),
		...(coverage.size > 0
			? { coverageByFile, coverageCounts: { mostly, contains: results.length - mostly } }
			: {}),
	};
}
