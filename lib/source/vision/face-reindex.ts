/**
 * lib/source/vision/face-reindex.ts — a file's faces found again with today's
 * face model (YuNet + AuraFace, FACE_MODEL) where an earlier model made them:
 * its face rows name another model than FACE_MODEL. Faces of two models are
 * never compared, so until a file is done its people match no file the new
 * model indexed. scripts/reindex-legacy-faces.ts queues the jobs, for this
 * change of face model or any later one.
 *
 * A face re-index is an ordinary `source_index_vision` job, so every runner
 * that indexes takes it as it is (a Salad vision replica, a browser-editor
 * box's Chrome). What it carries, and what the app keeps of it:
 *
 * - Platform work (`__platform`, `__workerOnly`, `__background`, a
 *   `__priority` below other background work): nobody's plan, trial credit or
 *   storage is charged (lib/job/requirements.ts isPlatformJob), a user's tab
 *   never takes it, and it waits behind every user's own work.
 * - `__reindex`: a finished file is not skipped. Its `args.resume.text` lies
 *   past the end of any file, which tells a box its text is read already, so
 *   it reads none (workers/ai-image-video/src/text-ocr.mjs indexVideoText);
 *   saved-resume.ts gives the same to a box that takes the job over, and
 *   never a point inside the file or a finished file. A box's Chrome reads
 *   text anyway.
 * - Only faces are kept. The runner still finds objects and appearance (and
 *   text, in Chrome); none of it is written, the file's index row keeps its
 *   status, and no resume point is noted on it.
 * - A chunk is kept only when its runner names FACE_MODEL as its face model.
 *   One that names no face model (a runner without face models, or one from
 *   before the model) or another: its first chunk stops the job, and nothing
 *   of the file changes.
 * - A chunk replaces only FACE_MODEL's rows and records at its stills, the new
 *   ones in first, so saving a chunk twice leaves one set. The earlier model's
 *   stay until the job is done.
 * - Each saved chunk counts the faces it held, still by still and as the
 *   runner counts them, in a tally on the file's index row
 *   (`index_reach.faceReindex`, by job; FaceReindexTally). The runner reports
 *   the faces it found in its result (`faceCount`); the earlier faces go only
 *   when the tally has them all, so a chunk that never reached the app (a box
 *   gives up after two minutes without an answer, and a Chrome page goes on
 *   past a refused chunk) costs no face.
 * - A chunk that is not saved, after one more try, stops the job: no runner
 *   sends a refused chunk again.
 *
 * When the job is done, replaceLegacyFaces finishes each file in an order
 * where each step throws before the next and the earlier model's rows leave
 * Postgres last: a failure anywhere leaves the file with earlier-model rows,
 * which is what the driver queues again.
 *
 * Where the new model found no faces, or under a tenth as many as the earlier
 * one, the earlier faces go too, but only on a run shown to have looked at
 * the whole file with the new face models (faceRunProof): they can match no
 * one. Such a file is logged ("without replacement") and noted on its job's
 * result for the driver. Without that showing they stay, as before. A box
 * that counts what its face models did (`faceRun` on the file's entry) shows
 * it only where its detector failed on no still and every face it found was
 * embedded.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { MCP_JOB_CANCELLED } from "@/lib/mcp/job-cancelled";
import {
	detectionsLike,
	listDetectionModels,
	putDetections,
	putSpeakers,
	readDetectionsById,
	removeDetections,
} from "@/lib/source/store/people";
import { INDEX_FINEST_SEC } from "./density";
import { labelFaceSpeakers } from "./face-speakers";
import { meanVector, type VisionBox } from "./math";
import { storedSpeakers } from "./people-copy";
import type { VisionChunkWrite, VisionIndexChunk } from "./persist";
import { stillStride, stillTimes } from "./shared/decode";
import { FACE_MODEL, faceModelNamed } from "./shared/models";
import { SPEAKER_FACE_MIN } from "./speakers";
import type { WorkerFileIndex, WorkerVisionIndexResult } from "./types";

type FileRef = { provider: string; fileId: string };

const refKey = (f: FileRef) => `${f.provider}::${f.fileId}`;

/** The job arg that makes a `source_index_vision` a face re-index; its value is the model the faces must be. */
export const FACE_REINDEX_ARG = "__faceReindex";
/**
 * Added to background work's 20 (lib/mcp/job-lanes.ts priorityFromArgs): 18,
 * after every user's own work.
 */
export const FACE_REINDEX_PRIORITY = -2;
/** Where a box is told its text read already got to: past the end of any file, so it reads none. */
export const FACE_REINDEX_TEXT_DONE_SEC = 10_000_000;

/** A face re-index: saves faces only, and only FACE_MODEL's. */
export function isFaceReindexJob(args: unknown): boolean {
	if (!args || typeof args !== "object") return false;
	return (args as Record<string, unknown>)[FACE_REINDEX_ARG] === FACE_MODEL;
}

export interface FaceReindexFile extends FileRef {
	url: string;
	name?: string;
	contentType?: string;
}

/**
 * The args of one file's face re-index job; `token` is its `__reindex`.
 * `pin` holds it for one box (`__instanceId`, never lapsing), for a run
 * before every vision replica has the new face model.
 */
export function faceReindexJobArgs(file: FaceReindexFile, token: string, opts: { pin?: string | null } = {}): Record<string, unknown> {
	const pin = typeof opts.pin === "string" ? opts.pin.trim() : "";
	return {
		files: [
			{
				provider: file.provider,
				fileId: file.fileId,
				url: file.url,
				...(file.name ? { name: file.name } : {}),
				...(file.contentType ? { contentType: file.contentType } : {}),
			},
		],
		__reindex: token,
		[FACE_REINDEX_ARG]: FACE_MODEL,
		preferContainer: true,
		__platform: true,
		__workerOnly: true,
		__background: true,
		__priority: FACE_REINDEX_PRIORITY,
		...(pin ? { __instanceId: pin, __pinHard: true } : {}),
		resume: { files: [], text: { [refKey(file)]: FACE_REINDEX_TEXT_DONE_SEC } },
	};
}

/**
 * Queue one file's face re-index under its owner, whose matches it redoes. A
 * pin rides in the args and in the column, as a worker test's does
 * (lib/fleet/ops.ts). Returns the job's id; throws when no row was made.
 */
export async function queueFaceReindex(
	supabase: SupabaseClient,
	job: { userId: string; file: FaceReindexFile; token?: string; pin?: string | null },
): Promise<string> {
	const args = faceReindexJobArgs(job.file, job.token ?? crypto.randomUUID(), { pin: job.pin });
	const { data, error } = await supabase
		.from("mcp_jobs")
		.insert({
			user_id: job.userId,
			tool: "source_index_vision",
			args,
			status: "pending",
			attempts: 0,
			instance_id: typeof args.__instanceId === "string" ? args.__instanceId : null,
		})
		.select("id")
		.single();
	const id = (data as { id?: unknown } | null)?.id;
	if (error || typeof id !== "string" || !id) throw new Error(`mcp_jobs: ${error?.message ?? "no id came back"}`);
	return id;
}

/** The files a job names (`args.files`), each once. */
export function faceReindexFiles(args: unknown): FileRef[] {
	const files = (args as { files?: unknown } | null)?.files;
	if (!Array.isArray(files)) return [];
	const seen = new Set<string>();
	const out: FileRef[] = [];
	for (const raw of files) {
		const f = raw as { provider?: unknown; fileId?: unknown } | null;
		if (typeof f?.provider !== "string" || typeof f?.fileId !== "string" || !f.provider || !f.fileId) continue;
		const ref = { provider: f.provider, fileId: f.fileId };
		if (seen.has(refKey(ref))) continue;
		seen.add(refKey(ref));
		out.push(ref);
	}
	return out;
}

/** The resume a face re-index starts from, wherever it is claimed: no text to read, nothing skipped. */
export function faceReindexResume(args: unknown): { files: FileRef[]; text: Record<string, number> } {
	return { files: [], text: Object.fromEntries(faceReindexFiles(args).map((f) => [refKey(f), FACE_REINDEX_TEXT_DONE_SEC])) };
}

/**
 * What made a finished job's faces, as its result names it: the result's
 * own face model, else the first a file names; null when none is named (a
 * runner without face models). Only FACE_MODEL's faces are kept
 * (faceRunProof, persist.ts finishFaceReindex).
 */
export function faceReindexResultModel(result: Pick<WorkerVisionIndexResult, "faceModel" | "files"> | null | undefined): string | null {
	const named =
		typeof result?.faceModel === "string" && result.faceModel
			? result.faceModel
			: result?.files?.find((f) => typeof f?.faceModel === "string" && f.faceModel)?.faceModel;
	return named ?? null;
}

// ─── A whole run ─────────────────────────────────────────────────────────────

/**
 * Steps a box's step timer counts on each file (workers/ai-image-video/src/step-timer.mjs;
 * `timing.steps` on the file's entry in the result): the face detector's run
 * on a still, counted even when the run throws, and the crop of each face it
 * found. A detector that never loaded runs on no still, but one that loaded
 * and then failed on every still (a CUDA error on a shared card, outputs
 * renamed) is counted on every one: only the runner's own count (FaceRunCounts)
 * tells it from a detector that found nobody.
 */
const DETECTOR_STEP = "faces.infer";
const FACE_CROP_STEP = "face.crop";

/**
 * A box's own count of what its face models did on one file
 * (workers/ai-image-video/src/vision-index.mjs makeFaceRunTally; `faceRun` on the
 * file's entry in the result): stills the detector finished and stills it
 * failed on, faces it found that the recognizer embedded and faces that were
 * not, and the first failure. A runner from before it sends none.
 */
export interface FaceRunCounts {
	stills: number;
	stillsFailed: number;
	faces: number;
	facesFailed: number;
	error?: string;
}

/** The counts a file's entry carries: null when it carries none (a runner from before them), "unreadable" when they are not counts. */
export function faceRunCounts(raw: unknown): FaceRunCounts | null | "unreadable" {
	if (raw === undefined) return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "unreadable";
	const o = raw as Record<string, unknown>;
	const n = (k: keyof Omit<FaceRunCounts, "error">) => {
		const v = o[k];
		return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
	};
	const stills = n("stills");
	const stillsFailed = n("stillsFailed");
	const faces = n("faces");
	const facesFailed = n("facesFailed");
	if (stills === null || stillsFailed === null || faces === null || facesFailed === null) return "unreadable";
	const error = typeof o.error === "string" && o.error.trim() ? o.error.trim().slice(0, 200) : null;
	return { stills, stillsFailed, faces, facesFailed, ...(error ? { error } : {}) };
}

/**
 * Whether a face re-index looked at the whole file with the new face models,
 * by its job's result. The earlier faces go where the new model found none,
 * or under a tenth as many, only with this (replaceLegacyFaces). It needs:
 * the job's faces are FACE_MODEL's (faceReindexResultModel); the runner says
 * its face models are ready (`facesReady`, which a box sets when YuNet and
 * AuraFace are on its disk, workers/ai-image-video/src/vision-index.mjs runVisionIndex);
 * the file did not fail; the detector ran on every still the box takes of a
 * file that long (stillTimes, the box's rule); and every face it found was
 * kept, so a recognizer that failed shows. A box's Chrome sends no
 * `facesReady` and no step timing, so its runs are never shown whole.
 * `reachSec` is how far into the file the stills go: a probe that failed
 * reads one still at 0 s, which shows nothing about the earlier faces after it.
 *
 * Where the file's entry carries the runner's own count (`faceRun`,
 * FaceRunCounts), "ran" means finished: the detector must have finished every
 * still and failed on none, and no face it found may have gone unembedded.
 * Not one failure is allowed: a still the detector failed on is one the new
 * model did not look at, the earlier faces cannot be made again once they are
 * removed, and a file held back costs only a retry (the driver's
 * --retry-kept). Where it carries no count (a runner on an image from before
 * it), the step timer's count stands, as before.
 */
export type FaceRunProof = { ok: true; stills: number; reachSec: number } | { ok: false; why: string };

function stepCount(steps: unknown, name: string): number | null {
	const n = plainObject(plainObject(steps)[name]).count;
	return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}

const because = (counts: FaceRunCounts) => (counts.error ? ` (${counts.error})` : "");

export function faceRunProof(
	result: Pick<WorkerVisionIndexResult, "faceModel" | "facesReady" | "files"> | null | undefined,
	file: Pick<WorkerFileIndex, "error" | "durationSec" | "faces"> & { faceCount?: unknown; timing?: unknown; faceRun?: unknown },
): FaceRunProof {
	const model = faceReindexResultModel(result);
	if (model !== FACE_MODEL) return { ok: false, why: `the runner's face model is ${faceModelNamed(model)}, not ${FACE_MODEL}` };
	if (result?.facesReady !== true) return { ok: false, why: "the runner did not say its face models were ready" };
	if (typeof file.error === "string" && file.error) return { ok: false, why: `the runner failed on the file (${file.error})` };
	const counts = faceRunCounts(file.faceRun);
	if (counts === "unreadable") return { ok: false, why: "the runner's count of what its face models did cannot be read" };
	const steps = plainObject(file.timing).steps;
	const ran = counts ? counts.stills : stepCount(steps, DETECTOR_STEP);
	if (ran === null) return { ok: false, why: "the result does not say how many stills went through the face detector" };
	const durationSec = typeof file.durationSec === "number" ? file.durationSec : Number.NaN;
	if (!Number.isFinite(durationSec) || durationSec < 0) return { ok: false, why: "the result does not say how long the file is" };
	const times = stillTimes(durationSec);
	if (counts?.stillsFailed) {
		return { ok: false, why: `the face detector failed on ${counts.stillsFailed} of its ${times.length} stills${because(counts)}` };
	}
	if (ran < times.length) {
		return { ok: false, why: `the face detector ${counts ? "finished" : "ran on"} ${ran} of its ${times.length} stills` };
	}
	const found =
		typeof file.faceCount === "number" && Number.isFinite(file.faceCount) ? file.faceCount : Array.isArray(file.faces) ? file.faces.length : null;
	if (found === null) return { ok: false, why: "the result does not say how many faces the runner found" };
	if (counts?.facesFailed) {
		return {
			ok: false,
			why: `${counts.facesFailed} of the ${counts.faces + counts.facesFailed} faces the detector found were not embedded${because(counts)}`,
		};
	}
	const cropped = stepCount(steps, FACE_CROP_STEP) ?? 0;
	if (cropped > found) return { ok: false, why: `the detector found ${cropped} faces and the runner kept ${found}` };
	return { ok: true, stills: times.length, reachSec: (times[times.length - 1] ?? 0) + stillStride(durationSec) };
}

/** Why a run does not show the new model looked wherever the earlier one found a face; null when it does. */
function unprovenRun(proof: FaceRunProof | null | undefined, legacy: FaceRowAt[]): string | null {
	if (!proof) return "nothing shows the run looked at the whole file";
	if (!proof.ok) return proof.why;
	const last = legacy.reduce((t, r) => Math.max(t, r.tSec), 0);
	if (Math.round(last * 1000) > Math.round(proof.reachSec * 1000)) {
		return `its stills reach ${proof.reachSec} s and the earlier model found a face at ${last} s`;
	}
	return null;
}

// ─── A chunk ─────────────────────────────────────────────────────────────────

/** Why a face re-index cannot go on: the runner names no face model or another than FACE_MODEL, or a chunk was not saved. */
export class FaceReindexStop extends Error {
	readonly reason: "face-model" | "not-saved";

	constructor(reason: "face-model" | "not-saved", message: string) {
		super(message);
		this.name = "FaceReindexStop";
		this.reason = reason;
	}
}

/** Times named in one read of a file's rows at some stills. */
const TIMES_PER_READ = 50;
/** PostgREST answers at most this many rows. */
const ROWS_PER_PAGE = 1000;
const ROWS_PER_INSERT = 500;
/** Ids per `.in("id", …)`, so request URLs stay short. */
const IDS_PER_DELETE = 100;

/** The ids of a file's rows `model` made at these times. */
async function modelRowIdsAt(supabase: SupabaseClient, file: FileRef, model: string, times: number[]): Promise<string[]> {
	const ids: string[] = [];
	for (let i = 0; i < times.length; i += TIMES_PER_READ) {
		for (let from = 0; ; from += ROWS_PER_PAGE) {
			const { data, error } = await supabase
				.from("source_face_embeddings")
				.select("id")
				.eq("provider", file.provider)
				.eq("provider_file_id", file.fileId)
				.eq("model", model)
				.in("t_sec", times.slice(i, i + TIMES_PER_READ))
				.order("id")
				.range(from, from + ROWS_PER_PAGE - 1);
			if (error) throw new Error(`source_face_embeddings: ${error.message}`);
			const rows = (data ?? []) as Array<{ id: unknown }>;
			for (const r of rows) if (r.id != null) ids.push(String(r.id));
			if (rows.length < ROWS_PER_PAGE) break;
		}
	}
	return ids;
}

async function deleteFaceRows(supabase: SupabaseClient, ids: string[]): Promise<void> {
	for (let i = 0; i < ids.length; i += IDS_PER_DELETE) {
		const { error } = await supabase.from("source_face_embeddings").delete().in("id", ids.slice(i, i + IDS_PER_DELETE));
		if (error) throw new Error(`source_face_embeddings: ${error.message}`);
	}
}

/**
 * Save one chunk of a face re-index, faces only: FACE_MODEL's records at the
 * chunk's stills are replaced in the store (another model's stay), then its
 * rows, the new ones in before FACE_MODEL's earlier ones at those stills go.
 * The rows get new ids on every call, so saving a chunk again replaces what
 * the first save left. Throws FaceReindexStop when the runner did not name
 * FACE_MODEL as its face model (visionChunkWrite then leaves its faces out),
 * before anything is written.
 */
export async function saveFaceReindexChunk(
	supabase: SupabaseClient,
	file: FileRef,
	write: Pick<VisionChunkWrite, "clear" | "faces" | "vectors" | "facesLeftOut">,
): Promise<{ faces: number; stills: number }> {
	if (write.facesLeftOut) {
		throw new FaceReindexStop("face-model", `the runner's face model is ${write.facesLeftOut.said}, not ${FACE_MODEL}`);
	}
	const times = [...new Set(write.clear.stills)];
	if (!times.length) return { faces: 0, stills: 0 };
	const fresh = new Map(write.faces.map((r) => [r.id, crypto.randomUUID()]));
	const rows = write.faces.map((r) => ({ ...r, id: fresh.get(r.id) as string, model: FACE_MODEL }));
	const vectors = write.vectors.faces.flatMap((v) => {
		const id = fresh.get(v.id);
		return id ? [{ ...v, id }] : [];
	});
	await putDetections("face", file, vectors, times, { model: FACE_MODEL, clearOnlyModel: true });
	const earlier = await modelRowIdsAt(supabase, file, FACE_MODEL, times);
	for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
		const { error } = await supabase.from("source_face_embeddings").insert(rows.slice(i, i + ROWS_PER_INSERT));
		if (error) throw new Error(`source_face_embeddings: ${error.message}`);
	}
	await deleteFaceRows(supabase, earlier);
	return { faces: rows.length, stills: times.length };
}

/** Where a face re-index keeps its tally on the file's index row: `index_reach.faceReindex`. */
export const FACE_TALLY_KEY = "faceReindex";

/**
 * The faces a face re-index's saved chunks held, still by still, as its
 * runner counts them (before any is left out as unusable). A run of the file
 * can begin again inside one job (a box tries a file twice, another runner
 * takes the job over), so a still saved again replaces its count, and a chunk
 * that starts at or before stills already counted drops every count from its
 * start on: what is left is the latest run's, and adds up to the faces it
 * found only if every chunk of it was saved.
 */
export interface FaceReindexTally {
	jobId: string;
	/** Faces at each still, by the still's time in milliseconds; a still without faces is left out. */
	stills: Record<string, number>;
	/** When the job's first chunk was saved: an index that finished after it may have replaced faces this job saved. */
	from: string;
	at: string;
}

/** How many faces a tally holds. */
export function tallyFaces(tally: Pick<FaceReindexTally, "stills"> | null): number {
	return tally ? Object.values(tally.stills).reduce((sum, n) => sum + n, 0) : 0;
}

/**
 * What one chunk does to its job's tally: the faces it holds at each still,
 * and where it starts (`fromMs`), from which the earlier counts are dropped.
 * A box marks the first chunk of a run (`replaceFromSec`, or `replace` for a
 * run from the start); a tab does not, and its chunk starts at its first
 * still with anything found, which a later chunk of the same run never
 * reaches back to.
 */
export function faceChunkCounts(
	chunk: { faces?: unknown; replace?: unknown; replaceFromSec?: unknown },
	stillsSec: number[],
): { fromMs: number; faces: Map<number, number> } {
	const ms = (t: unknown) => Math.round(Number(t) * 1000);
	const faces = new Map<number, number>();
	for (const f of Array.isArray(chunk.faces) ? chunk.faces : []) {
		const at = ms((f as { tSec?: unknown } | null)?.tSec);
		if (Number.isFinite(at)) faces.set(at, (faces.get(at) ?? 0) + 1);
	}
	if (chunk.replace === true) return { fromMs: Number.NEGATIVE_INFINITY, faces };
	let fromMs = Number.POSITIVE_INFINITY;
	for (const at of [...faces.keys(), ...stillsSec.map(ms)]) if (Number.isFinite(at) && at < fromMs) fromMs = at;
	if (typeof chunk.replaceFromSec === "number" && Number.isFinite(chunk.replaceFromSec)) fromMs = Math.min(fromMs, ms(chunk.replaceFromSec));
	return { fromMs, faces };
}

function plainObject(raw: unknown): Record<string, unknown> {
	return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
}

/** This job's tally in a stored `index_reach`, or null. */
export function faceTallyOf(reach: unknown, jobId: string): FaceReindexTally | null {
	const t = plainObject(plainObject(reach)[FACE_TALLY_KEY]);
	if (t.jobId !== jobId) return null;
	const stills: Record<string, number> = {};
	for (const [at, raw] of Object.entries(plainObject(t.stills))) {
		const n = Number(raw);
		if (Number.isFinite(Number(at)) && Number.isFinite(n) && n > 0) stills[at] = n;
	}
	return { jobId, stills, from: typeof t.from === "string" ? t.from : "", at: typeof t.at === "string" ? t.at : "" };
}

async function readReach(supabase: SupabaseClient, file: FileRef): Promise<Record<string, unknown>> {
	const { data, error } = await supabase
		.from("source_vision_index")
		.select("index_reach")
		.eq("provider", file.provider)
		.eq("provider_file_id", file.fileId)
		.maybeSingle();
	if (error) throw new Error(`source_vision_index: ${error.message}`);
	if (!data) throw new Error(`${refKey(file)} has no index row`);
	return plainObject((data as { index_reach?: unknown }).index_reach);
}

async function writeReach(supabase: SupabaseClient, file: FileRef, reach: Record<string, unknown>): Promise<void> {
	const { error } = await supabase
		.from("source_vision_index")
		.update({ index_reach: reach })
		.eq("provider", file.provider)
		.eq("provider_file_id", file.fileId);
	if (error) throw new Error(`source_vision_index: ${error.message}`);
}

/**
 * Count a saved chunk in its job's tally (faceChunkCounts). Another job's
 * tally is replaced; the rest of `index_reach` (an index's own resume point)
 * stays.
 */
async function tallyFaceChunk(
	supabase: SupabaseClient,
	file: FileRef,
	jobId: string,
	counts: { fromMs: number; faces: Map<number, number> },
	now = new Date(),
): Promise<void> {
	const reach = await readReach(supabase, file);
	const had = faceTallyOf(reach, jobId);
	const stills: Record<string, number> = {};
	for (const [at, n] of Object.entries(had?.stills ?? {})) if (Number(at) < counts.fromMs) stills[at] = n;
	for (const [at, n] of counts.faces) stills[String(at)] = n;
	const next: FaceReindexTally = { jobId, stills, from: had?.from || now.toISOString(), at: now.toISOString() };
	await writeReach(supabase, file, { ...reach, [FACE_TALLY_KEY]: next });
}

/** Take a finished job's tally off the file's row. */
async function clearFaceTally(supabase: SupabaseClient, file: FileRef, jobId: string): Promise<void> {
	const reach = await readReach(supabase, file);
	if (!faceTallyOf(reach, jobId)) return;
	delete reach[FACE_TALLY_KEY];
	await writeReach(supabase, file, reach);
}

/**
 * End a face re-index that cannot go on: error, with the cancel message,
 * which stops a box at its next write (workers/ai-image-video/src/job-cancel.mjs); why
 * goes on the result, for the driver. A job already ended stays as it is.
 */
export async function stopFaceReindexJob(supabase: SupabaseClient, jobId: string, stop: FaceReindexStop): Promise<void> {
	const now = new Date().toISOString();
	const { error } = await supabase
		.from("mcp_jobs")
		.update({
			status: "error",
			error: MCP_JOB_CANCELLED,
			result: { faceReindex: { stopped: stop.reason, message: stop.message.slice(0, 500) } },
			updated_at: now,
			finished_at: now,
		})
		.eq("id", jobId)
		.in("status", ["pending", "running", "paused"]);
	if (error) throw new Error(`mcp_jobs: ${error.message}`);
}

/**
 * One chunk of a face re-index, from a box's PATCH or a Chrome page's persist
 * call: `chunk` as the runner sent it (its faces are counted the way the
 * runner counts them, before any is left out as unusable), `write` as
 * visionChunkWrite made it. A chunk not saved is tried once more. One that
 * still fails, whose runner names no face model or another, or that names a
 * file the job does not, stops the job and throws, so the caller answers
 * "not saved": no runner sends a refused chunk again, and the job could no
 * longer finish with every face saved.
 */
export async function persistFaceReindexChunk(
	supabase: SupabaseClient,
	file: FileRef,
	chunk: Pick<VisionIndexChunk, "faces" | "replace" | "replaceFromSec">,
	write: Pick<VisionChunkWrite, "clear" | "faces" | "vectors" | "facesLeftOut">,
	job: { id?: string | null; args?: unknown },
): Promise<void> {
	let failure: unknown = null;
	const jobId = typeof job.id === "string" && job.id ? job.id : null;
	if (!jobId) {
		failure = new FaceReindexStop("not-saved", "the job's id is not known, so its saved faces cannot be counted");
	} else if (!faceReindexFiles(job.args).some((f) => f.provider === file.provider && f.fileId === file.fileId)) {
		failure = new FaceReindexStop("not-saved", `the job does not name ${refKey(file)}`);
	} else {
		const counts = faceChunkCounts(chunk, write.clear.stills);
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				await saveFaceReindexChunk(supabase, file, write);
				await tallyFaceChunk(supabase, file, jobId, counts);
				return;
			} catch (e) {
				failure = e;
				if (e instanceof FaceReindexStop) break;
			}
		}
	}
	const stop =
		failure instanceof FaceReindexStop
			? failure
			: new FaceReindexStop("not-saved", failure instanceof Error ? failure.message : String(failure));
	if (jobId) {
		await stopFaceReindexJob(supabase, jobId, stop).catch((e) => {
			console.warn("[vision] a face re-index that cannot go on was not stopped", e instanceof Error ? e.message : e);
		});
	}
	throw stop;
}

// ─── The voices' faces ───────────────────────────────────────────────────────

/** An earlier still matches a new one at the same time or the nearest this close. */
const NEAR_SEC = 0.5;
/** Two boxes at one still are one face from this overlap (intersection over union). */
const MIN_IOU = 0.3;
/** New faces averaged for one voice: plenty for a mean, and one read. */
const VOICE_SAMPLE = 200;

export interface FaceRowAt {
	id: string;
	tSec: number;
	box: VisionBox | null;
}

export function boxIou(a: VisionBox, b: VisionBox): number {
	const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
	const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
	const inter = x * y;
	const union = a.width * a.height + b.width * b.height - inter;
	return union > 0 ? inter / union : 0;
}

/** Left to right, then top to bottom: the same faces in the same order whatever size the frame was read at. */
const leftToRight = (rows: FaceRowAt[]): FaceRowAt[] =>
	[...rows].sort((a, b) => {
		const ax = (a.box?.x ?? 0) + (a.box?.width ?? 0) / 2;
		const bx = (b.box?.x ?? 0) + (b.box?.width ?? 0) / 2;
		if (ax !== bx) return ax - bx;
		return (a.box?.y ?? 0) + (a.box?.height ?? 0) / 2 - ((b.box?.y ?? 0) + (b.box?.height ?? 0) / 2);
	});

/**
 * Which new-model rows each voice's face is, from the earlier-model rows that
 * voice was like. An earlier still is matched to the new still at its time,
 * or the nearest within NEAR_SEC. Where both models saw as many faces there,
 * they are the same faces in the same left-to-right order (a box and a tab
 * may have read the file at different sizes, so the boxes need not overlap);
 * otherwise an earlier face is the new face whose box overlaps it most, at
 * MIN_IOU or more. A new row goes to the voice whose earlier row was likeliest.
 */
export function carryVoiceRows(
	legacy: FaceRowAt[],
	current: FaceRowAt[],
	voiceOf: Map<string, { voice: number; score: number }>,
): Map<number, string[]> {
	const ms = (t: number) => Math.round(t * 1000);
	const byTime = (rows: FaceRowAt[]) => {
		const out = new Map<number, FaceRowAt[]>();
		for (const r of rows) {
			const at = ms(r.tSec);
			const list = out.get(at);
			if (list) list.push(r);
			else out.set(at, [r]);
		}
		return out;
	};
	const currentAt = byTime(current);
	const times = [...currentAt.keys()].sort((a, b) => a - b);
	const nearest = (t: number): number | null => {
		let lo = 0;
		let hi = times.length - 1;
		let best: number | null = null;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const at = times[mid];
			if (best === null || Math.abs(at - t) < Math.abs(best - t)) best = at;
			if (at === t) return at;
			if (at < t) lo = mid + 1;
			else hi = mid - 1;
		}
		return best !== null && Math.abs(best - t) <= NEAR_SEC * 1000 ? best : null;
	};
	const claimed = new Map<string, { voice: number; score: number }>();
	const claim = (row: FaceRowAt, voice: { voice: number; score: number } | undefined) => {
		if (!voice) return;
		const had = claimed.get(row.id);
		if (!had || voice.score > had.score) claimed.set(row.id, voice);
	};
	for (const [at, rows] of byTime(legacy)) {
		if (!rows.some((r) => voiceOf.has(r.id))) continue;
		const near = nearest(at);
		if (near === null) continue;
		const here = currentAt.get(near) ?? [];
		const ordered = rows.length === here.length && (rows.length === 1 || [...rows, ...here].every((r) => r.box));
		if (ordered) {
			const a = leftToRight(rows);
			const b = leftToRight(here);
			for (const [i, r] of a.entries()) claim(b[i], voiceOf.get(r.id));
			continue;
		}
		for (const r of rows) {
			if (!r.box || !voiceOf.has(r.id)) continue;
			let pick: FaceRowAt | null = null;
			let best = MIN_IOU;
			for (const c of here) {
				const iou = c.box ? boxIou(r.box, c.box) : 0;
				if (iou >= best) {
					best = iou;
					pick = c;
				}
			}
			if (pick) claim(pick, voiceOf.get(r.id));
		}
	}
	const out = new Map<number, string[]>();
	for (const [id, v] of claimed) {
		const list = out.get(v.voice);
		if (list) list.push(id);
		else out.set(v.voice, [id]);
	}
	return out;
}

/** What happened to a file's voices: kept (the new model's already, or no face of either model is like them), carried to the new model, or left without a face. */
export interface VoiceCarry {
	kept: number;
	carried: number;
	dropped: number;
	unjudged: number;
}

/** Written on the file's row when a voice lost its face, so a who-is-talking run can be found and queued for it. */
export const VOICE_FACE_LOST_NOTE = "After the face model changed, a voice's face could not be carried over: run who is talking again.";

interface FaceRow extends FaceRowAt {
	model: string;
}

function boxOf(raw: unknown): VisionBox | null {
	if (!raw || typeof raw !== "object") return null;
	const b = raw as Record<string, unknown>;
	const box = { x: Number(b.x), y: Number(b.y), width: Number(b.width), height: Number(b.height) };
	return Object.values(box).every(Number.isFinite) && box.width > 0 && box.height > 0 ? box : null;
}

/** Every face row of a file, both models', without a vector. */
async function fileFaceRows(supabase: SupabaseClient, file: FileRef): Promise<FaceRow[]> {
	const out: FaceRow[] = [];
	for (let from = 0; ; from += ROWS_PER_PAGE) {
		const { data, error } = await supabase
			.from("source_face_embeddings")
			.select("id, t_sec, box, model")
			.eq("provider", file.provider)
			.eq("provider_file_id", file.fileId)
			.order("id")
			.range(from, from + ROWS_PER_PAGE - 1);
		if (error) throw new Error(`source_face_embeddings: ${error.message}`);
		const page = (data ?? []) as Array<Record<string, unknown>>;
		for (const r of page) out.push({ id: String(r.id), tSec: Number(r.t_sec) || 0, box: boxOf(r.box), model: String(r.model ?? "") });
		if (page.length < ROWS_PER_PAGE) break;
	}
	return out;
}

const evenly = <T>(items: T[], max: number): T[] => {
	if (items.length <= max) return items;
	const step = items.length / max;
	return Array.from({ length: max }, (_, i) => items[Math.floor(i * step)]);
};

/**
 * Give each voice whose face the earlier model made the new model's face of
 * the same person, before the earlier faces go. A voice's face is the earlier
 * model's when the earlier faces are likelier to it than the new ones (both
 * found as a face is given its voice, at SPEAKER_FACE_MIN). Its new face is
 * the mean of the new rows carryVoiceRows finds for it; with none, the voice
 * loses its face and the file's row says so (VOICE_FACE_LOST_NOTE). A voice
 * no face of either model is like keeps what it has. The voices are written
 * only when one changed, all in one request (putSpeakers), under the
 * who-is-talking pass they had, and keep their numbers.
 */
async function carryVoiceFaces(
	supabase: SupabaseClient,
	file: FileRef,
	rows: FaceRow[],
	like: typeof detectionsLike,
): Promise<VoiceCarry> {
	const out: VoiceCarry = { kept: 0, carried: 0, dropped: 0, unjudged: 0 };
	const voices = (await storedSpeakers(supabase, file, { failFast: false })).filter((v) => Number.isInteger(v.voice) && v.embedding.length > 0);
	if (!voices.length) return out;
	const legacy = rows.filter((r) => r.model !== FACE_MODEL);
	const current = rows.filter((r) => r.model === FACE_MODEL);
	if (!legacy.length) {
		out.kept = voices.length;
		return out;
	}
	const legacyIds = new Set(legacy.map((r) => r.id));
	const currentIds = new Set(current.map((r) => r.id));
	const found = await like(
		"face",
		file,
		voices.map((v) => v.embedding),
		SPEAKER_FACE_MIN,
		rows.map((r) => r.tSec),
		{ failFast: false },
	);
	const madeBy = voices.map((_, i) => {
		let earlier = 0;
		let now = 0;
		for (const f of found[i] ?? []) {
			if (legacyIds.has(f.rowId)) earlier = Math.max(earlier, f.score);
			else if (currentIds.has(f.rowId)) now = Math.max(now, f.score);
		}
		if (now > 0 && now >= earlier) return "current" as const;
		return earlier > 0 ? ("legacy" as const) : null;
	});
	// Each earlier face's likeliest voice among the voices the earlier model made, as labelling picks it.
	const voiceOf = new Map<string, { voice: number; score: number }>();
	voices.forEach((v, i) => {
		if (madeBy[i] !== "legacy") return;
		for (const f of found[i] ?? []) {
			if (!legacyIds.has(f.rowId)) continue;
			const had = voiceOf.get(f.rowId);
			if (!had || f.score > had.score) voiceOf.set(f.rowId, { voice: v.voice, score: f.score });
		}
	});
	const carried = carryVoiceRows(legacy, current, voiceOf);
	const next: Array<{ voice: number; embedding: number[] | null }> = [];
	for (const [i, v] of voices.entries()) {
		if (madeBy[i] !== "legacy") {
			next.push({ voice: v.voice, embedding: v.embedding });
			if (madeBy[i] === "current") out.kept += 1;
			else out.unjudged += 1;
			continue;
		}
		const ids = evenly(carried.get(v.voice) ?? [], VOICE_SAMPLE);
		const vectors = ids.length ? (await readDetectionsById("face", file, ids, { failFast: false })).map((d) => d.embedding) : [];
		if (!vectors.length) {
			next.push({ voice: v.voice, embedding: null });
			out.dropped += 1;
			continue;
		}
		next.push({ voice: v.voice, embedding: meanVector(vectors) });
		out.carried += 1;
	}
	if (out.carried || out.dropped) {
		await putSpeakers(file, next, { model: voices.find((v) => v.model)?.model ?? "" });
	}
	if (out.dropped) {
		const { error } = await supabase
			.from("source_vision_index")
			.update({ speakers_error: VOICE_FACE_LOST_NOTE })
			.eq("provider", file.provider)
			.eq("provider_file_id", file.fileId);
		if (error) throw new Error(`source_vision_index: ${error.message}`);
	}
	return out;
}

// ─── The finish ──────────────────────────────────────────────────────────────

interface IndexRow {
	status: string | null;
	indexed_at: string | null;
	speakers_status: string | null;
	index_reach: unknown;
}

async function readIndexRow(supabase: SupabaseClient, file: FileRef): Promise<IndexRow> {
	const { data, error } = await supabase
		.from("source_vision_index")
		.select("status, indexed_at, speakers_status, index_reach")
		.eq("provider", file.provider)
		.eq("provider_file_id", file.fileId)
		.maybeSingle();
	if (error) throw new Error(`source_vision_index: ${error.message}`);
	// No index row: the file was deleted or moved, and nobody's matches name it.
	if (!data) throw new Error(`${refKey(file)} has no index row`);
	const row = data as Record<string, unknown>;
	const text = (v: unknown) => (typeof v === "string" && v ? v : null);
	return {
		status: text(row.status),
		indexed_at: text(row.indexed_at),
		speakers_status: text(row.speakers_status),
		index_reach: row.index_reach ?? null,
	};
}

/**
 * With this many earlier faces or more, the new model finding under a tenth
 * as many is held for a look unless the run is shown whole (faceRunProof),
 * as a runner that found faces on few of its stills would.
 */
const FEW_FACES_FROM = 50;
const FEW_FACES_SHARE = 0.1;

export interface LegacyFaceOutcome {
	/** Rows the new model made. */
	faces: number;
	/** Earlier-model rows removed from Postgres. */
	legacyRows: number;
	/** Earlier-model records removed from the store. */
	legacyRecords: number;
	/**
	 * Earlier-model rows removed where the new model found none, or under a
	 * tenth as many, on a run shown whole (all of them); 0 when the new faces
	 * stand in for them.
	 */
	withoutReplacement: number;
	voices: VoiceCarry;
}

/**
 * Finish one file of a face re-index whose new faces are saved. Nothing is
 * removed unless every guard passes: the file's index is done (no index of
 * the user's is running on it); no who-is-talking pass is running on it (its
 * save is about to replace the voices); for `saved` (a job that saved chunk
 * by chunk), its tally holds every face its runner found and no index of the
 * file finished after the job's first chunk (it would have replaced faces the
 * job saved); and where the new model found no faces, or under a tenth as
 * many as the earlier one, `proof` shows the run looked at the whole file
 * (faceRunProof), its stills reaching each earlier face. Then each step
 * throws before the next, and the earlier rows leave Postgres last, so a
 * failure leaves a file the driver finds and queues again:
 *
 * 1. the store holds the file's saved vectors, and the file is marked so;
 * 2. voices whose face the earlier model made get the new model's face (one
 *    write, in place of the earlier vectors), or lose it where the new model
 *    has none for them;
 * 3. the file's people and matches are found again (`rematch`, the character
 *    rematch), from the new model's faces alone (persist.ts finishFaceReindex
 *    asks for FACE_MODEL's): its people are written in place of the earlier
 *    model's, and a file the new model found no face in is left with none;
 * 4. each face is given its voice again: the voices are the new model's now,
 *    so no earlier face is like one;
 * 5. the earlier model's detections leave the store;
 * 6. the earlier model's rows leave Postgres.
 *
 * Until step 5 every earlier detection is where it was. Run again on a
 * finished file, it removes nothing and finds the same people, matches and
 * labels.
 */
export async function replaceLegacyFaces(
	supabase: SupabaseClient,
	file: FileRef,
	deps: {
		rematch: (files: FileRef[]) => Promise<void>;
		like?: typeof detectionsLike;
		saved?: { jobId: string; faces: number } | null;
		/** What shows the run looked at the whole file; without it a file the new model found no faces or few in keeps its earlier ones. */
		proof?: FaceRunProof | null;
	},
): Promise<LegacyFaceOutcome> {
	const row = await readIndexRow(supabase, file);
	if (row.status !== "done") {
		throw new Error(`its index is ${row.status ?? "without a status"}, not done: the earlier faces wait for the next try`);
	}
	if (row.speakers_status === "running") {
		throw new Error("a who-is-talking pass is running on it: the earlier faces wait for the next try");
	}
	if (deps.saved) {
		const tally = faceTallyOf(row.index_reach, deps.saved.jobId);
		const saved = tallyFaces(tally);
		if (!tally || saved < deps.saved.faces) {
			throw new Error(`not every face the runner found was saved (${saved} of ${deps.saved.faces})`);
		}
		const indexed = row.indexed_at ? Date.parse(row.indexed_at) : Number.NaN;
		const from = tally.from ? Date.parse(tally.from) : Number.NaN;
		if (Number.isFinite(indexed) && Number.isFinite(from) && indexed > from) {
			throw new Error("an index of the file finished while this one ran, and may have replaced its faces");
		}
	}
	const rows = await fileFaceRows(supabase, file);
	const legacy = rows.filter((r) => r.model !== FACE_MODEL);
	const faces = rows.length - legacy.length;
	const few = legacy.length > 0 && (!faces || (legacy.length >= FEW_FACES_FROM && faces < legacy.length * FEW_FACES_SHARE));
	const unproven = few ? unprovenRun(deps.proof, legacy) : null;
	if (unproven) {
		throw new Error(`the new model found ${faces || "no"} faces where the earlier one found ${legacy.length}, and ${unproven}: left for a look`);
	}
	const like = deps.like ?? detectionsLike;
	const voices = await carryVoiceFaces(supabase, file, rows, like);
	await deps.rematch([file]);
	await labelFaceSpeakers(supabase, file, SPEAKER_FACE_MIN, { failFast: false, ...(deps.like ? { like: deps.like } : {}) });
	const stale = (await listDetectionModels("face", file, { failFast: false })).filter((d) => d.model !== FACE_MODEL).map((d) => d.rowId);
	const legacyRecords = stale.length ? await removeDetections("face", file, stale) : 0;
	await deleteFaceRows(
		supabase,
		legacy.map((r) => r.id),
	);
	if (deps.saved) {
		const jobId = deps.saved.jobId;
		await clearFaceTally(supabase, file, jobId).catch((e) => {
			console.warn("[vision] a face re-index's tally stayed on its file", e instanceof Error ? e.message : e);
		});
	}
	return { faces, legacyRows: legacy.length, legacyRecords, withoutReplacement: few ? legacy.length : 0, voices };
}

/** Where a face re-index's finished job says what it did beyond its runner's result: `result.faceReindex`. */
export const FACE_REINDEX_RESULT_KEY = "faceReindex";

/** A file whose earlier faces went without replacement, as its job's result notes it. */
export interface WithoutReplacementNote {
	/** Earlier-model rows removed. */
	earlier: number;
	/** Rows the new model made. */
	found: number;
}

/**
 * Note on a finished job's result that a file's earlier faces went without
 * replacement (`result.faceReindex.withoutReplacement`, by file), for the
 * driver to count. It names no `stopped`, so the driver still reads the job
 * as finished (faceReindexJobState). Only a done job's result is touched.
 */
export async function noteWithoutReplacement(
	supabase: SupabaseClient,
	jobId: string,
	file: FileRef,
	outcome: Pick<LegacyFaceOutcome, "faces" | "withoutReplacement">,
): Promise<void> {
	const { data, error } = await supabase.from("mcp_jobs").select("result").eq("id", jobId).eq("status", "done").maybeSingle();
	if (error) throw new Error(`mcp_jobs: ${error.message}`);
	if (!data) return;
	const result = plainObject((data as { result?: unknown }).result);
	const note = plainObject(result[FACE_REINDEX_RESULT_KEY]);
	const files = plainObject(note.withoutReplacement);
	files[refKey(file)] = { earlier: outcome.withoutReplacement, found: outcome.faces } satisfies WithoutReplacementNote;
	const { error: writeError } = await supabase
		.from("mcp_jobs")
		.update({ result: { ...result, [FACE_REINDEX_RESULT_KEY]: { ...note, withoutReplacement: files } } })
		.eq("id", jobId)
		.eq("status", "done");
	if (writeError) throw new Error(`mcp_jobs: ${writeError.message}`);
}

// ─── The driver's view of a job ──────────────────────────────────────────────

/**
 * Where a face re-index job stands for the driver
 * (scripts/reindex-legacy-faces.ts), from its row and the earlier-model rows
 * its file still holds. A job ended by a stop (`result.faceReindex.stopped`)
 * is stopped; a done job whose file still holds earlier rows kept them (a
 * guard held them); one whose file holds none is done, with its note when
 * its earlier faces went without replacement.
 */
export type FaceReindexJobState =
	| { state: "live" }
	| { state: "done"; withoutReplacement?: WithoutReplacementNote }
	| { state: "kept"; why: string }
	| { state: "stopped"; why: string; model: boolean }
	| { state: "failed"; why: string };

const LIVE_JOB_STATUSES = ["pending", "running", "paused"];

/** What a runner's own count (FaceRunCounts) says failed, for a kept file's note; "" when nothing did or it sent no count. */
function faceRunFailures(raw: unknown): string {
	const counts = faceRunCounts(raw);
	if (!counts || counts === "unreadable" || (!counts.stillsFailed && !counts.facesFailed)) return "";
	return `; the face detector failed on ${counts.stillsFailed} stills and ${counts.facesFailed} faces were not embedded${because(counts)}`;
}

export function faceReindexJobState(job: { status?: unknown; error?: unknown; result?: unknown }, file: FileRef, earlierRows: number): FaceReindexJobState {
	const status = String(job.status ?? "");
	const result = plainObject(job.result);
	const note = plainObject(result[FACE_REINDEX_RESULT_KEY]);
	if (LIVE_JOB_STATUSES.includes(status)) return { state: "live" };
	if (note.stopped) return { state: "stopped", why: `${String(note.stopped)}: ${String(note.message ?? "")}`, model: note.stopped === "face-model" };
	const entry = (Array.isArray(result.files) ? result.files : [])
		.map((f) => plainObject(f))
		.find((f) => f.provider === file.provider && f.fileId === file.fileId);
	if (status === "done") {
		if (earlierRows > 0) {
			const error = typeof entry?.error === "string" && entry.error ? entry.error : "";
			if (error) return { state: "kept", why: `the runner: ${error}` };
			const found = typeof entry?.faceCount === "number" ? `; the runner found ${entry.faceCount} faces where the earlier model has ${earlierRows}` : "";
			return { state: "kept", why: `a guard held them (server log: face re-index of …)${found}${faceRunFailures(entry?.faceRun)}` };
		}
		const gone = plainObject(plainObject(note.withoutReplacement)[refKey(file)]);
		const earlier = Number(gone.earlier);
		const found = Number(gone.found);
		return Number.isFinite(earlier) && Number.isFinite(found) ? { state: "done", withoutReplacement: { earlier, found } } : { state: "done" };
	}
	if (earlierRows > 0) return { state: "failed", why: String(job.error ?? status) };
	return { state: "done" };
}

/**
 * The stills a face re-index of a file takes, by the box's own rule
 * (stillTimes), for the driver's order and estimates
 * (scripts/reindex-legacy-faces.ts). `durationSec` is the index row's. Where
 * it gives none (null, or 0 from a box whose probe failed), the file's
 * earlier-model faces stand in: the last at `lastFaceSec` was on a still, so
 * the file runs past it, and a second more (the finest stride) is taken as a
 * floor on its duration. The duration and stills are then floors, and
 * `estimated` says so. With no earlier face past the first still, the file
 * takes one still, as a photo does (a box writes a photo's duration as 0):
 * `estimated` then only when the row gives no duration at all.
 */
export function faceReindexStills(file: { durationSec: number | null | undefined; lastFaceSec?: number | null }): {
	durationSec: number;
	stills: number;
	estimated: boolean;
} {
	const known = Number(file.durationSec ?? 0);
	if (Number.isFinite(known) && known > 0) return { durationSec: known, stills: stillTimes(known).length, estimated: false };
	const last = Number(file.lastFaceSec ?? 0);
	if (Number.isFinite(last) && last > 0) {
		const floor = last + INDEX_FINEST_SEC;
		return { durationSec: floor, stills: stillTimes(floor).length, estimated: true };
	}
	return { durationSec: 0, stills: 1, estimated: file.durationSec == null };
}
