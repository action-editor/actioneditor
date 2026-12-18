/**
 * The engine's load race: the last requested model wins. A load that finishes
 * for a model nobody wants any more is disposed, never reported ready, and the
 * engine goes on to load the current request.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { BrowserLLMEngine } from "../lib/llm/engine";
import type { LLMBackend } from "../lib/llm/backends/types";

interface FakeBackend extends LLMBackend {
	finish: () => void;
	disposed: boolean;
	modelId: string | null;
}

function fakeBackends() {
	const created: FakeBackend[] = [];
	BrowserLLMEngine._setBackendFactoryForTests((backendId) => {
		let done!: () => void;
		const gate = new Promise<void>((res) => {
			done = res;
		});
		const backend: FakeBackend = {
			name: backendId,
			notice: null,
			disposed: false,
			modelId: null,
			finish: done,
			async isWebGPUAvailable() {
				return false;
			},
			async initialize(modelId) {
				backend.modelId = modelId;
				await gate;
			},
			async complete() {
				return `reply from ${backend.modelId}`;
			},
			async dispose() {
				backend.disposed = true;
			},
		} as FakeBackend;
		created.push(backend);
		return backend;
	});
	return created;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test.afterEach(() => {
	BrowserLLMEngine._setBackendFactoryForTests(null);
	BrowserLLMEngine._resetForTests();
});

test("a model requested mid-load replaces the one loading; the stale backend is disposed", async () => {
	BrowserLLMEngine._resetForTests();
	const created = fakeBackends();
	const engine = BrowserLLMEngine.getInstance();
	// wllama does not need WebGPU; the wasm check passes in Node.
	engine.setBackendAndModel("wllama", "gemma3-270m-it");
	const load = engine.initialize();
	await tick();
	assert.equal(created.length, 1);
	assert.equal(created[0].modelId, "gemma3-270m-it");

	// Someone asks for a different model while the first is still loading.
	engine.setBackendAndModel("wllama", "qwen3-0.6b");
	assert.equal(engine.status, "loading");
	created[0].finish();
	await tick();
	await tick();
	assert.equal(created[0].disposed, true, "the finished-but-wrong model is dropped");
	assert.notEqual(engine.status, "ready", "and never reported ready");
	assert.equal(created.length, 2, "the current request loads next");
	assert.equal(created[1].modelId, "qwen3-0.6b");
	created[1].finish();
	await load;
	assert.equal(engine.status, "ready");
	assert.equal(engine.modelId, "qwen3-0.6b");
	assert.equal(await engine.complete("hi"), "reply from qwen3-0.6b");
});

test("dispose during a load stops it instead of loading the next model", async () => {
	BrowserLLMEngine._resetForTests();
	const created = fakeBackends();
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel("wllama", "gemma3-270m-it");
	const load = engine.initialize();
	await tick();
	engine.dispose();
	created[0].finish();
	await assert.rejects(load, /unloaded while it was loading/);
	assert.equal(created.length, 1, "no second load");
	assert.equal(engine.status, "unloaded");
});

test("a second initialize for the same model joins the first", async () => {
	BrowserLLMEngine._resetForTests();
	const created = fakeBackends();
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel("wllama", "gemma3-270m-it");
	const a = engine.initialize();
	const b = engine.initialize();
	await tick();
	assert.equal(created.length, 1);
	created[0].finish();
	await Promise.all([a, b]);
	assert.equal(engine.status, "ready");
});
