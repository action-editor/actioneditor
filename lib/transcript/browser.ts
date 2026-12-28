/**
 * browser-transcribe.ts — Reusable in-browser Whisper transcription core.
 *
 * Extracted from components/transcribe-button.tsx so the same pipeline powers
 * both the UI button and the MCP `source_transcribe` relay tool:
 *   fetch media → (extract audio) → decode to 16kHz mono → chunked Whisper →
 *   overlap dedup → gap fill → assemble a TranscriptResult.
 *
 * Browser-only: relies on window/AudioContext and the __CFS_sttGenerate bridge.
 */

import { resumeStartChunk } from "@/lib/transcript/page-resume";
import { loadedSttModelId } from "@/lib/transcript/stt-model";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import {
	checkHeadroom,
	parseLeadingTimestamp,
	readDiskHeadroom,
	sweepStaleOpfsFiles,
} from "@actioneditor/core";

import type { DownloadMode } from "@/lib/browser-ai/download-consent";
import { trackWork } from "@/lib/browser-ai/work-gate";
import { transcribeWithDesktop } from "@/lib/desktop/native-transcribe";
import {
	fillTranscriptWords,
	joinTranscriptPieces,
	normalizeTranscriptWords,
	repairTranscriptWords,
	SAME_WORD_SEC,
} from "@/lib/transcript/words";
import {
	createStageByteCounter,
	type SpeechProgressEvent,
	TRANSFORMERS_CACHE_NAME,
	whisperFilesCached,
	whisperLoadReport,
} from "@/lib/transcript/whisper-load-progress";
import { assertWhole, readWhole } from "@/lib/transcript/whole-download";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface TranscriptWord {
	text: string;
	start: number;
	end: number;
}

export interface TranscriptResult {
	model: string;
	language: string;
	text: string;
	words: TranscriptWord[];
	duration_sec: number | null;
}

export interface ChunkProgress {
	chunksDone: number;
	chunksTotal: number;
	/** The words so far, in time order, each once (lib/transcript/words.ts). */
	partialWords: TranscriptWord[];
	/**
	 * Words starting before this (source seconds) stay as they are while the
	 * chunks run: the next chunk only changes the words of its overlap. The gap
	 * fill at the end may still add a word in a pause anywhere.
	 */
	settledUntil?: number;
	/** The language the chunks so far were heard in (told, or named by Whisper), when there is one yet. */
	language?: string | null;
	/** What chunksDone and chunksTotal count: a file's chunks (the default), or a split source's parts. */
	unit?: "chunks" | "parts";
}

export type TranscribePhase =
	| "loading-model"
	| "fetching"
	| "extracting"
	| "transcribing"
	| "gap-fill";

export interface TranscribeProgress {
	phase: TranscribePhase;
	/** Bytes downloaded so far (fetching phase), or of Whisper read so far (loading-model). */
	loadedBytes?: number;
	/** Total bytes to download, if known (fetching phase), or of the Whisper files started so far (loading-model). */
	totalBytes?: number | null;
	/** loading-model: Whisper's files are in this browser's cache (null: cannot tell). See lib/transcript/whisper-load-progress.ts. */
	cached?: boolean | null;
	/** loading-model: Whisper is already loaded in this tab. */
	modelInMemory?: boolean;
	/** Chunks completed (transcribing phase). */
	chunksDone?: number;
	/** Total chunks (transcribing phase). */
	chunksTotal?: number;
}

export interface TranscribeParams {
	url: string;
	mediaType: "video" | "audio";
	/** Abort the fetch + transcription. */
	signal?: AbortSignal;
	/** Resume from this chunk index (default 0). */
	startChunk?: number;
	/** Words already transcribed from earlier chunks (for resume). */
	partialWords?: TranscriptWord[];
	/**
	 * The chunk count startChunk was saved against, when known: a run that
	 * counts a different number of chunks starts from chunk 0
	 * (lib/transcript/page-resume.ts).
	 */
	partialChunksTotal?: number | null;
	/** Phase/progress updates. */
	onProgress?: (p: TranscribeProgress) => void;
	/** Fires after each chunk completes (for incremental persistence). */
	onChunkComplete?: (p: ChunkProgress) => void | Promise<void>;
	/** Runs between two chunks, with nothing being heard: other work's turn. */
	betweenChunks?: () => Promise<void>;
	/** Media download timeout (default 5 min). */
	fetchTimeoutMs?: number;
	/**
	 * The spoken language ("es", "ja") when the caller knows it. Otherwise
	 * Whisper names the one it hears in the first chunk, and the later chunks
	 * are heard in that language.
	 */
	language?: string | null;
	/** The file's name, shown on the transcription's row in the work list. */
	name?: string;
	/** Stops the transcription from the work list (its caller's own stop). Without one, the row there cannot stop it. */
	onCancel?: () => void;
	/**
	 * Whisper's first load is a download (240 to 560 MB): "ask" (the default)
	 * shows the question, "never" transcribes only with a Whisper that is here
	 * already (background work), "granted" when the person agreed on the
	 * caller's own screen.
	 */
	download?: DownloadMode;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const CHUNK_DURATION_SEC = 60; // 1 minute per chunk
const CHUNK_OVERLAP_SEC = 10; // 10-second overlap between chunks
const SAMPLE_RATE = 16000;
const SAMPLES_PER_CHUNK = CHUNK_DURATION_SEC * SAMPLE_RATE;
const CHUNK_STRIDE_SAMPLES = (CHUNK_DURATION_SEC - CHUNK_OVERLAP_SEC) * SAMPLE_RATE;
const GAP_THRESHOLD_SEC = 1.5; // Gaps larger than this trigger re-transcription
const GAP_BUFFER_SEC = 2; // Extra audio context on each side of a gap

// Above this size a video is transcribed via a WORKERFS stream-copy split so the
// whole file never lands in the WASM heap: a single contiguous ArrayBuffer is
// capped at ~2 GB in V8, and even below that a multi-GB heap copy OOMs
// ("Array buffer allocation failed"). WORKERFS reads the source lazily by range.
const LARGE_FILE_BYTES = 1_200_000_000; // ~1.2 GB
// Target size per stream-copy part; peak memory stays ≈ one part.
const PART_TARGET_BYTES = 300 * 1024 * 1024; // ~300 MB
// Overlap between parts so a word straddling a seam lands whole inside one part.
const PART_OVERLAP_SEC = 20;

// ─── Large-file helpers (WORKERFS) ────────────────────────────────────────────

function hasWorkerFsSplit(): boolean {
	const ff = (
		window as unknown as { FFmpegLocal?: { splitByStreamCopy?: unknown } }
	).FFmpegLocal;
	return typeof ff?.splitByStreamCopy === "function";
}

function fileNameFromUrl(url: string): string {
	try {
		const base = new URL(url).pathname.split("/").pop() || "source";
		return /\.[a-z0-9]{2,4}$/i.test(base) ? base : `${base}.mp4`;
	} catch {
		return "source.mp4";
	}
}

/**
 * Read a response body to completion, aborting via `controller` if no bytes
 * arrive for `stallMs`. A stall watchdog (rather than a single fixed total
 * timeout) scales to any file size without killing legitimately long large-file
 * downloads. Each received chunk is handed to `onChunk` (awaited).
 */
async function readBodyWithStall(
	response: Response,
	onChunk: (u8: Uint8Array) => void | Promise<void>,
	stallMs: number,
	controller: AbortController,
): Promise<void> {
	if (!response.body || typeof ReadableStream === "undefined") {
		await onChunk(new Uint8Array(await response.arrayBuffer()));
		return;
	}
	const reader = response.body.getReader();
	let stall = setTimeout(() => controller.abort(), stallMs);
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			clearTimeout(stall);
			stall = setTimeout(() => controller.abort(), stallMs);
			if (value) await onChunk(value);
		}
	} finally {
		clearTimeout(stall);
	}
}

interface DownloadedFile {
	file: File;
	cleanup: () => Promise<void>;
}

const TRANSCRIBE_STAGE_DIR = "ec-transcribe-tmp";

/**
 * Stream a response into a File suitable for WORKERFS mounting. Prefers OPFS
 * (disk-backed, so a multi-GB source never sits in JS memory); falls back to an
 * in-memory Blob-backed File when OPFS is unavailable (WORKERFS still reads the
 * Blob lazily by range, avoiding the whole-file WASM heap copy).
 *
 * When `expectedBytes` is known, refuse up front if the disk cannot hold the
 * file. Falling through to the in-memory path instead would trade a clear
 * "not enough disk" message for an out-of-memory tab crash, since the caller
 * only reaches here for sources above LARGE_FILE_BYTES.
 */
async function downloadResponseToFile(
	response: Response,
	url: string,
	stallMs: number,
	controller: AbortController,
	onProgress?: (loaded: number) => void,
	expectedBytes?: number,
): Promise<DownloadedFile> {
	const name = fileNameFromUrl(url);
	const type = response.headers.get("content-type") || "video/mp4";
	let loaded = 0;

	// Outside the try below on purpose: that block treats any throw as "OPFS is
	// unavailable" and retries in memory, which for a source this large is a tab
	// crash rather than a fallback.
	if (expectedBytes && expectedBytes > 0) {
		await sweepStaleOpfsFiles({
			directory: TRANSCRIBE_STAGE_DIR,
			parseStartedAt: (n) => parseLeadingTimestamp(n),
		});
		const room = checkHeadroom({
			requiredBytes: expectedBytes,
			headroom: await readDiskHeadroom(),
			operation: "Transcribing this file",
		});
		if (!room.ok) throw new Error(room.message);
	}

	try {
		const storage = (
			navigator as unknown as {
				storage?: { getDirectory?: () => Promise<FileSystemDirectoryHandle> };
			}
		).storage;
		if (storage?.getDirectory) {
			const root = await storage.getDirectory();
			const dir = await root.getDirectoryHandle(TRANSCRIBE_STAGE_DIR, {
				create: true,
			});
			const fname = `${Date.now()}-${name}`;
			const fh = await dir.getFileHandle(fname, { create: true });
			const writable = await fh.createWritable();
			try {
				await readBodyWithStall(
					response,
					async (u8) => {
						// Cast: a stream chunk is Uint8Array<ArrayBufferLike> (possibly
						// SharedArrayBuffer-backed), which the lib types don't consider a
						// BlobPart/ArrayBuffer-backed view — but it is valid at runtime.
						await writable.write(new Blob([u8 as unknown as BlobPart]));
						loaded += u8.byteLength;
						onProgress?.(loaded);
					},
					stallMs,
					controller,
				);
				await writable.close();
			} catch (err) {
				try {
					await writable.abort();
				} catch {
					/* ignore */
				}
				try {
					await dir.removeEntry(fname);
				} catch {
					/* ignore */
				}
				throw err;
			}
			const file = await fh.getFile();
			return {
				file,
				cleanup: async () => {
					try {
						await dir.removeEntry(fname);
					} catch {
						/* ignore */
					}
				},
			};
		}
	} catch (err) {
		console.warn("[Transcribe] OPFS staging failed, using in-memory file:", err);
	}

	const chunks: Uint8Array[] = [];
	await readBodyWithStall(
		response,
		(u8) => {
			chunks.push(u8);
			loaded += u8.byteLength;
			onProgress?.(loaded);
		},
		stallMs,
		controller,
	);
	const file = new File(chunks as unknown as BlobPart[], name, { type });
	return { file, cleanup: async () => {} };
}

/**
 * Transcribe a large video via a WORKERFS stream-copy split: the source File is
 * mounted (read lazily by byte-range), cut into overlapping `-c copy` parts one
 * at a time, and each part's audio is extracted + transcribed, then merged. Peak
 * memory stays ≈ one part instead of the whole multi-GB file.
 */
async function transcribeLargeFile(
	file: File,
	opts: {
		signal?: AbortSignal;
		onProgress?: (p: TranscribeProgress) => void;
		/** Whisper's download question (see TranscribeParams.download), the same for every part. */
		download?: DownloadMode;
		/** See TranscribeParams.betweenChunks; between the parts too. */
		betweenChunks?: () => Promise<void>;
	},
): Promise<TranscriptResult> {
	const { signal, onProgress, download, betweenChunks } = opts;
	const FF = (
		window as unknown as {
			FFmpegLocal: {
				splitByStreamCopy: (
					f: File,
					o: Record<string, unknown>,
				) => Promise<{
					ok: boolean;
					parts?: unknown[];
					totalDurationSec?: number;
					error?: string;
				}>;
				extractAudioFromVideo: (
					b: Blob,
				) => Promise<{ ok: boolean; blob?: Blob; error?: string }>;
			};
		}
	).FFmpegLocal;

	const done: Array<{ startSec: number; result: TranscriptResult; overlapSec?: number }> = [];
	onProgress?.({ phase: "extracting" });

	const split = await FF.splitByStreamCopy(file, {
		targetBytes: PART_TARGET_BYTES,
		overlapSec: PART_OVERLAP_SEC,
		onPart: async (
			partBlob: Blob,
			meta: { startSec: number },
			index: number,
			total: number,
		) => {
			if (signal?.aborted) throw makeAbortError();
			if (index > 0) await betweenChunks?.();

			// Strip to audio first (small) so the per-part decode stays light.
			let audioBlob: Blob = partBlob;
			let partType: "video" | "audio" = "video";
			try {
				const ex = await FF.extractAudioFromVideo(partBlob);
				if (ex?.ok && ex.blob) {
					audioBlob = ex.blob;
					partType = "audio";
				}
			} catch (err) {
				console.warn("[Transcribe] part audio extract failed:", err);
			}

			// Reuse the normal per-blob pipeline via an object URL (small audio).
			// The source's own row in the work list already shows this part.
			const partUrl = URL.createObjectURL(audioBlob);
			try {
				const result = await transcribeMediaUrlNow({
					url: partUrl,
					mediaType: partType,
					signal,
					download,
					betweenChunks,
					onProgress: (p) => {
						if (p.phase === "transcribing" && p.chunksTotal) {
							const frac =
								(index + (p.chunksDone ?? 0) / p.chunksTotal) /
								Math.max(1, total);
							onProgress?.({
								phase: "transcribing",
								chunksDone: Math.round(frac * 100),
								chunksTotal: 100,
							});
						}
					},
				});
				done.push({ startSec: meta.startSec, result, overlapSec: PART_OVERLAP_SEC });
			} finally {
				URL.revokeObjectURL(partUrl);
			}
		},
	});

	if (!split.ok) {
		throw new Error(split.error || "Large-file transcription split failed");
	}
	return mergeTranscriptParts(done, split.totalDurationSec ?? null);
}

// ─── Orchestrator ─────────────────────────────────────────────────────────────

/** What a transcription's row in the work list says at one step. */
export function transcribeWorkStatus(
	name: string | undefined,
	p: TranscribeProgress,
	part?: { index: number; total: number },
): { detail: string | null; pct: number | null } {
	const step = transcribeStepText(p);
	const partText = part && part.total > 1 ? `Part ${part.index + 1} of ${part.total}` : null;
	const detail = [name, partText, step].filter(Boolean).join(" · ") || null;
	const pct =
		p.phase === "transcribing" && typeof p.chunksTotal === "number" && p.chunksTotal > 0
			? Math.round((Math.min(p.chunksTotal, Math.max(0, p.chunksDone ?? 0)) / p.chunksTotal) * 100)
			: null;
	return { detail, pct };
}

function transcribeStepText(p: TranscribeProgress): string | null {
	const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
	switch (p.phase) {
		case "loading-model":
			return whisperLoadReport({
				inMemory: p.modelInMemory === true,
				cached: p.cached ?? null,
				loadedBytes: p.loadedBytes ?? 0,
				totalBytes: p.totalBytes ?? null,
			}).message;
		case "fetching": {
			const loaded = p.loadedBytes ?? 0;
			if (p.totalBytes && p.totalBytes > 0) return `Reading the file… ${mb(loaded)} of ${mb(p.totalBytes)} MB`;
			return loaded > 0 ? `Reading the file… ${mb(loaded)} MB` : "Reading the file…";
		}
		case "extracting":
			return "Taking out the audio…";
		case "transcribing":
			return typeof p.chunksTotal === "number" && p.chunksTotal > 0
				? `Chunk ${Math.min(p.chunksTotal, Math.max(1, (p.chunksDone ?? 0) + 1))} of ${p.chunksTotal}`
				: "Listening…";
		case "gap-fill":
			return "Checking for missed words…";
	}
	return null;
}

/**
 * A row in the work list (lib/browser-ai/work-gate.ts) for as long as a
 * transcription runs, Whisper's download included, cleared however it ends.
 * Inside a job that already shows (the idle runner, a relayed tool) it joins
 * that job's row.
 */
async function withTranscribeRow<T>(
	opts: { name?: string; onCancel?: () => void },
	run: (report: (p: TranscribeProgress, part?: { index: number; total: number }) => void) => Promise<T>,
): Promise<T> {
	const work = trackWork("stt", { label: "Transcribing", detail: opts.name ?? null, joins: true, onCancel: opts.onCancel });
	let last = "";
	try {
		return await run((p, part) => {
			const status = transcribeWorkStatus(opts.name, p, part);
			const key = `${status.detail}|${status.pct}`;
			if (key === last) return;
			last = key;
			work.update(status);
		});
	} finally {
		work.done();
	}
}

/**
 * Transcribe a media URL entirely in the browser and return the assembled
 * transcript. Streams progress via callbacks; never persists on its own.
 */
export async function transcribeMediaUrl(
	params: TranscribeParams,
): Promise<TranscriptResult> {
	return withTranscribeRow(params, (report) =>
		transcribeMediaUrlNow({
			...params,
			onProgress: (p) => {
				report(p);
				params.onProgress?.(p);
			},
		}),
	);
}

async function transcribeMediaUrlNow(
	params: TranscribeParams,
): Promise<TranscriptResult> {
	const {
		url,
		mediaType,
		signal,
		startChunk = 0,
		partialWords = [],
		onProgress,
		onChunkComplete,
		betweenChunks,
		fetchTimeoutMs = 5 * 60 * 1000,
		download,
	} = params;

	// 0. Inside the desktop app the computer's own programs do this (FFmpeg and
	//    whisper.cpp); null means they could not, and the tab carries on below.
	let language: string | null = params.language?.trim().toLowerCase().split(/[-_]/)[0] || null;
	if (startChunk === 0 && partialWords.length === 0) {
		const native = await transcribeWithDesktop({ url, signal, onProgress, language });
		if (native) return native;
	}

	// 1. Load Whisper (+ optional FFmpeg for video audio extraction). The load
	//    reports where it reads from and its bytes (lib/transcript/whisper-load-progress.ts).
	onProgress?.({ phase: "loading-model" });
	await ensureSttLoaded(onProgress, { download, signal });
	try {
		const { ensureFFmpegLoaded } = await import("@/lib/editor/service-bridge");
		await ensureFFmpegLoaded();
	} catch {
		/* FFmpeg is optional */
	}

	// 2. Fetch media with a stall watchdog + external abort signal.
	onProgress?.({ phase: "fetching", loadedBytes: 0, totalBytes: null });
	const controller = new AbortController();
	const onExternalAbort = () => controller.abort();
	if (signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener("abort", onExternalAbort, { once: true });
	}

	// One read of the file. A body that ends before the declared size is read
	// again (lib/transcript/whole-download.ts): what came of it would decode, and
	// the transcript would stop part-way and be saved as finished.
	const readMedia = async (init: { cache?: RequestCache }): Promise<{ blob: Blob } | { staged: DownloadedFile }> => {
		const response = await fetch(url, { ...init, signal: controller.signal });
		if (!response.ok) throw new Error(`Fetch failed: ${response.status}`);

		const contentLength = response.headers.get("content-length");
		const totalBytes = contentLength ? parseInt(contentLength, 10) : null;

		// ── Large videos: WORKERFS stream-copy split so the whole file never lands
		//    in the WASM heap (avoids "Array buffer allocation failed" on the 2 GB
		//    ArrayBuffer cap, and the multi-GB heap copy that OOMs below it). ──
		if (
			mediaType === "video" &&
			totalBytes != null &&
			totalBytes > LARGE_FILE_BYTES &&
			hasWorkerFsSplit()
		) {
			const dl = await downloadResponseToFile(
				response,
				url,
				fetchTimeoutMs,
				controller,
				(loaded) =>
					onProgress?.({ phase: "fetching", loadedBytes: loaded, totalBytes }),
				totalBytes,
			);
			try {
				assertWhole(dl.file.size, totalBytes);
			} catch (err) {
				await dl.cleanup().catch(() => {});
				throw err;
			}
			return { staged: dl };
		}

		// ── Normal path: stream to a Blob built from the chunk list (a single
		//    contiguous Uint8Array is capped at ~2 GB in V8; a Blob is not). ──
		if (response.body && typeof ReadableStream !== "undefined") {
			const chunks: Uint8Array[] = [];
			let loaded = 0;
			await readBodyWithStall(
				response,
				(u8) => {
					chunks.push(u8);
					loaded += u8.byteLength;
					onProgress?.({ phase: "fetching", loadedBytes: loaded, totalBytes });
				},
				fetchTimeoutMs,
				controller,
			);
			assertWhole(loaded, totalBytes);
			return {
				blob: new Blob(chunks as unknown as BlobPart[], {
					type: response.headers.get("content-type") || undefined,
				}),
			};
		}
		const blob = await response.blob();
		assertWhole(blob.size, totalBytes);
		onProgress?.({ phase: "fetching", loadedBytes: blob.size, totalBytes: blob.size });
		return { blob };
	};

	let mediaBlob: Blob;
	try {
		const media = await readWhole(readMedia);
		if ("staged" in media) {
			try {
				return await transcribeLargeFile(media.staged.file, { signal, onProgress, download, betweenChunks });
			} finally {
				await media.staged.cleanup().catch(() => {});
			}
		}
		mediaBlob = media.blob;
	} finally {
		if (signal) signal.removeEventListener("abort", onExternalAbort);
	}

	// Stop still counts once the file is here: the listener above lived only for the
	// download, and Whisper cannot be interrupted mid-chunk, so the signal is read
	// around each chunk and what a chunk heard after a Stop is not kept.
	const stopIfAsked = () => {
		if (controller.signal.aborted || signal?.aborted) throw makeAbortError();
	};

	// 3. Try chunked processing (requires decoded audio samples).
	let audioSamples: Float32Array | null = null;
	const maybeChunkable =
		mediaType === "audio" ||
		!!(window as unknown as { FFmpegLocal?: { extractAudioFromVideo?: unknown } })
			.FFmpegLocal?.extractAudioFromVideo;

	if (maybeChunkable) {
		onProgress?.({ phase: "extracting" });
		try {
			audioSamples = await decodeToSamples(mediaBlob, mediaType);
			if (audioSamples.length === 0) audioSamples = null;
		} catch (decodeErr) {
			if (signal?.aborted) throw makeAbortError();
			console.warn(
				"[Transcribe] Audio decode failed, falling back to single-shot:",
				decodeErr,
			);
			audioSamples = null;
		}
	}

	if (audioSamples) {
		// ── Chunked path: overlapping 1-minute chunks, deduped at boundaries. ──
		const totalChunks = Math.max(
			1,
			Math.ceil((audioSamples.length - SAMPLES_PER_CHUNK) / CHUNK_STRIDE_SAMPLES) + 1,
		);
		// Saved words that cannot be placed in this run are dropped and the
		// file heard from chunk 0 (lib/transcript/page-resume.ts).
		const firstChunk = resumeStartChunk({
			startChunk,
			savedWords: partialWords.length,
			savedTotal: params.partialChunksTotal,
			totalChunks,
		});
		onProgress?.({ phase: "transcribing", chunksDone: firstChunk, chunksTotal: totalChunks });

		// A resume keeps the words of the chunks before firstChunk; a run from
		// chunk 0 hears them again, so it starts empty.
		let allWords: TranscriptWord[] =
			firstChunk > 0 ? repairTranscriptWords(partialWords, { boundLengths: false }).words : [];
		for (let i = firstChunk; i < totalChunks; i++) {
			stopIfAsked();
			const chunkStartSample = i * CHUNK_STRIDE_SAMPLES;
			const chunkEndSample = Math.min(
				chunkStartSample + SAMPLES_PER_CHUNK,
				audioSamples.length,
			);
			const chunkSamples = audioSamples.slice(chunkStartSample, chunkEndSample);
			const offsetSec = chunkStartSample / SAMPLE_RATE;

			const chunkResult = await runWhisperOnSamples(chunkSamples, language);
			stopIfAsked();
			if (!language && chunkResult.words?.length && chunkResult.language) language = chunkResult.language;
			const offsetWords = (chunkResult.words ?? []).map((w) => ({
				text: (w.text ?? w.word ?? "").trim(),
				start: w.start + offsetSec,
				end: w.end + offsetSec,
			}));

			// The chunk's own 29 s windows first (transformers.js can hand a stretch
			// back twice or out of order), then onto the words so far at the overlap.
			const piece = repairTranscriptWords(offsetWords, { boundLengths: false }).words;
			allWords = joinTranscriptPieces(allWords, piece, {
				start: offsetSec,
				end: offsetSec + CHUNK_OVERLAP_SEC,
			});

			onProgress?.({ phase: "transcribing", chunksDone: i + 1, chunksTotal: totalChunks });
			const nextChunkSec = ((i + 1) * CHUNK_STRIDE_SAMPLES) / SAMPLE_RATE;
			await onChunkComplete?.({
				chunksDone: i + 1,
				chunksTotal: totalChunks,
				partialWords: normalizeTranscriptWords(allWords),
				settledUntil: i + 1 < totalChunks ? nextChunkSec - SAME_WORD_SEC : Number.POSITIVE_INFINITY,
				language,
			});
			if (i + 1 < totalChunks) await betweenChunks?.();
		}

		// ── Post-transcription: detect and fill gaps. ──
		const totalDuration = audioSamples.length / SAMPLE_RATE;
		const gaps = detectTranscriptGaps(allWords);
		if (gaps.length > 0) {
			onProgress?.({ phase: "gap-fill" });
			for (const gap of gaps) {
				stopIfAsked();
				const gapAudioStart = Math.max(
					0,
					Math.floor((gap.startSec - GAP_BUFFER_SEC) * SAMPLE_RATE),
				);
				const gapAudioEnd = Math.min(
					audioSamples.length,
					Math.ceil((gap.endSec + GAP_BUFFER_SEC) * SAMPLE_RATE),
				);
				const gapSamples = audioSamples.slice(gapAudioStart, gapAudioEnd);
				const gapOffsetSec = gapAudioStart / SAMPLE_RATE;
				if (gapSamples.length < SAMPLE_RATE * 0.5) continue;

				try {
					const gapResult = await runWhisperOnSamples(gapSamples, language);
					const gapWords = (gapResult.words ?? [])
						.map((w) => ({
							text: (w.text ?? w.word ?? "").trim(),
							start: w.start + gapOffsetSec,
							end: w.end + gapOffsetSec,
						}))
						.filter(
							(w) => w.start >= gap.startSec - 0.2 && w.end <= gap.endSec + 0.2,
						);
					// Only where the words around the gap leave room: a word heard
					// both times keeps the copy already there.
					if (gapWords.length > 0) allWords = fillTranscriptWords(allWords, gapWords);
				} catch (gapErr) {
					console.warn(
						`[Transcribe] Gap fill failed ${gap.startSec.toFixed(1)}–${gap.endSec.toFixed(1)}s:`,
						gapErr,
					);
				}
			}
		}

		stopIfAsked();
		// Each word ends where the transcript's own timing says words end, not
		// where the next one starts after a pause.
		const words = normalizeTranscriptWords(allWords);
		return {
			model: loadedSttModelId(),
			language: language || "en",
			text: joinCaptionWords(words.map((w) => w.text)),
			words,
			duration_sec: totalDuration,
		};
	}

	// ── Single-shot fallback: hand the blob to the STT engine directly. ──
	stopIfAsked();
	onProgress?.({ phase: "transcribing", chunksDone: 0, chunksTotal: 1 });
	const sttResult = await sttGenerate(mediaBlob, { word_timestamps: true, language });
	stopIfAsked();
	const words: TranscriptWord[] = normalizeTranscriptWords(
		(sttResult.words ?? []).map((w) => ({
			text: (w.text ?? w.word ?? "").trim(),
			start: w.start,
			end: w.end,
		})),
	);
	onProgress?.({ phase: "transcribing", chunksDone: 1, chunksTotal: 1 });
	return {
		model: loadedSttModelId(),
		language: sttResult.language || language || "en",
		text: sttResult.text,
		words,
		duration_sec: null,
	};
}

// ─── Multi-part (logical source) transcription ───────────────────────────────

export interface TranscribePartInput {
	/** Playable URL of this part. */
	url: string;
	/** Global start offset of this part in the logical source (seconds). */
	startSec: number;
	/** Overlap with the previous part (seconds); used for dedupe tolerance. */
	overlapSec?: number;
}

export interface MultiPartProgress {
	/** 0-based index of the part currently transcribing. */
	partIndex: number;
	partsTotal: number;
	/** Per-part transcribe progress passthrough. */
	inner: TranscribeProgress;
}

/**
 * Merge per-part transcripts (each in LOCAL seconds) into one transcript in
 * GLOBAL seconds. Words from each part are offset by the part's global start
 * and joined at the overlap with the previous part (joinTranscriptPieces):
 * each word both parts heard once, in time order. Keeping the previous part's
 * words up to the end of its last word lost the next part's words whenever
 * that last word ran on to the end of its audio.
 */
export function mergeTranscriptParts(
	parts: Array<{ startSec: number; result: TranscriptResult; overlapSec?: number }>,
	totalDurationSec?: number | null,
	/** Words of the parts before `parts`, in global seconds (a resumed run's saved words). */
	before: TranscriptWord[] = [],
): TranscriptResult {
	let words: TranscriptWord[] = before.map((w) => ({ text: w.text, start: w.start, end: w.end }));
	/** Where the previous part's audio ended (global seconds), when it said. */
	let audioEnd: number | null = null;
	for (const { startSec, result, overlapSec } of parts) {
		const piece = result.words.map((w) => ({ text: w.text, start: w.start + startSec, end: w.end + startSec }));
		let reach = startSec + (overlapSec ?? 0);
		for (const w of words) if (w.end > reach) reach = w.end;
		words = joinTranscriptPieces(words, piece, { start: startSec, end: audioEnd ?? reach });
		const own = result.duration_sec;
		audioEnd = typeof own === "number" && Number.isFinite(own) && own > 0 ? startSec + own : null;
	}
	return {
		model: parts[0]?.result.model ?? loadedSttModelId(),
		language: parts[0]?.result.language || "en",
		text: joinCaptionWords(words.map((w) => w.text)),
		words,
		duration_sec:
			totalDurationSec ??
			(words.length > 0 ? words[words.length - 1].end : null),
	};
}

/**
 * Transcribe a logical multi-part source: transcribe each part in the browser,
 * then merge into one global-time transcript. Peak memory stays ~one part
 * (each part is fetched, transcribed, then released before the next).
 */
export async function transcribeMultiPart(
	parts: TranscribePartInput[],
	opts: {
		mediaType: "video" | "audio";
		signal?: AbortSignal;
		totalDurationSec?: number | null;
		onProgress?: (p: MultiPartProgress) => void;
		/** Fires after each part completes, with the merged-so-far transcript. */
		onPartComplete?: (mergedSoFar: TranscriptResult, partIndex: number) => void;
		/** The file's name, for the work list. */
		name?: string;
		/** Stops it from the work list (see TranscribeParams.onCancel). */
		onCancel?: () => void;
		/** Whisper's download question (see TranscribeParams.download). */
		download?: DownloadMode;
		/** See TranscribeParams.language; without it, every part is heard in the first part's language. */
		language?: string | null;
		/** See TranscribeParams.betweenChunks; between the parts too. */
		betweenChunks?: () => Promise<void>;
		/**
		 * What an earlier run saved before it stopped: the merged words of its
		 * finished parts. Those parts are not heard again when the counts are
		 * parts of this same split (lib/transcript/page-resume.ts).
		 */
		resume?: { partsDone: number; partsTotal: number; words: TranscriptWord[]; language?: string | null } | null;
	},
): Promise<TranscriptResult> {
	// One row for the whole source, which says which part it is on.
	return withTranscribeRow(opts, async (report) => {
		const done: Array<{ startSec: number; result: TranscriptResult; overlapSec?: number }> = [];
		const firstPart = resumeStartChunk({
			startChunk: opts.resume?.partsDone ?? 0,
			savedWords: opts.resume?.words.length ?? 0,
			savedTotal: opts.resume?.partsTotal ?? null,
			totalChunks: parts.length,
		});
		const before = firstPart > 0 ? (opts.resume?.words ?? []) : [];
		// The finished parts' language: the rest are heard in it, as they are
		// in a run that was never stopped.
		const heard = firstPart > 0 ? opts.resume?.language || null : null;
		const whole = (): TranscriptResult => {
			const merged = mergeTranscriptParts(done, opts.totalDurationSec, before);
			return heard ? { ...merged, language: heard } : merged;
		};
		for (let i = firstPart; i < parts.length; i++) {
			if (opts.signal?.aborted) throw makeAbortError();
			if (i > firstPart) await opts.betweenChunks?.();
			const part = parts[i];
			const result = await transcribeMediaUrlNow({
				url: part.url,
				mediaType: opts.mediaType,
				signal: opts.signal,
				download: opts.download,
				betweenChunks: opts.betweenChunks,
				language: opts.language ?? heard ?? done[0]?.result.language ?? null,
				onProgress: (inner) => {
					report(inner, { index: i, total: parts.length });
					opts.onProgress?.({ partIndex: i, partsTotal: parts.length, inner });
				},
			});
			done.push({ startSec: part.startSec, result, overlapSec: part.overlapSec });
			opts.onPartComplete?.(whole(), i);
		}
		return whole();
	});
}

// ─── STT bridge ───────────────────────────────────────────────────────────────

type SttFn = (
	blob: Blob,
	opts?: Record<string, unknown>,
) => Promise<{
	text: string;
	words?: Array<{ text?: string; word?: string; start: number; end: number }>;
	/** The language Whisper heard or was told. */
	language?: string | null;
}>;

interface SttBridgeWindow {
	__CFS_sttGenerate?: unknown;
	__CFS_aiLoaded?: () => { tts?: boolean; stt?: boolean };
	__CFS_subscribeAiProgress?: (fn: (e: SpeechProgressEvent) => void) => () => void;
}

/** Whether Whisper's files are in this browser's Cache Storage; null when it cannot be read. */
async function whisperCacheState(repo: string): Promise<boolean | null> {
	try {
		if (typeof caches === "undefined") return null;
		if (!(await caches.has(TRANSFORMERS_CACHE_NAME))) return false;
		const cache = await caches.open(TRANSFORMERS_CACHE_NAME);
		const keys = await cache.keys();
		return whisperFilesCached(
			keys.map((request) => request.url),
			repo,
		);
	} catch {
		return null;
	}
}

/** How often the load's byte count is passed on; a file's end always is. */
const LOAD_PROGRESS_EVERY_MS = 500;

async function ensureSttLoaded(
	onProgress?: (p: TranscribeProgress) => void,
	opts: { download?: DownloadMode; signal?: AbortSignal } = {},
): Promise<void> {
	const { ensureSTTLoaded } = await import("@/lib/editor/service-bridge");
	const { ensureTimestampedStt, STT_WORKER_REPO } = await import("@/lib/transcript/stt-model");
	// Whisper is a download the first time: asked here, before anything loads.
	// A no stops the transcript with a DownloadConsentError the caller words.
	const { checkSpeechDownload } = await import("@/lib/browser-ai/speech-download");
	await checkSpeechDownload("stt", { mode: opts.download, signal: opts.signal });
	if (!onProgress) {
		await ensureTimestampedStt(window as never, ensureSTTLoaded);
		return;
	}
	// The bridge script first, so the model load's progress can be read. The
	// work list always follows the progress, so this runs on every transcription:
	// it loads the script only when it is not on the page, as the branch above.
	const w = window as unknown as SttBridgeWindow;
	if (!w.__CFS_sttGenerate) await ensureSTTLoaded();
	const inMemory = w.__CFS_aiLoaded?.().stt === true;
	const cached = inMemory ? true : await whisperCacheState(STT_WORKER_REPO);
	const counter = createStageByteCounter("stt");
	const send = () => onProgress({ phase: "loading-model", modelInMemory: inMemory, cached, ...counter.totals() });
	send();
	let lastSent = 0;
	const unsubscribe =
		!inMemory && w.__CFS_subscribeAiProgress
			? w.__CFS_subscribeAiProgress((event) => {
					if (!counter.add(event)) return;
					const now = Date.now();
					if (event.status !== "done" && now - lastSent < LOAD_PROGRESS_EVERY_MS) return;
					lastSent = now;
					send();
				})
			: () => {};
	// Several hundred MB is slow to fetch again: ask the browser not to evict it.
	if (!inMemory) {
		void import("@/lib/browser-ai/cache-tools").then((m) => m.requestPersistentStorage()).catch(() => {});
	}
	try {
		await ensureTimestampedStt(window as never, ensureSTTLoaded);
	} finally {
		unsubscribe();
	}
}

function sttGenerate(blob: Blob, opts?: Record<string, unknown>) {
	const w = window as unknown as { __CFS_sttGenerate: SttFn };
	return w.__CFS_sttGenerate(blob, opts);
}

/** Run Whisper on raw Float32Array samples at 16kHz. */
async function runWhisperOnSamples(samples: Float32Array, language: string | null) {
	const wavBlob = float32ToWav(samples, SAMPLE_RATE);
	return sttGenerate(wavBlob, { word_timestamps: true, language });
}

// ─── Audio helpers ─────────────────────────────────────────────────────────────

async function decodeToSamples(
	blob: Blob,
	mediaType: "video" | "audio",
): Promise<Float32Array> {
	let audioBlob = blob;
	if (mediaType === "video") {
		const w = window as unknown as {
			FFmpegLocal?: {
				extractAudioFromVideo: (
					b: Blob,
					onProgress?: (msg: string) => void,
				) => Promise<{ ok: boolean; blob?: Blob; error?: string }>;
			};
		};
		// Strip the whole track, not a segment: extractSegment takes a duration,
		// and there is no duration to give it here.
		if (w.FFmpegLocal?.extractAudioFromVideo) {
			const result = await w.FFmpegLocal.extractAudioFromVideo(blob);
			if (result.ok && result.blob) audioBlob = result.blob;
			else
				console.warn(
					"[Transcribe] FFmpeg audio extraction failed:",
					result.error ?? "unknown",
				);
		}
	}

	const arrBuf = await audioBlob.arrayBuffer();
	const audioCtx = new (
		window.AudioContext ||
		(window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
	)();
	const decoded = await audioCtx.decodeAudioData(arrBuf);
	const offCtx = new OfflineAudioContext(
		1,
		Math.ceil(decoded.duration * SAMPLE_RATE),
		SAMPLE_RATE,
	);
	const src = offCtx.createBufferSource();
	src.buffer = decoded;
	src.connect(offCtx.destination);
	src.start(0);
	const rendered = await offCtx.startRendering();
	const samples = rendered.getChannelData(0);
	audioCtx.close().catch(() => {});
	return samples;
}

function float32ToWav(samples: Float32Array, sampleRate: number): Blob {
	const numChannels = 1;
	const bytesPerSample = 2;
	const blockAlign = numChannels * bytesPerSample;
	const byteRate = sampleRate * blockAlign;
	const dataLength = samples.length * bytesPerSample;
	const buffer = new ArrayBuffer(44 + dataLength);
	const view = new DataView(buffer);

	writeString(view, 0, "RIFF");
	view.setUint32(4, 36 + dataLength, true);
	writeString(view, 8, "WAVE");
	writeString(view, 12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, numChannels, true);
	view.setUint32(24, sampleRate, true);
	view.setUint32(28, byteRate, true);
	view.setUint16(32, blockAlign, true);
	view.setUint16(34, bytesPerSample * 8, true);
	writeString(view, 36, "data");
	view.setUint32(40, dataLength, true);

	let offset = 44;
	for (let i = 0; i < samples.length; i++, offset += 2) {
		const s = Math.max(-1, Math.min(1, samples[i]));
		view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
	}
	return new Blob([buffer], { type: "audio/wav" });
}

function writeString(view: DataView, offset: number, str: string) {
	for (let i = 0; i < str.length; i++) {
		view.setUint8(offset + i, str.charCodeAt(i));
	}
}

// ─── Overlap dedup + gap detection ──────────────────────────────────────────────

// Joining one chunk's words onto the next is lib/transcript/words.ts
// (joinTranscriptPieces): the time-only match that lived here (same word
// within 0.5 s, or one word's text inside the other's) kept a copy timed
// further off and appended it after the earlier chunk's last word, and
// matched "no" inside "not".

interface TranscriptGap {
	startSec: number;
	endSec: number;
	afterWordIdx: number;
}

/** Detect gaps where consecutive words are separated by > GAP_THRESHOLD_SEC. */
function detectTranscriptGaps(words: TranscriptWord[]): TranscriptGap[] {
	const gaps: TranscriptGap[] = [];
	if (words.length < 2) return gaps;
	for (let i = 1; i < words.length; i++) {
		const gapDuration = words[i].start - words[i - 1].end;
		if (gapDuration > GAP_THRESHOLD_SEC) {
			gaps.push({ startSec: words[i - 1].end, endSec: words[i].start, afterWordIdx: i - 1 });
		}
	}
	return gaps;
}

function makeAbortError(): Error {
	if (typeof DOMException !== "undefined") {
		return new DOMException("Transcription cancelled", "AbortError");
	}
	const e = new Error("Transcription cancelled");
	e.name = "AbortError";
	return e;
}
