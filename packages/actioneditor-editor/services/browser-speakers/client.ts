/**
 * Who is talking (source_index_speakers) in this tab, as a vision box does it
 * (workers/ai-image-video/src/speakers.mjs; lib/mcp/index-route.ts decides when the job
 * is offered here):
 *
 * - the voices are separated by the box's own separator, built for the
 *   browser (public/lib/sherpa-speakers/, scripts/build-speakers-wasm.sh),
 *   with the same two model files. On one recording, 2026-11-14, a tab and a
 *   box's native build gave the same 60 turns to within a ten-thousandth of
 *   a second; the tab took 144 s for 8 minutes of talk (one thread), the
 *   native build 40 s on six;
 * - the faces come from the index worker's YuNet + AuraFace, the models a
 *   box bakes;
 * - the rules between them are lib/source/vision/shared/speakers-core.ts, the
 *   box's own, copied.
 *
 * A file longer than one piece is separated piece by piece, and the people
 * count and each piece are saved as they are done (/api/source-vision/persist
 * `speakerPart`), so a tab that closes picks the file up where it stopped;
 * the pieces' voices are told apart across pieces by voiceprint. Each file's
 * voices and turns are saved when the file is done (`speakerChunk`), as a box
 * does, so a job of several files keeps the finished ones.
 *
 * The result has the box's shape, and /api/mcp/jobs saves it the same way.
 */

import {
	MOTION_FPS,
	SPEAKER_SAMPLE_RATE,
	SPEAKERS_MODEL_ID,
	type SavedSpeakerParts,
	type SeenFace,
	type Span,
	speakersFromParts,
	type VoiceSegment,
} from "@/lib/source/vision/shared/speakers-core";
import {
	SPEAKER_EMBEDDING_FILE,
	SPEAKER_MIN_DURATION_OFF,
	SPEAKER_MIN_DURATION_ON,
	SPEAKER_SEGMENTATION_FILE,
	type SpeakerModelFile,
} from "@/lib/source/vision/shared/speakers-models";
import { withAssetOrigin } from "@actioneditor/core/utils/asset-origin";
import { acquire, type LoadProgress, noteUnloaded, unloadIfIdle } from "@/lib/browser-ai/model-manager";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import { isRetryableSharedError } from "@/lib/browser-ai/shared-models/protocol";
import { runShared } from "@/lib/browser-ai/shared-models/run";
import type { McpProgress } from "../mcp-relay-client";

/** The mark changes with the build in public/lib/sherpa-speakers/, so a browser does not run an old one from its cache. */
const WORKER_URL = "/lib/sherpa-speakers/speakers-worker.js?v=2";
// The worker and its two scripts are this app's own files; with an asset
// origin set the worker is told where to fetch its 12 MB .wasm from.
const WORKER_ADDRESS = withAssetOrigin(WORKER_URL);
const MODEL_CACHE = "speaker-models-v1";
/** A box reads three hours at most (speakers.mjs readAudio); so does a tab. */
const MAX_SECONDS = 3 * 3600;
/** Above this a file's sound is taken out with ffmpeg first, so the whole file is not decoded as audio. */
const DIRECT_DECODE_BYTES = 700 * 1024 * 1024;

interface SpeakerFileRef {
	provider: string;
	fileId: string;
	url?: string;
	name?: string;
}

function parseFiles(raw: unknown): SpeakerFileRef[] {
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((f) => {
		const o = (f ?? {}) as Record<string, unknown>;
		return typeof o.provider === "string" && typeof o.fileId === "string"
			? [
					{
						provider: o.provider,
						fileId: o.fileId,
						url: typeof o.url === "string" ? o.url : undefined,
						name: typeof o.name === "string" ? o.name : undefined,
					},
				]
			: [];
	});
}

// ── The models ───────────────────────────────────────────────────────────

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** One model file, from the browser's cache when it is there, checked against the box's checksum. */
async function modelBytes(file: SpeakerModelFile, signal?: AbortSignal): Promise<ArrayBuffer> {
	let cache: Cache | null = null;
	try {
		cache = await caches.open(MODEL_CACHE);
		const hit = await cache.match(file.url);
		if (hit) {
			const bytes = await hit.arrayBuffer();
			if (bytes.byteLength === file.bytes) return bytes;
			await cache.delete(file.url);
		}
	} catch {
		cache = null;
	}
	const res = await fetch(file.url, { signal });
	if (!res.ok) throw new Error(`The voice model download failed (${res.status})`);
	const bytes = await res.arrayBuffer();
	if (bytes.byteLength !== file.bytes || (await sha256Hex(bytes)) !== file.sha256) {
		throw new Error("The voice model download was not the model file");
	}
	if (cache) {
		try {
			await cache.put(file.url, new Response(bytes.slice(0), { headers: { "content-type": "application/octet-stream" } }));
		} catch {
			/* quota: run from memory this time */
		}
	}
	return bytes;
}

// ── The separator ────────────────────────────────────────────────────────

type WorkerReply =
	| { type: "loaded"; id: string }
	| { type: "segments"; id: string; segments: VoiceSegment[]; ms: number }
	| { type: "prints"; id: string; prints: Array<number[] | null>; ms: number }
	| { type: "error"; id: string; message: string };

interface Separator {
	separate(samples: Float32Array, numClusters: number, threshold: number, signal?: AbortSignal): Promise<VoiceSegment[]>;
	voiceprints(samples: Float32Array, spans: Span[][], signal?: AbortSignal): Promise<Array<number[] | null>>;
	close(): void;
}

/**
 * A separator worker with the models in it. Stopping a call ends the worker
 * (a separation cannot be interrupted any other way); `onGone` hears of that
 * and of a crash.
 */
async function openSeparator(signal: AbortSignal | undefined, onGone: () => void): Promise<Separator> {
	const [segmentation, embedding] = await Promise.all([
		modelBytes(SPEAKER_SEGMENTATION_FILE, signal),
		modelBytes(SPEAKER_EMBEDDING_FILE, signal),
	]);
	const worker = new Worker(WORKER_ADDRESS);
	worker.addEventListener("error", () => onGone());
	let seq = 0;
	const ask = (message: Record<string, unknown>, transfer: Transferable[], signal?: AbortSignal): Promise<WorkerReply> =>
		new Promise((resolve, reject) => {
			const id = `s${++seq}`;
			const done = () => {
				worker.removeEventListener("message", onMessage);
				worker.removeEventListener("error", onError);
				signal?.removeEventListener("abort", onAbort);
			};
			const onMessage = (e: MessageEvent<WorkerReply>) => {
				if (e.data?.id !== id) return;
				done();
				if (e.data.type === "error") reject(new Error(e.data.message));
				else resolve(e.data);
			};
			const onError = (e: ErrorEvent) => {
				done();
				reject(new Error(e.message || "The voice separator stopped"));
			};
			const onAbort = () => {
				done();
				worker.terminate();
				onGone();
				reject(new DOMException("Cancelled", "AbortError"));
			};
			worker.addEventListener("message", onMessage);
			worker.addEventListener("error", onError);
			signal?.addEventListener("abort", onAbort, { once: true });
			worker.postMessage({ ...message, id }, transfer);
		});
	try {
		await ask({ type: "load", segmentation, embedding }, [segmentation, embedding], signal);
	} catch (e) {
		worker.terminate();
		throw e;
	}
	return {
		async separate(samples, numClusters, threshold, signal) {
			// The worker gets its own copy: the caller still reads the length.
			const copy = samples.slice();
			const reply = await ask(
				{
					type: "separate",
					samples: copy,
					numClusters,
					threshold,
					minDurationOn: SPEAKER_MIN_DURATION_ON,
					minDurationOff: SPEAKER_MIN_DURATION_OFF,
				},
				[copy.buffer],
				signal,
			);
			if (reply.type !== "segments") throw new Error("Unexpected reply from the voice separator");
			return reply.segments;
		},
		async voiceprints(samples, spans, signal) {
			if (!spans.length) return [];
			const copy = samples.slice();
			const reply = await ask({ type: "prints", samples: copy, spans }, [copy.buffer], signal);
			if (reply.type !== "prints") throw new Error("Unexpected reply from the voice separator");
			return reply.prints;
		},
		close() {
			worker.terminate();
		},
	};
}

// ── One separator per browser, under the model manager ──────────────────
//
// The `speakers` family (lib/browser-ai/families/speakers.ts) loads it; the
// ledger counts it and its model lock says which tab has it. A separation
// runs on that tab (runShared): the piece's sound goes there as a
// Float32Array, which a BroadcastChannel copies (a five-minute piece at
// 16 kHz is 19.2 MB, 23 MB with its margins, against about 90 s of
// separation), and the turns come back, a few KB.

let separator: Separator | null = null;
let opening: Promise<void> | null = null;

/** Download (once) and open the separator: the family's loader. One at a time. */
export function loadSpeakerModels(opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {}): Promise<void> {
	if (separator) return Promise.resolve();
	if (opening) return opening;
	opts.onProgress?.({ message: "Loading the voice models…" });
	opening = (async () => {
		let opened: Separator | null = null;
		opened = await openSeparator(opts.signal, () => {
			if (!opened || separator !== opened) return;
			separator = null;
			opened.close();
			// The models died with the worker (a crash, or a stopped call ended it): the ledger and the lock let go too.
			noteUnloaded("speakers");
		});
		separator = opened;
	})().finally(() => {
		opening = null;
	});
	return opening;
}

export function unloadSpeakerModels(): void {
	const s = separator;
	separator = null;
	s?.close();
}

if (typeof globalThis !== "undefined") {
	(globalThis as unknown as { __ecSpeakersLoaded?: () => boolean }).__ecSpeakersLoaded = () => separator !== null;
}

/** Run `fn` on this tab's separator under a lease. Throws "not-holder" when another tab has it. */
async function withSeparator<T>(signal: AbortSignal | undefined, fn: (s: Separator) => Promise<T>): Promise<T> {
	const lease = await acquire("speakers", { reason: "source_index_speakers", priority: "background", signal, sharedLocalOnly: true });
	try {
		// The lease can outlive the worker (it crashed and the manager heard after this lease was granted).
		if (!separator) await loadSpeakerModels({ signal });
		const live = separator;
		if (!live) throw new Error("The voice separator did not open");
		return await fn(live);
	} finally {
		lease.release();
	}
}

/** Who talks when in a piece of 16 kHz mono sound, on the tab that holds the separator (this one, loading it, when none does). */
export function separateVoices(samples: Float32Array, numClusters: number, threshold: number, signal?: AbortSignal): Promise<VoiceSegment[]> {
	return runShared<VoiceSegment[]>({
		family: "speakers",
		variant: null,
		task: "separate",
		payload: { samples, numClusters, threshold },
		local: () => withSeparator(signal, (s) => s.separate(samples, numClusters, threshold, signal)),
		signal,
		priority: "background",
		reason: "who is talking",
	});
}

/** A TitaNet voiceprint per list of spans, on the tab that holds the separator. */
export function voiceprintsOf(samples: Float32Array, spans: Span[][], signal?: AbortSignal): Promise<Array<number[] | null>> {
	if (!spans.length) return Promise.resolve([]);
	return runShared<Array<number[] | null>>({
		family: "speakers",
		variant: null,
		task: "voiceprints",
		payload: { samples, spans },
		local: () => withSeparator(signal, (s) => s.voiceprints(samples, spans, signal)),
		signal,
		priority: "background",
		reason: "who is talking",
	});
}

// The holder's half: another tab's sound, through this tab's separator.
registerSharedTask("speakers", "separate", (payload, ctx) => {
	const p = payload as { samples: Float32Array; numClusters: number; threshold: number };
	return withSeparator(ctx.signal, (s) => s.separate(p.samples, p.numClusters, p.threshold, ctx.signal));
});
registerSharedTask("speakers", "voiceprints", (payload, ctx) => {
	const p = payload as { samples: Float32Array; spans: Span[][] };
	return withSeparator(ctx.signal, (s) => s.voiceprints(p.samples, p.spans, ctx.signal));
});

// ── The sound ────────────────────────────────────────────────────────────

/** Decoded at 16 kHz and mixed to one channel. */
async function decodeMono(bytes: ArrayBuffer): Promise<Float32Array> {
	const ctx = new OfflineAudioContext(1, 1, SPEAKER_SAMPLE_RATE);
	const decoded = await ctx.decodeAudioData(bytes);
	const out = new Float32Array(decoded.length);
	for (let c = 0; c < decoded.numberOfChannels; c++) {
		const channel = decoded.getChannelData(c);
		for (let i = 0; i < out.length; i++) out[i] += channel[i];
	}
	if (decoded.numberOfChannels > 1) for (let i = 0; i < out.length; i++) out[i] /= decoded.numberOfChannels;
	return out;
}

async function soundTrack(blob: Blob): Promise<Blob | null> {
	try {
		const { ensureFFmpegLoaded } = await import("@/lib/editor/service-bridge");
		await ensureFFmpegLoaded();
		const ff = (window as unknown as { FFmpegLocal?: { extractAudioFromVideo?: (b: Blob) => Promise<{ ok: boolean; blob?: Blob }> } }).FFmpegLocal;
		const out = await ff?.extractAudioFromVideo?.(blob);
		return out?.ok && out.blob ? out.blob : null;
	} catch {
		return null;
	}
}

/** The file's sound as 16 kHz mono floats: decoded as it is, or after ffmpeg takes the sound out of a large or odd file. */
export async function soundOf(blob: Blob): Promise<Float32Array> {
	if (blob.size <= DIRECT_DECODE_BYTES) {
		try {
			return await decodeMono(await blob.arrayBuffer());
		} catch {
			/* a container the browser will not decode as audio: ffmpeg next */
		}
	}
	const track = await soundTrack(blob);
	if (!track) throw new Error("the file has no sound this browser can read");
	return decodeMono(await track.arrayBuffer());
}

// ── The frames ───────────────────────────────────────────────────────────

/** One frame as gray bytes, `width` × `height`, each pixel the mean of the source pixels it covers. */
export function grayOf(frame: { data: Uint8ClampedArray; width: number; height: number }, width: number, height: number): Uint8Array {
	const out = new Uint8Array(width * height);
	const sx = frame.width / width;
	const sy = frame.height / height;
	for (let y = 0; y < height; y++) {
		const y0 = Math.floor(y * sy);
		const y1 = Math.max(y0 + 1, Math.min(frame.height, Math.floor((y + 1) * sy)));
		for (let x = 0; x < width; x++) {
			const x0 = Math.floor(x * sx);
			const x1 = Math.max(x0 + 1, Math.min(frame.width, Math.floor((x + 1) * sx)));
			let sum = 0;
			for (let yy = y0; yy < y1; yy++) {
				let at = (yy * frame.width + x0) * 4;
				for (let xx = x0; xx < x1; xx++, at += 4) {
					// ffmpeg's gray: the BT.601 luma of the pixel.
					sum += 0.299 * frame.data[at] + 0.587 * frame.data[at + 1] + 0.114 * frame.data[at + 2];
				}
			}
			out[y * width + x] = Math.round(sum / ((y1 - y0) * (x1 - x0)));
		}
	}
	return out;
}

/** The times of a clip's frames at MOTION_FPS, as ffmpeg's fps filter lays them. */
export function clipFrameTimes(clip: Span): number[] {
	const n = Math.floor((clip.end - clip.start) * MOTION_FPS);
	return Array.from({ length: Math.max(0, n) }, (_, i) => clip.start + i / MOTION_FPS);
}

// ── What is saved on the way ─────────────────────────────────────────────

async function persist(body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
	try {
		const res = await fetch("/api/source-vision/persist", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify(body),
		});
		if (!res.ok) return null;
		return (await res.json().catch(() => null)) as Record<string, unknown> | null;
	} catch {
		return null;
	}
}

/** A file's saved people count and pieces, and where this run saves its own. Nothing saved, or no job holding the file, reads as nothing. */
function partsOf(file: SpeakerFileRef) {
	return {
		async load(): Promise<SavedSpeakerParts | null> {
			const body = await persist({ speakerPartsFor: { provider: file.provider, fileId: file.fileId } });
			return body?.ok === true ? ((body.parts ?? null) as SavedSpeakerParts | null) : null;
		},
		async save(kind: "people" | "chunk", idx: number, stamp: string, payload: unknown): Promise<void> {
			await persist({ speakerPart: { provider: file.provider, fileId: file.fileId, kind, idx, stamp, payload } });
		},
	};
}

// ── The job ──────────────────────────────────────────────────────────────

async function fetchSource(url: string, signal?: AbortSignal): Promise<Blob> {
	const res = await fetch(url, { signal });
	if (!res.ok) throw new Error(`fetch ${res.status}`);
	return res.blob();
}

export interface TabSpeakersResult {
	ok: boolean;
	model: string;
	where: "browser";
	files: Array<Record<string, unknown>>;
}

/**
 * Who is talking in a file of this computer, from its sound alone: the voice
 * separator's turns, with no face matched to any voice (the face models do not
 * fit in the Claude artifact; services/local-speakers.ts runs it there). The
 * separator's models are carried by the artifact, so nothing is asked first.
 */
export async function localSpeakersOf(
	file: Blob,
	onProgress: (p: { progress: number; message: string }) => void,
	signal?: AbortSignal,
): Promise<{ turns: Array<{ voice: number; start: number; end: number }>; voices: number; durationSec: number }> {
	const { registerDefaultFamilies } = await import("@/lib/browser-ai/families");
	await registerDefaultFamilies();
	onProgress({ progress: 2, message: "Reading the sound" });
	const samples = await soundOf(file);
	if (samples.length / SPEAKER_SAMPLE_RATE > MAX_SECONDS) throw new Error("the file is longer than three hours");
	const result = await speakersFromParts({
		samples,
		// No picture: no people counted, no face matched.
		frameAt: async () => {
			throw new Error("no faces from the sound alone");
		},
		faces: async () => [],
		separate: (sound, numClusters, threshold) => separateVoices(sound, numClusters, threshold, signal),
		voiceprints: (sound, spans) => voiceprintsOf(sound, spans, signal),
		gray: async () => [],
		onProgress,
	});
	return { turns: result.turns, voices: result.voices.length, durationSec: result.durationSec };
}

/** The `source_index_speakers` job in this tab: the box's result shape. */
export async function speakersInTab(args: Record<string, unknown>, onProgress: McpProgress, signal?: AbortSignal): Promise<TabSpeakersResult> {
	const files = parseFiles(args.files);
	if (!files.length) throw new Error("files is required");
	const [{ registerDefaultFamilies }, { embedStillFaces, leaseVisionFamilies, openVideo }] = await Promise.all([
		import("@/lib/browser-ai/families"),
		import("../browser-vision-index/client"),
	]);
	await registerDefaultFamilies();
	// The face models for the whole job: here, or (an empty list) in the tab that holds them.
	const leases = await leaseVisionFamilies("source_index_speakers", signal, (p) =>
		onProgress({ phase: "models", message: p.message ?? "Loading the face models…", progress: 1 }),
	);
	const out: Array<Record<string, unknown>> = [];
	try {
		onProgress({ phase: "models", message: "Loading the voice models…", progress: 1 });
		// 56 MB the first time: asked before anything is fetched, and not again
		// once it is here (download-consent.ts). The family's own load asks nobody.
		if (separator === null) {
			const [{ checkDownload, DOWNLOAD_WAIT_MESSAGE }, { SPEAKERS_PURPOSE, speakersDownloadTarget }] = await Promise.all([
				import("@/lib/browser-ai/download-consent"),
				import("@/lib/browser-ai/model-downloads"),
			]);
			await checkDownload(speakersDownloadTarget(), {
				mode: "ask",
				purpose: SPEAKERS_PURPOSE,
				signal,
				onAsk: () => onProgress({ phase: "models", message: DOWNLOAD_WAIT_MESSAGE, progress: 1 }),
			});
		}
		// Loaded up front and held for the job, as it always was, so a failed
		// download stops it before any file and nothing evicts the separator
		// between pieces. When another tab has it, it stays there.
		try {
			leases.push(await acquire("speakers", { reason: "source_index_speakers", priority: "background", signal, sharedLocalOnly: true }));
		} catch (e) {
			if (!isRetryableSharedError(e)) throw e;
		}
		for (let fi = 0; fi < files.length; fi++) {
			const file = files[fi];
			const label = file.name || file.fileId;
			let last = { progress: 0, message: "" };
			const report = (p: { progress: number; message: string }) => {
				last = p;
				onProgress({
					phase: "speakers",
					message: files.length > 1 ? `${label}: ${p.message}` : p.message,
					progress: Math.round(((fi + p.progress / 100) / files.length) * 100),
				});
			};
			try {
				const url = String(file.url ?? "").trim();
				if (!url) throw new Error("the file has no URL");
				report({ progress: 1, message: "Downloading the video" });
				const blob = await fetchSource(url, signal);
				report({ progress: 2, message: "Reading the sound" });
				const samples = await soundOf(blob);
				if (samples.length / SPEAKER_SAMPLE_RATE > MAX_SECONDS) throw new Error("the file is longer than three hours");
				const source = await openVideo(blob);
				try {
					// A box reads faces from the file's own frames; the index worker
					// here shrinks them to 1280. The rules count a face in the file's
					// pixels, so each box is scaled back up to them.
					const up = Math.max(1, (source.sourceWidth ?? source.width) / source.width);
					const result = await speakersFromParts({
						samples,
						frameAt: async (sec) => {
							const picture = await source.frameAt(sec);
							return { picture, width: Math.round(picture.width * up), height: Math.round(picture.height * up) };
						},
						faces: async (frame): Promise<SeenFace[]> =>
							(await embedStillFaces(frame.picture)).map((f) => ({
								box: { x: f.box.x * up, y: f.box.y * up, width: f.box.width * up, height: f.box.height * up },
								embedding: Array.from(f.embedding),
							})),
						separate: async (sound, numClusters, threshold) => {
							// The separator says nothing until it is done; the job's idle timer reads progress.
							const started = Date.now();
							const at = last;
							const tick = setInterval(() => {
								const sec = Math.round((Date.now() - started) / 1000);
								report({ progress: at.progress, message: `${at.message} (${Math.floor(sec / 60)}m ${sec % 60}s)` });
							}, 30_000);
							try {
								return await separateVoices(sound, numClusters, threshold, signal);
							} finally {
								clearInterval(tick);
							}
						},
						voiceprints: (sound, spans) => voiceprintsOf(sound, spans, signal),
						parts: partsOf(file),
						gray: async (clip, width, height) => {
							const frames: Uint8Array[] = [];
							for (const t of clipFrameTimes(clip)) {
								if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
								frames.push(grayOf(await source.frameAt(t), width, height));
							}
							return frames;
						},
						onProgress: report,
					});
					const entry = { ok: true, provider: file.provider, fileId: file.fileId, ...result };
					// Saved now, as a box saves a finished file: the rest of the job may not finish.
					const kept = await persist({ speakerChunk: entry });
					out.push(
						kept?.saved === true
							? {
									ok: true,
									saved: true,
									provider: file.provider,
									fileId: file.fileId,
									people: result.people,
									voices: result.voices.length,
									turns: result.turns.length,
								}
							: entry,
					);
				} finally {
					source.dispose();
				}
			} catch (e) {
				if (signal?.aborted) throw e;
				out.push({ ok: false, provider: file.provider, fileId: file.fileId, error: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
			}
		}
		return { ok: out.some((f) => f.ok === true), model: SPEAKERS_MODEL_ID, where: "browser", files: out };
	} finally {
		for (const lease of leases) lease.release();
		// The separator closes with the job, as it always did, unless another
		// tab is using it (it then stays for them; the idle sweep frees it).
		void unloadIfIdle("speakers").catch(() => {});
	}
}
