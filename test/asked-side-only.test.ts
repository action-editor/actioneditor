/**
 * What the editor's tools do and say beyond the request, on the real tools, project store and engines. An AI that was
 * asked to let two titles come in softly found them going out as well, while the answer said `exit: null`; it was told
 * that footage was missing and two library files were lost, in a video of titles on a coloured background with music;
 * and a sound's fades could be set and not read back (2026-12-31).
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import * as tools from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { clipLook } from "../packages/actioneditor-editor/services/mcp-editor-ops/clip-look";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { store } from "./helpers/graphics-store";

beforeEach(() => store().createNewProject("Sides", { width: 1080, height: 1920, frameRate: 30 }));

const title = async (args: Record<string, unknown> = {}) => ((await tools.editorAddText({ text: "Big sale", start: 0, duration: 5, ...args })) as { clipId: string }).clipId;
/** How long it takes to come in and to go out. */
const sides = (id: string) => {
	const own = store().getTextClip(id)?.animation;
	return [own?.inDuration ?? 0, own?.outDuration ?? 0];
};
const turn = (clipId: string, args: Record<string, unknown>) => tools.editorSetTransition({ clipId, ...args }) as Promise<{ entry: string | null; exit: string | null }>;

test("a new text goes out with an animation only when that is asked for", async () => {
	assert.deepEqual(sides(await title()), [0, 0]);
	assert.deepEqual(sides(await title({ animation: "fade" })), [0.6, 0]);
	assert.deepEqual(sides(await title({ animation: "fade", animationOut: false, animationOutDuration: 1 })), [0.6, 0]);
	assert.deepEqual(sides(await title({ animation: "fade", animationInDuration: 1, animationOut: true })), [1, 0.6]);
	assert.deepEqual(sides(await title({ animation: "fade", animationOutDuration: 1 })), [0.6, 1], "a length for it asks for it");
});

test("the side of a text that is not named stays as it is, and the answer names what is there", async () => {
	const comes = await title();
	assert.deepEqual(await turn(comes, { entry: "fade" }), { ok: true, clipId: comes, kind: "text", entry: "fade", exit: null });
	assert.deepEqual(sides(comes), [0.6, 0]);
	assert.deepEqual(await turn(comes, { exit: "fade", duration: 1 }), { ok: true, clipId: comes, kind: "text", entry: "fade", exit: "fade" });
	assert.deepEqual(sides(comes), [0.6, 1]);

	const leaves = await title();
	assert.deepEqual(await turn(leaves, { exit: "fade", duration: 1 }), { ok: true, clipId: leaves, kind: "text", entry: null, exit: "fade" });
	assert.deepEqual(sides(leaves), [0, 1]);

	// Taken off, it is no side that stays.
	await turn(comes, { entry: "none", exit: "none" });
	await turn(comes, { entry: "fade", duration: 0.4 });
	assert.deepEqual(sides(comes), [0.4, 0]);
	assert.deepEqual(await tools.editorAnimateText({ clipId: comes, preset: "pop" }), { ok: true, clipId: comes, preset: "pop", inDuration: 0.6, outDuration: 0.5 });
});

/** A file of the library, and with a row's kind a clip of it on such a row. */
const file = (id: string, type: "audio" | "image" | "video", on?: string) => {
	const { project } = store();
	const clip = { id: `${id}-clip`, mediaId: id, trackId: `${id}-row`, startTime: 0, duration: 5, inPoint: 0, outPoint: 5, effects: [], audioEffects: [], transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 }, volume: 1, keyframes: [] };
	const row = { id: `${id}-row`, type: on, name: id, clips: [clip], transitions: [], locked: false, hidden: false, muted: false, solo: false };
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items: [...project.mediaLibrary.items, { id, name: id, type, metadata: { duration: 5, width: 1080, height: 1920 }, blob: null, fileHandle: null }] as never },
			timeline: { ...project.timeline, tracks: [...project.timeline.tracks, ...(on ? [row] : [])] as never },
		},
	});
	return clip.id;
};
const warnings = async () => ((await tools.editorState()) as { warnings?: string[] }).warnings ?? [];

test("editor_state tells of lost files only where there are some, and leaves a video of graphics a video", async () => {
	await title();
	file("navy.png", "image", "background");
	file("calm.mp3", "audio", "audio");
	const [only, ...more] = await warnings();
	assert.match(only, /^No media clips on any video or image track\. Unless this video is made of graphics alone, its footage is missing/);
	assert.deepEqual(more, []);

	file("beach.mp4", "video");
	assert.match((await warnings())[1], /^1 media library item\(s\) exist but are not on the timeline/);
	file("harbour.mp4", "video", "video");
	assert.deepEqual(await warnings(), []);
});

test("how a clip comes, goes and sounds can be read back", async () => {
	const id = await title({ animation: "fade" });
	assert.equal(clipLook(useProjectStore, id).entry, "fade 0.6 s");
	assert.equal(clipLook(useProjectStore, id).exit, undefined);

	const song = file("calm.mp3", "audio", "audio");
	assert.deepEqual(clipLook(useProjectStore, song), {}, "all of it is as on every new clip");
	const { project } = store();
	const tracks = project.timeline.tracks.map((t) => ({ ...t, clips: t.clips.map((c) => (c.id === song ? { ...c, volume: 0.3, fade: { fadeIn: 1, fadeOut: 2 } } : c)) }));
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, tracks: tracks as never } } });
	assert.deepEqual(clipLook(useProjectStore, song), { volume: 0.3, fadeIn: 1, fadeOut: 2 });
	const read = (await tools.editorGetClip({ clipId: song })) as Record<string, unknown>;
	assert.deepEqual([read.volume, read.fadeIn, read.fadeOut], [0.3, 1, 2]);
});
