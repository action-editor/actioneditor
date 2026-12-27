/**
 * STT aims at whisper-small.en_timestamped on WebGPU for any device with
 * an adapter (fp32 encoder + q4 decoder), then tiny.en WASM. medium.en's
 * encoder is 1.23GB and does not load through Playwright CDP. The runtime
 * lives in public/cfs-web/stt-model.js; lib/transcript/stt-model.ts holds the same ids.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	STT_SMALL_REPO as LIB_SMALL,
	STT_TINY_REPO as LIB_TINY,
	STT_WORKER_REPO as LIB_WORKER,
	isTinyTranscriptModel,
	loadedSttModelId,
} from "../lib/transcript/stt-model";
import {
	STT_SMALL_REPO,
	STT_TINY_REPO,
	STT_WORKER_REPO,
	STT_WEBGPU_DTYPE,
	STT_WORKER_UA,
	isCloudWorkerRuntime,
	isSoftwareGpuAdapter,
	resolveSttLoadPlan,
	sttFallbackPlan,
} from "../public/cfs-web/stt-model.js";
import { CORE_REPOS } from "../workers/ai-image-video/src/stack-plan.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("TypeScript and runtime STT repo ids stay in lockstep", () => {
	assert.equal(LIB_TINY, STT_TINY_REPO);
	assert.equal(LIB_SMALL, STT_SMALL_REPO);
	assert.equal(LIB_WORKER, STT_WORKER_REPO);
});

test("WebGPU dtype uses an fp32 encoder — q8 encoders return empty text", () => {
	assert.equal(STT_WEBGPU_DTYPE.encoder_model, "fp32");
	assert.equal(STT_WEBGPU_DTYPE.decoder_model_merged, "q4");
});

test("a local tab with WebGPU starts at small.en_timestamped", () => {
	const plan = resolveSttLoadPlan({
		userAgent: "Mozilla/5.0 Chrome/128",
		webgpu: true,
	});
	assert.equal(plan.repo, STT_WORKER_REPO);
	assert.equal(plan.device, "webgpu");
	assert.deepEqual(plan.dtype, STT_WEBGPU_DTYPE);
});

test("a local tab without WebGPU starts at small.en WASM, not tiny", () => {
	const plan = resolveSttLoadPlan({
		userAgent: "Mozilla/5.0 Chrome/128",
		webgpu: false,
	});
	assert.equal(plan.repo, STT_SMALL_REPO);
	assert.equal(plan.device, "wasm");
	assert.equal(plan.dtype, "q8");
	assert.equal(sttFallbackPlan(plan), null);
});

test("the cloud worker with WebGPU loads small.en_timestamped", () => {
	const plan = resolveSttLoadPlan({
		userAgent: STT_WORKER_UA,
		webgpu: true,
	});
	assert.equal(plan.repo, STT_WORKER_REPO);
	assert.equal(plan.device, "webgpu");
	assert.deepEqual(plan.dtype, STT_WEBGPU_DTYPE);
});

test("a software adapter is not treated as WebGPU", () => {
	assert.equal(
		isSoftwareGpuAdapter({
			vendor: "google",
			architecture: "swiftshader",
			description: "",
		}),
		true,
	);
	assert.equal(
		isSoftwareGpuAdapter({
			vendor: "nvidia",
			architecture: "ampere",
			description: "NVIDIA GeForce RTX 3090 Ti",
		}),
		false,
	);
});

test("the cloud worker falls back to WASM when the adapter probe fails", () => {
	const plan = resolveSttLoadPlan({
		userAgent: `Mozilla/5.0 ${STT_WORKER_UA}`,
		webgpu: false,
	});
	assert.equal(plan.repo, STT_SMALL_REPO);
	assert.equal(plan.device, "wasm");
	assert.equal(plan.dtype, "q8");
});

test("window.__isSaladWorker is detected even with a stock Chrome UA", () => {
	const g = globalThis as { __isSaladWorker?: boolean };
	const prev = g.__isSaladWorker;
	g.__isSaladWorker = true;
	try {
		assert.equal(isCloudWorkerRuntime("Mozilla/5.0 Chrome/131"), true);
		const plan = resolveSttLoadPlan({
			userAgent: "Mozilla/5.0 Chrome/131",
			webgpu: false,
		});
		assert.equal(plan.repo, STT_SMALL_REPO);
		assert.equal(plan.device, "wasm");
	} finally {
		if (prev === undefined) delete g.__isSaladWorker;
		else g.__isSaladWorker = prev;
	}
});

test("the cloud worker does not fall back from small.en_timestamped to tiny", () => {
	const small = resolveSttLoadPlan({
		userAgent: STT_WORKER_UA,
		webgpu: true,
	});
	assert.equal(small.repo, STT_SMALL_REPO);
	assert.equal(sttFallbackPlan(small, { userAgent: STT_WORKER_UA }), null);
});

test("loadedSttModelId falls back to tiny when the engine has not reported", () => {
	assert.equal(loadedSttModelId(), STT_TINY_REPO);
});

test("stored transcripts without a model field are treated as tiny.en", () => {
	assert.equal(isTinyTranscriptModel("Xenova/whisper-tiny.en"), true);
	assert.equal(isTinyTranscriptModel(null), true);
	assert.equal(isTinyTranscriptModel(""), true);
	assert.equal(isTinyTranscriptModel(STT_WORKER_REPO), false);
	assert.equal(isTinyTranscriptModel(STT_SMALL_REPO), false);
});

test("the AI worker and main-thread shim both load through stt-model.js", () => {
	const worker = read("public/cfs-web/cfs-web-ai-worker.js");
	const main = read("public/cfs-web/cfs-web-ai.js");
	assert.match(worker, /\/cfs-web\/stt-model\.js/);
	assert.match(worker, /loadAsrPipeline/);
	assert.match(main, /\/cfs-web\/stt-model\.js/);
	assert.match(main, /loadAsrPipeline/);
	// Where it runs is tried in a browser: test/browser/speech-off-the-page.spec.ts.
	assert.match(
		main,
		/return mod\.checkWebGPU\(\);[\s\S]{0,120}return !!gpu\.available;/,
		"STT runs on the page where an adapter is really there, so small.en can load on the card",
	);
	assert.doesNotMatch(
		main,
		/isSaladWorker|salad-headless-worker/,
		"a machine with no graphics card must not transcribe on its page: it answered nothing else meanwhile",
	);
	const pool = read("workers/ai-image-video/src/context-pool.mjs");
	assert.match(
		pool,
		/userAgent:[\s\S]*salad-headless-worker/,
		"Playwright must set navigator.userAgent so blob workers see the cloud-worker token",
	);
	assert.match(
		pool,
		/env:\s*chromeLaunchEnv\(\)/,
		"Chrome must inherit the NVIDIA Vulkan ICD env, not Mesa/SwiftShader",
	);
	const stt = read("public/cfs-web/stt-model.js");
	assert.match(
		stt,
		/isSoftwareGpuAdapter/,
		"SwiftShader must not count as WebGPU — the fp32 encoder on CPU is slower than WASM",
	);
	assert.doesNotMatch(
		stt,
		/webgpu \|\| isCloudWorkerRuntime/,
		"a failed adapter probe must not still force device: webgpu on the worker",
	);
	assert.doesNotMatch(
		worker,
		/pipeline\("automatic-speech-recognition", "Xenova\/whisper-tiny\.en"/,
		"the worker must not hard-code tiny; selection belongs in stt-model.js",
	);
	assert.match(
		main,
		/chunk_length_s: 29/,
		"timestamped Whisper overflows word times at chunk_length_s 30",
	);
	assert.doesNotMatch(
		main,
		/language: "en"/,
		"English-only Whisper (.en) rejects language: en at generate()",
	);
	assert.doesNotMatch(
		main,
		/pipeline\("automatic-speech-recognition", "Xenova\/whisper-tiny\.en"/,
		"the main-thread path must not hard-code tiny; selection belongs in stt-model.js",
	);
});

test("long-form Whisper is mirrored, not carried in the core image", () => {
	const inventory = read("workers/ai-image-video/src/stack-plan.mjs");
	const verify = read("workers/ai-image-video/scripts/verify-models.mjs");
	for (const repo of [STT_WORKER_REPO, STT_SMALL_REPO]) {
		assert.ok(
			inventory.includes(`repo: "${repo}"`),
			`${repo} must be in the bake/mirror table so a streamed node can fetch it`,
		);
		assert.ok(
			verify.includes("requiredHfGroups") && inventory.includes(`repo: "${repo}"`),
			`${repo} must be in the verifier so a missing mirror file fails the build`,
		);
		assert.ok(
			!CORE_REPOS.has(repo),
			`${repo} is too large for CORE_REPOS — streaming is the point of the lean image`,
		);
	}
	assert.ok(
		CORE_REPOS.has(STT_TINY_REPO),
		"tiny.en stays in the core bake as the WASM fallback",
	);
});

test("a language reaches Whisper as its two- or three-letter code", async () => {
	const { whisperLanguageCode } = await import("../public/cfs-web/stt-model.js");
	assert.equal(whisperLanguageCode("es"), "es");
	assert.equal(whisperLanguageCode("pt-BR"), "pt");
	assert.equal(whisperLanguageCode("Japanese"), "ja");
	assert.equal(whisperLanguageCode("auto"), null);
	assert.equal(whisperLanguageCode(""), null);
	assert.equal(whisperLanguageCode(undefined), null);
});

test("a loop on one sound is cut, and real words are kept", async () => {
	const { dropRepeatLoops } = await import("../public/cfs-web/stt-model.js");
	const w = (text: string, i: number) => ({ text, start: i, end: i + 0.5 });
	const looped = dropRepeatLoops([w("बनाना", 0), w(`सिक्फा${"ँ".repeat(40)}`, 1)]);
	assert.deepEqual(looped.map((x: { text: string }) => x.text), ["बनाना", "सिक्फाँ"]);
	const repeated = dropRepeatLoops(Array.from({ length: 9 }, (_, i) => w("no", i)));
	assert.equal(repeated.length, 5, "five in a row may be real; a sixth is a loop");
	assert.equal(dropRepeatLoops([w("so", 0), w("so", 1), w("good", 2)]).length, 3);
});

test("a phrase that goes round is cut like one word, and what was said around it is kept", async () => {
	const { dropRepeatLoops } = await import("../public/cfs-web/stt-model.js");
	const said = (text: string) => text.split(" ").map((word, i) => ({ text: word, start: i, end: i + 0.5 }));
	const after = dropRepeatLoops(said(`We begin ${"the state of play ".repeat(14)}and so to work`)).map((w: { text: string }) => w.text).join(" ");
	assert.equal(after, `We begin ${"the state of play ".repeat(5)}and so to work`);
	const chorus = "more tea more tea more tea please";
	assert.equal(dropRepeatLoops(said(chorus)).length, 7, "three times over is how people talk");
});

test("a loop, and Welsh in what should be English, are doubted; speech is not", async () => {
	const { doubtfulWords } = await import("../public/cfs-web/stt-model.js");
	const doubt = (text: string, language: string) => doubtfulWords(text.split(" ").map((word, i) => ({ text: word, start: i, end: i + 0.5 })), language);
	const speech = "Ministers will bring forward legislation to protect our rivers, and to build the homes that families need across the whole of the United Kingdom.";
	const welsh = "Felly, mae'n gweithio ar gyfer gweithio. Mae\u2019n gwybod yma.";
	assert.equal(doubt(speech, "en"), 0);
	assert.equal(doubt(`${speech} ${welsh}`, "en"), 8, "a change into Welsh part-way, with either apostrophe");
	assert.equal(doubt(welsh, "cy"), 0);
	assert.equal(doubt(`${speech} ${"gweithio'r ".repeat(12)}`.trim(), "en"), 12);
	assert.equal(doubt(`Bueno, ${"y luego ".repeat(9)}`.trim(), "es"), 18, "a loop is a loop in any language");
	// What English speech has of it: a name, a letter, a party, a shortened word.
	assert.equal(doubt("Mae West met Mae Jemison and Mae Carol: X and Y, then Y again, for Plaid Cymru in Llandudno. Rock 'n' roll, y'all.", "en"), 0);
});

/** A stand-in Whisper: what it writes depends on the language it is told and on whether a cue came first. */
async function whisper(write: (told: string, cue: string) => string, detects = "en") {
	const { transcribeWords } = await import("../public/cfs-web/stt-model.js");
	const special = ["<|es|>", "<|en|>", "<|cy|>", "<|startoftranscript|>", "<|startofprev|>"];
	const encode = (text: string) => (special.includes(text) ? [special.indexOf(text)] : Array.from(text, (c) => c.codePointAt(0) ?? 0));
	class Row {
		constructor(readonly data: unknown[], readonly dims: number[] = [1, data.length]) {}
		slice(...at: Array<[number, null] | null>) {
			return new Row(this.data.slice(at.find((range) => range)?.[0] ?? 0));
		}
	}
	const hearings: Array<{ told: string; cue: string; barred: string[]; timed: number }> = [];
	const start = [100, 101, 102];
	type Heard = { sequences: Row; cross_attentions: Row[][] };
	type Ask = { language: string; decoder_input_ids?: number[]; bad_words_ids?: number[][] };
	const model = Object.assign(
		async () => ({ logits: { dims: [1, 1, special.length], data: special.map((s) => (s === `<|${detects}|>` ? 9 : 0)) } }),
		{
			_prepare_generation_config: (_: null, options: unknown) => options,
			_retrieve_init_tokens: () => start,
			_extract_token_timestamps: (out: Heard) => {
				assert.equal(out.sequences.data.length, out.cross_attentions.reduce((n, step) => n + step[0].data.length, 0), "words are timed without the cue");
				return out.sequences.data.length;
			},
			async generate(this: { _extract_token_timestamps: (out: Heard) => number }, options: Ask) {
				const ids = options.decoder_input_ids ?? start;
				const cue = String.fromCodePoint(...ids.slice(1, -start.length)).trim();
				const spoken = write(options.language, cue).split(" ");
				// Another hearing starts and ends in the middle of this one.
				await new Promise((resolve) => setTimeout(resolve, cue ? 5 : 1));
				const timed = this._extract_token_timestamps({
					sequences: new Row([...ids, ...spoken]),
					cross_attentions: [[new Row(ids)], ...spoken.map((w) => [new Row([w])])],
				});
				hearings.push({ told: options.language, cue, barred: (options.bad_words_ids ?? []).map((word) => String.fromCodePoint(...word)), timed: timed - start.length });
				return spoken;
			},
		},
	);
	const asr = Object.assign((audio: Float32Array, options: Ask): Promise<unknown> => asr._call(audio, options), {
		model,
		tokenizer: { encode },
		processor: async () => ({ input_features: new Row([0]) }),
		async _call(this: { model: typeof model }, _: Float32Array, options: Ask) {
			const spoken = await this.model.generate(options);
			return { text: spoken.join(" "), chunks: spoken.map((text, i) => ({ text: ` ${text}`, timestamp: [i, i + 0.5] })) };
		},
	});
	return { hearings, hear: (language?: string) => transcribeWords(asr, new Float32Array(16000), { language }) };
}

const LOOP = `Y ${"Llywodraeth y Prif Weinidog y ".repeat(14)}Llywodraeth`;
const SPEECH = "My Lords, my government will bring forward plans to build the homes that people need.";

test("English that comes back in Welsh is heard once more with a cue and without Welsh, and that hearing is kept", async () => {
	const { hear, hearings } = await whisper((_, cue) => (cue ? SPEECH : LOOP));
	const out = await hear("en");
	assert.equal(out.text, SPEECH);
	assert.equal(out.language, "en");
	assert.deepEqual(hearings.map((h) => [h.told, h.cue]), [["en", ""], ["en", "This is a recording in English, and all of it is in English."]]);
	assert.equal(hearings[1].timed, SPEECH.split(" ").length, "the cue is not among the words");
	assert.deepEqual(hearings[0].barred, []);
	for (const word of [" yn", " Mae", " Llywodraeth", "'r"]) assert.ok(hearings[1].barred.includes(word), word);
	// The next piece, and one that is heard at the same time, are heard as always.
	hearings.length = 0;
	await Promise.all([hear("en"), hear("en")]);
	assert.deepEqual(hearings.map((h) => h.cue !== ""), [false, false, true, true]);
});

test("British English taken for Welsh is heard as English, also when an earlier minute was; Welsh that holds up stays", async () => {
	const british = await whisper((told) => (told === "cy" ? LOOP : SPEECH), "cy");
	assert.deepEqual([(await british.hear()).language, british.hearings.length], ["en", 2]);
	assert.equal((await british.hear("cy")).language, "en");
	assert.deepEqual(british.hearings.slice(0, 2).map((h) => [h.told, h.cue]), [["cy", ""], ["en", ""]], "plain English first: with the cue it can leave sentences out");
	const stubborn = await whisper((_, cue) => (cue ? SPEECH : LOOP), "cy");
	assert.equal((await stubborn.hear()).text, SPEECH);
	assert.deepEqual(stubborn.hearings.map((h) => [h.told, h.cue !== ""]), [["cy", false], ["en", false], ["en", true]], "then with it");
	const welsh = await whisper(() => "Mae pawb yn hapus gyda'r cynllun newydd.", "cy");
	assert.deepEqual([(await welsh.hear()).language, welsh.hearings.length], ["cy", 1]);
	// Other languages are heard once: their loops are only cut.
	const spanish = await whisper(() => "y luego ".repeat(9).trim());
	const out = await spanish.hear("es");
	assert.deepEqual([out.language, out.words.length, spanish.hearings.length], ["es", 10, 1]);
});

test("good speech is heard once, and a second hearing that is no better is not used", async () => {
	const good = await whisper(() => SPEECH);
	await good.hear("en");
	assert.equal(good.hearings.length, 1);
	const chant = await whisper(() => "hey ".repeat(20).trim());
	assert.equal((await chant.hear("en")).words.length, 5);
	// Over music it may hand the cue back.
	const echo = await whisper((_, cue) => cue || LOOP);
	assert.doesNotMatch((await echo.hear("en")).text, /recording/);
	const breaks = await whisper((_, cue) => {
		if (cue) throw new Error("out of memory");
		return LOOP;
	});
	assert.match((await breaks.hear("en")).text, /^Y Llywodraeth/);
});

test("words Whisper gives no length share the next word's time instead of vanishing", async () => {
	const { spreadZeroLengthWords } = await import("../public/cfs-web/stt-model.js");
	const out = spreadZeroLengthWords([
		{ text: "today", start: 2.26, end: 2.5 },
		{ text: "I", start: 2.5, end: 2.5 },
		{ text: "will", start: 2.5, end: 2.5 },
		{ text: "show", start: 2.5, end: 2.8 },
		{ text: "it", start: 3, end: 3 },
	]);
	assert.deepEqual(out.map((w: { text: string }) => w.text), ["today", "I", "will", "show", "it"]);
	assert.deepEqual(out.slice(1, 4).map((w: { start: number; end: number }) => [w.start, w.end]), [[2.5, 2.6], [2.6, 2.7], [2.7, 2.8]]);
	assert.deepEqual([out[4].start, out[4].end], [3, 3.1]);
});

test("an English name inside Japanese or Chinese speech comes back as whole words", async () => {
	const { transcribeWords } = await import("../public/cfs-web/stt-model.js");
	// A stand-in pipeline: what transformers.js returns for jf_nezumi's preview.
	const pieces = ["こんにちは。", "Cont", "ent", "Re", "wards", " AI", "の", "ネ", "ズ", "ミ", "です。"];
	const asr = Object.assign(
		async () => ({ text: pieces.join(""), chunks: pieces.map((text, i) => ({ text, timestamp: [i * 0.3, i * 0.3 + 0.3] })) }),
		{ tokenizer: { encode: () => [1, 2], combineTokensIntoWords: () => [[], [], []] } },
	);
	const out = await transcribeWords(asr, new Float32Array(16000), { language: "ja" });
	assert.deepEqual(out.words.map((w: { text: string }) => w.text), ["こんにちは。", "Content", "Rewards", "AI", "の", "ネ", "ズ", "ミ", "です。"]);
	assert.equal(out.words[1].start, 0.3);
	assert.ok(Math.abs(out.words[1].end - 0.9) < 1e-9);
});
