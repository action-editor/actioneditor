/**
 * Browser vision index: the box's `runVisionIndex` for the user's own tab.
 *
 * The main thread fetches each file, pulls stills off a <video> (or decodes
 * the image), and hands every frame to the worker; the worker returns the
 * rows. Rows are written the way the box writes them: a chunk every
 * CHUNK_STILLS stills through /api/source-vision/persist (the tab's
 * equivalent of the worker PATCH's `visionChunk`), with `replace` on the
 * first chunk so a retry does not stack, and the job result carries a
 * summary. The four model families are leased from the model manager for
 * the whole file, so nothing evicts them mid-index and the ledger counts them.
 *
 * Text is read on the same stills as the faces and objects. How often those
 * stills are taken is the device's `indexStillSec` preference (Settings → AI
 * Models, default every 0.5 s). The still cap scales with the interval so a
 * finer interval keeps a bound on the work, and grows on a long file so a
 * still is never more than 2 s from the last (stillCapFor).
 *
 * A file is picked up inside the file, as on a box: each chunk carries how
 * far the saved rows go, text is saved up to the last line that had left the
 * screen (cutTextSpans), and a run asks the persist route where the file got
 * to before it starts (lib/source/vision/shared/index-resume.ts). The 9B
 * box's Chrome passes `stillSec: 1` and a `betweenStills` hook that runs the
 * jobs waiting behind the index.
 */

import { acquire, type LoadProgress, noteUnloaded } from "@/lib/browser-ai/model-manager";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import { isRetryableSharedError } from "@/lib/browser-ai/shared-models/protocol";
import { runShared } from "@/lib/browser-ai/shared-models/run";
import { normalizeIndexStillSec } from "@/lib/browser-ai/browser-ai-preference";
import { stillCapFor, stillStride, stillTimes } from "@/lib/source/vision/shared/decode";
import { useSettingsStore } from "../../stores/settings-store";
import { CHUNK_STILLS, INDEX_MAX_SIDE, VISION_INDEX_FAMILIES } from "@/lib/source/vision/shared/models";
import { buildTextSpans, cutTextSpans, type TextFrame } from "@/lib/source/vision/shared/ocr-decode";
import { fileIndexResume, planIndexStills, type IndexReach, type TabIndexResume } from "@/lib/source/vision/shared/index-resume";
import type { WorkerAppearanceRow, WorkerFaceRow, WorkerFileIndex, WorkerObjectRow, WorkerTextRow, WorkerVisionIndexResult } from "@/lib/source/vision/types";
import type { VisionIndexChunk } from "@/lib/source/vision/persist";
import { FACE_MODEL } from "@/lib/source/vision/shared/models";
import type { TextLine } from "@/lib/source/vision/shared/ocr-decode";
import type { StillResult, VisionWorkerRequest, VisionWorkerResponse } from "./index.worker";

type WithoutId<T> = T extends { id: string } ? Omit<T, "id"> : never;

let worker: Worker | null = null;
let loaded = false;
let loadedDevice: "webgpu" | "wasm" | null = null;
/** Why the last worker died, so a later "not loaded" says so. */
let lastCrash: string | null = null;
let nextId = 1;
const pending = new Map<
	string,
	{ resolve: (v: VisionWorkerResponse) => void; reject: (e: Error) => void; onProgress?: (p: LoadProgress) => void }
>();

function getWorker(): Worker {
	if (!worker) {
		worker = new Worker(new URL("./index.worker.ts", import.meta.url), { type: "module" });
		worker.addEventListener("message", (ev: MessageEvent<VisionWorkerResponse>) => {
			const m = ev.data;
			const p = pending.get(m.id);
			if (!p) return;
			if (m.type === "progress") {
				p.onProgress?.({ loaded: m.loaded, total: m.total, message: m.file });
				return;
			}
			pending.delete(m.id);
			if (m.type === "error") p.reject(new Error(m.message));
			else p.resolve(m);
		});
		const created = worker;
		worker.addEventListener("error", (e) => {
			const err = new Error(e.message || "The vision-index worker crashed");
			lastCrash = err.message;
			for (const [, p] of pending) p.reject(err);
			pending.clear();
			if (worker !== created) return;
			worker = null;
			loaded = false;
			loadedDevice = null;
			// The four models died with the worker: the ledger and their model locks let go too.
			created.terminate();
			for (const family of VISION_INDEX_FAMILIES) noteUnloaded(family);
		});
	}
	return worker;
}

function request(
	msg: WithoutId<VisionWorkerRequest>,
	opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal; transfer?: Transferable[] } = {},
): Promise<VisionWorkerResponse> {
	const id = `v${nextId++}`;
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject, onProgress: opts.onProgress });
		opts.signal?.addEventListener(
			"abort",
			() => {
				if (pending.delete(id)) reject(new Error("Stopped"));
			},
			{ once: true },
		);
		const w = getWorker();
		const full = { ...msg, id } as VisionWorkerRequest;
		if (opts.transfer) w.postMessage(full, opts.transfer);
		else w.postMessage(full);
	});
}

/** Download (once) and open every index model. Per-file bytes reach the ledger through `onProgress`. */
export async function loadVisionIndexModels(opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {}): Promise<void> {
	if (loaded) return;
	const files = new Map<string, { loaded: number; total: number }>();
	const res = await request(
		{ type: "load" },
		{
			signal: opts.signal,
			onProgress: (p) => {
				const key = p.message ?? "model";
				const cur = files.get(key) ?? { loaded: 0, total: 0 };
				if (typeof p.total === "number" && p.total > 0) cur.total = p.total;
				if (typeof p.loaded === "number") cur.loaded = p.loaded;
				files.set(key, cur);
				let done = 0;
				let total = 0;
				for (const f of files.values()) {
					done += f.loaded;
					total += f.total;
				}
				opts.onProgress?.({ loaded: done, total: total > 0 ? total : undefined, message: `Downloading ${key}` });
			},
		},
	);
	if (res.type === "loaded") loadedDevice = res.device;
	loaded = true;
}

export async function unloadVisionIndex(): Promise<void> {
	if (!worker) return;
	try {
		await request({ type: "unload" });
	} finally {
		loaded = false;
		loadedDevice = null;
		worker.terminate();
		worker = null;
		pending.clear();
	}
}

export function visionIndexLoaded(): boolean {
	return loaded;
}

export function visionIndexDevice(): "webgpu" | "wasm" | null {
	return loadedDevice;
}

// The family adapters' `isLoaded` is synchronous and must not import this
// module eagerly, so they read the state through this hook.
if (typeof globalThis !== "undefined") {
	(globalThis as unknown as { __ecVisionIndexLoaded?: () => boolean }).__ecVisionIndexLoaded = visionIndexLoaded;
}

const NOT_LOADED = "The vision-index models are not loaded.";

/**
 * The family a still is routed by. One worker holds all four models, a tab
 * leases them in this order, and the first lock is the one a second tab
 * finds taken, so whoever holds it holds the set.
 */
const STILL_FAMILY = VISION_INDEX_FAMILIES[0];

/**
 * One still through the index models, on whichever tab of this browser holds
 * them: this one (loading them if no tab has them) or the one that does
 * (one copy per browser, lib/browser-ai/shared-models/). The still goes
 * there as ImageData, which a BroadcastChannel copies: 3.7 MB for a
 * 1280×720 still (INDEX_MAX_SIDE); its rows come back, a few KB with the
 * 512-number face embeddings.
 */
export async function indexStill(frame: ImageData, tSec: number, text: boolean, only?: "text" | "faces"): Promise<StillResult> {
	// Asked here, in the tab the work started in, before the still goes to the
	// tab that holds the models; the holder's own load only checks.
	await askBeforeVisionDownload();
	return runShared<StillResult>({
		family: STILL_FAMILY,
		variant: null,
		task: "still",
		payload: { frame, tSec, text, only: only ?? null },
		local: () => indexStillHere(frame, tSec, text, only),
		priority: "background",
		reason: "vision index",
	});
}

/** The holder's half: another tab's still, read with this tab's models. */
registerSharedTask(STILL_FAMILY, "still", (payload) => {
	const p = payload as { frame: ImageData; tSec: number; text: boolean; only: "text" | "faces" | null };
	return indexStillHere(p.frame, p.tSec, p.text, p.only ?? undefined);
});

/**
 * The index models are about 305 MB the first time: asked in the tab that
 * loads them, before anything is fetched, and not again once they are here
 * (lib/browser-ai/download-consent.ts). A hidden session or background work
 * with nobody to ask gets a DownloadConsentError instead of a download.
 */
async function askBeforeVisionDownload(signal?: AbortSignal): Promise<void> {
	if (loaded) return;
	const [{ checkDownload }, { VISION_INDEX_PURPOSE, visionIndexDownloadTarget }] = await Promise.all([
		import("@/lib/browser-ai/download-consent"),
		import("@/lib/browser-ai/model-downloads"),
	]);
	await checkDownload(visionIndexDownloadTarget(), { mode: "ask", purpose: VISION_INDEX_PURPOSE, signal });
}

/**
 * Lease the four index families in this tab around `run`, loading them
 * through the manager when they are not resident (so the ledger counts them
 * and their model locks say this tab has them). Throws a retryable
 * "not-holder" when another tab holds them.
 */
async function withVisionLeases<T>(run: () => Promise<T>): Promise<T> {
	const leases: Array<{ release(): void }> = [];
	try {
		for (const family of VISION_INDEX_FAMILIES) {
			leases.push(await acquire(family, { reason: "vision index", priority: "background", sharedLocalOnly: true }));
		}
		return await run();
	} finally {
		for (const lease of leases) lease.release();
	}
}

/**
 * A still in this tab. The manager's lease can outlive the worker (a lost GPU
 * device drops the worker), so a frame that finds the worker empty loads the
 * models back in place, and a crash mid-still leases them again (the crash
 * told the manager they went) and tries once more.
 */
async function indexStillHere(frame: ImageData, tSec: number, text: boolean, only?: "text" | "faces"): Promise<StillResult> {
	const send = async (): Promise<StillResult> => {
		// The buffer is transferred, so each try sends its own copy.
		const data = new Uint8ClampedArray(frame.data).buffer as ArrayBuffer;
		const res = await request(
			{ type: "still", tSec, width: frame.width, height: frame.height, data, text, ...(only ? { only } : {}) },
			{ transfer: [data] },
		);
		if (res.type !== "still") throw new Error("Unexpected worker reply");
		return res.result;
	};
	const attempt = () =>
		withVisionLeases(async () => {
			if (!loaded || !worker) {
				loaded = false;
				await loadVisionIndexModels();
				lastCrash = null;
			}
			return send();
		});
	try {
		return await attempt();
	} catch (e) {
		if (isRetryableSharedError(e)) throw e;
		const message = e instanceof Error ? e.message : String(e);
		if (message !== NOT_LOADED && !lastCrash) throw e;
		const crash = lastCrash;
		lastCrash = null;
		loaded = false;
		try {
			return await attempt();
		} catch (retry) {
			if (isRetryableSharedError(retry)) throw retry;
			const why = retry instanceof Error ? retry.message : String(retry);
			throw new Error(crash ? `The vision-index worker crashed (${crash}); reloading failed: ${why}` : why);
		}
	}
}

/**
 * PP-OCR over one still, nothing else: the brand-text check of a QC in the
 * tab (packages/actioneditor-editor/services/browser-qc.ts). Loads the index models
 * the first time, as a full still would.
 */
export async function readStillText(frame: ImageData): Promise<TextLine[]> {
	return (await indexStill(frame, 0, true, "text")).lines;
}

/**
 * YuNet faces with their AuraFace embeddings over one still, nothing else:
 * the face score of a compare in the tab (browser-compare.ts).
 */
export async function embedStillFaces(frame: ImageData): Promise<StillResult["faces"]> {
	return (await indexStill(frame, 0, false, "faces")).faces;
}

// ── Frames ───────────────────────────────────────────────────────────────

function frameSize(w: number, h: number): { width: number; height: number } {
	const scale = Math.min(1, INDEX_MAX_SIDE / Math.max(w, h));
	const even = (v: number) => Math.max(2, Math.round((v * scale) / 2) * 2);
	return { width: even(w), height: even(h) };
}

function waitFor(target: EventTarget, event: string, timeoutMs: number, what: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			cleanup();
			reject(new Error(`${what} timed out`));
		}, timeoutMs);
		const onOk = () => {
			cleanup();
			resolve();
		};
		const onErr = () => {
			cleanup();
			reject(new Error(`${what} failed`));
		};
		const cleanup = () => {
			clearTimeout(timer);
			target.removeEventListener(event, onOk);
			target.removeEventListener("error", onErr);
		};
		target.addEventListener(event, onOk, { once: true });
		target.addEventListener("error", onErr, { once: true });
	});
}

/** A file opened for stills; shared with the local CLIP pass (services/local-vision.ts). */
export interface FrameSource {
	width: number;
	height: number;
	/** The file's own picture width, before the frames were shrunk to the index size. */
	sourceWidth?: number;
	durationSec: number;
	isImage: boolean;
	frameAt(tSec: number): Promise<ImageData>;
	dispose(): void;
}

function canvasFor(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
	const canvas = document.createElement("canvas");
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext("2d", { willReadFrequently: true });
	if (!ctx) throw new Error("Could not create a 2D canvas context.");
	return { canvas, ctx };
}

export async function openImage(blob: Blob): Promise<FrameSource> {
	const bitmap = await createImageBitmap(blob);
	const { width, height } = frameSize(bitmap.width, bitmap.height);
	const { ctx } = canvasFor(width, height);
	return {
		width,
		height,
		sourceWidth: bitmap.width,
		durationSec: 0,
		isImage: true,
		async frameAt() {
			ctx.drawImage(bitmap, 0, 0, width, height);
			return ctx.getImageData(0, 0, width, height);
		},
		dispose() {
			bitmap.close();
		},
	};
}

export async function openVideo(blob: Blob): Promise<FrameSource> {
	const url = URL.createObjectURL(blob);
	const video = document.createElement("video");
	video.muted = true;
	video.playsInline = true;
	video.preload = "auto";
	video.src = url;
	try {
		await waitFor(video, "loadedmetadata", 30_000, "Reading the video");
	} catch (e) {
		URL.revokeObjectURL(url);
		throw e;
	}
	let duration = Number.isFinite(video.duration) ? video.duration : 0;
	if (!(duration > 0)) {
		// A fragmented or live-recorded file reports Infinity until the end is seen.
		try {
			video.currentTime = 1e8;
			await waitFor(video, "seeked", 10_000, "Finding the end of the video");
			duration = Number.isFinite(video.duration) ? video.duration : 0;
		} catch {
			duration = 0;
		}
	}
	const { width, height } = frameSize(video.videoWidth || 2, video.videoHeight || 2);
	const { ctx } = canvasFor(width, height);
	return {
		width,
		height,
		sourceWidth: video.videoWidth || width,
		durationSec: duration,
		isImage: false,
		async frameAt(tSec: number) {
			const target = duration > 0 ? Math.min(tSec, Math.max(0, duration - 0.05)) : 0;
			if (Math.abs(video.currentTime - target) > 0.01 || video.readyState < 2) {
				video.currentTime = target;
				await waitFor(video, "seeked", 20_000, `Seeking to ${target.toFixed(1)}s`);
			}
			ctx.drawImage(video, 0, 0, width, height);
			return ctx.getImageData(0, 0, width, height);
		},
		dispose() {
			video.pause();
			video.removeAttribute("src");
			video.load();
			URL.revokeObjectURL(url);
		},
	};
}

async function fetchSource(url: string): Promise<Blob> {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`fetch ${res.status}`);
	return res.blob();
}

export function isImageFile(contentType: string | undefined, url: string, blob: Blob): boolean {
	if (/^image\//i.test(contentType ?? "")) return true;
	if (/^image\//i.test(blob.type)) return true;
	return /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(url);
}

// ── One file ─────────────────────────────────────────────────────────────

/** The still interval this device chose, validated; the default when the store is empty. */
export function preferredStillSec(): number {
	try {
		return normalizeIndexStillSec(useSettingsStore.getState().browserAi?.indexStillSec);
	} catch {
		return normalizeIndexStillSec(undefined);
	}
}

export interface IndexFileRef {
	provider: string;
	fileId: string;
	url?: string;
	name?: string;
	contentType?: string;
}

export interface IndexProgress {
	phase?: string;
	message?: string;
	progress?: number;
	chunksDone?: number;
	chunksTotal?: number;
}

export interface RunVisionIndexOptions {
	onProgress?: (p: IndexProgress) => void;
	/**
	 * Save one slice with how far the file's saved rows go; true when the
	 * server kept it. The box's `onChunk`.
	 */
	persistChunk?: (chunk: VisionIndexChunk, reach?: IndexReach) => Promise<boolean>;
	/**
	 * Where an earlier run of this file stopped, so it continues from there.
	 * The server's answer when the chunks go through the tab's persist route;
	 * nothing with a `persistChunk` of the caller's own.
	 */
	loadResume?: (file: IndexFileRef) => Promise<TabIndexResume | null>;
	signal?: AbortSignal;
	/** Still interval in seconds; the device's preference when unset. */
	stillSec?: number;
	/** Called between stills, so the page can run jobs waiting behind this one. */
	betweenStills?: () => Promise<void>;
}

type SaveChunk = (chunk: VisionIndexChunk, reach: IndexReach) => Promise<void>;
type IndexedFile = WorkerFileIndex & { counts?: Record<string, number> };

async function indexOneFile(
	file: IndexFileRef,
	opts: RunVisionIndexOptions,
	saveChunk: SaveChunk | null,
	loadResume: ((file: IndexFileRef) => Promise<TabIndexResume | null>) | null,
): Promise<IndexedFile> {
	const url = String(file.url ?? "").trim();
	if (!url) return { provider: file.provider, fileId: file.fileId, error: "url required" };
	opts.onProgress?.({ phase: "download", message: "Downloading source", progress: 8 });
	const blob = await fetchSource(url);
	const { scratchBytes } = await import("@/lib/browser-ai/model-manager");
	const releaseScratch = scratchBytes("vision-index source", blob.size);
	const source = isImageFile(file.contentType, url, blob) ? await openImage(blob) : await openVideo(blob);
	const faces: WorkerFaceRow[] = [];
	const appearance: WorkerAppearanceRow[] = [];
	const objects: WorkerObjectRow[] = [];
	const text: WorkerTextRow[] = [];
	const buf = { faces: [] as WorkerFaceRow[], appearance: [] as WorkerAppearanceRow[], objects: [] as WorkerObjectRow[], text: [] as WorkerTextRow[], stills: 0 };
	const durationSec = source.durationSec;
	// Where an earlier run of this file stopped (a tab's or a box's): the
	// stills up to `from.stills` and the text up to `from.text` are saved.
	const from = saveChunk && loadResume && !source.isImage ? fileIndexResume(await loadResume(file).catch(() => null), file) : fileIndexResume(null, file);
	const counts = { ...from.counts };
	let replaced = from.active;
	let stillsUntil = from.stills;
	let textUntil = from.text;
	const flush = async (force: boolean, complete = false) => {
		if (!saveChunk) return;
		if (!force && buf.stills < CHUNK_STILLS) return;
		if (buf.stills === 0 && !buf.text.length && replaced && !complete) return;
		counts.faces += buf.faces.length;
		counts.appearance += buf.appearance.length;
		counts.objects += buf.objects.length;
		counts.text += buf.text.length;
		const chunk: VisionIndexChunk = {
			provider: file.provider,
			fileId: file.fileId,
			durationSec,
			replace: !replaced,
			faceModel: FACE_MODEL,
			faces: buf.faces,
			appearance: buf.appearance,
			objects: buf.objects,
			text: buf.text,
		};
		buf.faces = [];
		buf.appearance = [];
		buf.objects = [];
		buf.text = [];
		buf.stills = 0;
		replaced = true;
		await saveChunk(chunk, { stills: stillsUntil, text: textUntil, counts: { ...counts }, ...(complete ? { complete: true } : {}) });
	};
	try {
		const interval = opts.stillSec ? normalizeIndexStillSec(opts.stillSec) : preferredStillSec();
		const cap = stillCapFor(interval, durationSec);
		const times = source.isImage ? [0] : stillTimes(durationSec, interval, cap);
		const step = source.isImage ? 0 : stillStride(durationSec, interval, cap);
		const plan = planIndexStills(times, from);
		let textFrames: TextFrame[] = [];
		// Finished text goes up with the stills. The cut is tried less often as
		// the frames held grow (a line on screen for the whole file holds every
		// frame), so the tries stay a small share of the work.
		let cutAt = CHUNK_STILLS;
		const saveFinishedText = () => {
			if (!saveChunk || textFrames.length < cutAt) return;
			const cut = cutTextSpans(textFrames, step, source.width, source.height);
			if (cut.reachSec !== null) {
				text.push(...cut.spans);
				buf.text.push(...cut.spans);
				textFrames = cut.keep;
				textUntil = cut.reachSec;
			}
			cutAt = textFrames.length + Math.max(CHUNK_STILLS, Math.ceil(textFrames.length / 2));
		};
		let n = times.length - plan.length;
		for (const { t, textOnly } of plan) {
			if (opts.signal?.aborted) throw new Error("Stopped");
			if (n > 0) await opts.betweenStills?.();
			n += 1;
			opts.onProgress?.({
				phase: "index",
				message: source.isImage ? "Indexing image" : `Indexing still ${n} of ${times.length}`,
				progress: Math.min(95, 10 + Math.round((n / times.length) * 85)),
				chunksDone: n,
				chunksTotal: times.length,
			});
			const frame = await source.frameAt(t);
			if (textOnly) {
				// Saved by the earlier run but for its text, which was still open.
				textFrames.push({ t, lines: (await indexStill(frame, t, true, "text")).lines });
				continue;
			}
			const still = await indexStill(frame, t, true);
			faces.push(...still.faces);
			appearance.push(...still.appearance);
			objects.push(...still.objects);
			buf.faces.push(...still.faces);
			buf.appearance.push(...still.appearance);
			buf.objects.push(...still.objects);
			buf.stills += 1;
			stillsUntil = t;
			textFrames.push({ t, lines: still.lines });
			saveFinishedText();
			await flush(false);
		}
		const spans = buildTextSpans(textFrames, step, source.width, source.height);
		text.push(...spans);
		buf.text.push(...spans);
		if (times.length) textUntil = times[times.length - 1];
		await flush(true, true);
	} finally {
		source.dispose();
		releaseScratch();
	}
	return { provider: file.provider, fileId: file.fileId, durationSec, faces, appearance, objects, text, counts };
}

function summary(file: IndexedFile): WorkerFileIndex & { faceCount?: number; appearanceCount?: number; objectCount?: number; textCount?: number } {
	if (file.error) return { provider: file.provider, fileId: file.fileId, error: file.error };
	return {
		provider: file.provider,
		fileId: file.fileId,
		durationSec: file.durationSec,
		// What the file holds, an earlier run's rows included.
		faceCount: file.counts?.faces ?? file.faces?.length ?? 0,
		appearanceCount: file.counts?.appearance ?? file.appearance?.length ?? 0,
		objectCount: file.counts?.objects ?? file.objects?.length ?? 0,
		textCount: file.counts?.text ?? file.text?.length ?? 0,
	};
}

function parseFiles(raw: unknown): IndexFileRef[] {
	if (!Array.isArray(raw)) return [];
	const out: IndexFileRef[] = [];
	for (const item of raw) {
		const o = (item ?? {}) as Record<string, unknown>;
		if (typeof o.provider !== "string" || typeof o.fileId !== "string") continue;
		out.push({
			provider: o.provider,
			fileId: o.fileId,
			url: typeof o.url === "string" ? o.url : undefined,
			name: typeof o.name === "string" ? o.name : undefined,
			contentType: typeof o.contentType === "string" ? o.contentType : undefined,
		});
	}
	return out;
}

/** Save a slice through the tab's persist route, with how far the file's saved rows go. False when the server did not keep it. */
export async function persistChunkFromTab(chunk: VisionIndexChunk, reach?: IndexReach): Promise<boolean> {
	try {
		const res = await fetch("/api/source-vision/persist", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ chunk, ...(reach ? { reach } : {}) }),
		});
		if (!res.ok) return false;
		const body = (await res.json().catch(() => ({}))) as { saved?: boolean };
		return body.saved === true;
	} catch {
		return false;
	}
}

/** Where a pass over one file got to, from the persist route; null when nothing is saved or the read fails. */
export async function loadResumeFromTab(
	tool: "source_index_vision" | "source_index_segments",
	file: { provider: string; fileId: string },
): Promise<TabIndexResume | null> {
	try {
		const res = await fetch("/api/source-vision/persist", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ resumeFor: { tool, provider: file.provider, fileId: file.fileId } }),
		});
		if (!res.ok) return null;
		const body = (await res.json().catch(() => ({}))) as { resume?: TabIndexResume | null };
		return body.resume && typeof body.resume === "object" ? body.resume : null;
	} catch {
		return null;
	}
}

/**
 * Hold the four index families for a whole job, so nothing evicts them
 * between stills: loaded here when no tab has them. When another tab of this
 * browser holds them, nothing is held or loaded here and every still goes to
 * that tab (indexStill); the list is then empty.
 */
export async function leaseVisionFamilies(
	reason: string,
	signal?: AbortSignal,
	onProgress?: (p: LoadProgress) => void,
): Promise<Array<{ release(): void }>> {
	await askBeforeVisionDownload(signal);
	const leases: Array<{ release(): void }> = [];
	try {
		for (const family of VISION_INDEX_FAMILIES) {
			leases.push(await acquire(family, { reason, priority: "background", signal, onProgress, sharedLocalOnly: true }));
		}
		return leases;
	} catch (e) {
		for (const lease of leases) lease.release();
		if (isRetryableSharedError(e)) return [];
		throw e;
	}
}

/**
 * The relay handler's whole job: lease the families, index each file, save
 * chunks as they come, return the result in the box's shape. `engine` marks
 * rows that came from a tab for telemetry.
 */
export async function runVisionIndexInTab(
	args: Record<string, unknown>,
	opts: RunVisionIndexOptions = {},
): Promise<WorkerVisionIndexResult & { engine: "browser"; device: "webgpu" | "wasm" | null }> {
	const files = parseFiles(args.files);
	if (!files.length) return { ok: false, error: "files required", engine: "browser", device: loadedDevice };
	const leases = await leaseVisionFamilies("source_index_vision", opts.signal, (p) => {
		const pct = p.total && p.loaded ? Math.round((p.loaded / p.total) * 6) : 1;
		opts.onProgress?.({ phase: "models", message: p.message ?? "Loading the index models…", progress: Math.min(6, pct) });
	});
	try {
		const persist = opts.persistChunk ?? persistChunkFromTab;
		const loadResume =
			opts.loadResume ?? (opts.persistChunk ? null : (file: IndexFileRef) => loadResumeFromTab("source_index_vision", file));
		let chunked = false;
		const saveChunk: SaveChunk = async (chunk, reach) => {
			if ((await persist(chunk, reach)) === true) chunked = true;
		};
		const out: WorkerFileIndex[] = [];
		let i = 0;
		for (const file of files) {
			i += 1;
			try {
				opts.onProgress?.({ phase: "index", message: `Indexing file ${i} of ${files.length}`, progress: 6 });
				const indexed = await indexOneFile(file, opts, saveChunk, loadResume);
				out.push(chunked ? summary(indexed) : indexed);
			} catch (e) {
				out.push({ provider: file.provider, fileId: file.fileId, error: e instanceof Error ? e.message : String(e) });
			}
		}
		return {
			ok: true,
			chunked,
			files: out,
			faceModel: FACE_MODEL,
			dinoReady: true,
			yolosReady: true,
			engine: "browser",
			device: loadedDevice,
		};
	} finally {
		for (const lease of leases) lease.release();
	}
}
