/**
 * The question script for a topic video: fixed order, known answers skipped,
 * defaults for an unattended run, a stable one-line header, and typed
 * answers read from the chat.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyTopicDefaults,
	pendingTopicQuestions,
	readTopicAnswer,
	TOPIC_QUESTION_IDS,
	TOPIC_QUESTIONS,
	topicPlanHeader,
} from "../lib/ai-director/topic-questions";

test("the script is fixed and ordered, and known answers are skipped", () => {
	assert.deepEqual(
		TOPIC_QUESTIONS.map((q) => q.id),
		["destination", "length", "voice", "look", "brand", "pictures", "density", "facts", "music"],
	);
	assert.deepEqual([...TOPIC_QUESTION_IDS], TOPIC_QUESTIONS.map((q) => q.id));
	assert.equal(pendingTopicQuestions().length, 9);
	const left = pendingTopicQuestions({ destination: "9:16", length: 45, look: "punchy", brand: "none" });
	assert.deepEqual(
		left.map((q) => q.id),
		["voice", "pictures", "density", "facts", "music"],
	);
	assert.equal(pendingTopicQuestions({ length: 0 }).some((q) => q.id === "length"), true, "a zero length is not an answer");
	assert.equal(pendingTopicQuestions(applyTopicDefaults({})).length, 0, "the defaults answer everything");
	for (const q of TOPIC_QUESTIONS) assert.ok(q.prompt.length > 10 && q.default !== undefined);
});

test("defaults apply when unattended and unknown values fall back", () => {
	assert.deepEqual(applyTopicDefaults({}), {
		destination: "16:9",
		length: 60,
		voice: "explain",
		voiceId: "af_heart",
		look: "clean",
		brand: "none",
		pictures: "local",
		density: "medium",
		facts: "sources",
		music: "auto",
	});
	const odd = applyTopicDefaults({ destination: "3:2" as never, length: 5, voice: "sing" as never, look: "neon" as never, density: "max" as never, music: "url" });
	assert.equal(odd.destination, "16:9");
	assert.equal(odd.length, 60);
	assert.equal(odd.voice, "explain");
	assert.equal(odd.look, "clean");
	assert.equal(odd.density, "medium");
	assert.equal(odd.music, "auto", "a music link that is not there falls back to auto");
	const off = applyTopicDefaults({ voice: "off", voiceId: "bm_george", length: 900 });
	assert.equal(off.voiceId, "", "no voice, no voice id");
	assert.equal(off.length, 600);
	const linked = applyTopicDefaults({ music: "url", musicUrl: "https://cdn/x.mp3" });
	assert.equal(linked.music, "url");
	assert.equal(linked.musicUrl, "https://cdn/x.mp3");
});

test("the header is the agreed stable string", () => {
	assert.equal(
		topicPlanHeader({ destination: "16:9", length: 60, voice: "explain", voiceId: "af_heart", look: "punchy", pictures: "local", density: "medium" }),
		"FORMAT: 16:9 60s · VOICE: af_heart explain · LOOK: punchy · PICTURES: local · DENSITY: medium",
	);
	assert.equal(topicPlanHeader({}), "FORMAT: 16:9 60s · VOICE: af_heart explain · LOOK: clean · PICTURES: local · DENSITY: medium");
	assert.equal(topicPlanHeader({ look: "punchy" }), topicPlanHeader({ look: "punchy" }));
	assert.equal(
		topicPlanHeader({ voice: "off", brand: "Acme", facts: "web", music: "none", destination: "9:16", length: 30 }),
		"FORMAT: 9:16 30s · VOICE: none · LOOK: clean · PICTURES: local · DENSITY: medium · BRAND: Acme · FACTS: web · MUSIC: none",
	);
});

test("typed answers are read for the question being asked", () => {
	assert.deepEqual(readTopicAnswer("destination", "vertical for TikTok"), { destination: "9:16" });
	assert.deepEqual(readTopicAnswer("length", "about 2 minutes"), { length: 120 });
	assert.deepEqual(readTopicAnswer("length", "45"), { length: 45 });
	assert.deepEqual(readTopicAnswer("voice", "no voice"), { voice: "off" });
	assert.deepEqual(readTopicAnswer("voice", "read the lines"), { voice: "read" });
	assert.deepEqual(readTopicAnswer("look", "make it cinematic"), { look: "cinematic" });
	assert.deepEqual(readTopicAnswer("brand", "none"), { brand: "none" });
	assert.deepEqual(readTopicAnswer("brand", "Acme Co"), { brand: "Acme Co" });
	assert.deepEqual(readTopicAnswer("pictures", "AI pictures please"), { pictures: "ai" });
	assert.deepEqual(readTopicAnswer("density", "fewer"), { density: "light" });
	assert.deepEqual(readTopicAnswer("facts", "look it up on the web"), { facts: "web" });
	assert.deepEqual(readTopicAnswer("music", "https://cdn/bed.mp3"), { music: "url", musicUrl: "https://cdn/bed.mp3" });
	assert.equal(readTopicAnswer("destination", "hmm"), null);
});
