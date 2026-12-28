import assert from "node:assert/strict";
import { test } from "node:test";
import { stepQwen38TextJob } from "../lib/fleet/qwen38-text-job";
import { textLeaseShouldYield } from "../lib/fleet/scheduler";
import {
	buildDirectorContinuePrompt,
	buildDirectorPrompt,
	buildDirectorWritePrompt,
	clipDirectorTranscript,
	DIRECTOR_DESIGN_TEMPERATURE,
	DIRECTOR_DESIGN_TOKENS,
	DIRECTOR_PICK_TOKENS,
	DIRECTOR_WRITE_TOKENS,
	buildDirectorDesignPrompt,
	directorDesignKind,
	directorPlanInTwoSteps,
	directorPlanRules,
	directorWaiting,
	visibleDirectorReply,
} from "../lib/ai-director/director-runtime";
import { browserEditNeeded } from "../lib/ai-director/run-mcp-tool";
import { parseDirectorMcpCalls } from "../lib/ai-director/mcp-lines";
import {
	BROWSER_DIRECTOR_MODEL_ID,
	BUILTIN_AI_ID,
	BUILTIN_AI_LABEL,
	DEFAULT_DIRECTOR_HELP_MODE,
	browserDirectorModels,
	getDirectorHelpMode,
	getDirectorModelChoice,
	directorModelLabel,
	isBrowserDirectorChoice,
	setDirectorModelChoice,
	subscribeDirectorChoice,
} from "../lib/ai-director/model-choice";
import { setEditorSessionMode } from "../lib/editor/session";
import { setOwnKeysState } from "../lib/llm/own-keys/client";
import { OWN_KEY_DIRECTOR_ID } from "../lib/llm/own-keys/uses";
import { getModelById } from "../lib/llm/backends/model-catalog";
import {
	clipFilesFromKit,
	formatDirectorClipFiles,
	isClipSourceFile,
} from "../lib/ai-director/clip-sources";
import { catalogFromConfigs, describeWorkPlace, groupChoicesFor, narrowGroupChoices } from "../lib/ai-director/work-place";
import { directorToolCatalog } from "../lib/ai-director/tool-catalog";

test("Built In AI is the default and browser models stay on the device", () => {
	assert.equal(BUILTIN_AI_ID, "builtin");
	assert.equal(BUILTIN_AI_LABEL, "Built In AI");
	assert.equal(DEFAULT_DIRECTOR_HELP_MODE, "do");
	assert.equal(getDirectorModelChoice(), "builtin");
	assert.equal(getDirectorHelpMode(), "do");
	const models = browserDirectorModels();
	assert.deepEqual(
		models.map((model) => model.id),
		[
			"phi3.5-mini-instruct",
			"qwen3.5-4b",
			"gemma-4-e4b",
			"Qwen3.5-4B-q4f16_1-MLC",
			"Qwen3.5-9B-q4f16_1-MLC",
		],
	);
	assert.equal(browserDirectorModels({ isMobile: true }).length, 0);
	// The browser fallback is the 4B GGUF: it fits a laptop and runs on the CPU.
	assert.equal(BROWSER_DIRECTOR_MODEL_ID, "qwen3.5-4b");
	assert.equal(getModelById(BROWSER_DIRECTOR_MODEL_ID)?.backend, "wllama");
	assert.ok((getModelById(BROWSER_DIRECTOR_MODEL_ID)?.contextSize ?? 0) >= 8192);
	// Both Qwen 3.5 MLC builds are prebuilt in web-llm, so no custom appConfig.
	assert.equal(getModelById("Qwen3.5-9B-q4f16_1-MLC")?.mlcModelLibFile, undefined);
	assert.equal(getModelById("Qwen3.5-4B-q4f16_1-MLC")?.mlcModelId, "Qwen3.5-4B-q4f16_1-MLC");
});

test("a follow-up keeps the tool notes and a missing editor asks which video", () => {
	const prompt = buildDirectorPrompt({
		message: "the pricing one",
		history: [
			{ role: "user", text: "change the title" },
			{ role: "assistant", text: "Which video?" },
		],
		transcript: "pipeline_list: [{id:'p1',name:'Pricing'}]",
	});
	assert.match(prompt, /TOOL NOTES/);
	assert.match(prompt, /Pricing/);
	assert.match(prompt, /USER: the pricing one/);
	assert.equal(directorWaiting("Which video should I open?"), true);
	assert.equal(directorWaiting("I changed the title."), false);
	const next = buildDirectorContinuePrompt(["editor_set_text: templateId is required"]);
	assert.match(next, /ask one question/);
	assert.match(next, /editor_open/);
	assert.match(browserEditNeeded("editor_set_text"), /editor_open/);
	assert.ok(clipDirectorTranscript("x".repeat(6000)).length <= 5000);
});

test("the director shows the open pipeline and its template group", () => {
	const many = describeWorkPlace(
		[
			{
				id: "p1",
				name: "Pricing",
				generation_settings: {
					bulkGenerate: {
						selectedGroupId: "g2",
						groups: [
							{ id: "g1", name: "Default" },
							{ id: "g2", name: "Reels" },
						],
					},
				},
			},
			{ id: "p2", name: "Other", generation_settings: {} },
		],
		"p1",
	);
	assert.equal(many.pipelineName, "Pricing");
	assert.equal(many.groupName, "Reels");
	assert.equal(many.pipelineCount, 2);
	const only = describeWorkPlace(
		[
			{
				id: "p9",
				name: "First",
				generation_settings: {
					bulkGenerate: { groups: [{ id: "g", name: "Default" }] },
				},
			},
		],
		null,
	);
	assert.equal(only.pipelineId, "p9");
	assert.equal(only.groupName, "Default");
	assert.equal(describeWorkPlace([], null).pipelineCount, 0);
	const several = describeWorkPlace(
		[
			{
				id: "p3",
				name: "Open",
				generation_settings: {
					bulkGenerate: {
						groups: [
							{ id: "a", name: "One" },
							{ id: "b", name: "Two" },
						],
					},
				},
			},
		],
		null,
	);
	assert.equal(several.pipelineId, "p3");
	assert.equal(several.groupId, null);
});

test("template group buttons describe clips, AI video, length, and last save", () => {
	const choices = groupChoicesFor(
		{
			bulkGenerate: {
				groups: [
					{ id: "folder", name: "Archive", kind: "folder" },
					{
						id: "g1",
						name: "Reels",
						templatesByRatio: { "9:16": "tpl-1" },
						componentScenes: [{ duration: 12 }, { duration: 8 }],
						mergeData: {
							rows: [
								{ clipIdeas: { a: { startSec: 1, endSec: 4 } } },
								{ values: { AI_MODE: "talking-head" }, aiContent: { hops: [{ durationSec: 6 }] } },
							],
						},
					},
					{
						id: "g2",
						name: "Posts",
						templatesByRatio: {},
						mergeData: { rows: [{ values: {} }] },
					},
				],
			},
		},
		"2026-10-12T15:00:00.000Z",
	);
	assert.equal(choices.length, 2);
	assert.equal(choices[0]?.label, "Reels");
	assert.match(choices[0]?.detail ?? "", /9:16/);
	assert.match(choices[0]?.detail ?? "", /2 rows/);
	assert.match(choices[0]?.detail ?? "", /1 clip/);
	assert.match(choices[0]?.detail ?? "", /1 AI video/);
	assert.match(choices[0]?.detail ?? "", /20s/);
	assert.match(choices[0]?.detail ?? "", /saved Oct 12/);
	assert.match(choices[1]?.detail ?? "", /no clips/);
	assert.match(choices[1]?.detail ?? "", /no AI video/);
	const named = narrowGroupChoices(choices, "show me the reels");
	assert.deepEqual(named.choices.map((choice) => choice.value), ["g1"]);
	const clips = narrowGroupChoices(choices, "which ones have clips");
	assert.deepEqual(clips.choices.map((choice) => choice.value), ["g1"]);
	const none = narrowGroupChoices([choices[1]!], "any AI videos?");
	assert.equal(none.choices.length, 0);
	assert.match(none.note ?? "", /AI video/);
	const catalog = catalogFromConfigs(
		[{ id: "p1", name: "Pricing", updated_at: "2026-10-12T15:00:00.000Z", generation_settings: {} }],
		null,
	);
	assert.equal(catalog.pipelineChoices[0]?.detail, "0 template groups");
	assert.equal(catalog.place.pipelineName, "Pricing");
});

test("clipping uses picked files, or the pipeline's selected videos", () => {
	assert.equal(isClipSourceFile({ name: "talk.mp4" }), true);
	assert.equal(isClipSourceFile({ name: "logo.png", contentType: "image/png" }), false);
	const files = clipFilesFromKit({
		a: { fileId: "v1", provider: "HighLevel", name: "talk.mp4", sourceId: "box1" },
		b: { fileId: "p1", provider: "SharedStorage", name: "logo.png", contentType: "image/png" },
		c: { fileId: "v1", provider: "HighLevel", name: "talk.mp4" },
	});
	assert.equal(files.length, 1);
	assert.equal(files[0]?.fileId, "v1");
	const picked = formatDirectorClipFiles({
		from: "picked",
		pipelineId: "pipe1",
		files,
	});
	assert.match(picked, /picked these files/);
	assert.match(picked, /fileId=v1/);
	const fallback = formatDirectorClipFiles({
		from: "pipeline",
		pipelineId: "pipe1",
		files,
	});
	assert.match(fallback, /Sources on the pipeline/);
	const none = formatDirectorClipFiles({ from: "none", files: [], pipelineId: null });
	assert.match(none, /FILES: none/);
	assert.match(none, /slideshow or an AI video does not need a provider or fileId/);
});

test("director replies can ask MCP to do the work", () => {
	const parsed = parseDirectorMcpCalls(
		[
			"mcp_tool | tool=pipeline_list | args={}",
			'mcp_tool | tool=clip_generate_ideas | args={"fileId":"f1","provider":"box"}',
			"I'll clip that.",
		].join("\n"),
	);
	assert.equal(parsed.calls.length, 2);
	assert.equal(parsed.calls[0]?.tool, "pipeline_list");
	assert.deepEqual(parsed.calls[1]?.args, { fileId: "f1", provider: "box" });
	assert.match(parsed.prose, /clip that/);
	const schema = parseDirectorMcpCalls(
		'mcp_tool | tool=queue_post_now | args={"__schema":true}',
	);
	assert.equal(schema.calls[0]?.args.__schema, true);
	const named = parseDirectorMcpCalls("mcp_tool | tool=slide_plan");
	assert.equal(named.calls[0]?.argsOmitted, true);
	assert.equal(parsed.calls[0]?.argsOmitted, undefined);
});

test("a named tool gets a second question that writes the plan", () => {
	assert.ok(DIRECTOR_WRITE_TOKENS > DIRECTOR_PICK_TOKENS);
	assert.ok(DIRECTOR_WRITE_TOKENS > 480);
	const prompt = buildDirectorWritePrompt({
		message: "Make a slideshow about tides",
		tool: "slide_plan",
		schema: "slides*",
	});
	assert.match(prompt, /TOOL: slide_plan/);
	assert.match(prompt, /FIELDS:\nslides\*/);
	assert.match(prompt, /slideshow about tides/);
	assert.doesNotMatch(prompt, /pipeline_list/);
	assert.equal(DIRECTOR_DESIGN_TOKENS, 1500);
	assert.equal(DIRECTOR_DESIGN_TEMPERATURE, 0.6);
	assert.equal(DIRECTOR_PICK_TOKENS, 1200);
	assert.equal(directorDesignKind("Make a slideshow about the launch"), "slides");
	assert.equal(directorDesignKind("Clip the best hook from this interview"), "clips");
	assert.equal(directorDesignKind("Use that voice"), null);
	assert.match(buildDirectorDesignPrompt("Make a slideshow"), /short outline/);
	assert.equal(directorPlanInTwoSteps("qwen38"), false);
	assert.equal(directorPlanInTwoSteps("qwen9b"), true);
	assert.match(directorPlanRules(false), /in this reply/);
	assert.match(directorPlanRules(true), /no args/);
	const shown = visibleDirectorReply("<think>draft the slides</think>\nHere is the plan.");
	assert.equal(shown, "Here is the plan.");
});

test("the tool catalog names real account tools and stays short", () => {
	const catalog = directorToolCatalog();
	assert.match(catalog, /pipeline_list/);
	assert.match(catalog, /clip_generate_ideas/);
	assert.match(catalog, /queue_post_now/);
	assert.ok(catalog.length < 12_000);
});

test("one text question yields when another user is waiting", () => {
	assert.equal(
		textLeaseShouldYield(
			[{ tool: "director_ask" }, { tool: "clip_generate_ideas" }],
			true,
		),
		true,
	);
	assert.equal(textLeaseShouldYield([{ tool: "director_ask" }], false), false);
	assert.equal(
		textLeaseShouldYield([{ tool: "director_ask" }, { tool: "editor_export_video" }], true),
		false,
	);
});

test("a director question is one Qwen completion", async () => {
	const args = {
		prompt: "Hi",
		systemPrompt: "Be brief",
		maxTokens: 40,
		temperature: 0.2,
	};
	const step = await stepQwen38TextJob({
		tool: "director_ask",
		args,
		userId: "u",
		completions: [],
	});
	assert.equal(step.done, false);
	if (step.done || !("prompt" in step)) return;
	assert.equal(step.prompt, "Hi");
	const done = await stepQwen38TextJob({
		tool: "director_ask",
		args,
		userId: "u",
		completions: [
			{
				prompt: step.prompt,
				systemPrompt: step.systemPrompt ?? null,
				maxTokens: step.maxTokens ?? null,
				temperature: step.temperature ?? null,
				text: "Hello",
			},
		],
	});
	assert.equal(done.done, true);
	if (!done.done) return;
	assert.equal(done.result.text, "Hello");
	assert.equal(step.thinking, false);
});

test("a design question asks the 27B to think", async () => {
	const step = await stepQwen38TextJob({
		tool: "director_ask",
		args: {
			prompt: "Outline the slides",
			maxTokens: 1500,
			temperature: 0.6,
			thinking: true,
		},
		userId: "u",
		completions: [],
	});
	assert.equal(step.done, false);
	if (step.done || !("prompt" in step)) return;
	assert.equal(step.thinking, true);
	assert.equal(step.maxTokens, 1500);
	assert.equal(step.temperature, 0.6);
	const done = await stepQwen38TextJob({
		tool: "director_ask",
		args: {
			prompt: "Outline the slides",
			maxTokens: 1500,
			temperature: 0.6,
			thinking: true,
		},
		userId: "u",
		completions: [
			{
				prompt: step.prompt,
				systemPrompt: step.systemPrompt ?? null,
				maxTokens: step.maxTokens ?? null,
				temperature: step.temperature ?? null,
				thinking: true,
				text: "Open on the product.",
			},
		],
	});
	assert.equal(done.done, true);
});

test("an empty thinking design asks again without thinking", async () => {
	const args = {
		prompt: "Outline the slides",
		maxTokens: 1500,
		temperature: 0.6,
		thinking: true,
	};
	const again = await stepQwen38TextJob({
		tool: "director_ask",
		args,
		userId: "u",
		completions: [
			{
				prompt: "Outline the slides",
				systemPrompt: null,
				maxTokens: 1500,
				temperature: 0.6,
				thinking: true,
				text: "   ",
			},
		],
	});
	assert.equal(again.done, false);
	if (again.done || !("prompt" in again)) return;
	assert.equal(again.thinking, false);
	assert.equal(again.prompt, "Outline the slides");
	const done = await stepQwen38TextJob({
		tool: "director_ask",
		args,
		userId: "u",
		completions: [
			{
				prompt: "Outline the slides",
				systemPrompt: null,
				maxTokens: 1500,
				temperature: 0.6,
				thinking: true,
				text: "",
			},
			{
				prompt: again.prompt,
				systemPrompt: again.systemPrompt ?? null,
				maxTokens: again.maxTokens ?? null,
				temperature: again.temperature ?? null,
				thinking: false,
				text: "Five slides, one idea each.",
			},
		],
	});
	assert.equal(done.done, true);
	if (!done.done) return;
	assert.equal(done.result.text, "Five slides, one idea each.");
});

test("an uncommitted slide plan offers a voice and karaoke", () => {
	const prompt = buildDirectorContinuePrompt(["slide plan"]);
	assert.match(prompt, /reads the slides or explains more than the lines/);
	assert.match(prompt, /karaoke highlighting each spoken word/);
	assert.match(prompt, /generate_run with narrateSlides true/);
});

test("the account's own key is a Director choice only while the account has one for it", () => {
	const KEY = "ec.directorModel";
	const store = new Map<string, string>();
	const g = globalThis as { window?: unknown };
	g.window = {
		localStorage: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, String(v)),
		},
	};
	const claude = { id: "anthropic", label: "Claude", keyUrl: "", connected: true, hint: "abcd", status: "ok", lastError: null };
	const withKey = (status = "ok") => ({
		configured: true,
		providers: [{ ...claude, status }],
		uses: { director: { provider: "anthropic", model: "claude-sonnet-4-5-20250929" } },
	});
	const noUse = { configured: true, providers: [claude], uses: {} };
	try {
		assert.equal(OWN_KEY_DIRECTOR_ID, "ownkey");
		assert.equal(isBrowserDirectorChoice("ownkey"), false);
		assert.equal(isBrowserDirectorChoice("builtin"), false);
		assert.equal(isBrowserDirectorChoice(BROWSER_DIRECTOR_MODEL_ID), true);

		// Nothing loaded yet: the stored key choice reads as Built In AI, and storage is left alone.
		store.set(KEY, "ownkey");
		assert.equal(getDirectorModelChoice(), "builtin");
		assert.equal(store.get(KEY), "ownkey");
		setDirectorModelChoice("ownkey");
		assert.equal(store.get(KEY), "builtin", "the key cannot be picked while the account has none");

		// A key that is already there when the page starts watching moves nothing.
		setOwnKeysState(withKey());
		let fired = 0;
		const stop = subscribeDirectorChoice(() => {
			fired += 1;
		});
		assert.equal(getDirectorModelChoice(), "builtin");
		assert.equal(store.get(KEY), "builtin");

		// Picked: kept, and named by provider and model without the snapshot date.
		setDirectorModelChoice("ownkey");
		assert.equal(getDirectorModelChoice(), "ownkey");
		assert.equal(directorModelLabel("ownkey"), "Claude · claude-sonnet-4-5");

		// Unknown ids still become Built In AI.
		setDirectorModelChoice("gpt-9-ultra");
		assert.equal(store.get(KEY), "builtin");
		store.set(KEY, "gpt-9-ultra");
		assert.equal(getDirectorModelChoice(), "builtin");

		// The use is cleared, or the provider refused the key: Built In AI, storage untouched.
		store.set(KEY, "ownkey");
		fired = 0;
		setOwnKeysState(noUse);
		assert.ok(fired > 0, "the menu hears about a change to the keys");
		assert.equal(getDirectorModelChoice(), "builtin");
		assert.equal(store.get(KEY), "ownkey");
		assert.equal(directorModelLabel("ownkey"), "Built In AI");
		setOwnKeysState(withKey("refused"));
		assert.equal(getDirectorModelChoice(), "builtin");
		setOwnKeysState(withKey());
		assert.equal(getDirectorModelChoice(), "ownkey", "the choice comes back with the key");

		// A key given to the Director while the page is open moves a device on Built In AI to it, once.
		setOwnKeysState(noUse);
		store.set(KEY, "builtin");
		setOwnKeysState(withKey());
		assert.equal(store.get(KEY), "ownkey");
		store.set(KEY, "builtin");
		setOwnKeysState(withKey());
		assert.equal(store.get(KEY), "builtin", "a later pick of Built In AI stands");
		// A device that chose a browser model keeps it.
		setOwnKeysState(noUse);
		store.set(KEY, BROWSER_DIRECTOR_MODEL_ID);
		setOwnKeysState(withKey());
		assert.equal(getDirectorModelChoice(), BROWSER_DIRECTOR_MODEL_ID);

		// A guest has no account: never the key, whatever is stored or loaded.
		setEditorSessionMode("guest");
		store.set(KEY, "ownkey");
		assert.equal(getDirectorModelChoice(), BROWSER_DIRECTOR_MODEL_ID);
		setDirectorModelChoice("ownkey");
		assert.equal(store.get(KEY), "builtin");
		assert.equal(getDirectorModelChoice(), BROWSER_DIRECTOR_MODEL_ID);
		stop();
	} finally {
		setEditorSessionMode("account");
		setOwnKeysState(null);
		delete g.window;
	}
});

test("the Director's external models: every connected key not already answering, never a refused one", async () => {
	const { CONNECT_AI, externalModels, parseExternal } = await import("../packages/actioneditor-editor/components/browser-ai/external-models");
	const g = globalThis as { window?: unknown };
	g.window = { localStorage: { getItem: () => null, setItem: () => undefined } };
	const p = (id: string, label: string, status = "ok", connected = true) => ({ id, label, keyUrl: "", connected, hint: "abcd", status, lastError: null });
	try {
		setOwnKeysState({
			configured: true,
			providers: [p("anthropic", "Claude"), p("openai", "OpenAI"), p("gemini", "Gemini", "refused")],
			uses: { director: { provider: "anthropic", model: "claude-opus-5-6" } },
		});
		assert.deepEqual(externalModels().map((m) => m.value), ["external:account:openai"]);
		assert.deepEqual(parseExternal("external:account:openai"), { place: "account", provider: "openai" });
		assert.equal(parseExternal(CONNECT_AI), null);
		assert.equal(parseExternal("builtin"), null);
		assert.equal(parseExternal("external:account:nope"), null);
	} finally {
		setOwnKeysState(null);
		delete g.window;
	}
});

test("a 3B+ wllama model on the CPU takes the small-memory settings, a small one does not", async () => {
	const { wllamaCpuNeedsSmallMemory } = await import("../lib/llm/backends/model-catalog");
	assert.equal(wllamaCpuNeedsSmallMemory("qwen3.5-4b"), true);
	assert.equal(wllamaCpuNeedsSmallMemory("qwen3-0.6b"), false);
	assert.equal(wllamaCpuNeedsSmallMemory("Qwen3.5-4B-q4f16_1-MLC"), false);
	assert.equal(wllamaCpuNeedsSmallMemory("no-such-model"), false);
	const src = (await import("node:fs")).readFileSync("lib/llm/backends/wllama-backend.ts", "utf8");
	assert.match(src, /const smallMemory = isMobile \|\| \(!hasWebGPU && wllamaCpuNeedsSmallMemory\(modelId\)\);/);
});

test("on the graphics chip a writing model reads its prompt in small pieces", async () => {
	const { WllamaBackend } = await import("../lib/llm/backends/wllama-backend");
	const configs: Array<Record<string, unknown>> = [];
	class FakeWorker extends EventTarget {
		postMessage(data: { type: string; config: Record<string, unknown> }) {
			if (data.type !== "init") return;
			configs.push(data.config);
			queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("message"), { data: { type: "init-done" } })));
		}
		terminate() {}
	}
	const fakes = (adapter: unknown) => ({
		window: { location: { origin: "http://localhost" } },
		Worker: FakeWorker,
		navigator: { userAgent: "", hardwareConcurrency: 8, gpu: { requestAdapter: async () => adapter } },
		WebAssembly: { ...WebAssembly, Memory: class {}, Suspending: class {} },
	});
	const load = async (modelId: string, adapter: unknown) => {
		const entries = Object.entries(fakes(adapter));
		const real = entries.map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
		for (const [key, value] of entries) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
		try {
			await new WllamaBackend().initialize(modelId);
		} finally {
			for (const [key, was] of real) {
				if (was) Object.defineProperty(globalThis, key, was);
				else Reflect.deleteProperty(globalThis, key);
			}
		}
		return configs.pop() as Record<string, unknown>;
	};
	// llama.cpp's WebGPU code gives up on a piece that takes over 30 seconds.
	const onGpu = await load("qwen3.5-4b", {});
	assert.deepEqual([onGpu.n_gpu_layers, onGpu.n_batch], [99, 128]);
	const onCpu = await load("qwen3.5-4b", null);
	assert.deepEqual([onCpu.n_gpu_layers, onCpu.n_batch], [0, 256]);
	assert.equal((await load("qwen3-vl-2b", {})).n_batch, undefined, "a picture model keeps the default");
	// 5 GB does not fit the engine's own 4 GB: without a card it is refused before its worker starts, so before its download.
	assert.deepEqual([(await load("gemma-4-e4b", {})).n_gpu_layers, configs.length], [99, 0]);
	await assert.rejects(load("gemma-4-e4b", null), /Gemma 4 E4B is too large to run without a graphics card/);
	assert.equal(configs.length, 0);
});

test("a model that needs a graphics card is offered only where the browser can use one", async () => {
	const { getFallbackModel, needsGraphicsCard, pickableModels, runsHere } = await import("../lib/llm/backends/model-catalog");
	const mlc = ["Qwen3.5-4B-q4f16_1-MLC", "Qwen3.5-9B-q4f16_1-MLC"];
	assert.deepEqual(pickableModels().filter(needsGraphicsCard).map((m) => m.id), ["gemma-4-e4b", ...mlc]);
	const missing = (card: { webllm: boolean; wllama: boolean }) => pickableModels().filter((m) => !runsHere(m, card)).map((m) => m.id);
	assert.deepEqual(missing({ webllm: true, wllama: true }), []);
	assert.deepEqual(missing({ webllm: true, wllama: false }), ["gemma-4-e4b"], "a browser with WebGPU, without what the other engine needs");
	assert.deepEqual(missing({ webllm: false, wllama: false }), ["gemma-4-e4b", ...mlc]);
	// Gemma is as close to them in size as the 4B is; the one that also runs without a card stands in.
	for (const id of mlc) assert.equal(getFallbackModel(id)?.id, "qwen3.5-4b");
});
