/**
 * One call of an editor tool is one step to take back, however soon the next one comes, on the real tools, project store
 * and engines. A script of an AI, or calls that an AI app sends side by side, follow each other within milliseconds: two
 * rows added within a tenth of a second counted as one gesture, and one undo took the title away with the star that was
 * added after it; up to 0.6 seconds apart, the second undo changed nothing that anybody could see (2026-12-31).
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { oneUndoStep } from "../lib/ai-director/open-video";
import * as tools from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { clipLook } from "../packages/actioneditor-editor/services/mcp-editor-ops/clip-look";
import { ensureDefaultMcpRelayHandlers, getMcpRelayHandler } from "../packages/actioneditor-editor/services/mcp-relay-client";
import { ownUndoSteps } from "../packages/actioneditor-editor/services/undo-step";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { store } from "./helpers/graphics-store";

beforeEach(async () => {
	await ensureDefaultMcpRelayHandlers();
	await store().createNewProject("Steps", { width: 1080, height: 1920, frameRate: 30 });
});

const call = async (tool: string, args: Record<string, unknown>) => {
	const run = getMcpRelayHandler(tool);
	assert.ok(run, tool);
	return (await run(args, () => {})) as { clipId: string };
};

/** The video as it is told: every row with its clips, how they look and move, and the markers. */
const video = async () => {
	const { tracks } = (await tools.editorState()) as { tracks: Array<{ type: string; clips: Array<{ id: string; kind: string; text?: string; start: number; duration: number }> }> };
	const clips = tracks.map(({ type, clips: own }) => `${type}: ${[...own].sort((a, b) => a.start - b.start).map((c) => JSON.stringify([c.kind, c.text, c.start, c.duration, clipLook(useProjectStore, c.id)])).join(" ")}`);
	return [...clips, `markers ${store().project.timeline.markers.length}`];
};
const SVG = '<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
const LOTTIE = { v: "5", fr: 30, ip: 0, op: 90, w: 10, h: 10, layers: [] };

/** Calls in a row, with the video after each, and then one undo and one redo for each of them. */
async function stepByStep(calls: Array<[string, (ids: string[]) => Record<string, unknown>]>, pause = 0) {
	const seen = [await video()];
	const ids: string[] = [];
	for (const [tool, args] of calls) {
		ids.push((await call(tool, args(ids))).clipId);
		seen.push(await video());
		if (pause) await new Promise((resolve) => setTimeout(resolve, pause));
	}
	for (let i = calls.length; i > 0; i--) {
		await store().undo();
		assert.deepEqual(await video(), seen[i - 1], `undo of ${i}. ${calls[i - 1][0]}`);
	}
	assert.equal(store().canUndo(), false, "nothing is left to take back");
	for (let i = 1; i <= calls.length; i++) {
		await store().redo();
		assert.deepEqual(await video(), seen[i], `redo of ${i}. ${calls[i - 1][0]}`);
	}
}

for (const pause of [0, 200]) {
	test(`a title and a star ${pause} ms apart are two steps`, () =>
		stepByStep([
			["editor_add_text", () => ({ text: "Big sale", start: 0, duration: 4, color: "#ffcc00", y: 0.2, animation: "fade" })],
			["editor_add_shape", () => ({ shape: "star", start: 0, duration: 4, fill: "#00c2a8", x: 0.3 })],
		], pause));
}

test("ten calls in one script are ten steps", () =>
	stepByStep([
		["editor_add_text", () => ({ text: "Big sale", start: 0, duration: 4 })],
		["editor_set_text", ([title]) => ({ clipId: title, text: "Huge sale", color: "#e5484d", fontSize: 120 })],
		["editor_set_props", ([title]) => ({ clipId: title, x: 0.5, y: 0.15, scale: 0.9, opacity: 0.9 })],
		["editor_set_transition", ([title]) => ({ clipId: title, entry: "fade", exit: "fade" })],
		["editor_add_shape", () => ({ shape: "star", start: 1, duration: 3, x: 0.3 })],
		["editor_add_svg", () => ({ svg: SVG, start: 1, duration: 3 })],
		["editor_add_lottie", () => ({ json: LOTTIE, start: 0, duration: 3 })],
		["editor_add_lottie", () => ({ json: LOTTIE, start: 3, duration: 3 })],
		["editor_add_marker", () => ({ time: 2, label: "Here" })],
		["editor_edit_clip", ([title]) => ({ op: "delete", clipId: title })],
	]));

/** Twelve seconds of footage on a row, as it stands after it was added. */
function footage() {
	const { project } = store();
	const transform = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };
	const clip = { id: "beach", mediaId: "film", trackId: "row", startTime: 0, duration: 12, inPoint: 0, outPoint: 12, effects: [], audioEffects: [], transform, volume: 1, keyframes: [] };
	const film = { id: "film", name: "film.mp4", type: "video", metadata: { width: 1080, height: 1920, duration: 60, channels: 2 }, blob: null, fileHandle: null };
	const row = { id: "row", type: "video", name: "Video 1", clips: [clip], transitions: [], locked: false, hidden: false, muted: false, solo: false };
	useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: [film] as never }, timeline: { ...project.timeline, duration: 12, tracks: [row] as never } } });
}
const last = () => [...(store().project.timeline.tracks.find((t) => t.id === "row")?.clips ?? [])].sort((a, b) => b.startTime - a.startTime)[0].id;

test("cuts, speed, sound and movement of footage are one step for each call", async () => {
	footage();
	await stepByStep([
		["editor_edit_clip", () => ({ op: "split", clipId: "beach", time: 4 })],
		["editor_set_audio", () => ({ clipId: "beach", volume: 0.3, fadeIn: 1, fadeOut: 1 })],
		["editor_set_props", () => ({ clipId: "beach", x: 0.4, y: 0.6, scale: 1.2, opacity: 0.8 })],
		["editor_set_keyframes", () => ({ clipId: "beach", keyframes: [{ property: "rotation", time: 0, value: 0 }, { property: "rotation", time: 2, value: 10 }] })],
		["editor_set_transition", () => ({ clipId: "beach", entry: "fade", exit: "fade" })],
		["editor_set_speed", () => ({ clipId: last(), speed: 2 })],
		["editor_add_text", () => ({ text: "Big sale", start: 0, duration: 4 })],
		["editor_edit_clip", () => ({ op: "delete", clipId: last() })],
	]);
});

test("a call that waits for a machine does not take in what the person does meanwhile", async (t) => {
	const { clipId } = await call("editor_add_text", { text: "Big sale", start: 0, duration: 4 });
	let ready = () => {};
	// A clip made longer than its file: the missing part is cut and sharpened on a graphics machine first.
	const waiting = new Promise<void>((resolve) => {
		ready = resolve;
	});
	const { editor_edit_clip: longer } = ownUndoSteps([["editor_edit_clip", () => waiting]]);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const run = longer({}, () => {});
	while (!store().actionHistory.getCurrentGroupId()) await new Promise((resolve) => setImmediate(resolve));
	t.mock.timers.tick(5000);
	const byHand = [await video()];
	for (const change of [() => store().addMarker(2, "Here"), () => store().updateTextContent(clipId, "Huge sale")]) {
		change();
		t.mock.timers.tick(1000);
		byHand.push(await video());
	}
	ready();
	await run;
	for (const was of [byHand[1], byHand[0]]) {
		await store().undo();
		assert.deepEqual(await video(), was);
	}
});

test("a message to the Director is one step, and what the person changes while it thinks is theirs", async () => {
	const { clipId } = await call("editor_add_text", { text: "Big sale", start: 0, duration: 4 });
	const before = await video();
	const message = async (meanwhile = () => {}) => {
		const step = oneUndoStep();
		for (const [tool, args] of [["editor_set_text", { color: "#e5484d" }], ["editor_set_props", { y: 0.2 }]] as const) {
			await step.before(tool);
			await call(tool, { clipId, ...args });
			await step.after(tool);
			meanwhile();
		}
		step.end();
		return video();
	};
	const after = await message();
	await store().undo();
	assert.deepEqual(await video(), before);
	await store().redo();
	assert.deepEqual(await video(), after);
	await store().undo();

	let edits = 0;
	await message(() => {
		if (edits++ === 0) store().updateTextContent(clipId, "Huge sale");
	});
	await store().undo();
	assert.match((await video()).join(), /Huge sale.*#e5484d/, "the rest of the message goes, their words stay");
	await store().undo();
	assert.match((await video()).join(), /Big sale.*#e5484d/);
	await store().undo();
	assert.deepEqual(await video(), before);
});
