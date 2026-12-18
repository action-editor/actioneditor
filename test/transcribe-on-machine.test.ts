/**
 * Transcribe on one of the person's own machines (their desktop app or their
 * Hugging Face Space): the pick, what is sent, and what a failure does.
 */

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const store = new Map<string, string>();
const target = new EventTarget();
const g = globalThis as Record<string, unknown>;
g.localStorage = {
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => void store.set(k, v),
	removeItem: (k: string) => void store.delete(k),
};
g.window = Object.assign(target, { localStorage: g.localStorage });

const NODE = "abcdefghijklmnopqrstuvwxyz";

beforeEach(() => store.clear());

const load = async () => ({
	spaces: await import("../lib/node-link/browser-spaces"),
	pick: await import("../lib/transcript/machine-pick"),
	peer: await import("../packages/actioneditor-editor/services/peer-transcribe"),
});

test("the pick is a linked machine, and unlinking it clears the way back to the account's setting", async () => {
	const { spaces, pick } = await load();
	assert.equal(pick.pickedTranscribeMachine(), null);
	spaces.saveLinkedSpace({ url: "https://a-b.hf.space", nodeId: NODE, name: "My Space" });
	let told = 0;
	const stop = pick.subscribeTranscribeMachines(() => told++);
	pick.pickTranscribeMachine(NODE);
	assert.equal(pick.pickedTranscribeMachine()?.name, "My Space");
	assert.equal(told, 1);
	spaces.forgetLinkedSpace("https://a-b.hf.space");
	assert.equal(pick.pickedTranscribeMachine(), null, "no longer linked: not a pick");
	stop();
});

test("a machine whose last hello had no captions tool is not offered", async () => {
	const { spaces, pick } = await load();
	spaces.saveLinkedSpace({ url: "https://a-b.hf.space", nodeId: NODE, name: "My Space" });
	assert.equal(pick.transcribeMachines().length, 1, "not asked yet: offered");
	spaces.updateLinkedSpace("https://a-b.hf.space", () => ({ tools: ["editor_export_video"] }));
	assert.equal(pick.transcribeMachines().length, 0);
});

const space = { url: "https://a-b.hf.space", nodeId: NODE, name: "My Space", addedAt: 0 };

test("a video's sound is sent, not the video; every part lands on the source's clock", async () => {
	const { peer } = await load();
	const sent: string[] = [];
	const result = await peer.transcribeOnMachine(
		{
			space,
			url: "p1",
			mediaType: "video",
			parts: [
				{ url: "p1", startSec: 0 },
				{ url: "p2", startSec: 100, overlapSec: 0 },
			],
			totalDurationSec: 160,
		},
		{
			fetchBlob: async (url) => new Blob([url], { type: "video/mp4" }),
			extractAudio: async () => new Blob(["sound"], { type: "audio/mp4" }),
			hear: async ({ blob }) => {
				sent.push(blob.type);
				return [{ text: sent.length === 1 ? "hello" : "again", start: 1, end: 2 }];
			},
		},
	);
	assert.deepEqual(sent, ["audio/mp4", "audio/mp4"]);
	assert.deepEqual(result.words.map((w) => [w.text, w.start]), [["hello", 1], ["again", 101]]);
	assert.equal(result.duration_sec, 160);
});

test("no sound track taken out: the video goes; no words and a refusal are failures", async () => {
	const { peer } = await load();
	const run = (hear: () => Promise<Array<{ text: string; start: number; end: number }>>, types: string[] = []) =>
		peer.transcribeOnMachine(
			{ space, url: "u", mediaType: "video" },
			{
				// Storage often answers with no usable type; the machine picks a track by it.
				fetchBlob: async () => new Blob(["x"], { type: "application/octet-stream" }),
				extractAudio: async () => null,
				hear: ({ blob }) => {
					types.push(blob.type);
					return hear();
				},
			},
		);
	const types: string[] = [];
	await assert.rejects(run(async () => [], types), /No words were heard/);
	assert.deepEqual(types, ["video/mp4"]);
	await assert.rejects(
		run(async () => {
			throw new Error("The Space is paused");
		}),
		/The Space is paused/,
	);
});
