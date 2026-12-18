import assert from "node:assert/strict";
import { test } from "node:test";
import {
	assertScriptFitsPlacement,
	clipDurationForLine,
	clampClipDuration,
	clampSpeechStart,
	describeSpeechPlacement,
	estimateSpeechSec,
	motionMaxSec,
	placementWordCap,
} from "../lib/speech/placement";

test("clip length is 1–5s", () => {
	assert.equal(motionMaxSec("auto"), 5);
	assert.equal(motionMaxSec("hunyuan15"), 5);
	assert.equal(clampClipDuration(undefined), 5);
	assert.equal(clampClipDuration(99), 5);
	assert.equal(clampClipDuration(99, "hunyuan15"), 5);
	assert.equal(clampClipDuration(0.2), 1);
	assert.equal(clampClipDuration(3.24), 3.2);
});

test("a one-word line at 2s on a 5s clip is 2s quiet → line → remainder", () => {
	assert.equal(estimateSpeechSec("Hi"), 0.4);
	assert.equal(clampSpeechStart(5, 2, "Hi"), 2);
	assert.equal(
		describeSpeechPlacement({ clipSec: 5, speechStartSec: 2, script: "Hi" }),
		"2s quiet → ~0.4s line → 2.6s quiet",
	);
	assert.equal(placementWordCap(5, 2), 7);
	assert.doesNotThrow(() =>
		assertScriptFitsPlacement({
			script: "Hi",
			clipSec: 5,
			speechStartSec: 2,
		}),
	);
});

test("speak-at cannot eat the estimated line", () => {
	assert.equal(clampSpeechStart(5, 4.9, "Hi"), 4.6);
	assert.equal(clampSpeechStart(5, -1, "hello there"), 0);
});

test("a storyboard talking clip is the line length, 1–5s", () => {
	assert.equal(clipDurationForLine("Hi"), 1);
	assert.equal(clipDurationForLine("one two three four five"), 2);
	assert.equal(clipDurationForLine(""), 5);
	assert.equal(clipDurationForLine("", 3), 3);
});
