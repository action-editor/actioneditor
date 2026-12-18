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
	assert.match(
		main,
		/__isSaladWorker/,
		"cloud-worker STT must detect the worker page flag, not only navigator.userAgent",
	);
	assert.match(
		main,
		/navigator\.gpu/,
		"any tab with WebGPU must run STT on the main thread so small.en can actually load",
	);
	assert.match(
		main,
		/salad-headless-worker/,
		"cloud-worker STT must run on the main thread where WebGPU already passed the GPU gate",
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
