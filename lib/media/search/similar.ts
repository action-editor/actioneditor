/**
 * lib/media/search/similar.ts — media_find_similar: the other files, and the
 * moments in them, that are like one file (or one moment of it).
 *
 * Four signals the vision passes already stored, so nothing is re-run:
 *
 *   - people: face and appearance cluster matches (source_character_matches),
 *     read in both directions;
 *   - objects and named entities: the file's own labels (near tSec), looked
 *     for in the other files' tags;
 *   - captions: the words of the file's own moment captions, looked for in
 *     the other files' captions;
 *   - with `visual`, the file's own sentence-window vector nearest tSec,
 *     against the other files' windows made with the same model.
 *
 * The other files are always the caller's reachable set without this one,
 * so a match in a file the caller cannot open is never returned.
 *
 * With SOURCE_STORE_READ=similar (plan D5), the labels and captions signals
 * read the files whose records are current from their frame records, the
 * file's own labels and words included, and the rest from rows, in one
 * request (see "Records (D5 similar switch)" below). Same people reads
 * source_character_matches, a table across files that no record holds, and
 * the looks-like pass already reads its vectors from the store's namespaces:
 * both are unchanged.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isEntityVisionProvider } from "@/lib/source/vision/entity-refs";
import { lookVectorsAt } from "@/lib/source/store/look";
import type { CurrentFiles, ReachDeps } from "@/lib/source/store/reach-read";
import { storeReadOn, storeShadowOn } from "@/lib/source/store/read-flags";
import type { FrameRecord } from "@/lib/source/store/records/types";
import type { ScopeFile, SourceStore, StoreScope } from "@/lib/source/store/store/types";
import { isStoreRetryable, isStoreUnavailable } from "@/lib/source/store/turbopuffer";
import { l2Normalize, meanVector } from "@/lib/source/vision/math";
import {
	storedSegmentModel,
	SEGMENT_CLIP_MODEL,
	searchSegmentsAcrossFiles,
	SEGMENT_CLIP_DIM,
} from "@/lib/source/vision/segments";
import { normalizeCocoLabel } from "@/lib/source/vision/coco-labels";
import { DEFAULT_LIMIT, fuseHits, MAX_LIMIT, rankFiles, tokenizeQuery } from "./fuse";
import {
	assertFileReachable,
	listReachableKeys,
	type ReachableSet,
	reachNotSearched,
} from "./reachable";
import { fileResult, readSegmentModels } from "./search";
import { describeSearchFailure, skippedFilesNote } from "./visual-runner";
import {
	type FileResult,
	type MediaSearchOutput,
	type MomentHit,
	type RawHit,
	type ReachableKey,
	reachableKeyOf,
	type VisualOutcome,
} from "./types";

/** A label or caption counts as "at tSec" this many seconds either side. */
const NEAR_SEC = 3;
/** The file's own labels looked for elsewhere: most frequent first. */
const MAX_OBJECT_LABELS = 8;
const MAX_ENTITY_LABELS = 6;
/** Caption words looked for elsewhere. */
const MAX_CAPTION_TERMS = 8;
/** A caption this far from tSec still describes it; past that the file's words stand in. */
const CAPTION_REACH_SEC = 10;
/** Hits one other file adds per signal. */
const MAX_HITS_PER_FILE = 10;
/** Windows of the file averaged when no tSec is given. */
const MAX_SELF_WINDOWS = 12;
const MATCH_ROWS = 2000;
const MOMENT_ROWS = 500;
/** One response of a file's own captions or windows; a long file has more than this. */
const ROW_PAGE = 1000;
const MOMENTS_ROW_LIMIT = 400;
const TAG_ROW_LIMIT = 1000;

const NO_OWN_INDEX = "index this file's sentences first (source_index_vision)";
const RETIRED_OWN_INDEX =
	"this file's looks-like index was made with a retired model; run the Vision Index on it again (source_index_vision)";

/** Caption words about the picture rather than what is in it. */
const CAPTION_NOISE = new Set([
	"also",
	"angle",
	"another",
	"appear",
	"appears",
	"background",
	"bottom",
	"camera",
	"center",
	"close",
	"closeup",
	"foreground",
	"frame",
	"frames",
	"image",
	"images",
	"left",
	"medium",
	"one",
	"other",
	"photo",
	"picture",
	"right",
	"scene",
	"scenes",
	"screen",
	"several",
	"shot",
	"shots",
	"show",
	"showing",
	"shown",
	"shows",
	"side",
	"slightly",
	"some",
	"static",
	"top",
	"two",
	"various",
	"video",
	"view",
	"visible",
	"while",
	"wide",
]);

export interface FindSimilarOptions {
	provider: string;
	fileId: string;
	sourceId?: string;
	/** A moment of the file, seconds on its clock; the whole file when absent. */
	tSec?: number | null;
	limit?: number;
	/** Also compare sentence-window vectors (no job: the file's own vector is stored). */
	visual?: boolean;
}

export interface FindSimilarDeps {
	assertFileReachable?: (
		supabase: SupabaseClient,
		userId: string,
		ref: { provider: string; fileId: string; sourceId?: string },
	) => Promise<ReachableKey>;
	listReachableKeys?: typeof listReachableKeys;
	/** The cross-file window search (segments.ts); a test double in tests. */
	searchSegmentsAcrossFiles?: typeof searchSegmentsAcrossFiles;
}

interface SimilarContext {
	supabase: SupabaseClient;
	self: ReachableKey;
	selfName: string;
	/** Providers the file's index rows may be stored under. */
	selfProviders: string[];
	tSec: number | null;
	others: Map<string, ReachableKey>;
	providers: string[];
	fileIds: string[];
	searchSegments?: typeof searchSegmentsAcrossFiles;
	/** The vectors of this file's windows at these starts; the source store's by default. */
	windowVectors?: typeof lookVectorsAt;
}

interface SignalOutcome {
	hits: RawHit[];
	capped?: boolean;
	visual?: VisualOutcome;
}

type Row = Record<string, unknown>;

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

function near(ctx: Pick<SimilarContext, "tSec">, t: number): boolean {
	return ctx.tSec === null || Math.abs(t - ctx.tSec) <= NEAR_SEC;
}

function formatSec(t: number): string {
	const s = Math.max(0, Math.round(t));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Best hits first, at most MAX_HITS_PER_FILE per file. */
function capPerFile(hits: RawHit[]): RawHit[] {
	const byFile = new Map<string, RawHit[]>();
	for (const hit of hits) {
		const k = reachableKeyOf(hit.provider, hit.fileId);
		const list = byFile.get(k);
		if (list) list.push(hit);
		else byFile.set(k, [hit]);
	}
	const out: RawHit[] = [];
	for (const list of byFile.values()) {
		list.sort((a, b) => b.score - a.score || a.t0 - b.t0);
		out.push(...list.slice(0, MAX_HITS_PER_FILE));
	}
	return out;
}

function rowsOf(result: { data: unknown; error: { message: string } | null }, what: string): Row[] {
	if (result.error) throw new Error(`${what}: ${result.error.message}`);
	return (Array.isArray(result.data) ? result.data : []) as Row[];
}

function personSnippet(kind: string, score: number): string {
	return kind === "face"
		? `same person (face ${score.toFixed(2)})`
		: `same look (appearance ${score.toFixed(2)})`;
}

/**
 * Same people. A row says a person cluster of `from` appears in `to` from
 * `to_t_sec`. Rows out of this file give the time in the other file; rows
 * into it say where the person shows up here, which is how a tSec picks the
 * people nearest it (the clusters first seen closest to tSec).
 */
async function people(ctx: SimilarContext): Promise<SignalOutcome> {
	const select = "from_provider, from_file_id, to_provider, to_file_id, to_t_sec, score, kind";
	const [outgoing, incoming] = await Promise.all([
		ctx.supabase
			.from("source_character_matches")
			.select(select)
			.in("from_provider", ctx.selfProviders)
			.eq("from_file_id", ctx.self.fileId)
			.limit(MATCH_ROWS),
		ctx.supabase
			.from("source_character_matches")
			.select(select)
			.in("to_provider", ctx.selfProviders)
			.eq("to_file_id", ctx.self.fileId)
			.limit(MATCH_ROWS),
	]);
	const out = rowsOf(outgoing, "character matches").filter(
		(r) =>
			!isEntityVisionProvider(text(r.to_provider)) &&
			ctx.others.has(reachableKeyOf(text(r.to_provider), text(r.to_file_id))),
	);
	const into = rowsOf(incoming, "character matches").filter(
		(r) =>
			!isEntityVisionProvider(text(r.from_provider)) &&
			ctx.others.has(reachableKeyOf(text(r.from_provider), text(r.from_file_id))),
	);

	let keep: Set<string> | null = null;
	if (ctx.tSec !== null && into.length) {
		const tSec = ctx.tSec;
		const nearest = Math.min(...into.map((r) => Math.abs(num(r.to_t_sec) - tSec)));
		keep = new Set(
			into
				.filter((r) => Math.abs(num(r.to_t_sec) - tSec) <= nearest + NEAR_SEC)
				.map((r) => reachableKeyOf(text(r.from_provider), text(r.from_file_id))),
		);
	}

	const hits: RawHit[] = [];
	const timed = new Set<string>();
	for (const r of out) {
		const provider = text(r.to_provider);
		const fileId = text(r.to_file_id);
		const k = reachableKeyOf(provider, fileId);
		if (keep && !keep.has(k)) continue;
		timed.add(k);
		const score = clamp01(num(r.score));
		const t = num(r.to_t_sec);
		hits.push({
			provider,
			fileId,
			t0: t,
			t1: t,
			source: "entity",
			score,
			snippet: personSnippet(text(r.kind), score),
		});
	}
	// Matched only the other way: the person is in that file, time unknown.
	for (const r of into) {
		const provider = text(r.from_provider);
		const fileId = text(r.from_file_id);
		const k = reachableKeyOf(provider, fileId);
		if ((keep && !keep.has(k)) || timed.has(k)) continue;
		const score = clamp01(num(r.score));
		hits.push({
			provider,
			fileId,
			t0: 0,
			t1: 0,
			source: "entity",
			score,
			snippet: personSnippet(text(r.kind), score),
		});
	}
	return { hits: capPerFile(hits) };
}

function topLabels(
	counts: Map<string, { label: string; count: number; best: number }>,
	max: number,
): string[] {
	return [...counts.values()]
		.sort((a, b) => b.count - a.count || b.best - a.best || (a.label < b.label ? -1 : 1))
		.slice(0, max)
		.map((c) => c.label);
}

function countLabel(
	counts: Map<string, { label: string; count: number; best: number }>,
	label: string,
	score: number,
) {
	const entry = counts.get(label);
	if (entry) {
		entry.count++;
		entry.best = Math.max(entry.best, score);
	} else {
		counts.set(label, { label, count: 1, best: score });
	}
}

/** The labels of this file near tSec that are looked for elsewhere. */
interface OwnLabels {
	objectLabels: string[];
	entityLabels: string[];
}

/**
 * This file's labels near tSec: its object and entity tags (from its frame
 * records when given, else its rows) and the objects matched to it, most
 * frequent first.
 */
async function ownLabels(ctx: SimilarContext, fromRecords?: { objects: Row[]; entities: Row[] }): Promise<OwnLabels> {
	const forFile = (table: string, columns: string, limit: number) =>
		ctx.supabase
			.from(table)
			.select(columns)
			.in("provider", ctx.selfProviders)
			.eq("provider_file_id", ctx.self.fileId)
			.limit(limit);
	const [objectRows, linkedRows, entityRows] = await Promise.all([
		fromRecords ? fromRecords.objects : forFile("source_object_tags", "label, t_sec, score", MATCH_ROWS).then((r) => rowsOf(r, "object tags")),
		forFile("source_object_file_matches", "coco_label, t_sec, score", MOMENT_ROWS).then((r) => rowsOf(r, "object matches")),
		fromRecords ? fromRecords.entities : forFile("source_entity_tags", "label, kind, t_sec, score", TAG_ROW_LIMIT).then((r) => rowsOf(r, "entity tags")),
	]);
	return pickLabels(ctx, objectRows, linkedRows, entityRows);
}

/** The most frequent object and entity labels near tSec among these rows (a person is the face signal's). */
function pickLabels(ctx: Pick<SimilarContext, "tSec">, objectRows: readonly Row[], linkedRows: readonly Row[], entityRows: readonly Row[]): OwnLabels {
	const objects = new Map<string, { label: string; count: number; best: number }>();
	for (const r of objectRows) {
		const label = normalizeCocoLabel(text(r.label));
		// Everyone has people in them; same people is the face signal.
		if (!label || label === "person" || !near(ctx, num(r.t_sec))) continue;
		countLabel(objects, label, num(r.score));
	}
	for (const r of linkedRows) {
		const label = normalizeCocoLabel(text(r.coco_label));
		if (!label || label === "person" || !near(ctx, num(r.t_sec))) continue;
		countLabel(objects, label, num(r.score));
	}
	const entities = new Map<string, { label: string; count: number; best: number }>();
	for (const r of entityRows) {
		const label = text(r.label).trim().toLowerCase();
		if (label.length < 2 || !near(ctx, num(r.t_sec))) continue;
		countLabel(entities, label, num(r.score));
	}
	return { objectLabels: topLabels(objects, MAX_OBJECT_LABELS), entityLabels: topLabels(entities, MAX_ENTITY_LABELS) };
}

/** Same objects and named entities: this file's labels, looked for in the others. */
async function labels(ctx: SimilarContext): Promise<SignalOutcome> {
	return tagsFor(ctx, await ownLabels(ctx));
}

/** The other files' tags with these labels (search_tags over `ctx.others`). */
async function tagsFor(ctx: SimilarContext, own: OwnLabels): Promise<SignalOutcome> {
	const { objectLabels, entityLabels } = own;
	const terms = [...new Set([...objectLabels, ...entityLabels])];
	if (terms.length === 0) return { hits: [] };

	const { data, error } = await ctx.supabase.rpc("search_tags", {
		p_providers: ctx.providers,
		p_file_ids: ctx.fileIds,
		p_terms: terms,
		p_from: null,
		p_to: null,
		p_limit: TAG_ROW_LIMIT,
	});
	if (error) throw new Error(`search_tags: ${error.message}`);
	const rows = (Array.isArray(data) ? data : []) as Row[];
	const objectSet = new Set(objectLabels);
	const hits: RawHit[] = [];
	for (const row of rows) {
		const provider = text(row.provider);
		const fileId = text(row.file_id);
		if (!ctx.others.has(reachableKeyOf(provider, fileId))) continue;
		const label = text(row.label);
		const kind = text(row.kind);
		const t = num(row.t_sec);
		if (kind === "object") {
			if (!objectSet.has(normalizeCocoLabel(label))) continue;
			hits.push({
				provider,
				fileId,
				t0: t,
				t1: t,
				source: "object",
				score: clamp01(num(row.score)),
				snippet: `also has: ${label}`,
			});
			continue;
		}
		const lower = label.toLowerCase();
		if (!entityLabels.some((e) => lower.includes(e))) continue;
		hits.push({
			provider,
			fileId,
			t0: t,
			t1: t,
			source: "entity",
			score: clamp01(num(row.score)),
			snippet: `same ${kind || "entity"}: ${label}`,
		});
	}
	return { hits: capPerFile(hits), capped: rows.length >= TAG_ROW_LIMIT };
}

function captionWords(row: Row): string[] {
	return tokenizeQuery(
		[text(row.caption), text(row.setting), text(row.action)].join(" "),
	).filter((w) => !CAPTION_NOISE.has(w) && !/^\d+$/.test(w));
}

/** The words that describe the moment at tSec (a caption within CAPTION_REACH_SEC), or the file as a whole. */
function captionTerms(ctx: Pick<SimilarContext, "tSec">, rows: Row[]): string[] {
	if (ctx.tSec !== null) {
		const tSec = ctx.tSec;
		const distance = (r: Row) => {
			const t0 = num(r.t_sec);
			const t1 = Math.max(t0, num(r.t_end_sec ?? r.t_sec));
			return tSec < t0 ? t0 - tSec : tSec > t1 ? tSec - t1 : 0;
		};
		const nearest = [...rows].sort((a, b) => distance(a) - distance(b))[0];
		if (nearest && distance(nearest) <= CAPTION_REACH_SEC) {
			return captionWords(nearest).slice(0, MAX_CAPTION_TERMS);
		}
	}
	const frequency = new Map<string, { count: number; first: number }>();
	let order = 0;
	for (const row of rows) {
		for (const word of new Set(captionWords(row))) {
			const entry = frequency.get(word);
			if (entry) entry.count++;
			else frequency.set(word, { count: 1, first: order++ });
		}
	}
	return [...frequency.entries()]
		.sort(([, a], [, b]) => b.count - a.count || a.first - b.first)
		.slice(0, MAX_CAPTION_TERMS)
		.map(([word]) => word);
}

/** Every caption of the file, by time: the terms should describe all of it, not its opening. */
async function ownCaptionRows(ctx: SimilarContext): Promise<Row[]> {
	const own: Row[] = [];
	for (let from = 0; ; from += ROW_PAGE) {
		const read = await ctx.supabase
			.from("source_moments")
			.select("t_sec, t_end_sec, caption, setting, action")
			.in("provider", ctx.selfProviders)
			.eq("provider_file_id", ctx.self.fileId)
			.order("t_sec")
			.order("id")
			.range(from, from + ROW_PAGE - 1);
		const page = rowsOf(read, "moments");
		own.push(...page);
		if (page.length < ROW_PAGE) break;
	}
	return own;
}

/** Same caption: other files' moments described with this one's words, scored by how many of them. */
async function captions(ctx: SimilarContext): Promise<SignalOutcome> {
	return momentsFor(ctx, captionTerms(ctx, await ownCaptionRows(ctx)));
}

/** The other files' moments with these words (search_moments over `ctx.others`, the words joined by `or`). */
async function momentsFor(ctx: SimilarContext, terms: string[]): Promise<SignalOutcome> {
	if (terms.length === 0) return { hits: [] };
	const { data, error } = await ctx.supabase.rpc("search_moments", {
		p_providers: ctx.providers,
		p_file_ids: ctx.fileIds,
		p_q: terms.join(" or "),
		p_from: null,
		p_to: null,
		p_limit: MOMENTS_ROW_LIMIT,
	});
	if (error) throw new Error(`search_moments: ${error.message}`);
	const rows = (Array.isArray(data) ? data : []) as Row[];
	const wanted = Math.min(terms.length, 4);
	const hits: RawHit[] = [];
	for (const row of rows) {
		const provider = text(row.provider);
		const fileId = text(row.file_id);
		if (!ctx.others.has(reachableKeyOf(provider, fileId))) continue;
		const snippet = text(row.snippet);
		const highlighted = new Set(
			[...snippet.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1].trim().toLowerCase()),
		);
		hits.push({
			provider,
			fileId,
			t0: num(row.t0),
			t1: num(row.t1),
			source: "caption",
			score: clamp01(highlighted.size / wanted),
			snippet,
			stillUrl: text(row.still_url) || null,
		});
	}
	return { hits: capPerFile(hits), capped: rows.length >= MOMENTS_ROW_LIMIT };
}

/** Looks like it: the file's own window vector (nearest tSec, else a spread of them) against the others'. */
async function lookalike(ctx: SimilarContext): Promise<SignalOutcome> {
	const none = (reason: string): SignalOutcome => ({
		hits: [],
		visual: { status: "none", reason },
	});
	const index = await ctx.supabase
		.from("source_segment_index")
		.select("provider, status, model")
		.in("provider", ctx.selfProviders)
		.eq("provider_file_id", ctx.self.fileId);
	const done = rowsOf(index, "sentence index").find((r) => r.status === "done");
	if (!done) return none(NO_OWN_INDEX);
	// Windows of the retired model are not compared with anything.
	if (storedSegmentModel(done.model) !== SEGMENT_CLIP_MODEL) return none(RETIRED_OWN_INDEX);
	const model = SEGMENT_CLIP_MODEL;
	const provider = text(done.provider) || ctx.self.provider;
	const windows: Row[] = [];
	for (let from = 0; ; from += ROW_PAGE) {
		const listed = await ctx.supabase
			.from("source_segment_embeddings")
			.select("id, t0, t1")
			.eq("provider", provider)
			.eq("provider_file_id", ctx.self.fileId)
			.eq("model", model)
			.order("t0")
			.range(from, from + ROW_PAGE - 1);
		const page = rowsOf(listed, "sentence windows");
		windows.push(...page);
		if (page.length < ROW_PAGE) break;
	}
	if (windows.length === 0) return none(NO_OWN_INDEX);
	let picked: Row[];
	if (ctx.tSec !== null) {
		const tSec = ctx.tSec;
		const distance = (w: Row) => {
			const t0 = num(w.t0);
			const t1 = Math.max(t0, num(w.t1));
			return tSec < t0 ? t0 - tSec : tSec > t1 ? tSec - t1 : 0;
		};
		picked = [[...windows].sort((a, b) => distance(a) - distance(b))[0]];
	} else {
		const step = Math.max(1, windows.length / MAX_SELF_WINDOWS);
		picked = [];
		for (let i = 0; i < windows.length && picked.length < MAX_SELF_WINDOWS; i += step) {
			picked.push(windows[Math.floor(i)]);
		}
	}
	// The vectors live in the source store; the rows above say which windows exist.
	const dim = SEGMENT_CLIP_DIM;
	const vectors = (
		await (ctx.windowVectors ?? lookVectorsAt)(
			{ provider, fileId: ctx.self.fileId },
			picked.map((w) => num(w.t0)),
		)
	)
		.map((w) => w.embedding ?? [])
		.filter((v) => v.length === dim);
	if (vectors.length === 0) return none(NO_OWN_INDEX);
	const embedding = vectors.length === 1 ? l2Normalize(vectors[0]) : meanVector(vectors);

	const indexed = await readSegmentModels(ctx.supabase, ctx.others.values());
	const same = indexed.filter((f) => f.model === model);
	const skippedFiles = indexed.length - same.length;
	if (same.length === 0) {
		return none(skippedFilesNote(skippedFiles) ?? "no other file has a looks-like index");
	}
	const search = () =>
		(ctx.searchSegments ?? searchSegmentsAcrossFiles)({
			supabase: ctx.supabase,
			providers: same.map((f) => f.provider),
			fileIds: same.map((f) => f.fileId),
			embedding,
			model,
		});
	// One more try when the store did not answer in time or failed on its
	// side. The breaker (lib/source/store/turbopuffer.ts) is the one policy
	// over both tries: a search it did not send is not tried again (not
	// retryable), and a retry after the failure that opened it fails at once.
	let found: Awaited<ReturnType<typeof searchSegmentsAcrossFiles>>;
	try {
		found = await search();
	} catch (e) {
		if (!isStoreRetryable(e)) throw e;
		console.warn("[media_find_similar] looks-like search failed; trying once more", e);
		found = await search();
	}
	const label =
		ctx.tSec !== null
			? `looks like ${ctx.selfName} at ${formatSec(ctx.tSec)}`
			: `looks like ${ctx.selfName}`;
	const hits: RawHit[] = found
		.filter((w) => ctx.others.has(reachableKeyOf(w.provider, w.fileId)))
		.map((w) => ({
			provider: w.provider,
			fileId: w.fileId,
			t0: w.t0,
			t1: w.t1,
			source: "visual" as const,
			score: clamp01(w.score),
			snippet: label,
		}));
	const skippedNote = skippedFilesNote(skippedFiles);
	return {
		hits: capPerFile(hits),
		visual: { status: "done", model, skippedFiles, ...(skippedNote ? { skippedNote } : {}) },
	};
}

function clampLimit(limit: unknown): number {
	if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/* ------------------------------------------------------------------ */
/*  Records (D5 similar switch)                                        */
/* ------------------------------------------------------------------ */

/**
 * SOURCE_STORE_READ=similar: what the records answer. The labels and
 * captions signals read the file's own tags and captions from its frame
 * records when they are current, and the other files' tags and captions from
 * theirs (records.ts similarLabelRecords, similarCaptionRecords); the rows
 * answer every other file in the same request. Same people stays rows
 * (source_character_matches is a cross-file table no record holds), and so
 * do the objects matched to the file (source_object_file_matches) and the
 * looks-like pass: its vectors are already the store's, and the index status
 * and window list it reads are not in a record.
 */
const RECORD_SIGNALS: ReadonlySet<RawHit["source"]> = new Set<RawHit["source"]>(["object", "entity", "caption"]);

interface SimilarSplit {
	rr: typeof import("@/lib/source/store/reach-read");
	matchers: typeof import("./records");
	deps: ReachDeps;
	current: CurrentFiles;
	store: SourceStore;
	/** This file's scope entry when its records are current. */
	selfFile: ScopeFile | null;
	/** Its frames, read once for both signals; null when its rows answer. */
	frames: Promise<FrameRecord[] | null>;
	/** Current files other than this one: their tags and captions answer from records. */
	others: ScopeFile[];
	/** The other files whose rows answer. */
	rowsCtx: SimilarContext;
	/** A shadow read: records only, nothing read from rows again, a records failure thrown. */
	shadow: boolean;
	/** The reread of the marks the labels and captions signals share. */
	marks: SharedReread;
}

/** A signal's place in the shared reread of the marks. */
export interface RereadTurn {
	/** Its records read is over, answered or not (or it never got to one). Any number of calls. */
	done(): void;
	/** The files whose marks moved since the request first read them (calls done first). */
	moved(): Promise<Set<string>>;
}

/**
 * One reread of the marks for the signals of a request, where each read them
 * again after its own records (lib/source/store/reach-read.ts changedSince):
 * signals that join together (labels and captions join in the same tick)
 * share a round, whose reread starts once every one of them is done and the
 * first asks, so it still follows every records read of the round and a
 * write that began during any of them is seen. A signal that joins once its
 * round is over starts a new one, never taking a reread made before its own
 * records; a signal alone in a round waits for nobody.
 */
export interface SharedReread {
	join(): RereadTurn;
}

interface RereadRound {
	/** Signals of the round not done yet. */
	open: number;
	/** Every signal of the round is done: one that joins now starts a new round. */
	over: boolean;
	release: () => void;
	ready: Promise<void>;
	answer: Promise<Set<string>> | null;
}

export function sharedReread(reread: () => Promise<Set<string>>): SharedReread {
	const newRound = (): RereadRound => {
		let release: () => void = () => undefined;
		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});
		return { open: 0, over: false, release, ready, answer: null };
	};
	let round = newRound();
	return {
		join() {
			if (round.over) round = newRound();
			const r = round;
			r.open += 1;
			let left = false;
			const done = () => {
				if (left) return;
				left = true;
				r.open -= 1;
				if (r.open === 0) {
					r.over = true;
					r.release();
				}
			};
			return {
				done,
				moved() {
					done();
					r.answer ??= r.ready.then(reread);
					return r.answer;
				},
			};
		},
	};
}

/** The context with only these of its other files. */
function withOthers(ctx: SimilarContext, others: Map<string, ReachableKey>): SimilarContext {
	return {
		...ctx,
		others,
		providers: [...others.values()].map((k) => k.provider),
		fileIds: [...others.values()].map((k) => k.fileId),
	};
}

/** The other files reached through these scope files' addresses. */
function othersOf(ctx: SimilarContext, files: readonly ScopeFile[]): Map<string, ReachableKey> {
	const out = new Map<string, ReachableKey>();
	for (const f of files) {
		for (const a of f.addresses) {
			const k = reachableKeyOf(a.provider, a.fileId);
			const key = ctx.others.get(k);
			if (key) out.set(k, key);
		}
	}
	return out;
}

/** Which files answer from records in this request; null when none do (counted by the caller). Throws when the gate or the store refuses. */
async function similarSplit(
	ctx: SimilarContext,
	userId: string,
	reach: ReachableSet,
	shadow: boolean,
): Promise<SimilarSplit | null> {
	const [rr, matchers] = await Promise.all([import("@/lib/source/store/reach-read"), import("./records")]);
	const deps = rr.reachDeps();
	const current = await rr.currentFiles(ctx.supabase, userId, reach, {}, deps);
	if (!shadow) {
		rr.reachCount("similar", "files: records", deps, current.files.length);
		rr.reachCount("similar", "files: rows", deps, Math.max(0, reach.keys.size - current.addresses.size));
		rr.countNotCurrent("similar", current, deps);
	}
	if (current.files.length === 0) return null;
	const store = rr.storeOf(deps);
	const selfFile = current.files.find((f) => f.addresses.some((a) => a.provider === ctx.self.provider && a.fileId === ctx.self.fileId)) ?? null;
	const others = current.files.filter((f) => f !== selfFile && f.addresses.some((a) => ctx.others.has(reachableKeyOf(a.provider, a.fileId))));
	const frames = selfFile
		? matchers.ownFrames(store, current.scope, selfFile).catch((e: unknown) => {
				rr.reachCount("similar", `own rows: ${rr.whyRows(e)}`, deps);
				return null;
			})
		: Promise.resolve(null);
	const rowsOthers = new Map([...ctx.others].filter(([k]) => !current.addresses.has(k)));
	const marks = sharedReread(async () => (await rr.changedSince(ctx.supabase, current)).files);
	return { rr, matchers, deps, current, store, selfFile, frames, others, rowsCtx: withOthers(ctx, shadow ? new Map() : rowsOthers), shadow, marks };
}

/** The split for a read, or null when the request reads rows: nothing is current, or the gate or the store refused (counted). */
async function similarSplitOrRows(ctx: SimilarContext, userId: string, reach: ReachableSet): Promise<SimilarSplit | null> {
	const rr = await import("@/lib/source/store/reach-read");
	const deps = rr.reachDeps();
	try {
		const split = await similarSplit(ctx, userId, reach, false);
		if (!split) rr.reachCount("similar", "rows: nothing current", deps);
		return split;
	} catch (e) {
		rr.reachCount("similar", `rows: ${rr.whyRows(e)}`, deps);
		return null;
	}
}

/** A signal's two halves: what its rows read for some files, what its records read for the current ones. */
interface SignalHalves {
	rows: (ctx: SimilarContext) => Promise<SignalOutcome>;
	records: () => Promise<{ hits: Array<RawHit & { file: string }>; capped: boolean; odd: Set<string> }>;
	/** The whole signal from rows, when the file's own records turn out stale. */
	whole: () => Promise<SignalOutcome>;
	/** The file's own labels or words came from its records. */
	ownFromRecords: boolean;
}

/**
 * One signal over both halves, side by side: the rows for the other files
 * that are not current, the records for the rest. Files the records give
 * back (a write began while they were read, a record of a shape this code
 * does not know) read rows; every current file does when the store does not
 * answer. `answered` names the files the records answered. `turn` is the
 * signal's place in the request's one reread of the marks (split.marks).
 */
async function mixedSignal(
	ctx: SimilarContext,
	split: SimilarSplit,
	half: SignalHalves,
	turn: RereadTurn,
): Promise<SignalOutcome & { answered: Set<string> }> {
	const { rr, deps } = split;
	const none: SignalOutcome = { hits: [] };
	const [rows, records] = await Promise.all([
		split.rowsCtx.others.size > 0 ? half.rows(split.rowsCtx) : Promise.resolve(none),
		(async () => {
			try {
				const got = await half.records();
				// A write that began while this signal's records (or the other's) were read: those files answer from rows.
				const moved = await turn.moved();
				return { got, moved, error: null };
			} catch (e) {
				turn.done();
				return { got: null, moved: new Set<string>(), error: e };
			}
		})(),
	]);
	if (!records.got) {
		if (split.shadow) throw records.error;
		rr.reachCount("similar", `rows: ${rr.whyRows(records.error)}`, deps);
		const all = othersOf(ctx, split.others);
		const again = all.size > 0 ? await half.rows(withOthers(ctx, all)) : none;
		return { hits: [...rows.hits, ...again.hits], capped: rows.capped || again.capped, answered: new Set() };
	}
	const { got, moved } = records;
	if (half.ownFromRecords && split.selfFile && moved.has(split.selfFile.key)) {
		if (split.shadow) throw new rr.RowsInstead("changed");
		rr.reachCount("similar", "rows: changed", deps);
		return { ...(await half.whole()), answered: new Set() };
	}
	const drop = new Set([...got.odd, ...moved]);
	const answered = new Set(split.others.map((f) => f.key).filter((k) => !drop.has(k)));
	const hits: RawHit[] = [];
	for (const { file, ...hit } of got.hits) {
		if (answered.has(file) && ctx.others.has(reachableKeyOf(hit.provider, hit.fileId))) hits.push(hit);
	}
	const back = split.others.filter((f) => drop.has(f.key));
	let again = none;
	if (back.length > 0) {
		rr.reachCount("similar", "files: rows (changed or shape)", deps, back.length);
		if (!split.shadow) again = await half.rows(withOthers(ctx, othersOf(ctx, back)));
	}
	rr.reachCount("similar", "records", deps);
	return { hits: [...rows.hits, ...capPerFile(hits), ...again.hits], capped: rows.capped || got.capped || again.capped, answered };
}

/** Same objects and named entities, with the current files' tags read from records. */
async function labelsMixed(ctx: SimilarContext, split: SimilarSplit): Promise<SignalOutcome & { answered: Set<string> }> {
	// Joined before the first await, so the captions signal started beside it shares the round.
	const turn = split.marks.join();
	try {
		const frames = await split.frames;
		const own = await ownLabels(ctx, frames ? split.matchers.labelRowsOfFrames(frames) : undefined);
		return await mixedSignal(
			ctx,
			split,
			{
				rows: (c) => tagsFor(c, own),
				records: () =>
					split.matchers.similarLabelRecords({ store: split.store, scope: split.current.scope, files: split.others, objectLabels: own.objectLabels, entityLabels: own.entityLabels }),
				whole: () => labels(ctx),
				ownFromRecords: frames !== null,
			},
			turn,
		);
	} finally {
		// A signal that failed before its records read must not hold the other's reread.
		turn.done();
	}
}

/** Same caption, with the current files' captions read from records. */
async function captionsMixed(ctx: SimilarContext, split: SimilarSplit): Promise<SignalOutcome & { answered: Set<string> }> {
	const turn = split.marks.join();
	try {
		const frames = await split.frames;
		const terms = captionTerms(ctx, frames ? split.matchers.captionRowsOfFrames(frames) : await ownCaptionRows(ctx));
		return await mixedSignal(
			ctx,
			split,
			{
				rows: (c) => momentsFor(c, terms),
				records: () => split.matchers.similarCaptionRecords({ store: split.store, scope: split.current.scope, files: split.others, terms }),
				whole: () => captions(ctx),
				ownFromRecords: frames !== null,
			},
			turn,
		);
	} finally {
		turn.done();
	}
}

/**
 * Find-similar's labels and captions signals over records alone, every
 * other whole file of a sealed scope compared: what
 * scripts/store-baselines/records-reader.ts runs against a baseline's bundle,
 * so `--compare --reader records` checks this code. What only rows hold is
 * left out (same people, the objects matched to the file), and the
 * looks-like pass is not run, as in the baseline's rows run. Throws when the
 * file's frames cannot answer.
 */
export async function similarOverRecords(input: {
	store: SourceStore;
	scope: StoreScope;
	self: { provider: string; fileId: string };
	tSec: number | null;
	names?: ReachableSet["names"];
}): Promise<MomentHit[]> {
	const matchers = await import("./records");
	const whole = [...input.scope.files.values()].filter((f) => !f.ranges && f.addresses.length === 1 && f.addresses[0].offsetMs === 0);
	const isSelf = (f: ScopeFile) => f.addresses.some((a) => a.fileId === input.self.fileId);
	const selfFile = whole.find((f) => f.addresses.some((a) => a.provider === input.self.provider && a.fileId === input.self.fileId));
	if (!selfFile) throw new Error("the file has no whole records in the scope");
	const frames = await matchers.ownFrames(input.store, input.scope, selfFile);
	const ctx = { tSec: input.tSec };
	const rows = matchers.labelRowsOfFrames(frames);
	const own = pickLabels(ctx, rows.objects, [], rows.entities);
	const terms = captionTerms(ctx, matchers.captionRowsOfFrames(frames));
	const others = whole.filter((f) => !isSelf(f));
	const [tags, words] = await Promise.all([
		own.objectLabels.length || own.entityLabels.length
			? matchers.similarLabelRecords({ store: input.store, scope: input.scope, files: others, objectLabels: own.objectLabels, entityLabels: own.entityLabels })
			: null,
		terms.length ? matchers.similarCaptionRecords({ store: input.store, scope: input.scope, files: others, terms }) : null,
	]);
	const strip = (hits: ReadonlyArray<RawHit & { file: string }>): RawHit[] => hits.map(({ file: _file, ...hit }) => hit);
	const raw = [...capPerFile(strip(tags?.hits ?? [])), ...capPerFile(strip(words?.hits ?? []))];
	return fuseHits(raw, { limit: MAX_LIMIT, names: input.names });
}

/**
 * SOURCE_STORE_READ_SHADOW=similar: after the reply, the labels and captions
 * signals with the current files read from records, fused with the rows'
 * other signals, scored against the rows' moments with the baselines'
 * metrics. Logs metrics only. Never throws.
 */
async function shadowSimilar(
	ctx: SimilarContext,
	userId: string,
	reach: ReachableSet,
	rows: { raw: readonly RawHit[]; fused: MomentHit[] },
): Promise<void> {
	const rr = await import("@/lib/source/store/reach-read");
	const deps = rr.reachDeps();
	await rr.afterReply(async () => {
		try {
			const split = await similarSplit(ctx, userId, reach, true);
			if (!split) {
				rr.reachCount("similar", "shadow: rows only (nothing current)", deps);
				return;
			}
			const [tags, words] = await Promise.all([labelsMixed(ctx, split), captionsMixed(ctx, split)]);
			const answered = new Set<string>();
			for (const f of split.others) {
				if (!tags.answered.has(f.key) || !words.answered.has(f.key)) continue;
				for (const a of f.addresses) answered.add(reachableKeyOf(a.provider, a.fileId));
			}
			// Own labels from the file's records change what the rows' hits would be too; only the files the records answered are swapped.
			const mixed = rows.raw.filter((h) => !(RECORD_SIGNALS.has(h.source) && answered.has(reachableKeyOf(h.provider, h.fileId))));
			for (const hit of [...tags.hits, ...words.hits]) if (answered.has(reachableKeyOf(hit.provider, hit.fileId))) mixed.push(hit);
			const fused = fuseHits(mixed, { limit: MAX_LIMIT, names: reach.names });
			const files = split.others.filter((f) => tags.answered.has(f.key) && words.answered.has(f.key)).length;
			rr.shadowReport("similar", split.matchers.momentsAnswer("similar", rows.fused), split.matchers.momentsAnswer("similar", fused), { current: files, files: split.current.scope.files.size }, deps);
		} catch (e) {
			rr.reachCount("similar", `shadow: rows only (${rr.whyRows(e)})`, deps);
		}
	}, deps);
}

/**
 * Files and moments like this one, best first. Throws McpToolError 404 when
 * the caller cannot reach the file. Each signal that fails is logged, left
 * out and named in `notSearched`, as media_search names its passes, and so is
 * each source of the caller's files that could not be listed ("My Files"
 * during a HighLevel rate limit, reachNotSearched): its files were not
 * compared. `visual` says what happened to the vector comparison when asked
 * for (skipped while the store's breaker holds reads).
 */
export async function findSimilar(
	supabase: SupabaseClient,
	userId: string,
	opts: FindSimilarOptions,
	deps: FindSimilarDeps = {},
): Promise<MediaSearchOutput> {
	const limit = clampLimit(opts.limit);
	const tSec =
		typeof opts.tSec === "number" && Number.isFinite(opts.tSec)
			? Math.max(0, opts.tSec)
			: null;
	const self = await (deps.assertFileReachable ?? assertFileReachable)(
		supabase,
		userId,
		{ provider: opts.provider, fileId: opts.fileId, sourceId: opts.sourceId },
	);
	const reach = await (deps.listReachableKeys ?? listReachableKeys)(supabase, userId, {});
	// A source of the set that failed: its files were not compared, and the answer says so.
	const unlisted = reachNotSearched(reach);
	const selfKey = reachableKeyOf(self.provider, self.fileId);
	// The file under any provider it is also listed as (an index row's own spelling).
	const others = new Map(
		[...reach.keys].filter(([, key]) => key.fileId !== self.fileId && key.fileId !== opts.fileId),
	);
	if (others.size === 0) {
		return {
			results: [],
			moments: [],
			truncated: reach.truncated,
			...(unlisted.length > 0 ? { notSearched: unlisted } : {}),
			...(opts.visual
				? { visual: { status: "none", reason: "no other file to compare" } }
				: {}),
		};
	}
	const ctx: SimilarContext = {
		supabase,
		self,
		selfName: reach.keys.get(selfKey)?.name || self.name || "this file",
		selfProviders: [...new Set([self.provider, opts.provider].filter(Boolean))],
		tSec,
		others,
		providers: [...others.values()].map((k) => k.provider),
		fileIds: [...others.values()].map((k) => k.fileId),
		searchSegments: deps.searchSegmentsAcrossFiles,
	};

	// D5 (SOURCE_STORE_READ=similar): the files whose records are current answer
	// the labels and captions signals from records, the rest from rows.
	const split = storeReadOn("similar") ? await similarSplitOrRows(ctx, userId, reach) : null;
	const jobs: Array<[string, () => Promise<SignalOutcome>]> = [
		["people", () => people(ctx)],
		["labels", () => (split ? labelsMixed(ctx, split) : labels(ctx))],
		["captions", () => (split ? captionsMixed(ctx, split) : captions(ctx))],
	];
	if (opts.visual) jobs.push(["visual", () => lookalike(ctx)]);
	const settled = await Promise.allSettled(jobs.map(([, run]) => run()));

	const truncated = reach.truncated;
	let moreMatches = false;
	let visual: VisualOutcome | undefined;
	const notSearched: string[] = [...unlisted];
	const raw: RawHit[] = [];
	for (let i = 0; i < settled.length; i++) {
		const outcome = settled[i];
		const label = jobs[i][0];
		if (outcome.status === "rejected") {
			const unavailable = isStoreUnavailable(outcome.reason);
			if (unavailable) console.warn(`[media_find_similar] ${label} skipped: ${outcome.reason.message}`);
			else console.warn(`[media_find_similar] ${label} failed`, outcome.reason);
			notSearched.push(label);
			if (label === "visual") {
				visual = {
					status: "none",
					reason: unavailable
						? `the looks-like comparison was skipped: ${outcome.reason.message}`
						: `the looks-like comparison failed: ${describeSearchFailure(outcome.reason)}`,
				};
			}
			continue;
		}
		raw.push(...outcome.value.hits);
		if (outcome.value.capped) moreMatches = true;
		if (outcome.value.visual) visual = outcome.value.visual;
	}

	const fused = fuseHits(raw, { limit: MAX_LIMIT, names: reach.names });
	if (!split && storeShadowOn("similar")) await shadowSimilar(ctx, userId, reach, { raw, fused });
	const results: FileResult[] = [];
	for (const [k, entry] of rankFiles(fused)) {
		const key = others.get(k);
		if (!key) continue;
		results.push(
			fileResult(key, entry.best.matchedOn[0] ?? "entity", {
				snippet: entry.best.snippet,
				momentCount: entry.count,
				score: entry.score,
			}),
		);
		if (results.length >= limit) break;
	}
	return {
		results,
		moments: fused.slice(0, limit),
		truncated,
		...(moreMatches ? { moreMatches: true } : {}),
		...(notSearched.length > 0 ? { notSearched } : {}),
		...(visual ? { visual } : {}),
	};
}
