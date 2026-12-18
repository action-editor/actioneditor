/**
 * Expanded keyframe rows on the timeline, and the value editing in them.
 *
 * Expanding a track drew its keyframe rows absolutely under the clip area, so
 * they lay over the tracks below, each clip's block shifted by its start (a
 * staircase), and the header column did not grow. The rows now sit in both
 * columns' flow: a track's height is its clip area plus one 24px row per
 * keyframed property, and every lookup from a y to a track counts them. These
 * pin the pure layer (packages/actioneditor-editor/editor/timeline/keyframe-rows.ts,
 * packages/actioneditor-editor/editor/keyframe-properties.ts) and the wiring that uses
 * it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	animatableProperty,
	clipBaseValue,
	displayStep,
	formatDisplayValueWithUnit,
	formatEasingLabel,
	fromDisplayValue,
	nudgeDisplayValue,
	parseDisplayValue,
	toDisplayValue,
} from "../packages/actioneditor-editor/editor/keyframe-properties";
import {
	KEYFRAME_ROW_HEIGHT,
	clipAtTime,
	keyframeAtTime,
	keyframeKey,
	keyframePropertyLabel,
	keyframeRows,
	keyframeRowsCount,
	layoutTrackRows,
	movedKeyframeTime,
	placePopover,
	setValueAtTime,
	toggleKeyframeAtTime,
	trackClipAreasBetween,
	trackKeyframeRows,
	trackRowAt,
	trackRowHeight,
	withKeyframeEasing,
	withKeyframeTime,
	withKeyframeValue,
	withoutKeyframe,
} from "../packages/actioneditor-editor/editor/timeline/keyframe-rows";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

type Kf = {
	id: string;
	time: number;
	property: string;
	value: unknown;
	easing: string;
};
const kf = (
	id: string,
	time: number,
	property: string,
	value: unknown = 0,
	easing = "linear",
): Kf => ({ id, time, property, value, easing });

// Two clips on one track, as on the reported timeline: the fade's ids on clip
// A, and an id on B that also exists on A.
const clipA = {
	id: "a",
	startTime: 0,
	duration: 5,
	keyframes: [
		kf("kf-entry-opacity-0", 0, "opacity", 0, "ease-out"),
		kf("kf-entry-opacity-1", 0.8, "opacity", 1, "ease-out"),
		kf("px-0", 0.5, "position.x", -200, "ease-in-out"),
		kf("px-1", 2.5, "position.x", 0),
	],
};
const clipB = {
	id: "b",
	startTime: 6,
	duration: 5,
	keyframes: [
		kf("kf-entry-opacity-0", 0, "opacity", 0),
		kf("kf-entry-opacity-1", 1, "opacity", 1),
		kf("py-0", 1.5, "position.y", 100, "ease-in"),
		kf("py-1", 3.5, "position.y", 0, "ease-in"),
	],
};

test("one row per property across the track's clips, at timeline times", () => {
	const rows = keyframeRows([clipA, clipB]);
	assert.deepEqual(
		rows.map((r) => r.label),
		["Opacity", "Position X", "Position Y"],
	);
	const opacity = rows[0];
	assert.deepEqual(
		opacity.marks.map((m) => [m.clipId, m.keyframe.id, m.time]),
		[
			["a", "kf-entry-opacity-0", 0],
			["a", "kf-entry-opacity-1", 0.8],
			["b", "kf-entry-opacity-0", 6],
			["b", "kf-entry-opacity-1", 7],
		],
	);
	// No curve from clip A's last keyframe into clip B's first.
	assert.deepEqual(
		opacity.curves.map((c) => [c.clipId, c.from, c.to, c.easing]),
		[
			["a", 0, 0.8, "ease-out"],
			["b", 6, 7, "linear"],
		],
	);
	assert.deepEqual(
		opacity.spans.map((s) => [s.clipId, s.start, s.end]),
		[
			["a", 0, 5],
			["b", 6, 11],
		],
	);
	const py = rows[2];
	assert.deepEqual(
		py.marks.map((m) => m.time),
		[7.5, 9.5],
	);
	assert.equal(keyframeRowsCount(rows), 8);
});

test("a captions track has no rows; a clip without keyframes adds none", () => {
	assert.deepEqual(
		trackKeyframeRows({ type: "captions", clips: [clipA] }),
		[],
	);
	assert.equal(
		trackKeyframeRows({
			type: "video",
			clips: [{ id: "c", startTime: 0, duration: 2 }],
		}).length,
		0,
	);
});

test("a fade's ids repeat across clips, so a marker is its clip plus its id", () => {
	assert.notEqual(
		keyframeKey("a", "kf-entry-opacity-0"),
		keyframeKey("b", "kf-entry-opacity-0"),
	);
});

test("the row heights: clip area plus 24px per row only while expanded", () => {
	assert.equal(KEYFRAME_ROW_HEIGHT, 24);
	assert.equal(trackRowHeight(80, true, 3), 152);
	assert.equal(trackRowHeight(80, false, 3), 80);
	assert.equal(trackRowHeight(80, true, 0), 80);

	const { rows, total } = layoutTrackRows([
		{ id: "t1", clipHeight: 80, expanded: true, rowCount: 3 },
		{ id: "t2", clipHeight: 60, expanded: false, rowCount: 2 },
		{ id: "t3", clipHeight: 40, expanded: true, rowCount: 0 },
	]);
	assert.deepEqual(
		rows.map((r) => [r.trackId, r.top, r.clipHeight, r.keyframeHeight, r.height]),
		[
			["t1", 0, 80, 72, 152],
			["t2", 152, 60, 0, 60],
			["t3", 212, 40, 0, 40],
		],
	);
	assert.equal(total, 252);

	// A y in track 1's rows is still track 1; the next pixel row is track 2's.
	assert.equal(trackRowAt(rows, 151)?.trackId, "t1");
	assert.equal(trackRowAt(rows, 152)?.trackId, "t2");
	assert.equal(trackRowAt(rows, 999), undefined);

	// The marquee selects clips, which live in clip areas only.
	assert.deepEqual(
		trackClipAreasBetween(rows, 90, 140).map((r) => r.trackId),
		[],
	);
	assert.deepEqual(
		trackClipAreasBetween(rows, 140, 70).map((r) => r.trackId),
		["t1"],
	);
	assert.deepEqual(
		trackClipAreasBetween(rows, 70, 160).map((r) => r.trackId),
		["t1", "t2"],
	);
});

test("a dragged keyframe stays inside its own clip", () => {
	assert.equal(movedKeyframeTime(1, 0.5, 5), 1.5);
	assert.equal(movedKeyframeTime(1, -3, 5), 0);
	assert.equal(movedKeyframeTime(4.8, 1, 5), 5);
});

test("the clip under the playhead: a starting clip wins, the last end counts", () => {
	const clips = [
		{ id: "a", startTime: 0, duration: 5 },
		{ id: "b", startTime: 5, duration: 3 },
		{ id: "c", startTime: 10, duration: 2 },
	];
	assert.equal(clipAtTime(clips, 2)?.id, "a");
	assert.equal(clipAtTime(clips, 5)?.id, "b");
	assert.equal(clipAtTime(clips, 9), undefined);
	assert.equal(clipAtTime(clips, 12)?.id, "c");
	assert.equal(clipAtTime(clips, 12.5), undefined);
});

test("the keyframe at a time is the nearest of that property within 10ms", () => {
	const keyframes = clipA.keyframes;
	assert.equal(keyframeAtTime(keyframes, "opacity", 0.805)?.id, "kf-entry-opacity-1");
	assert.equal(keyframeAtTime(keyframes, "opacity", 0.5), undefined);
	assert.equal(keyframeAtTime(keyframes, "position.x", 0.5)?.id, "px-0");
	assert.equal(keyframeAtTime(keyframes, "rotation", 0), undefined);
});

test("editing a value keeps every id, a fade's included", () => {
	const create = (value: number) => kf("new", 0.8, "opacity", value);
	const changed = setValueAtTime(clipA.keyframes, "opacity", 0.8, 0.5, create);
	assert.deepEqual(
		changed.map((k) => k.id),
		clipA.keyframes.map((k) => k.id),
	);
	assert.equal(changed.find((k) => k.id === "kf-entry-opacity-1")?.value, 0.5);
	// The input was not touched.
	assert.equal(clipA.keyframes[1].value, 1);

	// Nothing at 2s: a keyframe is added there, in time order.
	const added = setValueAtTime(clipA.keyframes, "opacity", 2, 0.25, (value) =>
		kf("kf-new", 2, "opacity", value),
	);
	assert.equal(added.length, clipA.keyframes.length + 1);
	assert.deepEqual(
		added.map((k) => k.time),
		[...clipA.keyframes.map((k) => k.time), 2].sort((x, y) => x - y),
	);
	assert.equal(added.find((k) => k.id === "kf-new")?.value, 0.25);
});

test("the diamond removes the keyframe at the playhead, or adds one", () => {
	const create = (value: number) => kf("kf-new", 1.5, "opacity", value);
	const removed = toggleKeyframeAtTime(clipA.keyframes, "opacity", 0, 0, create);
	assert.equal(
		removed.some((k) => k.id === "kf-entry-opacity-0"),
		false,
	);
	assert.equal(removed.length, clipA.keyframes.length - 1);
	const added = toggleKeyframeAtTime(clipA.keyframes, "opacity", 1.5, 0.9, create);
	assert.equal(added.find((k) => k.id === "kf-new")?.value, 0.9);
});

test("popover edits touch one keyframe and keep its id", () => {
	const eased = withKeyframeEasing(clipA.keyframes, "px-0", "easeOutBack");
	assert.equal(eased.find((k) => k.id === "px-0")?.easing, "easeOutBack");
	assert.equal(eased.find((k) => k.id === "px-1")?.easing, "linear");
	const valued = withKeyframeValue(clipA.keyframes, "kf-entry-opacity-0", 0.3);
	assert.equal(valued[0].id, "kf-entry-opacity-0");
	assert.equal(valued[0].value, 0.3);
	const moved = withKeyframeTime(clipA.keyframes, "px-1", 3);
	assert.equal(moved.find((k) => k.id === "px-1")?.time, 3);
	assert.equal(withoutKeyframe(clipA.keyframes, "px-1").length, 3);
});

test("the popover stays inside the viewport and flips above near the bottom", () => {
	const viewport = { width: 400, height: 300 };
	const size = { width: 200, height: 120 };
	const below = placePopover(
		{ left: 190, top: 50, width: 10, height: 10 },
		size,
		viewport,
	);
	assert.deepEqual(below, { left: 95, top: 66, side: "below" });

	const above = placePopover(
		{ left: 190, top: 250, width: 10, height: 10 },
		size,
		viewport,
	);
	assert.equal(above.side, "above");
	assert.equal(above.top, 250 - 6 - 120);

	// At the left and right edges it slides along, `margin` in.
	assert.equal(
		placePopover({ left: 0, top: 50, width: 10, height: 10 }, size, viewport).left,
		8,
	);
	assert.equal(
		placePopover({ left: 395, top: 50, width: 10, height: 10 }, size, viewport)
			.left,
		400 - 8 - 200,
	);
	// Smaller than the popover: pinned to the margin, never negative.
	const tiny = placePopover(
		{ left: 50, top: 50, width: 10, height: 10 },
		size,
		{ width: 150, height: 100 },
	);
	assert.equal(tiny.left, 8);
	assert.ok(tiny.top >= 8);
});

test("values read and are typed in the Inspector's units", () => {
	const opacity = animatableProperty("opacity");
	assert.equal(toDisplayValue(opacity, 0.5), 50);
	assert.equal(fromDisplayValue(opacity, 50), 0.5);
	assert.equal(fromDisplayValue(opacity, 150), 1);
	assert.equal(formatDisplayValueWithUnit(opacity, 0.5), "50%");
	assert.equal(displayStep(opacity), 1);
	assert.equal(nudgeDisplayValue(opacity, 50, 1), 51);
	assert.equal(nudgeDisplayValue(opacity, 50, 1, { shift: true }), 60);
	assert.equal(nudgeDisplayValue(opacity, 99, 5), 100);

	const scale = animatableProperty("scale.x");
	assert.equal(formatDisplayValueWithUnit(scale, 1.5), "150%");
	assert.equal(fromDisplayValue(scale, 125), 1.25);

	const position = animatableProperty("position.y");
	assert.equal(formatDisplayValueWithUnit(position, -200), "-200px");
	assert.equal(formatDisplayValueWithUnit(animatableProperty("rotation"), 12.5), "12.5°");
	// Unknown properties pass through as plain numbers.
	assert.equal(formatDisplayValueWithUnit(undefined, 0.123456), "0.12");

	assert.equal(parseDisplayValue("50%"), 50);
	assert.equal(parseDisplayValue(" -12,5 px"), -12.5);
	assert.equal(parseDisplayValue("abc"), null);
	assert.equal(parseDisplayValue(""), null);
});

test("easing labels and property names match the Inspector's", () => {
	assert.equal(formatEasingLabel("easeInOutCubic"), "In Out Cubic");
	assert.equal(formatEasingLabel("ease-out"), "Out");
	assert.equal(formatEasingLabel("linear"), "Linear");
	assert.equal(keyframePropertyLabel("opacity"), "Opacity");
	assert.equal(keyframePropertyLabel("effect.blur"), "Blur");
	assert.equal(keyframePropertyLabel("borderRadius"), "Border Radius");
	assert.equal(keyframePropertyLabel("custom.thing"), "custom.thing");
});

test("a clip with no keyframes for a property shows what the renderer draws", () => {
	const clip = {
		transform: {
			position: { x: 12, y: -4 },
			scale: { x: 1.2, y: 0.8 },
			rotation: 30,
			opacity: 0.6,
		},
		volume: 0.9,
	};
	assert.equal(clipBaseValue(clip, "opacity"), 0.6);
	assert.equal(clipBaseValue(clip, "position.y"), -4);
	assert.equal(clipBaseValue(clip, "scale.x"), 1.2);
	assert.equal(clipBaseValue(clip, "volume"), 0.9);
	assert.equal(clipBaseValue(clip, "borderRadius"), 0);
	assert.equal(clipBaseValue(clip, "effect.blur"), undefined);
});

test("the timeline stacks rows in flow and every height reader counts them", () => {
	const timeline = read("packages/actioneditor-editor/editor/Timeline.tsx");
	assert.match(timeline, /layoutTrackRows\(/);
	assert.match(timeline, /const totalTracksHeight = trackLayout\.total;/);
	assert.match(timeline, /trackLayout\.rows\.map\(\(row\) => \[row\.trackId, row\.height\]\)/);
	assert.match(timeline, /trackClipAreasBetween\(/);
	assert.match(timeline, /headerOffset=\{144\}/);
	assert.match(timeline, /openInspectorSection\("keyframes"\)/);

	const lane = read("packages/actioneditor-editor/editor/timeline/TrackLane.tsx");
	assert.doesNotMatch(lane, /style=\{\{ top: trackHeight \}\}/);
	assert.match(lane, /<KeyframeTrack\s+rows=\{keyframeRows\}/);
	assert.match(lane, /style=\{\{ top: trackHeight - 4 \}\}/);

	const header = read("packages/actioneditor-editor/editor/timeline/TrackHeader.tsx");
	assert.match(header, /<KeyframeRowLabels/);

	// The Inspector reads the same definitions and the clip's own time.
	const section = read("packages/actioneditor-editor/editor/inspector/KeyframesSection.tsx");
	assert.match(section, /from "\.\.\/keyframe-properties"/);
	assert.doesNotMatch(section, /const ANIMATABLE_PROPERTIES/);
	assert.match(section, /const localTime = playheadPosition - \(clip\?\.startTime \?\? 0\);/);
	// An undo puts back a new project with the same modifiedAt; keyed on that,
	// the Inspector kept the undone value while the timeline showed the old one.
	assert.match(section, /getTitleEngine, project\]\);/);

	// The clip's mini diamonds were offset by the start a second time.
	const clipComponent = read("packages/actioneditor-editor/editor/timeline/ClipComponent.tsx");
	assert.doesNotMatch(clipComponent, /kf\.time - clip\.startTime/);
});

test("the popover is themed and a fast first keystroke is kept", () => {
	// Portaled to <body>, outside the editor: without the class its colours
	// are unset and it is see-through.
	const popover = read("packages/actioneditor-editor/editor/timeline/KeyframePopover.tsx");
	assert.match(popover, /className="openreel-editor fixed/);

	// The select-all a frame after focus skips once typing has started.
	const input = read("packages/actioneditor-editor/editor/timeline/KeyframeValueInput.tsx");
	assert.match(input, /if \(draftRef\.current === draftAtFocus\) input\.select\(\);/);
});
