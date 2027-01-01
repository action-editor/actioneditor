/**
 * Music and sounds from the built-in library, asked for by what they are. An id cannot be guessed, and an `add` that
 * said "music, upbeat" failed for want of one (Qwen 3.5 4B, 2026-12-31); 16 seconds of music under a longer video
 * fell silent after them. On the real library, tool and project store; the files are stand-ins.
 *
 *   pnpm exec tsx --test test/sound-choice.test.ts
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { oneUndoStep } from "../lib/ai-director/open-video";
import { SoundLibraryEngine } from "../packages/actioneditor-core/src/audio/sound-library-engine";
import { editorAddSound, editorEditClip } from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { soundAsSaid } from "../packages/actioneditor-editor/services/mcp-editor-ops/sound-choice";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { store } from "./helpers/graphics-store";

/** Stands in for every audio node: any setting is taken, any call gives a node. */
const node: unknown = new Proxy(() => node, { get: () => node, set: () => true });
const silence = { numberOfChannels: 2, sampleRate: 44100, length: 3, getChannelData: () => new Float32Array(3) };
Object.assign(globalThis, {
	OfflineAudioContext: function OfflineAudioContext() {
		const own: Record<PropertyKey, unknown> = { sampleRate: 44100, createBuffer: () => silence, startRendering: async () => silence };
		return new Proxy(own, { get: (one, key) => (key in one ? one[key] : node) });
	},
});

const library = new SoundLibraryEngine();
const pick = (category: "music" | "sfx" | undefined, ...said: string[]) => soundAsSaid(library.search({ category }), said)?.name;

test("music by its kind and mood: a whole track before a loop", () => {
	assert.equal(pick("music", "upbeat"), "Let's Go");
	assert.equal(pick("music", "upbeat", "happy"), "Feel Good");
	assert.equal(pick("music", "calm"), "Peaceful Mind", "calm, and not calm and playful");
	assert.equal(pick("music", "lo-fi"), "Peaceful Mind");
	for (const said of ["hip-hop", "hip hop"]) assert.equal(pick("music", said), "Street Groove", said);
	assert.equal(pick("music", "cinematic"), "Epic Moment");
	assert.equal(pick("music", "dramatic"), "Dramatic Tension");
	assert.equal(pick("music", "jazz"), "Jazz Chords");
	assert.equal(pick("music"), "Peaceful Mind", "no kind is said: what is quiet under a voice");
	assert.equal(pick("music", "background music"), "Peaceful Mind");
});

test("a sound effect by its name before its tags, and none for one that is not there", () => {
	for (const [said, name] of [["whoosh", "Fast Whoosh"], ["click", "Click"], ["pop", "Pop"], ["ding", "Alert Ding"], ["punch sound", "Punch"], ["bell", "Notification"], ["glitch", "Glitch"]]) assert.equal(pick("sfx", said), name, said);
	assert.equal(pick(undefined, "pop"), "Pop", "and not Pop Rhythm");
	for (const said of ["applause", "birds", "dog barking", ""]) assert.equal(pick("sfx", said), undefined, said);
	assert.equal(pick("music", "sad"), undefined);
});

type Added = { name: string; clipId: string; clipIds?: string[]; trackId: string; duration: number };
const add = async (args: object) => (await editorAddSound({} as never, { op: "add", ...args })) as Added;
const heard = () => store().project.timeline.tracks.filter(({ type }) => type === "audio").map(({ clips }) => clips.map(({ startTime, duration, volume }) => [startTime, duration, volume]));

beforeEach(() => {
	store().createNewProject("Sounds", { width: 1080, height: 1920, frameRate: 30 });
	useProjectStore.setState({
		importMedia: async (file: File) => {
			const id = `sound-${store().project.mediaLibrary.items.length + 1}`;
			const { project } = store();
			const item = { id, name: file.name, type: "audio", metadata: { width: 0, height: 0, duration: 16 }, blob: null, fileHandle: null };
			useProjectStore.setState({ project: { ...project, mediaLibrary: { ...project.mediaLibrary, items: [...project.mediaLibrary.items, item] as never } } });
			return { success: true, actionId: id };
		},
	} as never);
});

test("what the model wrote is added now, and repeated for as long as it was asked for, in one undo", async () => {
	const added = await add({ category: "music", subcategory: "upbeat", mood: "energetic", start: 0, duration: 40, trackId: "track-2", volume: 0.3 });
	assert.equal(added.name, "Let's Go");
	assert.deepEqual(heard(), [[[0, 16, 0.3], [16, 16, 0.3], [32, 8, 0.3]]]);
	assert.equal(added.clipIds?.length, 3);
	assert.equal(added.clipId, added.clipIds?.[0]);
	assert.equal(store().project.mediaLibrary.items.length, 1, "one file for all of it");
	await store().undo();
	assert.deepEqual(heard().flat(), []);
});

test("repeated music fades in with its first piece and out with its last", async () => {
	const fades = () => store().project.timeline.tracks.filter(({ type }) => type === "audio").flatMap(({ clips }) => clips.map(({ fade }) => [fade?.fadeIn ?? 0, fade?.fadeOut ?? 0]));
	await add({ category: "music", search: "calm", start: 0, duration: 40, fadeIn: 1, fadeOut: 2 });
	assert.deepEqual(fades(), [[1, 0], [0, 0], [0, 2]]);
	await store().undo();
	assert.deepEqual(fades(), [], "in the same step");
	await add({ category: "music", search: "calm", start: 0, duration: 10, fadeOut: 2 });
	assert.deepEqual(fades(), [[0, 2]]);
});

test("other music and the end of the old one are one step to take back, unless the person edited in between", async () => {
	const names = () => store().project.timeline.tracks.filter(({ type }) => type === "audio").flatMap(({ clips }) => clips.map(({ mediaId }) => store().getMediaItem(mediaId)?.name));
	const old = await add({ category: "music", search: "upbeat" });
	const replaced = async (byHand?: () => void) => {
		const step = oneUndoStep();
		await step.before("editor_add_sound");
		await add({ category: "music", search: "calm" });
		await step.after("editor_add_sound");
		byHand?.();
		await step.before("editor_edit_clip");
		await editorEditClip({ op: "delete", clipIds: [old.clipId] });
		await step.after("editor_edit_clip");
		step.end();
	};
	await replaced();
	assert.deepEqual(names(), ["Peaceful Mind.wav"]);
	for (let walk = 0; walk < 2; walk++) {
		await store().undo();
		assert.deepEqual(names(), ["Let's Go.wav"], "both songs played after one undo");
		await store().redo();
		assert.deepEqual(names(), ["Peaceful Mind.wav"]);
	}
	await store().undo();
	await replaced(() => store().actionHistory.push({ type: "track/lock", id: "by-hand", timestamp: Date.now(), params: {} } as never));
	await store().undo();
	assert.deepEqual(names().sort(), ["Let's Go.wav", "Peaceful Mind.wav"], "what they did by hand is not taken back with it");
});

test("one sound at several places, as long as it is, and never repeated", async () => {
	const added = await add({ category: "sfx", search: "whoosh", start: [5.75, 11.75] });
	assert.deepEqual(heard(), [[[5.75, 0.5, 1], [11.75, 0.5, 1]]]);
	assert.equal(added.clipIds?.length, 2);
	await add({ category: "sfx", search: "click", start: 2, duration: 3 });
	assert.deepEqual(heard().flat().filter(([start]) => start === 2), [[2, 3, 1]]);
});

test("what cannot be added says what there is, and leaves nothing behind", async () => {
	await assert.rejects(add({}), /requires soundId, or what kind of sound it is/);
	await assert.rejects(add({ category: "sfx", search: "applause" }), /Nothing in the catalog fits "applause"\. There is: transitions, whoosh, impacts, ui,/);
	await assert.rejects(add({ category: "music", mood: "sad" }), /Nothing in the catalog fits "sad"\. There is: electronic, cinematic, pop/);
	await assert.rejects(add({ soundId: "music-happy" }), /No sound "music-happy" in the catalog/);
	await assert.rejects(add({ category: "music", duration: 18_000 }), /duration is in seconds/);
	assert.deepEqual([heard(), store().project.mediaLibrary.items.length], [[], 0]);
});
