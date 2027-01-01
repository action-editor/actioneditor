/**
 * One undo step can hold edits of several kinds: a canvas change, a clip's move, an effect, a pin. They
 * are kept on two stacks, and some are recorded a moment after they were made. An effect added right
 * after a clip was changed came back twice on redo, and a pin recorded late was undone before the clip it
 * followed, which then stayed moved. Every pair, and a fixed run of longer mixes, on the real stores.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { getMotionTrackingEngine, getSpeedEngine, graphicsEngine, titleEngine } from "@actioneditor/core";
import { getEffectsBridge } from "../packages/actioneditor-editor/bridges/effects-bridge";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { restoreEditHistory } from "../packages/actioneditor-editor/stores/history-persistence";
import { commitPendingClipHistory, useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";

const real = { log: console.log, warn: console.warn, canvas: globalThis.OffscreenCanvas };
const s = () => useProjectStore.getState();

before(() => {
	installMemoryIndexedDb();
	console.log = console.warn = () => {};
	globalThis.OffscreenCanvas = class {
		getContext = () => ({});
	} as never;
	useEngineStore.setState({ titleEngine, graphicsEngine } as never);
	// It needs a graphics context to draw; here it only keeps the list of effects.
	Object.assign(getEffectsBridge(), { initialized: true });
});
after(() => {
	Object.assign(console, { log: real.log, warn: real.warn });
	globalThis.OffscreenCanvas = real.canvas;
	useEngineStore.setState({ titleEngine: null, graphicsEngine: null, maskEngine: null } as never);
});

const clips = () => s().project.timeline.tracks.flatMap((t) => t.clips);
const clip = (id: string, trackId: string, startTime: number) => ({
	id, mediaId: "file", trackId, startTime, duration: 5, inPoint: 0, outPoint: 5, volume: 1, effects: [], audioEffects: [], keyframes: [],
	transform: { position: { x: 100, y: -40 }, scale: { x: 0.5, y: 0.5 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
});

/** All that the step may change. Normal speed is the same with and without a record of it. */
const state = () => {
	const { settings, timeline } = s().project;
	const speed = (id: string) => {
		const data = getSpeedEngine().getClipSpeedData(id);
		return !data || (data.baseSpeed === 1 && !data.reverse) ? null : data;
	};
	return JSON.parse(
		JSON.stringify({
			size: [settings.width, settings.height],
			tracks: timeline.tracks.map((t) => [
				t.id,
				[...t.clips].sort((a, b) => a.id.localeCompare(b.id)).map((c) => ({ ...c, speed: c.speed ?? 1, reversed: c.reversed ?? false })),
			]),
			captions: timeline.subtitles,
			pins: getMotionTrackingEngine().serializeState().attachments,
			texts: titleEngine.getAllTextClips(),
			speeds: ["a", "b"].map(speed),
		}),
	);
};

const EDITS: Record<string, (r: () => number) => unknown> = {
	canvas: (r) => s().updateSettings(r() < 0.5 ? { width: 1080, height: 1080 } : { width: 1280, height: 720 }),
	transform: (r) => s().updateClipTransform("a", { position: { x: Math.round(r() * 500), y: 7 } } as never),
	move: (r) => s().moveClip("a", 20 + Math.round(r() * 50)),
	trim: () => s().trimClip("a", 1, 4),
	effect: (r) => s().addVideoEffect("a", "brightness" as never, { value: r() }),
	// Adds one, changes the clip and takes the effect off again.
	takenOff: (r) => {
		const made = s().addVideoEffect("a", "contrast" as never, { value: 1.2 });
		s().updateClipTransform("a", { position: { x: 300 + Math.round(r() * 90), y: 9 } } as never);
		return s().removeVideoEffect("a", made?.id ?? "");
	},
	keys: (r) => s().updateClipKeyframes("a", [{ id: "k", time: 1, property: "position.x", value: Math.round(r() * 300), easing: "linear" } as never]),
	blend: () => s().updateClipBlendMode("a", "multiply" as never),
	speed: () => s().setClipSpeed("a", { speed: 2 }),
	sound: (r) => s().addAudioEffect("a", { id: `eq${r()}`, type: "gain", enabled: true, params: { value: 2 } } as never),
	words: (r) => s().updateTextContent(titleEngine.getAllTextClips()[0]?.id ?? "", `w${r()}`),
	caption: (r) => s().addSubtitles([{ id: `c${r()}`, text: "x", startTime: 0, endTime: 1, style: { fontSize: 40 } } as never]),
	pin: (r) => getMotionTrackingEngine().setTrackingOffset("label", { x: Math.round(r() * 90), y: 3 }),
	split: () => s().splitClip("a", (clips().find((c) => c.id === "a")?.startTime ?? 0) + 1),
	copy: () => s().duplicateClip("b"),
	lane: () => s().addTrack("graphics"),
};
const NAMES = Object.keys(EDITS);

function numbers(seed: number) {
	let n = seed;
	return () => {
		n = (n * 1664525 + 1013904223) >>> 0;
		return n / 2 ** 32;
	};
}

async function check(edits: string[], seed: number) {
	s().createNewProject("Mixed", { width: 1920, height: 1080, frameRate: 30 });
	await s().addTrack("video");
	const { project } = s();
	const tracks = project.timeline.tracks.map((t) => (t.type === "video" ? { ...t, clips: [clip("b", t.id, 0), clip("a", t.id, 10)] as never } : t));
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks } } });
	getMotionTrackingEngine().loadState({
		tracks: [{ trackId: "path", clipId: "b", frameRate: 30, region: { x: 0, y: 0, width: 9, height: 9 }, keyframes: [], confidence: [], lostFrames: [] }],
		attachments: [{ elementId: "label", trackId: "path", offset: { x: 60, y: -20 }, applyScale: true, applyRotation: true }],
	});
	await s().addTrack("text");
	s().createTextClip(s().project.timeline.tracks.find((t) => t.type === "text")?.id ?? "", 0, "Hi", 5, { fontSize: 48 });
	commitPendingClipHistory();

	const start = state();
	const r = numbers(seed);
	s().actionHistory.beginGroup("AI");
	for (const edit of edits) await EDITS[edit](r);
	s().actionHistory.endGroup();
	const end = state();
	assert.notDeepEqual(end, start, `${edits}: changes something`);
	for (const [what, step, want] of [["undo", "undo", start], ["redo", "redo", end], ["second undo", "undo", start]] as const) {
		await s()[step]();
		assert.deepEqual(state(), want, `${what} of ${edits.join(", ")}`);
	}
}

test("any two edits in one step are undone and redone exactly", async () => {
	for (const a of NAMES) for (const b of NAMES) await check([a, b], 5);
});

test("longer mixes are too", async () => {
	const r = numbers(77);
	for (let n = 0; n < 250; n++) await check(Array.from({ length: 3 + Math.floor(r() * 4) }, () => NAMES[Math.floor(r() * NAMES.length)]), n);
});

/** A project with one title, and its state as the step "before" it had another text. */
async function titled() {
	s().createNewProject("Titled", { width: 1920, height: 1080, frameRate: 30 });
	await s().addTrack("text");
	const trackId = s().project.timeline.tracks.find((t) => t.type === "text")?.id ?? "";
	s().createTextClip(trackId, 0, "One", 5, { fontSize: 48 });
	commitPendingClipHistory();
	const now = JSON.parse(JSON.stringify(titleEngine.getAllTextClips()[0]));
	useProjectStore.setState({ clipUndoStack: [], clipRedoStack: [] });
	s().actionHistory.clear();
	return { now, step: { type: "text", action: "property-change", clipId: now.id, trackId, clipData: { ...now, text: "Zero" }, beforeSnapshot: { ...now, text: "Zero" }, afterSnapshot: now } };
}
const text = () => titleEngine.getAllTextClips()[0]?.text;

test("a saved step from a computer whose clock is ahead is undone after the steps made since", async () => {
	for (const ahead of [-60_000, 60_000, 3_600_000]) {
		const { now, step } = await titled();
		assert.equal(restoreEditHistory(s() as never, JSON.stringify([{ ...step, timestamp: Date.now() + ahead }])), 1);
		s().updateTextContent(now.id, "Two");
		commitPendingClipHistory();
		await s().undo();
		assert.equal(text(), "One", `clock ${ahead} ms ahead, first undo`);
		await s().undo();
		assert.equal(text(), "Zero", `clock ${ahead} ms ahead, second undo`);
	}
});

test("a step recorded late keeps its place and its group when the list is full", async () => {
	const { step } = await titled();
	const entry = (n: number, timestamp: number) => ({ ...step, clipId: `c${n}`, timestamp }) as never;
	useProjectStore.setState({ clipUndoStack: Array.from({ length: 1000 }, (_, n) => entry(n, 1000 + n)) });
	s().actionHistory.beginGroup("AI");
	useProjectStore.setState({ clipUndoStack: [...s().clipUndoStack, entry(5000, 1998.5)] });
	s().actionHistory.endGroup();
	const stack = s().clipUndoStack;
	assert.equal(stack.length, 1000);
	assert.equal(stack[0].clipId, "c1", "the oldest step is the one let go");
	assert.deepEqual(stack.slice(-2).map((e) => e.clipId), ["c5000", "c999"]);
	assert.ok(stack.at(-2)?.groupId, "in its group");
});
