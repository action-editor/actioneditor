/**
 * reflow-text-clips.ts — Shared vertical anti-overlap reflow for live text clips.
 *
 * Both the editor host (opening a saved template) and the headless render path
 * (`reconstruct-template-graphics.ts`, used by regenerate/generate_run) need to
 * nudge stacked text clips apart when resolved merge-field text is taller than
 * the original placeholder. Previously each had its OWN copy of this math and
 * they DISAGREED — the editor host is center-anchored (matching the renderer,
 * which centers a text block on `position.y`) while the render path treated
 * `position.y` as a top edge — so the same template rendered at a different
 * vertical position than the editor showed.
 *
 * Worse, both copies stacked EVERY relative text clip together regardless of
 * whether the clips are ever on screen at the same time. A slideshow of
 * sequential, full-screen-centered text clips (each at a different `start`) was
 * therefore stacked as if simultaneous, pushing later slides progressively down
 * the frame in the rendered video even though the editor (which does not reflow
 * during live authoring) showed each one centered.
 *
 * This single implementation fixes both: it only reflows clips that actually
 * OVERLAP IN TIME, and it uses the center-anchored math that matches the text
 * renderer. Clips are mutated in place (`transform.position.y`).
 */

import { canvasFont } from "@actioneditor/core/text/font-aliases";

export interface ReflowTextClip {
	id?: string;
	text?: string;
	/** Timeline start (seconds). Missing → treated as starting at 0. */
	startTime?: number;
	/** Clip duration (seconds). Missing/0 → treated as always on screen. */
	duration?: number;
	style: {
		fontSize?: number;
		lineHeight?: number;
		fontWeight?: string | number;
		fontStyle?: string;
		fontFamily?: string;
		maxWidth?: number;
	};
	transform: {
		position: { x: number; y: number };
		scale?: { x: number; y: number };
	};
}

type MeasureCtx =
	| CanvasRenderingContext2D
	| OffscreenCanvasRenderingContext2D
	| null
	| undefined;

/** Estimate the rendered line count, honoring explicit `\n` AND width wrapping. */
function estimateLineCount(clip: ReflowTextClip, measureCtx: MeasureCtx): number {
	const text = clip.text ?? "";
	if (!text) return 1;
	const explicitLines = text.split("\n");
	const maxW = clip.style.maxWidth;
	if (!measureCtx || !maxW) {
		return Math.max(1, explicitLines.length);
	}
	const fontSize = clip.style.fontSize || 48;
	const weight =
		clip.style.fontWeight === "bold" ||
		(typeof clip.style.fontWeight === "number" && clip.style.fontWeight >= 700)
			? "bold"
			: "normal";
	// The renderer's font (title-engine.ts applyTextStyle): a face that did not
	// load is measured as the sans-serif it will be drawn in, not a serif, and a
	// ShotStack name as its Google family at its own weight (font-aliases.ts).
	measureCtx.font = canvasFont(clip.style.fontFamily || "Inter", weight, clip.style.fontStyle || "normal", fontSize);

	let total = 0;
	for (const segment of explicitLines) {
		const words = segment.split(/\s+/).filter(Boolean);
		if (words.length === 0) {
			total += 1;
			continue;
		}
		let currentLine = "";
		let count = 1;
		for (const word of words) {
			const test = currentLine ? `${currentLine} ${word}` : word;
			if (measureCtx.measureText(test).width > maxW && currentLine) {
				count++;
				currentLine = word;
			} else {
				currentLine = test;
			}
		}
		total += count;
	}
	return Math.max(1, total);
}

/** Timeline end of a clip; a missing/zero duration means "always on screen". */
function clipEnd(clip: ReflowTextClip): number {
	const start = clip.startTime ?? 0;
	const dur = clip.duration ?? 0;
	return dur > 0 ? start + dur : Number.POSITIVE_INFINITY;
}

/**
 * Partition clips into clusters that overlap in time (transitively). Two clips
 * are in the same cluster when their [start, end) intervals intersect; clips in
 * different clusters never share the screen and so must NOT be stacked against
 * each other.
 */
function groupByTimeOverlap<T extends ReflowTextClip>(clips: T[]): T[][] {
	const byStart = [...clips].sort(
		(a, b) => (a.startTime ?? 0) - (b.startTime ?? 0),
	);
	const clusters: T[][] = [];
	let current: T[] = [];
	let clusterEnd = Number.NEGATIVE_INFINITY;
	for (const clip of byStart) {
		const start = clip.startTime ?? 0;
		if (current.length === 0 || start < clusterEnd) {
			current.push(clip);
			clusterEnd = Math.max(clusterEnd, clipEnd(clip));
		} else {
			clusters.push(current);
			current = [clip];
			clusterEnd = clipEnd(clip);
		}
	}
	if (current.length > 0) clusters.push(current);
	return clusters;
}

/**
 * Reflow text clips vertically to prevent overlap, in place.
 *
 * Only clips that overlap in time are stacked against each other (sequential
 * slides are left exactly where they were authored). Within a time cluster,
 * clips are sorted top→bottom by their center `position.y` and pushed DOWN only
 * as needed so their measured blocks don't overlap — matching the center-anchored
 * geometry the text renderer uses.
 *
 * @param clips        Relative-positioned text clips (absolute clips excluded by caller).
 * @param canvasHeight Project/output height in px (for normalized spacing).
 * @param measureCtx   Optional 2D context for width-based line-wrap estimation.
 * @param opts         `onlyClustersWith` limits the reflow to clusters holding such a clip.
 */
export function reflowTextClipsToAvoidOverlap<T extends ReflowTextClip>(
	clips: T[],
	canvasHeight: number,
	measureCtx?: MeasureCtx,
	opts?: {
		/**
		 * Reflow a time cluster only when one of its clips passes. The loaders pass
		 * "this clip's text comes from a merge field": text the author typed and
		 * placed by hand was pushed down on every open, though the session that
		 * saved it never moved it.
		 */
		onlyClustersWith?: (clip: T) => boolean;
	},
): void {
	if (clips.length < 2) return;
	const ch = canvasHeight || 1080;

	for (const cluster of groupByTimeOverlap(clips)) {
		if (cluster.length < 2) continue;
		if (opts?.onlyClustersWith && !cluster.some(opts.onlyClustersWith)) continue;
		const sorted = [...cluster].sort(
			(a, b) => a.transform.position.y - b.transform.position.y,
		);

		let prevBottom = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < sorted.length; i++) {
			const clip = sorted[i];
			const fontSize = clip.style.fontSize || 48;
			const lineHeight = (clip.style.lineHeight || 1.2) * fontSize;
			const scale = clip.transform.scale?.x || 1;
			const lineCount = estimateLineCount(clip, measureCtx);

			// Center-anchored: position.y is the block's vertical CENTER.
			const halfHeight = (lineCount * lineHeight * scale) / (2 * ch);
			const gap = (lineHeight * 0.3 * scale) / ch;

			let centerY = clip.transform.position.y;
			// Never past the bottom edge: a stack too tall for the frame overlaps at
			// the bottom rather than leaving it. Five lines on one slide put the last
			// two below y = 1, where nothing shows them and no handle reaches them.
			// A clip the author already placed lower than that stays where it is.
			const lowestCenter = Math.max(centerY, 1 - halfHeight);
			const minCenter = Math.min(prevBottom + gap + halfHeight, lowestCenter);
			if (i > 0 && centerY < minCenter) {
				centerY = minCenter;
				clip.transform.position = { ...clip.transform.position, y: centerY };
			}
			prevBottom = centerY + halfHeight;
		}
	}
}

/**
 * True when a `_shotstack.textClipData` record's text can change with a merge
 * row: the clip is bound to a field, or its saved text still holds a `{{ TOKEN }}`.
 * That is the only text that can be taller than what the author laid out.
 */
export function isMergeAffectedTextRecord(data: Record<string, unknown> | undefined): boolean {
	if (!data) return false;
	if (typeof data.mergeKey === "string" && data.mergeKey) return true;
	const asset = data.originalAsset as Record<string, unknown> | undefined;
	const authored = asset?.text ?? asset?.html;
	return typeof authored === "string" && authored.includes("{{");
}
