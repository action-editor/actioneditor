/**
 * The reads both stores run, as data: turbopuffer's `filters` and `rank_by`
 * (https://turbopuffer.com/docs/query; read 2026-11-16), built once from a
 * SearchQuery and a scope. turbopuffer runs them; the bundle evaluates the
 * same filter on the same rows (`rowHolds`) and the same ranking
 * (text.ts), so both stores answer from one plan. Also the content digest a
 * write compares, and how answers from several queries merge. Pure.
 */

import { TEXT_SCHEMA } from "../records/namespaces";
import { filesIn } from "./scope";
import { ftsTokens } from "./text";
import type { ScopeFile, ScopeRange, SearchQuery, StoreScope, WordsFilter } from "./types";

type Row = Record<string, unknown>;
/** A turbopuffer filter: `[attribute, op, value]`, `["And" | "Or", [...]]` or `["Not", filter]`. */
export type Filter = readonly unknown[];

export const DEFAULT_LIMIT = 20;
/** Rows one query returns at most (the store's limit). */
export const MAX_ROWS = 10_000;

/** Every attribute of a text row, as a read asks for them (`include_attributes`). */
export const TEXT_ROW_ATTRIBUTES: readonly string[] = Object.keys(TEXT_SCHEMA);

/** The attribute a written row carries its content digest in. */
export const DIGEST = "digest";

export function clampLimit(raw: unknown, fallback = DEFAULT_LIMIT): number {
	const n = Math.floor(Number(raw));
	return Number.isFinite(n) && n > 0 ? Math.min(MAX_ROWS, n) : fallback;
}

const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

export function allOf(parts: readonly Filter[]): Filter | undefined {
	if (!parts.length) return undefined;
	return parts.length === 1 ? parts[0] : ["And", [...parts]];
}

function anyOf(parts: readonly Filter[]): Filter {
	return parts.length === 1 ? parts[0] : ["Or", [...parts]];
}

/**
 * Records overlapping [t0, t1): starting before t1, and ending after t0 or
 * starting at or after it (a record of no length at t0 counts).
 */
export function overlapFilter(t0?: number, t1?: number): Filter | null {
	const parts: Filter[] = [];
	if (finite(t1)) parts.push(["t0_ms", "Lt", Math.round(t1)]);
	if (finite(t0)) parts.push(["Or", [["t1_ms", "Gt", Math.round(t0)], ["t0_ms", "Gte", Math.round(t0)]]]);
	return allOf(parts) ?? null;
}

/** A record wholly inside one of the stretches. */
function rangesFilter(ranges: readonly ScopeRange[]): Filter {
	return anyOf(ranges.map((r): Filter => (r.to === null ? ["t0_ms", "Gte", r.from] : ["And", [["t0_ms", "Gte", r.from], ["t1_ms", "Lte", r.to]]])));
}

/** Which files: whole files in one `In`, each file read only in parts with its stretches. */
export function filesFilter(files: ReadonlyArray<Pick<ScopeFile, "key" | "ranges">>): Filter {
	const whole = files.filter((f) => !f.ranges).map((f) => f.key);
	const clauses: Filter[] = [];
	if (whole.length) clauses.push(whole.length === 1 ? ["file", "Eq", whole[0]] : ["file", "In", whole]);
	for (const f of files) if (f.ranges) clauses.push(["And", [["file", "Eq", f.key], rangesFilter(f.ranges)]]);
	return anyOf(clauses);
}

/** What a Glob pattern may read as other than itself (braces too, where a glob reads them as a choice); a label term never holds one (SearchQuery.labelsHolding). */
const GLOB_CHAR = /[*?[\]\\{}]/;

/**
 * Words a full-text attribute must hold, as the store's filter: each word
 * group a ContainsAnyToken ("Matches documents that contain any of the
 * tokens present in the filter input string", on a full-text attribute;
 * https://turbopuffer.com/docs/query, read 2026-11-17), under And and Or.
 * Throws on an empty list, which no caller sends.
 */
export function wordsFilter(attr: "text" | "screen", f: WordsFilter): Filter {
	if ("any" in f) {
		if (!f.any.length) throw new Error("a word filter with no words");
		return [attr, "ContainsAnyToken", f.any.join(" ")];
	}
	const parts = "all" in f ? f.all : f.either;
	if (!parts.length) throw new Error("a word filter with no parts");
	const built = parts.map((p) => wordsFilter(attr, p));
	return built.length === 1 ? built[0] : ["all" in f ? "And" : "Or", built];
}

/** Whether every word group of a filter fits the store's query length (wordsFit), as a ContainsAnyToken sends it. */
function wordsFilterFits(f: WordsFilter | undefined): boolean {
	if (!f) return true;
	if ("any" in f) return wordsFit(f.any.join(" "));
	return ("all" in f ? f.all : f.either).every(wordsFilterFits);
}

/** The conditions of a query that are not about which files. */
export function recordFilters(q: Pick<SearchQuery, "kinds" | "sub" | "labels" | "labelsHolding" | "signposts" | "time" | "textHas" | "screenHas">): Filter[] {
	const out: Filter[] = [];
	const one = (attr: string, values: readonly string[]): Filter => (values.length === 1 ? [attr, "Eq", values[0]] : [attr, "In", [...values]]);
	if (q.kinds?.length) out.push(one("kind", [...new Set(q.kinds)]));
	if (q.sub?.length) out.push(one("sub", [...new Set(q.sub)]));
	if (q.labels?.length) out.push(["labels", "ContainsAny", [...new Set(q.labels.map((l) => l.trim().toLowerCase()).filter(Boolean))]]);
	if (q.labelsHolding?.length) {
		// A label holding the term anywhere: Glob, a "Unix-style glob match against `string` or `[]string` attribute
		// values", which needs the glob schema attribute, or filterable for backwards compatibility (`labels` is
		// filterable; https://turbopuffer.com/docs/query, read 2026-11-17). The docs do not say that one value of a list
		// matching is enough; rowHolds and the test stand-in read it so. With no term left, as `labels` above: nothing matches.
		const terms = [...new Set(q.labelsHolding.map((l) => l.trim().toLowerCase()).filter(Boolean))];
		for (const t of terms) if (GLOB_CHAR.test(t)) throw new Error(`a label term holds a glob character: ${t}`);
		out.push(terms.length ? anyOf(terms.map((t): Filter => ["labels", "Glob", `*${t}*`])) : ["labels", "ContainsAny", []]);
	}
	if (q.signposts?.length) out.push(["keys", "ContainsAny", [...new Set(q.signposts)]]);
	if (q.textHas) out.push(wordsFilter("text", q.textHas));
	if (q.screenHas) out.push(wordsFilter("screen", q.screenHas));
	const time = overlapFilter(q.time?.t0, q.time?.t1);
	if (time) out.push(time);
	return out;
}

/**
 * The longest word query the store takes, in UTF-8 bytes
 * (https://turbopuffer.com/docs/limits: "Max full-text query length" 8,192,
 * read 2026-11-17). The one place the number lives: planSearch marks a
 * search whose words, or one of whose word filters (`textHas`, `screenHas`),
 * pass it (`long`), and one whose label terms (`labelsHolding`) together pass
 * it, which keeps the Glob filter as bounded as a word query; both stores
 * answer that search as not searched without sending it, and
 * lib/media/search/records.ts reads rows for such words before it asks.
 */
export const STORE_WORDS_BYTES = 8_192;

/** Whether one word query string fits the store: at most STORE_WORDS_BYTES in UTF-8 once trimmed, as wordsRank sends it. */
export function wordsFit(words: string | null | undefined): boolean {
	return new TextEncoder().encode((words ?? "").trim()).length <= STORE_WORDS_BYTES;
}

/** Why a search of words that do not fit was not run: the reason a read's notes carry. */
export const LONG_WORDS = "the words are longer than the store takes";

/** BM25 over `text`, `screen` or both (summed, https://turbopuffer.com/docs/fts); null for a listing. */
export function wordsRank(q: Pick<SearchQuery, "text" | "screen">): unknown[] | null {
	const text = q.text?.trim() ?? "";
	const screen = q.screen?.trim() ?? "";
	if (text && screen) return ["Sum", [["text", "BM25", text], ["screen", "BM25", screen]]];
	if (text) return ["text", "BM25", text];
	if (screen) return ["screen", "BM25", screen];
	return null;
}

export interface SearchPlan {
	/** The scope's files the search reads, after `files` and `within` narrowed them. */
	files: ScopeFile[];
	/** The conditions beside which files. */
	conditions: Filter[];
	rank: unknown[] | null;
	limit: number;
	/** Files and stretches asked for outside the scope: left out, counted. */
	dropped: number;
	/** Words were asked and none is a word the index keeps: nothing can match. */
	noWords: boolean;
	/**
	 * The words of `text` or `screen`, a word group of `textHas` or `screenHas`, or the terms of `labelsHolding`
	 * (one Glob each, joined by spaces), do not fit the store (wordsFit): the search is not run, and the read says so.
	 */
	long: boolean;
}

export function planSearch(scope: StoreScope, q: SearchQuery): SearchPlan {
	const narrowed = filesIn(scope, q.files);
	let files = narrowed.files;
	let dropped = narrowed.dropped;
	const conditions = recordFilters(q);
	if (q.within) {
		const allowed = new Set(files.map((f) => f.key));
		const clauses: Filter[] = [];
		const used = new Set<string>();
		for (const w of q.within) {
			if (!allowed.has(w.file)) {
				dropped += 1;
				continue;
			}
			used.add(w.file);
			clauses.push(["And", [["file", "Eq", w.file], overlapFilter(w.t0, w.t1) ?? ["t0_ms", "Gte", 0]]]);
		}
		files = files.filter((f) => used.has(f.key));
		if (clauses.length) conditions.push(anyOf(clauses));
	}
	const asked = `${q.text ?? ""} ${q.screen ?? ""}`.trim();
	return {
		files,
		conditions,
		rank: wordsRank(q),
		limit: clampLimit(q.limit),
		dropped,
		noWords: asked.length > 0 && ftsTokens(asked).length === 0,
		long: !wordsFit(q.text) || !wordsFit(q.screen) || !wordsFilterFits(q.textHas) || !wordsFilterFits(q.screenHas) || !wordsFit(q.labelsHolding?.join(" ")),
	};
}

/** The filter of a read over these files with these conditions. */
export function readFilter(files: ReadonlyArray<Pick<ScopeFile, "key" | "ranges">>, conditions: readonly Filter[]): Filter {
	return allOf([filesFilter(files), ...conditions]) as Filter;
}

// ─── evaluating a filter (the bundle) ───────────────────────────────────────

const isNull = (v: unknown) => v === undefined || v === null;

function compare(x: unknown, v: unknown): number | null {
	if (typeof x === "number" && typeof v === "number") return x - v;
	if (typeof x === "string" && typeof v === "string") return x < v ? -1 : x > v ? 1 : 0;
	return null;
}

/** Memos a read fills as it goes, emptied past this many patterns or filter strings. */
const MEMO_MAX = 1000;
const globs = new Map<string, RegExp>();
const filterWords = new Map<string, string[]>();

/** A Glob pattern as one test of a whole string: `*` any run of characters, `?` one, every other character as written. Throws on a pattern with a class or an escape, which this code never sends. */
function globTest(pattern: string): RegExp {
	let re = globs.get(pattern);
	if (re) return re;
	if (/[[\]\\]/.test(pattern)) throw new Error(`the glob ${pattern} is not read here`);
	const body = Array.from(pattern, (ch) => (ch === "*" ? "[\\s\\S]*" : ch === "?" ? "[\\s\\S]" : ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"))).join("");
	re = new RegExp(`^${body}$`, "u");
	if (globs.size >= MEMO_MAX) globs.clear();
	globs.set(pattern, re);
	return re;
}

/** The words of a ContainsAnyToken's input, as the attribute's tokenizer splits it (text.ts). */
function inputWords(input: string): string[] {
	let words = filterWords.get(input);
	if (words) return words;
	words = ftsTokens(input);
	if (filterWords.size >= MEMO_MAX) filterWords.clear();
	filterWords.set(input, words);
	return words;
}

/** The words a row's full-text attribute holds (text.ts ftsTokens; none when it is not text), read once per row object (a store replaces a row, never changes it). */
const heldWords = new WeakMap<object, Map<string, ReadonlySet<string>>>();
function wordsHeld(row: Row, attr: string): ReadonlySet<string> {
	let byAttr = heldWords.get(row);
	if (!byAttr) {
		byAttr = new Map();
		heldWords.set(row, byAttr);
	}
	let words = byAttr.get(attr);
	if (!words) {
		const v = row[attr];
		words = new Set(typeof v === "string" ? ftsTokens(v) : []);
		byAttr.set(attr, words);
	}
	return words;
}

/** Whether a row passes a filter, as the store reads it. Throws on an operator this code never sends. */
export function rowHolds(row: Row, filter: Filter | undefined | null): boolean {
	if (!filter) return true;
	const [a, op, v] = filter as [unknown, unknown, unknown];
	if (a === "And") return (op as Filter[]).every((f) => rowHolds(row, f));
	if (a === "Or") return (op as Filter[]).some((f) => rowHolds(row, f));
	if (a === "Not") return !rowHolds(row, op as Filter);
	const x = row[String(a)];
	switch (op) {
		case "Eq":
			return v === null ? isNull(x) : x === v;
		case "NotEq":
			return v === null ? !isNull(x) : x !== v;
		case "In":
			return Array.isArray(v) && v.includes(x);
		case "NotIn":
			return Array.isArray(v) && !v.includes(x);
		case "Lt":
		case "Lte":
		case "Gt":
		case "Gte": {
			const c = compare(x, v);
			if (c === null) return false;
			return op === "Lt" ? c < 0 : op === "Lte" ? c <= 0 : op === "Gt" ? c > 0 : c >= 0;
		}
		case "Contains":
			return Array.isArray(x) && x.includes(v);
		case "ContainsAny":
			return Array.isArray(x) && Array.isArray(v) && v.some((y) => x.includes(y));
		case "Glob": {
			// On a list, one value that matches is enough.
			const test = globTest(String(v));
			return Array.isArray(x) ? x.some((e) => typeof e === "string" && test.test(e)) : typeof x === "string" && test.test(x);
		}
		case "ContainsAnyToken": {
			const held = wordsHeld(row, String(a));
			return inputWords(String(v)).some((w) => held.has(w));
		}
		default:
			throw new Error(`the filter operator ${String(op)} is not read here`);
	}
}

// ─── merging the answers of several queries ─────────────────────────────────

/** How merged rows are ordered: by BM25 score (`$dist`, higher first), by vector distance (`$dist`, lower first), or by id. */
export type RowOrder = "score" | "distance" | "id";

/** The order, ties by id. */
export function rowOrder(order: RowOrder): (a: Row, b: Row) => number {
	const byId = (a: Row, b: Row) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
	if (order === "id") return byId;
	const sign = order === "score" ? -1 : 1;
	return (a, b) => sign * (Number(a.$dist ?? 0) - Number(b.$dist ?? 0)) || byId(a, b);
}

/**
 * The rows of several queries (one per group of files) as one answer: each
 * id once, in order, cut to `limit`. Each query asked for `limit + 1` rows,
 * so `more` is true only when more did match.
 */
export function mergeRows<T extends Row>(answers: readonly T[][], order: RowOrder, limit: number): { rows: T[]; more: boolean } {
	const byId = new Map<string, T>();
	for (const rows of answers) for (const r of rows) if (!byId.has(String(r.id))) byId.set(String(r.id), r);
	const rows = [...byId.values()].sort(rowOrder(order));
	return { rows: rows.slice(0, limit), more: rows.length > limit };
}

// ─── content digest ─────────────────────────────────────────────────────────

/** JSON with object keys in order, so equal content is equal text whatever order it was built in. */
export function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
	if (value && typeof value === "object") {
		const o = value as Row;
		const keys = Object.keys(o)
			.filter((k) => o[k] !== undefined)
			.sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** 64 bits of a text as 16 hex: two 32-bit multiply-xor lanes (cyrb53's mixing, both lanes kept). */
export function hash64(text: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

/**
 * A row's content digest: the row without its digest, its `body` read as
 * the value it holds, keys in order. A write whose digest equals the stored
 * one changes nothing, so it can be skipped.
 */
export function rowDigest(row: Row): string {
	const rest: Row = {};
	for (const [k, v] of Object.entries(row)) if (k !== DIGEST) rest[k] = v;
	if (typeof rest.body === "string") {
		try {
			rest.body = JSON.parse(rest.body);
		} catch {
			// A body that is not JSON is compared as written.
		}
	}
	return hash64(canonicalJson(rest));
}

/** The row with its digest added. */
export function withDigest<T extends Row>(row: T): T & { digest: string } {
	return { ...row, [DIGEST]: rowDigest(row) } as T & { digest: string };
}
