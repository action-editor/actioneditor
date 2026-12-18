/**
 * liked-clips.ts — Aggregate the "liked" clips for a pipeline from its selected
 * source files' cached clip analysis.
 *
 * Liked clips are `liked === true` segments stored inside each source file's
 * `external_media_transcripts.clip_analysis_json`. This helper flattens them
 * across the pipeline's selected files while preserving per-file provenance
 * (provider / fileId / url / name) so each clip can later be resolved back to a
 * playable source video and trimmed to its window.
 */

import { type ClipSpan, normalizeClipSpans, spansKey } from "./clip-spans";
import type { SourcePart } from "./source-parts";

/** Minimal shape of a pipeline source file (subset of SelectedFile). */
export interface LikedClipSourceFile {
	fileId: string;
	provider: string;
	name: string;
	url?: string;
	contentType?: string;
	sourceId?: string;
	/** When set, this is a logical multi-part source (see source-parts.ts). */
	parts?: SourcePart[];
}

/** A liked clip flattened for the Generate tab, with its source provenance. */
export interface LikedClip {
	/** Stable id: provider:fileId:startMs-endMs, plus a suffix for a joined clip's stretches. */
	id: string;
	provider: string;
	providerFileId: string;
	/** Playable source video URL (may be a temporary URL for some providers). */
	sourceUrl?: string;
	sourceName: string;
	sourceId?: string;
	startSec: number;
	endSec: number;
	title: string;
	text?: string;
	suggestedPlatform?: string;
	/** Persisted word-level edits (precise STT timestamps), when present. */
	editedWords?: Array<{ text: string; start: number; end: number; deleted?: boolean }>;
	/**
	 * Parts manifest of the logical source (global seconds), when this clip's
	 * source was split. Generation maps the clip's global window onto the part
	 * that contains it via resolveWindowToPart(). Absent for single-file sources.
	 */
	parts?: SourcePart[];
	/** A joined clip's stretches in play order (clip-spans.ts); startSec/endSec are its body. */
	spans?: ClipSpan[];
}

/** Loosely-typed clip-analysis segment (as stored in clip_analysis_json). */
interface RawClipSegment {
	start_sec?: number;
	end_sec?: number;
	title?: string;
	text?: string;
	suggested_platform?: string;
	liked?: boolean;
	editedWords?: Array<{ text: string; start: number; end: number; deleted?: boolean }>;
	isFullVideo?: boolean;
	spans?: unknown;
}

/**
 * The id a clip idea has as a liked clip: its file and stretch, plus its
 * joined stretches when it has them. Swapping one of those gives a new id.
 */
export function ideaClipId(provider: string, fileId: string, idea: { start_sec?: unknown; end_sec?: unknown; spans?: unknown }): string {
	const startSec = typeof idea.start_sec === "number" ? idea.start_sec : 0;
	const endSec = typeof idea.end_sec === "number" ? idea.end_sec : 0;
	const spans = normalizeClipSpans(idea.spans);
	return `${provider}:${fileId}:${Math.round(startSec * 1000)}-${Math.round(endSec * 1000)}${spans ? `:j${spansKey(spans)}` : ""}`;
}

/**
 * Flatten the liked clips across a pipeline's selected files. `clipsByFileId`
 * maps a source file id to its cached clip-analysis segment array (as loaded by
 * the drawer's eager transcript/clip-analysis fetch).
 */
export function collectLikedClips(
	files: LikedClipSourceFile[],
	clipsByFileId: Record<string, unknown[] | undefined>,
): LikedClip[] {
	const out: LikedClip[] = [];
	const seen = new Set<string>();
	for (const file of files) {
		if (!file.fileId) continue;
		if (String(file.contentType ?? "").startsWith("text/")) continue;
		const segments = clipsByFileId[file.fileId];
		if (!Array.isArray(segments)) continue;
		for (const raw of segments as RawClipSegment[]) {
			if (!raw || raw.liked !== true) continue;
			const startSec = typeof raw.start_sec === "number" ? raw.start_sec : 0;
			const endSec = typeof raw.end_sec === "number" ? raw.end_sec : 0;
			if (endSec <= startSec && !raw.isFullVideo) continue;
			const spans = normalizeClipSpans(raw.spans);
			const id = ideaClipId(file.provider, file.fileId, raw);
			if (seen.has(id)) continue;
			seen.add(id);
			out.push({
				id,
				provider: file.provider,
				providerFileId: file.fileId,
				sourceUrl: file.url,
				sourceName: file.name,
				sourceId: file.sourceId,
				parts: file.parts,
				startSec,
				endSec,
				title:
					(raw.title && raw.title.trim()) ||
					`${file.name} — ${formatTime(startSec)}`,
				text: raw.text,
				suggestedPlatform: raw.suggested_platform,
				editedWords: raw.editedWords,
				...(spans ? { spans } : {}),
			});
		}
	}
	return out;
}

/** Format seconds as m:ss for a compact clip label. */
export function formatTime(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	const rem = s % 60;
	return `${m}:${rem.toString().padStart(2, "0")}`;
}

/** One-line transcript for a table cell or palette row. */
export function clipIdeaExcerpt(text: string | undefined, max = 88): string {
	const t = (text ?? "").replace(/\s+/g, " ").trim();
	if (!t) return "";
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * Playable URL for a clip idea. Ideas often have none of their own — they are
 * a window on a parent file, and only a stored URL plays here.
 */
export async function resolveLikedClipSourceUrl(clip: {
	sourceUrl?: string;
	provider?: string;
	providerFileId?: string;
	sourceId?: string;
}): Promise<string | undefined> {
	const direct = clip.sourceUrl?.trim();
	return direct || undefined;
}
