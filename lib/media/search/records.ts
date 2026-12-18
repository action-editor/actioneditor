/**
 * lib/media/search/records.ts — the text matchers of media_search and the
 * label and caption signals of media_find_similar, over the source store's
 * records (SOURCE_STORE_READ=search, similar).
 * Server only:
 * search.ts and similar.ts load it with `await import` once a flag wants it.
 *
 * Each matcher reads the records of the files whose records are current
 * (lib/source/store/reach-read.ts currentFiles: whole files, every address at
 * offset 0) and gives what the rows matcher gives for them: the same sources,
 * the same per-kind weights (fuse.ts applies them), the same row caps, the
 * same snippets and times, each hit named by the address the gate answers
 * the file through. search.ts fuses them with the rows' hits of every other
 * file into one ranking.
 *
 * Four store queries at most, one per matcher (each one request):
 *   transcript   segment records, BM25 over `text`
 *   caption      frame records, BM25 over `text`, each holding every word
 *                the query needs (`textHas`)
 *   ocr          frame records, BM25 over `screen`, each holding every word
 *                the query needs (`screenHas`)
 *   object and entity, one read as search_tags is one function: every frame
 *                with a label holding a term (`labelsHolding`), cut here
 *
 * The BM25 reads only gather candidates: the store keeps words as written
 * (no stemming, no stop words), so it is asked for every spelling of every
 * word the query can match (english-text.ts websearchStoreWords), and a
 * frame must hold one spelling of each word the query needs (`and`, a
 * phrase) or of one side of an `or` (english-text.ts websearchStoreFilter),
 * so the read's cap cuts among frames that can match, not among frames
 * holding any one word. Each caption and each line of on-screen text it
 * returns is then matched, ranked and cut as PostgreSQL does it
 * (english-text.ts: to_tsvector, websearch_to_tsquery, @@, ts_rank_cd,
 * ts_headline, with search_moments' `english` and search_text_regions'
 * `simple` configurations), so a caption or a line matches exactly when its
 * row does, with the row's rank and snippet. Where the answer can still
 * differ from the rows':
 *   - A caption or line the read did not return: one holding a word only in
 *     a spelling the query's spellings miss (a frame needs a spelling of
 *     every word the query needs), or a read past its cap (counted as more
 *     matches). Past the cap the frames kept are the best by BM25 over the
 *     frame's whole text, where the rows keep captions and lines by
 *     ts_rank_cd: the two orders differ, so then can the moments kept.
 *   - Each half (records, rows) keeps its own best 400 and scores against
 *     its own best, as each row matcher does over the files it reads; each
 *     hit carries its rank (RawHit.ranked), and search.ts cuts the halves'
 *     hits together by the functions' own caps and scores them against their
 *     joint best (search.ts ROW_CUTS, fuse.ts cutJointly and rescoreRanks),
 *     as one read of every file cuts and scores them.
 *   - Ties at the same rank and time come back in read order, not the
 *     database's.
 *   - A query with `-excluded` words answers from rows: whether a file's
 *     whole transcript holds a word is not known from the segments that
 *     matched.
 *   - The transcript matches roots (`wordRoot`: plurals, -ed, -ing, a final
 *     e) as the rows' word matcher does; it finds every current file whose
 *     segments hold the words, with moments in each. The rows search the
 *     whole library's transcripts with an unordered limit of 20 files, keep
 *     those in the reach, read words for 12 and stand the rest in at 0 s,
 *     so records find transcript moments the rows miss (a narrowed search
 *     most of all); that order cannot be copied. The rows' phrase and word
 *     matchers also take a word holding a query word inside it ("credit
 *     card" for "red car"); the records read only segments holding the
 *     words, so they never see those.
 *   - Objects and names: frames carry no score to rank by, so search_tags'
 *     cut (best score first) is made here over every frame a read returns.
 *     When more frames than one read takes have a label holding a term, or
 *     the read is not answered, the cut cannot be made and the tags of these
 *     files are read from rows (RecordsSearchOutcome.tagsFromRows, counted).
 *     A name's label is matched as the frame keeps it (records/frames.ts:
 *     its first 120 characters, among the frame's first 48 labels), where
 *     search_tags reads the whole label.
 */

import type { TimedWord } from "@/lib/mcp/tools/transcripts";
import { singularForms, wordKey } from "@/lib/linking/text";
import { normalizeCocoLabel } from "@/lib/source/vision/coco-labels";
import { buildSnippet } from "@/lib/source/transcript-search";
import { type Answer, fileOf, hitsAnswer, ms } from "@/lib/source/store/baselines/shapes";
import { RowsInstead } from "@/lib/source/store/reach-read";
import { FRAME_RULES, type FrameRecord, type FrameSeen, RECORD_SHAPES, SEGMENT_RULES, type SegmentRecord, type SourceRecord } from "@/lib/source/store/records/types";
import { wordsFit } from "@/lib/source/store/store/query";
import { addressAt } from "@/lib/source/store/store/scope";
import {
	RECORDS_PASS,
	type ReadNotes,
	type ScopeAddress,
	type ScopeFile,
	type SearchQuery,
	type SourceStore,
	type StoreScope,
	type WordsFilter,
} from "@/lib/source/store/store/types";
import { type TsQuery, tsDoc, tsHeadline, tsMatches, tsRankCd, websearchQuery, websearchStoreFilter, websearchStoreWords, wordReadMisses } from "./english-text";
import { cocoTermsFor, type QueryParts, screenQuery, spokenPhraseHits, wordWindows } from "./search";
import type { MatchSource, MomentHit, RawHit } from "./types";

/** The rows matchers' own caps (search.ts): a cap reached is `moreMatches`. */
const SEGMENT_ROWS = 1000;
const FRAME_ROWS = 1000;
const SCREEN_ROWS = 400;
const LABEL_ROWS = 1000;
const MOMENT_HITS = 400;
const TEXT_HITS = 400;
const TAG_HITS = 1000;
/**
 * Frames the tags read takes. search_tags keeps 1,000 tags, a frame holds
 * one or more, and nearly every frame the read returns holds one it would
 * return (a term inside a longer object label, "car" in "carrot", is the
 * exception): a read cut at this many is one where search_tags is cut too.
 */
const TAG_FRAMES = 1000;
/** What a Glob pattern may read as other than itself (lib/source/store/store/query.ts refuses it in SearchQuery.labelsHolding); a query's words never hold one. */
const GLOB_CHAR = /[*?[\]\\{}]/;

// ─── Words ───────────────────────────────────────────────────────────────────

const VOWEL = /[aeiouy]/;

function undouble(w: string): string {
	return /([^aeiouylsz])\1$/.test(w) ? w.slice(0, -1) : w;
}

/**
 * A word's root, so a record word matches a query word as Postgres' english
 * search matches it: lower case, a possessive dropped, plurals, -ed and -ing
 * folded (a doubled consonant undone), -eed to -ee, a final e dropped.
 * "Pricing", "prices" and "priced" are "pric"; "running" and "runs" are
 * "run"; "agreed", "agreeing" and "agree" are "agre". Snowball's later steps
 * (-ation, -ness, -ly…) are not copied: those forms stay apart here.
 */
export function wordRoot(word: string): string {
	let w = wordKey(word).replace(/^'+|'+$/g, "").replace(/'s$/u, "");
	if (w.length <= 2) return w;
	if (w.endsWith("sses")) w = w.slice(0, -2);
	else if (w.endsWith("ies")) w = w.length > 4 ? `${w.slice(0, -3)}y` : w.slice(0, -1);
	else if (w.endsWith("s") && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
	if (w.length >= 5 && w.endsWith("ing") && VOWEL.test(w.slice(0, -3))) w = undouble(w.slice(0, -3));
	else if (w.length >= 4 && w.endsWith("ed") && !w.endsWith("eed") && VOWEL.test(w.slice(0, -2))) w = undouble(w.slice(0, -2));
	if (w.length > 4 && w.endsWith("eed")) w = w.slice(0, -1);
	if (w.length >= 3 && w.endsWith("e")) w = w.slice(0, -1);
	return w;
}

/**
 * The spellings of a query word a record may hold with the same root: the
 * word, its singular, plural, -ed and -ing forms. What a BM25 query asks for,
 * since the store matches words as written.
 */
export function wordForms(token: string): string[] {
	const t = token.toLowerCase();
	const root = wordRoot(t);
	const bases = new Set<string>([t, ...singularForms(t)]);
	for (const end of ["ing", "ed"]) {
		if (!t.endsWith(end) || t.length <= end.length + 2) continue;
		const b = t.slice(0, -end.length);
		bases.add(b);
		bases.add(`${b}e`);
		bases.add(undouble(b));
	}
	const out = new Set<string>();
	for (const b of bases) {
		if (b.length < 2) continue;
		const bare = b.endsWith("e") ? b.slice(0, -1) : b;
		out.add(b);
		out.add(`${b}s`);
		if (/(s|x|z|ch|sh)$/.test(b)) out.add(`${b}es`);
		if (/[^aeiou]y$/.test(b)) out.add(`${b.slice(0, -1)}ies`);
		out.add(`${bare}ing`);
		out.add(`${bare}ed`);
		if (b.endsWith("e")) out.add(`${b}d`);
		// A short word doubles its last consonant: stop, stopping, stopped.
		if (/^[^aeiou]*[aeiou][^aeiouwxy]$/.test(b)) {
			out.add(`${b}${b.slice(-1)}ing`);
			out.add(`${b}${b.slice(-1)}ed`);
		}
	}
	return [...out].filter((w) => wordRoot(w) === root);
}

/** The query as the transcript matcher checks it. */
interface QueryWords {
	/** The content words' roots, each once. */
	roots: string[];
	/** Every spelling of every content word, for BM25. */
	forms: string[];
	any: boolean;
}

function queryWords(parts: QueryParts, tokens: readonly string[]): QueryWords {
	return {
		roots: [...new Set(tokens.map(wordRoot))],
		forms: [...new Set(tokens.flatMap(wordForms))],
		any: parts.any,
	};
}

/**
 * A query as PostgreSQL reads it, the words a BM25 read asks the store for,
 * and the words a text must hold to match (`must`, null when the query
 * needs none the store keeps). Null when it holds no word (the rows match
 * nothing either). Throws RowsInstead when a word read cannot gather all it
 * matches (english-text.ts wordReadMisses: "-dog", "cat or -dog", "up-to").
 */
function textQuery(text: string, config: "english" | "simple"): { tsq: TsQuery; words: string[]; must: WordsFilter | null } | null {
	const tsq = websearchQuery(text, config);
	if (!tsq) return null;
	const words = websearchStoreWords(text, config);
	if (!words.length || wordReadMisses(tsq, text, config)) throw new RowsInstead("words a store read misses");
	return { tsq, words, must: websearchStoreFilter(text, config) };
}

/**
 * Words joined as one store word query. Throws RowsInstead past the store's
 * query length (lib/source/store/store/query.ts wordsFit, where the number
 * lives): those files read rows, counted as `rows: long query`, before the
 * store would answer the search as not searched.
 */
function storeQuery(words: readonly string[]): string {
	const text = words.join(" ");
	if (!wordsFit(text)) throw new RowsInstead("long query");
	return text;
}

/** The distinct words ts_headline put in **bold**, as find-similar counts them. */
function boldWords(snippet: string): Set<string> {
	return new Set([...snippet.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1].trim().toLowerCase()));
}

function clip(value: string, max: number): string {
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));

/** What search_moments reads of a moment: caption, setting, action, mood and camera, joined. */
function captionText(s: FrameSeen): string {
	return [s.caption, s.setting, s.action, s.mood, s.camera].filter((x): x is string => typeof x === "string" && x.trim() !== "").join(" ");
}

// ─── Reads ───────────────────────────────────────────────────────────────────

export interface TimeWindow {
	from: number | null;
	to: number | null;
}

/** Whether t0..t1 touches the window, as the SQL functions decide it (search.ts touches). */
function touches(t0: number, t1: number, window: TimeWindow): boolean {
	if (window.from !== null && Math.max(t0, t1) < window.from) return false;
	if (window.to !== null && t0 > window.to) return false;
	return true;
}

/** The store's overlap filter around the window (ms, whole file): a superset that `touches` narrows per hit. */
function timeQuery(window: TimeWindow): Pick<SearchQuery, "time"> {
	if (window.from === null && window.to === null) return {};
	return {
		time: {
			...(window.from !== null ? { t0: Math.floor(window.from * 1000) - 1 } : {}),
			...(window.to !== null ? { t1: Math.ceil(window.to * 1000) + 1 } : {}),
		},
	};
}

/** A read the store did not answer: this request reads rows. */
function answered(read: ReadNotes): void {
	if (read.notSearched?.includes(RECORDS_PASS)) throw new RowsInstead("store");
}

/** The rules records of these kinds are made from rows by, as the first readers ask (read.ts fileRecordsOf): records of other rules may hold other parts than the rows. */
const MADE_BY: Partial<Record<SourceRecord["kind"], string>> = { segment: SEGMENT_RULES, frame: FRAME_RULES };

/** Records of a shape and rules this code knows; the files of any other read rows. */
function known<K extends SourceRecord["kind"]>(r: SourceRecord, kind: K, odd: Set<string>): r is Extract<SourceRecord, { kind: K }> {
	if (r.kind !== kind) return false;
	const rules = MADE_BY[kind];
	if (r.shape !== RECORD_SHAPES[kind] || (rules !== undefined && r.rules !== rules)) {
		odd.add(r.file);
		return false;
	}
	return true;
}

interface Placed {
	address: ScopeAddress;
	/** Seconds on the address's clock. */
	t0: number;
}

function placed(scope: StoreScope, r: SourceRecord): Placed | null {
	const file = scope.files.get(r.file);
	const address = file ? addressAt(file, r.t0_ms) : null;
	return address ? { address, t0: (r.t0_ms - address.offsetMs) / 1000 } : null;
}

/**
 * A frame part's start and end in seconds on the address's clock, as its row
 * holds them: the part's exact seconds where the record keeps them (a time
 * that is not whole ms), else the frame's ms; the end at the start when none.
 */
function partSpan(at: Placed, part: { t_sec?: number; end_sec?: number; end_ms?: number }): { t0: number; t1: number } {
	const off = at.address.offsetMs / 1000;
	const t0 = typeof part.t_sec === "number" && Number.isFinite(part.t_sec) ? part.t_sec - off : at.t0;
	const end =
		typeof part.end_sec === "number" && Number.isFinite(part.end_sec)
			? part.end_sec - off
			: typeof part.end_ms === "number"
				? (part.end_ms - at.address.offsetMs) / 1000
				: t0;
	return { t0, t1: Math.max(t0, end) };
}

// ─── media_search ────────────────────────────────────────────────────────────

export interface RecordsSearchInput {
	store: SourceStore;
	scope: StoreScope;
	/** The files answered from records: whole, every address at offset 0. */
	files: readonly ScopeFile[];
	/** The query without intent words (search.ts contentQuery), for snippets. */
	text: string;
	parts: QueryParts;
	/** Content words (search.ts contentTokens). */
	tokens: readonly string[];
	window: TimeWindow;
	sources: ReadonlySet<MatchSource>;
	wantMoments: boolean;
}

/** A hit and the store key of the file it is in. */
export interface FileHit extends RawHit {
	file: string;
}

export interface RecordsSearchOutcome {
	hits: FileHit[];
	/** moments:false: files whose transcript has the words, best first. */
	spoken: Array<{ file: string; address: ScopeAddress; snippet: string }>;
	/** A cap was reached: more matched than were ranked. */
	capped: boolean;
	/** Files with a record of a shape this code does not know: they read rows. */
	odd: Set<string>;
	/**
	 * Why the objects and names of these files were not answered from records
	 * (`capped`: more frames hold a term than one read takes; `store`: the
	 * read was not answered; `label words`: a term the store's Glob would
	 * read otherwise; `long query`: more terms than one read takes), so they
	 * are read from rows; null when they were, or were not asked for. `hits`
	 * then holds none of them.
	 */
	tagsFromRows: string | null;
	/** Store queries sent. */
	queries: number;
}

interface PartOut {
	hits: FileHit[];
	capped: boolean;
	queries: number;
	spoken?: RecordsSearchOutcome["spoken"];
	/** The part did not answer: its files read rows for it, and why. */
	fromRows?: string;
}

const none: PartOut = { hits: [], capped: false, queries: 0 };

/**
 * The best `max` by rank, scored rank / best (as the rows' `rank / best`);
 * `capped` when more were found. With `scale`, each hit carries its rank and
 * scale (RawHit.ranked), so it can be scored again beside the rows'.
 */
function ranked<T extends { rank: number; hit: FileHit }>(
	found: T[],
	max: number,
	score: (rel: number, x: T) => number,
	scale?: (x: T) => number,
): { hits: FileHit[]; capped: boolean } {
	found.sort((a, b) => b.rank - a.rank || a.hit.t0 - b.hit.t0);
	const kept = found.slice(0, max);
	const best = Math.max(0, ...kept.map((x) => x.rank));
	return {
		hits: kept.map((x) => ({ ...x.hit, score: clamp01(score(best > 0 ? x.rank / best : 0.5, x)), ...(scale ? { ranked: { rank: x.rank, scale: scale(x) } } : {}) })),
		capped: found.length > max,
	};
}

/** Spoken words: the segments that hold them, per file the rows' spokenHits over the words those segments carry. */
async function spokenPart(input: RecordsSearchInput, q: QueryWords, odd: Set<string>): Promise<PartOut> {
	if (!input.tokens.length || !q.forms.length) return none;
	if (input.parts.excluded.length) throw new RowsInstead("excluded words");
	const read = await input.store.search(input.scope, {
		text: storeQuery(q.forms),
		kinds: ["segment"],
		files: input.files.map((f) => f.key),
		...timeQuery(input.window),
		limit: SEGMENT_ROWS,
	});
	answered(read);
	const byFile = new Map<string, { score: number; segments: Array<{ seg: SegmentRecord; score: number }> }>();
	for (const hit of read.items) {
		if (!known(hit.record, "segment", odd)) continue;
		const entry = byFile.get(hit.record.file) ?? { score: 0, segments: [] };
		entry.score += hit.score ?? 0;
		entry.segments.push({ seg: hit.record, score: hit.score ?? 0 });
		byFile.set(hit.record.file, entry);
	}
	const windowed = input.window.from !== null || input.window.to !== null;
	const hits: FileHit[] = [];
	const spoken: RecordsSearchOutcome["spoken"] = [];
	for (const [key, entry] of [...byFile].sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1))) {
		if (odd.has(key)) continue;
		const file = input.scope.files.get(key);
		const address = file ? addressAt(file, 0) : null;
		if (!file || !address) continue;
		const segments = entry.segments.sort((a, b) => a.seg.w0 - b.seg.w0 || a.seg.t0_ms - b.seg.t0_ms);
		const roots = new Set(segments.flatMap(({ seg }) => seg.words.map((w) => wordRoot(w[2]))));
		const has = (r: string) => roots.has(r);
		if (!(q.any ? q.roots.some(has) : q.roots.every(has))) continue;
		const best = [...segments].sort((a, b) => b.score - a.score)[0];
		const standIn = buildSnippet(best.seg.text, input.text);
		if (!input.wantMoments) {
			spoken.push({ file: key, address, snippet: standIn });
			continue;
		}
		const timed = (seg: SegmentRecord): TimedWord[] =>
			seg.words.map(([s, e, text]) => ({ text, start: (s - address.offsetMs) / 1000, end: (e - address.offsetMs) / 1000 }));
		// Segments next to each other in the transcript are one run of words: a phrase can cross their seam.
		const runs: TimedWord[][] = [];
		let prev: SegmentRecord | null = null;
		for (const { seg } of segments) {
			if (prev && prev.w1 === seg.w0 && runs.length) runs[runs.length - 1].push(...timed(seg));
			else runs.push(timed(seg));
			prev = seg;
		}
		let found = runs.flatMap((run) => spokenPhraseHits(run, input.parts));
		if (!found.length) found = wordWindows(runs.flat().sort((a, b) => a.start - b.start), [...input.tokens], input.parts.any);
		for (const hit of found) {
			if (!touches(hit.t0, hit.t1, input.window)) continue;
			hits.push({ file: key, provider: address.provider, fileId: address.fileId, t0: hit.t0, t1: hit.t1, source: "transcript", score: hit.score, snippet: hit.snippet });
		}
		// The file says it, but not where (as the rows stand a file in): at the start, unless a span was asked about.
		if (!found.length && !windowed) {
			hits.push({ file: key, provider: address.provider, fileId: address.fileId, t0: 0, t1: 0, source: "transcript", score: 0.45, snippet: standIn });
		}
	}
	return { hits, capped: read.more === true, queries: 1, spoken };
}

/**
 * Captions: the frames whose `text` holds the words, each holding one
 * spelling of every word the query needs, best BM25 first. A caption
 * matches, ranks and is cut as search_moments does it, over the same query
 * (`input.text`).
 */
async function captionPart(input: RecordsSearchInput, odd: Set<string>): Promise<PartOut> {
	const caption = textQuery(input.text, "english");
	if (!caption || !input.tokens.length) return none;
	const read = await input.store.search(input.scope, {
		text: storeQuery(caption.words),
		...(caption.must ? { textHas: caption.must } : {}),
		kinds: ["frame"],
		files: input.files.map((f) => f.key),
		...timeQuery(input.window),
		limit: FRAME_ROWS,
	});
	answered(read);
	const captions: Array<{ rank: number; hit: FileHit }> = [];
	for (const item of read.items) {
		const r = item.record;
		if (!known(r, "frame", odd)) continue;
		const at = placed(input.scope, r);
		if (!at) continue;
		for (const s of r.seen) {
			const text = captionText(s);
			if (!text) continue;
			const doc = tsDoc(text);
			if (!tsMatches(doc, caption.tsq)) continue;
			const span = partSpan(at, s);
			if (!touches(span.t0, span.t1, input.window)) continue;
			captions.push({
				rank: tsRankCd(doc, caption.tsq),
				hit: { file: r.file, provider: at.address.provider, fileId: at.address.fileId, ...span, source: "caption", score: 0, snippet: clip(tsHeadline(doc, caption.tsq), 300), stillUrl: s.still || null },
			});
		}
	}
	const top = ranked(
		captions,
		MOMENT_HITS,
		(rel) => rel,
		() => 1,
	);
	return { hits: top.hits, capped: top.capped || read.more === true, queries: 1 };
}

/**
 * On-screen text: the lines of the frames whose `screen` holds the words,
 * each frame holding one spelling of every word the query needs, best BM25
 * first; each line matched and ranked as search_text_regions does it, over
 * the same query (search.ts screenQuery) and its `simple` configuration.
 */
async function screenPart(input: RecordsSearchInput, odd: Set<string>): Promise<PartOut> {
	const query = textQuery(screenQuery(input.parts), "simple");
	if (!query || !input.tokens.length) return none;
	const read = await input.store.search(input.scope, {
		screen: storeQuery(query.words),
		...(query.must ? { screenHas: query.must } : {}),
		kinds: ["frame"],
		files: input.files.map((f) => f.key),
		...timeQuery(input.window),
		limit: SCREEN_ROWS,
	});
	answered(read);
	const found: Array<{ rank: number; confidence: number; hit: FileHit }> = [];
	for (const item of read.items) {
		const r = item.record;
		if (!known(r, "frame", odd)) continue;
		const at = placed(input.scope, r);
		if (!at) continue;
		for (const line of r.lines) {
			if (!line.text) continue;
			const doc = tsDoc(line.text, "simple");
			if (!tsMatches(doc, query.tsq)) continue;
			const span = partSpan(at, line);
			if (!touches(span.t0, span.t1, input.window)) continue;
			found.push({
				rank: tsRankCd(doc, query.tsq),
				confidence: typeof line.text_score === "number" && Number.isFinite(line.text_score) ? clamp01(line.text_score) : 1,
				hit: { file: r.file, provider: at.address.provider, fileId: at.address.fileId, ...span, source: "ocr", score: 0, snippet: `on screen: "${clip(line.text, 120)}"` },
			});
		}
	}
	const top = ranked(
		found,
		TEXT_HITS,
		(rel, x) => rel * (0.6 + 0.4 * x.confidence),
		(x) => 0.6 + 0.4 * x.confidence,
	);
	return { hits: top.hits, capped: top.capped || read.more === true, queries: 1 };
}

/**
 * COCO objects and named people, logos and products, as search.ts tagSource
 * has search_tags find them: its terms are the names' words and the objects'
 * labels together; an object whose label is a term and a name whose label
 * holds one (strpos) are its rows, best score first, then time, 1,000 kept;
 * of those an object counts for an object label and a name for a name's
 * word. Frames carry no score to rank by, so the read takes every frame
 * with a label holding a term and the cut is made here. When more frames
 * than one read takes hold one (`capped`), or the read is not answered
 * (`store`), the cut cannot be made: `fromRows` says so, and search.ts reads
 * these files' tags from rows.
 */
async function tagsPart(input: RecordsSearchInput, odd: Set<string>): Promise<PartOut> {
	const objectLabels = new Set(input.sources.has("object") ? cocoTermsFor([...input.tokens]) : []);
	// A name holds the word or its singular ("shoes" finds "Nike shoe").
	const entityTerms = input.sources.has("entity") ? [...new Set(input.tokens.flatMap((t) => singularForms(t).filter((form) => form === t || form.length >= 3)))] : [];
	// search_tags' terms: lower case, trimmed, each once.
	const terms = [...new Set([...entityTerms, ...objectLabels].map((t) => t.trim().toLowerCase()).filter(Boolean))];
	if (!terms.length) return none;
	if (terms.some((t) => GLOB_CHAR.test(t))) return { ...none, fromRows: "label words" };
	// As many terms as a word query takes (lib/source/store/store/query.ts planSearch `long`); past that, rows.
	if (!wordsFit(terms.join(" "))) return { ...none, fromRows: "long query" };
	const read = await input.store.search(input.scope, {
		labelsHolding: terms,
		kinds: ["frame"],
		files: input.files.map((f) => f.key),
		...timeQuery(input.window),
		limit: TAG_FRAMES,
	});
	if (read.notSearched?.includes(RECORDS_PASS)) return { ...none, queries: 1, fromRows: "store" };
	if (read.more === true) return { ...none, queries: 1, fromRows: "capped" };
	const asked = new Set(terms);
	const found: Array<{ score: number; t0: number; hit: FileHit | null }> = [];
	for (const item of read.items) {
		const r = item.record;
		if (!known(r, "frame", odd)) continue;
		const at = placed(input.scope, r);
		if (!at) continue;
		const base = { file: r.file, provider: at.address.provider, fileId: at.address.fileId };
		for (const o of r.objects) {
			// The label as stored is a term.
			if (!asked.has(o.label)) continue;
			const { t0 } = partSpan(at, { t_sec: o.t_sec });
			if (!touches(t0, t0, input.window)) continue;
			const kept = objectLabels.has(normalizeCocoLabel(o.label));
			found.push({ score: o.score, t0, hit: kept ? { ...base, t0, t1: t0, source: "object", score: clamp01(o.score), snippet: `object: ${o.label}` } : null });
		}
		for (const n of r.named) {
			const lower = n.label.toLowerCase();
			if (!terms.some((t) => lower.includes(t))) continue;
			const { t0 } = partSpan(at, { t_sec: n.t_sec });
			if (!touches(t0, t0, input.window)) continue;
			// A COCO word (asked for the objects) inside a name is not a match.
			const kept = entityTerms.some((t) => lower.includes(t));
			found.push({ score: n.score, t0, hit: kept ? { ...base, t0, t1: t0, source: "entity", score: clamp01(n.score), snippet: `${n.kind || "entity"}: ${n.label}` } : null });
		}
	}
	// search_tags' order and cap over objects and names together, a tag tagSource leaves out holding its place.
	found.sort((a, b) => b.score - a.score || a.t0 - b.t0);
	return { hits: found.slice(0, TAG_HITS).flatMap((x) => (x.hit ? [x.hit] : [])), capped: found.length > TAG_HITS, queries: 1 };
}

/**
 * The text matchers over the current files' records. Throws RowsInstead (or
 * the store's error) when the records cannot answer this request: the caller
 * then reads those files from rows. Objects and names the records cannot cut
 * as search_tags does are not thrown for: `tagsFromRows` says why, and the
 * caller reads only those from rows.
 */
export async function searchRecords(input: RecordsSearchInput): Promise<RecordsSearchOutcome> {
	const odd = new Set<string>();
	const q = queryWords(input.parts, input.tokens);
	const want = (s: MatchSource) => input.sources.has(s);
	const [spoken, captions, screen, tags] = await Promise.all([
		want("transcript") ? spokenPart(input, q, odd) : none,
		input.wantMoments && want("caption") ? captionPart(input, odd) : none,
		input.wantMoments && want("ocr") ? screenPart(input, odd) : none,
		input.wantMoments && (want("object") || want("entity")) ? tagsPart(input, odd) : none,
	]);
	const hits = [...spoken.hits, ...captions.hits, ...screen.hits, ...tags.hits].filter((h) => !odd.has(h.file));
	return {
		hits,
		spoken: (spoken.spoken ?? []).filter((s) => !odd.has(s.file)),
		capped: spoken.capped || captions.capped || screen.capped || tags.capped,
		odd,
		tagsFromRows: tags.fromRows ?? null,
		queries: spoken.queries + captions.queries + screen.queries + tags.queries,
	};
}

// ─── media_find_similar ──────────────────────────────────────────────────────

/** A file's own frames, by time: what find-similar reads its labels and caption words from. Throws RowsInstead when they cannot answer. */
export async function ownFrames(store: SourceStore, scope: StoreScope, file: ScopeFile): Promise<FrameRecord[]> {
	const read = await store.fileRecords(file.key, { scope, kinds: ["frame"] });
	answered(read);
	if ((read.dropped ?? 0) > 0) throw new RowsInstead("unreached");
	const odd = new Set<string>();
	const frames = read.items.filter((r): r is FrameRecord => known(r, "frame", odd));
	if (odd.size) throw new RowsInstead("shape");
	return frames.sort((a, b) => a.t0_ms - b.t0_ms);
}

/** The frames' objects and names as the rows find-similar reads (source_object_tags, source_entity_tags), seconds on the file's clock. */
export function labelRowsOfFrames(frames: readonly FrameRecord[]): {
	objects: Array<{ label: string; t_sec: number; score: number }>;
	entities: Array<{ label: string; kind: string; t_sec: number; score: number }>;
} {
	const objects: Array<{ label: string; t_sec: number; score: number }> = [];
	const entities: Array<{ label: string; kind: string; t_sec: number; score: number }> = [];
	for (const f of frames) {
		const t = f.t0_ms / 1000;
		for (const o of f.objects) objects.push({ label: o.label, t_sec: o.t_sec ?? t, score: o.score });
		for (const n of f.named) entities.push({ label: n.label, kind: n.kind, t_sec: n.t_sec ?? t, score: n.score });
	}
	return { objects, entities };
}

/** The frames' moments as the rows find-similar reads them (source_moments: t_sec, t_end_sec, caption, setting, action), by time. */
export function captionRowsOfFrames(frames: readonly FrameRecord[]): Array<{ t_sec: number; t_end_sec: number | null; caption: string | null; setting: string | null; action: string | null }> {
	return frames.flatMap((f) =>
		f.seen.map((s) => ({
			t_sec: s.t_sec ?? f.t0_ms / 1000,
			t_end_sec: s.end_sec ?? (typeof s.end_ms === "number" ? s.end_ms / 1000 : null),
			caption: s.caption ?? null,
			setting: s.setting ?? null,
			action: s.action ?? null,
		})),
	);
}

export interface SimilarRecordsOut {
	hits: FileHit[];
	capped: boolean;
	odd: Set<string>;
	queries: number;
}

/**
 * Other files' objects and names with this file's labels (the rows'
 * search_tags over them): objects by label, names that hold the label
 * (BM25 over the frames' text, then a substring check).
 */
export async function similarLabelRecords(input: {
	store: SourceStore;
	scope: StoreScope;
	files: readonly ScopeFile[];
	objectLabels: readonly string[];
	entityLabels: readonly string[];
}): Promise<SimilarRecordsOut> {
	const odd = new Set<string>();
	const files = input.files.map((f) => f.key);
	if (!files.length) return { hits: [], capped: false, odd, queries: 0 };
	const objectSet = new Set(input.objectLabels);
	const [objects, names] = await Promise.all([
		input.objectLabels.length ? input.store.search(input.scope, { labels: input.objectLabels, kinds: ["frame"], files, limit: LABEL_ROWS }) : null,
		input.entityLabels.length ? input.store.search(input.scope, { text: storeQuery(input.entityLabels), kinds: ["frame"], files, limit: LABEL_ROWS }) : null,
	]);
	const hits: FileHit[] = [];
	if (objects) {
		answered(objects);
		for (const item of objects.items) {
			const r = item.record;
			if (!known(r, "frame", odd)) continue;
			const at = placed(input.scope, r);
			if (!at) continue;
			for (const o of r.objects) {
				if (!objectSet.has(normalizeCocoLabel(o.label))) continue;
				const { t0 } = partSpan(at, { t_sec: o.t_sec });
				hits.push({ file: r.file, provider: at.address.provider, fileId: at.address.fileId, t0, t1: t0, source: "object", score: clamp01(o.score), snippet: `also has: ${o.label}` });
			}
		}
	}
	if (names) {
		answered(names);
		for (const item of names.items) {
			const r = item.record;
			if (!known(r, "frame", odd)) continue;
			const at = placed(input.scope, r);
			if (!at) continue;
			for (const n of r.named) {
				const lower = n.label.toLowerCase();
				if (!input.entityLabels.some((e) => lower.includes(e))) continue;
				const { t0 } = partSpan(at, { t_sec: n.t_sec });
				hits.push({ file: r.file, provider: at.address.provider, fileId: at.address.fileId, t0, t1: t0, source: "entity", score: clamp01(n.score), snippet: `same ${n.kind || "entity"}: ${n.label}` });
			}
		}
	}
	// search_tags' one cap over both, best score first.
	const sorted = hits.filter((h) => !odd.has(h.file)).sort((a, b) => b.score - a.score || a.t0 - b.t0);
	return {
		hits: sorted.slice(0, TAG_HITS),
		capped: sorted.length > TAG_HITS || objects?.more === true || names?.more === true,
		odd,
		queries: (objects ? 1 : 0) + (names ? 1 : 0),
	};
}

/**
 * Other files' captions with this file's caption words (the rows'
 * search_moments of the words joined by `or`), matched, ranked and cut as
 * PostgreSQL does it, each scored by the distinct words its headline bolds.
 */
export async function similarCaptionRecords(input: {
	store: SourceStore;
	scope: StoreScope;
	files: readonly ScopeFile[];
	terms: readonly string[];
}): Promise<SimilarRecordsOut> {
	const odd = new Set<string>();
	const files = input.files.map((f) => f.key);
	const query = files.length && input.terms.length ? textQuery(input.terms.join(" or "), "english") : null;
	if (!query) return { hits: [], capped: false, odd, queries: 0 };
	const read = await input.store.search(input.scope, { text: storeQuery(query.words), kinds: ["frame"], files, limit: FRAME_ROWS });
	answered(read);
	const per = Math.min(input.terms.length, 4);
	const found: Array<{ rank: number; hit: FileHit }> = [];
	for (const item of read.items) {
		const r = item.record;
		if (!known(r, "frame", odd)) continue;
		const at = placed(input.scope, r);
		if (!at) continue;
		for (const s of r.seen) {
			const text = captionText(s);
			if (!text) continue;
			const doc = tsDoc(text);
			if (!tsMatches(doc, query.tsq)) continue;
			const span = partSpan(at, s);
			const snippet = tsHeadline(doc, query.tsq);
			found.push({
				rank: tsRankCd(doc, query.tsq),
				hit: { file: r.file, provider: at.address.provider, fileId: at.address.fileId, ...span, source: "caption", score: clamp01(boldWords(snippet).size / per), snippet, stillUrl: s.still || null },
			});
		}
	}
	// search_moments keeps its best 400 by rank; each hit keeps its own score (words matched).
	const top = ranked(found, MOMENT_HITS, (_rel, x) => x.hit.score);
	return { hits: top.hits.filter((h) => !odd.has(h.file)), capped: top.capped || read.more === true, odd, queries: 1 };
}

// ─── The shadow's answer ─────────────────────────────────────────────────────

/** Fused moments as the baselines compare them (scripts/store-baselines/rows-reader.ts momentHits): integer ms, sources joined. */
export function momentsAnswer(reader: "search" | "similar", moments: readonly MomentHit[]): Answer {
	return hitsAnswer(
		reader,
		moments.map((m) => ({ file: fileOf(m.provider, m.fileId), t0: ms(m.t0), t1: ms(m.t1), label: m.matchedOn.join("+"), score: Math.round(m.score * 1000) / 1000 })),
	);
}
