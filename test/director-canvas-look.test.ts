/**
 * "Does the title cover her face?" about the video that is open: stills of the
 * canvas go to the picture model and its answer is the reply. No model tried in
 * the browser looked (2026-12-30): they answered from the timeline, which knows
 * no faces, or searched the person's files.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { type CanvasLook, type CanvasState, canvasTimes, detectCanvasLook } from "../lib/ai-director/canvas-look";
import { detectFindRequest } from "../lib/ai-director/look";

test("a question about how the open video looks is a look at it", () => {
	const looks: Array<[string, Partial<CanvasLook>]> = [
		["Look at 3 seconds and tell me if the title covers her face", { times: [3], about: "title" }],
		["Does the title cover her face?", { times: [], about: "title" }],
		["Can you check if the title covers her face?", { times: [], about: "title" }],
		["Is her face hidden behind the title at 0:12?", { times: [12], about: "title" }],
		["Is the text cut off at the bottom?", { times: [], about: "text" }],
		["Is the text big enough to read on a phone?", { times: [], about: "text" }],
		["Are the captions too small to read?", { times: [], about: "captions" }],
		["Do the captions look good?", { times: [], about: "captions" }],
		["Can you see the logo at 5 seconds?", { times: [5], about: null }],
		["Is the logo visible at the end?", { times: [], edge: "end", about: null }],
		["Is the title in 9:16 cut off?", { times: [], about: "title" }],
		["What is on screen at 5 seconds?", { times: [5], about: null }],
		["What does the video look like at 0:12?", { times: [12], about: "whole" }],
		["Describe my video", { times: [], about: "whole" }],
		["What is in this video?", { times: [], about: "whole" }],
	];
	for (const [message, look] of looks) assert.deepEqual(detectCanvasLook(message), { question: message, ...look }, message);
});

test("an order, a how-question, a search or a question about the app is none", () => {
	for (const message of [
		"Check if the title covers her face and move it if so",
		"Does the title cover her face? Move it if so",
		"Make sure the title doesn't cover her face",
		"Put the logo behind the title",
		"Can you hide the title?",
		"Can you blur the background?",
		"Look at the video and add captions",
		"Is it possible to hide the captions?",
		"How do I make the title readable?",
		"Can I export in 4K?",
		"Does the export have a watermark?",
		"Is my video visible to everyone?",
		"Is there a clip where the title covers her face?",
		"What does she say at 0:12?",
		"Is the music too loud?",
		"Is the video too long?",
		"How does the AI look at my video?",
		"What does the title say?",
		"What does ripple delete do?",
		"What can you do?",
		"Is the video at https://example.com/a.mp4 too dark?",
	]) {
		assert.equal(detectCanvasLook(message), null, message);
	}
	assert.ok(detectFindRequest("Is there a clip where the title covers her face?", []), "that one searches the files");
});

test("the look is where the thing asked about is on screen", () => {
	const text = (start: number, duration: number) => ({ kind: "text", start, duration });
	const state: CanvasState = {
		duration: 20,
		tracks: [
			{ type: "text", clips: [text(10, 9), text(0, 4)] },
			{ type: "video", clips: [{ kind: "media", start: 0, duration: 20 }] },
			{ type: "audio", clips: [{ kind: "media", start: 0, duration: 60 }] },
		],
	};
	const at = (message: string, playhead = 0, project = state) => {
		const look = detectCanvasLook(message);
		assert.ok(look, message);
		return canvasTimes(look, project, playhead);
	};
	assert.deepEqual(at("Does the title cover her face?"), [2], "the middle of the first text");
	assert.deepEqual(at("Does the title cover her face?", 1.5), [1.5], "what is on the person's screen");
	assert.deepEqual(at("Does the title cover her face?", 12), [2], "the title is gone there");
	assert.deepEqual(at("Is the text readable?"), [2, 13, 16], "a long text is looked at twice");
	assert.deepEqual(at("Does the title cover her face at 3 seconds?", 1.5), [3], "the time that was named");
	assert.deepEqual(at("Is the title readable at 90 seconds?"), [19.9], "inside the video");
	assert.deepEqual(at("Is the logo visible at the end?"), [19.5]);
	assert.deepEqual(at("Does it look good?"), [10]);
	assert.deepEqual(at("Does it look good?", 7.26), [7.3]);
	assert.deepEqual(at("Describe my video", 7), [3.3, 10, 16.7]);
	// No captions, or nothing at all: the question is not about this video.
	assert.equal(at("Are the captions readable?"), null);
	assert.equal(at("Does it look good?", 0, { tracks: [] }), null);
	assert.equal(at("Is the title readable?", 0, { tracks: [{ type: "text", hidden: true, clips: [text(0, 4)] }] }), null);
	const captioned = { duration: 9, tracks: [{ type: "captions", clips: [0, 3, 6].map((start) => ({ kind: "caption", start, duration: 2 })) }] };
	assert.deepEqual(at("Are the captions too small to read?", 0, captioned), [4]);
});
