/**
 * A registered `owner/name` backend can be selected on the engine
 * (lib/llm/engine.ts, lib/llm/backends/registry.ts).
 *
 * The registry held such a backend and the engine's factory could create it,
 * but `setBackendAndModel` took the three built-in ids only, so nothing could
 * choose one. A registered backend is its own runtime: it loads with no
 * WebGPU and no WebAssembly here, and the engine reports its id.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { registerLLMBackend, unregisterLLMBackend } from "../lib/llm/backends/registry";
import type { LLMBackend, LLMBackendRef } from "../lib/llm/backends/types";
import { BrowserLLMEngine } from "../lib/llm/engine";

test("a registered backend is selected, loads where no in-browser runtime could, and answers", async () => {
	BrowserLLMEngine._resetForTests();
	const id: LLMBackendRef = "acme/tiny";
	const loaded: string[] = [];
	const entry = {
		id,
		label: "Acme Tiny",
		create: (): LLMBackend => ({
			name: id,
			async initialize(modelId) {
				loaded.push(modelId);
			},
			async complete(prompt) {
				return `acme says ${prompt}`;
			},
			async isWebGPUAvailable() {
				return false;
			},
			async dispose() {},
		}),
	};
	registerLLMBackend(entry);
	const wasm = (globalThis as { WebAssembly?: unknown }).WebAssembly;
	try {
		// Node has no WebGPU; with WebAssembly gone too, a built-in could not load.
		Object.defineProperty(globalThis, "WebAssembly", { value: undefined, configurable: true, writable: true });
		const engine = BrowserLLMEngine.getInstance();
		engine.setBackendAndModel(id, "acme-model-1");
		await engine.initialize();
		assert.equal(engine.status, "ready");
		assert.equal(engine.backendRef, "acme/tiny");
		assert.equal(engine.backendId as string, "acme/tiny", "the older getter holds the same value");
		assert.equal(engine.modelId, "acme-model-1");
		assert.deepEqual(loaded, ["acme-model-1"]);
		assert.equal(await engine.complete("hi"), "acme says hi");
		assert.equal(engine.notice, null, "nothing was swapped");
		engine.dispose();
	} finally {
		Object.defineProperty(globalThis, "WebAssembly", { value: wasm, configurable: true, writable: true });
		unregisterLLMBackend(id);
		BrowserLLMEngine._resetForTests();
	}
});
