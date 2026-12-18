/**
 * The Clip Spec: a clip's structured, timed rules (beats, hook subjects, brand
 * terms and spellings, banned lines, caption style). The brand clip board
 * (lib/ai-director/brand-clip-board.ts) builds one per clip; the beat board
 * (lib/ai-director/beat-board.ts) plans against it. Pure: no I/O.
 */

export const CLIP_SPEC_VERSION = 1;

export type ClipBeatRequires = {
	visualAny?: string[];
	spokenAny?: string[];
	onScreenAny?: string[];
	subjectsAny?: string[];
};

export interface ClipBeat {
	id: string;
	label: string;
	startSec: number;
	/** Null runs to the end of the clip. */
	endSec: number | null;
	requires: ClipBeatRequires;
	avoid?: string[];
	note?: string;
}

export type ClipSourcePolicy = "approved_only" | "any";
export type ClipSourceKind = "youtube_list" | "drive_folder" | "url";

export interface ClipApprovedSource {
	kind: ClipSourceKind;
	url: string;
	label?: string;
}

export type ClipCaptionStyle = "kinetic" | "karaoke" | "minimal" | "none";

export interface ClipStyle {
	captions: ClipCaptionStyle;
	soundEffects: boolean;
	jumpCuts: boolean;
	rawUploadAllowed: boolean;
}

export interface ClipAttribution {
	platform: string;
	mode: "tag" | "url";
	text: string;
}

export interface ClipSpec {
	version: number;
	beats: ClipBeat[];
	hookSubjects: string[];
	brandTerms: string[];
	brandSpellings: Array<{ from: string; to: string }>;
	sources: { policy: ClipSourcePolicy; approved: ClipApprovedSource[] };
	style: ClipStyle;
	banned: { topics: string[]; phrases: string[]; visual: string[] };
	attribution: ClipAttribution[];
	affiliate?: { url: string; required: boolean; placement: Array<"video" | "bio" | "caption"> };
	sound?: { required: boolean; soundIds: string[]; url?: string };
	rejectionReasons: string[];
}

export function emptyClipSpec(): ClipSpec {
	return {
		version: CLIP_SPEC_VERSION,
		beats: [],
		hookSubjects: [],
		brandTerms: [],
		brandSpellings: [],
		sources: { policy: "any", approved: [] },
		style: { captions: "karaoke", soundEffects: false, jumpCuts: true, rawUploadAllowed: false },
		banned: { topics: [], phrases: [], visual: [] },
		attribution: [],
		rejectionReasons: [],
	};
}

// ─── Reading a spec ──────────────────────────────────────────────────────────

export function clock(sec: number): string {
	return Number.isInteger(sec) ? `${sec}s` : `${sec.toFixed(1)}s`;
}

/** Brand spellings applied to a line before it is spoken, burned, or posted. Longest first. */
export function applyBrandSpellings(text: string, spec: ClipSpec | null | undefined): string {
	if (!spec || spec.brandSpellings.length === 0) return text;
	let out = text;
	for (const { from, to } of [...spec.brandSpellings].sort((a, b) => b.from.length - a.from.length)) {
		out = out.replace(new RegExp(`\\b${from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"), to);
	}
	return out;
}
