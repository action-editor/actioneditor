/**
 * Main-thread RPC client for the Chatterbox TTS worker.
 * Lazy-loads the ~1.5GB model only when first needed.
 */

import { versionedAsset, withAssetOrigin } from "@/lib/storage/asset-url";
import type { DownloadMode } from "@/lib/browser-ai/download-consent";
import type { ChatterboxBuild } from "@/lib/browser-ai/model-downloads";
import { acquire, FamilyBlockedError, FamilyBusyError, noteUnloaded } from "@/lib/browser-ai/model-manager";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import { isRetryableSharedError } from "@/lib/browser-ai/shared-models/protocol";
import { heldElsewhere } from "@/lib/browser-ai/shared-models/run";
import { BudgetExceededError } from "@/lib/browser-ai/types";
import { chunkTextForChatterbox } from "@/lib/tts/chatterbox-chunk";

export type ChatterboxProgress = {
	status?: string;
	file?: string;
	name?: string;
	loaded?: number;
	total?: number;
	progress?: number;
};

type ProgressListener = (p: ChatterboxProgress) => void;

const SAMPLE_RATE = 24000;
const SILENCE_GAP_SEC = 0.12;
/** Max reference audio duration kept for one-shot cloning (seconds). */
export const MAX_CLONE_REFERENCE_SEC = 15;

let worker: Worker | null = null;
let modelLoaded = false;
let loadPromise: Promise<{ device: string; webgpu: boolean }> | null = null;
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
const progressListeners = new Set<ProgressListener>();
/** Cache key → encoded (key is `${speakerId}::${referenceAudioUrl}`). */
const encodedSpeakers = new Set<string>();
/** Serialize worker RPCs so overlapping calls cannot clobber response handlers. */
let rpcChain: Promise<unknown> = Promise.resolve();
let reqSeq = 0;

function speakerCacheKey(id: string, referenceAudioUrl: string): string {
	return `${id}::${referenceAudioUrl}`;
}

function resetLoadState(): void {
	modelLoaded = false;
	loadPromise = null;
}

function getWorker(): Worker {
	if (worker) return worker;
	const url = withAssetOrigin(versionedAsset("/cfs-web/chatterbox-tts.worker.js"));
	worker = new Worker(url, { type: "module" });
	worker.addEventListener("message", (e: MessageEvent) => {
		const { type, data, requestId } = e.data || {};
		if (type === "ready") return;
		if (type === "load:progress") {
			progressListeners.forEach((fn) => fn(data || {}));
			return;
		}
		if (type === "error") {
			const err = new Error(data?.message || "Chatterbox worker error");
			const isLoadFailure =
				(typeof requestId === "string" && requestId.startsWith("load:")) ||
				(!!loadPromise && !modelLoaded);
			if (typeof requestId === "string" && pending.has(requestId)) {
				pending.get(requestId)!.reject(err);
				pending.delete(requestId);
			} else {
				for (const [, cbs] of pending) cbs.reject(err);
				pending.clear();
			}
			// A failed *load* must clear the latch so the next call can retry.
			// Generate/encode errors leave the model in place.
			if (isLoadFailure) resetLoadState();
			return;
		}
		const key =
			typeof requestId === "string" && requestId.length > 0
				? requestId
				: (type as string);
		const cbs = pending.get(key);
		if (cbs) {
			pending.delete(key);
			cbs.resolve(data);
		}
	});
	const created = worker;
	worker.addEventListener("error", (e) => {
		const err = new Error(e.message || "Chatterbox worker crashed");
		for (const [, cbs] of pending) cbs.reject(err);
		pending.clear();
		if (worker !== created) return;
		worker = null;
		resetLoadState();
		encodedSpeakers.clear();
		// The model died with its worker: the ledger and the model lock let go too.
		created.terminate();
		noteUnloaded("chatterbox");
	});
	return worker;
}

function send<T>(
	type: string,
	data?: unknown,
	transfer: Transferable[] = [],
	signal?: AbortSignal,
): Promise<T> {
	const requestId = `${type}:${++reqSeq}`;
	const run = () =>
		new Promise<T>((resolve, reject) => {
			if (signal?.aborted) {
				reject(new DOMException("Aborted", "AbortError"));
				return;
			}
			const onAbort = () => {
				pending.delete(requestId);
				reject(new DOMException("Aborted", "AbortError"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			pending.set(requestId, {
				resolve: (v: unknown) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(v as T);
				},
				reject: (e: Error) => {
					signal?.removeEventListener("abort", onAbort);
					reject(e);
				},
			});
			getWorker().postMessage({ type, data, requestId }, transfer);
		});

	const next = rpcChain.then(run, run);
	// Keep the chain alive even if this request fails.
	rpcChain = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

export function onChatterboxProgress(fn: ProgressListener): () => void {
	progressListeners.add(fn);
	return () => progressListeners.delete(fn);
}

export function isChatterboxLoaded(): boolean {
	return modelLoaded;
}

/** Drop a cached speaker embedding (call after PATCH reference audio / DELETE). */
export function invalidateSpeakerEncoding(id: string): void {
	for (const key of [...encodedSpeakers]) {
		if (key === id || key.startsWith(`${id}::`)) encodedSpeakers.delete(key);
	}
	if (worker) {
		worker.postMessage({ type: "invalidate_speaker", data: { id } });
	}
}

/**
 * The language model build the worker loads here, chosen as
 * public/cfs-web/chatterbox-tts.worker.js chooses it: q4f16 on a WebGPU
 * adapter with `shader-f16`, q4 everywhere else.
 */
export async function chatterboxBuildHere(): Promise<ChatterboxBuild> {
	try {
		type Adapter = { features?: { has(feature: string): boolean } } | null;
		const gpu = (globalThis.navigator as unknown as { gpu?: { requestAdapter(): Promise<Adapter> } } | undefined)?.gpu;
		const adapter = gpu ? await gpu.requestAdapter() : null;
		return adapter?.features?.has("shader-f16") ? "q4f16" : "q4";
	} catch {
		return "q4";
	}
}

async function chatterboxTargetHere() {
	const [{ chatterboxDownloadTarget }, build] = await Promise.all([
		import("@/lib/browser-ai/model-downloads"),
		chatterboxBuildHere(),
	]);
	return chatterboxDownloadTarget(build);
}

/**
 * Chatterbox is a download of about 1.4 GB the first time: asked here, in the
 * tab the work started in, before it goes to whichever tab holds the model.
 * "never" for background work, which then runs only on a copy that is here.
 */
export async function checkChatterboxDownload(mode: DownloadMode | undefined, signal?: AbortSignal): Promise<void> {
	if (modelLoaded && !loadPromise) return;
	const [{ checkDownload }, { CHATTERBOX_PURPOSE }] = await Promise.all([
		import("@/lib/browser-ai/download-consent"),
		import("@/lib/browser-ai/model-downloads"),
	]);
	await checkDownload(await chatterboxTargetHere(), { mode: mode ?? "ask", purpose: CHATTERBOX_PURPOSE, signal });
}

/**
 * Make Chatterbox ready, under the model manager: the ledger counts it and its
 * model lock says this tab has it. When another tab of this browser holds it,
 * nothing loads here (generateChatterboxSpeech runs on that tab's copy).
 */
export async function ensureChatterboxLoaded(
	onProgress?: ProgressListener,
	opts: { download?: DownloadMode; signal?: AbortSignal } = {},
): Promise<{ device: string; webgpu: boolean }> {
	if (modelLoaded && !loadPromise) return { device: "cached", webgpu: false };
	if (await heldElsewhere("chatterbox", null)) return { device: "another tab", webgpu: false };
	await checkChatterboxDownload(opts.download, opts.signal);
	let lease: { release(): void } | null = null;
	const unsub = onProgress ? onChatterboxProgress(onProgress) : null;
	try {
		lease = await acquire("chatterbox", { reason: "voice clone", priority: "interactive", sharedLocalOnly: true });
	} catch (err) {
		if (isRetryableSharedError(err)) return { device: "another tab", webgpu: false };
		if (!(err instanceof BudgetExceededError || err instanceof FamilyBlockedError || err instanceof FamilyBusyError)) throw err;
		// The manager refused before loading (budget, crash guard): load as
		// before, outside the ledger, as the GPU claim does (gpu-arbitration).
		console.warn("[browser-ai] chatterbox is loading outside the budget:", err);
	} finally {
		unsub?.();
	}
	try {
		// The family's loader ran under the lease ("cached" then). A page whose
		// manager has no chatterbox family (no BrowserAiBoot) loads it here, and
		// the ledger tracks it from the lease.
		return await loadChatterboxHere(onProgress);
	} finally {
		lease?.release();
	}
}

/** Load the model into this tab's worker: the family's loader, and the job's own load. */
export async function loadChatterboxHere(
	onProgress?: ProgressListener,
): Promise<{ device: string; webgpu: boolean }> {
	if (modelLoaded && !loadPromise) return { device: "cached", webgpu: false };
	if (loadPromise) {
		const unsub = onProgress ? onChatterboxProgress(onProgress) : null;
		try {
			return await loadPromise;
		} finally {
			unsub?.();
		}
	}

	const unsub = onProgress ? onChatterboxProgress(onProgress) : null;
	loadPromise = (async () => {
		try {
			// The last word, which never asks: it may run for another tab, and
			// whoever started the work asked where they are.
			const { guardDownload } = await import("@/lib/browser-ai/download-consent");
			await guardDownload(await chatterboxTargetHere());
			const result = await send<{ device: string; webgpu: boolean }>("load", {});
			modelLoaded = true;
			return result;
		} catch (err) {
			resetLoadState();
			// A failed load holds nothing: the ledger and the model lock let go.
			noteUnloaded("chatterbox");
			throw err;
		} finally {
			// Allow a later call to start a fresh load after success or failure.
			// On success modelLoaded stays true so we short-circuit above.
			loadPromise = null;
		}
	})();

	try {
		return await loadPromise;
	} finally {
		unsub?.();
	}
}

/**
 * Above this, the window is cut out with ffmpeg before anything is decoded.
 *
 * `decodeAudioData` expands its input into float samples for the entire file — a
 * minute of 48 kHz stereo is about 23 MB of heap — and it does that before the
 * reference length below has any chance to trim it. So a long recording used to
 * cost the whole file's bytes plus every one of its decoded samples, gigabytes for
 * an hour-long take, to obtain fifteen seconds of reference audio.
 */
const FFMPEG_EXTRACT_ABOVE_BYTES = 24 * 1024 * 1024;

/**
 * Cut a window out of an audio blob without decoding it, using ffmpeg's stream
 * copy. Returns null when ffmpeg is unavailable, so the caller can fall back.
 */
async function extractWindow(
	blob: Blob,
	startSec: number,
	durationSec: number,
): Promise<Blob | null> {
	const ff = (
		globalThis as unknown as {
			FFmpegLocal?: {
				extractSegment: (
					blob: Blob,
					start: number,
					dur: number,
					opts: Record<string, unknown>,
				) => Promise<{ ok: boolean; blob?: Blob; error?: string }>;
			};
		}
	).FFmpegLocal;
	if (!ff?.extractSegment) return null;
	try {
		const res = await ff.extractSegment(blob, startSec, durationSec, {
			mode: "audio",
		});
		return res.ok && res.blob ? res.blob : null;
	} catch (err) {
		console.warn("[chatterbox] window extract failed, decoding whole:", err);
		return null;
	}
}

/**
 * Decode any audio blob/URL to a mono Float32Array at 24 kHz.
 *
 * @param options.startSec Where the useful passage begins. A long recording's
 * clean speech is rarely in its opening seconds, so a caller that knows where to
 * look can say so — and only that window is decoded.
 */
export async function decodeAudioTo24kHz(
	source: Blob | ArrayBuffer | string,
	options?: { maxSeconds?: number; startSec?: number },
): Promise<Float32Array> {
	const maxSec = options?.maxSeconds ?? MAX_CLONE_REFERENCE_SEC;
	const startSec = Math.max(0, options?.startSec ?? 0);

	let blob: Blob | null = null;
	if (typeof source === "string") {
		const res = await fetch(source);
		if (!res.ok) throw new Error(`Failed to fetch reference audio (${res.status})`);
		// Built from the bytes rather than taken as `res.blob()`, so the content type
		// the server declared travels with it — ffmpeg picks its demuxer from that.
		blob = new Blob([await res.arrayBuffer()], {
			type: res.headers?.get?.("content-type") ?? "",
		});
	} else if (source instanceof Blob) {
		blob = source;
	}

	// Trim before decoding, not after. A little past the reference length so the
	// resample has material to work with right up to the cut.
	if (blob && (blob.size > FFMPEG_EXTRACT_ABOVE_BYTES || startSec > 0)) {
		const window = await extractWindow(blob, startSec, maxSec + 1);
		if (window) blob = window;
		else if (startSec > 0) {
			throw new Error(
				`Cannot read the passage at ${startSec}s: ffmpeg is not loaded in this context, ` +
					`and decoding the whole file to reach it would exhaust memory.`,
			);
		}
	}

	// `slice` only where the buffer belongs to the caller: decodeAudioData detaches
	// what it is given, and detaching an ArrayBuffer someone else still holds is not
	// this function's business.
	const buffer = blob ? await blob.arrayBuffer() : (source as ArrayBuffer).slice(0);

	const ctx = new AudioContext();
	try {
		const decoded = await ctx.decodeAudioData(buffer);
		const mono = mixToMono(decoded);
		let resampled = resampleLinear(mono, decoded.sampleRate, SAMPLE_RATE);
		const maxSamples = Math.round(SAMPLE_RATE * maxSec);
		if (resampled.length > maxSamples) {
			resampled = resampled.slice(0, maxSamples);
		}
		return resampled;
	} finally {
		await ctx.close().catch(() => {});
	}
}

function mixToMono(buf: AudioBuffer): Float32Array {
	const n = buf.length;
	const out = new Float32Array(n);
	const chs = buf.numberOfChannels;
	for (let c = 0; c < chs; c++) {
		const data = buf.getChannelData(c);
		for (let i = 0; i < n; i++) out[i] += data[i] / chs;
	}
	return out;
}

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
	if (fromRate === toRate) return input;
	const ratio = fromRate / toRate;
	const newLen = Math.max(1, Math.round(input.length / ratio));
	const out = new Float32Array(newLen);
	for (let i = 0; i < newLen; i++) {
		const src = i * ratio;
		const i0 = Math.floor(src);
		const i1 = Math.min(i0 + 1, input.length - 1);
		const t = src - i0;
		out[i] = input[i0] * (1 - t) + input[i1] * t;
	}
	return out;
}

/** Concatenate multiple Float32Arrays with optional silence gaps. */
export function concatFloat32(parts: Float32Array[], gapSec = 0): Float32Array {
	const gap = gapSec > 0 ? new Float32Array(Math.round(SAMPLE_RATE * gapSec)) : null;
	let total = 0;
	for (let i = 0; i < parts.length; i++) {
		total += parts[i].length;
		if (gap && i < parts.length - 1) total += gap.length;
	}
	const out = new Float32Array(total);
	let offset = 0;
	for (let i = 0; i < parts.length; i++) {
		out.set(parts[i], offset);
		offset += parts[i].length;
		if (gap && i < parts.length - 1) {
			out.set(gap, offset);
			offset += gap.length;
		}
	}
	return out;
}

export async function encodeChatterboxSpeaker(
	id: string,
	audio: Float32Array,
	cacheKey?: string,
): Promise<void> {
	await loadChatterboxHere();
	const copy = audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength);
	await send("encode_speaker", { id, audioData: copy }, [copy]);
	encodedSpeakers.add(cacheKey ?? id);
}

export async function ensureSpeakerEncoded(
	id: string,
	referenceAudioUrl: string,
	/** The reference itself, when the URL is a blob: URL of another tab (which this tab cannot open). */
	reference?: Blob,
): Promise<void> {
	const key = speakerCacheKey(id, referenceAudioUrl);
	if (encodedSpeakers.has(key)) return;
	const audio = await decodeAudioTo24kHz(reference ?? referenceAudioUrl);
	await encodeChatterboxSpeaker(id, audio, key);
}

export function encodeWavMonoFromFloat32(
	samples: Float32Array,
	sampleRate = SAMPLE_RATE,
): Blob {
	return encodeWavMono(samples, sampleRate);
}

function encodeWavMono(samples: Float32Array, sampleRate = SAMPLE_RATE): Blob {
	const numCh = 1;
	const bps = 16;
	const blockAlign = numCh * (bps / 8);
	const dataSize = samples.length * blockAlign;
	const buf = new ArrayBuffer(44 + dataSize);
	const v = new DataView(buf);
	const w = (off: number, s: string) => {
		for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
	};
	w(0, "RIFF");
	v.setUint32(4, 36 + dataSize, true);
	w(8, "WAVE");
	w(12, "fmt ");
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, numCh, true);
	v.setUint32(24, sampleRate, true);
	v.setUint32(28, sampleRate * blockAlign, true);
	v.setUint16(32, blockAlign, true);
	v.setUint16(34, bps, true);
	w(36, "data");
	v.setUint32(40, dataSize, true);
	let off = 44;
	for (let i = 0; i < samples.length; i++) {
		const s = Math.max(-1, Math.min(1, samples[i]));
		v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
		off += 2;
	}
	return new Blob([buf], { type: "audio/wav" });
}

export type GenerateChatterboxOptions = {
	speakerId: string;
	referenceAudioUrl: string;
	exaggeration?: number;
	onChunkProgress?: (current: number, total: number) => void;
	onModelProgress?: ProgressListener;
	signal?: AbortSignal;
	/**
	 * The model's first load is a download of about 1.4 GB: "ask" (the default)
	 * shows the question, "never" speaks only with a copy that is here already.
	 */
	download?: DownloadMode;
};

let chatterboxGpuRegistered = false;

async function withChatterboxGpu<T>(fn: () => Promise<T>): Promise<T> {
	type Arb = {
		acquireBrowserAi: (owner: "chatterbox") => Promise<void>;
		releaseBrowserAi: (owner: "chatterbox") => Promise<void>;
		registerBrowserAiUnloader: (
			owner: "chatterbox",
			unload: () => void,
		) => void;
	};
	let arb: Arb | null = null;
	try {
		arb = (await import(
			"@/packages/actioneditor-editor/services/browser-ai/gpu-arbitration"
		)) as Arb;
		if (!chatterboxGpuRegistered) {
			arb.registerBrowserAiUnloader("chatterbox", () => {
				terminateChatterbox();
			});
			chatterboxGpuRegistered = true;
		}
		await arb.acquireBrowserAi("chatterbox");
	} catch (err) {
		// Another tab holds the model: the job goes there (runOnGpuTrack).
		if (isRetryableSharedError(err)) throw err;
		arb = null;
	}
	try {
		return await fn();
	} finally {
		if (arb) {
			try {
				await arb.releaseBrowserAi("chatterbox");
			} catch {
				/* ignore */
			}
		}
	}
}

type ChatterboxSpeech = { blob: Blob; duration: number; sampleRate: number };

/**
 * Speak `text` in a cloned voice on whichever tab of this browser holds
 * Chatterbox: this one (loading it if no tab has it) or the one that does.
 * The text, the voice's id and its reference URL go there (the reference
 * itself as a Blob, by reference, when the URL is this tab's blob: URL); the
 * WAV comes back as a Blob (24 kHz 16-bit mono, 48 KB a second).
 */
export async function generateChatterboxSpeech(
	text: string,
	options: GenerateChatterboxOptions,
): Promise<ChatterboxSpeech> {
	if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
	await checkChatterboxDownload(options.download, options.signal);
	const { runOnGpuTrack } = await import("@/packages/actioneditor-editor/services/browser-ai/gpu-arbitration");
	// A blob: URL opens only in this tab; a revoked one still serves a voice this tab already encoded.
	const reference = options.referenceAudioUrl.startsWith("blob:")
		? await fetch(options.referenceAudioUrl)
				.then((r) => r.blob())
				.catch(() => null)
		: null;
	try {
		return await runOnGpuTrack<ChatterboxSpeech>({
			owner: "chatterbox",
			task: "speech",
			payload: {
				text,
				speakerId: options.speakerId,
				referenceAudioUrl: options.referenceAudioUrl,
				reference,
				exaggeration: options.exaggeration,
			},
			local: () => generateChatterboxSpeechHere(text, options),
			signal: options.signal,
			reason: "cloned voice",
			onProgress: (data) => {
				const e = data as { kind?: string; current?: number; total?: number; progress?: ChatterboxProgress };
				if (e.kind === "chunk") options.onChunkProgress?.(e.current ?? 0, e.total ?? 0);
				else if (e.kind === "model" && e.progress) options.onModelProgress?.(e.progress);
			},
		});
	} catch (err) {
		// A stop reads the same wherever the job ran.
		if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
		throw err;
	}
}

/** The holder's half: another tab's text, spoken with this tab's copy. */
registerSharedTask("chatterbox", "speech", async (payload, ctx) => {
	const p = payload as {
		text: string;
		speakerId: string;
		referenceAudioUrl: string;
		reference: Blob | null;
		exaggeration?: number;
	};
	const { serveOtherTab } = await import("@/packages/actioneditor-editor/services/browser-ai/gpu-arbitration");
	return serveOtherTab("chatterbox", () =>
		generateChatterboxSpeechHere(p.text, {
			speakerId: p.speakerId,
			referenceAudioUrl: p.referenceAudioUrl,
			reference: p.reference ?? undefined,
			exaggeration: p.exaggeration,
			signal: ctx.signal,
			onChunkProgress: (current, total) => ctx.progress({ kind: "chunk", current, total }),
			onModelProgress: (progress) => ctx.progress({ kind: "model", progress }),
		}),
	);
});

function generateChatterboxSpeechHere(
	text: string,
	options: GenerateChatterboxOptions & { reference?: Blob },
): Promise<ChatterboxSpeech> {
	return withChatterboxGpu(async () => {
		const signal = options.signal;
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

		await loadChatterboxHere(options.onModelProgress);
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
		await ensureSpeakerEncoded(options.speakerId, options.referenceAudioUrl, options.reference);
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError");

		const chunks = chunkTextForChatterbox(text);
		if (chunks.length === 0) throw new Error("No text to synthesize");

		const waves: Float32Array[] = [];
		for (let i = 0; i < chunks.length; i++) {
			if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
			const result = await send<{ waveform: ArrayBuffer; sampleRate?: number }>(
				"generate",
				{
					text: chunks[i],
					speakerId: options.speakerId,
					exaggeration: options.exaggeration ?? 0.5,
				},
				[],
				signal,
			);
			waves.push(new Float32Array(result.waveform));
			options.onChunkProgress?.(i + 1, chunks.length);
		}

		const merged = concatFloat32(waves, SILENCE_GAP_SEC);
		const blob = encodeWavMono(merged, SAMPLE_RATE);
		const duration = merged.length / SAMPLE_RATE;
		return { blob, duration, sampleRate: SAMPLE_RATE };
	});
}

export function terminateChatterbox(): void {
	if (worker) {
		worker.terminate();
		worker = null;
		// Unloaded by a caller rather than the manager: the ledger and the lock follow.
		noteUnloaded("chatterbox");
	}
	resetLoadState();
	encodedSpeakers.clear();
	// A request in flight would otherwise never settle: its job (this tab's or
	// another tab's, run here) fails and says why.
	const stopped = new Error("Chatterbox was unloaded");
	for (const [, cbs] of pending) cbs.reject(stopped);
	pending.clear();
	rpcChain = Promise.resolve();
}
