/**
 * A clip idea's title and reason are in the language of the pipeline's posts, or the one spoken
 * (lib/clip/title-language.ts): asked in English, a Hindi talk got English titles.
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { buildClipScorePrompt, validateClipScore } from "../lib/ai-director/clip-board";
import { speechCards } from "../lib/cards/chunk";
import { cardPickPrompt, ideasFromCards } from "../lib/cards/ideas";
import { resolveClipMix } from "../lib/clip/ideas-data";
import { runQualityPipeline } from "../lib/clip/quality-pipeline";
import type { SttWord } from "../lib/clip/segment-detection";
import { detectSegmentsLLM, planVisionClipsLLM } from "../lib/clip/segment-detection-llm";
import { figureRewritePrompt } from "../lib/clip/title-figures";
import { roomFor, titleLanguage } from "../lib/clip/title-language";
import type { LLMBackend } from "../lib/llm/backends/types";
import { type LlmCompleteOpts, runWithLlmComplete } from "../lib/llm/complete-slot";
import { BrowserLLMEngine, forceWorkerTaskModel } from "../lib/llm/engine";

const HINDI = "एक बूढ़े बाबा रोज़ सुबह दुकान पर आते थे और चाय पीते थे। मैं उनसे पैसे नहीं लेता था और वे कुछ भी नहीं कहते थे।";
const ENGLISH = "Every morning the old man came to the shop and he had his tea. We never took the money and they were kind to us.";
const SPANISH = "Cada mañana el señor venía a la tienda y tomaba su café con leche. Nunca le cobramos y él siempre decía gracias porque hay muy poca gente así.";
const GERMAN = "Früher haben wir jede Nacht dreißig Brote weggeworfen. Heute bekommt sie die Tafel nebenan und alle sind froh.";

/** The sentences said over and over, two words a second, with a breath after each. */
function talk(text: string, times = 6): SttWord[] {
	let at = 0;
	return Array.from({ length: times }, () => text.split(" "))
		.flat()
		.map((word) => {
			const start = at;
			at += /[.।]$/.test(word) ? 1.4 : 0.5;
			return { text: word, start, end: start + 0.45 };
		});
}

interface Asked {
	prompt: string;
	maxTokens: number;
}

const FORMS = { title: "40% ज़्यादा चाय", reason: "a reason", hook_quality: 7, completeness: 7, engagement: 7, suggested_platform: "all" };

/** A model that fills in the forms it is given. Its title has a number nobody said, so it is asked to put that right. */
function formFiller(asked: Asked[]) {
	return async (prompt: string, opts?: LlmCompleteOpts): Promise<string> => {
		asked.push({ prompt, maxTokens: opts?.maxTokens ?? 0 });
		const clips = (opts?.schema?.properties as Record<string, unknown> | undefined)?.clips;
		if (clips) return JSON.stringify({ clips: [{ fromLine: 1, toLine: 6, hook: "h", title: "t" }] });
		return opts?.schema ? JSON.stringify(FORMS) : "चाय की दुकान";
	};
}

const askedForForms = async (words: SttWord[], language?: string): Promise<Asked[]> => {
	const asked: Asked[] = [];
	await runWithLlmComplete(formFiller(asked), 8192, () =>
		detectSegmentsLLM(words, { minDurationSec: 8, maxDurationSec: 90, maxSegments: 1, runQualityPipeline: false, language }),
	);
	return asked;
};

test("the language the pipeline's posts are in comes first, then the one spoken", () => {
	assert.equal(titleLanguage(undefined, HINDI), "in Hindi");
	assert.equal(titleLanguage("en", HINDI), "in English");
	assert.equal(titleLanguage("es-MX", HINDI), "in Spanish");
	assert.equal(titleLanguage("hi", ENGLISH), "in Hindi");
	// English titles for an English talk are what the questions get as they are.
	assert.equal(titleLanguage(undefined, ENGLISH), "");
	assert.equal(titleLanguage("en", ENGLISH), "");
	// A language the app has no name for, and a setting that is none.
	assert.equal(titleLanguage(undefined, GERMAN), "in the speaker's language");
	assert.equal(titleLanguage("constructor", ENGLISH), "");
	// Nobody speaks.
	assert.deepEqual([undefined, "en", "hi"].map((chosen) => titleLanguage(chosen, "")), ["", "", "in Hindi"]);
	assert.deepEqual([roomFor(30, ""), roomFor(30, undefined), roomFor(30, "in Hindi")], [30, 30, 90]);
});

test("a model that fills in forms is asked for the title and the reason in the talk's language", async () => {
	const hindi = await askedForForms(talk(HINDI));
	const score = hindi.find((a) => a.prompt.includes('"hook_quality"'));
	assert.match(score?.prompt ?? "", /Write the title and the reason in Hindi\./);
	assert.match(score?.prompt ?? "", /"title":"catchy title in Hindi under 60 characters","reason":"one sentence in Hindi on why this moment works"/);
	const rewrite = hindi.find((a) => a.prompt.startsWith('TITLE: "40%'));
	assert.match(rewrite?.prompt ?? "", /At most 80 characters, in Hindi\./);
	assert.deepEqual([score?.maxTokens, rewrite?.maxTokens], [660, 120], "Hindi takes more tokens than English");
	assert.ok((await askedForForms(talk(HINDI), "en")).some((a) => a.prompt.includes("Write the title and the reason in English.")));

	// An English talk is asked about as before.
	const english = await askedForForms(talk(ENGLISH));
	const plain = english.find((a) => a.prompt.includes('"hook_quality"'));
	assert.match(plain?.prompt ?? "", /\nReply with JSON only:\n\{"title":"catchy title under 60 characters","reason":"one sentence on why this moment works",/);
	assert.equal(plain?.maxTokens, 220);
	for (const { prompt } of english) assert.doesNotMatch(prompt, /in (?:English|Hindi|the speaker's language)/);
	assert.equal(buildClipScorePrompt({ text: "x", durationSec: 9, language: "" }), buildClipScorePrompt({ text: "x", durationSec: 9 }));
	const figure = { title: "40%", problems: [], clipText: "x", maxChars: 80 };
	assert.equal(figureRewritePrompt({ ...figure, language: "" }), figureRewritePrompt(figure));
});

test("a reason copied from the form is no reason in any language", () => {
	for (const said of ["one sentence on why this moment works", "One sentence in Hindi on why this moment works.", "one sentence in the speaker's language on why this moment works"]) {
		assert.equal(validateClipScore({ ...FORMS, reason: said }).reason, "", said);
	}
	assert.equal(validateClipScore({ ...FORMS, reason: "One sentence in Hindi, and the shop is full." }).reason, "One sentence in Hindi, and the shop is full.");
});

afterEach(() => {
	BrowserLLMEngine._setBackendFactoryForTests(null);
	BrowserLLMEngine._resetForTests();
});

test("a small model, asked for one thing at a time, is told the language too", async () => {
	const asked: Asked[] = [];
	const quote = `${SPANISH} ${SPANISH}`;
	BrowserLLMEngine._setBackendFactoryForTests(
		(name) =>
			({
				name,
				notice: null,
				isWebGPUAvailable: async () => false,
				initialize: async () => {},
				complete: async (prompt: string, opts?: LlmCompleteOpts) => {
					asked.push({ prompt, maxTokens: opts?.maxTokens ?? 0 });
					if (prompt.includes("---CLIP---")) return `---CLIP---\n${quote}\n---END---`;
					return /title/i.test(prompt) ? "40% más café" : "7";
				},
				dispose: async () => {},
			}) as unknown as LLMBackend,
	);
	BrowserLLMEngine._resetForTests();
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel("wllama", "qwen3-1.7b");
	await engine.initialize();
	const restore = forceWorkerTaskModel(["clipping"], { modelId: "qwen3-1.7b", backendId: "wllama", noFallback: true });
	try {
		const found = await detectSegmentsLLM(talk(SPANISH), { minDurationSec: 8, maxDurationSec: 90, maxSegments: 1, runQualityPipeline: false });
		assert.equal(found[0]?.detection_method, "llm");
	} finally {
		restore();
	}
	const about = (start: string) => asked.find((a) => a.prompt.startsWith(start));
	assert.deepEqual([about("Write a short, catchy title in Spanish (max 60 characters)")?.maxTokens, about("In ONE sentence in Spanish, explain why")?.maxTokens], [90, 150]);
	assert.match(about('TITLE: "40%')?.prompt ?? "", /At most 80 characters, in Spanish\./);
});

test("the parts a long clip is split into are titled in its language", async () => {
	const words = talk(ENGLISH);
	const long = { start_sec: 0, end_sec: 70, text: ENGLISH, score: 0.8, word_count: 140, startWordIdx: 0, endWordIdx: 140, title: "t" };
	const split = async (language?: string): Promise<string> => {
		const asked: Asked[] = [];
		await runWithLlmComplete(formFiller(asked), 8192, () =>
			runQualityPipeline(words, [long], { skipPasses: ["boundaries", "filler", "coherence", "hook", "references"], language }),
		);
		return asked[0].prompt;
	};
	const [plain, hindi] = [await split(), await split("in Hindi")];
	assert.equal(hindi, plain.replace("so no two reasons match", "so no two reasons match\n- Write each TITLE and REASON in Hindi"));
});

test("ideas from cards, and from a video nobody speaks in, follow it as well", async () => {
	const cards = speechCards(talk(HINDI), []);
	const asked: Asked[] = [];
	const complete = async ({ prompt, maxTokens = 0 }: { prompt: string; maxTokens?: number }) => {
		asked.push({ prompt, maxTokens });
		return "{}";
	};
	await ideasFromCards(cards, [], 1, complete, { minSec: 8, maxSec: 60, language: "in Hindi" });
	assert.match(asked[0].prompt, /"title" \(under 9 words, in Hindi, from what is said; .*"reason" \(one sentence, in Hindi, on why a viewer would watch\)/);
	assert.equal(asked[0].maxTokens, 750);
	assert.equal(cardPickPrompt([], [], 1, { language: "" }), cardPickPrompt([], [], 1));

	const frames = [{ t: 0, description: "a kettle" }, { t: 12, description: "a cup of tea" }];
	const silent = async (language?: string) => {
		const seen: Asked[] = [];
		await runWithLlmComplete(formFiller(seen), 8192, () => planVisionClipsLLM(frames, { maxSegments: 1, language }));
		return seen.map((a) => a.prompt).join("\n");
	};
	assert.match(await silent("hi"), /TITLE: <max 60 characters, in Hindi>\nREASON: <one sentence, in Hindi>/);
	assert.match(await silent(), /TITLE: <max 60 characters>\nREASON: <one sentence>/);
});

test("a run is told the language its pipeline's posts are written in", async () => {
	const pipeline = (settings: Record<string, unknown>) => {
		const row = { select: () => row, eq: () => row, maybeSingle: async () => ({ data: { id: "p1", generation_settings: settings }, error: null }) };
		return { from: () => row } as unknown as Parameters<typeof resolveClipMix>[0];
	};
	const mix = (settings: Record<string, unknown>) => resolveClipMix(pipeline(settings), { pipelineId: "p1" }, "u1");
	assert.equal((await mix({ aiSettings: { tone: "casual", language: "es" } })).language, "es");
	assert.equal("language" in (await mix({ aiSettings: { tone: "casual" } })), false);
});
