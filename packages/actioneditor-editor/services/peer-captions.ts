/**
 * Captions heard on the person's own Space when this device cannot run the
 * speech model. The clip's file goes straight to the Space, signed
 * with this browser's key; nothing passes through a server of ours. On the
 * Space, in its own editor tab:
 *   editor_begin               a fresh project, so nothing of the last job is heard
 *   editor_add_media           the file at 0, its own length
 *   editor_captions_from_audio Whisper, in the Space's tab
 *   editor_captions_io list    the cues with their words (words: true)
 * The words come back in file seconds (the clip sits at 0, untrimmed), and the
 * caller places them on its own clip exactly as it places its own words.
 */

import { blobArg } from "@/lib/node-link/blob-args";
import { type LinkedSpace, noteSpaceJobTime, spaceClient, wakeSpace, workPlan } from "@/lib/node-link/browser-spaces";
import type { RunStep } from "@/lib/node-link/router";
import { sha256OfBlob } from "@/lib/node-link/sha256";
import { runSpaceJob, spaceToolValue } from "./space-render";

export interface PeerWord {
	text: string;
	start: number;
	end: number;
}

export interface PeerCaptionsProgress {
	phase: "waking" | "sending" | "transcribing";
	message: string;
	progress: number;
}

export type CaptionsStep = RunStep & { space?: LinkedSpace };

/**
 * Where captions are heard, in the person's order (AI Models → Where work
 * runs → Captions): this device, their Spaces, our cloud. This device is
 * counted as able: whether its speech model loads is learnt by trying.
 */
export function captionsPlan(cloud: boolean): CaptionsStep[] {
	const today: CaptionsStep[] = [{ place: "device" }, ...(cloud ? [{ place: "cloud" } as const] : [])];
	if (typeof window === "undefined" || typeof localStorage === "undefined") return today;
	try {
		return workPlan("captions", { deviceCan: true, cloud });
	} catch {
		return today;
	}
}

/** Every word of the cues, in time order, each once. */
export function wordsFromCues(cues: unknown): PeerWord[] {
	if (!Array.isArray(cues)) return [];
	const out: PeerWord[] = [];
	const seen = new Set<string>();
	for (const cue of cues) {
		const words = (cue as { words?: unknown })?.words;
		if (!Array.isArray(words)) continue;
		for (const w of words) {
			const text = typeof w?.text === "string" ? w.text.trim() : "";
			const start = Number(w?.start);
			const end = Number(w?.end);
			if (!text || !Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
			const key = `${text}|${start}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ text, start, end });
		}
	}
	return out.sort((a, b) => a.start - b.start);
}

export async function captionWordsOnSpace(opts: {
	space: LinkedSpace;
	blob: Blob;
	name?: string;
	onProgress?: (p: PeerCaptionsProgress) => void;
	signal?: AbortSignal;
}): Promise<PeerWord[]> {
	const { space, blob, signal } = opts;
	const label = space.name || "your Space";
	const report = (phase: PeerCaptionsProgress["phase"], progress: number, message: string) =>
		opts.onProgress?.({ phase, progress: Math.round(Math.max(0, Math.min(100, progress))), message });
	const started = Date.now();

	report("waking", 10, `Waking ${label}…`);
	await wakeSpace(space, { signal, onWaiting: (why) => report("waking", 12, `${label}: ${why}`) });
	const client = await spaceClient(space);

	report("sending", 15, `Sending the clip to ${label}…`);
	const sha = await sha256OfBlob(blob, { signal });
	await client.pushBlob(sha, blob.size, async (start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer()), {
		signal,
		onProgress: (done) => report("sending", 15 + (done / Math.max(1, blob.size)) * 20, `Sending the clip to ${label}…`),
	});

	const quiet = () => {};
	await runSpaceJob(client, "editor_begin", { name: opts.name || "Captions", ratio: "16:9", resolution: "720p" }, quiet, signal);
	const kind = blob.type.startsWith("audio/") ? "audio" : "video";
	const added = await runSpaceJob(client, "editor_add_media", { kind, src: blobArg(sha), start: 0 }, quiet, signal);
	const clipId = String(spaceToolValue(added).clipId ?? "");
	if (!clipId) throw new Error(`The clip did not land on ${label}'s timeline.`);

	report("transcribing", 40, `${label} · Listening (the speech model loads the first time)…`);
	await runSpaceJob(
		client,
		"editor_captions_from_audio",
		{ clipId },
		(v) => report("transcribing", 40 + (v.progress ?? 0) * 0.5, v.message ? `${label} · ${v.message}` : `${label} · Listening…`),
		signal,
	);
	const listed = await runSpaceJob(client, "editor_captions_io", { op: "list", words: true }, quiet, signal);
	const words = wordsFromCues(spaceToolValue(listed).cues);
	if (words.length) noteSpaceJobTime(space.url, "captions", Date.now() - started);
	return words;
}
