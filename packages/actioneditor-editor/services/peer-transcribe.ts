/**
 * Transcribe a source on one of the person's own machines: their desktop app
 * or their Hugging Face Space (lib/transcript/machine-pick.ts). This browser
 * reads the file, takes its sound out when it can (much less to send), and
 * sends that straight to the machine; nothing passes through a server of ours
 * (services/peer-captions.ts). The machine hears it and the words come back.
 *
 * The person named this machine, so a failure is said as one: no other place
 * takes the work over.
 */

import { withTrackedWork } from "@/lib/browser-ai/work-gate";
import type { LinkedSpace } from "@/lib/node-link/browser-spaces";
import { mergeTranscriptParts, type TranscribePartInput, type TranscriptResult } from "@/lib/transcript/browser";
import { captionWordsOnSpace, type PeerCaptionsProgress, type PeerWord } from "./peer-captions";

/** Above this a video goes whole: taking its sound out would hold all of it in memory. */
const EXTRACT_MAX_BYTES = 1_200_000_000;

export interface MachineTranscribeProgress {
	phase: "fetching" | "extracting" | PeerCaptionsProgress["phase"];
	/** 0-based, with the number of parts (1 for a source that is not split). */
	part: number;
	parts: number;
}

interface MachineTranscribeDeps {
	fetchBlob?: (url: string, signal?: AbortSignal) => Promise<Blob>;
	extractAudio?: (video: Blob) => Promise<Blob | null>;
	hear?: typeof captionWordsOnSpace;
}

async function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
	const res = await fetch(url, { signal });
	if (!res.ok) throw new Error(`The file could not be read (HTTP ${res.status}).`);
	return res.blob();
}

/** The video's sound alone, or null when this browser cannot take it out (the video is sent then). */
async function extractAudio(video: Blob): Promise<Blob | null> {
	try {
		const { ensureFFmpegLoaded } = await import("@/lib/editor/service-bridge");
		await ensureFFmpegLoaded();
	} catch {
		return null;
	}
	const ffmpeg = (
		window as unknown as {
			FFmpegLocal?: { extractAudioFromVideo?: (b: Blob) => Promise<{ ok: boolean; blob?: Blob }> };
		}
	).FFmpegLocal;
	if (!ffmpeg?.extractAudioFromVideo) return null;
	try {
		const out = await ffmpeg.extractAudioFromVideo(video);
		return out.ok && out.blob && out.blob.size > 0 ? out.blob : null;
	} catch (err) {
		console.warn("[transcribe] could not take the sound out; sending the video:", err);
		return null;
	}
}

function typed(blob: Blob, mediaType: "video" | "audio"): Blob {
	return blob.type.startsWith(`${mediaType}/`) ? blob : new Blob([blob], { type: mediaType === "audio" ? "audio/mpeg" : "video/mp4" });
}

export async function transcribeOnMachine(
	opts: {
		space: LinkedSpace;
		url: string;
		mediaType: "video" | "audio";
		/** A split source: every part is heard, then merged on the source's own clock. */
		parts?: TranscribePartInput[] | null;
		totalDurationSec?: number | null;
		name?: string;
		signal?: AbortSignal;
		onCancel?: () => void;
		onProgress?: (p: MachineTranscribeProgress) => void;
	},
	deps: MachineTranscribeDeps = {},
): Promise<TranscriptResult> {
	const { space, mediaType, signal } = opts;
	const read = deps.fetchBlob ?? fetchBlob;
	const extract = deps.extractAudio ?? extractAudio;
	const hear = deps.hear ?? captionWordsOnSpace;
	const list: TranscribePartInput[] = opts.parts && opts.parts.length > 1 ? opts.parts : [{ url: opts.url, startSec: 0 }];

	return withTrackedWork("stt", { label: "Transcribing", detail: opts.name ?? null, joins: true, onCancel: opts.onCancel }, async (work) => {
		const done: Array<{ startSec: number; result: TranscriptResult; overlapSec?: number }> = [];
		for (const [part, source] of list.entries()) {
			const report = (phase: MachineTranscribeProgress["phase"]) => opts.onProgress?.({ phase, part, parts: list.length });
			signal?.throwIfAborted();
			report("fetching");
			const media = await read(source.url, signal);
			signal?.throwIfAborted();
			let blob = typed(media, mediaType);
			if (mediaType === "video" && media.size <= EXTRACT_MAX_BYTES) {
				report("extracting");
				const sound = await extract(media);
				if (sound) blob = typed(sound, "audio");
			}
			signal?.throwIfAborted();
			const words: PeerWord[] = await hear({
				space,
				blob,
				name: opts.name,
				signal,
				onProgress: (p) => {
					work.update({ detail: p.message, pct: Math.round(((part + p.progress / 100) / list.length) * 100) });
					report(p.phase);
				},
			});
			done.push({
				startSec: source.startSec,
				overlapSec: source.overlapSec,
				// The machine's captions do not name the language or the model they used.
				result: { model: "whisper", language: "en", text: "", words, duration_sec: null },
			});
		}
		const merged = mergeTranscriptParts(done, opts.totalDurationSec);
		if (merged.words.length === 0) throw new Error("No words were heard.");
		return merged;
	});
}
