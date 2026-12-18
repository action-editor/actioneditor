/**
 * narration-pairing.ts — Pure (Node-safe) helpers for pairing a narration clip
 * with the caption clip(s) that should adopt its word timings. Extracted from
 * `narration-sync.ts` so the pairing/rebasing logic is unit-testable without the
 * browser-only TTS/upload dependencies.
 */

import { readCaptionMeta, writeCaptionMeta, type CaptionWord } from "@/lib/caption/srt";
import { resolveClipTimings } from "@/lib/template/smart-timing";

/** Minimum token-overlap similarity to pair a caption with a narration. */
export const PAIR_SIMILARITY_THRESHOLD = 0.25;

export interface PairingAsset {
	type?: string;
	text?: string;
	words?: unknown;
	[key: string]: unknown;
}

export interface PairingClip {
	start?: unknown;
	length?: unknown;
	asset?: PairingAsset;
}

export interface CaptionClipRef {
	trackIndex: number;
	clipIndex: number;
	start: number;
	length: number;
	text: string;
}

export function num(val: unknown, dflt = 0): number {
	if (typeof val === "number" && Number.isFinite(val)) return val;
	if (typeof val === "string") {
		const n = Number(val);
		if (Number.isFinite(n)) return n;
	}
	return dflt;
}

function normalizeTokens(s: string): string[] {
	return String(s || "")
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.split(/\s+/)
		.filter(Boolean);
}

/** Jaccard token overlap between two strings (0..1). */
export function textSimilarity(a: string, b: string): number {
	const sa = new Set(normalizeTokens(a));
	const sb = new Set(normalizeTokens(b));
	if (sa.size === 0 || sb.size === 0) return 0;
	let inter = 0;
	for (const t of sa) if (sb.has(t)) inter += 1;
	return inter / (sa.size + sb.size - inter);
}

function getTracks(edit: Record<string, unknown>): Array<{ clips?: PairingClip[] }> {
	const timeline = edit?.timeline as { tracks?: unknown } | undefined;
	return timeline && Array.isArray(timeline.tracks) ? (timeline.tracks as Array<{ clips?: PairingClip[] }>) : [];
}

/** Reconstruct a caption clip's text from merge words or asset text. */
function captionText(edit: Record<string, unknown>, ti: number, ci: number, asset: PairingAsset): string {
	if (typeof asset.text === "string" && asset.text.trim()) return asset.text;
	const meta = readCaptionMeta(edit, ti, ci);
	if (Array.isArray(meta?.words) && meta!.words!.length > 0) {
		return (meta!.words as CaptionWord[]).map((w) => w.text).join(" ");
	}
	if (Array.isArray(asset.words)) {
		return (asset.words as CaptionWord[]).map((w) => w.text).join(" ");
	}
	return "";
}

/** Collect every caption / rich-caption clip with its time window + text. */
export function collectCaptionClips(edit: Record<string, unknown>): CaptionClipRef[] {
	const out: CaptionClipRef[] = [];
	const tracks = getTracks(edit);
	// `"auto"` / `"end"` timing in seconds (lib/template/smart-timing.ts).
	const timings = resolveClipTimings(tracks as Parameters<typeof resolveClipTimings>[0]);
	for (let ti = 0; ti < tracks.length; ti++) {
		const clips = Array.isArray(tracks[ti]?.clips) ? (tracks[ti].clips as PairingClip[]) : [];
		for (let ci = 0; ci < clips.length; ci++) {
			const asset = clips[ci]?.asset;
			const type = typeof asset?.type === "string" ? asset.type.toLowerCase() : "";
			if (!asset || (type !== "caption" && type !== "rich-caption")) continue;
			const timing = timings[ti]?.[ci];
			out.push({
				trackIndex: ti,
				clipIndex: ci,
				start: timing?.start ?? num(clips[ci].start),
				// An `"auto"` caption spans its source: 0 lets the narration's own length stand in.
				length: clips[ci].length === "auto" ? 0 : (timing?.length ?? num(clips[ci].length, 0)),
				text: captionText(edit, ti, ci, asset),
			});
		}
	}
	return out;
}

/**
 * Push narration word timings into the caption clips that overlap the narration
 * window. Each caption receives the words whose absolute midpoint falls inside
 * its [start, start+length] window, rebased to caption-relative time. Clears the
 * caption's `srtHash` so the SRT step regenerates, and its saved subtitles
 * (`cues`, which counted the old words), so the open groups the new words
 * itself. Mutates `edit.merge`.
 */
export function syncCaptionsToNarration(
	edit: Record<string, unknown>,
	narrationStart: number,
	narrationLength: number,
	narrationText: string,
	words: CaptionWord[],
	captionClips: CaptionClipRef[],
): void {
	if (words.length === 0 || captionClips.length === 0) return;
	const nEnd = narrationStart + narrationLength;

	const overlapping = captionClips.filter((c) => {
		const cEnd = c.start + (c.length || narrationLength);
		return c.start < nEnd && cEnd > narrationStart;
	});
	if (overlapping.length === 0) return;
	const candidates =
		overlapping.length === 1
			? overlapping
			: overlapping.filter((c) => textSimilarity(c.text, narrationText) >= PAIR_SIMILARITY_THRESHOLD);
	const targets = candidates.length > 0 ? candidates : overlapping;

	for (const cap of targets) {
		const capStart = cap.start;
		const capEnd = cap.start + (cap.length || narrationLength);
		const assigned: CaptionWord[] = [];
		for (const w of words) {
			const absStart = narrationStart + w.start;
			const absEnd = narrationStart + w.end;
			const mid = (absStart + absEnd) / 2;
			if (targets.length === 1 || (mid >= capStart && mid < capEnd)) {
				assigned.push({ text: w.text, start: absStart - capStart, end: absEnd - capStart });
			}
		}
		if (assigned.length === 0) continue;
		const existing = readCaptionMeta(edit, cap.trackIndex, cap.clipIndex) ?? {};
		writeCaptionMeta(edit as { merge?: Array<{ find: string; replace: unknown }> }, cap.trackIndex, cap.clipIndex, {
			...existing,
			words: assigned,
			cues: undefined,
			srtHash: undefined,
		});
	}
}
