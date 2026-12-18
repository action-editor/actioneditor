import assert from "node:assert/strict";
import { test } from "node:test";
import {
	blendComparedScores,
	buildClipComparePrompt,
	compareRounds,
	compareStanding,
	validateClipOrder,
} from "../lib/ai-director/clip-board";
import {
	agreementSignal,
	edgeSignal,
	openingSignal,
	paceSignal,
	prescorePicks,
} from "../lib/clip/prescore";
import type { SttWord } from "../lib/clip/segment-detection";
import { detectSegmentsLLM } from "../lib/clip/segment-detection-llm";
import { runWithLlmComplete, type LlmCompleteOpts } from "../lib/llm/complete-slot";

/** Words spoken back to back from `at`, 0.4 s each. */
function say(text: string, at: number): SttWord[] {
	return text.split(" ").map((t, i) => ({ text: t, start: at + i * 0.4, end: at + i * 0.4 + 0.35 }));
}

test("the opening: a question with a figure beats a sound check and a clip that starts mid-thought", () => {
	const hook = openingSignal("why do 90 percent of traders lose money in their first year");
	const micCheck = openingSignal("okay can everyone hear me alright let me share my screen");
	const midThought = openingSignal("and so that was the thing we talked about before");
	const neutral = openingSignal("the fund invests in short dated government paper");
	assert.ok(hook > neutral, `${hook} > ${neutral}`);
	assert.ok(neutral > midThought, `${neutral} > ${midThought}`);
	assert.ok(midThought > micCheck, `${midThought} > ${micCheck}`);
	assert.equal(openingSignal(""), 0);
});

test("edges: a clip cut at pauses scores above one cut between running words", () => {
	const words = [...say("a b c d e f", 0), ...say("g h i j k l", 5), ...say("m n o p q r", 10)];
	const pick = (startWordIdx: number, endWordIdx: number) => ({
		start_sec: words[startWordIdx].start,
		end_sec: words[endWordIdx - 1].end,
		text: "",
		startWordIdx,
		endWordIdx,
	});
	assert.equal(edgeSignal(pick(6, 12), words), 1);
	assert.ok(edgeSignal(pick(8, 10), words) < 0.5);
	// A clip at the very start and end of the file has clean edges.
	assert.equal(edgeSignal(pick(0, 18), words), 1);
	// No word range: neutral.
	assert.equal(edgeSignal({ start_sec: 0, end_sec: 5, text: "" }, words), 0.5);
});

test("agreement: a moment two windows picked outranks the same clip picked once", () => {
	const a = { start_sec: 100, end_sec: 130, text: "x" };
	const again = { start_sec: 102, end_sec: 131, text: "x" };
	const third = { start_sec: 99, end_sec: 128, text: "x" };
	const alone = { start_sec: 400, end_sec: 430, text: "x" };
	assert.equal(agreementSignal(alone, [a, again, alone]), 0);
	assert.equal(agreementSignal(a, [a, again, alone]), 0.7);
	assert.equal(agreementSignal(a, [a, again, third, alone]), 1);
	// A long pick holding a short one is not the same moment.
	const holds = { start_sec: 90, end_sec: 170, text: "x" };
	assert.equal(agreementSignal(holds, [a, holds]), 0);
	assert.equal(agreementSignal(a, [a, holds]), 0);
});

test("pace: dead air scores under steady speech", () => {
	assert.equal(paceSignal({ start_sec: 0, end_sec: 30, text: "", startWordIdx: 0, endWordIdx: 20 }), 0);
	assert.equal(paceSignal({ start_sec: 0, end_sec: 30, text: "", startWordIdx: 0, endWordIdx: 75 }), 1);
});

test("prescorePicks ranks a hook over a sound check of the same length and pace", () => {
	const words = [
		...say("okay can everyone hear me alright let me share my screen and we will get started in a minute", 0),
		...say("why do most people lose money in their first year the answer is they size every trade the same way", 20),
	];
	const pick = (startWordIdx: number, endWordIdx: number) => ({
		start_sec: words[startWordIdx].start,
		end_sec: words[endWordIdx - 1].end,
		text: words.slice(startWordIdx, endWordIdx).map((w) => w.text).join(" "),
		startWordIdx,
		endWordIdx,
	});
	const [micCheck, hook] = prescorePicks([pick(0, 19), pick(19, 39)], words);
	assert.ok(hook > micCheck + 0.1, `${hook} vs ${micCheck}`);
	assert.ok(hook <= 1 && micCheck >= 0);
});

test("an order lists each clip once; one missing goes last, more is refused", () => {
	assert.deepEqual(validateClipOrder({ order: [3, 1, 2] }, 3), [2, 0, 1]);
	assert.deepEqual(validateClipOrder({ order: [3, 3, 1] }, 3), [2, 0, 1]);
	assert.deepEqual(validateClipOrder({ order: ["2", 1, 9] }, 3), [1, 0, 2]);
	assert.throws(() => validateClipOrder({ order: [1, 1, 1, 1] }, 4), /once/);
	assert.throws(() => validateClipOrder({ clips: [] }, 3), /array/);
});

test("comparison rounds: one group when they fit, otherwise every clip is ranked twice in different company", () => {
	assert.deepEqual(compareRounds([0.5]), []);
	assert.deepEqual(compareRounds([0.5, 0.6, 0.7]), [[[0, 1, 2]]]);
	const scores = [0.7, 0.4, 0.7, 0.3, 0.7, 0.6, 0.2, 0.7, 0.5, 0.7];
	const rounds = compareRounds(scores);
	assert.equal(rounds.length, 2);
	for (const round of rounds) {
		assert.deepEqual(round.flat().sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
		assert.ok(round.every((g) => g.length === 5));
	}
	assert.notDeepEqual(rounds[0], rounds[1]);
	// Round one mixes strong and weak: neither group holds all five 0.7s.
	for (const group of rounds[0]) {
		const top = group.filter((i) => scores[i] === 0.7).length;
		assert.ok(top >= 2 && top <= 3, `group has ${top} of the five top clips`);
	}
	// The same input asks the same questions (a resumed run reuses saved answers).
	assert.deepEqual(compareRounds(scores), rounds);
});

test("standing and blend: clips that tied alone come apart in the order the comparison gave", () => {
	const standing = compareStanding(4, [{ group: [0, 1, 2, 3], order: [2, 0, 3, 1] }]);
	assert.deepEqual(standing.map((v) => Number((v ?? -1).toFixed(3))), [0.667, 0, 1, 0.333]);
	const blended = blendComparedScores([0.7, 0.7, 0.7, 0.7], standing);
	assert.ok(blended[2] > blended[0] && blended[0] > blended[3] && blended[3] > blended[1]);
	assert.ok(blended.every((s) => s > 0.6 && s < 0.8), blended.join(","));
	// A clip no order included keeps its own score.
	assert.deepEqual(blendComparedScores([0.4, 0.9], [null, null]), [0.4, 0.9]);
	// The comparison can overturn a small gap between absolute scores.
	const flipped = blendComparedScores([0.62, 0.68], [1, 0]);
	assert.ok(flipped[0] > flipped[1]);
});

test("the comparison prompt numbers the clips and shows a long clip's start and end", () => {
	const long = Array.from({ length: 200 }, (_, i) => `w${i}`).join(" ");
	const prompt = buildClipComparePrompt({
		clips: [
			{ title: "First", text: "short one", durationSec: 12.4 },
			{ text: long, durationSec: 80 },
		],
	});
	assert.match(prompt, /CLIP 1 "First" \(12 seconds\):\nshort one/);
	assert.match(prompt, /CLIP 2 \(80 seconds\):\nw0 /);
	assert.match(prompt, /w59 … w175 /);
	assert.ok(prompt.includes("w199"));
	assert.ok(!prompt.includes("w100 "));
});

test("detectSegmentsLLM: clips that score the same alone are capped by the side-by-side order", async () => {
	// 3,000 one-second-apart words, a sentence end every 6.
	const words: SttWord[] = Array.from({ length: 3000 }, (_, i) => ({
		text: (i + 1) % 6 === 0 ? `word${i}.` : `word${i}`,
		start: i,
		end: i + 0.9,
	}));
	const comparedGroups: number[][] = [];
	const firstWord = (block: string) => Number(/word(\d+)/.exec(block)?.[1] ?? -1);
	const complete = async (prompt: string, opts?: LlmCompleteOpts): Promise<string> => {
		const schema = opts?.schema as { properties?: Record<string, unknown> } | undefined;
		if (schema?.properties?.clips) {
			const first = (schema.properties.clips as { items: { properties: { fromLine: { minimum: number } } } }).items
				.properties.fromLine.minimum;
			return JSON.stringify({
				clips: [
					{ fromLine: first, toLine: first + 3, hook: "h", title: `Clip at line ${first}` },
					{ fromLine: first + 20, toLine: first + 23, hook: "h", title: `Clip at line ${first + 20}` },
				],
			});
		}
		if (schema?.properties?.order) {
			// The later a clip sits in the video, the stronger this judge finds it.
			const starts = prompt
				.split(/CLIP \d+/)
				.slice(1)
				.map(firstWord);
			comparedGroups.push(starts);
			const order = starts.map((_, i) => i + 1).sort((a, b) => starts[b - 1] - starts[a - 1]);
			return JSON.stringify({ order });
		}
		return JSON.stringify({
			title: "Same score",
			reason: "",
			hook_quality: 7,
			completeness: 7,
			engagement: 7,
			suggested_platform: "all",
		});
	};
	const ideas = await runWithLlmComplete(complete, 8192, () =>
		detectSegmentsLLM(words, { minDurationSec: 8, maxDurationSec: 90, maxSegments: 2, runQualityPipeline: false }),
	);
	assert.equal(ideas.length, 2);
	// Four were scored (twice the two wanted) and compared in one group.
	assert.equal(comparedGroups.length, 1);
	assert.equal(comparedGroups[0].length, 4);
	const latestTwo = [...comparedGroups[0]].sort((a, b) => b - a).slice(0, 2).sort((a, b) => a - b);
	assert.deepEqual(
		ideas.map((i) => Math.round(i.start_sec)),
		latestTwo,
	);
	assert.ok(ideas[1].score > ideas[0].score, "the later clip ranked higher");
});
