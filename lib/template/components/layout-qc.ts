/**
 * A layout check over compiled scenes, before anything renders: text that
 * wraps past its zone or comes out too small, text sitting where the karaoke
 * captions burn, two text blocks on screen at once in the same place, and
 * text with too little contrast against its plate. Pure; no model.
 */

import { dimensionsForRatio } from "@/lib/mcp/video-format";
import { CAPTION_BAND_TOP, isPortraitRatio } from "./catalog";
import { LINE_HEIGHT, textWrapper } from "./fit-text";
import { SAFE_INSET_PORTRAIT } from "./motion";
import type { CompiledClip, CompiledScene, ComponentRatio, ZoneRect } from "./types";

export type LayoutIssueKind =
	| "off-canvas"
	| "overflow"
	| "small-text"
	| "caption-band"
	| "overlap"
	| "contrast"
	/** A graphic on a vertical canvas rests outside the centre ~80 % a phone shows uncovered. */
	| "off-safe-area";

export interface LayoutIssue {
	/** Zero-based scene index. */
	scene: number;
	kind: LayoutIssueKind;
	slot: string;
	message: string;
}

export interface LayoutQcOptions {
	/** The canvas, when it is not the ratio's own 1080p size. */
	canvasWidth?: number;
	canvasHeight?: number;
	/** Per scene: whether burned captions take the bottom band. */
	captionBand?: boolean[];
	/** The canvas ratio (9:16 when not given); the safe-area check runs on 9:16 and 4:5 only. */
	ratio?: ComponentRatio | string;
}

/** Smallest readable face, as a fraction of the canvas height (27 px at 1920). */
export const MIN_TEXT_FRACTION = 0.014;
/** WCAG large-text floor. */
export const MIN_CONTRAST = 3;

export function hexLuminance(hex: string): number {
	const raw = hex.trim().replace("#", "");
	const full =
		raw.length === 3
			? raw
					.split("")
					.map((c) => c + c)
					.join("")
			: raw;
	if (full.length < 6 || !/^[0-9a-fA-F]{6}/.test(full)) return 0;
	const r = Number.parseInt(full.slice(0, 2), 16) / 255;
	const g = Number.parseInt(full.slice(2, 4), 16) / 255;
	const b = Number.parseInt(full.slice(4, 6), 16) / 255;
	const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(a: string, b: string): number {
	const la = hexLuminance(a);
	const lb = hexLuminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function intersects(a: ZoneRect, b: ZoneRect): boolean {
	const eps = 0.005;
	return a.x < b.x + b.w - eps && b.x < a.x + a.w - eps && a.y < b.y + b.h - eps && b.y < a.y + a.h - eps;
}

function concurrent(a: CompiledClip, b: CompiledClip): boolean {
	return a.start < b.start + b.duration - 0.05 && b.start < a.start + a.duration - 0.05;
}

/** Wrapped block height for a text clip, in canvas pixels, the way fit-text estimates it. */
function blockHeightPx(clip: CompiledClip, canvasWidth: number): number {
	const fontSize = clip.fontSize ?? 0;
	if (!fontSize) return 0;
	return textWrapper(clip.text ?? "")(fontSize, Math.max(80, clip.zone.w * canvasWidth)).lines * fontSize * LINE_HEIGHT;
}

export function layoutQc(scenes: CompiledScene[], opts: LayoutQcOptions = {}): LayoutIssue[] {
	const dims = dimensionsForRatio(opts.ratio ?? "9:16", "1080p");
	const canvasWidth = opts.canvasWidth ?? dims.width;
	const canvasHeight = opts.canvasHeight ?? dims.height;
	const portrait = opts.ratio != null && isPortraitRatio(opts.ratio as ComponentRatio);
	const issues: LayoutIssue[] = [];
	scenes.forEach((scene, index) => {
		if (portrait) {
			for (const clip of scene.clips) {
				if (!clip.graphicKind || clip.kind === "sound") continue;
				const z = clip.zone;
				// A full-width plate, particle field or split half fills the frame on purpose.
				if (z.w >= 0.98) continue;
				if (z.x < SAFE_INSET_PORTRAIT - 0.005 || z.x + z.w > 1 - SAFE_INSET_PORTRAIT + 0.005) {
					issues.push({ scene: index, kind: "off-safe-area", slot: clip.slotKey, message: `${clip.slotKey} (${clip.graphicKind}) sits outside the phone safe area` });
				}
			}
		}
		const texts = scene.clips.filter((c) => c.kind === "text" && (c.text ?? "").trim());
		const hasBackdrop = scene.clips.some((c) => c.slotKey === "BACKDROP");
		const band = opts.captionBand?.[index] === true;
		for (const clip of texts) {
			const z = clip.zone;
			if (z.x < -0.005 || z.y < -0.005 || z.x + z.w > 1.005 || z.y + z.h > 1.005) {
				issues.push({ scene: index, kind: "off-canvas", slot: clip.slotKey, message: `${clip.slotKey} runs off the frame` });
			}
			const block = blockHeightPx(clip, canvasWidth);
			if (block > z.h * canvasHeight * 1.05) {
				issues.push({ scene: index, kind: "overflow", slot: clip.slotKey, message: `${clip.slotKey} wraps past its box` });
			}
			if ((clip.fontSize ?? 0) > 0 && (clip.fontSize ?? 0) < MIN_TEXT_FRACTION * canvasHeight) {
				issues.push({ scene: index, kind: "small-text", slot: clip.slotKey, message: `${clip.slotKey} is too small to read on a phone` });
			}
			if (band && z.y + z.h > CAPTION_BAND_TOP + 0.01) {
				issues.push({ scene: index, kind: "caption-band", slot: clip.slotKey, message: `${clip.slotKey} sits where the captions burn` });
			}
			if (!hasBackdrop && clip.textColor && scene.background) {
				const ratio = contrastRatio(clip.textColor, scene.background);
				if (ratio < MIN_CONTRAST) {
					issues.push({ scene: index, kind: "contrast", slot: clip.slotKey, message: `${clip.slotKey} has low contrast on the plate (${ratio.toFixed(1)}:1)` });
				}
			}
		}
		for (let i = 0; i < texts.length; i++) {
			for (let j = i + 1; j < texts.length; j++) {
				const a = texts[i];
				const b = texts[j];
				if (a.shareTrack && a.shareTrack === b.shareTrack) continue;
				if (concurrent(a, b) && intersects(a.zone, b.zone)) {
					issues.push({ scene: index, kind: "overlap", slot: a.slotKey, message: `${a.slotKey} and ${b.slotKey} overlap on screen` });
				}
			}
		}
	});
	return issues;
}

/** One short line for the Director: "Slide 2: BODY wraps past its box; Slide 4: …". Empty when clean. */
export function describeLayoutIssues(issues: LayoutIssue[], limit = 4): string {
	if (issues.length === 0) return "";
	const parts = issues.slice(0, limit).map((i) => `Slide ${i.scene + 1}: ${i.message}`);
	const more = issues.length > limit ? ` and ${issues.length - limit} more` : "";
	return `Layout check: ${parts.join("; ")}${more}.`;
}
