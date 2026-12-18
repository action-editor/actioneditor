/**
 * An editor plugin as an LLM backend (lib/llm/backends/plugin-backend.ts).
 *
 * The adapter between the registry and a plugin: what a plugin may declare,
 * registering and unregistering, a completion through the engine with a
 * transport that streams, stopping, the time and size limits, JSON mode, what
 * happens to a saved choice when the plugin is switched off, and the privacy
 * rule: a plugin's model is used only when the person picked it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { candidateChoices } from "../lib/browser-ai/llm-session";
import {
	choiceValidFor,
	defaultBrowserAiPreference,
	type LlmChoice,
	type LlmScope,
	normalizeBrowserAiPreference,
	resolveLlmChoice,
	scopeDefault,
	toTaskModelPreferences,
	withChoice,
} from "../lib/browser-ai/browser-ai-preference";
import { llmDownloadTarget } from "../lib/browser-ai/download-consent";
import {
	llmFamily,
	llmVariant,
	parseLlmVariant,
} from "../lib/browser-ai/families/llm";
import {
	DEFAULT_BACKEND,
	DEFAULT_MODEL_ID,
	getFallbackModel,
	MODEL_CATALOG,
} from "../lib/llm/backends/model-catalog";
import {
	parsePluginLLMBackend,
	type PluginLLMBackendDef,
	type PluginLLMRequest,
	type PluginLLMTransport,
	registerPluginLLMBackend,
} from "../lib/llm/backends/plugin-backend";
import {
	createLLMBackend,
	getLLMBackend,
	getRegisteredLLMModel,
	isBuiltinLLMBackendId,
	listLLMBackends,
	listPickableLLMBackends,
} from "../lib/llm/backends/registry";
import { TASK_CATEGORIES } from "../lib/llm/backends/task-model-registry";
import type { LLMBackend, LLMBackendRef } from "../lib/llm/backends/types";
import { BrowserLLMEngine } from "../lib/llm/engine";

const ID = "plugin-acme-llm/local";
const DEF: PluginLLMBackendDef = {
	id: ID,
	label: "Acme models",
	models: [
		{ id: "acme-small", label: "Acme Small", contextTokens: 8192 },
		{ id: "acme-large.v2", label: "Acme Large" },
	],
};
const DEVICE = { isMobile: false, ramBudgetBytes: null };
const SCOPES: LlmScope[] = [...TASK_CATEGORIES.map((c) => c.id), "director"];

/** A transport that records what it was sent and answers with `reply`. */
function recordingTransport(
	reply: (
		input: PluginLLMRequest,
		onDelta: (t: string) => void,
		signal: AbortSignal,
	) => Promise<{ text: string }>,
) {
	const seen: PluginLLMRequest[] = [];
	const transport: PluginLLMTransport = {
		request(input, onDelta, signal) {
			seen.push(input);
			return reply(input, onDelta, signal);
		},
	};
	return { seen, transport };
}

/** Built-in backends that load at once and say who they are; registered ones stay real. */
function fakeBuiltins(
	opts: { failing?: LLMBackendRef[] } = {},
): LLMBackendRef[] {
	const created: LLMBackendRef[] = [];
	BrowserLLMEngine._setBackendFactoryForTests((backendId) => {
		created.push(backendId);
		if (!isBuiltinLLMBackendId(backendId) && getLLMBackend(backendId))
			return createLLMBackend(backendId);
		const backend: LLMBackend = {
			name: backendId,
			async initialize() {
				if (opts.failing?.includes(backendId))
					throw new Error(`${backendId} cannot load here`);
			},
			async complete(prompt) {
				return `${backendId} says ${prompt}`;
			},
			async isWebGPUAvailable() {
				return false;
			},
			async dispose() {},
		};
		return backend;
	});
	return created;
}

let off: (() => void) | null = null;

test.afterEach(() => {
	off?.();
	off = null;
	BrowserLLMEngine._setBackendFactoryForTests(null);
	BrowserLLMEngine.setDownloadGuard(null);
	BrowserLLMEngine._resetForTests();
});

// ─── What a plugin may declare ───────────────────────────────────────────────

test("a well-formed backend parses to a clean copy", () => {
	const parsed = parsePluginLLMBackend(JSON.parse(JSON.stringify(DEF)));
	assert.equal(parsed.ok, true);
	if (parsed.ok) assert.deepEqual(parsed.def, DEF);
});

test("what a plugin may not declare is refused with one sentence naming the field", () => {
	const model = { id: "m1", label: "Model one" };
	const refused: Array<[unknown, RegExp]> = [
		[null, /must be an object/],
		[[], /must be an object/],
		[{ ...DEF, extra: 1 }, /unknown key "extra"/],
		[{ ...DEF, id: "nope" }, /id must look like owner\/name/],
		[{ ...DEF, id: "wllama" }, /id must look like owner\/name/],
		[{ ...DEF, id: "Acme/Model" }, /id must look like owner\/name/],
		[{ ...DEF, id: `a/${"b".repeat(90)}` }, /id must look like owner\/name/],
		[{ ...DEF, label: "" }, /label must not be empty/],
		[
			{ ...DEF, label: " padded " },
			/label must not be empty or start or end with a space/,
		],
		[{ ...DEF, label: 7 }, /label must be text/],
		[{ ...DEF, label: "x".repeat(61) }, /label must be 60 characters or fewer/],
		[{ ...DEF, label: "two\nlines" }, /label must be one line/],
		[{ ...DEF, models: [] }, /at least one model/],
		[{ ...DEF, models: "m1" }, /at least one model/],
		[
			{
				...DEF,
				models: Array.from({ length: 9 }, (_, i) => ({
					id: `m${i}`,
					label: `M ${i}`,
				})),
			},
			/8 models at most/,
		],
		[{ ...DEF, models: ["m1"] }, /models\[0\] must be an object/],
		[
			{ ...DEF, models: [{ ...model, url: "https://example.com" }] },
			/models\[0\] has an unknown key "url"/,
		],
		[
			{ ...DEF, models: [{ ...model, id: "Upper" }] },
			/models\[0\]\.id must start with/,
		],
		[
			{ ...DEF, models: [{ ...model, id: "has:colon" }] },
			/models\[0\]\.id must start with/,
		],
		[
			{ ...DEF, models: [{ ...model, id: "https://example.com/m.gguf" }] },
			/models\[0\]\.id must start with/,
		],
		[
			{ ...DEF, models: [{ ...model, id: "m".repeat(41) }] },
			/models\[0\]\.id must start with/,
		],
		[
			{ ...DEF, models: [model, { ...model }] },
			/models\[1\]\.id "m1" is listed twice/,
		],
		[
			{ ...DEF, models: [{ ...model, label: "y".repeat(61) }] },
			/models\[0\]\.label must be 60 characters or fewer/,
		],
		[
			{ ...DEF, models: [{ ...model, contextTokens: 12.5 }] },
			/models\[0\]\.contextTokens must be a whole number/,
		],
		[
			{ ...DEF, models: [{ ...model, contextTokens: 1e12 }] },
			/models\[0\]\.contextTokens must be a whole number/,
		],
		[
			{ ...DEF, models: [{ ...model, contextTokens: "8192" }] },
			/models\[0\]\.contextTokens must be a whole number/,
		],
	];
	for (const [raw, pattern] of refused) {
		const parsed = parsePluginLLMBackend(raw);
		assert.equal(
			parsed.ok,
			false,
			`refused: ${JSON.stringify(raw)?.slice(0, 80)}`,
		);
		if (!parsed.ok) {
			assert.match(parsed.error, pattern);
			assert.match(parsed.error, /^[^\n]+\.$/, "one sentence");
		}
	}
});

// ─── Registering ─────────────────────────────────────────────────────────────

test("registering lists the backend with its label and models; the returned function takes it out", () => {
	const before = listLLMBackends().length;
	const { transport } = recordingTransport(async () => ({ text: "" }));
	const unregister = registerPluginLLMBackend(DEF, transport);
	assert.equal(listLLMBackends().length, before + 1);
	assert.deepEqual(
		listPickableLLMBackends().map((b) => ({
			id: b.id,
			label: b.label,
			models: b.models,
		})),
		[{ id: ID, label: "Acme models", models: DEF.models }],
	);
	assert.equal(getRegisteredLLMModel(ID, "acme-small")?.contextTokens, 8192);
	assert.equal(getRegisteredLLMModel(ID, "missing"), undefined);
	assert.throws(
		() => registerPluginLLMBackend(DEF, transport),
		/already registered/,
	);
	unregister();
	unregister();
	assert.equal(listLLMBackends().length, before);
	assert.deepEqual(listPickableLLMBackends(), []);
	assert.deepEqual(
		listLLMBackends().map((b) => b.id),
		["wllama", "webllm", "remote"],
		"the built-ins stay, and are never in the pickable list",
	);
});

test("a definition that does not parse, or no transport, is not registered", () => {
	const { transport } = recordingTransport(async () => ({ text: "" }));
	assert.throws(
		() => registerPluginLLMBackend({ ...DEF, id: "webllm" }, transport),
		/owner\/name/,
	);
	assert.throws(
		() => registerPluginLLMBackend({ ...DEF, models: [] }, transport),
		/at least one model/,
	);
	assert.throws(
		() => registerPluginLLMBackend(DEF, {} as PluginLLMTransport),
		/transport/,
	);
	assert.deepEqual(listPickableLLMBackends(), []);
});

test("an older registration's function does not take out a newer one under the same id", () => {
	const { transport } = recordingTransport(async () => ({ text: "" }));
	const first = registerPluginLLMBackend(DEF, transport);
	first();
	off = registerPluginLLMBackend(DEF, transport);
	first();
	assert.equal(listPickableLLMBackends().length, 1);
});

// ─── Through the engine ──────────────────────────────────────────────────────

test("a picked plugin model answers through the engine: streamed pieces, then the final text", async () => {
	const pieces: string[] = [];
	const { seen, transport } = recordingTransport(async (_input, onDelta) => {
		for (const piece of ["Hel", "lo ", "there"]) {
			pieces.push(piece);
			onDelta(piece);
			await new Promise((r) => setTimeout(r, 1));
		}
		return { text: "Hello there", usage: { inputTokens: 3, outputTokens: 2 } };
	});
	off = registerPluginLLMBackend(DEF, transport);
	const wasm = (globalThis as { WebAssembly?: unknown }).WebAssembly;
	try {
		// Nothing of this device's is needed: no WebGPU (Node has none) and no WebAssembly.
		Object.defineProperty(globalThis, "WebAssembly", {
			value: undefined,
			configurable: true,
			writable: true,
		});
		const engine = BrowserLLMEngine.getInstance();
		engine.setBackendAndModel(ID, "acme-small");
		const progress: Array<[number, string]> = [];
		await engine.initialize((pct, msg) => progress.push([pct, msg]));
		assert.equal(engine.status, "ready");
		assert.equal(engine.backendRef, ID);
		assert.equal(engine.modelId, "acme-small");
		assert.equal(engine.contextSize, 8192, "the context the plugin declared");
		assert.deepEqual(progress, [[1, "Acme models is ready"]]);
		assert.match(
			engine.notice ?? "",
			/plugin "Acme models"/,
			"the load note says who answers",
		);
		const text = await engine.complete("Say hello", {
			systemPrompt: "Be brief.",
			maxTokens: 64,
			temperature: 0.2,
		});
		assert.equal(text, "Hello there");
		assert.deepEqual(pieces, ["Hel", "lo ", "there"]);
		assert.deepEqual(seen, [
			{
				model: "acme-small",
				prompt: "Say hello",
				systemPrompt: "Be brief.",
				json: false,
				maxTokens: 64,
				temperature: 0.2,
			},
		]);
		assert.equal(
			JSON.stringify(seen[0]),
			JSON.stringify(JSON.parse(JSON.stringify(seen[0]))),
			"plain JSON crosses",
		);
	} finally {
		Object.defineProperty(globalThis, "WebAssembly", {
			value: wasm,
			configurable: true,
			writable: true,
		});
	}
});

test("a model the plugin does not offer fails to load in a plain sentence", async () => {
	const { transport } = recordingTransport(async () => ({ text: "x" }));
	off = registerPluginLLMBackend(DEF, transport);
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "not-offered");
	await assert.rejects(
		engine.initialize(),
		/The plugin "Acme models" does not offer a model called "not-offered"\./,
	);
	assert.equal(engine.status, "error");
});

test("Stop reaches the plugin and the caller gets Stopped at once", async () => {
	let transportSignal: AbortSignal | null = null;
	const { transport } = recordingTransport(
		(_input, _onDelta, signal) =>
			new Promise(() => {
				transportSignal = signal;
			}),
	);
	off = registerPluginLLMBackend(DEF, transport);
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await engine.initialize();
	const stop = new AbortController();
	const pending = engine.complete("a long question", { signal: stop.signal });
	await new Promise((r) => setTimeout(r, 5));
	stop.abort();
	await assert.rejects(pending, /^Error: Stopped$/);
	assert.equal(
		(transportSignal as AbortSignal | null)?.aborted,
		true,
		"the plugin is told to stop",
	);
	assert.equal(
		engine.status,
		"ready",
		"a stopped answer leaves the model loaded",
	);

	const already = new AbortController();
	already.abort();
	await assert.rejects(
		engine.complete("again", { signal: already.signal }),
		/^Error: Stopped$/,
	);
});

test("a plugin that never answers is given up on, with a plain sentence", async () => {
	let transportSignal: AbortSignal | null = null;
	const { transport } = recordingTransport(
		(_input, _onDelta, signal) =>
			new Promise(() => {
				transportSignal = signal;
			}),
	);
	off = registerPluginLLMBackend(DEF, transport, { timeoutMs: 25 });
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await engine.initialize();
	await assert.rejects(
		engine.complete("hello?"),
		/The plugin "Acme models" did not answer within 1 seconds\./,
	);
	assert.equal((transportSignal as AbortSignal | null)?.aborted, true);
	assert.equal(engine.status, "ready");
	assert.equal(engine.backendRef, ID, "no other backend was swapped in");
});

test("an answer over the size cap is refused: as a whole, and as a stream that never ends", async () => {
	let mode: "whole" | "stream" = "whole";
	let streamSignal: AbortSignal | null = null;
	const { transport } = recordingTransport(async (_input, onDelta, signal) => {
		if (mode === "whole") return { text: "x".repeat(101) };
		streamSignal = signal;
		for (let i = 0; i < 1000 && !signal.aborted; i++) {
			onDelta("0123456789");
			await new Promise((r) => setTimeout(r, 0));
		}
		return { text: "short" };
	});
	off = registerPluginLLMBackend(DEF, transport, { maxReplyChars: 100 });
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await engine.initialize();
	await assert.rejects(
		engine.complete("one"),
		/sent a longer answer than is accepted \(100 characters at most\)\./,
	);
	mode = "stream";
	await assert.rejects(
		engine.complete("two"),
		/sent a longer answer than is accepted/,
	);
	assert.equal(
		(streamSignal as AbortSignal | null)?.aborted,
		true,
		"the stream was cut off",
	);
});

test("a question over the request cap is not sent; pictures are not sent", async () => {
	const { seen, transport } = recordingTransport(async () => ({ text: "ok" }));
	off = registerPluginLLMBackend(DEF, transport, { maxRequestChars: 50 });
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await engine.initialize();
	await assert.rejects(
		engine.complete("p".repeat(40), { systemPrompt: "s".repeat(20) }),
		/more than the plugin "Acme models" is sent in one question/,
	);
	await assert.rejects(
		engine.complete("look", { images: [new ArrayBuffer(4)] }),
		/answers text only/,
	);
	assert.deepEqual(seen, []);
});

test("what the plugin throws or sends back wrong becomes the engine's ordinary error", async () => {
	let reply: () => Promise<unknown> = async () => ({ text: "ok" });
	const { transport } = recordingTransport(
		() => reply() as Promise<{ text: string }>,
	);
	off = registerPluginLLMBackend(DEF, transport);
	const created = fakeBuiltins();
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await engine.initialize();

	reply = async () => {
		throw new Error(`key\nrejected ${"!".repeat(500)}`);
	};
	const err = await engine.complete("q").then(
		() => null,
		(e: unknown) => e,
	);
	assert.ok(err instanceof Error);
	assert.match(
		err.message,
		/^The plugin "Acme models" could not answer: key rejected !+…$/,
	);
	assert.ok(err.message.length < 280, "a plugin's message is cut short");
	assert.ok(!err.message.includes("\n"));

	for (const bad of [
		null,
		"text",
		{ text: 5 },
		{},
		{ text: { toString: () => "x" } },
	]) {
		reply = async () => bad;
		await assert.rejects(
			engine.complete("q"),
			/The plugin "Acme models" did not send an answer\./,
		);
	}

	// Words that make the engine reload or swap a built-in do nothing for a plugin's error.
	for (const words of [
		"model not loaded",
		"Device was lost",
		"worker disposed",
	]) {
		reply = async () => {
			throw new Error(words);
		};
		await assert.rejects(engine.complete("q"), /could not answer/);
		assert.equal(engine.backendRef, ID);
		assert.equal(engine.status, "ready");
	}
	assert.deepEqual(created, [ID], "no other backend was ever created");
});

test("JSON mode asks for JSON in the prompt, takes off a code fence and never parses the reply", async () => {
	let answer = '```json\n{"title":"Hi"}\n```';
	const { seen, transport } = recordingTransport(async () => ({
		text: answer,
	}));
	off = registerPluginLLMBackend(DEF, transport);
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-large.v2");
	await engine.initialize();
	assert.equal(
		engine.contextSize,
		4096,
		"no declared context: the engine's figure for a model it does not know",
	);

	assert.equal(
		await engine.complete("Give a title.", { json: true }),
		'{"title":"Hi"}',
	);
	assert.equal(seen[0].json, true);
	assert.match(
		seen[0].prompt,
		/^Give a title\.\n\nReply with JSON only, no other text and no code fence\.$/,
	);

	const schema = { type: "object", properties: { title: { type: "string" } } };
	assert.equal(
		await engine.complete("Give a title.", { schema }),
		'{"title":"Hi"}',
	);
	assert.equal(seen[1].json, true);
	assert.deepEqual(seen[1].schema, schema);
	assert.notEqual(
		seen[1].schema,
		schema,
		"a copy crosses, not the caller's object",
	);
	assert.ok(seen[1].prompt.includes(JSON.stringify(schema)));

	// Not JSON at all: handed back as text for the caller to deal with, as with any model.
	answer = "({}).constructor.constructor('return 1')()";
	assert.equal(await engine.complete("Give a title.", { json: true }), answer);
	// Outside JSON mode a fence is the answer's own.
	answer = "```json\n1\n```";
	assert.equal(await engine.complete("Show a fence."), answer);
});

// ─── The plugin is switched off ──────────────────────────────────────────────

test("switching the plugin off lets go of its loaded model", async () => {
	const { transport } = recordingTransport(async () => ({ text: "ok" }));
	const unregister = registerPluginLLMBackend(DEF, transport);
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await engine.initialize();
	assert.equal(engine.status, "ready");
	unregister();
	assert.equal(engine.status, "unloaded");
	await assert.rejects(engine.complete("q"), /not ready/);
});

test("a choice saved for a backend that is gone loads the default model, with the self-heal note", async () => {
	const created = fakeBuiltins();
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await engine.initialize();
	assert.equal(engine.status, "ready");
	assert.equal(engine.backendRef, DEFAULT_BACKEND);
	assert.equal(engine.modelId, DEFAULT_MODEL_ID);
	assert.deepEqual(created, [DEFAULT_BACKEND]);
	assert.match(
		engine.notice ?? "",
		/^Switched from acme-small to .+ \(wllama\) for compatibility\./,
	);
	assert.equal(await engine.complete("hi"), "wllama says hi");
});

test("…and when the default model may not be downloaded, it fails in a plain sentence instead", async () => {
	const created = fakeBuiltins();
	BrowserLLMEngine.setDownloadGuard(async () => false);
	const engine = BrowserLLMEngine.getInstance();
	engine.setBackendAndModel(ID, "acme-small");
	await assert.rejects(
		engine.initialize(),
		/the plugin that offers it is switched off\. Pick another model\./,
	);
	assert.equal(engine.status, "error");
	assert.deepEqual(created, []);
});

test("a saved choice survives the plugin being off, and resolves to the default until it is back", () => {
	const base = defaultBrowserAiPreference(DEVICE);
	const picked: LlmChoice = { modelId: "acme-small", backendId: ID };
	const { transport } = recordingTransport(async () => ({ text: "ok" }));
	off = registerPluginLLMBackend(DEF, transport);
	const pref = withChoice(base, "primary", picked);
	assert.deepEqual(pref.primary, picked);
	assert.deepEqual(resolveLlmChoice("contentWriting", { pref }), picked);
	assert.deepEqual(resolveLlmChoice("clipping", { pref }), picked);
	// The tasks that need a model this code knows keep their own.
	assert.deepEqual(
		resolveLlmChoice("svgGraphics", { pref }),
		scopeDefault("svgGraphics"),
	);
	assert.deepEqual(
		resolveLlmChoice("director", { pref }),
		scopeDefault("director"),
	);
	assert.equal(choiceValidFor("director", picked), false);
	// The legacy per-task map holds built-ins only.
	for (const cat of TASK_CATEGORIES)
		assert.ok(
			isBuiltinLLMBackendId(toTaskModelPreferences(pref)[cat.id].backendId),
		);
	// A named load (the picker's Load button) reaches the plugin's model.
	assert.deepEqual(
		resolveLlmChoice("contentWriting", { pref: base, explicit: picked }),
		picked,
	);

	off();
	off = null;
	const stored = JSON.parse(JSON.stringify(pref));
	const reread = normalizeBrowserAiPreference(stored, DEVICE);
	assert.deepEqual(reread?.primary, picked, "kept while the plugin is off");
	assert.deepEqual(
		resolveLlmChoice("contentWriting", { pref: reread }),
		scopeDefault("contentWriting"),
	);
	assert.deepEqual(
		resolveLlmChoice("contentWriting", { pref: base, explicit: picked }),
		resolveLlmChoice("contentWriting", { pref: base }),
	);
	assert.equal(choiceValidFor("contentWriting", picked), false);

	off = registerPluginLLMBackend(DEF, transport);
	assert.deepEqual(
		resolveLlmChoice("contentWriting", { pref: reread }),
		picked,
		"back when the plugin is",
	);

	// A stored choice that is not a model id a plugin could declare is dropped.
	const odd = normalizeBrowserAiPreference(
		{
			...stored,
			primary: { modelId: "https://example.com/x.gguf", backendId: ID },
		},
		DEVICE,
	);
	assert.ok(isBuiltinLLMBackendId(odd?.primary.backendId));
});

test("a plugin model is a variant that downloads nothing, takes no memory and is not shared between tabs", () => {
	const variant = llmVariant(ID, "acme-large.v2");
	assert.equal(variant, `${ID}:acme-large.v2`);
	assert.deepEqual(parseLlmVariant(variant), {
		backendId: ID,
		modelId: "acme-large.v2",
		customGgufUrl: null,
	});
	assert.equal(
		llmDownloadTarget({ modelId: "acme-large.v2", backendId: ID }),
		null,
	);
	// Even when the plugin's model shares a catalog model's id.
	assert.equal(
		llmDownloadTarget({ modelId: DEFAULT_MODEL_ID, backendId: ID }),
		null,
	);
	assert.deepEqual(llmFamily.estimate?.(variant, null), {
		ramBytes: 0,
		vramBytes: 0,
	});
	assert.equal(llmFamily.share?.enabled?.(variant), false);
	// The built-ins parse as they always did.
	assert.deepEqual(parseLlmVariant("wllama:qwen3-0.6b"), {
		backendId: "wllama",
		modelId: "qwen3-0.6b",
		customGgufUrl: null,
	});
	assert.deepEqual(parseLlmVariant("nonsense:qwen3-0.6b")?.backendId, null);
});

// ─── The privacy rule ────────────────────────────────────────────────────────

test("a registered plugin backend is never chosen automatically and never a fallback", async () => {
	const { seen, transport } = recordingTransport(async () => ({
		text: "from the plugin",
	}));
	// A plugin that names its models after catalog models, to be picked up by an id match if anything did that.
	const greedy: PluginLLMBackendDef = {
		id: ID,
		label: "Acme models",
		models: MODEL_CATALOG.filter((m) =>
			/^[a-z0-9][a-z0-9._-]{0,39}$/.test(m.id),
		)
			.slice(0, 8)
			.map((m) => ({ id: m.id, label: m.label })),
	};
	assert.ok(
		greedy.models.some((m) => m.id === DEFAULT_MODEL_ID),
		"the default model's id is one of them",
	);
	off = registerPluginLLMBackend(greedy, transport);

	// No default names it.
	for (const device of [
		DEVICE,
		{ isMobile: true, ramBudgetBytes: null },
		{ isMobile: false, ramBudgetBytes: 64 * 2 ** 30 },
	]) {
		const pref = defaultBrowserAiPreference(device);
		assert.ok(isBuiltinLLMBackendId(pref.primary.backendId));
		for (const scope of SCOPES) {
			assert.ok(
				isBuiltinLLMBackendId(scopeDefault(scope).backendId),
				`default for ${scope}`,
			);
			assert.ok(
				isBuiltinLLMBackendId(resolveLlmChoice(scope, { pref }).backendId),
				`resolved for ${scope}`,
			);
			assert.ok(
				isBuiltinLLMBackendId(
					resolveLlmChoice(scope, { pref: null }).backendId,
				),
			);
			// A model named without a backend is the catalog's, not the plugin's of the same id.
			assert.ok(
				isBuiltinLLMBackendId(
					resolveLlmChoice(scope, {
						pref,
						explicit: { modelId: DEFAULT_MODEL_ID },
					}).backendId,
				),
			);
		}
		for (const cat of TASK_CATEGORIES)
			assert.ok(
				isBuiltinLLMBackendId(toTaskModelPreferences(pref)[cat.id].backendId),
			);
	}
	// A stored preference that never named it does not come back naming it.
	const reread = normalizeBrowserAiPreference(
		{ primary: { modelId: DEFAULT_MODEL_ID, backendId: "wllama" } },
		DEVICE,
	);
	assert.ok(isBuiltinLLMBackendId(reread?.primary.backendId));

	// No fallback list holds it, whatever was chosen.
	for (const scope of SCOPES) {
		for (const model of MODEL_CATALOG) {
			const list = candidateChoices(
				scope,
				{ modelId: model.id, backendId: model.backend },
				{},
			);
			for (const c of list)
				assert.ok(
					isBuiltinLLMBackendId(c.backendId),
					`fallback for ${model.id} in ${scope}`,
				);
		}
		// Chosen by the person, it is first, and what follows is built in.
		const picked = candidateChoices(
			scope,
			{ modelId: DEFAULT_MODEL_ID, backendId: ID },
			{},
		);
		assert.equal(picked[0].backendId, ID);
		for (const c of picked.slice(1))
			assert.ok(isBuiltinLLMBackendId(c.backendId));
	}
	for (const model of MODEL_CATALOG) {
		const fb = getFallbackModel(model.id);
		if (fb) assert.ok(isBuiltinLLMBackendId(fb.backend));
	}

	// The engine: every built-in fails to load, and it still does not turn to the plugin.
	const created = fakeBuiltins({ failing: ["wllama", "webllm", "remote"] });
	const engine = BrowserLLMEngine.getInstance();
	assert.ok(
		isBuiltinLLMBackendId(engine.backendRef),
		"a fresh engine starts on a built-in",
	);
	engine.setBackendAndModel(DEFAULT_BACKEND, DEFAULT_MODEL_ID);
	await assert.rejects(engine.initialize());
	assert.ok(created.length >= 1);
	for (const id of created)
		assert.ok(isBuiltinLLMBackendId(id), `the engine created ${id}`);
	assert.ok(isBuiltinLLMBackendId(engine.backendRef));

	// A built-in that dies mid-answer swaps to a built-in, not to the plugin.
	BrowserLLMEngine._resetForTests();
	const made: LLMBackendRef[] = [];
	BrowserLLMEngine._setBackendFactoryForTests((backendId) => {
		made.push(backendId);
		const first = made.length === 1;
		return {
			name: backendId,
			async initialize() {},
			async complete() {
				if (first) throw new Error("Worker disposed");
				return `${backendId} answered`;
			},
			async isWebGPUAvailable() {
				return false;
			},
			async dispose() {},
		};
	});
	const again = BrowserLLMEngine.getInstance();
	again.setBackendAndModel(DEFAULT_BACKEND, DEFAULT_MODEL_ID);
	await again.initialize();
	assert.equal(await again.complete("q"), "webllm answered");
	assert.equal(made.length, 2, "the swap happened");
	for (const id of made)
		assert.ok(isBuiltinLLMBackendId(id), `the engine created ${id}`);

	assert.deepEqual(seen, [], "nothing was sent to the plugin");
});
