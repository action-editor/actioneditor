/**
 * The provider seams: detection / segmentation registries in core and the LLM
 * backend registry. Built-in order is what the hardcoded chains were, a
 * preferred provider wins, and a provider that throws is skipped.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	createFaceDetector,
	type FaceDetectorProvider,
	listFaceDetectorProviders,
	registerFaceDetectorProvider,
	setPreferredFaceDetectorProvider,
	unregisterFaceDetectorProvider,
} from "../packages/actioneditor-core/src/ai/face-detector-provider";
import {
	createObjectDetector,
	listObjectDetectorProviders,
	type ObjectDetectorProvider,
	registerObjectDetectorProvider,
	setPreferredObjectDetectorProvider,
	unregisterObjectDetectorProvider,
} from "../packages/actioneditor-core/src/ai/object-detector-provider";
import { createProviderRegistry } from "../packages/actioneditor-core/src/ai/provider-registry";
import {
	createSegmentationProvider,
	disposeSegmentationProvider,
	getPreferredSegmentationProvider,
	listSegmentationProviders,
	registerSegmentationProvider,
	type SegmentationProvider,
	setPreferredSegmentationProvider,
	unregisterSegmentationProvider,
} from "../packages/actioneditor-core/src/ai/segmentation-provider";
import { RemoteBackend } from "../lib/llm/backends/remote-backend";
import {
	getLLMBackend,
	isPluginLLMBackendId,
	listLLMBackends,
	registerLLMBackend,
	unregisterLLMBackend,
} from "../lib/llm/backends/registry";
import type { LLMBackend, LLMBackendRef } from "../lib/llm/backends/types";
import { WebLLMBackend } from "../lib/llm/backends/webllm-backend";
import { WllamaBackend } from "../lib/llm/backends/wllama-backend";
import { BrowserLLMEngine } from "../lib/llm/engine";

const quiet = async <T>(work: () => Promise<T>): Promise<{ value: T; warnings: number }> => {
	const warn = console.warn;
	const log = console.log;
	let warnings = 0;
	console.warn = () => {
		warnings++;
	};
	console.log = () => {};
	try {
		return { value: await work(), warnings };
	} finally {
		console.warn = warn;
		console.log = log;
	}
};

test("built-in providers keep the order the factories had hardcoded", () => {
	assert.deepEqual(
		listFaceDetectorProviders().map((p) => p.id),
		["native", "mediapipe", "fallback"],
	);
	assert.deepEqual(
		listSegmentationProviders().map((p) => p.id),
		["mediapipe", "heuristic"],
	);
	assert.deepEqual(
		listObjectDetectorProviders().map((p) => p.id),
		["mediapipe"],
	);
});

test("the native face detector is offered only where the API exists", async () => {
	const native = listFaceDetectorProviders().find((p) => p.id === "native")!;
	assert.equal(await native.isAvailable(), "FaceDetector" in globalThis);
});

test("registry: priority order, ties by registration, preferred first, unavailable passed over", async () => {
	const reg = createProviderRegistry<{ name: string }>("test");
	const entry = (id: string, priority: number, available = true) => ({
		id,
		label: id,
		priority,
		isAvailable: async () => available,
		create: () => ({ name: id }),
	});
	reg.register(entry("low", 0));
	reg.register(entry("high", 200));
	reg.register(entry("tie", 200));
	reg.register(entry("absent", 900, false));
	assert.deepEqual(
		reg.list().map((p) => p.id),
		["absent", "high", "tie", "low"],
	);
	assert.equal((await reg.select(() => {})).id, "high");
	reg.setPreferred("low");
	assert.equal((await reg.select(() => {})).id, "low");
	// A preferred provider that cannot run here falls back to priority order.
	reg.setPreferred("absent");
	assert.equal((await reg.select(() => {})).id, "high");
	// So does a preferred id nothing registered.
	reg.setPreferred("nobody/here");
	assert.equal((await reg.select(() => {})).id, "high");
	reg.setPreferred(null);
	assert.equal(reg.unregister("high"), true);
	assert.equal(reg.unregister("high"), false);
	assert.equal((await reg.select(() => {})).id, "tie");
	assert.throws(() => reg.register(entry("tie", 1)), /already registered/);
});

test("registry: a provider that throws is skipped, logged once, and never fatal", async () => {
	const reg = createProviderRegistry<{ name: string }>("test");
	reg.register({
		id: "probe-throws",
		label: "",
		priority: 500,
		isAvailable: () => {
			throw new Error("probe");
		},
		create: () => ({ name: "probe-throws" }),
	});
	reg.register({
		id: "create-throws",
		label: "",
		priority: 400,
		isAvailable: () => true,
		create: () => {
			throw new Error("create");
		},
	});
	reg.register({ id: "init-throws", label: "", priority: 300, isAvailable: () => true, create: () => ({ name: "init-throws" }) });
	reg.register({ id: "works", label: "", priority: 0, isAvailable: () => true, create: () => ({ name: "works" }) });
	const init = (p: { name: string }) => {
		if (p.name === "init-throws") throw new Error("init");
	};
	const first = await quiet(() => reg.select(init));
	assert.equal(first.value.id, "works");
	assert.equal(first.warnings, 3);
	const second = await quiet(() => reg.select(init));
	assert.equal(second.value.id, "works");
	assert.equal(second.warnings, 0);

	// With nothing left that works, the last failure is what the caller gets.
	reg.unregister("works");
	await assert.rejects(
		quiet(() => reg.select(init)),
		/init/,
	);
});

const fakeFace = (name: string): FaceDetectorProvider => ({
	name,
	initialize: async () => {},
	detect: async () => [],
	dispose: () => {},
});

test("face detector: a registered provider is chosen by priority or preference, a failing one is skipped", async () => {
	const top = { id: "acme/top", label: "Top", priority: 1000, isAvailable: async () => true, create: () => fakeFace("acme/top") };
	const low = { id: "acme/low", label: "Low", priority: 1, isAvailable: async () => true, create: () => fakeFace("acme/low") };
	const broken = {
		id: "acme/broken",
		label: "Broken",
		priority: 2000,
		isAvailable: async (): Promise<boolean> => {
			throw new Error("no gpu");
		},
		create: () => fakeFace("acme/broken"),
	};
	registerFaceDetectorProvider(top);
	registerFaceDetectorProvider(low);
	registerFaceDetectorProvider(broken);
	try {
		assert.deepEqual(
			listFaceDetectorProviders().map((p) => p.id),
			["acme/broken", "acme/top", "native", "mediapipe", "acme/low", "fallback"],
		);
		assert.equal((await quiet(createFaceDetector)).value.name, "acme/top");
		setPreferredFaceDetectorProvider("acme/low");
		assert.equal((await quiet(createFaceDetector)).value.name, "acme/low");
		setPreferredFaceDetectorProvider("acme/broken");
		assert.equal((await quiet(createFaceDetector)).value.name, "acme/top");
	} finally {
		setPreferredFaceDetectorProvider(null);
		for (const p of [top, low, broken]) unregisterFaceDetectorProvider(p.id);
	}
	assert.deepEqual(
		listFaceDetectorProviders().map((p) => p.id),
		["native", "mediapipe", "fallback"],
	);
});

test("segmentation: the shared provider is chosen again when the registry or the preference changes", async () => {
	let made = 0;
	const fake = (name: string): SegmentationProvider => ({
		name,
		initialize: async () => {
			made++;
		},
		segment: async () => ({ alpha: new Uint8ClampedArray(1), width: 1, height: 1, method: name }),
		dispose: () => {},
	});
	const a = { id: "acme/a", label: "A", priority: 1000, isAvailable: async () => true, create: () => fake("acme/a") };
	const b = { id: "acme/b", label: "B", priority: 900, isAvailable: async () => true, create: () => fake("acme/b") };
	registerSegmentationProvider(a);
	registerSegmentationProvider(b);
	try {
		const [one, two] = await Promise.all([createSegmentationProvider(), createSegmentationProvider()]);
		assert.equal(one.name, "acme/a");
		assert.equal(one, two);
		assert.equal(made, 1);
		assert.equal(await createSegmentationProvider(), one);
		setPreferredSegmentationProvider("acme/b");
		assert.equal(getPreferredSegmentationProvider(), "acme/b");
		assert.equal((await createSegmentationProvider()).name, "acme/b");
		setPreferredSegmentationProvider(null);
		unregisterSegmentationProvider("acme/a");
		assert.equal((await createSegmentationProvider()).name, "acme/b");
	} finally {
		setPreferredSegmentationProvider(null);
		unregisterSegmentationProvider("acme/a");
		unregisterSegmentationProvider("acme/b");
		disposeSegmentationProvider();
	}
});

test("object detector: a registered provider can stand in for MediaPipe", async () => {
	const fake: ObjectDetectorProvider = { name: "acme/yolo", initialize: async () => {}, detectForVideo: () => [], dispose: () => {} };
	const entry = { id: "acme/yolo", label: "YOLO", priority: 1, isAvailable: async () => true, create: () => fake };
	registerObjectDetectorProvider(entry);
	try {
		setPreferredObjectDetectorProvider("acme/yolo");
		assert.equal(await createObjectDetector(), fake);
	} finally {
		setPreferredObjectDetectorProvider(null);
		unregisterObjectDetectorProvider("acme/yolo");
	}
});

// ─── LLM backends ────────────────────────────────────────────────────────────

const engineFactory = (id: string): LLMBackend =>
	(BrowserLLMEngine as unknown as { defaultBackendFactory(id: string): LLMBackend }).defaultBackendFactory(id);

test("LLM: the three built-ins are registered and the engine picks what it always did", () => {
	assert.deepEqual(
		listLLMBackends().map((b) => b.id),
		["wllama", "webllm", "remote"],
	);
	assert.ok(engineFactory("wllama") instanceof WllamaBackend);
	assert.ok(engineFactory("webllm") instanceof WebLLMBackend);
	assert.ok(engineFactory("remote") instanceof RemoteBackend);
	// The old three-way choice sent anything else to WebLLM.
	assert.ok(engineFactory("something-else") instanceof WebLLMBackend);
	assert.ok(engineFactory("nobody/registered") instanceof WebLLMBackend);
});

test("LLM: a namespaced backend registers, is looked up by the engine, and a built-in cannot be replaced", () => {
	const id: LLMBackendRef = "acme/tiny";
	const made: LLMBackend = {
		name: id,
		initialize: async () => {},
		complete: async () => "ok",
		isWebGPUAvailable: async () => false,
		dispose: async () => {},
	};
	const entry = { id, label: "Tiny", create: () => made };
	assert.equal(isPluginLLMBackendId("acme/tiny"), true);
	assert.equal(isPluginLLMBackendId("tiny"), false);
	assert.throws(() => registerLLMBackend({ id: "tiny" as LLMBackendRef, label: "", create: () => made }), /owner\/name/);
	assert.throws(() => registerLLMBackend({ id: "wllama", label: "", create: () => made }), /already registered/);
	registerLLMBackend(entry);
	registerLLMBackend(entry);
	try {
		assert.equal(getLLMBackend("acme/tiny"), entry);
		assert.equal(listLLMBackends().length, 4);
		assert.equal(engineFactory("acme/tiny"), made);
	} finally {
		assert.equal(unregisterLLMBackend("acme/tiny"), true);
	}
	assert.equal(unregisterLLMBackend("wllama"), false);
	assert.equal(listLLMBackends().length, 3);
});
