import assert from "node:assert/strict";
import { test } from "node:test";
import {
	detectSegments,
	heuristicClipIdeas,
	type SttWord,
} from "../lib/clip/segment-detection";
import {
	clipIdeasProvenance,
	heuristicLlmSegments,
	MIN_QUOTE_LLM_CONTEXT,
	quoteProtocolViable,
	stripPauseMarkers,
	transcriptWithPauseMarkers,
} from "../lib/clip/segment-detection-llm";
import { DEFAULT_MODEL_ID, getModelById } from "../lib/llm/backends/model-catalog";

function spokenParagraphs(paragraphs: number, secondsEach: number): SttWord[] {
	const words: SttWord[] = [];
	let t = 0;
	for (let p = 0; p < paragraphs; p++) {
		const n = Math.max(16, Math.round(secondsEach * 2.8));
		for (let i = 0; i < n; i++) {
			const start = t;
			const end = t + 0.22;
			const isLast = i === n - 1;
			words.push({
				text: isLast ? `point${p}.` : `word${p}_${i}`,
				start,
				end,
			});
			t = end + (isLast ? 0.65 : 0.04);
		}
	}
	return words;
}

test("pause/sentence heuristic returns duration-valid clips for a long talk", () => {
	const words = spokenParagraphs(8, 18);
	const clips = detectSegments(words, {
		minDurationSec: 10,
		maxDurationSec: 90,
		maxSegments: 2,
	});
	assert.ok(clips.length >= 1, "expected at least one heuristic clip");
	for (const clip of clips) {
		const dur = clip.end_sec - clip.start_sec;
		assert.ok(dur >= 10, `clip too short: ${dur}`);
		assert.ok(dur <= 90, `clip too long: ${dur}`);
		assert.ok(clip.word_count >= 15);
	}
});

test("heuristicClipIdeas respects maxSegments and existing ranges", () => {
	const words = spokenParagraphs(8, 18);
	const first = heuristicClipIdeas(words, {
		minDurationSec: 10,
		maxDurationSec: 90,
		maxSegments: 1,
	});
	assert.equal(first.length, 1);
	assert.equal(first[0].detection_method, "heuristic");
	assert.ok(first[0].title.length > 0);

	const second = heuristicClipIdeas(words, {
		minDurationSec: 10,
		maxDurationSec: 90,
		maxSegments: 1,
		existingClipRanges: [
			{ start_sec: first[0].start_sec, end_sec: first[0].end_sec },
		],
	});
	assert.equal(second.length, 1);
	assert.ok(
		second[0].start_sec >= first[0].end_sec ||
			second[0].end_sec <= first[0].start_sec,
		"fallback clip should not overlap the already-used range",
	);
});

test("2048-token windows are below the quote-LLM floor", () => {
	assert.equal(quoteProtocolViable(2048), false);
	assert.equal(quoteProtocolViable(MIN_QUOTE_LLM_CONTEXT), true);
	const defaultModel = getModelById(DEFAULT_MODEL_ID);
	assert.ok(defaultModel);
	assert.equal(quoteProtocolViable(defaultModel.contextSize), false);
});

test("pause markers sit on gaps and stay out of the quote", () => {
	const words: SttWord[] = [
		{ text: "Stop", start: 0, end: 0.3 },
		{ text: "getting", start: 0.34, end: 0.7 },
		{ text: "denied.", start: 0.74, end: 1.1 },
		{ text: "Fix", start: 2.4, end: 2.7 },
		{ text: "the", start: 2.74, end: 2.9 },
		{ text: "address.", start: 2.94, end: 3.4 },
	];
	const marked = transcriptWithPauseMarkers(words);
	assert.match(marked, /^\[0:00\] Stop getting denied\./);
	assert.match(marked, /\[0:02\] Fix the address\./);
	assert.equal(
		stripPauseMarkers(`${marked} [0:18] extra`),
		"Stop getting denied. Fix the address. extra",
	);
	const choppy: SttWord[] = [];
	for (let i = 0; i < 24; i++) {
		choppy.push({
			text: `w${i}`,
			start: i * 0.9,
			end: i * 0.9 + 0.3,
		});
	}
	const dense = transcriptWithPauseMarkers(choppy);
	const markers = dense.match(/\[\d+:\d{2}\]/g) ?? [];
	assert.ok(markers.length <= 3, `expected a capped marker count, got ${markers.length}`);
});

test("detectSegmentsLLM skips 2048-token models and still returns ideas", { timeout: 8000 }, async () => {
	const words = spokenParagraphs(8, 18);
	const { detectSegmentsLLM } = await import("../lib/clip/segment-detection-llm");
	const clips = await detectSegmentsLLM(words, {
		minDurationSec: 10,
		maxDurationSec: 90,
		maxSegments: 1,
		runQualityPipeline: false,
		refineBoundaries: false,
	});
	assert.equal(clips.length, 1);
	assert.equal(clips[0].detection_method, "heuristic");
	// The fallback is not silent: the idea says why the model path did not run.
	assert.match(clips[0].fallbackReason ?? "", /context/);
	const prov = clipIdeasProvenance(clips);
	assert.equal(prov.source, "pause-fallback");
	assert.match(prov.fallbackReason ?? "", /token context/);
	assert.match(prov.warning ?? "", /cut at pauses/);
	assert.ok(prov.askUser);
});

test("clipIdeasProvenance tells model, pause-fallback and mixed apart", () => {
	const words = spokenParagraphs(8, 18);
	const fallback = heuristicLlmSegments(
		words,
		{ minDurationSec: 10, maxDurationSec: 90, maxSegments: 2 },
		"the clipping model failed to load (out of memory)",
	);
	assert.ok(fallback.length >= 1);
	assert.equal(fallback[0].fallbackReason, "the clipping model failed to load (out of memory)");
	const model = { ...fallback[0], detection_method: "llm" as const, fallbackReason: undefined };
	assert.deepEqual(clipIdeasProvenance([model]), { source: "model" });
	assert.deepEqual(clipIdeasProvenance([]), { source: "model" });
	const all = clipIdeasProvenance(fallback);
	assert.equal(all.source, "pause-fallback");
	assert.equal(all.fallbackReason, "the clipping model failed to load (out of memory)");
	const mixed = clipIdeasProvenance([model, fallback[0]]);
	assert.equal(mixed.source, "mixed");
	assert.match(mixed.warning ?? "", /1 of 2/);
	// Where nobody speaks they are cut where the picture changes, and the warning says so.
	const silent = clipIdeasProvenance(fallback, "scene-fallback");
	assert.equal(silent.source, "scene-fallback");
	assert.match(silent.warning ?? "", /cut where the picture changes/);
	assert.doesNotMatch(silent.warning ?? "", /transcript|pauses/);
	assert.equal(clipIdeasProvenance([model, fallback[0]], "scene-fallback").source, "mixed");
});
