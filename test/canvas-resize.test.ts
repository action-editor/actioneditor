import assert from "node:assert/strict";
import type { Project, ShapeClip, TextClip } from "@actioneditor/core";

/**
 * Regression tests for canvas / aspect-ratio resize:
 *   packages/actioneditor-editor/utils/responsive-resize.ts
 *
 * Changing a project's aspect ratio runs every clip through this module. Two
 * coordinate conventions coexist and used to be conflated:
 *   - timeline media clips: `position` is a PIXEL offset from canvas centre,
 *     and `scale` sits on top of a contain-fit that already tracks the canvas.
 *   - text / graphics clips: `position` is NORMALIZED 0-1, so it must not be
 *     scaled at all; `scale` is the only size lever.
 *
 * The uniform factor also used to be `min(scaleX, scaleY)`, which is not
 * reversible — flipping 16:9 -> 9:16 -> 16:9 shrank everything to ~32% for good.
 */

import {
	type ResponsiveResizeResult,
	isUsableCanvasSize,
	rescaleGraphicClips,
	rescaleTextClips,
	responsiveResize,
	uniformScaleFactor,
} from "@/packages/actioneditor-editor/utils/responsive-resize";

const near = (actual: number, expected: number, msg: string, eps = 1e-9) =>
	assert.ok(
		Math.abs(actual - expected) < eps,
		`${msg} (got ${actual}, expected ~${expected})`,
	);

const first = <T>(arr: readonly T[]): T => {
	const value = arr[0];
	assert.ok(value !== undefined, "expected at least one element");
	return value;
};

interface Xf {
	position: { x: number; y: number };
	scale: { x: number; y: number };
	rotation: number;
	anchor: { x: number; y: number };
	opacity: number;
}

const transform = (px: number, py: number, s = 1): Xf => ({
	position: { x: px, y: py },
	scale: { x: s, y: s },
	rotation: 0,
	anchor: { x: 0.5, y: 0.5 },
	opacity: 1,
});

/** Minimal Project shape — only the fields this module reads. */
const makeProject = (mediaTransform: Xf = transform(0, 0), fontSize = 48): Project =>
	({
		timeline: {
			tracks: [{ id: "t1", clips: [{ id: "c1", transform: mediaTransform }] }],
			subtitles: [{ id: "s1", style: { fontSize } }],
		},
	}) as unknown as Project;

const mediaTransformOf = (result: ResponsiveResizeResult): Xf =>
	first(first(result.clips).clips).transform as unknown as Xf;

const subtitleFontSize = (result: ResponsiveResizeResult): number => {
	const style = first(result.subtitles).style;
	assert.ok(style, "subtitle style is present");
	return style.fontSize;
};

const textClips = (t: Xf): TextClip[] =>
	[{ id: "x", transform: t }] as unknown as TextClip[];
const shapeClips = (t: Xf): ShapeClip[] =>
	[{ id: "y", transform: t }] as unknown as ShapeClip[];

// ── 1. The uniform factor is reversible, unlike min() ────────────────────────
{
	const fwd = uniformScaleFactor(1080 / 1920, 1920 / 1080);
	const back = uniformScaleFactor(1920 / 1080, 1080 / 1920);
	near(fwd * back, 1, "aspect flip round-trips to identity");

	// A pure resolution change still collapses to the plain per-axis factor.
	near(uniformScaleFactor(1280 / 1920, 720 / 1080), 2 / 3, "uniform downscale");

	// The old policy: min() on both legs compounded to ~0.316.
	const oldFwd = Math.min(1080 / 1920, 1920 / 1080);
	const oldBack = Math.min(1920 / 1080, 1080 / 1920);
	assert.ok(
		Math.abs(oldFwd * oldBack - 1) > 0.6,
		"min() really was lossy — this is the bug being guarded",
	);
}

// ── 2. Normalized text/graphic positions survive a resize untouched ──────────
// Each case uses a factor != 1 so that scaling positions by *any* factor
// (per-axis or uniform) is detectable rather than silently cancelling out.
{
	for (const [label, sx, sy] of [
		["aspect flip", 1080 / 1920, 1920 / 1080],
		["downscale", 1280 / 1920, 720 / 1080],
		["upscale", 3840 / 1920, 2160 / 1080],
	] as Array<[string, number, number]>) {
		const uniform = uniformScaleFactor(sx, sy);

		const text = rescaleTextClips(textClips(transform(0.5, 0.5)), uniform);
		near(first(text).transform.position.x, 0.5, `title stays centred on x (${label})`);
		near(first(text).transform.position.y, 0.5, `title stays centred on y (${label})`);

		const graphic = rescaleGraphicClips(shapeClips(transform(0.25, 0.9)), uniform);
		near(first(graphic).transform.position.x, 0.25, `graphic keeps normalized x (${label})`);
		near(first(graphic).transform.position.y, 0.9, `graphic keeps normalized y (${label})`);
	}
}

// ── 3. Text/graphic scale tracks the canvas and round-trips ──────────────────
{
	// Same-area flip: identical pixel area means the element keeps its size.
	const flipped = rescaleTextClips(
		textClips(transform(0.5, 0.5, 1)),
		uniformScaleFactor(1080 / 1920, 1920 / 1080),
	);
	near(first(flipped).transform.scale.x, 1, "same-area flip leaves scale alone");

	// Halving the resolution halves the element.
	const shrunk = rescaleTextClips(
		textClips(transform(0.5, 0.5, 1)),
		uniformScaleFactor(960 / 1920, 540 / 1080),
	);
	near(first(shrunk).transform.scale.x, 0.5, "half resolution halves scale");

	// Round-trip restores the original scale exactly.
	const back = rescaleTextClips(shrunk, uniformScaleFactor(1920 / 960, 1080 / 540));
	near(first(back).transform.scale.x, 1, "scale round-trips with no drift");
}

// ── 4. Media pixel offsets scale per axis and round-trip ─────────────────────
{
	const fwd = responsiveResize(1920, 1080, 1080, 1920, makeProject(transform(840, 0, 1)));
	const moved = mediaTransformOf(fwd);
	near(moved.position.x, 840 * (1080 / 1920), "x offset scales by width factor");

	// 1800px absolute on a 1920 canvas -> same relative spot on 1080.
	near((540 + moved.position.x) / 1080, 1800 / 1920, "stays at the same relative x");

	const roundTrip = responsiveResize(1080, 1920, 1920, 1080, makeProject(moved));
	near(mediaTransformOf(roundTrip).position.x, 840, "media offset round-trips exactly");
}

// ── 5. Media scale is untouched — contain-fit already tracks the canvas ──────
{
	const flipped = responsiveResize(1920, 1080, 1080, 1920, makeProject(transform(0, 0, 1)));
	near(
		mediaTransformOf(flipped).scale.x,
		1,
		"footage is not shrunk a second time on top of contain-fit",
	);

	const zoomed = responsiveResize(1920, 1080, 1280, 720, makeProject(transform(0, 0, 2)));
	near(mediaTransformOf(zoomed).scale.x, 2, "user zoom is preserved verbatim");
}

// ── 6. Subtitle font size scales and round-trips without integer drift ───────
{
	near(
		subtitleFontSize(responsiveResize(1920, 1080, 960, 540, makeProject(undefined, 48))),
		24,
		"font halves with the canvas",
	);
	near(
		subtitleFontSize(responsiveResize(960, 540, 1920, 1080, makeProject(undefined, 24))),
		48,
		"font returns to its original size",
	);

	// An odd size used to be rounded on every hop and lose height permanently.
	let size = 15;
	for (let i = 0; i < 6; i++) {
		size = subtitleFontSize(
			responsiveResize(1920, 1080, 1080, 1920, makeProject(undefined, size)),
		);
		size = subtitleFontSize(
			responsiveResize(1080, 1920, 1920, 1080, makeProject(undefined, size)),
		);
	}
	near(size, 15, "six aspect flips leave subtitle size unchanged", 1e-6);
}

// ── 7. Unusable canvas sizes are rejected rather than corrupting coordinates ─
{
	assert.equal(isUsableCanvasSize(1920, 1080), true);
	for (const [w, h] of [
		[0, 1080],
		[1920, 0],
		[-5, 1080],
		[Number.NaN, 1080],
		[Number.POSITIVE_INFINITY, 1080],
	] as Array<[number, number]>) {
		assert.equal(isUsableCanvasSize(w, h), false, `rejects ${w}x${h}`);
	}

	// A bad target leaves every coordinate exactly as it was.
	const negative = responsiveResize(1920, 1080, -5, 1080, makeProject(transform(840, 120, 1)));
	near(mediaTransformOf(negative).position.x, 840, "no change on negative width");

	const fromZero = responsiveResize(0, 0, 1920, 1080, makeProject(transform(10, 20, 1)));
	near(mediaTransformOf(fromZero).position.x, 10, "a zero source size can't produce Infinity");
}

// ── 8. Keyframed positions move with the base transform ─────────────────────
// Otherwise a clip sits correctly until playback hits a keyframe, then snaps
// back to its pre-resize offset.
{
	const keyframes = [
		{ id: "a", time: 0, property: "position.x", value: 400, easing: "linear" },
		{ id: "b", time: 1, property: "position.y", value: 200, easing: "linear" },
		{ id: "c", time: 1, property: "scale.x", value: 2, easing: "linear" },
		{ id: "d", time: 1, property: "opacity", value: 0.5, easing: "linear" },
	];
	const project = {
		timeline: {
			tracks: [{ id: "t1", clips: [{ id: "c1", transform: transform(400, 200, 1), keyframes }] }],
			subtitles: [],
		},
	} as unknown as Project;

	const out = responsiveResize(1920, 1080, 1080, 1920, project);
	const kf = first(first(out.clips).clips).keyframes;
	const byId = (id: string): number => {
		const found = kf.find((k) => k.id === id);
		assert.ok(found, `keyframe ${id} survives the resize`);
		return found.value as number;
	};

	near(byId("a"), 400 * (1080 / 1920), "keyframed position.x tracks the width factor");
	near(byId("b"), 200 * (1920 / 1080), "keyframed position.y tracks the height factor");
	near(byId("c"), 2, "keyframed scale is left alone, like the base transform");
	near(byId("d"), 0.5, "unrelated properties are untouched");

	// The keyframe and the base transform must stay in agreement.
	near(
		byId("a"),
		mediaTransformOf(out).position.x,
		"keyframe and base transform agree after resize",
	);
}

// ── 9. A title's or graphic's animated size adapts, its places do not ────────
// The keyframed size is drawn in place of the clip's own.
{
	const keyframes = [
		{ id: "a", time: 0, property: "scale.x", value: 2, easing: "linear" },
		{ id: "b", time: 0, property: "position.x", value: 0.4, easing: "linear" },
	];
	const keyed = [{ id: "x", transform: transform(0.5, 0.5, 1), keyframes }] as unknown;
	const half = uniformScaleFactor(960 / 1920, 540 / 1080);
	for (const clips of [rescaleTextClips(keyed as TextClip[], half), rescaleGraphicClips(keyed as ShapeClip[], half)]) {
		assert.deepEqual(clips[0]?.keyframes.map((k) => k.value), [1, 0.4]);
	}
}

// ── 10. A no-op resize returns the original arrays by reference ──────────────
{
	const project = makeProject();
	const out = responsiveResize(1920, 1080, 1920, 1080, project);
	assert.equal(out.clips, project.timeline.tracks, "no-op resize does not copy");
}

console.log("canvas-resize.test.ts: all assertions passed");
