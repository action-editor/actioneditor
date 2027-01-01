/**
 * What an AI app's call leaves out. Naming only x in editor_set_props put the clip in the middle from top
 * to bottom, and scaleX, anchorX and rotateX did the same to their partners; a new edge in editor_set_crop
 * let go of the other three; a new shape came with a thin blue outline nobody had asked for. Run on the
 * real tools, project store and engines.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { graphicsEngine, titleEngine } from "@actioneditor/core";
import * as tools from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { shapeClipFromSideband } from "../lib/editor/engine-clips-from-sideband";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";

const real = { log: console.log, canvas: globalThis.OffscreenCanvas };
const s = () => useProjectStore.getState();

before(() => {
	installMemoryIndexedDb();
	console.log = () => {};
	// The mask engine makes one as it starts; nothing here draws.
	globalThis.OffscreenCanvas = class {
		getContext = () => ({});
	} as never;
	useEngineStore.setState({ titleEngine, graphicsEngine } as never);
});
after(() => {
	console.log = real.log;
	globalThis.OffscreenCanvas = real.canvas;
	useEngineStore.setState({ titleEngine: null, graphicsEngine: null, maskEngine: null } as never);
});
beforeEach(() => s().createNewProject("Left out", { width: 1920, height: 1080, frameRate: 30 }));

async function lane(type: "text" | "graphics" | "video") {
	const had = new Set(s().project.timeline.tracks.map((t) => t.id));
	await s().addTrack(type);
	return s().project.timeline.tracks.find((t) => !had.has(t.id))?.id ?? "";
}

const look = { rotation: 0, opacity: 1, anchor: { x: 0.1, y: 0.9 } };
/** Off the middle, wider than high: nothing here is what a tool falls back on. */
const placed = { ...look, position: { x: 0.2, y: 0.8 }, scale: { x: 2, y: 3 } };

/** One clip of each kind, and how to read it. */
async function clips() {
	const [texts, graphics, video] = [await lane("text"), await lane("graphics"), await lane("video")];
	const text = s().createTextClip(texts, 0, "Hello", 5, { fontSize: 48 })?.id ?? "";
	s().updateTextTransform(text, placed);
	const shape = s().createShapeClip(graphics, 0, "rectangle", 5)?.id ?? "";
	s().updateShapeTransform(shape, placed);
	const row = { trackId: graphics, startTime: 0, duration: 5, transform: placed, keyframes: [] };
	graphicsEngine.restoreSVGClip({ ...row, id: "svg", type: "svg", svgContent: "<svg/>", viewBox: { minX: 0, minY: 0, width: 960, height: 480 }, preserveAspectRatio: "xMidYMid" } as never);
	graphicsEngine.addLottieClip({ ...row, id: "lottie", type: "lottie", loop: true, playbackRate: 1, animationJson: { fr: 30, ip: 0, op: 90, layers: [] } } as never);
	const media = { id: "media", mediaId: "file", trackId: video, startTime: 0, duration: 5, inPoint: 0, outPoint: 5, volume: 1, effects: [], audioEffects: [], keyframes: [], transform: { ...placed, position: { x: -576, y: 324 } } };
	const { project } = s();
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: project.timeline.tracks.map((t) => (t.id === video ? { ...t, clips: [media as never] } : t)) } } });
	return [
		{ id: text, get: () => titleEngine.getTextClip(text) },
		{ id: shape, get: () => graphicsEngine.getShapeClip(shape) },
		{ id: "svg", get: () => graphicsEngine.getSVGClip("svg") },
		{ id: "lottie", get: () => graphicsEngine.getLottieClip("lottie") },
		{ id: "media", get: () => s().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === "media") },
	];
}

test("one of a pair moves, sizes or anchors a clip that way alone, whatever kind of clip it is", async () => {
	for (const { id, get } of await clips()) {
		const media = id === "media";
		const now = () => {
			const { position, scale, anchor } = get()?.transform ?? placed;
			const at = media ? { x: position.x / 1920 + 0.5, y: position.y / 1080 + 0.5 } : position;
			return [at.x, at.y, scale.x, scale.y, anchor.x, anchor.y].map((v) => Math.round(v * 1e6) / 1e6);
		};
		assert.deepEqual(now(), [0.2, 0.8, 2, 3, 0.1, 0.9], id);
		await tools.editorSetProps({ clipId: id, x: 0.4 });
		assert.deepEqual(now(), [0.4, 0.8, 2, 3, 0.1, 0.9], `${id}: x`);
		await tools.editorSetProps({ clipId: id, y: 0.3 });
		assert.deepEqual(now(), [0.4, 0.3, 2, 3, 0.1, 0.9], `${id}: y`);
		await tools.editorSetProps({ clipId: id, align: { h: "center" } });
		assert.deepEqual(now(), [0.5, 0.3, 2, 3, 0.1, 0.9], `${id}: to the middle, from side to side`);
		// A graphic from SVG takes parts of the canvas width: half of 1920 is its own 960.
		await tools.editorSetProps({ clipId: id, scaleX: 0.5 });
		assert.deepEqual(now(), [0.5, 0.3, id === "svg" ? 1 : 0.5, 3, 0.1, 0.9], `${id}: wider`);
		await tools.editorSetProps({ clipId: id, scaleY: 0.25 });
		assert.deepEqual(now(), [0.5, 0.3, id === "svg" ? 1 : 0.5, id === "svg" ? 0.5 : 0.25, 0.1, 0.9], `${id}: higher`);
		await tools.editorSetProps({ clipId: id, anchorY: 0 });
		assert.deepEqual(now().slice(4), [0.1, 0], `${id}: anchor`);
	}
});

test("a turn in depth, a point to zoom on and a path keep what they do not name", async () => {
	const all = await clips();
	const media = all[4];
	await tools.editorSetProps({ clipId: "media", rotateX: 5, rotateY: 10, rotateZ: 3 });
	await tools.editorSetProps({ clipId: "media", rotateX: 20 });
	assert.deepEqual((media.get()?.transform as { rotate3d?: unknown }).rotate3d, { x: 20, y: 10, z: 3 });

	const focus = () => (media.get() as { emphasisAnimation?: { focusPoint?: unknown } }).emphasisAnimation?.focusPoint;
	await tools.editorSetProps({ clipId: "media", emphasis: "zoom-pulse", focusX: 0.2 });
	assert.deepEqual(focus(), { x: 0.2, y: 0.5 });
	await tools.editorSetProps({ clipId: "media", emphasis: "zoom-pulse", focusY: 0.9 });
	assert.deepEqual(focus(), { x: 0.2, y: 0.9 });

	for (const { id, get } of all) {
		await tools.editorSetMotionPath({ clipId: id, points: [{ x: 0.1 }, { x: 0.9 }] });
		const heights = (get()?.keyframes ?? []).filter((k) => k.property === "position.y").map((k) => k.value);
		assert.deepEqual(heights, id === "media" ? [324, 324] : [0.8, 0.8], id);
	}
});

test("a crop keeps the edges and the fill a call does not name; a first one starts at the whole picture", async () => {
	const media = (await clips())[4];
	const crop = () => (media.get()?.transform as { crop?: unknown }).crop;
	await tools.editorSetCrop({ clipId: "media", width: 0.5 });
	assert.deepEqual(crop(), { x: 0, y: 0, width: 0.5, height: 1 });
	await tools.editorSetCrop({ clipId: "media", x: 0.1, y: 0.2, height: 0.6 });
	assert.deepEqual(crop(), { x: 0.1, y: 0.2, width: 0.5, height: 0.6 });
	await tools.editorSetCrop({ clipId: "media", x: 0.3 });
	assert.deepEqual(crop(), { x: 0.3, y: 0.2, width: 0.5, height: 0.6 });
	await tools.editorSetCrop({ clipId: "media", fillMode: "black" });
	assert.deepEqual(crop(), { x: 0.3, y: 0.2, width: 0.5, height: 0.6 });
	await assert.rejects(tools.editorSetCrop({ clipId: "media", x: 0.6 }), /x\+width=1\.100/);
});

test("a crop to a shape, without an edge, is cut from the middle of the source", async () => {
	const media = (await clips())[4];
	const crop = () => (media.get()?.transform as { crop?: unknown }).crop;
	await assert.rejects(tools.editorSetCrop({ clipId: "media", ratio: "1:1" }), /size of this clip's source is not known/);
	const { project } = s();
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: [{ id: "file", name: "talk.mp4", type: "video", metadata: { width: 1920, height: 1080 } } as never] } } });
	await tools.editorSetCrop({ clipId: "media", ratio: "1:1" });
	assert.deepEqual(crop(), { x: 0.21875, y: 0, width: 0.5625, height: 1 });
	await tools.editorSetCrop({ clipId: "media", ratio: "4:3" });
	assert.deepEqual(crop(), { x: 0.125, y: 0, width: 0.75, height: 1 });
	// An edge beside it says more than the shape does.
	await tools.editorSetCrop({ clipId: "media", ratio: "1:1", width: 0.5 });
	assert.deepEqual(crop(), { x: 0.125, y: 0, width: 0.5, height: 1 });
	await assert.rejects(tools.editorSetCrop({ clipId: "media", ratio: "2:1" }), /ratio must be one of/);
});

/** What is drawn of a shape: its fill and its outline, null for none. Read from the clip, and from what a save keeps of it. */
function drawn(clipId: string) {
	const saved = (s().project as unknown as { _shotstack: { shapeClipData: Record<string, never> } })._shotstack.shapeClipData[clipId];
	return [graphicsEngine.getShapeClip(clipId), shapeClipFromSideband(clipId, saved)].map((clip) => {
		const { fill, stroke } = clip?.style ?? {};
		const shown = stroke && stroke.width > 0 && stroke.opacity > 0 && stroke.color !== "transparent";
		return [!fill || fill.type === "none" || fill.opacity === 0 ? null : fill.color, shown ? `${stroke.color} ${stroke.width}` : null].join(" / ");
	});
}
const both = (what: string) => [what, what];

test("a sound that cannot be done as a whole stays as it was", async () => {
	await clips();
	const voices = await lane("video");
	const media = () => s().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === "media");
	const { project } = s();
	const voice = { ...media(), id: "voice", mediaId: "said", trackId: voices };
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items: [{ id: "said", blob: new Blob(["said"]) } as never] },
			timeline: { ...project.timeline, tracks: project.timeline.tracks.map((t) => (t.id === voices ? { ...t, clips: [voice as never] } : t)) },
		},
	});
	let loud = 0;
	const had = (globalThis as { AudioContext?: unknown }).AudioContext;
	(globalThis as { AudioContext?: unknown }).AudioContext = class {
		decodeAudioData = async () => ({ sampleRate: 8000, length: 40000, numberOfChannels: 1, getChannelData: () => new Float32Array(40000).fill(loud) });
	};
	try {
		await tools.editorSetAudio({ clipId: "media", effects: [{ type: "reverb" }] });
		const before = JSON.stringify(media());
		// "Music is too loud when they talk" came with both. It was told as failed, and the music was twice as loud (2026-12-31).
		await assert.rejects(tools.editorSetAudio({ clipId: "media", volume: 2, ducking: { sourceTrackId: voices } }), /No audio above the detection threshold/);
		await assert.rejects(tools.editorSetAudio({ clipId: "media", volume: 2, pan: 1, effects: [{ type: "no such" }] }), /effects/);
		await assert.rejects(tools.editorSetAudio({ clipId: "media", volume: 2, volumeAutomation: [{ time: 1 }] }), /volumeAutomation/);
		await assert.rejects(tools.editorSetAudio({ clipId: "media", volume: 2, pan: "left" }), /pan/);
		assert.equal(JSON.stringify(media()), before);
		loud = 0.5;
		const done = await tools.editorSetAudio({ clipId: "media", volume: 0.8, ducking: { sourceTrackId: voices } });
		assert.deepEqual([done.applied, done.volume, done.effects.map(({ type }) => type)], [["volume", "ducking"], 0.8, ["reverb", "ducking"]]);
		assert.ok(done.automationPointCount > 0);
	} finally {
		(globalThis as { AudioContext?: unknown }).AudioContext = had;
	}
});

test("a shape an AI app adds has an outline only when it asks for one", async () => {
	const add = async (args: Record<string, unknown>) => ((await tools.editorAddShape({ shape: "rectangle", ...args })) as { clipId: string }).clipId;
	const looks = async (args: Record<string, unknown>) => drawn(await add(args));
	assert.deepEqual(await looks({ fill: "#ffcc00" }), both("#ffcc00 / "));
	assert.deepEqual(await looks({ shape: "circle" }), both("#3b82f6 / "));
	// Asked for: in full, by colour alone, by width alone, and by a shape with no fill.
	assert.deepEqual(await looks({ fill: "#ffcc00", stroke: "#ff0000", strokeWidth: 6 }), both("#ffcc00 / #ff0000 6"));
	assert.deepEqual(await looks({ fill: "#ffcc00", stroke: "#ff0000" }), both("#ffcc00 / #ff0000 2"));
	assert.deepEqual(await looks({ fill: "#ffcc00", strokeWidth: 6 }), both("#ffcc00 / #1d4ed8 6"));
	assert.deepEqual(await looks({ fill: "none" }), both(" / #1d4ed8 2"));
	assert.deepEqual(await looks({ fill: "none", stroke: "#ff0000" }), both(" / #ff0000 2"));
	// A line has only its outline to be seen by, so that has the colour asked for.
	assert.deepEqual(await looks({ shape: "line" }), both("#3b82f6 / #1d4ed8 2"));
	assert.deepEqual(await looks({ shape: "line", fill: "#ffcc00", strokeWidth: 8 }), both("#ffcc00 / #ffcc00 8"));
});

test("restyled, a shape without an outline can be given one, and is never left with nothing", async () => {
	const plain = async (args: Record<string, unknown>) => {
		const { clipId } = (await tools.editorAddShape({ shape: "rectangle", fill: "#ffcc00" })) as { clipId: string };
		await tools.editorAddShape({ op: "restyle", clipId, ...args });
		return drawn(clipId);
	};
	assert.deepEqual(await plain({ fill: "#00ff00" }), both("#00ff00 / "));
	assert.deepEqual(await plain({ stroke: "#ff0000" }), both("#ffcc00 / #ff0000 2"));
	assert.deepEqual(await plain({ fill: "none" }), both(" / #ffcc00 2"));
});

test("a shape a person adds keeps the outline it always had", async () => {
	const id = s().createShapeClip(await lane("graphics"), 0, "rectangle", 5)?.id ?? "";
	assert.deepEqual(drawn(id), both("#3b82f6 / #1d4ed8 2"));
});
