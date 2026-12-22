/**
 * Where the search shadow's records answer parts from the rows answer, query by query (plan D5,
 * reader "search": lib/media/search/search.ts shadowSearch over lib/media/search/records.ts and
 * lib/source/store/reach-read.ts).
 *
 *   pnpm exec tsx scripts/search-shadow-diff.cts --user <uuid> --query "<text>" [--query "<text>" …]
 *       [--limit N] [--json <out file>]
 *
 * Each query is one request through the app's own mediaSearch with the search shadow on (in this
 * process only: SOURCE_STORE_READ_SHADOW=search, search out of SOURCE_STORE_READ), as production
 * runs it: the rows answer, then the shadow (currentFiles, searchRecords, changedSince,
 * withoutFiles, cutJointly, rescoreRanks, fuseHits, shadowReport). Nothing of either answer is
 * rebuilt here. The script listens to both fusions (fuse.ts fuseHits), to the shadow's cut of both
 * halves' hits by the rows functions' caps (fuse.ts cutJointly over search.ts ROW_CUTS: which hits
 * it left out), to its scoring of captions and on-screen lines against one best (fuse.ts
 * rescoreRanks, whose copies it traces back to the hits they were made from) and to the
 * comparison (baselines/compare.ts compareAnswer, which
 * shadowReport hands both answers): their exports are swapped in Node's module cache before
 * search.ts and reach-read.ts load and bind them, and a probe proves it at the start. search.ts
 * imports reach-read.ts and records.ts at each call, and such an import is handed their exports as
 * they were when first loaded, so those calls cannot be wrapped: which files the shadow kept is
 * read from its fusion's input (the rows' hit objects it took out, the records' it added; the
 * rows' objects and names stay when the records could not cut them, counted `shadow: tags from
 * rows`), and its current files are read again after the request with the same currentFiles.
 * It also listens to every store read and database function of the request, and prints:
 *   - the shadow's line as production logs it, its verdict and metrics (reach-read.ts
 *     shadowVerdict), compareAnswer's own list of the rows' top 10 with each one's place in the
 *     records answer, and the counts the request added (storeReachCounts);
 *   - the files answered from records, and why the others were not;
 *   - hits by matcher: in the rows answer, swapped out by the shadow, added from records, left out
 *     by the joint cut (either half's), and in the answer it compared; each store read of the
 *     records half (rows read against its limit,
 *     whether more matched, how many files they came from, BM25 or id order) and each database
 *     function of the rows half (rows against its limit, files, kinds);
 *   - the top files and moments of both answers side by side; the files and moments only in
 *     rows (by matchedOn), only in records, and in both with their rank on each side.
 * --limit N (default 10): lines per list. --json: everything, in full.
 *
 * Read-only, and only against production's store:
 *   - refuses unless the store key's organization is production's (store-baselines/org-guard.ts).
 *     .env.local only fills what the environment leaves unset: pass production's
 *     TURBOPUFFER_API_KEY in the environment;
 *   - every request this process sends goes through one guard: database table reads (GET, HEAD),
 *     the database functions a search reads with (READ_FUNCTIONS; source_file_ids only with
 *     p_create false), store queries, and the store's namespace listing for the organization
 *     check. Anything else is refused before it is sent and named in the output. Each request has
 *     a REQUEST_MS deadline. Nothing reads information_schema or a pg_ catalog;
 *   - the store handed to the shadow refuses every write; My Files is read from our own index
 *     (provider_file_index) and never walked on HighLevel, since a walk rewrites the index. The
 *     output says how old the index is: production walks HighLevel when it is not trusted;
 *   - the looks-like pass (visual) is not run: its query vector is a CLIP embedding a box makes
 *     (an embed job, or a box's control route). It is not a records matcher, so a request that
 *     asks for it has the same visual hits in both answers; here both are without them;
 *   - writes nothing but the --json file, and never prints a key.
 */

import { writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { ReachableSet } from "../lib/media/search/reachable";
import type { MediaSearchDeps, QueryParts } from "../lib/media/search/search";
import type { MomentHit, RawHit } from "../lib/media/search/types";
import type { Answer, Hit } from "../lib/source/store/baselines/shapes";
import type { CurrentFiles, ReachDeps } from "../lib/source/store/reach-read";
import type { Read, SearchHit, SearchQuery, SourceStore, WordsFilter } from "../lib/source/store/store/types";
import { useAccountOf } from "./store-account";
import { checkOrganization } from "./store-baselines/org-guard";

type Env = Record<string, string | undefined>;
type FuseModule = typeof import("../lib/media/search/fuse");
type ReachReadModule = typeof import("../lib/source/store/reach-read");
type RecordsModule = typeof import("../lib/media/search/records");
type SearchModule = typeof import("../lib/media/search/search");
type CompareModule = typeof import("../lib/source/store/baselines/compare");
type ReachableModule = typeof import("../lib/media/search/reachable");
type IndexModule = typeof import("../lib/storage/provider-file-index");
type Names = ReadonlyMap<string, { name: string }>;

const ROOT = resolve(__dirname, "..");
const MODULE = {
	fuse: resolve(ROOT, "lib/media/search/fuse.ts"),
	reachRead: resolve(ROOT, "lib/source/store/reach-read.ts"),
	records: resolve(ROOT, "lib/media/search/records.ts"),
	search: resolve(ROOT, "lib/media/search/search.ts"),
	compare: resolve(ROOT, "lib/source/store/baselines/compare.ts"),
	reachable: resolve(ROOT, "lib/media/search/reachable.ts"),
};

/** One request's deadline: the database, the store, anything this process sends. */
export const REQUEST_MS = 30_000;
const DEFAULT_LIMIT = 10;
/** The database functions a search request reads with (the rows matchers and the store gate). Any other is refused. */
const READ_FUNCTIONS = new Set(["search_moments", "search_text_regions", "search_tags", "search_file_coverage", "source_file_part_spans", "source_file_ids"]);
const SHADOW_LINE = "[source-store] shadow search:";
/** reach-read.ts shadowReport's line: `<kept> of <scope> files from records; <metrics> (<verdict>)`. */
const SHADOW_META = /^\[source-store\] shadow search: (\d+) of (\d+) files from records;/;
const COUNTED_VERDICT = /^search shadow: (same|within floors|below floors)$/;
/** search.ts RECORD_SOURCES (not exported): the matchers the shadow answers from records for the files it keeps. */
const RECORD_SOURCES: ReadonlySet<string> = new Set(["transcript", "caption", "ocr", "object", "entity"]);
/** search.ts TAG_SOURCES (not exported): the matchers whose rows hits the shadow keeps when the records could not cut them. */
const TAG_SOURCES: ReadonlySet<string> = new Set(["object", "entity"]);
/** The count the shadow adds when it keeps the rows' objects and names (search.ts shadowSearch). */
const TAGS_FROM_ROWS = "search shadow: tags from rows";
const NOT_WHOLE = ["part", "offset", "aliases"];
const USAGE =
	'pnpm exec tsx scripts/search-shadow-diff.cts --user <uuid> --query "<text>" [--query "<text>" …] [--limit N] [--json <out file>]';
const VISUAL_SKIPPED =
	"visual (the looks-like pass) is not run: its query vector is a CLIP embedding made on a box (an embed job, or a box's control route). It is not a records matcher, so a request that asks for it keeps the same visual hits in both answers; here both answers are without them.";

// ─── Arguments ───────────────────────────────────────────────────────────────

export class ArgsError extends Error {}

export interface Args {
	user: string;
	queries: string[];
	limit: number;
	json: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(argv: readonly string[]): Args {
	const out: Args = { user: "", queries: [], limit: DEFAULT_LIMIT, json: null };
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (!["--user", "--query", "--limit", "--json"].includes(flag)) throw new ArgsError(`unknown argument ${flag}`);
		if (value === undefined || value.startsWith("--")) throw new ArgsError(`${flag} needs a value`);
		if (flag === "--user") out.user = value.trim();
		else if (flag === "--query") {
			if (!value.trim()) throw new ArgsError("--query needs text");
			out.queries.push(value.trim());
		} else if (flag === "--limit") {
			const n = Number(value);
			if (!Number.isInteger(n) || n < 1 || n > 200) throw new ArgsError("--limit takes a whole number from 1 to 200");
			out.limit = n;
		} else out.json = value;
	}
	if (!UUID.test(out.user)) throw new ArgsError("--user <uuid> is needed");
	if (!out.queries.length) throw new ArgsError('at least one --query "<text>" is needed');
	return out;
}

// ─── Small helpers ───────────────────────────────────────────────────────────

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);
const clip = (value: string, max: number): string => {
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
const pad = (value: string, width: number): string => (value.length >= width ? value.slice(0, width) : value + " ".repeat(width - value.length));
const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const listed = (record: Record<string, number>): string =>
	Object.entries(record)
		.filter(([, n]) => n > 0)
		.map(([k, n]) => `${k} ${n}`)
		.join(", ");
const total = (record: Record<string, number>): number => Object.values(record).reduce((s, n) => s + n, 0);

function parseJson(text: string | null): Record<string, unknown> | null {
	if (!text) return null;
	try {
		const value = JSON.parse(text) as unknown;
		return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

/** A file key (`provider::fileId`) as people read it: its name and the tail of its id. */
function fileLabel(key: string, names: Names): string {
	const at = key.indexOf("::");
	const provider = at >= 0 ? key.slice(0, at) : "";
	const fileId = at >= 0 ? key.slice(at + 2) : key;
	const tail = `…${fileId.slice(-8)}`;
	const name = names.get(key)?.name ?? "";
	return name && name !== fileId ? `${clip(name, 30)} (${tail})` : `${provider} ${tail}`;
}

// ─── Listening to the shadow ─────────────────────────────────────────────────

/** One read the records half sent to the store. */
export interface StoreReadNote {
	what: string;
	order: "BM25" | "id order";
	asked: string;
	/** The words each record had to hold beside the ranking (`textHas`, `screenHas`): `|` one of, `&` each of. */
	holding: string;
	files: number;
	limit: number;
	rows: number;
	more: boolean;
	filesHit: number;
	notSearched: string[];
	error: string | null;
	ms: number;
}

/** One database function the request called, as it answered. */
export interface RpcNote {
	fn: string;
	files: number | null;
	limit: number | null;
	rows: number | null;
	filesHit: number | null;
	kinds: Record<string, number>;
	error: string | null;
	ms: number;
}

/** Who is calling: the reply (rows), the shadow after it, this script's own probe, or nobody. */
type Phase = "idle" | "rows" | "shadow" | "probe";

interface FuseCall {
	phase: "rows" | "shadow";
	raw: RawHit[];
	out: MomentHit[];
}

/** What one request did, as heard. */
export interface Heard {
	/** fuse.ts fuseHits: the reply's fusion, then the shadow's (whose input holds the rows' hit objects it kept). */
	fuse: FuseCall[];
	/** fuse.ts cutJointly in the shadow: the hits it left out, as handed in (a rows hit is the rows answer's own object). */
	cutOut: Set<RawHit>;
	/** fuse.ts rescoreRanks in the shadow: each copy it made (a hit scored again), and the hit it was made from. */
	rescored: Map<RawHit, RawHit>;
	/** The answers the shadow handed compareAnswer (shadowReport → shadowVerdict). */
	compared: { rows: Answer; records: Answer } | null;
	reach: ReachableSet | null;
	store: StoreReadNote[];
	lines: string[];
}

const emptyHeard = (): Heard => ({ fuse: [], cutOut: new Set(), rescored: new Map(), compared: null, reach: null, store: [], lines: [] });

export interface Taps {
	heard: Heard;
	/** Listen to one request (what the last one left is cleared); `end` stops. */
	begin(): void;
	end(): void;
	/** reach-read's `after`: runs the shadow's work at once, as outside a request, and marks what it calls as the shadow's. */
	after(work: () => Promise<void>): Promise<void>;
	search: SearchModule;
	rr: ReachReadModule;
	records: RecordsModule;
	fuse: FuseModule;
	compare: CompareModule;
	reachable: ReachableModule;
}

/**
 * Load a module and put a copy of its exports, some of them wrapped, in its place in the cache. A
 * module that loads it afterwards binds the copy, so its calls reach the wrappers; an `import()`
 * of it is handed the exports as they were when it first loaded, so those calls do not.
 */
function tap<T extends object>(file: string, wrap: (real: T) => Partial<T>): T {
	const path = require.resolve(file);
	const real = require(path) as T;
	const cached = require.cache[path];
	if (!cached) throw new Error(`${file} is not in the module cache, so its calls cannot be heard`);
	cached.exports = Object.defineProperty({ ...real, ...wrap(real) }, "__esModule", { value: true });
	return real;
}

const loaded = (file: string): boolean => Boolean(require.cache[require.resolve(file)]);
const BINDERS = [MODULE.reachRead, MODULE.search];

/**
 * Wrap fuse.ts fuseHits and compare.ts compareAnswer before search.ts and reach-read.ts load and
 * bind them, then prove with a probe through reach-read's shadowVerdict that the comparison is
 * heard. What search.ts imports at each call (reach-read.ts, records.ts) is not wrapped (see tap).
 * Returns the real modules.
 */
export function installTaps(): Taps {
	for (const file of BINDERS) if (loaded(file)) throw new Error(`${relative(ROOT, file)} was loaded before the calls it makes could be heard`);
	const heard = emptyHeard();
	let phase: Phase = "idle";
	let probed = false;
	const compare = tap<CompareModule>(MODULE.compare, (real) => ({
		compareAnswer: (rows, records) => {
			if (phase === "probe") probed = true;
			if (phase === "shadow" && !heard.compared) heard.compared = { rows, records };
			return real.compareAnswer(rows, records);
		},
	}));
	const fuse = tap<FuseModule>(MODULE.fuse, (real) => ({
		fuseHits: (raw, opts = {}) => {
			const given = [...raw];
			const out = real.fuseHits(raw, opts);
			if (phase === "rows" || phase === "shadow") heard.fuse.push({ phase, raw: given, out });
			return out;
		},
		cutJointly: (hits, cuts) => {
			const out = real.cutJointly(hits, cuts);
			if (phase === "shadow" && out.left > 0) {
				const kept = new Set(out.hits);
				for (const h of hits) if (!kept.has(h)) heard.cutOut.add(h);
			}
			return out;
		},
		rescoreRanks: (hits) => {
			const out = real.rescoreRanks(hits);
			// Same length and order: a hit whose score changed is a copy of the one at its place.
			if (phase === "shadow") {
				for (let i = 0; i < out.length; i++) if (out[i] !== hits[i]) heard.rescored.set(out[i], heard.rescored.get(hits[i]) ?? hits[i]);
			}
			return out;
		},
	}));
	for (const file of BINDERS) if (loaded(file)) throw new Error(`loading compare.ts and fuse.ts loaded ${relative(ROOT, file)} too, before the calls it makes could be heard`);
	const rr = require(require.resolve(MODULE.reachRead)) as ReachReadModule;
	const records = require(require.resolve(MODULE.records)) as RecordsModule;
	const search = require(require.resolve(MODULE.search)) as SearchModule;
	const reachable = require(require.resolve(MODULE.reachable)) as ReachableModule;
	phase = "probe";
	try {
		const none = records.momentsAnswer("search", []);
		rr.shadowVerdict("search", none, none);
	} catch {
		// The probe only asks whether the comparison is heard.
	} finally {
		phase = "idle";
	}
	if (!probed) throw new Error("reach-read.ts does not call the wrapped compareAnswer, so the shadow's answers could not be heard");
	return {
		heard,
		begin: () => {
			Object.assign(heard, emptyHeard());
			phase = "rows";
		},
		end: () => {
			phase = "idle";
		},
		after: async (work) => {
			const was = phase;
			phase = "shadow";
			try {
				await work();
			} finally {
				phase = was;
			}
		},
		search,
		rr,
		records,
		fuse,
		compare,
		reachable,
	};
}

function readWhat(q: SearchQuery): string {
	const kinds = (q.kinds ?? []).join(",");
	if (kinds === "file") return "file records";
	if (q.labelsHolding?.length) return "object + name labels";
	if (q.labels?.length) return "object labels";
	if (q.screen) return "on-screen words";
	if (kinds === "segment") return "spoken words";
	if (kinds === "frame" && q.text) return "caption words";
	return kinds || "records";
}

/** A word filter as one line: `|` one of, `&` each of. */
function wordsLine(f: WordsFilter | undefined, top = true): string {
	if (!f) return "";
	if ("any" in f) return f.any.length === 1 ? f.any[0] : `(${f.any.join(" | ")})`;
	const parts = "all" in f ? f.all : f.either;
	const line = parts.map((p) => wordsLine(p, false)).join("all" in f ? " & " : " | ");
	return top || parts.length === 1 ? line : `(${line})`;
}

function storeReadNote(q: SearchQuery, read: Read<SearchHit> | null, error: string | null, ms: number): StoreReadNote {
	const words = q.labelsHolding?.length ? q.labelsHolding.map((t) => `*${t}*`).join(" ") : q.labels?.length ? q.labels.join(" ") : (q.text ?? q.screen ?? "");
	return {
		what: readWhat(q),
		order: q.text?.trim() || q.screen?.trim() ? "BM25" : "id order",
		asked: clip(words, 100),
		holding: clip(wordsLine(q.textHas ?? q.screenHas), 140),
		files: q.files?.length ?? 0,
		limit: q.limit ?? 20,
		rows: read?.items.length ?? 0,
		more: read?.more === true,
		filesHit: new Set((read?.items ?? []).map((i) => i.record.file)).size,
		notSearched: read?.notSearched ?? [],
		error,
		ms,
	};
}

/** The store the shadow reads through: each search noted, every write refused. */
export function observedStore(real: SourceStore, heard: Pick<Heard, "store">): SourceStore {
	const refuse = (what: string) => async (): Promise<never> => {
		throw new Error(`this script only reads: it does not ${what}`);
	};
	return {
		backend: real.backend,
		putRecords: refuse("write records"),
		fileRecords: (file, opts) => real.fileRecords(file, opts),
		recordsById: (scope, ids) => real.recordsById(scope, ids),
		existingIds: (file, kind) => real.existingIds(file, kind),
		search: async (scope, query) => {
			const started = Date.now();
			try {
				const read = await real.search(scope, query);
				heard.store.push(storeReadNote(query, read, null, Date.now() - started));
				return read;
			} catch (e) {
				heard.store.push(storeReadNote(query, null, message(e), Date.now() - started));
				throw e;
			}
		},
		deleteFileRecords: refuse("delete records"),
		deleteRecords: refuse("delete records"),
		putCardVectors: refuse("write vectors"),
		cardVectorStamps: (file) => real.cardVectorStamps(file),
		searchCardVectors: (scope, query) => real.searchCardVectors(scope, query),
	};
}

/**
 * What the shadow runs on in this process (reach-read.ts setReachDefaults, which the shadow's
 * reachDeps() reads): `store` with its reads noted and its writes refused, the taps' `after`, and
 * a log that keeps the shadow's line. `more` adds the rest (a test's gate).
 */
export function listenTo(t: Taps, store: SourceStore, more: ReachDeps = {}): void {
	t.rr.setReachDefaults({ ...more, store: observedStore(store, t.heard), after: (work) => t.after(work), log: (line) => t.heard.lines.push(line) });
}

// ─── My Files, read only ─────────────────────────────────────────────────────

export interface MyFilesNote {
	files: number | null;
	confirmedAt: number | null;
	trusted: boolean;
}

/**
 * The person's My Files from our own index, as media-access.ts ownSharedStorageListing reads it
 * when the index is trusted (its sharedIndexScope), and never a HighLevel walk: a walk writes the
 * index. How old the index is goes to `note`.
 */
export function readOnlyMyFiles(index: IndexModule, locationId: string, note: (n: MyFilesNote) => void): NonNullable<MediaSearchDeps["ownSharedStorageListing"]> {
	return async (supabase, userId) => {
		const scope = { userId, provider: "SharedStorage", locationId };
		const { ok, meta } = await index.readWalkMeta(supabase, scope);
		const files = ok ? await index.readIndexedFiles(supabase, scope) : null;
		note({ files: files?.length ?? null, confirmedAt: meta?.confirmedAt ?? null, trusted: ok && index.indexTrusted(meta, Date.now(), index.fileIndexTrustMs()) });
		if (!files) return { files: [], fromIndex: true, complete: false, asOf: null, reason: "the My Files index could not be read", incomplete: "failed" };
		return { files: files as unknown as Record<string, unknown>[], fromIndex: true, complete: true, asOf: meta?.confirmedAt ?? null };
	};
}

// ─── One query ───────────────────────────────────────────────────────────────

interface Count {
	hits: number;
	files: number;
}

export interface SourceRow {
	source: string;
	rows: Count;
	swapped: Count;
	records: Count;
	/** Left out by the shadow's joint cut (fuse.ts cutJointly), of either half. */
	cut: Count;
	shadow: Count;
}

export interface MomentRow {
	rank: number;
	file: string;
	name: string;
	t0: number;
	t1: number;
	matchedOn: string;
	score: number;
	snippet: string;
	/** Rank of the first moment of the other answer near this one (compare.ts's rule), over the whole answer. */
	other: number | null;
	/** "records": the file answered from records in the shadow; "rows": from rows in both answers. */
	half: "records" | "rows";
}

export interface FileRow {
	rank: number;
	file: string;
	name: string;
	score: number;
	moments: number;
	matchedOn: string;
	other: number | null;
	half: "records" | "rows";
}

export interface FilesNote {
	reach: number;
	scope: number;
	unnamed: number;
	whole: number;
	notWhole: Record<string, number>;
	withRecord: number;
	listed: number;
	/** Read again after the request, with the shadow's own call (reach-read.ts currentFiles). */
	current: number;
	notCurrent: Record<string, number>;
	/** From the shadow's line, which it logs only when the answers differ: the files it answered from records, and its scope. */
	kept: number | null;
	scopeSaid: number | null;
	/** Current files whose rows hits of a records matcher stayed in the shadow's answer: dropped after the records read (records of a shape not known, or a mark that moved). */
	dropped: string[];
	/** Files of the scope that answered from rows in both answers, by name. */
	rowsBoth: string[];
}

export interface QueryDiff {
	query: string;
	words: string[];
	cocoLabels: string[];
	reach: { files: number; truncated: boolean; gaps: string[] } | null;
	myFiles: MyFilesNote | null;
	answer: { results: number; moments: number; notSearched: string[] };
	shadow: {
		ran: boolean;
		why: string | null;
		line: string | null;
		verdict: string | null;
		metrics: Record<string, number>;
		floors: Record<string, number>;
		meta: { current: number; files: number } | null;
		diffs: string[];
	};
	counts: Record<string, number>;
	files: FilesNote | null;
	sources: SourceRow[];
	storeReads: StoreReadNote[];
	rpcs: RpcNote[];
	rows: { moments: MomentRow[]; files: FileRow[] };
	records: { moments: MomentRow[]; files: FileRow[] };
	skipped: string[];
	notes: string[];
	ms: number;
}

export interface DiffOptions {
	searchDeps?: MediaSearchDeps;
	/** The guard's log of database functions: this query's are those added while it ran. */
	rpcLog?: readonly RpcNote[];
	refused?: readonly string[];
	myFiles?: () => MyFilesNote | null;
}

const hitsOf = (answer: Answer): Hit[] => ("hits" in answer ? answer.hits : []);

/** Answer hits as moments, for rankFiles when the fused moments were not heard. */
function asMoments(hits: readonly Hit[]): MomentHit[] {
	return hits.map((h) => {
		const at = h.file.indexOf("::");
		return {
			provider: h.file.slice(0, at),
			fileId: h.file.slice(at + 2),
			sourceId: "",
			name: "",
			t0: h.t0 / 1000,
			t1: h.t1 / 1000,
			score: h.score ?? 0,
			matchedOn: (h.label ?? "").split("+").filter(Boolean) as MomentHit["matchedOn"],
			snippet: "",
		};
	});
}

/** A hit search.ts coverageStandIns made for a file a matcher covers but left with no hit: no snippet, score 0.5. */
const isStandIn = (h: RawHit): boolean => h.snippet === "" && h.score === 0.5;

/** Hits by matcher, stand-ins apart. */
function tally(hits: readonly RawHit[], fileOf: (h: RawHit) => string): Map<string, { hits: number; files: Set<string> }> {
	const out = new Map<string, { hits: number; files: Set<string> }>();
	for (const h of hits) {
		const key = isStandIn(h) ? `${h.source} stand-in` : h.source;
		const entry = out.get(key) ?? { hits: 0, files: new Set<string>() };
		entry.hits += 1;
		entry.files.add(fileOf(h));
		out.set(key, entry);
	}
	return out;
}

function whyNoShadow(
	words: readonly string[],
	parts: QueryParts,
	reach: ReachableSet | null,
	counts: Record<string, number>,
	storeReads: readonly StoreReadNote[],
	refused: readonly string[],
): string {
	if (!words.length) return "the query has no content words: production runs no shadow for it";
	if (parts.excluded.length) return "the query excludes words (-word): production runs no shadow for it";
	if (reach && reach.keys.size === 0) return "nothing is reachable";
	const failedRead = storeReads.find((r) => r.error);
	const failed = failedRead ? `a store read failed: ${failedRead.error}` : refused.length ? `a request was refused: ${refused[0]}` : null;
	const rowsOnly = Object.keys(counts).find((k) => k.startsWith("search shadow: rows only"));
	if (rowsOnly) return `${rowsOnly.slice("search shadow: ".length)}${failed ? `; ${failed}` : ""}`;
	return failed ?? "the shadow did not run";
}

/** One query through production's search with the shadow on, and what the shadow did. */
export async function diffQuery(t: Taps, db: SupabaseClient, userId: string, query: string, opts: DiffOptions = {}): Promise<QueryDiff> {
	t.rr.resetStoreReachCounts();
	const { heard } = t;
	const rpcFrom = opts.rpcLog?.length ?? 0;
	const refusedFrom = opts.refused?.length ?? 0;
	const started = Date.now();
	const text = t.search.contentQuery(query);
	const parts = t.search.queryParts(text);
	const words = t.search.contentTokens(parts);
	const list = opts.searchDeps?.listReachableKeys ?? t.reachable.listReachableKeys;
	const listReachableKeys: typeof list = async (...args) => {
		const reach = await list(...args);
		heard.reach = reach;
		return reach;
	};
	t.begin();
	const output = await t.search
		.mediaSearch(db, userId, { q: query, moments: true, visual: false }, { ...opts.searchDeps, listReachableKeys })
		.finally(() => t.end());
	const counts = t.rr.storeReachCounts();
	const rpcs = opts.rpcLog ? opts.rpcLog.slice(rpcFrom) : [];
	const storeReads = [...heard.store];
	const line = heard.lines.find((l) => l.startsWith(SHADOW_LINE)) ?? null;
	const meta = line ? SHADOW_META.exec(line) : null;
	const compared = heard.compared;
	const countedVerdict = Object.keys(counts).map((k) => COUNTED_VERDICT.exec(k)?.[1] ?? null).find((v) => v !== null) ?? null;
	if (countedVerdict && !compared) throw new Error("the shadow compared its answers but this script did not hear it: its wrappers of lib/ are not in place");
	const notes: string[] = [];
	const reach = heard.reach;

	// The shadow's current files, read again with its own call (search.ts shadowSearch: currentFiles(db, userId, reach, { pipelineId }, reachDeps())).
	let current: CurrentFiles | null = null;
	if (reach && Object.keys(counts).some((k) => k.startsWith("search shadow:"))) {
		try {
			current = await t.rr.currentFiles(db, userId, reach, {}, t.rr.reachDeps());
		} catch (e) {
			notes.push(`the current files could not be read again after the request (${message(e)}): which files answered from records comes from the shadow's fusion alone`);
		}
	}

	const names: Names = reach?.names ?? new Map();
	const label = (key: string) => fileLabel(key, names);
	const rowsCall = heard.fuse.find((c) => c.phase === "rows") ?? null;
	const shadowCall = heard.fuse.find((c) => c.phase === "shadow") ?? null;
	const keyOf = (h: RawHit) => `${h.provider}::${h.fileId}`;
	const standKey = (h: RawHit) => `${keyOf(h)}|${h.source}|${h.t0}|${h.t1}`;
	const rowsRaw = rowsCall?.raw ?? [];
	const shadowRaw = shadowCall?.raw ?? [];
	// A hit the shadow scored again (rescoreRanks) is a copy: it stands for the hit it was made from.
	const origin = (h: RawHit): RawHit => heard.rescored.get(h) ?? h;
	const inRows = new Set<RawHit>(rowsRaw);
	const inShadow = new Set<RawHit>(shadowRaw.map(origin));
	const rowsStandIns = new Set(rowsRaw.filter(isStandIn).map(standKey));
	const shadowStandIns = new Set(shadowRaw.filter(isStandIn).map(standKey));
	// The shadow keeps the rows' own hit objects it does not take out and adds the records' as new ones; stand-ins both make anew, so those compare by value.
	// A rows hit the joint cut left out (cutJointly) was not taken out for its file: it is counted as cut, not swapped.
	const cutOut = [...heard.cutOut];
	const swapped = rowsRaw.filter((h) => (isStandIn(h) ? !shadowStandIns.has(standKey(h)) : !inShadow.has(h) && !heard.cutOut.has(h)));
	const added = shadowRaw.filter((h) => !isStandIn(h) && !inRows.has(origin(h)));
	const madeStandIns = shadowRaw.filter((h) => isStandIn(h) && !rowsStandIns.has(standKey(h)));
	// A file whose rows hits of a records matcher the shadow took out, or that has a records hit, answered from records; one whose such hits stayed did not.
	// Objects and names the records could not cut stay the rows' for every file (counted): they say nothing of which half a file read.
	const tagsStayed = Object.keys(counts).some((k) => k.startsWith(TAGS_FROM_ROWS));
	const swappable = (source: string) => RECORD_SOURCES.has(source) && !(tagsStayed && TAG_SOURCES.has(source));
	const kept = new Set([...swapped.filter((h) => !isStandIn(h)).map(keyOf), ...added.map(keyOf)]);
	const stayed = new Set(rowsRaw.filter((h) => !isStandIn(h) && swappable(h.source) && inShadow.has(h)).map(keyOf));
	const half = (key: string): "records" | "rows" => (kept.has(key) ? "records" : stayed.has(key) ? "rows" : current?.addresses.has(key) ? "records" : "rows");

	const diff: QueryDiff = {
		query,
		words,
		cocoLabels: t.search.cocoTermsFor(words),
		reach: reach ? { files: reach.keys.size, truncated: reach.truncated, gaps: t.reachable.reachNotSearched(reach) } : null,
		myFiles: opts.myFiles?.() ?? null,
		answer: { results: output.results.length, moments: output.moments.length, notSearched: output.notSearched ?? [] },
		shadow: { ran: false, why: null, line: null, verdict: null, metrics: {}, floors: { ...t.compare.THRESHOLDS.search.min }, meta: null, diffs: [] },
		counts,
		files: null,
		sources: [],
		storeReads,
		rpcs,
		rows: { moments: [], files: [] },
		records: { moments: [], files: [] },
		skipped: [VISUAL_SKIPPED],
		notes,
		ms: 0,
	};

	if (current) {
		const notWhole: Record<string, number> = {};
		const notCurrent: Record<string, number> = {};
		for (const [why, n] of Object.entries(current.notCurrent)) {
			if (NOT_WHOLE.includes(why)) notWhole[why] = n;
			else notCurrent[why] = n;
		}
		const firstAddress = (f: CurrentFiles["files"][number]) => `${f.addresses[0]?.provider}::${f.addresses[0]?.fileId}`;
		const keptCount = meta ? Number(meta[1]) : null;
		const scopeSaid = meta ? Number(meta[2]) : null;
		diff.files = {
			reach: reach?.keys.size ?? 0,
			scope: current.scope.files.size,
			unnamed: current.scope.unnamed,
			whole: current.scope.files.size - total(notWhole),
			notWhole,
			withRecord: current.listed + (notCurrent.shape ?? 0),
			listed: current.listed,
			current: current.files.length,
			notCurrent,
			kept: keptCount,
			scopeSaid,
			dropped: [...current.addresses].filter((k) => stayed.has(k)).map(label),
			rowsBoth: [...current.scope.files.values()]
				.map(firstAddress)
				.filter((k) => half(k) === "rows")
				.map(label),
		};
		if (scopeSaid !== null && scopeSaid !== current.scope.files.size) {
			notes.push(`the scope read again has ${current.scope.files.size} files, the shadow's had ${scopeSaid}: the counts of files below are the second read's`);
		}
		if (keptCount !== null && keptCount > current.files.length) {
			notes.push(`the shadow answered ${keptCount} files from records, more than the ${current.files.length} current when read again: a mark moved in between`);
		}
	}
	for (const k of Object.keys(counts).filter((c) => c.startsWith(TAGS_FROM_ROWS))) {
		notes.push(
			`${k.slice("search shadow: ".length)}: the records could not cut objects and names as search_tags does, so the shadow kept the rows' object and entity hits of the files it answered from records (with SOURCE_STORE_READ=search those files read search_tags)`,
		);
	}
	if (cutOut.length) {
		const ofRows = cutOut.filter((h) => inRows.has(h)).length;
		notes.push(
			`the joint cut (search.ts ROW_CUTS: each rows function's cap and order over both halves' hits, as one read of every file cuts them) left out ${cutOut.length} hits: ${ofRows} of the rows answer's, ${cutOut.length - ofRows} of the records'`,
		);
	}
	if (madeStandIns.length) {
		notes.push(
			`the shadow made ${madeStandIns.length} coverage stand-ins the rows answer did not need (a file whose records left a matcher it covers with no hit): ${listed(Object.fromEntries([...tally(madeStandIns, keyOf)].map(([k, v]) => [k, v.hits])))}`,
		);
	}

	const refused = opts.refused ? opts.refused.slice(refusedFrom) : [];
	if (!compared) {
		diff.shadow.why = whyNoShadow(words, parts, reach, counts, storeReads, refused);
	} else {
		const { verdict, metrics } = t.rr.shadowVerdict("search", compared.rows, compared.records);
		diff.shadow = {
			...diff.shadow,
			ran: true,
			line,
			verdict,
			metrics,
			meta: meta ? { current: Number(meta[1]), files: Number(meta[2]) } : null,
			diffs: t.compare.compareAnswer(compared.rows, compared.records).diffs,
		};
		if (verdict !== countedVerdict) notes.push(`shadowVerdict says ${verdict}, the shadow counted ${countedVerdict ?? "nothing"}`);
		const rowsHits = hitsOf(compared.rows);
		const recordsHits = hitsOf(compared.records);
		// The fused moments heard are the ones compared when their answer is the one compared.
		const same = (call: FuseCall | null, answer: Answer) => !!call && JSON.stringify(t.records.momentsAnswer("search", call.out)) === JSON.stringify(answer);
		const rowsMoments = same(rowsCall, compared.rows) && rowsCall ? rowsCall.out : null;
		const recordsMoments = same(shadowCall, compared.records) && shadowCall ? shadowCall.out : null;
		if (!rowsMoments || !recordsMoments) notes.push("the fused moments heard are not the answers compared: snippets are left out and file ranks come from the compared answers");
		const NEAR = t.compare.NEAR_MS;
		const near = (a: Hit, b: Hit) => a.file === b.file && a.t0 - NEAR <= b.t1 && b.t0 - NEAR <= a.t1;
		const momentRows = (hits: Hit[], moments: MomentHit[] | null, other: Hit[]): MomentRow[] =>
			hits.map((h, i) => {
				const j = other.findIndex((o) => near(h, o));
				return {
					rank: i + 1,
					file: h.file,
					name: label(h.file),
					t0: h.t0 / 1000,
					t1: h.t1 / 1000,
					matchedOn: h.label ?? "",
					score: h.score ?? 0,
					snippet: clip(moments?.[i]?.snippet ?? "", 120),
					other: j < 0 ? null : j + 1,
					half: half(h.file),
				};
			});
		diff.rows.moments = momentRows(rowsHits, rowsMoments, recordsHits);
		diff.records.moments = momentRows(recordsHits, recordsMoments, rowsHits);
		const ranked = (hits: Hit[], moments: MomentHit[] | null) => [...t.fuse.rankFiles(moments ?? asMoments(hits)).entries()];
		const rowsRanked = ranked(rowsHits, rowsMoments);
		const recordsRanked = ranked(recordsHits, recordsMoments);
		const rankIn = (list: typeof rowsRanked) => new Map(list.map(([k], i) => [k, i + 1]));
		const fileRows = (list: typeof rowsRanked, other: Map<string, number>): FileRow[] =>
			list.map(([k, e], i) => ({
				rank: i + 1,
				file: k,
				name: label(k),
				score: r3(e.score),
				moments: e.count,
				matchedOn: e.best.matchedOn.join("+"),
				other: other.get(k) ?? null,
				half: half(k),
			}));
		diff.rows.files = fileRows(rowsRanked, rankIn(recordsRanked));
		diff.records.files = fileRows(recordsRanked, rankIn(rowsRanked));

		// Hits by matcher: what the rows answer was made of, what the shadow took out of it, what it added from records, what the joint cut left out, and what it fused.
		const columns = [tally(rowsRaw, keyOf), tally(swapped, keyOf), tally(added, keyOf), tally(cutOut, keyOf), tally(shadowRaw, keyOf)];
		const order = [...t.search.MATCH_SOURCES];
		const sortKey = (s: string) => {
			const base = order.indexOf(s.replace(/ stand-in$/, "") as (typeof order)[number]);
			return (base < 0 ? order.length : base) * 2 + (s.endsWith(" stand-in") ? 1 : 0);
		};
		const sources = [...new Set(columns.flatMap((m) => [...m.keys()]))].sort((a, b) => sortKey(a) - sortKey(b));
		const count = (m: Map<string, { hits: number; files: Set<string> }>, s: string): Count => ({ hits: m.get(s)?.hits ?? 0, files: m.get(s)?.files.size ?? 0 });
		diff.sources = sources.map((source) => ({
			source,
			rows: count(columns[0], source),
			swapped: count(columns[1], source),
			records: count(columns[2], source),
			cut: count(columns[3], source),
			shadow: count(columns[4], source),
		}));
		if (!rowsCall || !shadowCall) notes.push("a fusion of one of the answers was not heard: hits by matcher and which files answered from records are incomplete");
	}

	for (const r of storeReads.filter((s) => s.error)) notes.push(`a store read of the shadow failed (${r.what}): ${r.error}`);
	for (const r of opts.refused ? opts.refused.slice(refusedFrom) : []) notes.push(`refused by the read-only guard (this answer may differ from production's): ${r}`);
	diff.ms = Date.now() - started;
	return diff;
}

// ─── Printing ────────────────────────────────────────────────────────────────

const cellOf = (f: FileRow | undefined): string => (f ? `${f.name} ${f.score.toFixed(3)} ${f.matchedOn} ×${f.moments}` : "");
const momentLine = (m: MomentRow, side: "r" | "m"): string => {
	const other = side === "r" ? "m" : "r";
	const where = m.other === null ? "—" : `${other}${m.other}`;
	return `  ${pad(`${side}${m.rank}`, 5)}${pad(m.score.toFixed(3), 7)}${pad(m.matchedOn, 22)}${pad(`${m.t0.toFixed(1)}–${m.t1.toFixed(1)} s`, 17)}${pad(m.name, 45)}${pad(`[${m.half}]`, 10)}→ ${pad(where, 6)}${m.snippet ? `"${clip(m.snippet, 70)}"` : ""}`;
};
const fileLine = (f: FileRow, side: "r" | "m"): string => {
	const other = side === "r" ? "m" : "r";
	return `  ${pad(`${side}${f.rank}`, 5)}${pad(f.name, 45)}${pad(f.score.toFixed(3), 7)}${pad(f.matchedOn, 22)}${pad(`×${f.moments}`, 6)}${pad(`[${f.half}]`, 10)}→ ${f.other === null ? "—" : `${other}${f.other}`}`;
};

function groups(moments: readonly MomentRow[]): string[] {
	const by = new Map<string, { n: number; top10: number; top30: number; records: number; rows: number }>();
	for (const m of moments) {
		const g = by.get(m.matchedOn) ?? { n: 0, top10: 0, top30: 0, records: 0, rows: 0 };
		g.n += 1;
		if (m.rank <= 10) g.top10 += 1;
		if (m.rank <= 30) g.top30 += 1;
		g[m.half] += 1;
		by.set(m.matchedOn, g);
	}
	return [...by]
		.sort((a, b) => b[1].n - a[1].n)
		.map(([k, g]) => `    ${pad(k || "(none)", 24)}${pad(String(g.n), 6)}top 10: ${pad(String(g.top10), 4)}top 30: ${pad(String(g.top30), 5)}in files answered from records ${g.records}, from rows ${g.rows}`);
}

export function printDiff(d: QueryDiff, limit: number): string[] {
	const out: string[] = [];
	const more = (n: number) => (n > limit ? `  (+${n - limit} more; all of them in --json)` : "");
	out.push("", `━━ "${d.query}" ━━ (${(d.ms / 1000).toFixed(1)} s)`);
	out.push(`words: ${d.words.join(", ") || "(none)"} · COCO labels the object matcher asks for: ${d.cocoLabels.join(", ") || "(none)"}`);
	if (d.reach) out.push(`reach: ${d.reach.files} files${d.reach.truncated ? " (cut)" : ""}${d.reach.gaps.length ? ` · not listed: ${d.reach.gaps.join("; ")}` : ""}`);
	if (d.myFiles) {
		const age = d.myFiles.confirmedAt === null ? "never confirmed by a walk" : `confirmed by a walk ${Math.round((Date.now() - d.myFiles.confirmedAt) / 60_000)} min ago`;
		out.push(
			`My Files: ${d.myFiles.files ?? "unreadable"} files from our own index, ${age}${d.myFiles.trusted ? "" : " (not trusted: production walks HighLevel instead, so its reach can differ)"}`,
		);
	}
	out.push(`rows answer (the reply): ${d.answer.results} files, ${d.answer.moments} moments${d.answer.notSearched.length ? ` · not searched: ${d.answer.notSearched.join(", ")}` : ""}`);
	if (!d.shadow.ran) {
		out.push(`shadow: did not compare (${d.shadow.why})`);
	} else {
		out.push(`production's line: ${d.shadow.line ?? "(none: production logs no line when the answers agree)"}`);
		out.push(
			`verdict: ${d.shadow.verdict} · ${Object.entries(d.shadow.metrics)
				.map(([k, v]) => `${k} ${v}`)
				.join(", ")} · floors: ${Object.entries(d.shadow.floors)
				.map(([k, v]) => `${k} ≥ ${v}`)
				.join(", ")}`,
		);
	}
	out.push(`counts the request added: ${listed(d.counts) || "(none)"}`);
	const f = d.files;
	if (f) {
		const noRecord = f.whole - f.withRecord;
		const dropped = f.kept === null ? 0 : f.current - f.kept;
		const kept =
			f.kept === null
				? "? answered from records (the shadow logs its count only when the answers differ)"
				: `${f.kept} answered from records (the shadow's count)${dropped > 0 ? ` (${dropped} dropped after the records read: records of a shape not known, or a mark that moved)` : ""}`;
		out.push(
			`files: ${f.scope} in scope${f.unnamed ? ` (+${f.unnamed} reachable addresses with no id: rows)` : ""} → ${f.whole} whole on one address${total(f.notWhole) ? ` (${listed(f.notWhole)})` : ""} → ${f.listed} with a file record${noRecord > 0 ? ` (${noRecord} without)` : ""} → ${f.current} current, read again after the request${total(f.notCurrent) ? ` (not: ${listed(f.notCurrent)})` : ""} → ${kept}`,
		);
		if (f.dropped.length) out.push(`  current, but their rows hits of a records matcher stayed in the shadow: ${f.dropped.slice(0, limit).join("; ")}${more(f.dropped.length)}`);
		if (f.rowsBoth.length) out.push(`  from rows in both answers: ${f.rowsBoth.slice(0, limit).join("; ")}${more(f.rowsBoth.length)}`);
	}
	if (d.sources.length) {
		out.push("hits by matcher (hits/files)  rows answer   swapped out   from records  cut jointly   shadow answer");
		const cell = (c: Count) => pad(`${c.hits}/${c.files}`, 14);
		for (const s of d.sources) out.push(`  ${pad(s.source, 28)}${cell(s.rows)}${cell(s.swapped)}${cell(s.records)}${cell(s.cut)}${cell(s.shadow)}`);
	}
	if (d.storeReads.length) {
		out.push("records half, store reads:");
		for (const r of d.storeReads) {
			const failed = `${r.error ? ` · FAILED: ${r.error}` : ""}${r.notSearched.length ? ` · NOT SEARCHED: ${r.notSearched.join(", ")}` : ""}`;
			out.push(
				`  ${pad(r.what, 22)}${pad(r.order, 10)}${pad(`${r.files} files`, 12)}→ ${r.rows} rows of at most ${r.limit}${r.more ? " (MORE MATCHED)" : ""}, from ${r.filesHit} files, ${r.ms} ms${failed}${r.asked ? `  "${r.asked}"` : ""}${r.holding ? `  holding ${r.holding}` : ""}`,
			);
		}
	}
	if (d.rpcs.length) {
		out.push("rows half, database functions (over the whole reach):");
		for (const r of d.rpcs) {
			const capped = r.rows !== null && r.limit !== null && r.rows >= r.limit ? " (AT ITS LIMIT)" : "";
			const kinds = listed(r.kinds);
			out.push(
				`  ${pad(r.fn, 24)}${pad(r.files === null ? "" : `${r.files} files`, 12)}→ ${r.error ? `failed: ${r.error}` : `${r.rows ?? "?"} rows${r.limit === null ? "" : ` of at most ${r.limit}`}${capped}, from ${r.filesHit ?? "?"} files${kinds ? ` (${kinds})` : ""}`}, ${r.ms} ms`,
			);
		}
	}
	if (d.shadow.ran) {
		out.push("compareAnswer's own list: the rows' top 10 → place in the records answer (its top 30):");
		for (const line of d.shadow.diffs) out.push(`  ${line}`);
		const width = 58;
		out.push(`top files   ${pad("rows answer", width)}| records answer`);
		for (let i = 0; i < Math.min(limit, Math.max(d.rows.files.length, d.records.files.length)); i++) {
			out.push(`  ${pad(String(i + 1), 4)}${pad(cellOf(d.rows.files[i]), width + 6)}| ${cellOf(d.records.files[i])}`);
		}
		out.push("top moments, rows answer (r#; → place in the records answer, m#):");
		for (const m of d.rows.moments.slice(0, limit)) out.push(momentLine(m, "r"));
		out.push("top moments, records answer (m#; → place in the rows answer, r#):");
		for (const m of d.records.moments.slice(0, limit)) out.push(momentLine(m, "m"));

		const onlyRowsFiles = d.rows.files.filter((x) => x.other === null);
		const onlyRecordsFiles = d.records.files.filter((x) => x.other === null);
		const bothFiles = d.rows.files.filter((x) => x.other !== null);
		out.push(`files only in rows: ${onlyRowsFiles.length} of ${d.rows.files.length}`);
		for (const x of onlyRowsFiles.slice(0, limit)) out.push(fileLine(x, "r"));
		if (more(onlyRowsFiles.length)) out.push(more(onlyRowsFiles.length));
		out.push(`files only in records: ${onlyRecordsFiles.length} of ${d.records.files.length}`);
		for (const x of onlyRecordsFiles.slice(0, limit)) out.push(fileLine(x, "m"));
		if (more(onlyRecordsFiles.length)) out.push(more(onlyRecordsFiles.length));
		out.push(`files in both: ${bothFiles.length} (rows rank → records rank)`);
		for (const x of bothFiles.slice(0, limit)) out.push(fileLine(x, "r"));
		if (more(bothFiles.length)) out.push(more(bothFiles.length));

		const onlyRows = d.rows.moments.filter((m) => m.other === null);
		const onlyRecords = d.records.moments.filter((m) => m.other === null);
		const both = d.rows.moments.filter((m) => m.other !== null);
		const top = (list: MomentRow[], n: number) => list.filter((m) => m.rank <= n).length;
		out.push(`moments only in rows: ${onlyRows.length} of ${d.rows.moments.length} (${top(onlyRows, 10)} of the top 10, ${top(onlyRows, 30)} of the top 30), by matchedOn:`);
		out.push(...groups(onlyRows));
		for (const m of onlyRows.slice(0, limit)) out.push(momentLine(m, "r"));
		if (more(onlyRows.length)) out.push(more(onlyRows.length));
		out.push(
			`moments only in records: ${onlyRecords.length} of ${d.records.moments.length} (${top(onlyRecords, 10)} of the top 10, ${top(onlyRecords, 30)} of the top 30), by matchedOn:`,
		);
		out.push(...groups(onlyRecords));
		for (const m of onlyRecords.slice(0, limit)) out.push(momentLine(m, "m"));
		if (more(onlyRecords.length)) out.push(more(onlyRecords.length));
		out.push(`moments in both: ${both.length} (rows rank → records rank)`);
		for (const m of both.slice(0, limit)) out.push(momentLine(m, "r"));
		if (more(both.length)) out.push(more(both.length));
	}
	for (const s of d.skipped) out.push(`skipped: ${s}`);
	for (const n of d.notes) out.push(`note: ${n}`);
	return out;
}

// ─── The read-only guard ─────────────────────────────────────────────────────

export interface Guard {
	counts: Map<string, number>;
	refused: string[];
	rpcs: RpcNote[];
}

/** What a request is, or why it is refused: table reads and the search's functions to the database, queries and the namespace listing to the store, nothing else. */
export function requestKind(url: URL, method: string, body: string | null, dbHost: string): { kind: string; fn?: string } | { refused: string } {
	if (/information_schema|(^|[/.])pg_/i.test(url.pathname)) return { refused: "information_schema and the pg_ catalogs are not read" };
	if (dbHost && url.host === dbHost) {
		const rpc = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname);
		if (rpc) {
			const fn = rpc[1];
			if (method !== "POST" && method !== "GET") return { refused: `${method} to a database function` };
			if (!READ_FUNCTIONS.has(fn)) return { refused: `${fn} is not one of the functions a search reads with` };
			if (fn === "source_file_ids" && parseJson(body)?.p_create !== false) return { refused: "source_file_ids names new files unless p_create is false" };
			return { kind: `database function ${fn}`, fn };
		}
		if (url.pathname.startsWith("/rest/v1/") && (method === "GET" || method === "HEAD")) return { kind: "database table read" };
		return { refused: "only table reads and the search's functions go to the database" };
	}
	if (url.hostname.endsWith(".turbopuffer.com")) {
		if (method === "POST" && /^\/v2\/namespaces\/[^/]+\/query$/.test(url.pathname)) return { kind: "store query" };
		if (method === "GET" && /^\/v1\/namespaces(\/[^/]+\/metadata)?$/.test(url.pathname)) return { kind: "store namespace listing" };
		return { refused: "only queries and the namespace listing go to the store" };
	}
	return { refused: "only the database and the store are asked" };
}

async function rpcNote(fn: string, body: string | null, res: Response, ms: number): Promise<RpcNote> {
	const params = parseJson(body);
	const ids = params?.p_file_ids;
	const note: RpcNote = {
		fn,
		files: Array.isArray(ids) ? ids.length : null,
		limit: typeof params?.p_limit === "number" ? params.p_limit : null,
		rows: null,
		filesHit: null,
		kinds: {},
		error: null,
		ms,
	};
	try {
		const data = (await res.clone().json()) as unknown;
		if (!res.ok) {
			note.error = `${res.status} ${clip(String((data as { message?: unknown } | null)?.message ?? ""), 160)}`;
			return note;
		}
		if (Array.isArray(data)) {
			note.rows = data.length;
			const files = new Set<string>();
			for (const row of data as Array<Record<string, unknown>>) {
				files.add(`${String(row.provider ?? "")}::${String(row.file_id ?? row.provider_file_id ?? "")}`);
				const kind = typeof row.kind === "string" ? row.kind : typeof row.source === "string" ? row.source : null;
				if (kind) note.kinds[kind] = (note.kinds[kind] ?? 0) + 1;
			}
			note.filesHit = files.size;
		}
	} catch (e) {
		note.error = message(e);
	}
	return note;
}

/** Every request of this process through requestKind, with a REQUEST_MS deadline. */
function guardRequests(env: Env): Guard {
	let dbHost = "";
	try {
		dbHost = new URL((env.PUBLIC_SUPABASE_URL ?? "").trim()).host;
	} catch {
		dbHost = "";
	}
	const send = globalThis.fetch.bind(globalThis);
	const guard: Guard = { counts: new Map(), refused: [], rpcs: [] };
	const guarded = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
		const target = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		const method = (init.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
		const body = typeof init.body === "string" ? init.body : null;
		const kind = requestKind(target, method, body, dbHost);
		if ("refused" in kind) {
			guard.refused.push(`${method} ${target.host}${target.pathname}: ${kind.refused}`);
			throw new Error(`refused by the read-only guard: ${method} ${target.pathname} (${kind.refused})`);
		}
		guard.counts.set(kind.kind, (guard.counts.get(kind.kind) ?? 0) + 1);
		const deadline = AbortSignal.timeout(REQUEST_MS);
		const started = Date.now();
		const res = await send(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
		if (kind.fn) guard.rpcs.push(await rpcNote(kind.fn, body, res, Date.now() - started));
		return res;
	};
	globalThis.fetch = guarded as typeof fetch;
	return guard;
}

// ─── Main ────────────────────────────────────────────────────────────────────

const without = (raw: string | undefined, name: string): string =>
	String(raw ?? "")
		.split(/[\s,]+/)
		.filter((t) => t && t.toLowerCase() !== name)
		.join(",");

async function main(): Promise<number> {
	const args = parseArgs(process.argv.slice(2));
	const dotenvModule = "dotenv";
	const { config } = (await import(dotenvModule)) as { config: (o: { path: string; override?: boolean; quiet?: boolean }) => unknown };
	config({ path: resolve(process.cwd(), ".env.local"), override: false, quiet: true });
	const env = process.env;
	const guard = guardRequests(env);

	const org = await checkOrganization({ env });
	if (org.org !== "production") {
		console.log(`refusing to run: the store key's organization is ${org.org}, not production's (${org.why}). Nothing was read from the database and nothing was written.`);
		return 1;
	}
	console.log(`store: production's organization (${org.why})`);
	// Both sides search as this person, so the shadow reads their part of the store.
	useAccountOf(args.user);
	const url = (env.PUBLIC_SUPABASE_URL ?? "").trim();
	const key = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
	if (!url || !key) throw new Error("PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed (.env.local)");
	const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: globalThis.fetch } });

	// In this process only: search answers from rows and runs its shadow, as in production.
	process.env.SOURCE_STORE_READ = without(env.SOURCE_STORE_READ, "search");
	process.env.SOURCE_STORE_READ_SHADOW = "search";
	const taps = installTaps();
	const [{ turbopufferStore }, index, { SHARED_GHL_LOCATION_ID }] = await Promise.all([
		import("../lib/source/store/store/tpuf"),
		import("../lib/storage/provider-file-index"),
		import("../lib/ghl/shared-location"),
	]);
	listenTo(taps, turbopufferStore({ env }));
	let myFiles: MyFilesNote | null = null;
	const ownSharedStorageListing = readOnlyMyFiles(index, SHARED_GHL_LOCATION_ID, (n) => {
		myFiles = n;
	});

	const diffs: QueryDiff[] = [];
	const failures: Array<{ query: string; error: string }> = [];
	for (const query of args.queries) {
		myFiles = null;
		try {
			const d = await diffQuery(taps, db, args.user, query, {
				searchDeps: { ownSharedStorageListing },
				rpcLog: guard.rpcs,
				refused: guard.refused,
				myFiles: () => myFiles,
			});
			diffs.push(d);
			for (const line of printDiff(d, args.limit)) console.log(line);
		} catch (e) {
			failures.push({ query, error: message(e) });
			console.log(`\n━━ "${query}" ━━ failed: ${message(e)}`);
		}
	}

	console.log(`\nrequests sent: ${[...guard.counts].map(([k, n]) => `${k} ${n}`).join(", ") || "none"}; refused: ${guard.refused.length}`);
	for (const r of guard.refused) console.log(`  refused: ${r}`);
	if (args.json) {
		const requests = Object.fromEntries(guard.counts);
		writeFileSync(args.json, `${JSON.stringify({ at: new Date().toISOString(), user: args.user, store: org.why, requests, refused: guard.refused, failures, queries: diffs }, null, 2)}\n`);
		console.log(`written: ${args.json}`);
	}
	return failures.length || guard.refused.length ? 1 : 0;
}

if (/(^|[\\/])search-shadow-diff\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) {
	main().then(
		(code) => process.exit(code),
		(e) => {
			console.error(e instanceof ArgsError ? `usage: ${e.message}\n  ${USAGE}` : message(e));
			process.exit(e instanceof ArgsError ? 2 : 1);
		},
	);
}
