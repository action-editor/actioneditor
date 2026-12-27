/**
 * Sentence-search windows. Their status is not the face/object index.
 * A file already marked done for faces still gets this pass once.
 */

import { putLookWindows, searchLookWindows } from "@/lib/source/store/look";
import { isStoreUnavailable } from "@/lib/source/store/turbopuffer";
import type { SupabaseClient } from "@supabase/supabase-js";
import { asciiKey, typedWords } from "../../linking/text";
import { DEFAULT_LIMIT, fuseHits, MAX_LIMIT } from "../../media/search/fuse";
import type { RawHit } from "../../media/search/types";
import { visionStrideSec } from "./density";
import { saveIndexRows } from "./index-row";

export const SEGMENT_WINDOW_SEC = 4;
/** Times listed across each window. */
export const SEGMENT_FRAMES = 8;
/** Of those, the frames that are embedded (first and last included). */
export const SEGMENT_EMBED_FRAMES = 4;

/**
 * The model that makes sentence windows, everywhere: CLIP ViT-B/32 with the
 * same 8-bit weights and the same recipe in a tab (browser-clip), in an
 * editor box's Chrome and on a vision box (workers/ai-image-video/src/segment-embed.mjs),
 * so a file indexed in one place is searched from any other.
 *
 * Cosmos-Embed1 made the windows on the vision boxes until 2026-11-14.
 * Nothing makes or reads those rows any more: a file that has only them
 * counts as not indexed, and a search of it starts a CLIP pass. The name
 * stays so stored rows and index rows can be told apart.
 */
export const SEGMENT_CLIP_MODEL = "clip_vit_b32";
export const SEGMENT_LEGACY_MODEL = "cosmos_embed1_224p";
export const SEGMENT_CLIP_DIM = 512;
export const SEGMENT_DIM = SEGMENT_CLIP_DIM;
export type SegmentModel = typeof SEGMENT_LEGACY_MODEL | typeof SEGMENT_CLIP_MODEL;

/** The model a job, a result or a chunk names: CLIP unless it says the retired one. */
export function parseSegmentModel(raw: unknown): SegmentModel {
	return raw === SEGMENT_LEGACY_MODEL ? SEGMENT_LEGACY_MODEL : SEGMENT_CLIP_MODEL;
}

/** The model of a stored index row: one without a name predates CLIP. */
export function storedSegmentModel(raw: unknown): SegmentModel {
	return raw === SEGMENT_CLIP_MODEL ? SEGMENT_CLIP_MODEL : SEGMENT_LEGACY_MODEL;
}

export function isClipSegmentModel(raw: unknown): boolean {
	return raw === SEGMENT_CLIP_MODEL;
}

export function segmentDim(model: SegmentModel): number {
	return model === SEGMENT_CLIP_MODEL ? SEGMENT_CLIP_DIM : 256;
}

/** The two tools every sentence-window runner answers with CLIP. */
export function isSegmentTool(tool: string): boolean {
	return tool === "source_index_segments" || tool === "source_search_vision";
}

/** Said in place of rows a retired model made or would make. */
export const LEGACY_SEGMENT_ERROR =
	"this box runs an image from before CLIP replaced Cosmos-Embed1 for the looks-like index; its windows were not saved";

export type SegmentStatus = "none" | "running" | "done" | "error";

export interface SegmentIndexState {
	status: SegmentStatus;
	/** The model that made a done index; null until one has. */
	model: SegmentModel | null;
}

export type SegmentWindow = {
	t0: number;
	t1: number;
	times: number[];
};

export type SegmentHit = {
	t0: number;
	t1: number;
	score: number;
};

function roundSec(n: number): number {
	return Number(n.toFixed(2));
}

/** 8 frames across each window, contiguous over the whole file: visionStrideSec long, no limit on the count. */
export function segmentWindows(durationSec: number): SegmentWindow[] {
	const dur = Math.max(0, Number(durationSec) || 0);
	if (dur <= 0) {
		return [{ t0: 0, t1: 0, times: [0] }];
	}
	const stride = visionStrideSec(dur);
	const windows: SegmentWindow[] = [];
	for (let i = 0; i * stride < dur; i++) {
		const t = i * stride;
		const t0 = roundSec(t);
		const t1 = roundSec(Math.min(dur, t + stride));
		const span = Math.max(t1 - t0, 0.05);
		const times: number[] = [];
		for (let i = 0; i < SEGMENT_FRAMES; i++) {
			times.push(roundSec(Math.min(t1, t0 + (span * i) / SEGMENT_FRAMES)));
		}
		windows.push({ t0, t1, times });
	}
	if (windows.length === 0) {
		return [{ t0: 0, t1: roundSec(dur), times: [0] }];
	}
	return windows;
}

/** The times of a window that are embedded: `count` spread over its listed times. The same on a box (segment-embed.mjs windowEmbedTimes). */
export function segmentEmbedTimes(window: SegmentWindow, count = SEGMENT_EMBED_FRAMES): number[] {
	const times = window.times;
	if (times.length <= count) return [...new Set(times)];
	const out: number[] = [];
	for (let i = 0; i < count; i++) {
		out.push(times[Math.min(times.length - 1, Math.round((i * (times.length - 1)) / Math.max(1, count - 1)))]);
	}
	return [...new Set(out)];
}

/** The unit mean of `count` vectors of `dim` floats laid end to end: one window from its frames. */
export function meanUnitVector(vectors: ArrayLike<number>, dim: number, count: number): number[] {
	const sum = new Array<number>(dim).fill(0);
	for (let i = 0; i < count; i++) {
		for (let d = 0; d < dim; d++) sum[d] += vectors[i * dim + d];
	}
	return l2Normalize(sum);
}

export function l2Normalize(values: number[]): number[] {
	let sum = 0;
	for (const n of values) sum += n * n;
	const norm = Math.sqrt(sum);
	if (!(norm > 0)) return values.map(() => 0);
	return values.map((n) => n / norm);
}

function fileKey(provider: string, fileId: string): string {
	return `${provider}::${fileId}`;
}

/** Status and model per file, keyed provider::fileId. Files with no row are absent. */
export async function listSegmentIndexes(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<Map<string, SegmentIndexState>> {
	const out = new Map<string, SegmentIndexState>();
	if (!files.length) return out;
	const fileIds = [...new Set(files.map((f) => f.fileId))];
	const wanted = new Set(files.map((f) => fileKey(f.provider, f.fileId)));
	const { data, error } = await supabase
		.from("source_segment_index")
		.select("provider, provider_file_id, status, model")
		.in("provider_file_id", fileIds);
	if (error) return out;
	for (const row of data ?? []) {
		const key = fileKey(String(row.provider), String(row.provider_file_id));
		if (!wanted.has(key)) continue;
		const status = String(row.status);
		if (
			status === "running" ||
			status === "done" ||
			status === "error" ||
			status === "none"
		) {
			const model = (row as { model?: unknown }).model;
			out.set(key, {
				status,
				model: typeof model === "string" && model ? storedSegmentModel(model) : null,
			});
		}
	}
	return out;
}

/** The models with stored windows for one file, newest-written first per the index row. */
export async function listSegmentModels(
	supabase: SupabaseClient,
	provider: string,
	fileId: string,
): Promise<SegmentModel[]> {
	// One row per model: a long file's windows of one model can outnumber any page.
	const found = await Promise.all(
		[SEGMENT_LEGACY_MODEL, SEGMENT_CLIP_MODEL].map(async (model) => {
			const { data, error } = await supabase
				.from("source_segment_embeddings")
				.select("model")
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.eq("model", model)
				.limit(1);
			return !error && data?.length ? model : null;
		}),
	);
	return found.filter((model): model is SegmentModel => model !== null);
}

export type SegmentSearchChoice =
	/** Embed the query with CLIP and rank the stored rows. */
	| { model: typeof SEGMENT_CLIP_MODEL; reindex: false }
	/** Only rows of the retired model are stored: make CLIP rows first, then search those. */
	| { model: typeof SEGMENT_CLIP_MODEL; reindex: true };

/**
 * How a search of one file runs: over its CLIP rows when it has them, after
 * a CLIP pass when it has only rows of the retired model. Null with no rows
 * at all. Pure.
 */
export function chooseSegmentSearchModel(input: { models: readonly SegmentModel[] }): SegmentSearchChoice | null {
	if (input.models.includes(SEGMENT_CLIP_MODEL)) return { model: SEGMENT_CLIP_MODEL, reindex: false };
	if (input.models.includes(SEGMENT_LEGACY_MODEL)) return { model: SEGMENT_CLIP_MODEL, reindex: true };
	return null;
}

export async function listSegmentStatuses(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<Map<string, SegmentStatus>> {
	const out = new Map<string, SegmentStatus>();
	for (const [key, state] of await listSegmentIndexes(supabase, files)) {
		out.set(key, state.status);
	}
	return out;
}

export async function markSegmentRunning(
	supabase: SupabaseClient,
	userId: string,
	files: Array<{ provider: string; fileId: string }>,
	pipelineId?: string | null,
): Promise<void> {
	if (!files.length) return;
	await saveIndexRows(
		supabase,
		"source_segment_index",
		files.map((f) => ({
			user_id: userId,
			provider: f.provider,
			provider_file_id: f.fileId,
			pipeline_id: pipelineId ?? null,
			status: "running",
			error: null,
		})),
		{ starts: true },
	);
}

export async function markSegmentError(
	supabase: SupabaseClient,
	userId: string,
	files: Array<{ provider: string; fileId: string }>,
	error: string,
): Promise<void> {
	if (!files.length) return;
	await saveIndexRows(
		supabase,
		"source_segment_index",
		files.map((f) => ({
			user_id: userId,
			provider: f.provider,
			provider_file_id: f.fileId,
			status: "error",
			error: error.slice(0, 500),
		})),
	);
}

/**
 * Same as markSegmentError, but only for rows still `running` — for a job that
 * ended without reporting (stale reaper, cancel). Never creates a row or
 * overwrites a finished index.
 */
export async function markSegmentErrorIfRunning(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
	error: string,
): Promise<void> {
	for (const f of files) {
		await supabase
			.from("source_segment_index")
			.update({ status: "error", error: error.slice(0, 500) })
			.eq("provider", f.provider)
			.eq("provider_file_id", f.fileId)
			.eq("status", "running");
	}
}

type SegmentFileResult = {
	provider?: string;
	fileId?: string;
	durationSec?: number;
	error?: string;
	/** The model that made this file's windows; the result's model when absent. */
	model?: string;
	windows?: Array<{ t0?: number; t1?: number; embedding?: number[] }>;
	/** The box saved this file's windows as it went (segmentChunk); the rows are already written. */
	chunked?: boolean;
	/** A previous holder finished this file; the adopting box skipped it. */
	resumed?: boolean;
};

/** One file's windows, saved while the job is still running. */
export type SegmentChunk = {
	provider: string;
	fileId: string;
	durationSec?: number;
	model?: string;
	windows?: Array<{ t0?: number; t1?: number; embedding?: number[] }>;
	/**
	 * Some of the file's windows (workers/ai-image-video/src/vision-dispatch.mjs saves
	 * every few): rows for these starts are replaced, the rest kept. Without
	 * it the chunk is the whole file and that model's rows are rewritten.
	 */
	incremental?: boolean;
	/** The file's last incremental chunk: the index row goes to done (or error with no rows). */
	complete?: boolean;
};

export type SegmentIndexResult = {
	ok?: boolean;
	error?: string;
	/** The model every file was made with; CLIP when absent. */
	model?: string;
	files?: SegmentFileResult[];
};

export async function persistSegmentIndexResult(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId?: string | null;
	result: SegmentIndexResult;
	files: Array<{ provider: string; fileId: string }>;
	/** Where the vectors go; the source store unless a test stands in for it. */
	putWindows?: typeof putLookWindows;
}): Promise<void> {
	// A runner's answer says which file each part is about: only the job's own count.
	const own = new Set(opts.files.map((f) => `${f.provider}::${f.fileId}`));
	const listed = (opts.result.files ?? []).filter((f) => own.has(`${f.provider}::${f.fileId}`));
	if (!opts.result.ok && listed.length === 0) {
		await markSegmentError(
			opts.supabase,
			opts.userId,
			opts.files,
			opts.result.error || "segment index failed",
		);
		return;
	}
	for (const file of listed) {
		const provider = String(file.provider ?? "");
		const fileId = String(file.fileId ?? "");
		if (!provider || !fileId) continue;
		// Written as the job ran (persistSegmentChunk), or by the holder this
		// box took over from: the rows are there, and a rewrite from a summary
		// with no windows would mark the file "no segment windows".
		if (file.chunked === true || file.resumed === true) continue;
		if (file.error) {
			await markSegmentError(opts.supabase, opts.userId, [{ provider, fileId }], file.error);
			continue;
		}
		const model = parseSegmentModel(file.model ?? opts.result.model);
		if (model !== SEGMENT_CLIP_MODEL) {
			await markSegmentError(opts.supabase, opts.userId, [{ provider, fileId }], LEGACY_SEGMENT_ERROR);
			continue;
		}
		const dim = segmentDim(model);
		const windows = (file.windows ?? []).filter(
			(w) =>
				Array.isArray(w.embedding) &&
				w.embedding.length === dim &&
				w.embedding.every((n) => Number.isFinite(n)),
		);
		const unit = windows.map((w) => ({ t0: Number(w.t0) || 0, t1: Number(w.t1) || 0, embedding: l2Normalize(w.embedding as number[]) }));
		// The vectors live in the source store (lib/source/store/look.ts) and go
		// there first: a refused write fails the save before a row is touched.
		if (unit.length) await (opts.putWindows ?? putLookWindows)(provider, fileId, unit);
		// Only CLIP rows at these starts go, so a rerun adds to what is there
		// and rows the retired model left are not touched.
		const starts = [...new Set(unit.map((w) => w.t0))];
		for (let i = 0; i < starts.length; i += 200) {
			await opts.supabase
				.from("source_segment_embeddings")
				.delete()
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.eq("model", model)
				.in("t0", starts.slice(i, i + 200));
		}
		if (unit.length) {
			await opts.supabase.from("source_segment_embeddings").insert(
				unit.map((w) => ({ provider, provider_file_id: fileId, t0: w.t0, t1: w.t1, model })),
			);
		}
		await saveIndexRows(opts.supabase, "source_segment_index", [
			{
				user_id: opts.userId,
				provider,
				provider_file_id: fileId,
				pipeline_id: opts.pipelineId ?? null,
				status: windows.length ? "done" : "error",
				model: windows.length ? model : null,
				duration_sec:
					typeof file.durationSec === "number" ? file.durationSec : null,
				indexed_at: new Date().toISOString(),
				error: windows.length ? null : "no segment windows",
			},
		]);
	}
}

/**
 * One file's windows from a box that saves as it goes
 * (workers/ai-image-video/src/vision-dispatch.mjs). The same write as the done result
 * for that file, so an orphaned pass loses at most the file in flight.
 */
export async function persistSegmentChunk(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId?: string | null;
	chunk: SegmentChunk;
	putWindows?: typeof putLookWindows;
}): Promise<void> {
	const provider = String(opts.chunk.provider ?? "").trim();
	const fileId = String(opts.chunk.fileId ?? "").trim();
	if (!provider || !fileId) throw new Error("segment chunk needs a file");
	if (opts.chunk.incremental === true) {
		await persistSegmentWindows({ ...opts, provider, fileId });
		return;
	}
	await persistSegmentIndexResult({
		supabase: opts.supabase,
		userId: opts.userId,
		pipelineId: opts.pipelineId ?? null,
		putWindows: opts.putWindows,
		result: {
			ok: true,
			model: opts.chunk.model,
			files: [
				{
					provider,
					fileId,
					durationSec: opts.chunk.durationSec,
					model: opts.chunk.model,
					windows: opts.chunk.windows ?? [],
				},
			],
		},
		files: [{ provider, fileId }],
	});
}

/**
 * Part of a file's windows from a box that saves as it goes: that model's
 * rows at these starts are replaced and every other row kept, so a box that
 * takes the job over adds to what the dead holder saved instead of starting
 * the file again. The index row stays running until the complete chunk,
 * which marks it done, or error when no window of that model was ever
 * written.
 */
async function persistSegmentWindows(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId?: string | null;
	chunk: SegmentChunk;
	provider: string;
	fileId: string;
	putWindows?: typeof putLookWindows;
}): Promise<void> {
	const { supabase, provider, fileId } = opts;
	const model = parseSegmentModel(opts.chunk.model);
	if (model !== SEGMENT_CLIP_MODEL) throw new Error(LEGACY_SEGMENT_ERROR);
	const dim = segmentDim(model);
	const windows = (opts.chunk.windows ?? []).filter(
		(w) =>
			Array.isArray(w.embedding) &&
			w.embedding.length === dim &&
			w.embedding.every((n) => Number.isFinite(n)),
	);
	if (windows.length) {
		// The store first (lib/source/store/look.ts): a refused write fails this
		// save, the pass saves the chunk again, and no row is left without its vector.
		await (opts.putWindows ?? putLookWindows)(
			provider,
			fileId,
			windows.map((w) => ({ t0: Number(w.t0) || 0, t1: Number(w.t1) || 0, embedding: l2Normalize(w.embedding as number[]) })),
		);
		await supabase
			.from("source_segment_embeddings")
			.delete()
			.eq("provider", provider)
			.eq("provider_file_id", fileId)
			.eq("model", model)
			.in(
				"t0",
				windows.map((w) => Number(w.t0) || 0),
			);
		await supabase.from("source_segment_embeddings").insert(
			windows.map((w) => ({ provider, provider_file_id: fileId, t0: Number(w.t0) || 0, t1: Number(w.t1) || 0, model })),
		);
	}
	const durationSec = typeof opts.chunk.durationSec === "number" ? opts.chunk.durationSec : null;
	if (opts.chunk.complete !== true) {
		await saveIndexRows(supabase, "source_segment_index", [
			{
				user_id: opts.userId,
				provider,
				provider_file_id: fileId,
				pipeline_id: opts.pipelineId ?? null,
				status: "running",
				duration_sec: durationSec,
				error: null,
			},
		]);
		return;
	}
	const { count } = await supabase
		.from("source_segment_embeddings")
		.select("id", { count: "exact", head: true })
		.eq("provider", provider)
		.eq("provider_file_id", fileId)
		.eq("model", model);
	const any = (count ?? 0) > 0 || windows.length > 0;
	await saveIndexRows(supabase, "source_segment_index", [
		{
			user_id: opts.userId,
			provider,
			provider_file_id: fileId,
			pipeline_id: opts.pipelineId ?? null,
			status: any ? "done" : "error",
			model: any ? model : null,
			duration_sec: durationSec,
			indexed_at: new Date().toISOString(),
			error: any ? null : "no segment windows",
		},
	]);
}

/**
 * One file's windows nearest a query embedding, best first. A query of
 * another model or size finds nothing. Throws when the store does not
 * answer, a StoreUnavailableError when its breaker holds reads or it is not
 * set up here (lib/source/store/turbopuffer.ts): a failed search is not an
 * empty one.
 */
export async function searchSegmentHits(opts: {
	supabase: SupabaseClient;
	provider: string;
	fileId: string;
	embedding: number[];
	/** The model the query was embedded with; CLIP when absent. */
	model?: unknown;
	fromSec?: number | null;
	toSec?: number | null;
	limit?: number;
	/** The store's search unless a test stands in for it. */
	searchWindows?: typeof searchLookWindows;
}): Promise<SegmentHit[]> {
	const model = parseSegmentModel(opts.model);
	if (model !== SEGMENT_CLIP_MODEL || opts.embedding.length !== segmentDim(model)) return [];
	const hits = await (opts.searchWindows ?? searchLookWindows)({
		files: [{ provider: opts.provider, fileId: opts.fileId }],
		embedding: l2Normalize(opts.embedding),
		fromSec: opts.fromSec ?? null,
		toSec: opts.toSec ?? null,
		limit: Math.max(1, Math.min(200, opts.limit ?? 20)),
	});
	return hits.map((h) => ({ t0: h.t0, t1: h.t1, score: h.score }));
}

/**
 * Why a look-alike search has no answer, as a job result carries it.
 * `storeUnavailable` marks a search the store's breaker did not send (or a
 * server with no key here). media_search names a failed cross-file search in
 * `notSearched`, as skipped when it was not sent.
 */
function searchFailure(e: unknown): { error: string; storeUnavailable?: true } {
	return {
		error: e instanceof Error ? e.message : String(e),
		...(isStoreUnavailable(e) ? { storeUnavailable: true as const } : {}),
	};
}

/** A sentence window nearest the query, in one of many files. */
export type CrossFileSegmentHit = {
	provider: string;
	fileId: string;
	t0: number;
	t1: number;
	/** Cosine similarity, 1 − distance. */
	score: number;
};

/** Most windows one cross-file query returns (the SQL functions' own cap). */
export const CROSS_FILE_MAX_WINDOWS = 200;

/**
 * A words-to-window CLIP cosine at which a window counts as a full match.
 * Text against pictures runs about 0.23 to 0.35, so a raw cosine would put
 * every looks-like hit under the weakest word match; this is the scale the
 * local search uses too (packages/actioneditor-editor/services/local-vision.ts).
 */
export const CLIP_TEXT_FULL_MATCH = 0.35;

function finiteOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Sentence windows nearest an embedding across many files at once, from the
 * source store (lib/source/store/look.ts), over `providers[i]`/`fileIds[i]`,
 * which must be files the caller may reach. Only CLIP windows are compared.
 * Throws when the embedding is not CLIP's size or the query fails (a
 * StoreUnavailableError, at once and without a request, while the store's
 * breaker holds reads or when it is not set up here); an empty file list
 * returns [] without a query.
 */
export async function searchSegmentsAcrossFiles(opts: {
	supabase: SupabaseClient;
	providers: string[];
	fileIds: string[];
	embedding: number[];
	/** The model the embedding was made with; CLIP when absent. */
	model?: unknown;
	fromSec?: number | null;
	toSec?: number | null;
	/** Windows wanted, at most CROSS_FILE_MAX_WINDOWS. */
	limit?: number;
	searchWindows?: typeof searchLookWindows;
}): Promise<CrossFileSegmentHit[]> {
	const model = parseSegmentModel(opts.model);
	const dim = segmentDim(model);
	if (model !== SEGMENT_CLIP_MODEL) throw new Error(`${model} windows are no longer searched; re-index the files`);
	if (opts.embedding.length !== dim) {
		throw new Error(
			`a ${opts.embedding.length}-d embedding cannot search ${model} windows (${dim}-d)`,
		);
	}
	if (opts.providers.length !== opts.fileIds.length) {
		throw new Error("providers and fileIds must be parallel arrays");
	}
	if (opts.fileIds.length === 0) return [];
	const limit = Math.min(
		CROSS_FILE_MAX_WINDOWS,
		Math.max(1, Math.floor(finiteOrNull(opts.limit) ?? CROSS_FILE_MAX_WINDOWS)),
	);
	return (opts.searchWindows ?? searchLookWindows)({
		files: opts.fileIds.map((fileId, i) => ({ provider: opts.providers[i], fileId })),
		embedding: l2Normalize(opts.embedding),
		fromSec: opts.fromSec ?? null,
		toSec: opts.toSec ?? null,
		limit,
	});
}

/**
 * A cross-file search's windows as moments: one per run of windows close
 * together in a file (lib/media/search/fuse.ts). Scores are put on the
 * CLIP_TEXT_FULL_MATCH scale. Files have no
 * names here, so a moment's name is its file id.
 */
export function visualMomentsFromWindows(
	windows: CrossFileSegmentHit[],
	query: string,
	model: SegmentModel,
	limit?: number,
) {
	const raw: RawHit[] = windows.map((w) => ({
		provider: w.provider,
		fileId: w.fileId,
		t0: w.t0,
		t1: w.t1,
		source: "visual",
		score: Math.min(1, Math.max(0, w.score) / CLIP_TEXT_FULL_MATCH),
		snippet: `looks like "${query}"`,
	}));
	const wanted = finiteOrNull(limit) ?? DEFAULT_LIMIT;
	return fuseHits(raw, { limit: Math.min(MAX_LIMIT, Math.max(1, wanted)) });
}

/**
 * Turn the embedding a box or tab returned for a `source_search_vision` job
 * into the job's hits, the one way for both result routes. Null when the
 * result carries no embedding (the error stays as reported). A query embedded
 * with the wrong model for the file's index is an error, not an empty list,
 * and so is a search the store did not answer (`storeUnavailable` when its
 * breaker held the search, lib/source/store/turbopuffer.ts).
 *
 * A `crossFile` job (media_search with visual:true) carries `providers` and
 * `fileIds` in place of one file, and finishes as fused `moments` across them.
 */
export async function finishSegmentSearch(opts: {
	supabase: SupabaseClient;
	args: Record<string, unknown>;
	result: unknown;
}): Promise<Record<string, unknown> | null> {
	const r = (opts.result ?? null) as { ok?: unknown; embedding?: unknown; model?: unknown } | null;
	if (!r?.ok || !Array.isArray(r.embedding)) return null;
	const args = opts.args;
	const model = parseSegmentModel(args.model ?? r.model);
	if (args.crossFile === true) {
		return finishCrossFileSearch(opts.supabase, args, model, r.embedding as number[]);
	}
	const base = {
		provider: args.provider,
		fileId: args.fileId,
		query: args.query,
		model,
	};
	const embedding = r.embedding as number[];
	if (embedding.length !== segmentDim(model)) {
		return {
			ok: false,
			status: "error",
			...base,
			hits: [],
			error: `the query was embedded with a ${embedding.length}-d model, but this file's sentence index is ${model}`,
		};
	}
	let hits: SegmentHit[];
	try {
		hits = await searchSegmentHits({
			supabase: opts.supabase,
			provider: String(args.provider ?? ""),
			fileId: String(args.fileId ?? ""),
			embedding,
			model,
			fromSec: typeof args.fromSec === "number" ? args.fromSec : null,
			toSec: typeof args.toSec === "number" ? args.toSec : null,
		});
	} catch (e) {
		console.warn("[segments] looks-like search failed", e instanceof Error ? e.message : e);
		return { ok: false, status: "error", ...base, hits: [], ...searchFailure(e) };
	}
	return { ok: true, status: "done", ...base, hits };
}

async function finishCrossFileSearch(
	supabase: SupabaseClient,
	args: Record<string, unknown>,
	model: SegmentModel,
	embedding: number[],
): Promise<Record<string, unknown>> {
	const query = typeof args.query === "string" ? args.query : "";
	const base = { crossFile: true, model, query };
	if (embedding.length !== segmentDim(model)) {
		return {
			ok: false,
			status: "error",
			...base,
			moments: [],
			hits: [],
			error: `the query was embedded with a ${embedding.length}-d model, but these files' sentence index is ${model}`,
		};
	}
	const strings = (value: unknown) =>
		Array.isArray(value) ? value.map((v) => String(v ?? "")) : [];
	try {
		const windows = await searchSegmentsAcrossFiles({
			supabase,
			providers: strings(args.providers),
			fileIds: strings(args.fileIds),
			embedding,
			model,
			fromSec: finiteOrNull(args.fromSec),
			toSec: finiteOrNull(args.toSec),
		});
		const moments = visualMomentsFromWindows(
			windows,
			query,
			model,
			finiteOrNull(args.limit) ?? undefined,
		);
		return { ok: true, status: "done", ...base, moments, hits: [] };
	} catch (e) {
		return {
			ok: false,
			status: "error",
			...base,
			moments: [],
			hits: [],
			...searchFailure(e),
		};
	}
}

export type TranscriptHit = {
	t0: number;
	t1: number;
	text: string;
};

/** Spoken hits inside one file. Times are the stored word clock. */
export function transcriptHits(
	words: Array<{ text?: string; start?: number; end?: number }>,
	query: string,
): TranscriptHit[] {
	const needles = typedWords(query)
		.map(asciiKey)
		.filter((w) => w.length > 0);
	if (!needles.length || words.length === 0) return [];
	const hits: TranscriptHit[] = [];
	for (let i = 0; i < words.length; i++) {
		let wi = i;
		let matched = 0;
		while (wi < words.length && matched < needles.length) {
			const token = asciiKey(String(words[wi]?.text ?? ""));
			if (!token) {
				wi += 1;
				continue;
			}
			if (token === needles[matched] || token.includes(needles[matched])) {
				matched += 1;
				wi += 1;
				continue;
			}
			break;
		}
		if (matched === needles.length) {
			const endIdx = Math.max(i, wi - 1);
			hits.push({
				t0: Number(words[i]?.start) || 0,
				t1: Number(words[endIdx]?.end) || Number(words[i]?.end) || 0,
				text: words
					.slice(i, endIdx + 1)
					.map((w) => String(w.text ?? ""))
					.join(" ")
					.trim(),
			});
			if (hits.length >= 20) break;
		}
	}
	return hits;
}
