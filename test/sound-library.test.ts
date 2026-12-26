/**
 * The built-in sound catalogue is synthesized in the tab. All of it was made
 * before anything could be listed: 89 seconds on a person's own small machine
 * for an AI app's first look, and 167 MB held for the sounds nobody used.
 *
 *   pnpm exec tsx --test test/sound-library.test.ts
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

let made = 0;
let failNext = false;
const buffer = { numberOfChannels: 2, sampleRate: 44100, length: 3, getChannelData: () => new Float32Array(3) };
/** Stands in for every audio node: any setting is taken, any call gives a node. */
const node: unknown = new Proxy(() => node, { get: () => node, set: () => true });
Object.assign(globalThis, {
	OfflineAudioContext: function OfflineAudioContext() {
		made++;
		const context: Record<PropertyKey, unknown> = {
			sampleRate: buffer.sampleRate,
			createBuffer: () => buffer,
			startRendering: async () => {
				if (!failNext) return buffer;
				failNext = false;
				throw new Error("out of memory");
			},
		};
		return new Proxy(context, { get: (own, key) => (key in own ? own[key] : node) });
	},
});

async function library() {
	const { SoundLibraryEngine } = await import("../packages/actioneditor-core/src/audio/sound-library-engine");
	const { getSoundGenerator } = await import("../packages/actioneditor-core/src/audio/sound-generator");
	getSoundGenerator().dispose();
	return new SoundLibraryEngine();
}

beforeEach(() => {
	made = 0;
	failNext = false;
});

test("an AI app looks through the catalogue without any audio being made", async () => {
	const { editorAddSound } = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
	const out = (await editorAddSound({} as never, { op: "list", category: "music", search: "epic" })) as {
		sounds: Array<{ soundId: string; durationSec: number }>;
	};
	assert.ok(out.sounds.some((s) => s.soundId === "music-epic-moment" && s.durationSec === 16), "with its real length");
	assert.equal(made, 0);
});

test("a sound's audio is made once, when it is first used, and a failed try is made again", async () => {
	const engine = await library();
	const [first, second] = await Promise.all([engine.getSoundBlob("sfx-ui-click-1"), engine.getSoundBlob("sfx-ui-click-1")]);
	assert.equal(first?.type, "audio/wav");
	assert.equal(first, second);
	assert.equal(made, 1, "that sound alone");

	const error = console.error;
	console.error = () => {};
	try {
		failNext = true;
		assert.equal(await engine.getSoundBlob("sfx-ui-tap-1"), null);
	} finally {
		console.error = error;
	}
	assert.ok(await engine.getSoundBlob("sfx-ui-tap-1"));
	assert.equal(await engine.getSoundBlob("no-such-sound"), null);
});

test("the sound output is opened by the click itself, before the sound is made", async () => {
	const engine = await library();
	let opened = 0;
	let woken = 0;
	class AudioContext {
		state = "suspended";
		destination = node;
		constructor() {
			opened++;
		}
		resume = async () => {
			woken++;
		};
		createGain = () => node;
		decodeAudioData = async () => "decoded";
		createBufferSource = () => ({ connect() {}, disconnect() {}, stop() {}, start() {} });
	}
	Object.assign(globalThis, { AudioContext });
	const click = engine.getSound("sfx-ui-click-1");
	assert.ok(click);
	const play = engine.previewSound(click);
	assert.deepEqual([opened, woken], [1, 1], "in the same turn as the click");
	await play;
	const again = engine.previewSound(click);
	assert.deepEqual([opened, woken], [1, 2], "one output, woken when the browser had put it to sleep");
	await again;
});

test("a sound that took a while to make does not start over the one picked after it", async () => {
	const engine = await library();
	const started: unknown[] = [];
	const decode: Array<(audio: unknown) => void> = [];
	class AudioContext {
		destination = node;
		createGain = () => node;
		decodeAudioData = () => new Promise((done) => decode.push(done));
		createBufferSource = () => {
			const source = { buffer: null as unknown, connect() {}, disconnect() {}, stop() {}, start: () => started.push(source.buffer) };
			return source;
		};
	}
	Object.assign(globalThis, { AudioContext });
	const [slow, quick] = [engine.getSound("music-epic-moment"), engine.getSound("sfx-ui-click-1")];
	assert.ok(slow && quick);
	const plays = [engine.previewSound(slow), engine.previewSound(quick)];
	for (let i = 0; i < 1000 && decode.length < 2; i++) await new Promise((done) => setTimeout(done, 1));
	assert.equal(decode.length, 2);
	decode[1]("quick");
	decode[0]("slow");
	await Promise.all(plays);
	assert.deepEqual(started, ["quick"]);
});
