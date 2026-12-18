/**
 * The Memory64 probe behind the wllama GPU build decision. Chrome 156 takes
 * i64 memory limits as BigInt only; the old Number-only probe threw there and
 * every wllama model loaded on the CPU.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { wasmMemory64Supported } from "../lib/browser-ai/device-probe";

type Descriptor = { initial: unknown; maximum: unknown; address?: string };

function withMemory(ctor: (d: Descriptor) => void, run: () => void) {
	const real = globalThis.WebAssembly;
	(globalThis as unknown as { WebAssembly: unknown }).WebAssembly = {
		...real,
		Memory: class {
			constructor(d: Descriptor) {
				ctor(d);
			}
		},
	};
	try {
		run();
	} finally {
		(globalThis as unknown as { WebAssembly: unknown }).WebAssembly = real;
	}
}

test("Chrome 156: BigInt limits only", () => {
	withMemory(
		(d) => {
			if (d.address === "i64" && typeof d.initial !== "bigint") throw new TypeError("Cannot convert 1 to a BigInt");
		},
		() => assert.equal(wasmMemory64Supported(), true),
	);
});

test("older Chrome: Number limits only", () => {
	withMemory(
		(d) => {
			if (d.address === "i64" && typeof d.initial === "bigint") throw new TypeError("Cannot convert a BigInt value to a number");
		},
		() => assert.equal(wasmMemory64Supported(), true),
	);
});

test("no Memory64: both forms refused", () => {
	withMemory(
		(d) => {
			if (d.address === "i64") throw new TypeError("WebAssembly.Memory(): unknown property address");
		},
		() => assert.equal(wasmMemory64Supported(), false),
	);
});

test("the backend and the device probe share the one probe", () => {
	const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
	assert.match(read("lib/llm/backends/wllama-backend.ts"), /return wasmMemory64Supported\(\);/);
	assert.match(read("lib/browser-ai/device-probe.ts"), /const memory64 = wasmMemory64Supported\(\);/);
	assert.match(read("package.json"), /tsx --test test\/wasm-memory64-probe\.test\.ts/, "the unit chain runs this file");
});
