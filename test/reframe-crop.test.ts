/**
 * A clip reframed automatically has a crop that moves, in keyframes. They decided what was drawn, so a
 * crop somebody set by hand was not seen in the exported video. It takes their place now, and each of
 * these steps is taken back by one undo. Run on the real project store.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { ReframeResult } from "@actioneditor/core";
import { applyReframeToClip } from "../lib/editor/automation";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";

const real = { log: console.log, canvas: globalThis.OffscreenCanvas };
const store = () => useProjectStore.getState();
const clip = () => store().project.timeline.tracks.flatMap((track) => track.clips)[0];
/** The crop at rest, and what the keyframes make of its left edge. */
const crop = () => ({ at: clip().transform.crop, moves: clip().keyframes.filter((k) => k.property === "crop.x").map((k) => k.value) });

before(async () => {
	installMemoryIndexedDb();
	console.log = () => {};
	// The mask engine makes one as it starts; nothing here draws.
	globalThis.OffscreenCanvas = class {
		getContext = () => ({});
	} as never;
	useEngineStore.setState({ initialized: true });
	store().createNewProject("Street", { width: 1920, height: 1080, frameRate: 30 });
	const { project } = store();
	const street = { id: "street", name: "street.png", type: "image", metadata: { width: 1920, height: 1080, duration: 5 }, blob: null, fileHandle: null };
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: [street] as never } } });
	await store().addTrack("image");
	await store().addClip(store().project.timeline.tracks[0].id, "street", 0);
});
after(() => {
	console.log = real.log;
	globalThis.OffscreenCanvas = real.canvas;
	useEngineStore.setState({ initialized: false });
});

/** A window of 9:16 that goes from here to there over four seconds. */
const reframe = (from: number, to: number) =>
	applyReframeToClip({
		clipId: clip().id,
		sourceWidth: 1920,
		sourceHeight: 1080,
		reframeResult: {
			success: true,
			outputWidth: 608,
			outputHeight: 1080,
			keyframes: [0, 4].map((time) => ({ time, cropX: time ? to : from, cropY: 0, cropWidth: 608, cropHeight: 1080, scale: 1 })),
		} as ReframeResult,
	});

test("a crop set by hand takes the place of a reframe, and one undo brings the reframe back", async () => {
	await reframe(192, 960);
	const reframed = crop();
	assert.deepEqual(reframed.moves, [0.1, 0.5]);

	store().updateClipTransform(clip().id, { position: { x: 40, y: 0 }, crop: clip().transform.crop && { ...clip().transform.crop } } as never);
	assert.deepEqual(crop(), reframed, "a change of something else leaves it");

	const byHand = { x: 0.3, y: 0, width: 0.3, height: 1 };
	store().updateClipTransform(clip().id, { crop: byHand });
	assert.deepEqual(crop(), { at: byHand, moves: [] });
	await store().undo();
	assert.deepEqual(crop(), reframed);

	store().updateClipTransform(clip().id, { crop: undefined });
	assert.deepEqual(crop(), { at: undefined, moves: [] }, "and so does taking the crop off");
	await store().undo();
	assert.deepEqual(crop(), reframed);
});

test("a second reframe is taken back in one step, to the first", async () => {
	const first = crop();
	await reframe(384, 768);
	const second = crop();
	assert.deepEqual(second.moves, [0.2, 0.4]);
	await store().undo();
	assert.deepEqual(crop(), first);
	await store().redo();
	assert.deepEqual(crop(), second);
});
