/**
 * A clip that plays faster, slower or backwards, cut in two and taken back: each
 * piece shows the footage that was there, and undo and redo give back exactly
 * what was. The halves used to be measured as if every clip played at 1x.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { getSpeedEngine } from "@actioneditor/core";
import * as tools from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { store } from "./helpers/graphics-store";

const transform = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };
const clip = (id: string, trackId: string, startTime: number) => ({ id, mediaId: "film", trackId, startTime, duration: 6, inPoint: 10, outPoint: 16, effects: [], audioEffects: [], keyframes: [], volume: 1, transform });
const clips = () => store().project.timeline.tracks.flatMap((track) => track.clips);
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** The second of the file a clip shows at a second of the video. */
const shownAt = (time: number) => {
	const one = clips().find(({ startTime, duration }) => time >= startTime && time < startTime + duration);
	assert.ok(one, `no clip at ${time}`);
	return Math.round((one.inPoint + getSpeedEngine().getSourceTimeAtPlaybackTime(one.id, time - one.startTime)) * 1000) / 1000;
};
/** All that a step changed: the clips and what the speed engine holds of them. */
const everything = () => JSON.stringify(clips().map((one) => ({ ...one, engine: getSpeedEngine().getClipSpeedData(one.id) ?? null })));

beforeEach(async () => {
	store().createNewProject("Retimed", { width: 1080, height: 1920, frameRate: 30 });
	getSpeedEngine().clear();
	await store().addTrack("video");
	await store().addTrack("audio");
	const { project } = store();
	const row = (kind: string) => project.timeline.tracks.find(({ type }) => type === kind)?.id ?? "";
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items: [{ id: "film", name: "film.mp4", type: "video", metadata: { width: 1080, height: 1920, duration: 60 }, blob: null, fileHandle: null }] as never },
			timeline: { ...project.timeline, tracks: project.timeline.tracks.map((track) => ({ ...track, clips: (track.id === row("video") ? [clip("picture", track.id, 0)] : track.id === row("audio") ? [clip("sound", track.id, 0)] : track.clips) as never })) },
		},
	});
});

test("both halves of a retimed clip show the footage that was there", async () => {
	for (const [speed, reversed, length] of [[2, false, 3], [0.5, false, 12], [1, true, 6], [2, true, 3]] as const) {
		getSpeedEngine().clear();
		await tools.editorSetSpeed({ clipId: "picture", speed, reversed });
		const at = [0, 0.2, 0.4, 0.6, 0.95].map((part) => part * length);
		const [before, was] = [at.map(shownAt), everything()];
		const cut = (await tools.editorEditClip({ op: "split", clipId: "picture", time: length / 2 })) as { clipIds: string[] };
		assert.equal(cut.clipIds.length, 2);
		assert.deepEqual(at.map(shownAt), before, `${speed}x${reversed ? ", reversed" : ""}`);
		const [first, last] = cut.clipIds.map((id) => clips().find((one) => one.id === id));
		assert.deepEqual([first?.duration, last?.duration, first?.outPoint === last?.inPoint || first?.inPoint === last?.outPoint], [length / 2, length / 2, true]);

		const then = everything();
		await store().undo();
		assert.equal(everything(), was, "one undo gives the whole clip back");
		await store().redo();
		assert.equal(everything(), then);
		await store().undo();
		await store().undo();
	}
});

test("an edit just before a cut or a trim stays its own through undo and redo", async () => {
	for (const second of [{ op: "split", time: 4 }, { op: "trim", outPoint: 14 }, { op: "duplicate" }]) {
		const was = everything();
		store().actionHistory.beginGroup("One request");
		await tools.editorSetProps({ clipId: "picture", scale: 0.8 });
		await tools.editorEditClip({ clipId: "picture", ...second });
		store().actionHistory.endGroup();
		const then = everything();
		await store().undo();
		assert.equal(everything(), was);
		await store().redo();
		assert.equal(everything(), then);
		await store().undo();
	}
});

test("one undo gives a clip and its separated sound their speed back together", async () => {
	const was = everything();
	for (const settle of [async () => {}, () => wait(700)]) {
		// As a slider does it: several changes, one step.
		for (const speed of [1.2, 1.6, 2]) store().setClipSpeed("picture", { speed });
		await settle();
		assert.deepEqual(clips().map(({ duration }) => duration), [3, 3]);
		await store().undo();
		assert.deepEqual(clips().map(({ id, duration, speed }) => [id, duration, speed ?? 1]), [["picture", 6, 1], ["sound", 6, 1]]);
		await store().redo();
		assert.deepEqual(clips().map(({ duration, speed }) => [duration, speed]), [[3, 2], [3, 2]]);
		await store().undo();
	}
	assert.deepEqual(JSON.parse(everything()).map(({ engine: _, ...one }: Record<string, unknown>) => one), JSON.parse(was).map(({ engine: _, ...one }: Record<string, unknown>) => one));
});

test("a held frame is one the clip plays, and nothing changes where there is none", async () => {
	const was = everything();
	// "Freeze the last frame" came as these (Qwen 3.5 4B, 2026-12-31): the clip was made ten times as long, no frame was held, and "ok" was the answer.
	for (const [args, says] of [
		[{ speed: 0, freezeFrames: [{ time: 5, duration: 2 }] }, /speed 0 is none.*freezeFrames/s],
		[{ speed: -1 }, /speed -1 is none/],
		[{ freezeFrames: [{ time: 6, duration: 2 }] }, /No frame of picture plays at 6 s.*6 s long.*trim/s],
		[{ speed: 2, freezeFrames: [{ time: 4, duration: 1 }] }, /No frame of picture plays at 4 s.*3 s long/s],
	] as const) {
		await assert.rejects(() => tools.editorSetSpeed({ clipId: "picture", ...args }), says, JSON.stringify(args));
		assert.equal(everything(), was, JSON.stringify(args));
	}
});

test("a held frame of a clip at twice its speed is the one that is seen there", async () => {
	await tools.editorSetSpeed({ clipId: "picture", speed: 2 });
	const seen = shownAt(1);
	assert.equal(seen, 12, "second 2 of the film's part, seen at second 1");
	await tools.editorSetSpeed({ clipId: "picture", freezeFrames: [{ time: 1, duration: 1 }] });
	const [held] = getSpeedEngine().getFreezeFrames("picture");
	const picture = clips().find(({ id }) => id === "picture");
	assert.equal(Math.round(((picture?.inPoint ?? 0) + held.sourceTime) * 1000) / 1000, seen);
});

test("a shake is put on and taken off, and taking off what is not there is no step", async () => {
	const steps = () => store().actionHistory.getUndoStackSize() + useProjectStore.getState().clipUndoStack.length;
	const [was, before] = [everything(), steps()];
	await tools.editorSetProps({ clipId: "picture", emphasis: "none" });
	assert.deepEqual([everything(), steps()], [was, before]);
	await tools.editorSetProps({ clipId: "picture", emphasis: "shake", emphasisIntensity: 0.5 });
	assert.equal(steps(), before + 1, "and putting one on is a step");
	const shakes = () => (clips().find(({ id }) => id === "picture") as { emphasisAnimation?: { type: string; intensity: number } }).emphasisAnimation;
	assert.deepEqual([shakes()?.type, shakes()?.intensity], ["shake", 0.5]);
	await tools.editorSetProps({ clipId: "picture", emphasis: "none" });
	assert.equal(shakes()?.type ?? "none", "none");
	await store().undo();
	assert.equal(shakes()?.type, "shake");
});
