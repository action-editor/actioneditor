/**
 * The vision index for files on This computer, kept in this browser. The same
 * models the signed-in tab runs for a server job (YOLOS, DINOv2, YuNet,
 * AuraFace, PP-OCR, `browser-vision-index/client.ts`) run here on a Local
 * file, and the rows land on its local-sources record instead of Supabase.
 * Labels, clusters and status are worked out from those rows, so the Sources
 * tab, the reframe engine and the Director read the same answers a server
 * index gives. After the index, on a device that can hold the picture model,
 * a captions pass describes each keyframe (the scene timeline) and keeps the
 * rows as moments, the server's source_moments here. A search over every
 * file (`searchLocalLibrary`) and a look-alike search (`findSimilarLocal`)
 * answer in media_search's shape with the same fusing rules
 * (lib/media/search/fuse.ts). Nothing here talks to a server.
 */

import { MEANING_POSSIBLE_SCORE, meaningMatchScore, possibleMeaningSnippet } from "@/lib/cards/meaning";
import { browserAiText } from "@/lib/i18n/page-text";
import type { FrameDescription, TimelineFrame } from "@/lib/clip/timeline";
import type { VisionSource } from "@/lib/source/vision/details-shape";
import {
	AGREEMENT_BONUS,
	DEFAULT_LIMIT,
	fuseHits,
	MAX_LIMIT,
	rankFiles,
	SOURCE_WEIGHT,
	tokenizeQuery,
} from "@/lib/media/search/fuse";
import {
	type FileResult,
	type MatchSource,
	type MediaSearchOutput,
	type MomentHit,
	type RawHit,
	reachableKeyOf,
	type VisualOutcome,
} from "@/lib/media/search/types";
import { phoneRefusal } from "@/lib/device/phone-local-ai";
import { filterCocoLabels, normalizeCocoLabel } from "@/lib/source/vision/coco-labels";
import {
	CLUSTER_APPEARANCE,
	CLUSTER_FACE,
	cosineSimilarity,
	faceRowAllowed,
	MIN_APPEARANCE_SCORE,
	MIN_FACE_SCORE,
	meanVector,
	unionFindClusters,
} from "@/lib/source/vision/math";
import type { MomentRow } from "@/lib/source/vision/moments";
import type { StoredTextRegion } from "@/lib/source/vision/text-regions";
import type {
	VisionFileStatus,
	WorkerAppearanceRow,
	WorkerFaceRow,
	WorkerObjectRow,
	WorkerTextRow,
} from "@/lib/source/vision/types";
import { stillTimes } from "@/lib/source/vision/shared/decode";
import { isLocalSpeakersRunning } from "./local-speakers";
import {
	fileVectors,
	getLocalFile,
	LOCAL_SOURCE_ID,
	listLocalSourceVision,
	type LocalClipIndex,
	type LocalIndexReach,
	type LocalLookIndex,
	type LocalSourceRecord,
	type LocalVisionIndex,
	localTranscriptWords,
	localVisionWithVectors,
	readLocalSource,
	subscribeLocalSources,
	updateLocalSourceVision,
} from "./local-sources";
import {
	type LocalVectorBlock,
	type LocalVectorKind,
	type LocalVectorRef,
	loadVisionVectors,
	type VectorReader,
	vecOf,
} from "./local-vectors";

import {
	abortLocalVisionJob,
	beginLocalVisionJob,
	endLocalVisionJob,
	reportLocalVisionJob,
} from "./local-vision-jobs";

export const LOCAL_PROVIDER = "Local";

/** A label counts when the detector was this sure, as on the server. */
const OBJECT_MIN_SCORE = 0.5;
/** Two files share a cluster when a face in one is this close to a face in the other. */
const FILE_FACE_MATCH = CLUSTER_FACE;

const running = new Set<string>();

export function isLocalVisionRunning(fileId: string): boolean {
	return running.has(fileId);
}

/** What a pass that a reload, a closed tab or a cancel cut short says. The control then offers to finish it. */
export const LOCAL_STOPPED_ERROR = "Stopped before it finished. Finish indexing carries on from what was saved.";

/** The captions pass as the control reads it. Absent for a file with no picture: there is nothing to finish. */
export function localCaptionsPass(
	vision: Pick<LocalVisionIndex, "status" | "momentsStatus"> | null | undefined,
): VisionFileStatus["status"] | "skipped" | undefined {
	if (vision?.status !== "done") return undefined;
	const state = vision.momentsStatus;
	// Skipped is this device's answer (no room, no picture): asking again gives the same one.
	if (state === "skipped") return undefined;
	return state === "running" || state === "done" || state === "failed" ? state : "none";
}

/** Whether the file has the looks-like vectors, whatever became of the rest of its index. */
function hasLooks(vision: Pick<LocalVisionIndex, "clip" | "vectors"> | null | undefined): boolean {
	return !!vision?.clip?.times?.length && !!(vision.clip.embeddings || vision.vectors?.look);
}

/**
 * The looks a record already has, to carry through a write of its rows: the
 * clip and the block it points into. A write that leaves them out drops the
 * block.
 */
function keptLooks(vision: LocalVisionIndex | null | undefined): Partial<LocalVisionIndex> {
	if (!vision?.clip || !vision.vectors?.look || !hasLooks(vision)) return {};
	return { clip: vision.clip, vectors: { look: vision.vectors.look } };
}

/** The status row the Sources tab reads for a Local file. */
export function localVisionStatus(fileId: string, vision: LocalVisionIndex | null | undefined): VisionFileStatus {
	const status = running.has(fileId)
		? "running"
		: vision?.status === "done"
			? "done"
			: vision?.status === "failed"
				? "failed"
				: vision?.status === "running"
					? "running"
					: "none";
	const captions = captioning.has(fileId) ? "running" : localCaptionsPass(vision);
	return {
		provider: LOCAL_PROVIDER,
		fileId,
		status,
		// There is no sentence-window pass in the browser; the faces/objects
		// index is what "indexed" means here, so the badge follows it.
		segmentStatus: status === "done" ? "done" : status === "running" ? "running" : status === "failed" ? "error" : "none",
		labels: vision?.labels ?? [],
		clusterId: vision?.clusterId ?? null,
		// Why the index stopped, or why the captions did once the index stands.
		error: vision?.error ?? (captions === "failed" ? (vision?.momentsError ?? null) : null),
		// One job for the stills and the looks; the captions pass has its own
		// status, and a file is indexed only when it is done too.
		passes: {
			index: status,
			// The looks stand on their own when the first model was declined and CLIP was not.
			segments: status !== "running" && status !== "done" && hasLooks(vision) ? "done" : status,
			...(captions ? { captions } : {}),
		},
	};
}

// ── A pass that is running, and one that only says so ─────────────────────────

/** One file's passes are one lock, so a second tab neither repeats them nor calls them stopped. */
const LOCK_PREFIX = "openreel-local-vision:";

type LockApi = {
	request: <T>(name: string, opts: { ifAvailable: boolean }, fn: (lock: unknown) => Promise<T>) => Promise<T>;
	query: () => Promise<{ held?: Array<{ name?: string }> }>;
};

function lockApi(): LockApi | null {
	const locks = typeof navigator !== "undefined" ? (navigator as unknown as { locks?: LockApi }).locks : undefined;
	return locks && typeof locks.request === "function" ? locks : null;
}

/** Run `work` holding the file's lock; `busy` when another tab holds it. Without the API there is one tab's word only. */
async function withFileLock<T>(fileId: string, work: () => Promise<T>, busy: () => Promise<T>): Promise<T> {
	const locks = lockApi();
	if (!locks) return work();
	return locks.request(LOCK_PREFIX + fileId, { ifAvailable: true }, (lock) => (lock ? work() : busy()));
}

/** The files some tab of this browser is working on right now. */
async function filesBeingIndexed(): Promise<Set<string>> {
	const out = new Set<string>([...running, ...captioning]);
	try {
		const state = await lockApi()?.query();
		for (const lock of state?.held ?? []) {
			if (lock.name?.startsWith(LOCK_PREFIX)) out.add(lock.name.slice(LOCK_PREFIX.length));
		}
	} catch {
		/* this tab's own sets stand */
	}
	return out;
}

/**
 * Pure: a record that says a pass is running when none is (`live` false),
 * put right. A reload or a closed tab leaves "running" on the record with
 * nothing behind it, and the file read "Indexing" for good. The rows that
 * were saved stay, so the next press carries on from them. Null when the
 * record is already true.
 */
export function settleStoppedVision(vision: LocalVisionIndex | null | undefined, live: boolean): LocalVisionIndex | null {
	if (!vision || live) return null;
	const indexStopped = vision.status === "running";
	const captionsStopped = vision.momentsStatus === "running";
	if (!indexStopped && !captionsStopped) return null;
	const next: LocalVisionIndex = { ...vision };
	if (indexStopped) {
		next.status = "failed";
		next.error = LOCAL_STOPPED_ERROR;
	}
	if (captionsStopped) {
		next.momentsStatus = "failed";
		next.momentsError = LOCAL_STOPPED_ERROR;
	}
	return next;
}

/** Correct every record whose pass stopped without saying so. Cheap when nothing says "running". */
async function settleStoppedFiles(rows: Array<{ id: string; vision: LocalVisionIndex | null }>): Promise<boolean> {
	const claimed = rows.filter((r) => r.vision?.status === "running" || r.vision?.momentsStatus === "running");
	if (!claimed.length) return false;
	const live = await filesBeingIndexed();
	let changed = false;
	for (const row of claimed) {
		if (live.has(row.id)) continue;
		// Read fresh, in the write: a pass may have started, or finished, since the list was read.
		const next = await updateLocalSourceVision(row.id, (fresh) =>
			running.has(row.id) || captioning.has(row.id) ? undefined : (settleStoppedVision(fresh, false) ?? undefined),
		);
		if (!next) continue;
		row.vision = next;
		changed = true;
	}
	return changed;
}

/** Every Local file's status, for the Sources tab's grouping. */
export async function listLocalVisionStatuses(): Promise<VisionFileStatus[]> {
	const rows = await listLocalSourceVision();
	await settleStoppedFiles(rows).catch(() => false);
	return rows.map((r) => localVisionStatus(r.id, r.vision));
}

/** Re-run after an index finishes or a file is removed. */
export function subscribeLocalVision(listener: () => void): () => void {
	return subscribeLocalSources(listener);
}

/**
 * The face rows that count: a crop, with a face vector. Rows read with
 * their vectors (localVisionWithVectors) are tested on those; with `ref`,
 * rows that point into the stored block are tested on its length, which is
 * all faceRowAllowed reads of a vector, so they can be counted without
 * reading the block. Their `embedding` stays absent: count them, do not
 * compare them.
 */
function sanitizeFaces(rows: unknown[] | undefined, ref?: LocalVectorRef): WorkerFaceRow[] {
	return ((rows ?? []) as WorkerFaceRow[]).filter((r) =>
		faceRowAllowed({
			box: r.box,
			embedding: r.embedding ?? (vecOf(r, ref) !== null && ref ? lengthOnly(ref.dim) : undefined),
			frameWidth: r.frameWidth,
			frameHeight: r.frameHeight,
		}),
	);
}

const lengthOnlyArrays = new Map<number, number[]>();

/** An empty array `dim` long, for a length test. */
function lengthOnly(dim: number): number[] {
	let out = lengthOnlyArrays.get(dim);
	if (!out) {
		out = new Array<number>(dim);
		lengthOnlyArrays.set(dim, out);
	}
	return out;
}

function sanitizeText(rows: unknown[] | undefined): WorkerTextRow[] {
	return ((rows ?? []) as WorkerTextRow[]).filter((r) => {
		const b = r?.box;
		return (
			b &&
			[b.x, b.y, b.width, b.height, r.tSec, r.score].every(Number.isFinite) &&
			b.width > 0 &&
			b.height > 0 &&
			Number(r.frameWidth) > 0 &&
			Number(r.frameHeight) > 0
		);
	});
}

/** The object labels that describe a file: seen with confidence, most often first. */
export function labelsFromObjects(objects: readonly WorkerObjectRow[]): string[] {
	const counts = new Map<string, number>();
	for (const o of objects) {
		if (!(o.score >= OBJECT_MIN_SCORE)) continue;
		if (filterCocoLabels([o.label]).length === 0) continue;
		const label = normalizeCocoLabel(o.label);
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([label]) => label);
}

/** One mean embedding per person seen in a file, from its face rows. */
export function peopleInFile(faces: readonly WorkerFaceRow[]): number[][] {
	const embs = faces.map((f) => f.embedding);
	if (!embs.length) return [];
	const clusters = unionFindClusters(embs, CLUSTER_FACE);
	const groups = new Map<number, number[][]>();
	clusters.forEach((c, i) => {
		const g = groups.get(c) ?? [];
		g.push(embs[i]);
		groups.set(c, g);
	});
	return [...groups.values()].map(meanVector);
}

/**
 * Files that show the same person get the same cluster id. Pure: takes every
 * file's people and returns the id per file (null when nobody was seen).
 */
export function clusterFilesByPeople(
	files: ReadonlyArray<{ id: string; people: number[][] }>,
): Map<string, string | null> {
	const parent = new Map<string, string>();
	const find = (x: string): string => {
		let root = x;
		while (parent.get(root) !== root) root = parent.get(root) ?? root;
		parent.set(x, root);
		return root;
	};
	for (const f of files) parent.set(f.id, f.id);
	for (let i = 0; i < files.length; i++) {
		for (let j = i + 1; j < files.length; j++) {
			const a = files[i];
			const b = files[j];
			const match = a.people.some((pa) => b.people.some((pb) => cosineSimilarity(pa, pb) >= FILE_FACE_MATCH));
			if (match) parent.set(find(a.id), find(b.id));
		}
	}
	const out = new Map<string, string | null>();
	const size = new Map<string, number>();
	for (const f of files) {
		const root = find(f.id);
		size.set(root, (size.get(root) ?? 0) + 1);
	}
	for (const f of files) {
		const root = find(f.id);
		// A cluster of one file is no grouping; those sort by name after the groups.
		out.set(f.id, f.people.length && (size.get(root) ?? 0) > 1 ? `local-${root}` : null);
	}
	return out;
}

/** Recompute every Local file's cluster id after one file's index changed. */
export async function reclusterLocalFiles(): Promise<void> {
	const rows = await listLocalSourceVision();
	const done = rows.filter((r) => r.vision?.status === "done");
	const files: Array<{ id: string; people: number[][] }> = [];
	for (const r of done) {
		// One file's face vectors at a time, read from the vectors store; only the people stay.
		const vision = await localVisionWithVectors(r.id, r.vision, ["faces"]);
		files.push({ id: r.id, people: peopleInFile(sanitizeFaces(vision?.faces)) });
	}
	const ids = clusterFilesByPeople(files);
	for (const r of done) {
		const next = ids.get(r.id) ?? null;
		if ((r.vision?.clusterId ?? null) === next || !r.vision) continue;
		await updateLocalSourceVision(r.id, (cur) => (cur && (cur.clusterId ?? null) !== next ? { ...cur, clusterId: next } : undefined));
	}
}

export interface LocalVisionProgress {
	phase?: string;
	message?: string;
	progress?: number;
}

// ── What each still looks like (CLIP) ────────────────────────────────────────

/** A still every this many seconds for the looks-like index; coarser than the label pass, which is per 0.5 s. */
export const CLIP_STILL_SEC = 1.5;
/** The most stills one file gets; a long video is sampled more sparsely. */
export const CLIP_MAX_STILLS = 400;
/** Frames handed to the worker at a time. */
const CLIP_BATCH = 4;

/**
 * Vectors for a file's stills, with the `clip` family leased for the pass.
 * Null when the model cannot load on this device (a phone, no room): the
 * rest of the index still stands.
 */
async function clipPass(
	file: File,
	contentType: string,
	opts: { onProgress?: (p: LocalVisionProgress) => void; signal?: AbortSignal },
): Promise<LocalClipIndex | null> {
	const { acquire } = await import("@/lib/browser-ai/model-manager");
	try {
		// CLIP's download is asked about first. "Not now" skips this pass only.
		const { askClipDownload } = await import("./browser-clip/client");
		await askClipDownload(opts.signal);
	} catch (err) {
		console.warn("[local-vision] looks-like pass skipped:", err);
		return null;
	}
	let lease: { release(): void };
	try {
		lease = await acquire("clip", {
			reason: "local vision search",
			priority: "background",
			signal: opts.signal,
			onProgress: (p) => {
				const pct = p.total && p.loaded ? Math.round((p.loaded / p.total) * 10) : 1;
				opts.onProgress?.({ phase: "models", message: p.message ?? "Loading the picture model…", progress: 85 + Math.min(10, pct) });
			},
		});
	} catch (err) {
		console.warn("[local-vision] looks-like pass skipped:", err);
		// The rest of the index stands; a plan without cloud processing is told
		// what an account or an upgrade adds for a device that cannot hold CLIP.
		const { promptCloudForDevice } = await import("@/lib/browser-ai/device-refused");
		void promptCloudForDevice(browserAiText("vision.looksLikeNotHere"));
		return null;
	}
	try {
		const { openImage, openVideo, isImageFile } = await import("./browser-vision-index/client");
		const { embedImages, CLIP_INDEX_NAME } = await import("./browser-clip/client");
		const source = isImageFile(contentType, "", file) ? await openImage(file) : await openVideo(file);
		try {
			const times = source.isImage ? [0] : stillTimes(source.durationSec, CLIP_STILL_SEC, CLIP_MAX_STILLS);
			let dim = 0;
			const parts: Float32Array[] = [];
			for (let i = 0; i < times.length; i += CLIP_BATCH) {
				if (opts.signal?.aborted) throw new Error("Stopped");
				const batch = times.slice(i, i + CLIP_BATCH);
				const frames: ImageData[] = [];
				for (const t of batch) frames.push(await source.frameAt(t));
				const out = await embedImages(frames, { signal: opts.signal });
				dim = out.dim;
				parts.push(out.vectors);
				opts.onProgress?.({
					phase: "looks",
					message: `Reading what still ${Math.min(times.length, i + batch.length)} of ${times.length} looks like`,
					progress: 90 + Math.round(((i + batch.length) / times.length) * 9),
				});
			}
			const embeddings = new Float32Array(times.length * dim);
			let at = 0;
			for (const part of parts) {
				embeddings.set(part, at);
				at += part.length;
			}
			return { model: CLIP_INDEX_NAME, dim, times, embeddings };
		} finally {
			source.dispose();
		}
	} catch (err) {
		console.warn("[local-vision] looks-like pass failed:", err);
		return null;
	} finally {
		lease.release();
	}
}

/** A still that looks like the words at least this much (CLIP cosine; matches run 0.25 and up). */
export const CLIP_MIN_SCORE = 0.23;
/**
 * The strongest moments only: within a margin of the best still. The margin
 * is half the way from the best still down to the file's middle one, held
 * between these two. Measured on the tab's quantized CLIP, a still that shows
 * the words scores 0.26 to 0.28 and one that does not 0.20 to 0.25, so the
 * fixed 0.06 this was let every still over the floor in and a search of a
 * file with three different shots came back as the whole file. A file that is
 * one shot throughout (every still near the best) still comes back whole.
 */
const CLIP_BEST_MARGIN = 0.06;
const CLIP_TIGHT_MARGIN = 0.015;
const CLIP_TOP_MOMENTS = 8;

/**
 * Pure: the moments whose stills look most like the query vector. Stills
 * next to each other become one moment; the score is the best still's.
 */
export function rankClipMoments(
	index: { dim: number; times: readonly number[]; embeddings: Float32Array },
	query: Float32Array,
	opts: { minScore?: number; gapSec?: number; top?: number } = {},
): Array<{ t0: number; t1: number; score: number }> {
	const { dim, times, embeddings } = index;
	if (!dim || !times.length || query.length !== dim) return [];
	const minScore = opts.minScore ?? CLIP_MIN_SCORE;
	const gap = opts.gapSec ?? CLIP_STILL_SEC * 1.5;
	const scores = new Float32Array(times.length);
	let best = -1;
	for (let i = 0; i < times.length; i++) {
		let dot = 0;
		const base = i * dim;
		for (let k = 0; k < dim; k++) dot += embeddings[base + k] * query[k];
		scores[i] = dot;
		if (dot > best) best = dot;
	}
	const sorted = Array.from(scores).sort((x, y) => x - y);
	const mid = sorted.length >> 1;
	const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	const margin = Math.min(CLIP_BEST_MARGIN, Math.max(CLIP_TIGHT_MARGIN, (best - median) / 2));
	const floor = Math.max(minScore, best - margin);
	const moments: Array<{ t0: number; t1: number; score: number }> = [];
	let span: { t0: number; t1: number; score: number } | null = null;
	for (let i = 0; i < times.length; i++) {
		if (scores[i] < floor) continue;
		const t = times[i];
		if (span && t - span.t1 <= gap) {
			span.t1 = t;
			span.score = Math.max(span.score, scores[i]);
		} else {
			if (span) moments.push(span);
			span = { t0: t, t1: t, score: scores[i] };
		}
	}
	if (span) moments.push(span);
	return moments
		.sort((a, b) => b.score - a.score)
		.slice(0, opts.top ?? CLIP_TOP_MOMENTS)
		.sort((a, b) => a.t0 - b.t0)
		.map((m) => ({ t0: m.t0, t1: m.t1 + CLIP_STILL_SEC, score: m.score }));
}

/**
 * The query as a CLIP vector, with the family leased for the moment. Null when the model cannot load.
 * `quiet`: a search nobody pressed a button for (a search box as it is typed in). It never asks to
 * download CLIP: with no model on this computer there is no vector, and the search goes by words.
 */
async function embedQuery(query: string, opts: { quiet?: boolean } = {}): Promise<Float32Array | null> {
	// On a phone CLIP loads only when its browser can hold it (lib/device/local-ai-fit.ts);
	// otherwise the search goes on with the words and labels.
	if (phoneRefusal("clip")) return null;
	try {
		const { askClipDownload, clipLoaded } = await import("./browser-clip/client");
		if (opts.quiet && !clipLoaded()) {
			const [{ downloadAllowed }, { clipDownloadTarget }] = await Promise.all([import("@/lib/browser-ai/download-consent"), import("@/lib/browser-ai/model-downloads")]);
			if (!(await downloadAllowed(clipDownloadTarget()))) return null;
		}
		// CLIP's download is asked about first; after a no the search goes on without it.
		else await askClipDownload();
		const { acquire } = await import("@/lib/browser-ai/model-manager");
		const lease = await acquire("clip", { reason: "local vision search", priority: "interactive" });
		try {
			const { embedText } = await import("./browser-clip/client");
			return await embedText(query);
		} finally {
			lease.release();
		}
	} catch (err) {
		console.warn("[local-vision] looks-like search skipped:", err);
		return null;
	}
}

/**
 * Index one Local file with the vision models in this tab and keep the rows
 * on its record, then caption its keyframes when the device can hold the
 * picture model (the status row is `done` as soon as the index is; the
 * captions have their own `momentsStatus`). Resolves to the status row;
 * never throws for a model or decode failure (the record says `failed` and
 * why).
 */
export async function indexLocalSourceVision(
	fileId: string,
	opts: {
		onProgress?: (p: LocalVisionProgress) => void;
		signal?: AbortSignal;
		/** Start the file again and replace what is saved. Without it a press only finishes what is missing. */
		reindex?: boolean;
	} = {},
): Promise<VisionFileStatus> {
	const current = async () => localVisionStatus(fileId, (await readLocalSource(fileId))?.vision);
	if (running.has(fileId) || captioning.has(fileId)) return current();
	// Before the first await, so a status read in between never calls this run stopped.
	running.add(fileId);
	try {
		return await withFileLock(fileId, () => runLocalIndex(fileId, opts), current);
	} finally {
		running.delete(fileId);
		endLocalVisionJob(fileId);
	}
}

/** The least time between two saves of a run's rows: each one rewrites the file's record and its vectors. */
const PARTIAL_SAVE_MS = 15_000;

/** The appearance model, by the server's name for it (lib/source/vision/persist.ts): the tab's DINOv2-small. */
const APPEARANCE_MODEL = "dinov2_small";

interface IndexRows {
	faces: unknown[];
	appearance: unknown[];
	objects: unknown[];
	text: unknown[];
}

/**
 * Pure: what an earlier run of this file left to carry on from. Nothing for a
 * finished index, for a forced re-index, or for a record with no saved reach.
 */
export function localIndexResume(
	vision: LocalVisionIndex | null | undefined,
	reindex: boolean,
): { rows: IndexRows; reach: LocalIndexReach; durationSec: number | undefined } | null {
	if (reindex || !vision?.partial || vision.status === "done") return null;
	const reach = vision.partial;
	if (reach.stills === null && reach.text === null) return null;
	return {
		rows: {
			faces: [...(vision.faces ?? [])],
			appearance: [...(vision.appearance ?? [])],
			objects: [...(vision.objects ?? [])],
			text: [...(vision.text ?? [])],
		},
		reach,
		durationSec: vision.durationSec,
	};
}

/** Pure: a saved reach in the shape the tab's indexer resumes from (`TabIndexResume`). */
export function localResumeArgs(fileId: string, reach: LocalIndexReach) {
	const key = `${LOCAL_PROVIDER}::${fileId}`;
	return {
		files: [{ provider: LOCAL_PROVIDER, fileId }],
		...(reach.stills !== null ? { stills: { [key]: reach.stills } } : {}),
		...(reach.text !== null ? { text: { [key]: reach.text } } : {}),
		counts: { [key]: { ...reach.counts } },
	};
}

async function runLocalIndex(
	fileId: string,
	opts: { onProgress?: (p: LocalVisionProgress) => void; signal?: AbortSignal; reindex?: boolean },
): Promise<VisionFileStatus> {
	const row = await readLocalSource(fileId);
	if (!row) throw new Error(browserAiText("vision.fileGone"));
	// The work list's cancel and the caller's signal both end the run.
	const signal = beginLocalVisionJob(fileId, row.name, "index", "Starting the index");
	const forward = () => abortLocalVisionJob(fileId);
	if (opts.signal?.aborted) forward();
	opts.signal?.addEventListener("abort", forward, { once: true });
	const onProgress = (p: LocalVisionProgress) => {
		reportLocalVisionJob(fileId, p.message, p.progress);
		opts.onProgress?.(p);
	};
	const passOpts = { onProgress, signal };
	const startedAt = Date.now();
	// A finished index is left alone: the press is for the captions it lacks.
	let indexDone = row.vision?.status === "done" && !opts.reindex;
	try {
		if (!indexDone) {
			// Carrying on needs the rows an earlier run saved with their vectors on them again.
			const resumable = localIndexResume(row.vision, opts.reindex === true) !== null;
			const saved = resumable ? await localVisionWithVectors(fileId, row.vision, ["faces", "appearance"]) : null;
			const resume = resumable ? localIndexResume(saved, opts.reindex === true) : null;
			const rows: IndexRows = resume?.rows ?? { faces: [], appearance: [], objects: [], text: [] };
			let reach: LocalIndexReach | null = resume?.reach ?? null;
			let durationSec = resume?.durationSec;
			let savedAt = 0;
			// What made the face vectors, kept with their block: one model for every row, or null when the rows mix models or never said.
			let faceModel: string | null | undefined = rows.faces.length ? (row.vision?.vectors?.faces?.model ?? null) : undefined;
			const models = () => ({ faces: faceModel ?? null, appearance: APPEARANCE_MODEL });
			// The captions an earlier pass wrote stay: the next pass resumes from them.
			const saveRows = async (status: LocalVisionIndex["status"], error?: string) => {
				savedAt = Date.now();
				await updateLocalSourceVision(
					fileId,
					(fresh) => ({
						status,
						updatedAt: startedAt,
						...(durationSec !== undefined ? { durationSec } : {}),
						...(error ? { error } : {}),
						...(reach ? { ...rows, partial: reach } : {}),
						...keptMoments(fresh),
						// Looks made while the first model was declined stay; a re-index makes them again.
						...(opts.reindex ? {} : keptLooks(fresh)),
					}),
					{ models: models() },
				);
			};
			await saveRows("running");
			try {
				const file = await getLocalFile(fileId);
				if (!file) throw new Error(browserAiText("vision.fileUnreadable"));
				const url = URL.createObjectURL(file);
				try {
					const { runVisionIndexInTab } = await import("./browser-vision-index/client");
					const result = await runVisionIndexInTab(
						{ files: [{ provider: LOCAL_PROVIDER, fileId, url, name: row.name, contentType: row.type }] },
						{
							onProgress,
							signal,
							// Each slice lands on the record, so a reload or a closed tab
							// loses a few stills, not the file.
							persistChunk: async (chunk, at) => {
								if (chunk.replace) {
									rows.faces = [];
									rows.appearance = [];
									rows.objects = [];
									rows.text = [];
									faceModel = undefined;
								}
								if (chunk.faces?.length) {
									const said = chunk.faceModel ?? null;
									faceModel = faceModel === undefined || faceModel === said ? said : null;
								}
								rows.faces.push(...(chunk.faces ?? []));
								rows.appearance.push(...(chunk.appearance ?? []));
								rows.objects.push(...(chunk.objects ?? []));
								rows.text.push(...(chunk.text ?? []));
								if (typeof chunk.durationSec === "number") durationSec = chunk.durationSec;
								if (at) reach = { stills: at.stills, text: at.text, counts: { ...at.counts } };
								if (at?.complete || Date.now() - savedAt >= PARTIAL_SAVE_MS) await saveRows("running");
								return true;
							},
							loadResume: async () => (resume ? localResumeArgs(fileId, resume.reach) : null),
						},
					);
					const indexed = result.files?.[0];
					if (!result.ok || !indexed) throw new Error(result.error || browserAiText("vision.indexEmpty"));
					if (indexed.error) throw new Error(indexed.error);
					if (typeof indexed.durationSec === "number") durationSec = indexed.durationSec;
					const faces = sanitizeFaces(rows.faces);
					const appearance = (rows.appearance as WorkerAppearanceRow[]).filter(
						(r) => Array.isArray(r.embedding) && r.embedding.length === 384,
					);
					const objects = (rows.objects as WorkerObjectRow[]).filter((o) => o.score >= OBJECT_MIN_SCORE);
					const text = sanitizeText(rows.text);
					// Then what each still looks like, for searches in words the labels
					// do not have. Optional: the index stands without it.
					// Looks an earlier press already made (the first model declined then) are kept.
					const haveLooks = !opts.reindex && hasLooks((await readLocalSource(fileId))?.vision);
					const clip = haveLooks ? null : await clipPass(file, row.type, passOpts);
					// A cancel during the looks pass: the stills are saved, the looks are not.
					if (signal.aborted) throw new Error("Stopped");
					await updateLocalSourceVision(
						fileId,
						(fresh) => ({
							status: "done",
							updatedAt: Date.now(),
							durationSec,
							faces,
							appearance,
							objects,
							text,
							labels: labelsFromObjects(objects),
							clusterId: null,
							...(haveLooks ? keptLooks(fresh) : { clip }),
							...keptMoments(fresh),
						}),
						{ models: models() },
					);
				} finally {
					URL.revokeObjectURL(url);
				}
				running.delete(fileId);
				await reclusterLocalFiles();
				indexDone = true;
			} catch (err) {
				running.delete(fileId);
				// What was indexed stays with how far it got, so the next press carries on.
				const error = signal.aborted ? LOCAL_STOPPED_ERROR : err instanceof Error ? err.message : String(err);
				await saveRows("failed", error);
				// "Not now" to the first model is not a no to the looks: CLIP is asked
				// about on its own, and the file is then searchable by what it shows.
				if (!signal.aborted) {
					const { downloadConsentDeclined } = await import("@/lib/browser-ai/download-consent");
					if (downloadConsentDeclined(err) === true) await looksAfterDecline(fileId, row.type, passOpts);
				}
			}
		}
		running.delete(fileId);
		// Then what each keyframe shows, in words. Optional, like the looks-like
		// pass: a phone or a full tab skips it and the index still stands.
		if (indexDone && !signal.aborted) {
			const moments = (await readLocalSource(fileId))?.vision?.momentsStatus;
			if (moments !== "done" || opts.reindex) {
				beginLocalVisionJob(fileId, row.name, "captions", "Describing the scenes");
				await captionLocalMoments(fileId, passOpts);
			}
		}
	} finally {
		opts.signal?.removeEventListener("abort", forward);
	}
	const after = await readLocalSource(fileId);
	return localVisionStatus(fileId, after?.vision);
}

/** The looks pass for a file whose faces-and-objects model was declined; the record stays "failed" for that part. */
async function looksAfterDecline(
	fileId: string,
	contentType: string,
	passOpts: { onProgress?: (p: LocalVisionProgress) => void; signal?: AbortSignal },
): Promise<void> {
	try {
		if (hasLooks((await readLocalSource(fileId))?.vision)) return;
		const file = await getLocalFile(fileId);
		if (!file) return;
		const clip = await clipPass(file, contentType, passOpts);
		if (!clip || passOpts.signal?.aborted) return;
		await updateLocalSourceVision(fileId, (fresh) => (fresh ? { ...fresh, clip } : undefined));
	} catch (err) {
		console.warn("[local-vision] looks-like pass after a declined download failed:", err);
	}
}

// ── What each keyframe shows, in words (the picture model) ───────────────────

/** Files whose captions pass is running in this tab. */
const captioning = new Set<string>();

export function isLocalMomentsRunning(fileId: string): boolean {
	return captioning.has(fileId);
}

const DESCRIBE_FIELDS = ["setting", "action", "mood", "camera"] as const;
const VIDEO_NAME = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;
const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** A time's key: milliseconds, so two times that round to the same 3 dp match (as the timeline matches them). */
function msKey(t: number): number {
	return Math.round(t * 1000);
}

/** The moment fields a re-index keeps: the captions stand until a pass replaces them. */
function keptMoments(vision: LocalVisionIndex | null | undefined): Partial<LocalVisionIndex> {
	if (!vision) return {};
	const out: Partial<LocalVisionIndex> = {};
	if (vision.moments?.length) out.moments = vision.moments;
	if (vision.momentsStatus) out.momentsStatus = vision.momentsStatus;
	if (vision.momentsModel !== undefined) out.momentsModel = vision.momentsModel;
	if (vision.momentsError) out.momentsError = vision.momentsError;
	return out;
}

/**
 * Pure: a scene timeline's frames as moment rows, the shape the server keeps
 * in source_moments (lib/source/vision/moments.ts): the caption, what the
 * model said of the place, the action, the tone and the framing, and the
 * still when one was kept. One row per time (3 dp), the last one winning; a
 * frame with no caption is left out. Sorted by time.
 */
export function momentRowsFromFrames(
	frames: ReadonlyArray<TimelineFrame> | null | undefined,
	kind: MomentRow["kind"] = "scene",
): MomentRow[] {
	const byTime = new Map<number, MomentRow>();
	for (const frame of frames ?? []) {
		if (!frame || typeof frame !== "object") continue;
		const t = Number(frame.t);
		const caption = typeof frame.description === "string" ? frame.description.trim() : "";
		if (!Number.isFinite(t) || t < 0 || !caption) continue;
		const row: MomentRow = { tSec: msKey(t) / 1000, kind, caption };
		const said = frame.structured;
		for (const field of DESCRIBE_FIELDS) {
			const value = said && typeof said[field] === "string" ? (said[field] as string).trim() : "";
			if (value) row[field] = value;
		}
		row.stillUrl = typeof frame.imageUrl === "string" && frame.imageUrl ? frame.imageUrl : null;
		byTime.set(msKey(t), row);
	}
	return [...byTime.values()].sort((a, b) => a.tSec - b.tSec);
}

/**
 * Pure: moment rows as the frames a timeline resumes from (`existing` in
 * clipTimelineInTab's hooks), so a pass a closed tab cut short describes
 * only what is left. Answers are not scene lines and are left out, as are
 * rows with no caption. Sorted by time.
 */
export function framesFromMoments(rows: ReadonlyArray<MomentRow> | null | undefined): TimelineFrame[] {
	const frames: TimelineFrame[] = [];
	for (const row of rows ?? []) {
		if (!row || row.kind === "ask") continue;
		const t = Number(row.tSec);
		const caption = typeof row.caption === "string" ? row.caption.trim() : "";
		if (!caption || !Number.isFinite(t) || t < 0) continue;
		const structured: FrameDescription = { caption };
		for (const field of DESCRIBE_FIELDS) {
			const value = row[field];
			if (typeof value === "string" && value) structured[field] = value;
		}
		frames.push({ t, description: caption, ...(row.stillUrl ? { imageUrl: row.stillUrl } : {}), structured });
	}
	return frames.sort((a, b) => a.t - b.t);
}

/** Pure: `incoming` laid over `base`, one row per time (3 dp) and kind, the incoming row winning. Sorted by time. */
export function mergeMomentRows(
	base: ReadonlyArray<MomentRow> | null | undefined,
	incoming: ReadonlyArray<MomentRow> | null | undefined,
): MomentRow[] {
	const byKey = new Map<string, MomentRow>();
	for (const row of [...(base ?? []), ...(incoming ?? [])]) {
		if (!row || !Number.isFinite(row.tSec)) continue;
		byKey.set(`${msKey(row.tSec)}:${row.kind}`, row);
	}
	return [...byKey.values()].sort((a, b) => a.tSec - b.tSec || a.kind.localeCompare(b.kind));
}

type MomentFields = Pick<LocalVisionIndex, "moments" | "momentsStatus" | "momentsModel" | "momentsError">;

/** Write moment fields onto a file's vision record, in the same transaction as the read, so a write in between (a re-cluster) is kept. */
async function patchMoments(fileId: string, patch: Partial<MomentFields>): Promise<void> {
	await updateLocalSourceVision(fileId, (vision) => {
		if (!vision) return undefined;
		const next: LocalVisionIndex = { ...vision, ...patch };
		if ("momentsError" in patch && !patch.momentsError) delete next.momentsError;
		return next;
	});
}

/**
 * Caption a Local file's keyframes with the picture model in this tab: the
 * scene changes first (the box's scan, over every window of the file), then
 * keyframeTimes over them, then the scene timeline at those times. Each
 * chunk of captions lands on the record as it is made, so a closed tab loses
 * one chunk at most and the next index resumes from what was kept. A picture
 * is one describe at 0. Skipped (with the reason) on a device that cannot
 * hold the picture model, and for a file with no picture. Never throws.
 */
async function captionLocalMoments(
	fileId: string,
	opts: { onProgress?: (p: LocalVisionProgress) => void; signal?: AbortSignal },
): Promise<void> {
	if (captioning.has(fileId) || typeof window === "undefined") return;
	const row = await readLocalSource(fileId);
	if (!row?.vision) return;
	// The content type wins over the name: a mic recording is audio/webm.
	const type = (row.type || "").toLowerCase();
	const audio = type.startsWith("audio/");
	const image = type.startsWith("image/") || (!audio && !type.startsWith("video/") && IMAGE_NAME.test(row.name));
	const video = !image && (type.startsWith("video/") || (!audio && VIDEO_NAME.test(row.name)));
	if (!image && !video) {
		await patchMoments(fileId, { momentsStatus: "skipped", momentsError: browserAiText("vision.noPicture") });
		return;
	}
	captioning.add(fileId);
	let saved: MomentRow[] = row.vision.moments ?? [];
	const save = async (rows: MomentRow[], patch: Partial<MomentFields> = {}) => {
		saved = mergeMomentRows(saved, rows);
		await patchMoments(fileId, { ...patch, moments: saved });
	};
	const onProgress = opts.onProgress ?? (() => {});
	try {
		const { tabRefusal, understandInTab } = await import("./browser-understand");
		const refused = await tabRefusal();
		if (refused) {
			await patchMoments(fileId, { momentsStatus: "skipped", momentsError: browserAiText("vision.captionsNeedModel", { reason: refused }) });
			return;
		}
		await patchMoments(fileId, { momentsStatus: "running", momentsError: undefined });
		const file = await getLocalFile(fileId);
		if (!file) throw new Error(browserAiText("vision.fileUnreadable"));
		const url = URL.createObjectURL(file);
		try {
			if (image) {
				if (!saved.some((m) => m.tSec === 0 && m.caption)) {
					const result = (await understandInTab({ mode: "describe", images: [url] }, onProgress, opts.signal)) as {
						ok?: boolean;
						error?: string;
						model?: string;
						structured?: Record<string, unknown> | null;
					};
					const said = result?.structured ?? null;
					if (result?.ok !== true || !said) throw new Error(result?.error || browserAiText("vision.noCaption"));
					const caption = typeof said.caption === "string" ? said.caption : "";
					const description: FrameDescription = { caption };
					for (const field of DESCRIBE_FIELDS) if (typeof said[field] === "string") description[field] = said[field] as string;
					await save(momentRowsFromFrames([{ t: 0, description: caption, structured: description }], "caption"), {
						momentsModel: typeof result.model === "string" ? result.model : null,
					});
				}
				await save([], { momentsStatus: "done", momentsError: undefined });
				return;
			}
			const [{ openVideo }, { clipTimelineInTab, scanSceneChanges }, { keyframeTimes, sceneWindows }] = await Promise.all([
				import("./browser-vision-index/client"),
				import("./browser-clip-timeline"),
				import("@/lib/clip/timeline"),
			]);
			// buildClipTimeline describes its times before it scans its windows,
			// so the cuts the keyframes follow come from a scan of their own.
			onProgress({ phase: "scenes", message: "Finding the scene changes", progress: 1 });
			const source = await openVideo(file);
			const durationSec = source.durationSec;
			const sceneChanges: Array<{ t: number; score: number }> = [];
			try {
				const frameAt = (t: number) => {
					if (opts.signal?.aborted) throw new Error("Stopped");
					return source.frameAt(t);
				};
				for (const window of sceneWindows(durationSec)) {
					sceneChanges.push(...(await scanSceneChanges(frameAt, window.fromSec, window.toSec, durationSec)));
				}
			} finally {
				source.dispose();
			}
			const timeline = (await clipTimelineInTab(
				{ videoUrl: url, times: keyframeTimes({ durationSec, sceneChanges }), allTimes: true, keepImages: false },
				onProgress,
				opts.signal,
				{ existing: framesFromMoments(saved), onMoments: (frames) => save(momentRowsFromFrames(frames)) },
			)) as { frames?: TimelineFrame[]; model?: unknown };
			await save(momentRowsFromFrames(timeline?.frames), {
				momentsStatus: "done",
				momentsModel: typeof timeline?.model === "string" ? timeline.model : null,
				momentsError: undefined,
			});
		} finally {
			URL.revokeObjectURL(url);
		}
	} catch (err) {
		console.warn("[local-vision] captions pass failed:", err);
		const error = opts.signal?.aborted ? LOCAL_STOPPED_ERROR : err instanceof Error ? err.message : String(err);
		await patchMoments(fileId, { moments: saved, momentsStatus: "failed", momentsError: error }).catch(() => {});
	} finally {
		captioning.delete(fileId);
	}
}

/** On-screen text in a Local file for a time window, in the server's stored shape. */
export async function localTextRegions(
	fileId: string,
	from: number,
	to: number,
): Promise<{ indexed: boolean; regions: StoredTextRegion[] }> {
	const row = await readLocalSource(fileId);
	if (row?.vision?.status !== "done") return { indexed: false, regions: [] };
	const regions: StoredTextRegion[] = [];
	for (const r of sanitizeText(row.vision.text)) {
		const end = typeof r.tEndSec === "number" ? r.tEndSec : r.tSec;
		if (end < from || r.tSec > to) continue;
		regions.push({
			tSec: r.tSec,
			tEndSec: typeof r.tEndSec === "number" ? r.tEndSec : null,
			x: r.box.x,
			y: r.box.y,
			width: r.box.width,
			height: r.box.height,
			score: r.score,
			frameWidth: r.frameWidth,
			frameHeight: r.frameHeight,
			text: r.text ?? null,
			textScore: typeof r.textScore === "number" ? r.textScore : null,
		});
	}
	return { indexed: true, regions };
}

/** Everything saved for a Local file, in the shapes the previewer reads. Null when it is not on this computer. */
export async function localVisionSource(fileId: string): Promise<VisionSource | null> {
	const row = await readLocalSource(fileId);
	return row ? localVisionSourceOf(row) : null;
}

/** localVisionSource for a record already read (services/local-card-index.ts reads each file once). */
export async function localVisionSourceOf(row: Pick<LocalSourceRecord, "id" | "vision"> & Pick<Partial<LocalSourceRecord>, "speakers">): Promise<VisionSource> {
	const listed = [{ id: row.id, vision: row.vision ?? null }];
	await settleStoppedFiles(listed).catch(() => false);
	const vision = listed[0].vision ?? undefined;
	const faces = (vision?.faces ?? []) as WorkerFaceRow[];
	const objects = (vision?.objects ?? []) as WorkerObjectRow[];
	const text = sanitizeText(vision?.text);
	const framed = faces[0] ?? text[0];
	return {
		faces: faces.map((f) => ({ tSec: f.tSec, box: f.box })),
		appearance: ((vision?.appearance ?? []) as WorkerAppearanceRow[]).map((a) => ({ tSec: a.tSec, box: a.box })),
		objects: objects.map((o) => ({ tSec: o.tSec, label: o.label, score: o.score, box: o.box })),
		text: text.map((r) => ({
			tSec: r.tSec,
			tEndSec: typeof r.tEndSec === "number" ? r.tEndSec : null,
			text: r.text ?? null,
			score: typeof r.textScore === "number" ? r.textScore : r.score,
			box: r.box,
		})),
		moments: vision?.moments ?? [],
		tags: [],
		durationSec: vision?.durationSec ?? null,
		status: {
			index: vision?.status ?? "none",
			moments: vision?.momentsStatus ?? "none",
			segments: "none",
			...(row.speakers ? { speakers: localSpeakersStatus(row.id, row.speakers) } : {}),
		},
		frame: framed ? { width: framed.frameWidth, height: framed.frameHeight } : null,
		// Who is talking from the sound alone (services/local-speakers.ts): turns, no faces.
		...(row.speakers?.status === "done" && row.speakers.turns?.length ? { turns: row.speakers.turns } : {}),
	};
}

/** A "running" left on the record by a closed tab reads as failed, so the button comes back. */
function localSpeakersStatus(fileId: string, speakers: NonNullable<LocalSourceRecord["speakers"]>): string {
	if (speakers.status === "running" && !isLocalSpeakersRunning(fileId)) return "failed";
	if (speakers.status === "done" && (speakers.voices ?? 0) === 0) return "skipped";
	return speakers.status;
}

// ── Search inside a file, in this browser ────────────────────────────────────

export interface LocalSearchHit {
	t0: number;
	t1: number;
	text: string;
	kind: "spoken" | "vision";
	/** The matcher, as media search names it: transcript, object, ocr or visual. */
	source?: MatchSource;
	/** 0..1 by that matcher: the detector's best score for an object. */
	score?: number;
}

export interface LocalSearchResult {
	spoken: LocalSearchHit[];
	visual: LocalSearchHit[];
	/** Why a side of the search had nothing to look through. */
	note?: string;
}

/** Everyday words for what the detector calls things, and plurals. */
const LABEL_SYNONYMS: Record<string, string> = {
	people: "person",
	man: "person",
	men: "person",
	woman: "person",
	women: "person",
	guy: "person",
	girl: "person",
	boy: "person",
	kid: "person",
	child: "person",
	face: "person",
	someone: "person",
	phone: "cell phone",
	mobile: "cell phone",
	smartphone: "cell phone",
	iphone: "cell phone",
	bike: "bicycle",
	television: "tv",
	screen: "tv",
	monitor: "tv",
	computer: "laptop",
	puppy: "dog",
	kitten: "cat",
	automobile: "car",
	vehicle: "car",
	plane: "airplane",
	jet: "airplane",
	ball: "sports ball",
	football: "sports ball",
	soccer: "sports ball",
	basketball: "sports ball",
	mug: "cup",
	coffee: "cup",
	glass: "wine glass",
	sofa: "couch",
	plant: "potted plant",
	flower: "vase",
	bag: "handbag",
	purse: "handbag",
	luggage: "suitcase",
	drink: "bottle",
	beer: "bottle",
	water: "bottle",
	doughnut: "donut",
};

/** Query words as the index would name them: lowercase, singular, synonyms applied. */
export function searchTerms(query: string): string[] {
	const words = query
		.toLowerCase()
		.split(/[^a-z0-9']+/)
		.map((w) => w.replace(/^'+|'+$/g, ""))
		.filter((w) => w.length > 1);
	const out: string[] = [];
	for (const w of words) {
		const base = w.endsWith("es") && w.length > 4 ? w.slice(0, -2) : w.endsWith("s") && w.length > 3 ? w.slice(0, -1) : w;
		out.push(LABEL_SYNONYMS[w] ?? LABEL_SYNONYMS[base] ?? base);
	}
	return Array.from(new Set(out));
}

/** Stills come every `interval` seconds; detections closer than this are one moment. */
const OBJECT_SPAN_GAP_SEC = 2.5;
const MAX_HITS = 40;

/**
 * Pure: the spoken and visual moments that match a query. Spoken hits come
 * from the transcript words, visual ones from the object labels and the
 * on-screen text the index kept.
 */
export function searchVisionRows(
	rows: {
		words: ReadonlyArray<{ text: string; start: number; end: number }>;
		objects: ReadonlyArray<WorkerObjectRow>;
		text: ReadonlyArray<WorkerTextRow>;
		/** The picture model's lines, when the captions pass kept any. */
		moments?: ReadonlyArray<{ tSec: number; tEndSec?: number | null; kind?: string; caption?: string | null; setting?: string | null }>;
		indexed: boolean;
	},
	query: string,
): LocalSearchResult {
	const q = query.trim().toLowerCase();
	const terms = searchTerms(q);
	if (!terms.length) return { spoken: [], visual: [] };

	// Spoken: every place a query word is said, with its neighbours for context.
	const spoken: LocalSearchHit[] = [];
	const plain = (t: string) => t.toLowerCase().replace(/[^a-z0-9']+/g, "");
	const said = rows.words.map((w) => searchTerms(plain(w.text))[0] ?? "");
	let i = 0;
	while (i < rows.words.length && spoken.length < MAX_HITS) {
		if (!terms.includes(said[i])) {
			i += 1;
			continue;
		}
		// Extend over the run of matching or in-between words within a phrase.
		let j = i;
		while (j + 1 < rows.words.length && terms.includes(said[j + 1])) j += 1;
		const from = Math.max(0, i - 5);
		const to = Math.min(rows.words.length - 1, j + 5);
		spoken.push({
			t0: Math.max(0, rows.words[i].start - 0.5),
			t1: rows.words[j].end + 0.5,
			text: rows.words.slice(from, to + 1).map((w) => w.text).join(" "),
			kind: "spoken",
			source: "transcript",
			score: 1,
		});
		i = j + 1;
	}

	const visual: LocalSearchHit[] = [];
	if (rows.indexed) {
		// Captions: what the picture model said was there, so "factory floor" finds
		// footage nobody names out loud. The score is how much of the query it covers.
		for (const m of rows.moments ?? []) {
			if (visual.length >= MAX_HITS) break;
			const caption = m.caption?.trim();
			if (!caption || (m.kind && m.kind !== "caption")) continue;
			const said = new Set(
				`${caption} ${m.setting ?? ""}`
					.toLowerCase()
					.split(/[^a-z0-9']+/)
					.flatMap((word) => searchTerms(word)),
			);
			const matched = terms.filter((term) => said.has(term)).length;
			if (!matched) continue;
			visual.push({
				t0: m.tSec,
				t1: typeof m.tEndSec === "number" ? m.tEndSec : m.tSec + SCENE_WINDOW_SEC,
				text: caption,
				kind: "vision",
				source: "caption",
				score: matched / terms.length,
			});
		}
		// Objects: detections of a matching label, run together into moments.
		const matching = rows.objects
			.filter((o) => o.score >= OBJECT_MIN_SCORE && terms.includes(normalizeCocoLabel(o.label)))
			.sort((a, b) => a.tSec - b.tSec);
		let span: { label: string; t0: number; t1: number; best: number } | null = null;
		const flush = () => {
			if (span) {
				visual.push({
					t0: span.t0,
					t1: span.t1 + 0.5,
					text: `${span.label} (${span.best.toFixed(2)})`,
					kind: "vision",
					source: "object",
					score: span.best,
				});
			}
			span = null;
		};
		for (const o of matching) {
			const label = normalizeCocoLabel(o.label);
			if (span && span.label === label && o.tSec - span.t1 <= OBJECT_SPAN_GAP_SEC) {
				span.t1 = o.tSec;
				span.best = Math.max(span.best, o.score);
			} else {
				flush();
				span = { label, t0: o.tSec, t1: o.tSec, best: o.score };
			}
		}
		flush();
		// On-screen text: a line that contains the query, or every term of it.
		for (const t of rows.text) {
			const line = (t.text ?? "").trim();
			if (!line) continue;
			const low = line.toLowerCase();
			const lineTerms = searchTerms(low);
			if (!(low.includes(q) || terms.every((term) => lineTerms.includes(term)))) continue;
			visual.push({
				t0: t.tSec,
				t1: typeof t.tEndSec === "number" ? t.tEndSec : t.tSec + 0.5,
				text: `“${line}”`,
				kind: "vision",
				source: "ocr",
				score: 1,
			});
		}
		visual.sort((a, b) => a.t0 - b.t0);
	}

	let note: string | undefined;
	if (!rows.indexed && !rows.words.length) {
		note = browserAiText("vision.noteTranscribeAndIndex");
	} else if (!rows.indexed) {
		note = browserAiText("vision.noteIndexToo");
	} else if (!rows.words.length) {
		note = browserAiText("vision.noteTranscribeToo");
	}
	return { spoken: spoken.slice(0, MAX_HITS), visual: visual.slice(0, MAX_HITS), note };
}

/**
 * Search a file on This computer: its transcript, its index when it has one,
 * and, when the index kept CLIP vectors, the stills that look like the words.
 */
export async function searchLocalVision(fileId: string, query: string): Promise<LocalSearchResult> {
	const row = await readLocalSource(fileId);
	if (!row) throw new Error(browserAiText("vision.fileGone"));
	const indexed = row.vision?.status === "done";
	const found = searchVisionRows(
		{
			words: localTranscriptWords(row),
			objects: indexed ? ((row.vision?.objects ?? []) as WorkerObjectRow[]) : [],
			text: indexed ? sanitizeText(row.vision?.text) : [],
			moments: indexed ? (row.vision?.moments ?? []) : [],
			indexed,
		},
		query,
	);
	// The looks are searched whenever the file has them, with or without the rest of its index.
	const kept = hasLooks(row.vision) ? row.vision?.clip : null;
	if (kept?.times.length && query.trim()) {
		const vector = await embedQuery(query.trim());
		// The stills' vectors are read only now, from the vectors store.
		const clip = vector ? lookOf(await localVisionWithVectors(fileId, row.vision, ["look"])) : null;
		if (vector && clip) {
			const seen = new Set(found.visual.map((h) => `${h.t0.toFixed(1)}`));
			for (const m of rankClipMoments(clip, vector)) {
				if (seen.has(m.t0.toFixed(1))) continue;
				found.visual.push({
					t0: m.t0,
					t1: m.t1,
					text: browserAiText("vision.looksLikeHit", { query: query.trim(), score: m.score.toFixed(2) }),
					kind: "vision",
					source: "visual",
					score: m.score,
				});
			}
			found.visual.sort((a, b) => a.t0 - b.t0);
		}
	} else if (indexed && !kept) {
		found.note = [found.note, browserAiText("vision.noteLooksLikeAgain")].filter(Boolean).join(" ");
	}
	// The looks were searched though the first pass has not finished (its model
	// was declined, or it failed): what is on screen was not "not searched".
	if (!indexed && kept?.times.length) {
		found.note = localTranscriptWords(row).length
			? browserAiText("vision.noteFinishToo")
			: browserAiText("vision.noteTranscribeAndFinish");
	}
	return found;
}

// ── Scene lines for clip ideas ───────────────────────────────────────────────

/** One scene line per this many seconds of the local index. */
export const SCENE_WINDOW_SEC = 2;

/**
 * Pure: the index as scene lines, the shape the clip detector reads
 * (`VisionFrame`: a time and what is on screen then). The picture model's
 * captions, when the captions pass kept any, are the lines; otherwise they
 * are put together from the labels, faces and on-screen text per window, and
 * windows where nothing was seen are left out, so a change of scene reads as
 * a change of line.
 */
export function sceneFramesFromIndex(
	vision: Pick<LocalVisionIndex, "objects" | "text" | "faces" | "durationSec" | "moments" | "vectors"> | null | undefined,
	windowSec = SCENE_WINDOW_SEC,
): Array<{ t: number; description: string }> {
	if (!vision) return [];
	const captioned = framesFromMoments(vision.moments).map((f) => ({ t: f.t, description: f.description }));
	if (captioned.length) return captioned;
	const objects = ((vision.objects ?? []) as WorkerObjectRow[]).filter((o) => o.score >= OBJECT_MIN_SCORE);
	// Counted, not compared: the vectors stay in their store.
	const faces = sanitizeFaces(vision.faces, vision.vectors?.faces);
	const text = sanitizeText(vision.text);
	const windows = new Map<number, { labels: Map<string, number>; faces: number; lines: Set<string> }>();
	const at = (t: number) => {
		const key = Math.floor(t / windowSec) * windowSec;
		let w = windows.get(key);
		if (!w) {
			w = { labels: new Map(), faces: 0, lines: new Set() };
			windows.set(key, w);
		}
		return w;
	};
	for (const o of objects) {
		const label = normalizeCocoLabel(o.label);
		if (label === "person") continue; // faces say how many people more reliably
		const w = at(o.tSec);
		w.labels.set(label, (w.labels.get(label) ?? 0) + 1);
	}
	const facesByStill = new Map<number, number>();
	for (const f of faces) facesByStill.set(f.tSec, (facesByStill.get(f.tSec) ?? 0) + 1);
	for (const [tSec, n] of facesByStill) {
		const w = at(tSec);
		w.faces = Math.max(w.faces, n);
	}
	for (const t of text) {
		const line = (t.text ?? "").trim();
		if (!line) continue;
		const end = typeof t.tEndSec === "number" ? t.tEndSec : t.tSec;
		for (let k = Math.floor(t.tSec / windowSec) * windowSec; k <= end; k += windowSec) at(k).lines.add(line);
	}
	const out: Array<{ t: number; description: string }> = [];
	for (const [t, w] of [...windows.entries()].sort((a, b) => a[0] - b[0])) {
		const parts: string[] = [];
		if (w.faces > 0) parts.push(w.faces === 1 ? "one person" : `${w.faces} people`);
		const labels = [...w.labels.entries()].sort((a, b) => b[1] - a[1]).map(([label]) => label);
		if (labels.length) parts.push(labels.slice(0, 6).join(", "));
		if (w.lines.size) parts.push(`text on screen: ${[...w.lines].slice(0, 3).map((l) => `“${l}”`).join(" ")}`);
		if (parts.length) out.push({ t, description: parts.join("; ") });
	}
	return out;
}

/** Scene lines for a file on This computer, from the captions or the index kept here. Empty when it has neither. */
export async function localSceneFrames(fileId: string): Promise<Array<{ t: number; description: string }>> {
	const row = await readLocalSource(fileId);
	const vision = row?.vision;
	// Captions kept through a re-index still read while the new index runs.
	if (!vision || (vision.status !== "done" && !vision.moments?.length)) return [];
	return sceneFramesFromIndex(vision.status === "done" ? vision : { moments: vision.moments });
}

/** What the index saw in a file, for the Director and the Sources row. */
export async function describeLocalVision(fileId: string): Promise<{
	status: VisionFileStatus["status"];
	labels: string[];
	people: number;
	textLines: string[];
	clusterId: string | null;
	error?: string | null;
	/** The index kept what the stills look like, so a search can use words the labels lack. */
	looksLikeSearch: boolean;
	/** Keyframes the picture model captioned, so a search can find what a shot shows in words. */
	moments: number;
} | null> {
	const row = await readLocalSource(fileId);
	if (!row) return null;
	const status = localVisionStatus(fileId, row.vision);
	// The people are told apart by their face vectors, read from the vectors store for this.
	const faces = sanitizeFaces((await localVisionWithVectors(fileId, row.vision, ["faces"]))?.faces);
	const seen = new Set<string>();
	for (const t of sanitizeText(row.vision?.text)) {
		const line = (t.text ?? "").trim();
		if (line) seen.add(line);
	}
	return {
		status: status.status,
		labels: status.labels,
		people: peopleInFile(faces).length,
		textLines: [...seen].slice(0, 40),
		clusterId: status.clusterId,
		error: status.error,
		looksLikeSearch: Boolean(row.vision?.clip?.times.length),
		moments: framesFromMoments(row.vision?.moments).length,
	};
}

// ── Search every file on This computer ───────────────────────────────────────

/**
 * Pure: a word's rough stem, so "cups", "walking", "danced" and "puppies"
 * meet "cup", "walk", "dance" and "puppy": a plural, then an -ing or -ed,
 * then a doubled consonant and a final e come off. Crude on purpose; the
 * server's english stemmer plays this part in its caption search.
 */
export function wordStem(word: string): string {
	let w = String(word ?? "")
		.toLowerCase()
		.replace(/'s$/, "")
		.replace(/'/g, "");
	if (w.length > 4 && w.endsWith("ies")) w = `${w.slice(0, -3)}y`;
	else if (w.length > 4 && /(?:ss|x|z|ch|sh)es$/.test(w)) w = w.slice(0, -2);
	else if (w.length > 3 && w.endsWith("s") && !/(?:ss|us|is)$/.test(w)) w = w.slice(0, -1);
	const verb = /^(.{3,}?)(ing|ed)$/.exec(w);
	// "speed" and "need" are words, not "spe" + ed.
	if (verb && !(verb[2] === "ed" && verb[1].endsWith("e"))) {
		w = verb[1];
		if (/([bcdfghjkmnpqrtvwxy])\1$/.test(w)) w = w.slice(0, -1);
	}
	if (w.length > 3 && w.endsWith("e") && !w.endsWith("ee")) w = w.slice(0, -1);
	return w;
}

/** A caption counts when at least this share of the query's words is in it. */
export const CAPTION_MIN_COVERAGE = 0.5;

/**
 * Pure: the captioned moments a query names. A moment's words are its
 * caption, setting, action, mood and camera; its score is the share of the
 * query's words (stemmed, stopwords dropped) found there, and it counts at
 * `minCoverage` or more. A moment spans tSec..tEndSec (one still: tSec), as
 * the server's caption search returns it.
 */
export function matchMomentCaptions(
	moments: ReadonlyArray<MomentRow> | null | undefined,
	query: string,
	minCoverage = CAPTION_MIN_COVERAGE,
): Array<{ t0: number; t1: number; score: number; snippet: string; stillUrl: string | null }> {
	const wanted = [...new Set(tokenizeQuery(query).map(wordStem))];
	if (!wanted.length) return [];
	const out: Array<{ t0: number; t1: number; score: number; snippet: string; stillUrl: string | null }> = [];
	for (const row of moments ?? []) {
		if (!row || !Number.isFinite(row.tSec) || row.tSec < 0) continue;
		const fields = [row.caption, row.setting, row.action, row.mood, row.camera].filter(
			(s): s is string => typeof s === "string" && s.trim() !== "",
		);
		if (!fields.length) continue;
		const have = new Set(tokenizeQuery(fields.join(" ")).map(wordStem));
		const matched = wanted.filter((w) => have.has(w)).length;
		const score = matched / wanted.length;
		if (matched === 0 || score < minCoverage) continue;
		const end = typeof row.tEndSec === "number" && Number.isFinite(row.tEndSec) && row.tEndSec > row.tSec ? row.tEndSec : row.tSec;
		out.push({
			t0: row.tSec,
			t1: end,
			score,
			snippet: (row.caption?.trim() || fields.join(" ")).slice(0, 300),
			stillUrl: typeof row.stillUrl === "string" && row.stillUrl ? row.stillUrl : null,
		});
	}
	return out;
}

/** A text-to-still CLIP cosine at which a still counts as a full match (they run about 0.23 to 0.35). */
export const CLIP_FULL_MATCH = 0.35;
/** Two stills look alike at this CLIP cosine or more (still to still runs far higher than words to still). */
export const CLIP_SIMILAR_MIN = 0.8;
/** Hits within this of each other in one file are one span (stills come every 0.5 to 1.5 s). */
const SIMILAR_SPAN_GAP_SEC = 2.5;
/** Spans one file adds per matcher in a look-alike search. */
const MAX_SIMILAR_SPANS = 3;
/** "Like this moment": the faces and looks this close to tSec are the moment's. */
const SIMILAR_NEAR_SEC = 1.5;
/** Appearance rows clustered per file at most (union-find is quadratic). */
const MAX_APPEARANCE_ROWS = 300;

/** What a search reads of one file; `readLocalSource`'s record is one. */
export type LocalSearchRecord = Pick<LocalSourceRecord, "transcript" | "transcriptEdits"> & {
	name?: string;
	vision?: LocalVisionIndex | null;
};

/** What the library searches read, injectable so tests need no IndexedDB and no model. */
export interface LocalSearchDeps {
	listLocalSourceVision: () => Promise<Array<{ id: string; name: string; vision: LocalVisionIndex | null }>>;
	readLocalSource: (id: string) => Promise<LocalSearchRecord | null>;
	/** The query as a CLIP vector, or null when the model cannot load (or, `quiet`, is not on this computer). */
	embedQuery: (query: string, opts?: { quiet?: boolean }) => Promise<Float32Array | null>;
	/** One kind of a file's vectors from the vectors store (local-sources' fileVectors), read only when a match needs them. */
	fileVectors: (fileId: string, kind: LocalVectorKind, stamp?: string) => Promise<LocalVectorBlock | null>;
	/** Cards that mean what the query means, from the vectors kept in this browser (./local-card-meaning.ts). None when no file has them or the model is not here. */
	searchMeaning: (
		query: string,
		fileIds?: readonly string[],
		opts?: { possible?: boolean },
	) => Promise<Array<{ fileId: string; t0: number; t1: number; score: number; snippet: string; possible?: true }>>;
}

function searchDeps(deps: Partial<LocalSearchDeps> | undefined): LocalSearchDeps {
	return {
		listLocalSourceVision: deps?.listLocalSourceVision ?? listLocalSourceVision,
		readLocalSource: deps?.readLocalSource ?? readLocalSource,
		embedQuery: deps?.embedQuery ?? embedQuery,
		fileVectors: deps?.fileVectors ?? fileVectors,
		searchMeaning:
			deps?.searchMeaning ??
			// With other parts stood in for (a test), nothing of this browser's is read.
			(deps
				? async () => []
				: async (query, fileIds, opts) =>
						(await (await import("./local-card-meaning")).searchLocalMeaningByWords(query, { limit: 24, ...(fileIds ? { fileIds } : {}), ...(opts?.possible ? { possible: true } : {}) })).hits),
	};
}

/** How the searches read a file's vectors: the block, or the file's vision again when the block was written since. */
function vectorReader(d: LocalSearchDeps): VectorReader<LocalVisionIndex> {
	return {
		fileVectors: d.fileVectors,
		readVision: async (id) => (await d.readLocalSource(id))?.vision ?? null,
	};
}

/** A vision's clip with its vectors on it; null when it has none to compare. */
function lookOf(vision: LocalVisionIndex | null | undefined): LocalLookIndex | null {
	const clip = vision?.clip;
	return clip?.embeddings ? (clip as LocalLookIndex) : null;
}

export interface LocalLibrarySearchOptions {
	/** Only these files on This computer; every one when absent. */
	fileIds?: string[];
	/** Most moments returned (fuse.ts DEFAULT_LIMIT, at most MAX_LIMIT). */
	limit?: number;
	/** Also match what the stills look like (CLIP), which otherwise runs only when no words matched. */
	visual?: boolean;
	/** Also offer weak matches by meaning when nothing reaches the floor, each marked in its line: for a reader that judges them (the AI Director), never a search box. */
	possibleMeaning?: boolean;
	/** Never ask to download CLIP for this search: stills are matched only when the model is already on this computer. */
	quiet?: boolean;
	/** Matchers to run; all of them when absent. */
	sources?: MatchSource[];
	/** Only moments touching fromSec..toSec on the file's clock; null is open. */
	fromSec?: number | null;
	toSec?: number | null;
	/** False: files only. */
	moments?: boolean;
}

/** The model most of the files' vectors came from. */
function commonModel(models: readonly string[]): string {
	const count = new Map<string, number>();
	for (const m of models) count.set(m, (count.get(m) ?? 0) + 1);
	return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

function clampSearchLimit(limit: number | undefined): number {
	if (typeof limit !== "number" || !Number.isFinite(limit)) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function localNames(files: ReadonlyArray<{ id: string; name: string }>): Map<string, { name: string; sourceId: string; url: null }> {
	return new Map(files.map((f) => [reachableKeyOf(LOCAL_PROVIDER, f.id), { name: f.name || f.id, sourceId: LOCAL_SOURCE_ID, url: null }]));
}

/** A query the file name answers: the whole query in it, or every query word. */
function nameMatches(name: string, query: string): boolean {
	const low = name.toLowerCase();
	if (low.includes(query.toLowerCase())) return true;
	const wanted = tokenizeQuery(query).map(wordStem);
	if (!wanted.length) return false;
	const have = new Set(tokenizeQuery(name.replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[_.-]+/g, " ")).map(wordStem));
	return wanted.every((w) => have.has(w));
}

/** The file list: each file's best moment and how many it had, plus files only their name matched. */
function localFileResults(moments: MomentHit[], nameOnly: Map<string, string>, limit: number): FileResult[] {
	const out: FileResult[] = [];
	const listed = new Set<string>();
	for (const entry of rankFiles(moments).values()) {
		const best = entry.best;
		listed.add(best.fileId);
		out.push({
			id: `local:${best.fileId}`,
			source: "local",
			fileId: best.fileId,
			name: best.name,
			url: null,
			matchedOn: best.matchedOn[0] ?? "name",
			provider: LOCAL_PROVIDER,
			...(best.snippet ? { snippet: best.snippet } : {}),
			momentCount: entry.count,
			// A name that agrees with what is inside counts like one more source.
			score: entry.score + (nameOnly.has(best.fileId) ? AGREEMENT_BONUS : 0),
		});
	}
	for (const [fileId, name] of nameOnly) {
		if (listed.has(fileId)) continue;
		out.push({
			id: `local:${fileId}`,
			source: "local",
			fileId,
			name,
			url: null,
			matchedOn: "name",
			provider: LOCAL_PROVIDER,
			momentCount: 0,
			score: SOURCE_WEIGHT.name,
		});
	}
	return out.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit);
}

function rawHit(fileId: string, source: MatchSource, t0: number, t1: number, score: number, snippet: string, stillUrl?: string | null): RawHit {
	return { provider: LOCAL_PROVIDER, fileId, t0, t1: Math.max(t0, t1), source, score: Math.min(1, Math.max(0, score)), snippet, stillUrl: stillUrl ?? null };
}

/** One file's word matches: what is said, labels seen, text on screen, and the captions. */
function localWordHits(fileId: string, record: LocalSearchRecord | null, vision: LocalVisionIndex | null, query: string): RawHit[] {
	const indexed = vision?.status === "done";
	const found = searchVisionRows(
		{
			words: record ? localTranscriptWords(record) : [],
			objects: indexed ? ((vision?.objects ?? []) as WorkerObjectRow[]) : [],
			text: indexed ? sanitizeText(vision?.text) : [],
			indexed,
		},
		query,
	);
	const hits: RawHit[] = [];
	for (const h of found.spoken) hits.push(rawHit(fileId, "transcript", h.t0, h.t1, h.score ?? 1, h.text));
	for (const h of found.visual) {
		const source: MatchSource = h.source === "ocr" ? "ocr" : "object";
		// "dog (0.90)": the score rides the hit, not the words.
		const snippet = source === "object" ? h.text.replace(/\s*\(\d(?:\.\d+)?\)$/, "") : h.text;
		hits.push(rawHit(fileId, source, h.t0, h.t1, h.score ?? 1, snippet));
	}
	for (const m of matchMomentCaptions(vision?.moments, query)) {
		hits.push(rawHit(fileId, "caption", m.t0, m.t1, m.score, m.snippet, m.stillUrl));
	}
	return hits;
}

/**
 * Search every file on This computer at once, the way media_search does for
 * an account: the transcript, the object labels and on-screen text of the
 * index, the picture model's captions, and, when asked or when no word
 * matched anywhere, what the stills look like (one CLIP query vector against
 * every file's kept vectors). Hits are fused into moments with the server's
 * rules (lib/media/search/fuse.ts) and rolled up per file, with files whose
 * name alone matches after them. A record that cannot be read is skipped;
 * this never throws for one bad file.
 */
export async function searchLocalLibrary(
	query: string,
	opts: LocalLibrarySearchOptions = {},
	deps?: Partial<LocalSearchDeps>,
): Promise<MediaSearchOutput> {
	const q = typeof query === "string" ? query.trim() : "";
	if (!q) return { results: [], moments: [] };
	const d = searchDeps(deps);
	const only = opts.sources?.length ? new Set<MatchSource>(opts.sources) : null;
	const allow = (source: MatchSource) => !only || only.has(source);
	const wanted = opts.fileIds?.length ? new Set(opts.fileIds) : null;
	const listed = (await d.listLocalSourceVision().catch(() => [])).filter(
		(f) => f && typeof f.id === "string" && (!wanted || wanted.has(f.id)),
	);
	const raw: RawHit[] = [];
	const nameOnly = new Map<string, string>();
	const files: Array<{ id: string; name: string }> = [];
	const clips: Array<{ id: string; vision: LocalVisionIndex; clip: LocalClipIndex }> = [];
	for (const entry of listed) {
		try {
			const record = await d.readLocalSource(entry.id).catch(() => null);
			const name = record?.name || entry.name || entry.id;
			const vision = record?.vision ?? entry.vision ?? null;
			files.push({ id: entry.id, name });
			if (allow("name") && nameMatches(name, q)) nameOnly.set(entry.id, name);
			raw.push(...localWordHits(entry.id, record, vision, q).filter((h) => allow(h.source)));
			const clip = vision?.clip;
			if (vision && clip?.times?.length && clip.dim > 0) clips.push({ id: entry.id, vision, clip });
		} catch (err) {
			console.warn("[local-vision] a file was skipped in the search:", err);
		}
	}
	// What the stills look like: asked for, or the words matched nothing. One
	// query vector against every file's kept vectors, in this tab, so the
	// outcome is known before this returns (no job to poll).
	let visual: VisualOutcome | undefined;
	if (allow("visual") && clips.length && (opts.visual || raw.length === 0)) {
		const vector = await d.embedQuery(q, { quiet: opts.quiet === true }).catch(() => null);
		if (vector) {
			const reader = vectorReader(d);
			for (const { id, vision } of clips) {
				try {
					// One file's stills at a time, read from the vectors store only now.
					const clip = lookOf(await loadVisionVectors(id, vision, ["look"], reader));
					if (!clip) continue;
					for (const m of rankClipMoments(clip, vector)) {
						raw.push(rawHit(id, "visual", m.t0, m.t1, m.score / CLIP_FULL_MATCH, browserAiText("vision.looksLikeQuery", { query: q })));
					}
				} catch (err) {
					console.warn("[local-vision] a file's looks-like vectors were skipped:", err);
				}
			}
			visual = { status: "done", model: commonModel(clips.map((c) => c.clip.model)), skippedFiles: files.length - clips.length };
		} else if (opts.visual) {
			visual = { status: "none", reason: browserAiText("vision.looksLikeNoLoad") };
		}
	} else if (opts.visual) {
		visual = {
			status: "none",
			reason: allow("visual")
				? "No file here has the looks-like index yet: press Vision Index on it in Sources."
				: "visual is not among the sources asked for.",
		};
	}
	// What the cards mean: "a red car" finds the moment one is in the picture while someone talks of
	// something else. Only for files whose cards were made searchable by meaning; never asks for the model.
	if (allow("meaning")) {
		const known = new Set(files.map((f) => f.id));
		for (const m of await d.searchMeaning(q, opts.fileIds?.length ? opts.fileIds : undefined, { possible: opts.possibleMeaning === true }).catch(() => [])) {
			if (!known.has(m.fileId)) continue;
			// A possible match (under the floor, for a reader that judges it) says so in its line and ranks under every sure one.
			if (m.possible) raw.push(rawHit(m.fileId, "meaning", m.t0, m.t1, MEANING_POSSIBLE_SCORE, possibleMeaningSnippet(m.snippet)));
			else raw.push(rawHit(m.fileId, "meaning", m.t0, m.t1, meaningMatchScore(m.score), m.snippet));
		}
	}
	const from = typeof opts.fromSec === "number" && Number.isFinite(opts.fromSec) ? opts.fromSec : null;
	const to = typeof opts.toSec === "number" && Number.isFinite(opts.toSec) ? opts.toSec : null;
	const inWindow = raw.filter((h) => (from === null || h.t1 >= from) && (to === null || h.t0 <= to));
	const fused = fuseHits(inWindow, { limit: MAX_LIMIT, names: localNames(files) });
	const limit = clampSearchLimit(opts.limit);
	return {
		results: localFileResults(fused, nameOnly, limit),
		moments: opts.moments === false ? [] : fused.slice(0, limit),
		...(visual ? { visual } : {}),
	};
}

export interface SimilarLocalOptions {
	/** Like the moment at this second; like the whole file when absent. */
	tSec?: number | null;
	limit?: number;
	/** Accepted for media_find_similar's shape: the kept CLIP vectors are compared either way, since that costs no model here. */
	visual?: boolean;
}

/** Times within `gap` of each other as spans, the ones with the most hits first, `max` of them, by time. */
function spansOf(hits: ReadonlyArray<{ t: number; score: number }>, gap: number, max: number): Array<{ t0: number; t1: number; score: number }> {
	const sorted = [...hits].filter((h) => Number.isFinite(h.t)).sort((a, b) => a.t - b.t);
	const spans: Array<{ t0: number; t1: number; score: number; n: number }> = [];
	for (const h of sorted) {
		const last = spans.at(-1);
		if (last && h.t - last.t1 <= gap) {
			last.t1 = h.t;
			last.score = Math.max(last.score, h.score);
			last.n += 1;
		} else {
			spans.push({ t0: h.t, t1: h.t, score: h.score, n: 1 });
		}
	}
	return spans
		.sort((a, b) => b.n - a.n || b.score - a.score || a.t0 - b.t0)
		.slice(0, max)
		.sort((a, b) => a.t0 - b.t0)
		.map(({ t0, t1, score }) => ({ t0, t1, score }));
}

/** The rows taken at the still nearest `at`, when that still is within SIMILAR_NEAR_SEC. */
function rowsNear<T extends { tSec: number }>(rows: readonly T[], at: number): T[] {
	let best = Number.POSITIVE_INFINITY;
	for (const r of rows) best = Math.min(best, Math.abs(r.tSec - at));
	if (best > SIMILAR_NEAR_SEC) return [];
	return rows.filter((r) => Math.abs(Math.abs(r.tSec - at) - best) < 1e-6);
}

function appearanceRows(vision: LocalVisionIndex | null | undefined): WorkerAppearanceRow[] {
	return ((vision?.appearance ?? []) as WorkerAppearanceRow[]).filter(
		(r) => r && Number.isFinite(r.tSec) && Array.isArray(r.embedding) && r.embedding.length > 0,
	);
}

/** One mean vector per look in a file (the server's per-file clusters), from a sample of its rows. */
function looksInFile(rows: readonly WorkerAppearanceRow[]): number[][] {
	const step = Math.max(1, Math.ceil(rows.length / MAX_APPEARANCE_ROWS));
	const embs = rows.filter((_, i) => i % step === 0).map((r) => r.embedding);
	if (!embs.length) return [];
	const clusters = unionFindClusters(embs, CLUSTER_APPEARANCE);
	const groups = new Map<number, number[][]>();
	clusters.forEach((c, i) => {
		const g = groups.get(c) ?? [];
		g.push(embs[i]);
		groups.set(c, g);
	});
	return [...groups.values()].map(meanVector);
}

/** The CLIP vector of the still nearest `at`, or the file's mean look when `at` is null. */
function clipVectorOf(clip: LocalLookIndex, at: number | null): Float32Array {
	const { dim, times, embeddings } = clip;
	if (at !== null) {
		let index = 0;
		for (let i = 1; i < times.length; i++) if (Math.abs(times[i] - at) < Math.abs(times[index] - at)) index = i;
		return embeddings.slice(index * dim, (index + 1) * dim);
	}
	const mean = new Float32Array(dim);
	for (let i = 0; i < times.length; i++) for (let k = 0; k < dim; k++) mean[k] += embeddings[i * dim + k];
	let norm = 0;
	for (let k = 0; k < dim; k++) norm += mean[k] * mean[k];
	const scale = norm > 1e-12 ? 1 / Math.sqrt(norm) : 0;
	for (let k = 0; k < dim; k++) mean[k] *= scale;
	return mean;
}

type ListedVision = { id: string; name: string; vision: LocalVisionIndex | null };

/** A listed file's vision with the vectors of `kinds` read; null when they cannot be read. */
type VisionLoader = (file: ListedVision, kinds: LocalVectorKind[]) => Promise<LocalVisionIndex | null>;

/** Other files that show a person seen here (near `at` when given): a face there within the cluster test (FILE_FACE_MATCH). */
async function samePersonHits(self: ListedVision, others: readonly ListedVision[], at: number | null, load: VisionLoader): Promise<RawHit[]> {
	const faces = sanitizeFaces((await load(self, ["faces"]))?.faces);
	const people = peopleInFile(at === null ? faces : rowsNear(faces, at));
	if (!people.length) return [];
	const hits: RawHit[] = [];
	for (const other of others) {
		try {
			// Counted first from the rows alone: a file with no face that counts is not read.
			if (!sanitizeFaces(other.vision?.faces, other.vision?.vectors?.faces).length) continue;
			const theirs = sanitizeFaces((await load(other, ["faces"]))?.faces);
			if (!theirs.length) continue;
			let best = -1;
			let mine: number[] | null = null;
			let match: number[] | null = null;
			for (const pa of people) {
				for (const pb of peopleInFile(theirs)) {
					const s = cosineSimilarity(pa, pb);
					if (s > best) {
						best = s;
						mine = pa;
						match = pb;
					}
				}
			}
			if (!mine || !match || best < FILE_FACE_MATCH) continue;
			const seen = theirs
				.filter((f) => cosineSimilarity(f.embedding, mine) >= MIN_FACE_SCORE || cosineSimilarity(f.embedding, match) >= CLUSTER_FACE)
				.map((f) => ({ t: f.tSec, score: best }));
			for (const span of spansOf(seen, SIMILAR_SPAN_GAP_SEC, MAX_SIMILAR_SPANS)) {
				hits.push(rawHit(other.id, "entity", span.t0, span.t1 + 0.5, best, "same person"));
			}
		} catch (err) {
			console.warn("[local-vision] a file was skipped in the face match:", err);
		}
	}
	return hits;
}

/** Other files with a look (person or main subject, DINOv2) this close to one here: the server's appearance match. */
async function similarLookHits(self: ListedVision, others: readonly ListedVision[], at: number | null, load: VisionLoader): Promise<RawHit[]> {
	const rows = appearanceRows(await load(self, ["appearance"]));
	const mine = at === null ? looksInFile(rows) : rowsNear(rows, at).map((r) => r.embedding);
	if (!mine.length) return [];
	const hits: RawHit[] = [];
	for (const other of others) {
		try {
			if (!other.vision?.appearance?.length) continue;
			const seen: Array<{ t: number; score: number }> = [];
			for (const r of appearanceRows(await load(other, ["appearance"]))) {
				let score = -1;
				for (const m of mine) score = Math.max(score, cosineSimilarity(m, r.embedding));
				if (score >= MIN_APPEARANCE_SCORE) seen.push({ t: r.tSec, score });
			}
			for (const span of spansOf(seen, SIMILAR_SPAN_GAP_SEC, MAX_SIMILAR_SPANS)) {
				hits.push(rawHit(other.id, "object", span.t0, span.t1 + 0.5, span.score, "similar look"));
			}
		} catch (err) {
			console.warn("[local-vision] a file was skipped in the look match:", err);
		}
	}
	return hits;
}

/** Other files' stills that look like the one here nearest `at` (or like the whole file), by their kept CLIP vectors. */
async function lookAlikeStillHits(self: ListedVision, others: readonly ListedVision[], at: number | null, load: VisionLoader): Promise<RawHit[]> {
	if (!self.vision?.clip?.times?.length || !(self.vision.clip.dim > 0)) return [];
	const clip = lookOf(await load(self, ["look"]));
	if (!clip?.times?.length || !(clip.dim > 0)) return [];
	const vector = clipVectorOf(clip, at);
	const hits: RawHit[] = [];
	for (const other of others) {
		try {
			// Checked on what the record keeps before the stills are read.
			const kept = other.vision?.clip;
			if (!kept?.times?.length || kept.dim !== clip.dim || kept.model !== clip.model) continue;
			const theirs = lookOf(await load(other, ["look"]));
			if (!theirs) continue;
			for (const m of rankClipMoments(theirs, vector, { minScore: CLIP_SIMILAR_MIN, top: MAX_SIMILAR_SPANS })) {
				hits.push(rawHit(other.id, "visual", m.t0, m.t1, m.score, `looks alike (${m.score.toFixed(2)})`));
			}
		} catch (err) {
			console.warn("[local-vision] a file's looks-like vectors were skipped:", err);
		}
	}
	return hits;
}

/** Other files' captions that share the words of the caption here nearest `at` (the middle of the file when absent). */
function similarCaptionHits(self: LocalVisionIndex | null, others: readonly ListedVision[], at: number | null): RawHit[] {
	const rows = (self?.moments ?? []).filter((m) => m && m.kind !== "ask" && typeof m.caption === "string" && m.caption.trim());
	if (!rows.length) return [];
	const pivot = at ?? (typeof self?.durationSec === "number" && self.durationSec > 0 ? self.durationSec / 2 : rows[0].tSec);
	const nearest = rows.reduce((a, b) => (Math.abs(b.tSec - pivot) < Math.abs(a.tSec - pivot) ? b : a));
	const hits: RawHit[] = [];
	for (const other of others) {
		for (const m of matchMomentCaptions(other.vision?.moments, nearest.caption ?? "")) {
			hits.push(rawHit(other.id, "caption", m.t0, m.t1, m.score, m.snippet, m.stillUrl));
		}
	}
	return hits;
}

/**
 * Files and moments on This computer like one file, or like the moment at
 * `tSec` in it: the same person (faces, the cluster test), a similar look
 * (appearance, the server's thresholds), stills that look alike (the kept
 * CLIP vectors) and captions that share the words of the nearest caption.
 * The file itself is left out. Same shape as searchLocalLibrary. Throws only
 * when the file is not on this computer.
 */
export async function findSimilarLocal(
	fileId: string,
	opts: SimilarLocalOptions = {},
	deps?: Partial<LocalSearchDeps>,
): Promise<MediaSearchOutput> {
	const d = searchDeps(deps);
	const listed = (await d.listLocalSourceVision().catch(() => [])).filter((f) => f && typeof f.id === "string");
	const self = listed.find((f) => f.id === fileId);
	if (!self) throw new Error(browserAiText("vision.fileGone"));
	const others = listed.filter((f) => f.id !== fileId);
	const at = typeof opts.tSec === "number" && Number.isFinite(opts.tSec) && opts.tSec >= 0 ? opts.tSec : null;
	// Each file's vectors are read when a matcher gets to it, one kind at a time.
	const reader = vectorReader(d);
	const load: VisionLoader = (file, kinds) => loadVisionVectors(file.id, file.vision, kinds, reader).catch(() => null);
	const raw: RawHit[] = [
		...(await samePersonHits(self, others, at, load)),
		...(await similarLookHits(self, others, at, load)),
		...(await lookAlikeStillHits(self, others, at, load)),
		...similarCaptionHits(self.vision, others, at),
	];
	const fused = fuseHits(raw, { limit: MAX_LIMIT, names: localNames(others) });
	const limit = clampSearchLimit(opts.limit);
	return { results: localFileResults(fused, new Map(), limit), moments: fused.slice(0, limit) };
}
