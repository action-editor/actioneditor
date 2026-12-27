/**
 * Kokoro TTS and Whisper STT, which share the vendored `cfs-web-ai.js` bridge
 * and its worker. The bridge loads each model lazily on the first generate
 * call; `__CFS_preloadAi` (added for the manager) loads one ahead of time and
 * reports download bytes, and `__CFS_unloadAi` drops it again.
 */

import type { FamilySpec, LoadProgress } from "../model-manager";
import { registerSharedTask } from "../shared-models/host";
import type { ModelBuild } from "../shared-models/protocol";
import { runShared } from "../shared-models/run";

// ─── The build each family loads, which names its lock ─────────────────────
//
// A variant is "repo@backend:dtype". Two tabs share a model only when all
// three match; a tab that would load another build keeps its own. The bridge
// decides the build itself (public/cfs-web/): Kokoro is always the q8 export
// on wasm; Whisper is small_timestamped (multilingual) with an fp32 encoder and q4 decoder
// on a hardware WebGPU adapter, and q8 on wasm otherwise (stt-model.js).

export const KOKORO_VARIANT = "onnx-community/Kokoro-82M-v1.0-ONNX@wasm:q8";
const WHISPER_REPO = "onnx-community/whisper-small_timestamped";
export const WHISPER_WEBGPU_VARIANT = `${WHISPER_REPO}@webgpu:encoder_model=fp32,decoder_model_merged=q4`;
export const WHISPER_WASM_VARIANT = `${WHISPER_REPO}@wasm:q8`;

/** The lock's build for a speech variant: repo, backend and dtype each count. */
export function speechBuild(family: "kokoro" | "whisper", variant: string | null): ModelBuild {
	const at = variant ? variant.lastIndexOf("@") : -1;
	if (!variant || at <= 0) return { family, variant };
	const rest = variant.slice(at + 1);
	const colon = rest.indexOf(":");
	return {
		family,
		variant: variant.slice(0, at),
		backend: colon < 0 ? rest : rest.slice(0, colon),
		dtype: colon < 0 ? undefined : rest.slice(colon + 1),
	};
}

/**
 * The Whisper build this browser loads, decided the way the bridge decides it
 * (a WebGPU adapter that is not a software renderer, nor Google's). Read from
 * the device probe, never from what loaded, so the key a tab claimed before
 * loading is the key it releases afterwards.
 */
async function whisperVariant(): Promise<string> {
	try {
		const { getDeviceProbe } = await import("../device-probe");
		const gpu = (await getDeviceProbe()).webgpu;
		return gpu && !gpu.software && gpu.vendor.toLowerCase() !== "google" ? WHISPER_WEBGPU_VARIANT : WHISPER_WASM_VARIANT;
	} catch {
		return WHISPER_WASM_VARIANT;
	}
}

function speechVariant(kind: "tts" | "stt"): Promise<string> {
	return kind === "tts" ? Promise.resolve(KOKORO_VARIANT) : whisperVariant();
}

/** The build this browser loads for `kind`, as the lock and the download question name it. */
export function speechVariantFor(kind: "tts" | "stt"): Promise<string> {
	return speechVariant(kind);
}

/**
 * The model's download, for the question and the last-word check. Nothing in
 * this file asks: the action that needs the model asked where the person is
 * (generateSTT, generateTTS, the transcribe paths, lib/browser-ai/speech-download.ts).
 */
async function speechTarget(kind: "tts" | "stt", variant: string | null) {
	const { kokoroDownloadTarget, whisperDownloadTarget } = await import("../model-downloads");
	return kind === "tts" ? kokoroDownloadTarget() : whisperDownloadTarget(variant);
}

/** A family load may not start a download nobody agreed to; one for another tab waits for this tab's open question. */
async function guardSpeechDownload(kind: "tts" | "stt", variant: string | null, signal?: AbortSignal): Promise<void> {
	// The Claude artifact carries its Whisper (scripts/artifact/build.mjs): nothing downloads.
	if (kind === "stt" && (await import("@/lib/llm/backends/claude-plan-backend")).isClaudeArtifact()) return;
	const { guardDownload } = await import("../download-consent");
	// A lease that named no build loads the one this browser picks.
	await guardDownload(await speechTarget(kind, variant ?? (await speechVariant(kind))), signal);
}

type AiProgressEvent = {
	type: "progress" | "fatal" | "ready" | "info";
	stage?: "tts" | "stt";
	file?: string;
	loaded?: number;
	total?: number;
	status?: string;
	message?: string;
};

interface CfsWindow {
	__CFS_preloadAi?: (kind: "tts" | "stt") => Promise<{ ok: boolean; model?: string }>;
	__CFS_unloadAi?: (kind: "tts" | "stt") => Promise<void>;
	__CFS_subscribeAiProgress?: (fn: (e: AiProgressEvent) => void) => () => void;
	__CFS_sttModelId?: string;
	/** "webgpu" or "wasm": where the bridge loaded Whisper. */
	__CFS_sttDevice?: string;
	__CFS_aiLoaded?: () => { tts: boolean; stt: boolean };
}

function cfs(): CfsWindow {
	return window as unknown as CfsWindow;
}

type TtsFn = (text: string, opts?: { voice?: string }) => Promise<unknown>;
type SttResult = { text: string; words?: unknown[] };
type SttFn = (audio: Blob, opts?: { language?: string | null }) => Promise<SttResult>;
type PreloadFn = (kind: "tts" | "stt") => Promise<{ ok: boolean; model?: string }>;

/** The bridge's own functions; the globals answer with the shared wrappers below. */
const originals: { tts?: TtsFn; stt?: SttFn; preload?: PreloadFn } = {};

/** Sum per-file download progress for one stage into a single byte count. */
function stageProgress(stage: "tts" | "stt", onProgress: (p: LoadProgress) => void): () => void {
	const files = new Map<string, { loaded: number; total: number }>();
	const sub = cfs().__CFS_subscribeAiProgress;
	if (!sub) return () => {};
	return sub((e) => {
		if (e.type !== "progress" || e.stage !== stage) return;
		const key = e.file || "model";
		const cur = files.get(key) ?? { loaded: 0, total: 0 };
		if (typeof e.total === "number" && e.total > 0) cur.total = e.total;
		if (typeof e.loaded === "number") cur.loaded = e.loaded;
		if (e.status === "done" && cur.total > 0) cur.loaded = cur.total;
		files.set(key, cur);
		let loaded = 0;
		let total = 0;
		for (const f of files.values()) {
			loaded += f.loaded;
			total += f.total;
		}
		onProgress({ loaded, total: total > 0 ? total : undefined, message: e.file ? `Downloading ${e.file}` : e.status });
	});
}

async function preload(kind: "tts" | "stt", ensure: () => Promise<void>, onProgress: (p: LoadProgress) => void): Promise<string | undefined> {
	await ensure();
	const original = originals.preload;
	if (!original) throw new Error("The speech bridge is too old to preload; reload the page.");
	const unsub = stageProgress(kind, onProgress);
	try {
		const res = await original(kind);
		if (!res?.ok) throw new Error(`${kind === "tts" ? "Kokoro" : "Whisper"} did not load`);
		return res.model;
	} finally {
		unsub();
	}
}

export const kokoroFamily: FamilySpec = {
	family: "kokoro",
	singleVariant: true,
	load: async (variant, { onProgress, signal }) => {
		await guardSpeechDownload("tts", variant, signal);
		const { ensureTTSLoaded } = await import("../../editor/service-bridge");
		await preload("tts", ensureTTSLoaded, onProgress);
	},
	unload: async () => {
		await cfs().__CFS_unloadAi?.("tts");
	},
	isLoaded: () => cfs().__CFS_aiLoaded?.().tts ?? false,
	// One copy per browser: the speech globals below run on the tab that holds it.
	share: { build: (variant) => speechBuild("kokoro", variant) },
};

export const whisperFamily: FamilySpec = {
	family: "whisper",
	singleVariant: true,
	load: async (variant, { onProgress, signal }) => {
		await guardSpeechDownload("stt", variant, signal);
		const { ensureSTTLoaded } = await import("../../editor/service-bridge");
		try {
			await preload("stt", ensureSTTLoaded, onProgress);
		} catch (err) {
			// Said in plain words (no connection, no room, stopped), and told
			// apart from a clip whose audio would not decode.
			const { toSpeechModelLoadError } = await import("../../speech/model-errors");
			throw toSpeechModelLoadError(err);
		}
		// The lock names the build the probe predicted; say so if the bridge chose another.
		const device = cfs().__CFS_sttDevice;
		const expected = speechBuild("whisper", variant).backend;
		if (device && expected && device !== expected) {
			console.warn(`[browser-ai] Whisper loaded on ${device}, but this tab expected ${expected}; its lock still names ${expected}.`);
		}
	},
	unload: async () => {
		await cfs().__CFS_unloadAi?.("stt");
	},
	isLoaded: () => cfs().__CFS_aiLoaded?.().stt ?? false,
	share: { build: (variant) => speechBuild("whisper", variant) },
};

/** The Whisper repo that loaded, for the ledger's variant label. */
export function loadedWhisperModel(): string | null {
	return typeof window === "undefined" ? null : (cfs().__CFS_sttModelId ?? null);
}

// ─── One copy per browser (lib/browser-ai/shared-models/) ───────────────────
//
// Every caller reaches Kokoro and Whisper through three globals the bridge
// defines as it loads (__CFS_ttsGenerate, __CFS_sttGenerate and, for the
// timestamped transcript, __CFS_preloadAi). They are wrapped here, once per
// realm: a call runs on the tab of this browser that holds the model, or
// loads it here under a lease (so the ledger counts it and the model lock
// says this tab has it) when no tab does. A wrapper answers only once the
// bridge has defined its original, so a check for the global still means
// "the bridge is loaded".

async function withSpeechLease<T>(kind: "tts" | "stt", variant: string, run: () => Promise<T>): Promise<T> {
	const { acquire } = await import("../model-manager");
	const lease = await acquire(kind === "tts" ? "kokoro" : "whisper", {
		variant,
		reason: kind === "tts" ? "speech" : "transcription",
		priority: "interactive",
		sharedLocalOnly: true,
	});
	try {
		return await run();
	} finally {
		lease.release();
	}
}

function sttModelHere(): string | null {
	return cfs().__CFS_sttModelId ?? null;
}

function localPreload(kind: "tts" | "stt", variant: string): Promise<{ ok: boolean; model?: string }> {
	return withSpeechLease(kind, variant, async () => {
		// Load it: the bridge's own preload. Answering with whatever happened to
		// be in memory left a fresh page (a box after a restart, a tab that had
		// not transcribed yet) with no Whisper and "model=none", so captions went
		// to the cloud (ensureTimestampedStt).
		const loaded = originals.preload ? await originals.preload(kind) : undefined;
		if (loaded && loaded.ok === false) return loaded;
		if (kind !== "stt") return { ok: true, model: loaded?.model };
		return { ok: true, model: loaded?.model ?? sttModelHere() ?? undefined };
	});
}

function localTts(text: string, voice: string, variant: string): Promise<unknown> {
	return withSpeechLease("tts", variant, () => {
		if (!originals.tts) throw new Error("TTS engine not loaded. Ensure Kokoro scripts are loaded.");
		return originals.tts(text, voice ? { voice } : undefined);
	});
}

function localStt(audio: Blob, language: string | null, variant: string): Promise<{ result: SttResult; model: string | null }> {
	return withSpeechLease("stt", variant, async () => {
		if (!originals.stt) throw new Error("STT engine not loaded. Ensure Whisper scripts are loaded.");
		return { result: await originals.stt(audio, { language }), model: sttModelHere() };
	});
}

/** Transcripts record the model that made them: here, the holder's. */
function noteRemoteSttModel(model: string | null | undefined): void {
	const w = cfs();
	if (model && !w.__CFS_aiLoaded?.().stt) w.__CFS_sttModelId = model;
}

/**
 * Once more when another tab of this browser held the model's claim and came
 * back "not downloaded" without asking anyone (a warm-up, a hidden session),
 * while this tab may load it: the person here agreed, or it is here already.
 */
async function againIfAllowedHere<T>(kind: "tts" | "stt", variant: string, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (err) {
		const { downloadAllowed, downloadConsentDeclined } = await import("../download-consent");
		if (downloadConsentDeclined(err) !== false || !(await downloadAllowed(await speechTarget(kind, variant)))) throw err;
		return run();
	}
}

const ttsShared: TtsFn = async (text, opts) => {
	const voice = typeof opts?.voice === "string" ? opts.voice : "";
	const variant = await speechVariant("tts");
	return againIfAllowedHere("tts", variant, () =>
		runShared({
			family: "kokoro",
			variant,
			task: "tts",
			payload: { text, voice, variant },
			local: () => localTts(text, voice, variant),
			reason: "speech",
		}),
	);
};

const sttShared: SttFn = async (audio, opts) => {
	// Left out, Whisper names a language for each minute by itself, and takes some British English for Welsh.
	const language = typeof opts?.language === "string" && opts.language ? opts.language : null;
	const variant = await speechVariant("stt");
	const out = await againIfAllowedHere("stt", variant, () =>
		runShared({
			family: "whisper",
			variant,
			task: "stt",
			payload: { audio, language, variant },
			local: () => localStt(audio, language, variant),
			reason: "transcription",
		}),
	);
	noteRemoteSttModel(out.model);
	return out.result;
};

const preloadShared: PreloadFn = async (kind) => {
	if (kind !== "tts" && kind !== "stt") throw new Error("kind must be tts or stt");
	const variant = await speechVariant(kind);
	const out = await againIfAllowedHere(kind, variant, () =>
		runShared({
			family: kind === "tts" ? "kokoro" : "whisper",
			variant,
			task: "preload",
			payload: { kind, variant },
			local: () => localPreload(kind, variant),
			reason: kind === "tts" ? "speech" : "transcription",
		}),
	);
	if (kind === "stt") noteRemoteSttModel(out.model);
	return out;
};

// The holder leases the build the asker named: that is the lock it was sent to.
registerSharedTask("kokoro", "tts", (p) => {
	const { text, voice, variant } = p as { text: string; voice: string; variant: string };
	return localTts(text, voice, variant);
});
registerSharedTask("kokoro", "preload", (p) => localPreload("tts", (p as { variant: string }).variant));
registerSharedTask("whisper", "stt", (p) => {
	const { audio, language, variant } = p as { audio: Blob; language?: string | null; variant: string };
	return localStt(audio, language ?? null, variant);
});
registerSharedTask("whisper", "preload", (p) => localPreload("stt", (p as { variant: string }).variant));

function intercept<K extends keyof typeof originals>(name: string, slot: K, wrapper: NonNullable<(typeof originals)[K]>): void {
	const w = window as unknown as Record<string, unknown>;
	const current = w[name];
	if (typeof current === "function" && current !== wrapper) originals[slot] = current as (typeof originals)[K];
	Object.defineProperty(w, name, {
		configurable: true,
		enumerable: true,
		get: () => (originals[slot] ? wrapper : undefined),
		set: (fn: unknown) => {
			if (typeof fn === "function" && fn !== wrapper) originals[slot] = fn as (typeof originals)[K];
		},
	});
}

if (typeof window !== "undefined") {
	intercept("__CFS_ttsGenerate", "tts", ttsShared);
	intercept("__CFS_sttGenerate", "stt", sttShared);
	intercept("__CFS_preloadAi", "preload", preloadShared);
}
