/**
 * openreel-service-bridge.ts — Connects our existing TTS (Kokoro), STT (Whisper),
 * presigned upload, and video preprocessing services to the OpenReel editor.
 *
 * Each function can be called from OpenReel UI components or store actions to
 * perform operations that the vanilla OpenReel editor doesn't natively support.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { publishAssetOrigin, versionedAsset } from "@/lib/storage/asset-url";
import { installNativeFfmpeg } from "@/lib/desktop/native-media";
import { getEditorHost } from "@/packages/editor-host";
import { isClonedVoiceId, parseCloneVoiceId } from "@/lib/tts/cloned-voice-ids";
import type { DownloadMode } from "@/lib/browser-ai/download-consent";
import type { SpeechProgressEvent } from "@/lib/transcript/whisper-load-progress";

// ─── TTS (Kokoro + Chatterbox clones) ────────────────────────────────────────

declare global {
	interface Window {
		__CFS_ttsGenerate?: (text: string, options?: { voice?: string }) => Promise<{ blob: Blob; duration: number }>;
		__CFS_sttGenerate?: (
			audioBlob: Blob,
			opts?: { language?: string | null },
		) => Promise<{ words: Array<{ text: string; start: number; end: number }>; language?: string }>;
		__CFS_sttModelId?: string;
		FFmpegLocal?: {
			convertToMp4: (inputBlob: Blob) => Promise<Blob>;
			convertToMp4WithAudio: (videoBlob: Blob, audioBlob: Blob) => Promise<Blob>;
		};
	}
}

export type GenerateTTSOptions = {
	voiceId?: string;
	speed?: number;
	/** Chatterbox clone: reference audio URL (fetched from API if omitted). */
	referenceAudioUrl?: string;
	exaggeration?: number;
	onChunkProgress?: (current: number, total: number) => void;
	onModelProgress?: (p: {
		status?: string;
		file?: string;
		loaded?: number;
		total?: number;
	}) => void;
	signal?: AbortSignal;
	/**
	 * Kokoro's first load is a download (about 89 MB), a cloned voice's
	 * Chatterbox one of about 1.4 GB (lib/browser-ai/model-downloads.ts):
	 * "ask" (the default) shows the question, "never" uses the model only when
	 * it is here already (background work).
	 */
	download?: DownloadMode;
	/** Says a cloned voice's text somewhere else than on this device's graphics card, at the voice's own pace. */
	speakClone?: (text: string, voice: { referenceAudioUrl: string; exaggeration: number }) => Promise<Blob>;
};

/** The surface's upload form fields. */
function uploadFormFields(context: Pick<MediaEditorContext, "browserRenderFields">): Record<string, string> {
	return { ...(context.browserRenderFields ?? {}) };
}

async function resolveClonedVoiceMeta(voiceId: string): Promise<{
	uuid: string;
	referenceAudioUrl: string;
	exaggeration: number;
}> {
	const uuid = parseCloneVoiceId(voiceId);
	if (!uuid) throw new Error(`Invalid clone voice id: ${voiceId}`);
	if (!getEditorHost().libraries.account) {
		// A guest's clone is in this browser, reference audio and all.
		const { readLocalVoice } = await import("@/packages/actioneditor-editor/services/local-voices");
		const voice = await readLocalVoice(uuid);
		if (!voice) throw new Error("That cloned voice is not in this browser.");
		return { uuid: voice.uuid, referenceAudioUrl: voice.referenceAudioUrl, exaggeration: voice.exaggeration };
	}
	const res = await fetch(`/api/cloned-voices/${encodeURIComponent(uuid)}`, {
		credentials: "include",
	});
	if (!res.ok) {
		const err = await res.json().catch(() => ({}));
		throw new Error(
			(err as { error?: string }).error ||
				`Failed to load cloned voice (${res.status})`,
		);
	}
	const json = (await res.json()) as {
		voice?: { referenceAudioUrl?: string; exaggeration?: number; uuid?: string };
	};
	const url = json.voice?.referenceAudioUrl;
	if (!url) throw new Error("Cloned voice has no reference audio");
	return {
		uuid: json.voice?.uuid || uuid,
		referenceAudioUrl: url,
		exaggeration:
			typeof json.voice?.exaggeration === "number" ? json.voice.exaggeration : 0.5,
	};
}

export async function generateTTS(
	text: string,
	options?: GenerateTTSOptions,
): Promise<{ blob: Blob; duration: number }> {
	const voiceId = options?.voiceId;
	const speed = options?.speed ?? 1.0;

	if (isClonedVoiceId(voiceId)) {
		let referenceAudioUrl = options?.referenceAudioUrl;
		let exaggeration = options?.exaggeration;
		let speakerId = parseCloneVoiceId(voiceId)!;
		if (!referenceAudioUrl) {
			const meta = await resolveClonedVoiceMeta(voiceId!);
			referenceAudioUrl = meta.referenceAudioUrl;
			speakerId = meta.uuid;
			if (exaggeration == null) exaggeration = meta.exaggeration;
		}
		exaggeration ??= 0.5;
		let blob: Blob;
		let duration: number;
		if (options?.speakClone) {
			blob = await options.speakClone(text, { referenceAudioUrl, exaggeration });
			duration = await extractAudioDuration(blob);
		} else {
			const { generateChatterboxSpeech } = await import("@/lib/tts/chatterbox-client");
			({ blob, duration } = await generateChatterboxSpeech(text, {
				speakerId,
				referenceAudioUrl,
				exaggeration,
				onChunkProgress: options?.onChunkProgress,
				onModelProgress: options?.onModelProgress,
				signal: options?.signal,
				// Chatterbox downloads once (about 1.4 GB): asked as Kokoro is below.
				download: options?.download,
			}));
		}
		if (speed !== 1.0) {
			blob = await resampleAudioBlob(blob, speed);
			duration = duration / speed;
		}
		return { blob, duration };
	}

	// Load the engine here rather than trusting every caller to have done it
	// first: the pipeline Voices panel's Speak box never did, and failed with
	// "TTS engine not loaded" whenever nothing else had loaded the script yet.
	if (!window.__CFS_ttsGenerate) await ensureTTSLoaded();
	if (!window.__CFS_ttsGenerate) {
		throw new Error("TTS engine not loaded. Ensure Kokoro scripts are loaded.");
	}
	// Kokoro downloads once (about 89 MB): asked here, where the person is.
	const { checkSpeechDownload } = await import("@/lib/browser-ai/speech-download");
	await checkSpeechDownload("tts", { mode: options?.download, signal: options?.signal });
	const runtimeOpts = voiceId ? { voice: voiceId } : undefined;
	const raw = await window.__CFS_ttsGenerate(text, runtimeOpts);

	let blob: Blob;
	let duration: number;
	if (raw instanceof Blob) {
		blob = raw;
		duration = await extractAudioDuration(raw);
	} else {
		blob = raw.blob;
		duration = raw.duration;
	}

	if (speed !== 1.0) {
		blob = await resampleAudioBlob(blob, speed);
		duration = duration / speed;
	}

	return { blob, duration };
}

/** Lazy-load Chatterbox only (does not load Kokoro). */
export async function ensureChatterboxTTSLoaded(
	onProgress?: GenerateTTSOptions["onModelProgress"],
): Promise<void> {
	const { ensureChatterboxLoaded } = await import("@/lib/tts/chatterbox-client");
	await ensureChatterboxLoaded(onProgress);
}

/** Re-encode an audio blob at a different playback rate to change its speed. */
async function resampleAudioBlob(blob: Blob, speed: number): Promise<Blob> {
	const ctx = new AudioContext();
	const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
	const newLength = Math.ceil(decoded.length / speed);
	const offline = new OfflineAudioContext(decoded.numberOfChannels, newLength, decoded.sampleRate);
	const src = offline.createBufferSource();
	src.buffer = decoded;
	src.playbackRate.value = speed;
	src.connect(offline.destination);
	src.start(0);
	const rendered = await offline.startRendering();
	ctx.close().catch(() => {});

	// Encode to WAV
	const numCh = rendered.numberOfChannels;
	const sr = rendered.sampleRate;
	const bps = 16;
	const blockAlign = numCh * (bps / 8);
	const dataSize = rendered.length * blockAlign;
	const buf = new ArrayBuffer(44 + dataSize);
	const v = new DataView(buf);
	const w = (off: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
	w(0, "RIFF"); v.setUint32(4, 36 + dataSize, true); w(8, "WAVE");
	w(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
	v.setUint16(22, numCh, true); v.setUint32(24, sr, true);
	v.setUint32(28, sr * blockAlign, true); v.setUint16(32, blockAlign, true);
	v.setUint16(34, bps, true); w(36, "data"); v.setUint32(40, dataSize, true);
	const ch0 = rendered.getChannelData(0);
	let off = 44;
	for (let i = 0; i < rendered.length; i++) {
		const s = Math.max(-1, Math.min(1, ch0[i]));
		v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
		off += 2;
	}
	return new Blob([buf], { type: "audio/wav" });
}

/** Decode a Blob to extract its audio duration via AudioContext. */
async function extractAudioDuration(blob: Blob): Promise<number> {
	try {
		const buffer = await blob.arrayBuffer();
		const ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
		const decoded = await ctx.decodeAudioData(buffer);
		const dur = decoded.duration;
		ctx.close().catch(() => {});
		return dur;
	} catch {
		// Fallback: estimate from file size (~22050 Hz mono 16-bit WAV)
		return Math.max(0.5, blob.size / (22050 * 2));
	}
}

// ─── STT (Whisper) ───────────────────────────────────────────────────────────

export async function generateSTT(
	audioBlob: Blob,
	opts: {
		/**
		 * Whisper's first load is a download of 240 to 560 MB: "ask" (the
		 * default) shows the question, "never" uses it only when it is here
		 * already, "granted" when the person agreed on the caller's own screen.
		 */
		download?: DownloadMode;
		signal?: AbortSignal;
		/**
		 * The spoken language ("es", "ja"), when the caller knows it (a voice's
		 * own language); otherwise Whisper names the one it hears.
		 */
		language?: string | null;
	} = {},
): Promise<{ words: Array<{ text: string; start: number; end: number }>; language?: string }> {
	// In the work list from start to end, Whisper's download included, however
	// it ends. Inside captions, dictation or a relayed tool it shows on that row.
	const { trackWork } = await import("@/lib/browser-ai/work-gate");
	const work = trackWork("stt", { label: "Transcribing", joins: true });
	try {
		// Inside the desktop app the computer's own program listens (whisper.cpp,
		// with a model that ships with the app); null means it could not, or this
		// is a browser, and Whisper in the tab carries on.
		const { transcribeBlobWithDesktop } = await import("@/lib/desktop/native-transcribe");
		// Its models are multilingual: the voice's language when known, else whisper.cpp hears it.
		const native = await transcribeBlobWithDesktop(audioBlob, undefined, opts.language ?? null);
		if (native) return { words: native.words, language: native.language };
		if (!window.__CFS_sttGenerate) await ensureSTTLoaded();
		if (!window.__CFS_sttGenerate) {
			throw new Error("STT engine not loaded. Ensure Whisper scripts are loaded.");
		}
		// Asked here, before the work goes to whichever tab holds Whisper. Not in
		// the desktop app's own path above: nothing downloads there.
		const { checkSpeechDownload } = await import("@/lib/browser-ai/speech-download");
		const { DOWNLOAD_WAIT_MESSAGE } = await import("@/lib/browser-ai/download-consent");
		let asked = false;
		await checkSpeechDownload("stt", {
			mode: opts.download,
			signal: opts.signal,
			onAsk: () => {
				asked = true;
				work.update({ detail: DOWNLOAD_WAIT_MESSAGE });
			},
		});
		if (asked) work.update({ detail: null });
		const stopLoadNote = await noteWhisperLoad((detail) => work.update({ detail }));
		try {
			return await window.__CFS_sttGenerate(audioBlob, { language: opts.language ?? null });
		} finally {
			stopLoadNote();
		}
	} finally {
		work.done();
	}
}

/**
 * While Whisper loads in this tab for a transcription, its row in the work
 * list says so, with the bytes as they arrive (lib/transcript/whisper-load-progress.ts),
 * and goes back to plain "Transcribing" once the model is loaded. Nothing is
 * said when Whisper is already loaded, or another tab of this browser runs it.
 */
async function noteWhisperLoad(update: (detail: string | null) => void): Promise<() => void> {
	const w = window as unknown as {
		__CFS_aiLoaded?: () => { stt?: boolean };
		__CFS_subscribeAiProgress?: (fn: (e: SpeechProgressEvent) => void) => () => void;
	};
	if (w.__CFS_aiLoaded?.().stt === true || !w.__CFS_subscribeAiProgress) return () => {};
	const { createStageByteCounter, whisperLoadReport } = await import("@/lib/transcript/whisper-load-progress");
	const counter = createStageByteCounter("stt");
	let loading = false;
	let lastSent = 0;
	const loaded = () => {
		if (!loading) return;
		loading = false;
		update(null);
	};
	const unsubscribe = w.__CFS_subscribeAiProgress((event) => {
		if (event.type === "progress" && event.stage === "stt" && event.status === "ready") {
			loaded();
			return;
		}
		if (!counter.add(event)) return;
		loading = true;
		const now = Date.now();
		if (event.status !== "done" && now - lastSent < 500) return;
		lastSent = now;
		update(whisperLoadReport({ inMemory: false, cached: null, ...counter.totals() }).message);
	});
	const poll = setInterval(() => {
		if (w.__CFS_aiLoaded?.().stt === true) loaded();
	}, 1000);
	return () => {
		clearInterval(poll);
		unsubscribe();
	};
}

// ─── Presigned Upload ────────────────────────────────────────────────────────

export async function presignedUpload(
	context: MediaEditorContext,
	file: Blob,
	filename: string,
	contentType: string,
): Promise<{ publicUrl: string; storagePath: string }> {
	if (!context.presignedUploadUrl) {
		throw new Error("Presigned upload URL not configured");
	}

	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const signRes = await fetch(`${context.presignedUploadUrl}${qs}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			filename,
			contentType,
			size: file.size,
			...uploadFormFields(context),
		}),
	});

	if (!signRes.ok) {
		throw new Error(`Failed to get presigned URL: ${signRes.status}`);
	}

	const { signedUrl, publicUrl, path: storagePath } = await signRes.json();

	const putRes = await fetch(signedUrl, {
		method: "PUT",
		headers: { "Content-Type": contentType },
		body: file,
	});

	if (!putRes.ok) {
		throw new Error(`Direct upload failed: ${putRes.status}`);
	}

	if (context.confirmUploadUrl) {
		await fetch(`${context.confirmUploadUrl}${qs}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				path: storagePath,
				filename,
				contentType,
				size: file.size,
				...uploadFormFields(context),
			}),
		}).catch((err) => console.warn("[presignedUpload] confirm failed:", err));
	}

	return { publicUrl, storagePath };
}

// ─── Load CFS Scripts ────────────────────────────────────────────────────────

/**
 * One load per script, shared by every caller. The TTS and STT loaders fetch
 * the same cfs-web-ai.js, so a second caller used to find the first caller's
 * tag still downloading, call it loaded, and run before the script had defined
 * its globals ("TTS engine not loaded"). A tag whose load failed is removed so
 * the next call tries again rather than trusting a dead tag forever.
 */
const scriptLoads = new Map<string, Promise<void>>();

function loadScript(src: string): Promise<void> {
	const known = scriptLoads.get(src);
	if (known) return known;
	const load = new Promise<void>((resolve, reject) => {
		const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
		if (existing?.dataset.loaded === "1") {
			resolve();
			return;
		}
		// Only this function adds these tags, and it marks them when they load:
		// an unmarked one is still downloading, so wait for it.
		const script = existing ?? document.createElement("script");
		script.addEventListener(
			"load",
			() => {
				script.dataset.loaded = "1";
				resolve();
			},
			{ once: true },
		);
		script.addEventListener(
			"error",
			() => {
				script.remove();
				reject(new Error(`Failed to load script: ${src}`));
			},
			{ once: true },
		);
		if (!existing) {
			script.src = src;
			script.async = true;
			document.head.appendChild(script);
		}
	});
	scriptLoads.set(src, load);
	load.catch(() => scriptLoads.delete(src));
	return load;
}

export async function ensureTTSLoaded(): Promise<void> {
	publishAssetOrigin();
	await loadScript(versionedAsset("/cfs-web/cfs-web-ai.js"));
}

export async function ensureSTTLoaded(): Promise<void> {
	publishAssetOrigin();
	await loadScript(versionedAsset("/cfs-web/cfs-web-ai.js"));
}

export async function ensureFFmpegLoaded(): Promise<void> {
	// The wrapper (ffmpeg-local.js) needs the @ffmpeg/ffmpeg UMD (ffmpeg.js) to
	// have defined window.FFmpegWASM first, otherwise FFmpeg.load() rejects with
	// "FFmpegWASM.FFmpeg not found – is lib/ffmpeg/ffmpeg.js loaded?".
	// Both scripts are this app's own files; ffmpeg-local.js reads the asset
	// origin, when one is set, for the 24 MB core.
	publishAssetOrigin();
	await loadScript("/lib/ffmpeg/ffmpeg.js");
	await loadScript(versionedAsset("/shared/ffmpeg-local.js"));
	// Inside the desktop app the computer's own FFmpeg does the conversions it
	// can, and the WebAssembly one above stays as the fallback.
	installNativeFfmpeg(window.FFmpegLocal as unknown as Record<string, unknown> | undefined);
}

export async function ensureAllServicesLoaded(): Promise<void> {
	await Promise.all([
		ensureTTSLoaded().catch((e) => console.warn("[ServiceBridge] TTS load failed:", e)),
		ensureSTTLoaded().catch((e) => console.warn("[ServiceBridge] STT load failed:", e)),
		ensureFFmpegLoaded().catch((e) => console.warn("[ServiceBridge] FFmpeg load failed:", e)),
	]);
}
