/**
 * A 9:16 clip with `fit: "cover"` in a 16:9 project drew as a contained centred
 * column in both the preview and the export, because neither read the clip's
 * fit unless it also had a placement box. Footage on a video track now sizes
 * itself by its own fit; stills, logos and presenters keep containing.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	canvasFitSize,
	clipHonorsCanvasFit,
	mediaCanvasBox,
	normalizeCanvasFit,
} from "../packages/actioneditor-core/src/video/fit-box";
import { clipDecodeWidth, mediaDecodeWidth } from "../packages/actioneditor-core/src/video/media-frame-draw";

const canvas = { width: 1920, height: 1080 };
const vertical = { width: 1080, height: 1920 };

test("contain keeps the whole vertical clip as a centred column", () => {
	const { drawW, drawH } = canvasFitSize("contain", vertical, canvas);
	assert.equal(drawH, 1080);
	assert.ok(Math.abs(drawW - 607.5) < 1e-9);
});

test("cover fills the 16:9 canvas with a 9:16 clip, aspect kept", () => {
	const { drawW, drawH } = canvasFitSize("cover", vertical, canvas);
	assert.equal(drawW, 1920);
	assert.ok(Math.abs(drawH - 3413.333333) < 1e-3);
	assert.ok(Math.abs(drawW / drawH - 1080 / 1920) < 1e-9);
});

test("cover of a wide clip in a tall canvas fills the height", () => {
	const { drawW, drawH } = canvasFitSize(
		"cover",
		{ width: 1920, height: 1080 },
		{ width: 1080, height: 1920 },
	);
	assert.equal(drawH, 1920);
	assert.ok(drawW > 1080);
});

test("a frame that already matches the canvas is the canvas under every aspect-keeping fit", () => {
	for (const fit of ["contain", "cover", "stretch"] as const) {
		assert.deepEqual(canvasFitSize(fit, { width: 960, height: 540 }, canvas), {
			drawW: 1920,
			drawH: 1080,
		});
	}
});

test("stretch fills the canvas exactly, distorting", () => {
	assert.deepEqual(canvasFitSize("stretch", vertical, canvas), {
		drawW: 1920,
		drawH: 1080,
	});
});

test("none draws at the native size, not the decoded frame's", () => {
	assert.deepEqual(canvasFitSize("none", { width: 540, height: 960 }, canvas), {
		drawW: 540,
		drawH: 960,
	});
	assert.deepEqual(
		canvasFitSize("none", { width: 540, height: 960 }, canvas, vertical),
		{ drawW: 1080, drawH: 1920 },
	);
});

test("saved fit values map to the renderer's", () => {
	assert.equal(normalizeCanvasFit("cover"), "cover");
	assert.equal(normalizeCanvasFit("crop"), "cover");
	assert.equal(normalizeCanvasFit("contain"), "contain");
	assert.equal(normalizeCanvasFit("stretch"), "stretch");
	assert.equal(normalizeCanvasFit("fill"), "stretch");
	assert.equal(normalizeCanvasFit("none"), "none");
	assert.equal(normalizeCanvasFit(undefined), "contain");
	assert.equal(normalizeCanvasFit("bogus"), "contain");
});

test("only footage on a video track reads its own fit", () => {
	assert.equal(clipHonorsCanvasFit("video", "video"), true);
	assert.equal(clipHonorsCanvasFit("video", "image"), false);
	assert.equal(clipHonorsCanvasFit("image", "image"), false);
	assert.equal(clipHonorsCanvasFit("presenter", "video"), false);
	assert.equal(clipHonorsCanvasFit("video", undefined), false);
});

// ── the box a media clip's transform draws, as editor_add_media and
// editor_set_keyframes now report it ─────────────────────────────────────────

const at = (x: number, y: number, s: number) => ({
	position: { x, y },
	scale: { x: s, y: s },
	anchor: { x: 0.5, y: 0.5 },
	fitMode: "cover",
});

test("scale multiplies the fitted size: a square still at 0.4074 on 9:16 is 440 px wide", () => {
	// Read as "relative to the native 1024 px" this is 417 px; read as a width
	// fraction of the canvas it is 440 px only because the still is contained to
	// exactly the canvas width here. On 16:9 the same number is 440 px too
	// (contained to the 1080 px height), which is 0.23 of that canvas's width.
	const square = { width: 1024, height: 1024 };
	const box = mediaCanvasBox({
		transform: at(0, 0, 0.4074),
		source: square,
		canvas: vertical,
		trackType: "image",
		mediaType: "image",
	});
	assert.deepEqual(box, { x: 320, y: 740, width: 440, height: 440 });
	const wide = mediaCanvasBox({
		transform: at(0, 0, 0.4074),
		source: square,
		canvas,
		trackType: "image",
		mediaType: "image",
	});
	assert.equal(wide?.width, 440);
});

test("16:9 footage on 9:16 at scale 1 covers: 3413 px wide, centred", () => {
	const box = mediaCanvasBox({
		transform: at(0, 0, 1),
		source: { width: 1920, height: 1080 },
		canvas: vertical,
		trackType: "video",
		mediaType: "video",
	});
	assert.deepEqual(box, { x: -1166.7, y: 0, width: 3413.3, height: 1920 });
	// The same clip on an image track ignores its cover and contains.
	const still = mediaCanvasBox({
		transform: at(0, 0, 1),
		source: { width: 1920, height: 1080 },
		canvas: vertical,
		trackType: "image",
		mediaType: "video",
	});
	assert.deepEqual(still, { x: 0, y: 656.3, width: 1080, height: 607.5 });
});

test("position moves the box from the canvas centre in pixels; a flip keeps a positive size", () => {
	const box = mediaCanvasBox({
		transform: { ...at(-270, 480, 0.5), scale: { x: -0.5, y: 0.5 } },
		source: vertical,
		canvas: vertical,
		trackType: "video",
		mediaType: "video",
	});
	// 1080×1920 at 0.5 is 540×960, centred on (540−270, 960+480).
	assert.deepEqual(box, { x: 0, y: 960, width: 540, height: 960 });
});

test("a fitBox clip is placed from its box and clipped to it", () => {
	const t = { ...at(100, 0, 2), fitBox: { x: 0, y: 0, w: 0.5, h: 0.5 } };
	const box = mediaCanvasBox({
		transform: t,
		source: { width: 1920, height: 1080 },
		canvas,
		trackType: "image",
		mediaType: "image",
	});
	// The 960×540 box moved 100 px right; at scale 2 the picture overflows it
	// and is clipped to it.
	assert.deepEqual(box, { x: 100, y: 0, width: 960, height: 540 });
});

test("a cropped clip's box is the part it keeps, where the clip was put and as large", () => {
	const crop = { x: 0, y: 0, width: 0.5, height: 1 };
	const source = { width: 1920, height: 1080 };
	assert.deepEqual(mediaCanvasBox({ transform: { ...at(0, 0, 1), crop }, source, canvas }), { x: 480, y: 0, width: 960, height: 1080 });
	assert.deepEqual(mediaCanvasBox({ transform: { ...at(100, 0, 0.5), crop }, source, canvas }), { x: 820, y: 270, width: 480, height: 540 });
});

test("playback decodes footage whole, as sharp as the canvas shows it", () => {
	const wide = { width: 3840, height: 2160 };
	const decoded = (transform: object, fit: Parameters<typeof mediaDecodeWidth>[3] = "contain", keys: Array<[string, number]> = []) =>
		mediaDecodeWidth(
			wide,
			vertical,
			{ ...at(0, 0, 1), ...transform } as never,
			fit,
			keys.map(([property, value], i) => ({ id: `${i}`, time: i, property, value, easing: "linear" as const })),
		);
	assert.equal(decoded({}), 1080, "contained: as wide as the canvas");
	assert.equal(decoded({}, "cover"), 3413, "covering: as tall as the canvas");
	assert.equal(decoded({}, "none"), 3840);
	assert.equal(decoded({ scale: { x: 2, y: 2 } }), 2160);
	assert.equal(decoded({ scale: { x: 9, y: 9 } }), 3840, "never more than there is");
	assert.equal(decoded({ scale: { x: 0.2, y: 0.2 } }), 1080, "a fill behind it still shows the whole picture");
	const crop = { x: 0, y: 0, width: 0.5, height: 1 };
	assert.equal(decoded({ crop }), 2160, "half the picture is as wide as the canvas");
	assert.equal(decoded({ crop }, "contain", [["crop.width", 0.5], ["crop.width", 0.4]]), 2700, "at the closest a reframe goes");
	assert.equal(decoded({}, "contain", [["scale.x", 1], ["scale.x", 1.5]]), 1620);
	assert.equal(mediaDecodeWidth({ width: 640, height: 360 }, vertical, at(0, 0, 1) as never, "cover"), 640);
});

test("an export reads footage as sharp as its clip shows it, not at the width of the file", () => {
	const wide = { width: 1920, height: 1080 };
	const clip = (transform: object) => ({ transform: { ...at(0, 0, 1), ...transform }, keyframes: [] }) as never;
	// 9:16 of a 1080p video: at the file's width it was 342 pixels of picture blown up to 1080.
	const reframed = clip({ crop: { x: 0.342, y: 0, width: 0.31640625, height: 1 } });
	assert.equal(clipDecodeWidth(reframed, "video", wide, vertical), 1920);
	assert.equal(clipDecodeWidth(reframed, "video", { width: 3840, height: 2160 }, vertical), 3413, "all that 1080 pixels can show of a 4K one");
	assert.equal(clipDecodeWidth(clip({ fitMode: "cover" }), "video", wide, vertical), 1920);
	assert.equal(clipDecodeWidth(clip({ fitMode: "cover" }), "presenter", wide, vertical), 1080, "a presenter is contained, whatever its fit says");
	const whole = clip({ fitMode: "contain" });
	assert.equal(clipDecodeWidth(whole, "video", wide, vertical), 1080);
	assert.equal(clipDecodeWidth(whole, "video", wide, { width: 320, height: 180 }), 320, "a small still needs no more");
});

// ── the same box from the tools, against the real project store ─────────────

/** The editor's store on a 1080×1920 canvas holding `tracks`. */
async function storeWith(tracks: unknown[], media: unknown[]) {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const p = useProjectStore.getState().project;
	useProjectStore.setState({
		project: {
			...p,
			settings: { ...p.settings, width: 1080, height: 1920 },
			timeline: { ...p.timeline, tracks, duration: 5 },
			mediaLibrary: { items: media, folders: [] },
		},
	} as never);
	return useProjectStore;
}

const track = (id: string, type: string, clips: unknown[]) => ({
	id,
	type,
	name: id,
	clips,
	locked: false,
	hidden: false,
	muted: false,
	solo: false,
	transitions: [],
});
const mediaClip = (id: string, trackId: string, mediaId: string) => ({
	id,
	trackId,
	mediaId,
	type: "video",
	startTime: 0,
	duration: 5,
	inPoint: 0,
	outPoint: 5,
	transform: { ...at(0, 0, 1) },
	effects: [],
	audioEffects: [],
	keyframes: [],
	volume: 1,
});

async function quiet<T>(fn: () => Promise<T>): Promise<T> {
	const { log, warn } = console;
	console.log = () => {};
	console.warn = () => {};
	try {
		return await fn();
	} finally {
		console.log = log;
		console.warn = warn;
	}
}

test("editor_add_media reports the box its scale gave: 440 px for a square still at 0.4074", async () => {
	const { StorageEngine } = await import("../packages/actioneditor-core/src/storage/storage-engine");
	const { getMediaBridge } = await import("../packages/actioneditor-editor/bridges/media-bridge");
	const { editorAddMedia } = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
	await storeWith([], []);
	// The browser's edges: the download, the decoder and IndexedDB.
	const engine = StorageEngine.prototype as unknown as Record<string, unknown>;
	const saveMedia = engine.saveMedia;
	engine.saveMedia = async () => {};
	const bridge = getMediaBridge() as unknown as Record<string, unknown>;
	const { isInitialized, importFile } = bridge;
	bridge.isInitialized = () => true;
	bridge.importFile = async () => ({
		success: true,
		hasWaveform: false,
		media: {
			metadata: { hasVideo: false, hasAudio: false, duration: 0, width: 1024, height: 1024, channels: 0 },
			thumbnails: [],
			waveformData: null,
		},
	});
	const realFetch = globalThis.fetch;
	globalThis.fetch = (async () =>
		new Response(new Blob([new Uint8Array(4000)], { type: "image/png" }), { status: 200 })) as typeof fetch;
	try {
		const added = (await quiet(() =>
			editorAddMedia({ kind: "image", src: "https://cdn.test/square.png", x: 0.5, y: 0.5, scale: 0.4074 }),
		)) as Record<string, unknown>;
		assert.deepEqual(added.canvas, { width: 1080, height: 1920 });
		assert.deepEqual(added.box, { x: 320, y: 740, width: 440, height: 440 });
		// Many at once: each added clip carries its own box.
		const batch = (await quiet(() =>
			editorAddMedia({
				items: [
					{ kind: "image", src: "https://cdn.test/a.png" },
					{ kind: "image", src: "https://cdn.test/b.png" },
				],
				scale: 0.5,
			}),
		)) as { added: Array<{ box?: unknown }> };
		assert.deepEqual(
			batch.added.map((a) => a.box),
			[
				{ x: 270, y: 690, width: 540, height: 540 },
				{ x: 270, y: 690, width: 540, height: 540 },
			],
		);
	} finally {
		globalThis.fetch = realFetch;
		engine.saveMedia = saveMedia;
		bridge.isInitialized = isInitialized;
		bridge.importFile = importFile;
	}
});

test("editor_set_keyframes takes units, stores each clip's own, and reports where the clip lands", async () => {
	const { editorSetKeyframes } = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
	const store = await storeWith(
		[
			track("i1", "image", [{ ...mediaClip("still", "i1", "square"), type: "image" }]),
			track("v1", "video", [mediaClip("wide", "v1", "footage")]),
			track("t1", "text", []),
		],
		[
			{ id: "square", name: "s.png", type: "image", metadata: { duration: 5, width: 1024, height: 1024 } },
			{ id: "footage", name: "w.mp4", type: "video", metadata: { duration: 60, width: 1920, height: 1080 } },
		],
	);
	const keyframesOf = (id: string) =>
		store
			.getState()
			.project.timeline.tracks.flatMap((t) => t.clips)
			.find((c) => c.id === id)
			?.keyframes.map((k) => [k.property, k.time, k.value]);

	// A media clip given fractions, as editor_add_media takes x/y: stored as px.
	const still = (await quiet(() =>
		editorSetKeyframes({
			clipId: "still",
			units: "fraction",
			keyframes: [
				{ time: 0, property: "position.x", value: 0.25 },
				{ time: 2, property: "position.x", value: 0.75 },
				{ time: 0, property: "scale.x", value: 0.4074 },
				{ time: 0, property: "scale.y", value: 0.4074 },
			],
		}),
	)) as Record<string, unknown>;
	assert.deepEqual(keyframesOf("still"), [
		["position.x", 0, -270],
		["scale.x", 0, 0.4074],
		["scale.y", 0, 0.4074],
		["position.x", 2, 270],
	]);
	assert.equal(still.units, "fraction");
	assert.equal(still.positionUnits, "px");
	assert.deepEqual(still.boxAt, [
		{ time: 0, box: { x: 50, y: 740, width: 440, height: 440 } },
		{ time: 2, box: { x: 590, y: 740, width: 440, height: 440 } },
	]);

	// Without units nothing changes: the value is written raw, as before.
	const wide = (await quiet(() =>
		editorSetKeyframes({ clipId: "wide", keyframes: [{ time: 1, property: "position.y", value: 100 }] }),
	)) as Record<string, unknown>;
	assert.deepEqual(keyframesOf("wide"), [["position.y", 1, 100]]);
	assert.equal(wide.units, undefined);
	// 16:9 footage covering 9:16 is 3413 px wide, moved 100 px down.
	assert.deepEqual(wide.boxAt, [{ time: 1, box: { x: -1166.7, y: 100, width: 3413.3, height: 1920 } }]);

	// A title given pixels from the centre, as the Inspector shows them: stored as 0..1.
	const title = await quiet(async () => store.getState().createTextClip("t1", 0, "Hello", 5));
	assert.ok(title, "a text clip to animate");
	const text = (await quiet(() =>
		editorSetKeyframes({
			clipId: title.id,
			units: "px",
			keyframes: [
				{ time: 0, property: "position.x", value: -270 },
				{ time: 0, property: "position.y", value: 480 },
			],
		}),
	)) as Record<string, unknown>;
	assert.deepEqual(
		store.getState().getTextClip(title.id)?.keyframes.map((k) => [k.property, k.value]),
		[
			["position.x", 0.25],
			["position.y", 0.75],
		],
	);
	assert.equal(text.positionUnits, "fraction");
	assert.deepEqual(text.pointAt, [{ time: 0, x: 270, y: 1440 }]);

	await assert.rejects(
		editorSetKeyframes({ clipId: "still", units: "pixels", keyframes: [{ time: 0, property: "position.x", value: 1 }] }),
		/units must be one of px, fraction/,
	);
});

test("editor_set_props reports the moved box, and none while keyframes move the clip", async () => {
	const { editorSetKeyframes, editorSetProps } = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
	await storeWith(
		[track("i1", "image", [{ ...mediaClip("still", "i1", "square"), type: "image" }])],
		[{ id: "square", name: "s.png", type: "image", metadata: { duration: 5, width: 1024, height: 1024 } }],
	);
	const moved = (await quiet(() =>
		editorSetProps({ clipId: "still", x: 0.25, y: 0.5, scale: 0.4074 }),
	)) as Record<string, unknown>;
	assert.deepEqual(moved.box, { x: 50, y: 740, width: 440, height: 440 });

	await quiet(() =>
		editorSetKeyframes({ clipId: "still", keyframes: [{ time: 0, property: "position.x", value: 0 }] }),
	);
	const again = (await quiet(() => editorSetProps({ clipId: "still", x: 0.75 }))) as Record<string, unknown>;
	assert.equal(again.box, undefined, "keyframes decide where it draws, so the base box would mislead");
});
