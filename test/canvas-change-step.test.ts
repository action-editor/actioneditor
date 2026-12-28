/**
 * A new canvas size takes everything on the canvas with it, as one undo step. It sized the titles and
 * graphics from the lists a project was opened with: in a reopened project their new words, places and
 * animation went, and whatever was added since was gone; in a new one they kept their old size. Undo put
 * back the canvas alone. Run on the real project store and engines.
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { getMotionTrackingEngine, graphicsEngine, titleEngine } from "@actioneditor/core";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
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
beforeEach(() => s().createNewProject("Canvas", { width: 1920, height: 1080, frameRate: 30 }));

const key = (property: string, time: number, value: number) => ({ id: `${property}@${time}`, time, property, value, easing: "linear" }) as never;

/** Steps are put in order by their time, to the millisecond: a moment passes between two, as between a person's. */
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

async function lane(type: "text" | "graphics" | "video") {
	const had = new Set(s().project.timeline.tracks.map((t) => t.id));
	await s().addTrack(type);
	return s().project.timeline.tracks.find((t) => !had.has(t.id))?.id ?? "";
}

/** A clip of footage moved off the middle, its place animated. */
async function footage() {
	const trackId = await lane("video");
	const clip = {
		id: "shot", mediaId: "file", trackId, startTime: 0, duration: 5, inPoint: 0, outPoint: 5, volume: 1, effects: [], audioEffects: [],
		transform: { position: { x: 100, y: -40 }, scale: { x: 0.5, y: 0.5 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
		keyframes: [key("position.x", 0, 100), key("position.x", 2, 300)],
	};
	const { project } = s();
	const tracks = project.timeline.tracks.map((t) => (t.id === trackId ? { ...t, clips: [clip as never] } : t));
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks } } });
}

const shot = () => s().project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === "shot");
/** All that is on the canvas, as a save would read it. */
const canvas = () => {
	const { project } = s();
	const now = {
		size: [project.settings.width, project.settings.height],
		clips: project.timeline.tracks.map((t) => t.clips),
		captions: project.timeline.subtitles,
		texts: titleEngine.getAllTextClips(),
		shapes: graphicsEngine.getAllShapeClips(),
		pins: getMotionTrackingEngine().serializeState().attachments,
		masks: useEngineStore.getState().maskEngine?.getDimensions(),
	};
	return JSON.parse(JSON.stringify(now)) as typeof now;
};

test("in a reopened project the titles and graphics stay as they are now", async () => {
	const texts = await lane("text");
	const graphics = await lane("graphics");
	const title = s().createTextClip(texts, 0, "First words", 5, { fontSize: 48 });
	const gone = s().createTextClip(texts, 5, "Taken out later", 5, { fontSize: 48 });
	s().loadProject(structuredClone(s().getFullProject()));

	s().updateTextContent(title?.id ?? "", "New words");
	s().updateTextTransform(title?.id ?? "", { position: { x: 0.2, y: 0.3 } });
	s().updateTextClipKeyframes(title?.id ?? "", [key("opacity", 0, 0)]);
	s().createTextClip(texts, 10, "Added since", 5, { fontSize: 48 });
	s().createShapeClip(graphics, 0, "rectangle", 5);
	s().deleteTextClip(gone?.id ?? "");
	await s().updateSettings({ width: 1080, height: 1080 });

	assert.deepEqual(
		titleEngine.getAllTextClips().map((c) => [c.text, c.transform.position.x, c.keyframes.length, c.transform.scale.x]),
		[["New words", 0.2, 1, 0.75], ["Added since", 0.5, 0, 0.75]],
	);
	assert.equal(graphicsEngine.getAllShapeClips()[0]?.transform.scale.x, 0.75);
});

test("in a new project they are sized for the canvas too, an animated size included", async () => {
	const title = s().createTextClip(await lane("text"), 0, "Hello", 5, { fontSize: 48 });
	s().updateTextClipKeyframes(title?.id ?? "", [key("scale.x", 0, 2), key("scale.y", 0, 2), key("position.x", 0, 0.4)]);
	await s().updateSettings({ width: 1080, height: 1080 });
	const now = titleEngine.getTextClip(title?.id ?? "");
	assert.equal(now?.transform.scale.x, 0.75);
	assert.deepEqual(now?.keyframes.map((k) => [k.property, k.value]), [["scale.x", 1.5], ["scale.y", 1.5], ["position.x", 0.4]]);
});

test("one undo puts the canvas and everything on it back, one redo does it all again", async () => {
	await footage();
	s().createTextClip(await lane("text"), 0, "Hello", 5, { fontSize: 48 });
	s().createShapeClip(await lane("graphics"), 0, "rectangle", 5);
	await s().addSubtitles([{ id: "line", text: "A line", startTime: 0, endTime: 1, style: { fontSize: 40 } } as never]);
	await useEngineStore.getState().getMaskEngine();
	await s().updateSettings({ width: 1280, height: 720 });
	getMotionTrackingEngine().loadState({
		tracks: [{ trackId: "path", clipId: "shot", frameRate: 30, region: { x: 0, y: 0, width: 9, height: 9 }, keyframes: [], confidence: [], lostFrames: [] }],
		attachments: [{ elementId: "label", trackId: "path", offset: { x: 60, y: -20 }, applyScale: true, applyRotation: true }],
	});

	const wide = canvas();
	await later();
	await s().updateSettings({ width: 1920, height: 1080 });
	const large = canvas();
	const at = shot();
	assert.deepEqual([at?.transform.position.x ?? 0, at?.transform.position.y ?? 0, ...(at?.keyframes ?? []).map((k) => k.value as number)].map(Math.round), [100, -40, 100, 300]);
	assert.deepEqual([large.pins[0]?.offset, large.masks], [{ x: 90, y: -30 }, { width: 1920, height: 1080 }]);

	await s().undo();
	assert.deepEqual(canvas(), wide);
	await s().redo();
	assert.deepEqual(canvas(), large);
	await s().undo();
	assert.deepEqual(canvas(), wide);
});

test("a canvas change among other edits of one step is undone and redone exactly", async () => {
	await footage();
	const texts = await lane("text");
	const title = s().createTextClip(texts, 0, "Hello", 5, { fontSize: 48 });
	const start = canvas();
	await later();

	// As the assistant does it: one step for all it changed.
	s().actionHistory.beginGroup("AI: make it square");
	s().updateTextContent(title?.id ?? "", "Hello there");
	await s().updateSettings({ width: 1080, height: 1080 });
	s().updateTextTransform(title?.id ?? "", { scale: { x: 1.2, y: 1.2 } });
	s().createTextClip(texts, 5, "Second", 5, { fontSize: 48 });
	await s().moveClip("shot", 1);
	s().actionHistory.endGroup();
	const end = canvas();

	await s().undo();
	assert.deepEqual(canvas(), start);
	await s().redo();
	assert.deepEqual(canvas(), end);
});

test("an edit made just before the canvas change stays a step of its own", async () => {
	const title = s().createTextClip(await lane("text"), 0, "Hello", 5, { fontSize: 48 });
	// Right after its own creation an edit is part of that.
	s().createShapeClip(await lane("graphics"), 0, "rectangle", 5);
	await later();
	s().updateTextContent(title?.id ?? "", "Hello there");
	const typed = canvas();
	await later();
	await s().updateSettings({ width: 1080, height: 1080 });
	await s().undo();
	assert.deepEqual(canvas(), typed);
	await s().undo();
	assert.equal(titleEngine.getTextClip(title?.id ?? "")?.text, "Hello");
	await s().redo();
	assert.deepEqual(canvas(), typed);
});
