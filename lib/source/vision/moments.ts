/**
 * Moments: what a vision model saw at a time in a source file, kept as text
 * so a search finds "the shot on the beach" without asking the model again.
 * One source_moments row per described moment: a scene-timeline caption
 * (scene), a describe over a span of stills (caption), or an answered
 * question (ask). Rows are keyed (provider, provider_file_id, t_sec, model),
 * so a retried chunk upserts instead of duplicating. Times are on the source
 * clock. Service role only, like the rest of the vision index: the caller
 * decides which files a user may read.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { FrameDescription, TimelineFrame } from "@/lib/clip/timeline";
import { recordsAfterPass } from "@/lib/source/store/records-hooks";
import { mergeVisionFrames } from "@/lib/vision/clip-fallback";
import { momentFileHasMore } from "./moment-pieces";
import { jobHoldingFile } from "./persist";
import { fileTranscript } from "@/lib/transcript/file";

/**
 * caption: a describe over a span of stills; scene: one still of the captions
 * pass; ask: an answered question; objects / ocr: a media_understand objects
 * or ocr answer over a span, kept only in `structured` (no caption).
 */
export type MomentKind = "caption" | "ask" | "scene" | "objects" | "ocr";

/** What a describe names or reads at a time, kept in a row's `structured` and written to the tag and text tables. */
export interface MomentDetails {
	people?: string[];
	logos?: string[];
	products?: string[];
	onScreenText?: string;
}

export interface MomentRow {
	tSec: number;
	/** End of the span the moment covers; null for one still. */
	tEndSec?: number | null;
	kind: MomentKind;
	caption?: string;
	setting?: string;
	action?: string;
	mood?: string;
	camera?: string;
	/** What the columns cannot hold, e.g. an ask's { question, answer, evidence }. */
	structured?: unknown;
	stillUrl?: string | null;
}

export interface MomentChunk {
	provider: string;
	fileId: string;
	model: string;
	moments: MomentRow[];
}

export interface MomentFileRef {
	provider: string;
	fileId: string;
	/** Only this model's moments; every model's when absent. */
	model?: string;
	/** Only moments starting at or after this second. */
	fromSec?: number;
	/** Only moments starting at or before this second. */
	toSec?: number;
	/** Only moments written at or after this time: what a reindex job saved itself. */
	createdSince?: string;
}

export type MomentsStatus = "none" | "running" | "done" | "failed" | "skipped";

/** Moments a pass describes before it saves them with one persistMomentChunk. */
export const MOMENT_CHUNK = 8;

/** Moments one saved chunk may carry: a walk sends MOMENT_CHUNK, a retried flush a few more. */
export const MAX_CHUNK_MOMENTS = 120;

/** The box's Qwen3-VL. A result that names no model came from it. */
export const DEFAULT_MOMENT_MODEL = "qwen3vl-8b";

const KINDS = new Set<string>(["caption", "ask", "scene", "objects", "ocr"]);
const DETAIL_LISTS = ["people", "logos", "products"] as const;
/** The source column of the rows a describe writes to source_entity_tags / source_text_regions. */
export const VLM_DETAIL_SOURCE = "vlm";
const ENTITY_KIND_BY_LIST = { people: "person", logos: "logo", products: "product" } as const;
/** Confidence recorded for a name the picture model gave without a box. */
const VLM_ENTITY_SCORE = 0.6;
const TEXT_FIELDS = ["caption", "setting", "action", "mood", "camera"] as const;
const MAX_TEXT = 2000;
const PAGE_ROWS = 1000;
const FILE_ID_CHUNK = 100;
const MOMENT_CONFLICT = "provider,provider_file_id,t_sec,model,kind";
const MOMENT_COLUMNS =
	"t_sec, t_end_sec, kind, caption, setting, action, mood, camera, structured, still_url";

type TextField = (typeof TEXT_FIELDS)[number];

/** Seconds to 3 decimal places: the precision a moment's time is keyed on. */
export function roundT(t: number): number {
	return Math.round(t * 1000) / 1000;
}

function finiteNumber(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v === "string" && v.trim() !== "") {
		const n = Number(v);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function clipText(v: unknown): string | undefined {
	if (typeof v !== "string") return undefined;
	const s = v.trim().slice(0, MAX_TEXT);
	return s || undefined;
}

function nonEmpty(v: unknown): string | null {
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

function hasStructure(v: unknown): boolean {
	return v !== null && typeof v === "object" && Object.keys(v as object).length > 0;
}

function fileKey(provider: string, fileId: string): string {
	return `${provider}::${fileId}`;
}

/**
 * { people?, logos?, products?, onScreenText? } from a describe's structured
 * (or a saved row's), cleaned: names trimmed to 120 chars, text to 500; null
 * when there is nothing. The box's twin is detailsOf in
 * workers/ai-image-video/src/moments.mjs.
 */
export function momentDetails(raw: unknown): MomentDetails | null {
	const s = asRecord(raw);
	if (!s) return null;
	const out: MomentDetails = {};
	for (const key of DETAIL_LISTS) {
		const list = s[key];
		const names = Array.isArray(list)
			? list.filter((n): n is string => typeof n === "string" && n.trim() !== "").map((n) => n.trim().slice(0, 120))
			: [];
		if (names.length) out[key] = names;
	}
	const text = clipText(s.onScreenText);
	if (text) out.onScreenText = text.slice(0, 500);
	return Object.keys(out).length ? out : null;
}

/** The entity tag rows a chunk's moments name, one per (time, kind, label). */
export function entityTagsFromMoments(
	rows: MomentRow[],
): Array<{ tSec: number; kind: "person" | "logo" | "product"; label: string }> {
	const seen = new Set<string>();
	const out: Array<{ tSec: number; kind: "person" | "logo" | "product"; label: string }> = [];
	for (const row of rows ?? []) {
		const details = momentDetails(row?.structured);
		if (!details) continue;
		for (const list of DETAIL_LISTS) {
			const kind = ENTITY_KIND_BY_LIST[list];
			for (const label of details[list] ?? []) {
				const key = `${row.tSec}|${kind}|${label.toLowerCase()}`;
				if (seen.has(key)) continue;
				seen.add(key);
				out.push({ tSec: row.tSec, kind, label });
			}
		}
	}
	return out;
}

/** The on-screen text lines a chunk's moments read, one per time. */
export function textLinesFromMoments(rows: MomentRow[]): Array<{ tSec: number; tEndSec: number | null; text: string }> {
	const out: Array<{ tSec: number; tEndSec: number | null; text: string }> = [];
	for (const row of rows ?? []) {
		const text = momentDetails(row?.structured)?.onScreenText;
		if (text) out.push({ tSec: row.tSec, tEndSec: row.tEndSec ?? null, text });
	}
	return out;
}

/**
 * The names and text a chunk's moments carry, into the tables search and
 * the social copy read: source_entity_tags (person / logo / product, source
 * vlm, no box) and source_text_regions (source vlm, no box, so the reframe
 * and overlay readers skip them). Rows the same pass wrote at these times
 * are replaced; the index's own rows (source index) are never touched.
 * Throws on a failed write.
 */
export async function persistMomentDetails(
	supabase: SupabaseClient,
	ref: { provider: string; fileId: string },
	rows: MomentRow[],
): Promise<{ tags: number; lines: number }> {
	const tags = entityTagsFromMoments(rows);
	const lines = textLinesFromMoments(rows);
	if (tags.length) {
		const times = [...new Set(tags.map((t) => t.tSec))];
		const { error: delError } = await supabase
			.from("source_entity_tags")
			.delete()
			.eq("provider", ref.provider)
			.eq("provider_file_id", ref.fileId)
			.eq("source", VLM_DETAIL_SOURCE)
			.in("t_sec", times);
		if (delError) throw new Error(delError.message);
		const { error } = await supabase.from("source_entity_tags").insert(
			tags.map((t) => ({
				provider: ref.provider,
				provider_file_id: ref.fileId,
				t_sec: t.tSec,
				kind: t.kind,
				label: t.label,
				score: VLM_ENTITY_SCORE,
				source: VLM_DETAIL_SOURCE,
			})),
		);
		if (error) throw new Error(error.message);
	}
	if (lines.length) {
		const times = [...new Set(lines.map((l) => l.tSec))];
		const { error: delError } = await supabase
			.from("source_text_regions")
			.delete()
			.eq("provider", ref.provider)
			.eq("provider_file_id", ref.fileId)
			.eq("source", VLM_DETAIL_SOURCE)
			.in("t_sec", times);
		if (delError) throw new Error(delError.message);
		const { error } = await supabase.from("source_text_regions").insert(
			lines.map((l) => ({
				provider: ref.provider,
				provider_file_id: ref.fileId,
				t_sec: l.tSec,
				t_end_sec: l.tEndSec,
				box: null,
				score: 0,
				frame_width: null,
				frame_height: null,
				text: l.text,
				text_score: null,
				source: VLM_DETAIL_SOURCE,
			})),
		);
		if (error) throw new Error(error.message);
	}
	return { tags: tags.length, lines: lines.length };
}

/**
 * Clean moments for one chunk: a finite tSec ≥ 0 rounded to 3 dp, a tEndSec
 * at or after it (else null), text trimmed and cut to 2000 characters, kind
 * caption unless it names one, and no row without a caption or structured.
 * A chunk holds one moment per time (its file and model are the chunk's), so
 * a repeated time keeps the last row. Sorted by time.
 */
export function sanitizeMomentRows(raw: unknown): MomentRow[] {
	if (!Array.isArray(raw)) return [];
	const byTime = new Map<number, MomentRow>();
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const t = finiteNumber(r.tSec);
		if (t == null || t < 0) continue;
		const tSec = roundT(t);
		const end = finiteNumber(r.tEndSec);
		const tEnd = end == null ? null : roundT(end);
		const kind = typeof r.kind === "string" ? r.kind.trim().toLowerCase() : "";
		const row: MomentRow = {
			tSec,
			tEndSec: tEnd != null && tEnd >= tSec ? tEnd : null,
			kind: KINDS.has(kind) ? (kind as MomentKind) : "caption",
		};
		for (const field of TEXT_FIELDS) {
			const value = clipText(r[field]);
			if (value) row[field] = value;
		}
		if (hasStructure(r.structured)) row.structured = r.structured;
		if (!row.caption && row.structured === undefined) continue;
		const still = typeof r.stillUrl === "string" ? r.stillUrl.trim() : "";
		// A cut URL does not load, so a long one is dropped, not clipped.
		row.stillUrl = still && still.length <= MAX_TEXT ? still : null;
		byTime.set(tSec, row);
	}
	return [...byTime.values()].sort((a, b) => a.tSec - b.tSec);
}

/** Save one chunk of a file's moments. Returns how many rows were written. */
export async function persistMomentChunk(
	supabase: SupabaseClient,
	chunk: MomentChunk,
	opts: { filename?: string } = {},
): Promise<number> {
	const provider = String(chunk?.provider ?? "").trim();
	const fileId = String(chunk?.fileId ?? "").trim();
	const model = String(chunk?.model ?? "").trim();
	if (!provider || !fileId || !model) {
		throw new Error("moment chunk needs a provider, fileId and model");
	}
	const rows = await keepSavedFields(
		supabase,
		{ provider, fileId, model },
		sanitizeMomentRows(chunk.moments),
	);
	if (!rows.length) return 0;
	const writtenAt = new Date().toISOString();
	const { error } = await supabase.from("source_moments").upsert(
		rows.map((r) => ({
			provider,
			provider_file_id: fileId,
			t_sec: r.tSec,
			t_end_sec: r.tEndSec ?? null,
			model,
			kind: r.kind,
			caption: r.caption ?? null,
			setting: r.setting ?? null,
			action: r.action ?? null,
			mood: r.mood ?? null,
			camera: r.camera ?? null,
			structured: r.structured ?? null,
			still_url: r.stillUrl ?? null,
			// When this text was written: a reindex resumes from its own rows by it.
			created_at: writtenAt,
		})),
		{ onConflict: MOMENT_CONFLICT },
	);
	if (error) throw new Error(error.message);
	// The moment rows above sit beside other models' by key. These copies are one
	// per time, so a smaller model's never takes the place of a better one's.
	const held = await timesHeldByBetterModel(supabase, { provider, fileId, model }, rows);
	const copies = rows.filter((row) => !held.has(row.tSec));
	try {
		await persistMomentDetails(supabase, { provider, fileId }, copies);
	} catch (e) {
		// The moments are saved; the tag and text copies are extra.
		console.warn(`[moments] details persist failed for ${provider}/${fileId}:`, e);
	}
	await mirrorVisionFrames(supabase, { provider, fileId, filename: opts.filename }, copies);
	return rows.length;
}

/** Caption models, best first: the box's 8B and Claude (the Claude artifact, lib/browser-ai/families/vlm.ts) over the tab's 2B (and the 3B the tab ran before it, still on older rows). */
const MOMENT_MODEL_RANK: Record<string, number> = { "qwen3vl-8b": 2, "claude": 2, "qwen3-vl-2b": 1, "qwen2.5-vl-3b": 1 };
const TOP_MOMENT_RANK = Math.max(...Object.values(MOMENT_MODEL_RANK));
const momentRank = (model: unknown) => MOMENT_MODEL_RANK[String(model)] ?? 0;

async function timesHeldByBetterModel(
	supabase: SupabaseClient,
	ref: { provider: string; fileId: string; model: string },
	rows: MomentRow[],
): Promise<Set<number>> {
	const mine = momentRank(ref.model);
	if (!rows.length || mine >= TOP_MOMENT_RANK) return new Set();
	const times = rows.map((row) => row.tSec);
	const { data, error } = await supabase
		.from("source_moments")
		.select("t_sec, model")
		.eq("provider", ref.provider)
		.eq("provider_file_id", ref.fileId)
		.eq("kind", "scene")
		.in("t_sec", times);
	// Unsure means no copies: the saved ones are worth more than extras.
	if (error) return new Set(times);
	const held = new Set<number>();
	for (const row of (data ?? []) as Array<{ t_sec?: unknown; model?: unknown }>) {
		if (momentRank(row.model) > mine) held.add(Number(row.t_sec));
	}
	return held;
}

/** A rerun with no caption or still for a time keeps what that row already has. */
async function keepSavedFields(
	supabase: SupabaseClient,
	ref: { provider: string; fileId: string; model: string },
	rows: MomentRow[],
): Promise<MomentRow[]> {
	const gaps = rows.filter((row) => !row.caption || !row.stillUrl);
	if (!gaps.length) return rows;
	const { data, error } = await supabase
		.from("source_moments")
		.select("t_sec, kind, caption, still_url")
		.eq("provider", ref.provider)
		.eq("provider_file_id", ref.fileId)
		.eq("model", ref.model)
		.in("t_sec", gaps.map((row) => row.tSec));
	if (error || !Array.isArray(data)) return rows;
	const saved = new Map(
		(data as Array<{ t_sec?: unknown; kind?: unknown; caption?: string | null; still_url?: string | null }>).map(
			(row) => [`${row.t_sec}:${row.kind}`, row],
		),
	);
	return rows.map((row) => {
		const old = saved.get(`${row.tSec}:${row.kind}`);
		if (!old) return row;
		return {
			...row,
			...(row.caption || !old.caption ? {} : { caption: old.caption }),
			...(row.stillUrl || !old.still_url ? {} : { stillUrl: old.still_url }),
		};
	});
}

/**
 * The chunk's scene lines into the vision_frames columns the clip-idea code
 * reads (dualWriteVisionFrames), so a captions pass reaches clip ideas as it
 * runs, not only a describe. The moments are saved already, so a failed
 * mirror is logged and the chunk still counts as saved.
 */
async function mirrorVisionFrames(
	supabase: SupabaseClient,
	ref: { provider: string; fileId: string; filename?: string },
	rows: MomentRow[],
): Promise<void> {
	const lines = visionFramesFromMoments(rows);
	if (!lines.length) return;
	try {
		await dualWriteVisionFrames(supabase, ref, lines);
	} catch (e) {
		console.warn(`[moments] vision_frames mirror failed for ${ref.provider}/${ref.fileId}:`, e);
	}
}

/**
 * The name a job's args give a file (args.file.name, or the matching
 * args.files[] entry), for the transcript row a mirror may create.
 */
export function momentFileName(args: unknown, provider: string, fileId: string): string | undefined {
	const a = asRecord(args);
	if (!a) return undefined;
	const one = asRecord(a.file);
	if (one && nonEmpty(one.provider) === provider && nonEmpty(one.fileId) === fileId) {
		return nonEmpty(one.name) ?? undefined;
	}
	for (const item of Array.isArray(a.files) ? a.files : []) {
		const f = asRecord(item);
		if (f && nonEmpty(f.provider) === provider && nonEmpty(f.fileId) === fileId) {
			return nonEmpty(f.name) ?? undefined;
		}
	}
	return undefined;
}

/**
 * Scene rows are one still each (t_end_sec null). Once a pass has finished
 * a file, each scene's span runs to the next scene of the same model, the
 * last to the file's duration, so a search hit or a clip spec gets a window
 * and not a point. fill_moment_spans
 * fills nulls
 * only; a describe's own span is kept. Logged, never thrown: the captions
 * are saved already.
 */
export async function fillMomentSpans(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<void> {
	for (const f of files) {
		const { error } = await supabase.rpc("fill_moment_spans", {
			p_provider: f.provider,
			p_file_id: f.fileId,
		});
		if (error) console.warn(`[moments] fill_moment_spans ${f.provider}/${f.fileId}: ${error.message}`);
	}
}

function momentFromDb(r: Record<string, unknown>): MomentRow {
	const end = r.t_end_sec == null ? null : finiteNumber(r.t_end_sec);
	const kind = typeof r.kind === "string" && KINDS.has(r.kind) ? (r.kind as MomentKind) : "caption";
	const row: MomentRow = { tSec: finiteNumber(r.t_sec) ?? 0, tEndSec: end, kind };
	for (const field of TEXT_FIELDS) {
		const value = r[field];
		if (typeof value === "string" && value) row[field] = value;
	}
	if (r.structured != null) row.structured = r.structured;
	row.stillUrl = typeof r.still_url === "string" && r.still_url ? r.still_url : null;
	return row;
}

/** A file's moments in time order, all of them (PostgREST pages at 1000 rows). */
export async function listMoments(
	supabase: SupabaseClient,
	ref: MomentFileRef,
): Promise<MomentRow[]> {
	const out: MomentRow[] = [];
	for (let from = 0; ; from += PAGE_ROWS) {
		let q = supabase
			.from("source_moments")
			.select(MOMENT_COLUMNS)
			.eq("provider", ref.provider)
			.eq("provider_file_id", ref.fileId);
		if (ref.model) q = q.eq("model", ref.model);
		if (ref.fromSec != null) q = q.gte("t_sec", ref.fromSec);
		if (ref.toSec != null) q = q.lte("t_sec", ref.toSec);
		if (ref.createdSince) q = q.gte("created_at", ref.createdSince);
		const { data, error } = await q
			.order("t_sec")
			.order("model")
			.range(from, from + PAGE_ROWS - 1);
		if (error) throw new Error(error.message);
		const rows = (data ?? []) as unknown as Record<string, unknown>[];
		for (const r of rows) out.push(momentFromDb(r));
		if (rows.length < PAGE_ROWS) break;
	}
	return out;
}

/**
 * Record where the moments pass stands for these files on their
 * source_vision_index rows. The face/object columns (status, labels, error)
 * are never written: a file whose row exists is updated in place, and a file
 * with no row gets one at status 'none', under this user. An existing row stays
 * with the account that had the file indexed first (index-row.ts); an omitted
 * model or pipelineId keeps what it has.
 */
export async function markMomentsStatus(
	supabase: SupabaseClient,
	opts: {
		userId: string;
		files: Array<{ provider: string; fileId: string }>;
		status: MomentsStatus;
		model?: string | null;
		error?: string | null;
		pipelineId?: string | null;
	},
): Promise<void> {
	const files = new Map<string, { provider: string; fileId: string }>();
	for (const f of opts.files ?? []) {
		const provider = String(f?.provider ?? "").trim();
		const fileId = String(f?.fileId ?? "").trim();
		if (provider && fileId) files.set(fileKey(provider, fileId), { provider, fileId });
	}
	const patch: Record<string, unknown> = {
		moments_status: opts.status,
		moments_error: opts.error ? opts.error.slice(0, 500) : null,
	};
	if (opts.model !== undefined) patch.moments_model = opts.model;
	if (opts.pipelineId !== undefined) patch.pipeline_id = opts.pipelineId;
	const list = [...files.entries()];
	// File ids go in the URL, and an Included Storage id is a whole bucket path.
	for (let i = 0; i < list.length; i += FILE_ID_CHUNK) {
		await markMomentsChunk(supabase, opts.userId, new Map(list.slice(i, i + FILE_ID_CHUNK)), patch);
	}
}

/**
 * The moments job died. Files it left at running become failed so the next
 * enqueue picks them up again; a file another job already finished stays
 * done. Mirrors markVisionError in ./persist.ts.
 */
export async function markMomentsError(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
	error: string,
): Promise<void> {
	for (const f of files) {
		await supabase
			.from("source_vision_index")
			.update({ moments_status: "failed", moments_error: error.slice(0, 500) })
			.eq("provider", f.provider)
			.eq("provider_file_id", f.fileId)
			.eq("moments_status", "running");
	}
}

export interface MomentsState {
	status: MomentsStatus;
	model: string | null;
	error: string | null;
}

const STATUSES = new Set<string>(["none", "running", "done", "failed", "skipped"]);

/** Where the moments pass stands per file (provider::fileId); a file with no row is absent. Throws on a failed read. */
export async function listMomentsStates(
	supabase: SupabaseClient,
	files: Array<{ provider: string; fileId: string }>,
): Promise<Map<string, MomentsState>> {
	const wanted = new Set(files.map((f) => fileKey(f.provider, f.fileId)));
	const ids = [...new Set(files.map((f) => f.fileId))];
	const out = new Map<string, MomentsState>();
	for (let i = 0; i < ids.length; i += FILE_ID_CHUNK) {
		const { data, error } = await supabase
			.from("source_vision_index")
			.select("provider, provider_file_id, moments_status, moments_model, moments_error")
			.in("provider_file_id", ids.slice(i, i + FILE_ID_CHUNK));
		if (error) throw new Error(error.message);
		for (const r of (data ?? []) as Array<Record<string, unknown>>) {
			const key = fileKey(String(r.provider), String(r.provider_file_id));
			if (!wanted.has(key)) continue;
			const status = typeof r.moments_status === "string" && STATUSES.has(r.moments_status) ? r.moments_status : "none";
			out.set(key, {
				status: status as MomentsStatus,
				model: nonEmpty(r.moments_model),
				error: nonEmpty(r.moments_error),
			});
		}
	}
	return out;
}

/** How many moments a file has (one model's when `model` is given). Throws on a failed read. */
export async function countMoments(supabase: SupabaseClient, ref: MomentFileRef): Promise<number> {
	let q = supabase
		.from("source_moments")
		.select("t_sec", { count: "exact", head: true })
		.eq("provider", ref.provider)
		.eq("provider_file_id", ref.fileId);
	if (ref.model) q = q.eq("model", ref.model);
	const { count, error } = await q;
	if (error) throw new Error(error.message);
	return count ?? 0;
}

async function markMomentsChunk(
	supabase: SupabaseClient,
	userId: string,
	files: Map<string, { provider: string; fileId: string }>,
	patch: Record<string, unknown>,
): Promise<void> {
	const fileIds = [...new Set([...files.values()].map((f) => f.fileId))];
	const { data: existing, error: readError } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id")
		.in("provider_file_id", fileIds);
	if (readError) throw new Error(readError.message);
	const update = new Set(
		(existing ?? [])
			.map((r) => fileKey(String(r.provider), String(r.provider_file_id)))
			.filter((key) => files.has(key)),
	);

	const missing = [...files.entries()].filter(([key]) => !update.has(key));
	if (missing.length) {
		const { data: inserted, error } = await supabase
			.from("source_vision_index")
			.upsert(
				missing.map(([, f]) => ({
					provider: f.provider,
					provider_file_id: f.fileId,
					user_id: userId,
					status: "none",
					pipeline_id: null,
					moments_model: null,
					...patch,
				})),
				{ onConflict: "provider,provider_file_id", ignoreDuplicates: true },
			)
			.select("provider, provider_file_id");
		if (error) throw new Error(error.message);
		const made = new Set(
			(inserted ?? []).map((r) => fileKey(String(r.provider), String(r.provider_file_id))),
		);
		// A row another writer made between the read and the insert is updated too.
		for (const [key] of missing) if (!made.has(key)) update.add(key);
	}

	const byProvider = new Map<string, string[]>();
	for (const key of update) {
		const f = files.get(key);
		if (!f) continue;
		byProvider.set(f.provider, [...(byProvider.get(f.provider) ?? []), f.fileId]);
	}
	for (const [provider, ids] of byProvider) {
		const { error } = await supabase
			.from("source_vision_index")
			.update(patch)
			.eq("provider", provider)
			.in("provider_file_id", ids);
		if (error) throw new Error(error.message);
	}
}

type UnderstandFile = { provider: string; fileId: string; tOffsetSec: number };

function understandFile(raw: unknown): UnderstandFile | null {
	if (!raw || typeof raw !== "object") return null;
	const f = raw as Record<string, unknown>;
	const provider = nonEmpty(f.provider);
	const fileId = nonEmpty(f.fileId);
	if (!provider || !fileId) return null;
	return { provider, fileId, tOffsetSec: finiteNumber(f.tOffsetSec) ?? 0 };
}

function asRecord(v: unknown): Record<string, unknown> | null {
	return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function imageUrlOf(frame: Record<string, unknown>): string | undefined {
	return nonEmpty(frame.imageUrl) ?? nonEmpty(frame.image_url) ?? undefined;
}

/** A scene-timeline frame: { t, description, imageUrl?, structured? }. */
function isTimelineFrame(v: unknown): v is Record<string, unknown> {
	const f = asRecord(v);
	return Boolean(f && finiteNumber(f.t) != null && nonEmpty(f.description));
}

const SCENE_FIELDS = ["setting", "action", "mood", "camera"] as const satisfies readonly TextField[];

/**
 * Scene-timeline frames ({ t, description, imageUrl?, structured? }) as
 * scene moments on the source clock (t + tOffsetSec), cleaned as
 * sanitizeMomentRows cleans them. What a runner hands persistMomentChunk as
 * it goes, and what momentsFromUnderstandResult keeps from a finished
 * timeline, so the two write the same rows. The box's twin is
 * workers/ai-image-video/src/moments.mjs.
 */
export function momentRowsFromFrames(frames: unknown, tOffsetSec = 0): MomentRow[] {
	const offset = finiteNumber(tOffsetSec) ?? 0;
	const raw: MomentRow[] = [];
	for (const frame of Array.isArray(frames) ? frames.filter(isTimelineFrame) : []) {
		const row: MomentRow = {
			tSec: (finiteNumber(frame.t) ?? 0) + offset,
			kind: "scene",
			caption: String(frame.description),
			stillUrl: imageUrlOf(frame) ?? null,
		};
		const s = asRecord(frame.structured);
		if (s) {
			for (const field of SCENE_FIELDS) {
				const value = clipText(s[field]);
				if (value) row[field] = value;
			}
			const details = momentDetails(s);
			if (details) row.structured = details;
		}
		raw.push(row);
	}
	return sanitizeMomentRows(raw);
}

/**
 * Saved scene moments as the timeline frames a walk resumes from
 * (lib/clip/timeline.ts `existing`), on the clip's clock: t = tSec −
 * tOffsetSec, a moment before the clip starts dropped. Only scene rows: a
 * describe's caption spans stills and an ask's answer is not a caption, so
 * neither stands for one still. Ascending.
 */
export function framesFromMoments(rows: MomentRow[] | null | undefined, tOffsetSec = 0): TimelineFrame[] {
	const offset = finiteNumber(tOffsetSec) ?? 0;
	const frames: TimelineFrame[] = [];
	for (const row of rows ?? []) {
		if (!row || row.kind !== "scene") continue;
		const description = typeof row.caption === "string" ? row.caption.trim() : "";
		const t = roundT(Number(row.tSec) - offset);
		if (!description || !Number.isFinite(t) || t < 0) continue;
		const structured: FrameDescription = { caption: description };
		for (const field of SCENE_FIELDS) {
			const value = row[field];
			if (typeof value === "string" && value.trim()) structured[field] = value.trim();
		}
		Object.assign(structured, momentDetails(row.structured) ?? {});
		frames.push({ t: t === 0 ? 0 : t, description, ...(row.stillUrl ? { imageUrl: row.stillUrl } : {}), structured });
	}
	return frames.sort((a, b) => a.t - b.t);
}

/**
 * The span a describe or ask looked at: the times it was asked for, else the
 * times its stills were taken at (the box picks them when none are asked).
 */
function stillSpan(
	argTimes: unknown,
	frames: unknown[],
): { from: number; to: number; stillUrl?: string } | null {
	const valid = (t: unknown): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0;
	const stills = frames
		.map(asRecord)
		.filter((f): f is Record<string, unknown> => f !== null);
	let times = Array.isArray(argTimes) ? argTimes.filter(valid) : [];
	if (!times.length) times = stills.map((f) => f.time).filter(valid);
	if (!times.length) return null;
	const from = times.reduce((a, b) => Math.min(a, b));
	const to = times.reduce((a, b) => Math.max(a, b));
	// The still at the start of the span, else the first one.
	const first = stills.find((f) => f.time === from && imageUrlOf(f)) ?? stills[0];
	return { from, to, stillUrl: first ? imageUrlOf(first) : undefined };
}

/**
 * The moments a finished media_understand job saw, for a job whose args name
 * the source file ({ provider, fileId, tOffsetSec? }; the offset maps a clip's
 * clock onto the file's). A scene timeline gives one scene row per frame; a
 * describe gives one caption row over its stills' span; an ask gives one ask
 * row whose caption is the answer. Null when there is nothing to keep.
 */
export function momentsFromUnderstandResult(
	args: Record<string, unknown>,
	result: unknown,
): MomentChunk | null {
	const file = understandFile(args?.file);
	const r = asRecord(result);
	if (!file || !r || r.ok === false) return null;
	const model = nonEmpty(r.model) ?? nonEmpty(args.model) ?? DEFAULT_MOMENT_MODEL;
	const frames = Array.isArray(r.frames) ? r.frames : [];
	const at = (t: number) => t + file.tOffsetSec;
	const raw: MomentRow[] = [];

	if (args.clipTimeline === true || frames.some(isTimelineFrame)) {
		raw.push(...momentRowsFromFrames(frames, file.tOffsetSec));
	} else {
		const mode = String(args.mode ?? r.mode ?? "describe").trim().toLowerCase();
		const s = asRecord(r.structured);
		const span = s ? stillSpan(args.times, frames) : null;
		if (s && span && mode === "describe" && clipText(s.caption)) {
			const details = momentDetails(s);
			raw.push({
				tSec: at(span.from),
				tEndSec: at(span.to),
				kind: "caption",
				caption: clipText(s.caption),
				setting: clipText(s.setting),
				action: clipText(s.action),
				mood: clipText(s.mood),
				camera: clipText(s.camera),
				...(details ? { structured: details } : {}),
				stillUrl: span.stillUrl ?? null,
			});
		} else if (s && span && mode === "objects" && momentDetails(s)) {
			// The names over the span, kept for the tag table; furniture and
			// other stay on the job result only.
			raw.push({
				tSec: at(span.from),
				tEndSec: at(span.to),
				kind: "objects",
				structured: momentDetails(s) as MomentDetails,
				stillUrl: span.stillUrl ?? null,
			});
		} else if (s && span && mode === "ocr" && clipText(s.text)) {
			raw.push({
				tSec: at(span.from),
				tEndSec: at(span.to),
				kind: "ocr",
				structured: { onScreenText: (clipText(s.text) as string).slice(0, 500) },
				stillUrl: span.stillUrl ?? null,
			});
		} else if (s && span && mode === "ask" && clipText(s.answer)) {
			const answer = clipText(s.answer) as string;
			const question = clipText(args.question);
			const evidence = clipText(s.evidence);
			raw.push({
				tSec: at(span.from),
				tEndSec: at(span.to),
				kind: "ask",
				caption: answer,
				structured: {
					...(question ? { question } : {}),
					answer,
					...(evidence ? { evidence } : {}),
				},
				stillUrl: span.stillUrl ?? null,
			});
		}
	}
	const moments = sanitizeMomentRows(raw);
	return moments.length
		? { provider: file.provider, fileId: file.fileId, model, moments }
		: null;
}

/**
 * A chunk from a request body (the job PATCH's `momentChunk`, the tab's
 * persist POST): provider, fileId and model trimmed, at most
 * MAX_CHUNK_MOMENTS moments. Null without a provider, fileId and model. The
 * moments are cleaned when the chunk is saved.
 */
export function momentChunkFromBody(raw: unknown): MomentChunk | null {
	const c = asRecord(raw);
	const provider = nonEmpty(c?.provider);
	const fileId = nonEmpty(c?.fileId);
	const model = nonEmpty(c?.model);
	if (!c || !provider || !fileId || !model) return null;
	return {
		provider,
		fileId,
		model: model.slice(0, 100),
		moments: Array.isArray(c.moments) ? (c.moments.slice(0, MAX_CHUNK_MOMENTS) as MomentRow[]) : [],
	};
}

/** The jobs whose runners read a file's saved moments to resume (GET /api/worker/moments). */
export const MOMENT_READER_TOOLS = ["media_understand", "source_index_moments"] as const;

/**
 * Why a box may not read a file's moments for this job (GET
 * /api/worker/moments), or null when it may. The job must be pending or
 * running, be a media_understand on a library file or a
 * source_index_moments, hold the file (args.file or args.files[]), and not
 * be held by another box.
 */
export function workerMomentsRefusal(
	job: { tool?: unknown; args?: unknown; status?: unknown; instance_id?: unknown } | null | undefined,
	ask: { provider: string; fileId: string; instanceId?: string | null },
): { status: number; error: string } | null {
	if (!job) return { status: 404, error: "job not found" };
	if (job.status !== "pending" && job.status !== "running") {
		return { status: 409, error: "the job is not running" };
	}
	if (!(MOMENT_READER_TOOLS as readonly unknown[]).includes(job.tool)) {
		return { status: 409, error: "the job does not read moments" };
	}
	const heldBy = nonEmpty(job.instance_id);
	const caller = nonEmpty(ask.instanceId);
	if (heldBy && caller && heldBy !== caller) {
		return { status: 409, error: "another machine holds the job" };
	}
	if (!jobHoldingFile([job], ask.provider, ask.fileId, MOMENT_READER_TOOLS)) {
		return { status: 409, error: "the job does not hold this file" };
	}
	return null;
}

/**
 * What a finished job leaves behind. A media_understand job on a library
 * file (args.file): what it saw, as that file's moments and as the scene
 * lines the clip-idea code reads (dualWriteVisionFrames). A
 * source_index_moments job: each file's moments_status from its result
 * (done, skipped, or failed with its error; a file the result leaves out
 * failed), its moments having been saved chunk by chunk. Other tools: nothing.
 * Throws on a failed write.
 */
export async function saveMomentsFromJob(
	supabase: SupabaseClient,
	job: { tool: unknown; user_id: unknown; args: unknown },
	result: unknown,
): Promise<void> {
	const args = asRecord(job.args) ?? {};
	if (job.tool === "media_understand") {
		const chunk = momentsFromUnderstandResult(args, result);
		if (!chunk) return;
		// persistMomentChunk mirrors the scene lines into vision_frames.
		await persistMomentChunk(supabase, chunk, {
			filename: momentFileName(args, chunk.provider, chunk.fileId),
		});
		await recordsAfterPass(supabase, [{ provider: chunk.provider, fileId: chunk.fileId }], "understand");
		return;
	}
	if (job.tool !== "source_index_moments") return;
	const userId = nonEmpty(job.user_id);
	if (!userId) return;
	const r = asRecord(result);
	const reported = new Map<string, Record<string, unknown>>();
	for (const item of Array.isArray(r?.files) ? r.files : []) {
		const f = asRecord(item);
		const provider = nonEmpty(f?.provider);
		const fileId = nonEmpty(f?.fileId);
		if (f && provider && fileId) reported.set(fileKey(provider, fileId), f);
	}
	const jobError = nonEmpty(r?.error) ?? (r?.ok === false ? "moments index failed" : null);
	const named: Array<{ provider: string; fileId: string }> = [];
	const done: Array<{ provider: string; fileId: string }> = [];
	const skipped = new Map<string, Array<{ provider: string; fileId: string }>>();
	const failed = new Map<string, Array<{ provider: string; fileId: string }>>();
	const add = (into: Map<string, Array<{ provider: string; fileId: string }>>, why: string, f: { provider: string; fileId: string }) =>
		into.set(why, [...(into.get(why) ?? []), f]);
	for (const item of Array.isArray(args.files) ? args.files : []) {
		const a = asRecord(item);
		const provider = nonEmpty(a?.provider);
		const fileId = nonEmpty(a?.fileId);
		if (!provider || !fileId) continue;
		const f = { provider, fileId };
		named.push(f);
		const got = reported.get(fileKey(provider, fileId));
		const error = nonEmpty(got?.error);
		const skip = nonEmpty(got?.skipped);
		if (!got) add(failed, jobError ?? "the job did not report this file", f);
		// Left for the next piece (moment-pieces.ts): still running.
		else if (momentFileHasMore(got)) continue;
		else if (error) add(failed, error, f);
		else if (skip) add(skipped, skip, f);
		else done.push(f);
	}
	if (done.length) {
		await markMomentsStatus(supabase, {
			userId,
			files: done,
			status: "done",
			model: nonEmpty(r?.model) ?? DEFAULT_MOMENT_MODEL,
			error: null,
		});
		await fillMomentSpans(supabase, done);
	}
	for (const [why, files] of skipped) {
		await markMomentsStatus(supabase, { userId, files, status: "skipped", error: why });
	}
	for (const [why, files] of failed) {
		await markMomentsStatus(supabase, { userId, files, status: "failed", error: why });
	}
	// The captions were saved chunk by chunk; the records are written once, here, from all of them.
	await recordsAfterPass(supabase, named, "captions");
}

/**
 * Moments as vision_frames scene lines ({ t, description, image_url? }) for
 * the clip-idea code that reads those. Answers are not scene lines and are
 * left out, as are rows with no caption.
 */
export function visionFramesFromMoments(
	rows: MomentRow[],
): Array<{ t: number; description: string; image_url?: string }> {
	const frames: Array<{ t: number; description: string; image_url?: string }> = [];
	for (const row of rows ?? []) {
		if (!row || row.kind === "ask") continue;
		const caption = typeof row.caption === "string" ? row.caption.trim() : "";
		if (!caption) continue;
		frames.push({
			t: row.tSec,
			description: sceneLineWithDetails(caption, momentDetails(row.structured)),
			...(row.stillUrl ? { image_url: row.stillUrl } : {}),
		});
	}
	return mergeVisionFrames([], frames);
}

/**
 * A scene line for the clip-idea model: the caption, then what the still
 * names or reads in brackets, e.g. `… [on screen: "Casita $60k"] [logo:
 * Foldhome]`. No schema change: readers that print `t: description` show it.
 */
export function sceneLineWithDetails(caption: string, details: MomentDetails | null): string {
	if (!details) return caption;
	const parts = [caption];
	if (details.onScreenText) parts.push(`[on screen: "${details.onScreenText.slice(0, 160)}"]`);
	for (const [list, label] of [["logos", "logo"], ["products", "product"], ["people", "person"]] as const) {
		const names = details[list];
		if (names?.length) parts.push(`[${label}: ${names.slice(0, 6).join(", ")}]`);
	}
	return parts.join(" ").slice(0, 1000);
}

/**
 * Merge scene lines into the vision_frames the clip-idea code reads: the
 * file's external_media_transcripts row (its transcript columns untouched; a
 * file with no row gets one holding only these). A line at a time already there replaces it. Mirrors
 * persistSceneFrames in lib/clip/ideas-data.ts. Throws on a failed write.
 */
export async function dualWriteVisionFrames(
	supabase: SupabaseClient,
	ref: { provider: string; fileId: string; filename?: string },
	frames: Array<{ t: number; description: string; image_url?: string }>,
): Promise<void> {
	const incoming = mergeVisionFrames([], frames);
	const provider = String(ref?.provider ?? "").trim();
	const fileId = String(ref?.fileId ?? "").trim();
	if (!incoming.length || !provider || !fileId) return;

	// Two passes at most: an insert another writer beat is merged on the second.
	for (let pass = 0; pass < 2; pass++) {
		const { data: row, error } = await fileTranscript(supabase, "external_media_transcripts", "id, vision_frames")
			.eq("provider", provider)
			.eq("provider_file_id", fileId)
			.maybeSingle();
		if (error) throw new Error(error.message);
		if (row) {
			const { error: updateError } = await supabase
				.from("external_media_transcripts")
				.update({ vision_frames: mergeVisionFrames(row.vision_frames, incoming) })
				.eq("id", row.id);
			if (updateError) throw new Error(updateError.message);
			break;
		}
		const { data: inserted, error: insertError } = await supabase
			.from("external_media_transcripts")
			.upsert(
				{
					provider,
					provider_file_id: fileId,
					filename: nonEmpty(ref.filename) ?? fileId,
					vision_frames: incoming,
				},
				{ onConflict: "provider,provider_file_id", ignoreDuplicates: true },
			)
			.select("id");
		if (insertError) throw new Error(insertError.message);
		if (inserted?.length) break;
	}
}
