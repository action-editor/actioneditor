import assert from "node:assert/strict";
import test from "node:test";
import { captionFontScaleForCanvas, chunkCaptionWords, cueLines } from "../lib/caption/chunks";

function timed(text: string, start = 0, perWord = 0.3) {
	return text
		.split(/\s+/)
		.filter(Boolean)
		.map((t, i) => ({ text: t, start: start + i * perWord, end: start + (i + 1) * perWord }));
}

test("cues break at the end of a sentence and keep two short lines", () => {
	const words = timed(
		"Stop spending hours cutting footage by hand. Let automation find the moments that land, then post them everywhere at once.",
	);
	const cues = chunkCaptionWords(words);
	assert.ok(cues.length >= 3);
	assert.equal(cues[0]?.words.map((w) => w.text).join(" "), "Stop spending hours cutting footage by hand.");
	for (const cue of cues) {
		assert.ok(cue.lines.length <= 2, "two lines at most");
		for (const line of cue.lines) assert.ok(line.length <= 30 || line.split(" ").length === 1, line);
		assert.ok(cue.words.length <= 10);
		assert.equal(cue.start, cue.words[0]?.start);
		assert.equal(cue.end, cue.words[cue.words.length - 1]?.end);
	}
	// A cue never starts in the middle of a sentence after a full stop.
	const starts = cues.map((c) => c.words[0]?.text);
	assert.ok(starts.includes("Let"));
});

test("a cue that already fills most of its lines ends on a clause", () => {
	const cues = chunkCaptionWords(timed("Turn old videos into cash, start earning today, with zero manual work needed."));
	assert.ok(cues.length >= 2);
	assert.ok(cues[0]?.words[cues[0].words.length - 1]?.text.endsWith(","));
});

test("a long silence or a long cue starts a new one; the renderer split is reported", () => {
	const a = timed("one two three", 0);
	const b = timed("four five six", 5);
	const cues = chunkCaptionWords([...a, ...b]);
	assert.equal(cues.length, 2);
	const slow = chunkCaptionWords(timed("a b c d e f g h i j k l", 0, 0.6), { maxSeconds: 3 });
	assert.ok(slow.length >= 2);
	assert.deepEqual(cueLines(timed("Sync with YouTube Shorts and TikTok"), 26, 2), ["Sync with YouTube", "Shorts and TikTok"]);
	assert.deepEqual(cueLines(timed("Stop spending hours cutting footage by hand."), 30, 2), ["Stop spending hours cutting", "footage by hand."]);
	const cue = chunkCaptionWords(timed("Sync with YouTube Shorts and TikTok"))[0];
	assert.equal(cue?.wordsPerLine, 3);
	assert.equal(chunkCaptionWords(timed("Hello there"))[0]?.wordsPerLine, 2);
});

test("caption size grows with the frame", () => {
	assert.equal(captionFontScaleForCanvas(1920), 2);
	assert.equal(captionFontScaleForCanvas(1080), 1.13);
	assert.equal(captionFontScaleForCanvas(720), 1);
});

test("a caption line's character budget follows the frame width and the face", async () => {
	const { captionCharsPerLine } = await import("../lib/caption/chunks");
	assert.equal(captionCharsPerLine(1080, 64), 25, "a phone-sized face on a 9:16 frame");
	assert.equal(captionCharsPerLine(1920, 36), 34, "a 16:9 frame caps at 34 for readability");
	assert.equal(captionCharsPerLine(400, 64), 12, "never below 12");
	assert.equal(captionCharsPerLine(0, 64), 30, "no frame width keeps the default");
	const cues = chunkCaptionWords(timed("Your digital library holds untapped potential."), {
		maxCharsPerLine: captionCharsPerLine(1080, 64),
	});
	for (const cue of cues) for (const line of cue.lines) assert.ok(line.length <= 25, line);
});

test("an AI app's captions keep their length to the end of a talk with no full stops", async () => {
	// 2026-12-25: once the first cue was full, each word after it was held against that cue's start,
	// so from there on every word made a cue of its own.
	const { buildSubtitlesFromWords } = await import("../packages/actioneditor-editor/services/mcp-editor-ops/captions");
	const opts = { wordsPerChunk: 8, maxChunkDuration: 5, trackId: "t", fontFamily: "Inter", fontSize: 40, color: "#fff", backgroundColor: "#000", position: "bottom" as const, wordsPerLine: 4, lines: 2, animationStyle: "none" };
	const spoken = (n: number, perWord: number) => timed(Array.from({ length: n }, (_, i) => `w${i}`).join(" "), 1, perWord);
	const sizes = (cues: Array<Record<string, unknown>>) => cues.map((cue) => (cue.words as unknown[]).length);

	assert.deepEqual(sizes(buildSubtitlesFromWords(spoken(43, 0.4), opts)), [8, 8, 8, 8, 8, 3], "eight words each, the rest last");
	const slow = buildSubtitlesFromWords(spoken(30, 0.9), opts);
	assert.deepEqual(sizes(slow), [5, 5, 5, 5, 5, 5], "slowly spoken: as many as fit in five seconds");
	for (const cue of slow) assert.ok((cue.endTime as number) - (cue.startTime as number) <= opts.maxChunkDuration + 1e-9);
	assert.equal(slow.map((cue) => cue.text).join(" "), spoken(30, 0.9).map((w) => w.text).join(" "), "no word is lost or said twice");
	// A word longer than a cue may last stands alone, and the next cue is a full one again.
	const held = [{ text: "looong", start: 0, end: 7 }, ...timed("a b c d e f g h i j", 7, 0.4)];
	assert.deepEqual(sizes(buildSubtitlesFromWords(held, opts)), [1, 8, 2]);
});

test("a Chinese transcript (a character or two per word) makes full cues that end at 。", async () => {
	const { chunkCaptionWords } = await import("../lib/caption/chunks");
	const text = ["大家好，", "今天", "我", "来", "教", "大家", "如何", "剪", "辑", "一", "段", "短", "视", "频。", "首先", "打开", "应用"];
	const words = text.map((t, i) => ({ text: t, start: i * 0.25, end: i * 0.25 + 0.25 }));
	const cues = chunkCaptionWords(words);
	assert.equal(cues[0].lines.join(""), "大家好，今天我来教大家如何剪辑一段短视频。", "one sentence, one cue, no spaces");
	assert.ok(cues[0].lines.every((l) => !l.includes(" ")));
	assert.equal(cues[0].words.length, 14);
	assert.equal(cues[1].lines.join(""), "首先打开应用");
});
