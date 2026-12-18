/**
 * Browser transcription sat at "Loading Whisper… 5%" for minutes, with nothing
 * to tell a first download of several hundred MB from a read of the browser's
 * cache or a model already loaded in the tab (lib/transcript/whisper-load-progress.ts).
 * The model is not downloaded per job: the tab keeps it loaded and
 * transformers.js keeps its files in Cache Storage.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	createStageByteCounter,
	TRANSFORMERS_CACHE_NAME,
	whisperFilesCached,
	whisperLoadReport,
} from "../lib/transcript/whisper-load-progress";

const MB = 1024 * 1024;
const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");

test("a model already loaded in the tab says so and ends the load", () => {
	const report = whisperLoadReport({ inMemory: true, cached: null, loadedBytes: 0, totalBytes: null });
	assert.equal(report.progress, 7);
	assert.match(report.message, /already loaded in this tab/);
});

test("a cache read and a first download are told apart, with their bytes", () => {
	const fromCache = whisperLoadReport({ inMemory: false, cached: true, loadedBytes: 100 * MB, totalBytes: 400 * MB });
	assert.equal(fromCache.message, "Loading Whisper from this browser's cache… 100 of 400 MB");
	const download = whisperLoadReport({ inMemory: false, cached: false, loadedBytes: 0, totalBytes: null });
	assert.equal(download.message, "Downloading Whisper (first use in this browser; it is kept for next time)…");
	const downloading = whisperLoadReport({ inMemory: false, cached: false, loadedBytes: 30 * MB, totalBytes: 300 * MB });
	assert.match(downloading.message, /^Downloading Whisper .*… 30 of 300 MB$/);
	// The cache could not be read: no claim either way.
	const unknown = whisperLoadReport({ inMemory: false, cached: null, loadedBytes: 50 * MB, totalBytes: null });
	assert.equal(unknown.message, "Loading Whisper… 50 MB");
});

test("the bar moves with the bytes and never goes back", () => {
	const at = (loaded: number, total: number | null, last?: number) =>
		whisperLoadReport({ inMemory: false, cached: false, loadedBytes: loaded, totalBytes: total }, last).progress;
	assert.equal(at(0, 400 * MB), 2);
	assert.equal(at(200 * MB, 400 * MB), 4);
	assert.equal(at(400 * MB, 400 * MB), 7);
	// A second file starts and the total grows: the share drops, the bar holds.
	assert.equal(at(200 * MB, 800 * MB, 4), 4);
	assert.equal(at(10 * MB, null, 6), 6);
	// The load owns 2 to 7; the media download starts at 8.
	assert.equal(at(900 * MB, 400 * MB, 9), 7);
});

test("the cache check looks for this repo's weights", () => {
	const repo = "onnx-community/whisper-small.en_timestamped";
	const config = `https://huggingface.co/${repo}/resolve/main/config.json`;
	const weights = `https://huggingface.co/${repo}/resolve/main/onnx/encoder_model_quantized.onnx`;
	assert.equal(whisperFilesCached([config, weights], repo), true);
	assert.equal(whisperFilesCached([config], repo), false, "a config is not the model");
	assert.equal(whisperFilesCached([`${weights}?download=true`], repo), true);
	assert.equal(
		whisperFilesCached(["https://huggingface.co/onnx-community/whisper-base/resolve/main/onnx/encoder_model.onnx"], repo),
		false,
	);
	assert.equal(whisperFilesCached([], repo), false);
});

test("the byte counter sums one stage's files and finishes a file on done", () => {
	const counter = createStageByteCounter("stt");
	assert.deepEqual(counter.totals(), { loadedBytes: 0, totalBytes: null });
	assert.equal(counter.add({ type: "progress", stage: "tts", file: "voice.onnx", loaded: 5, total: 10 }), false);
	assert.equal(counter.add({ type: "progress", stage: "stt", file: "encoder.onnx", loaded: 10, total: 100 }), true);
	assert.equal(counter.add({ type: "progress", stage: "stt", file: "decoder.onnx", loaded: 0, total: 300 }), true);
	assert.deepEqual(counter.totals(), { loadedBytes: 10, totalBytes: 400 });
	assert.equal(counter.add({ type: "progress", stage: "stt", file: "encoder.onnx", loaded: 10, total: 100 }), false);
	assert.equal(counter.add({ type: "progress", stage: "stt", file: "encoder.onnx", status: "done" }), true);
	assert.deepEqual(counter.totals(), { loadedBytes: 100, totalBytes: 400 });
	assert.equal(counter.add({ type: "status", stage: "stt" }), false);
});

test("the cache named is the one the speech worker writes", () => {
	assert.equal(TRANSFORMERS_CACHE_NAME, "transformers-cache");
	assert.match(read("public/cfs-web/cfs-web-ai-worker.js"), /env\.useBrowserCache = true/);
	assert.ok(read("public/lib/transformers/transformers.min.js").includes(`caches.open("${TRANSFORMERS_CACHE_NAME}")`));
});

test("a tab transcription reports the load through these", () => {
	const transcribe = read("lib/transcript/browser.ts");
	// The download question's answer and the stop button go with it (lib/browser-ai/download-consent.ts).
	assert.match(transcribe, /await ensureSttLoaded\(onProgress, \{ download, signal \}\);/);
	assert.match(transcribe, /caches\.open\(TRANSFORMERS_CACHE_NAME\)/);
	assert.match(transcribe, /createStageByteCounter\("stt"\)/);
	assert.match(transcribe, /__CFS_aiLoaded\?\.\(\)\.stt === true/);
	const handlers = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.match(handlers, /const \{ whisperLoadReport \} = await import\("@\/lib\/transcript\/whisper-load-progress"\)/);
	assert.match(handlers, /loadProgress = report\.progress;/);
});
