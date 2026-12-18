/**
 * split-ruler.ts — the timeline clock when the duration is not yet known.
 *
 * A template authored for bulk generation has no single length: the middle
 * footage arrives with a merge row. So while nothing is loaded, the ruler is not
 * one 0→T bar. It is a sequence of regions separated by `//` gutters:
 *
 *   00:00  00:05  //  00:00  00:03  //  -00:05  00:00
 *   |  intro 5s  | src1 | bumper 3s | src2 |  outro |
 *
 * Ticks count **up** from the start of their own region, except the tail region,
 * which counts **back from the end** — a CTA sitting at `-00:05:00` is anchored
 * five seconds before the video ends, whatever the video turns out to be.
 *
 * A gutter is a fixed pixel width, not a duration: there is no honest number to
 * scale it by. That is the whole reason this file exists rather than the ruler
 * just drawing ticks at `time * pixelsPerSecond`.
 *
 * Kept free of React and DOM so the layout can be unit-tested directly.
 */

import type { TimingBand } from "@/lib/clip/timing";

/** How wide an indeterminate span is drawn, in pixels. */
export const GUTTER_WIDTH = 40;

export type RulerSegmentKind = "start" | "source" | "after" | "end";

export interface RulerSegment {
	kind: RulerSegmentKind;
	/** Left edge in pixels. */
	x: number;
	/** Drawn width in pixels. */
	width: number;
	/**
	 * Seconds this region covers. Zero for a gutter, whose duration is unknown
	 * by definition.
	 */
	duration: number;
	/** For "source": the clip that owns the gutter. */
	sourceClipId?: string;
	/**
	 * True for the tail region, whose ticks read `-MM:SS`.
	 */
	countsFromEnd: boolean;
}

export interface SplitRulerLayout {
	segments: RulerSegment[];
	/** Total drawn width in pixels, gutters included. */
	width: number;
	/** True when at least one gutter is drawn (so this is not a plain 0→T bar). */
	split: boolean;
}

/**
 * Lay the bands out in pixels.
 *
 * `indeterminate` bands become fixed-width gutters; everything else is scaled
 * normally, so a 5s intro is the same 5s wide it always was.
 */
export function layoutSplitRuler(
	bands: TimingBand[],
	pixelsPerSecond: number,
	gutterWidth = GUTTER_WIDTH,
): SplitRulerLayout {
	const pps = pixelsPerSecond > 0 ? pixelsPerSecond : 100;
	const segments: RulerSegment[] = [];
	let x = 0;
	let split = false;

	for (const band of bands) {
		// A source band with a measured duration is just a normal region — the
		// point of loading a row is that these stop being gutters.
		const isGutter = band.kind === "source" && band.indeterminate;
		const width = isGutter ? gutterWidth : Math.max(0, band.duration) * pps;
		if (isGutter) split = true;
		// A zero-length region has nothing to draw and no ticks to place.
		if (width <= 0 && !isGutter) continue;
		segments.push({
			kind: band.kind,
			x,
			width,
			duration: isGutter ? 0 : band.duration,
			sourceClipId: band.sourceClipId,
			countsFromEnd: band.kind === "end",
		});
		x += width;
	}

	return { segments, width: x, split };
}

export interface RulerTick {
	/** Pixel offset from the start of the ruler. */
	x: number;
	isMajor: boolean;
	/** Absent when this tick has no label. */
	label?: string;
	/** True when the label is a negative from-end time. */
	fromEnd: boolean;
}

export interface TickConfig {
	minor: number;
	major: number;
	labelEvery: number;
}

/**
 * Ticks for one region.
 *
 * Local, not absolute: a middle region reads `00:00`, `00:03` from its own
 * start, because its absolute position depends on a duration nobody knows yet.
 * The tail region counts down to `00:00` at the very end.
 */
export function segmentTicks(
	segment: RulerSegment,
	pixelsPerSecond: number,
	config: TickConfig,
	format: (seconds: number) => string,
	formatFromEnd: (secondsBeforeEnd: number) => string,
): RulerTick[] {
	const pps = pixelsPerSecond > 0 ? pixelsPerSecond : 100;
	// A gutter is not a duration, so it gets no ticks at all.
	if (segment.duration <= 0) return [];

	const ticks: RulerTick[] = [];
	const near = (value: number, step: number) =>
		Math.abs(value % step) < 0.0001 || Math.abs((value % step) - step) < 0.0001;

	for (let t = 0; t <= segment.duration + 0.0001; t += config.minor) {
		const local = Math.round(t * 10000) / 10000;
		if (!Number.isFinite(local)) continue;
		const isMajor = local === 0 || near(local, config.major);
		const showLabel = local === 0 || near(local, config.labelEvery);
		ticks.push({
			x: segment.x + local * pps,
			isMajor,
			fromEnd: segment.countsFromEnd,
			...(showLabel
				? {
						label: segment.countsFromEnd
							? // Measured back from the end: the region's left edge is the
								// furthest from it, and its right edge *is* the end.
								formatFromEnd(segment.duration - local)
							: format(local),
					}
				: {}),
		});
	}
	return ticks;
}

/** Every tick across the layout, in draw order. */
export function splitRulerTicks(
	layout: SplitRulerLayout,
	pixelsPerSecond: number,
	config: TickConfig,
	format: (seconds: number) => string,
	formatFromEnd: (secondsBeforeEnd: number) => string,
): RulerTick[] {
	return layout.segments.flatMap((segment) =>
		segmentTicks(segment, pixelsPerSecond, config, format, formatFromEnd),
	);
}

/**
 * Where a pixel lands, for scrubbing and for the playhead readout.
 *
 * Inside a gutter there is no time to seek to, so the caller gets the gutter
 * back and can refuse the seek rather than jumping somewhere arbitrary.
 */
export function pixelToRulerPosition(
	layout: SplitRulerLayout,
	pixelsPerSecond: number,
	x: number,
): {
	segment: RulerSegment | null;
	/** Seconds from the start of that region, or null inside a gutter. */
	local: number | null;
	/** For the tail region: seconds before the end. */
	fromEnd: number | null;
} {
	const pps = pixelsPerSecond > 0 ? pixelsPerSecond : 100;
	for (const segment of layout.segments) {
		if (x < segment.x || x > segment.x + segment.width) continue;
		if (segment.duration <= 0) {
			return { segment, local: null, fromEnd: null };
		}
		const local = Math.min(segment.duration, Math.max(0, (x - segment.x) / pps));
		return {
			segment,
			local,
			fromEnd: segment.countsFromEnd ? segment.duration - local : null,
		};
	}
	return { segment: null, local: null, fromEnd: null };
}

/**
 * The absolute seek time for a pixel, once every duration is known.
 *
 * With no gutters left the layout is a plain 0→T bar, so this is just
 * `x / pixelsPerSecond` — which is exactly what makes a loaded row scrubbable
 * with the existing playback bridge.
 */
export function seekTimeForPixel(
	layout: SplitRulerLayout,
	pixelsPerSecond: number,
	x: number,
): number | null {
	if (layout.split) {
		const hit = pixelToRulerPosition(layout, pixelsPerSecond, x);
		if (!hit.segment || hit.local === null) return null;
	}
	const pps = pixelsPerSecond > 0 ? pixelsPerSecond : 100;
	return Math.max(0, x / pps);
}
