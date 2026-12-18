/**
 * An editor plugin as an AI backend, through plugin.json
 * (`contributes.llmBackends`, the `ai.backend` permission, `ai.onComplete`):
 *
 * - the manifest's part (lib/desktop/plugin-manifest.ts): what is accepted and
 *   every refusal, tool servers included;
 * - the registry's part (packages/actioneditor-editor/services/plugins/
 *   llm-backends.ts): a backend is offered while its plugin is on and holds
 *   the grant, and is taken out when it is switched off, blocked, removed,
 *   loses the grant or changes its manifest; never in a livestream player;
 * - the line's part: the real SDK script (public/sdk/v1.js) against the real
 *   line and handlers. A request made through `BrowserLLMEngine` reaches the
 *   page of the plugin whose model was picked and no other, its answer comes
 *   back, a stop reaches its `AbortSignal`, and a plugin that has not called
 *   `ai.onComplete` gives one plain sentence;
 * - another plugin's `llm.chat` never reaches a plugin's backend.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { DesktopPluginInfo } from "../lib/desktop/bridge";
import {
	PLUGIN_AI_BACKEND_PERMISSION,
	PLUGIN_FIXED_PERMISSIONS,
	PLUGIN_MAX_LLM_BACKENDS,
	PLUGIN_MAX_LLM_LABEL,
	PLUGIN_MAX_LLM_MODELS,
	type PluginContributes,
	parsePluginManifest,
	pluginAddsLLMBackends,
	pluginLLMBackendId,
} from "../lib/desktop/plugin-manifest";
import { pluginPermissionText } from "../lib/desktop/plugin-permission-text";
import { PLUGIN_LLM_MAX_LABEL, PLUGIN_LLM_MAX_MODELS } from "../lib/llm/backends/plugin-backend";
import { getLLMBackend, listPickableLLMBackends } from "../lib/llm/backends/registry";
import type { LLMBackendRef } from "../lib/llm/backends/types";
import { BrowserLLMEngine } from "../lib/llm/engine";
import { isCallGranted, pluginCallSpec } from "../packages/actioneditor-editor/services/plugins/call-table";
import { makePluginHandlers } from "../packages/actioneditor-editor/services/plugins/handlers";
import { PluginLine } from "../packages/actioneditor-editor/services/plugins/line";
import {
	clearPluginLLMBackends,
	PLUGIN_LLM_ABORT_EVENT,
	PLUGIN_LLM_REQUEST_EVENT,
	pluginAnswersLLM,
	pluginLLMBackendsOf,
	syncPluginLLMBackends,
} from "../packages/actioneditor-editor/services/plugins/llm-backends";

const SDK = readFileSync(new URL("../public/sdk/v1.js", import.meta.url), "utf8");

const ID = "com.example.brain";
const BACKEND_ID = "plugin-com-example-brain/main";
const BACKEND = {
	name: "main",
	label: "Example Brain",
	models: [
		{ id: "fast-1", label: "Fast" },
		{ id: "smart-1", label: "Smart", contextTokens: 32000 },
	],
};

const manifest = (contributes: Record<string, unknown>, permissions: string[] = [PLUGIN_AI_BACKEND_PERMISSION], id = ID) => ({
	id,
	name: "Brain",
	version: "1.0.0",
	apiVersion: 1,
	author: "Example Co",
	main: "index.html",
	permissions,
	contributes,
});

function accepted(contributes: Record<string, unknown>, permissions?: string[], id = ID): PluginContributes {
	const parsed = parsePluginManifest(manifest(contributes, permissions, id));
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	return parsed.manifest.contributes;
}

function refused(json: unknown, why: RegExp, options?: { toolServer?: boolean }) {
	const parsed = parsePluginManifest(json, options);
	assert.ok(!parsed.ok, "accepted");
	assert.match(parsed.ok ? "" : parsed.error, why);
}

function plugin(over: Partial<DesktopPluginInfo> = {}): DesktopPluginInfo {
	return {
		id: ID,
		name: "Brain",
		version: "1.0.0",
		enabled: true,
		hasPage: true,
		grants: [PLUGIN_AI_BACKEND_PERMISSION],
		permissions: [PLUGIN_AI_BACKEND_PERMISSION],
		contributes: accepted({ llmBackends: [BACKEND] }),
		...over,
	} as DesktopPluginInfo;
}

// ---------------------------------------------------------------- the manifest

test("manifest: a plugin may list AI backends, behind the ai.backend permission", () => {
	const contributes = accepted({ llmBackends: [BACKEND] });
	assert.deepEqual(contributes.llmBackends, [BACKEND]);
	assert.equal(pluginLLMBackendId(ID, "main"), BACKEND_ID);
	assert.ok((PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes("ai.backend"));
	assert.equal(PLUGIN_AI_BACKEND_PERMISSION, "ai.backend");
	// Its own permission, with its own sentence: not the one that adds data to the menus.
	assert.equal(pluginPermissionText("ai.backend").key, "aiBackend");
	refused(manifest({ llmBackends: [BACKEND] }, []), /adds an AI backend and has not asked for the "ai\.backend" permission/);
	refused(manifest({ llmBackends: [BACKEND] }, ["editor.presets"]), /has not asked for the "ai\.backend" permission/);
	// The permission alone, with nothing listed, is fine: it opens `ai.onComplete` and nothing is offered.
	assert.deepEqual(accepted({}).llmBackends, undefined);
	assert.equal(PLUGIN_MAX_LLM_MODELS, PLUGIN_LLM_MAX_MODELS, "the manifest's copy of the model limit is the backend's");
	assert.equal(PLUGIN_MAX_LLM_LABEL, PLUGIN_LLM_MAX_LABEL, "and its copy of the label limit");
});

test("manifest: each refusal says what is wrong", () => {
	const one = (over: Record<string, unknown>) => manifest({ llmBackends: [{ ...BACKEND, ...over }] });
	refused(manifest({ llmBackends: BACKEND }), /The AI backends must be a list/);
	assert.equal(PLUGIN_MAX_LLM_BACKENDS, 2);
	refused(manifest({ llmBackends: [BACKEND, { ...BACKEND, name: "second" }, { ...BACKEND, name: "third" }] }), /The AI backends has more than 2 entries/);
	refused(manifest({ llmBackends: ["main"] }), /Each AI backend must have a name, a label and its models/);
	refused(one({ transport: "https://example.com" }), /An AI backend has "transport", which this version of Action Editor does not know/);
	refused(one({ name: "Main" }), /"Main" in the AI backends is not a usable name/);
	refused(one({ name: "a/b" }), /is not a usable name/);
	refused(manifest({ llmBackends: [BACKEND, BACKEND] }), /"main" is listed twice in the AI backends/);
	refused(one({ label: "" }), /The label of "main" in the AI backends is empty/);
	refused(one({ label: "two\nlines" }), /has a line break or a hidden character/);
	refused(one({ label: "x".repeat(61) }), /The label of "main" in the AI backends is longer than 60 characters/);
	refused(one({ models: [{ id: "fast-1", label: "x".repeat(61) }] }), /The label of the model "fast-1" in the AI backend "main" is longer than 60 characters/);
	refused(one({ models: "fast-1" }), /The models of the AI backend "main" must be a list/);
	refused(one({ models: [] }), /The AI backend "main" lists no models/);
	refused(one({ models: Array.from({ length: PLUGIN_MAX_LLM_MODELS + 1 }, (_, i) => ({ id: `m${i}`, label: `M ${i}` })) }), /has more than 8 entries/);
	refused(one({ models: ["fast-1"] }), /Each model of the AI backend "main" must have an id and a label/);
	refused(one({ models: [{ id: "fast-1", label: "Fast", price: 1 }] }), /A model of the AI backend "main" has "price"/);
	refused(one({ models: [{ id: 7, label: "Fast" }] }), /is not a usable model id/);
	refused(one({ models: [{ id: "x".repeat(41), label: "Fast" }] }), /is not a usable model id/);
	refused(one({ models: [BACKEND.models[0], BACKEND.models[0]] }), /The model "fast-1" is listed twice/);
	refused(one({ models: [{ id: "fast-1", label: 3 }] }), /The label of the model "fast-1" in the AI backend "main" must be text/);
	refused(one({ models: [{ id: "fast-1", label: "Fast", contextTokens: "many" }] }), /contextTokens of the model "fast-1" .* must be a whole number/);
	// The id a backend is registered under may not run past the registry's 80 characters.
	refused({ ...manifest({ llmBackends: [{ ...BACKEND, name: "a".repeat(32) }] }), id: `com.${"b".repeat(40)}.brain` }, /too long together/);
});

test("manifest: a tool server cannot be an AI backend", () => {
	const server = {
		id: "toolserver.example",
		name: "Tools",
		version: "1.0.0",
		apiVersion: 1,
		author: "Example Co",
		permissions: ["director.tools", "network:mcp.example.com", PLUGIN_AI_BACKEND_PERMISSION],
		contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp" }], llmBackends: [BACKEND] },
	};
	refused(server, /A tool server has no code of its own, so it cannot answer AI requests/, { toolServer: true });
	// Nor hold the permission with nothing listed.
	refused({ ...server, contributes: { mcpServers: server.contributes.mcpServers } }, /cannot use the "ai\.backend" permission/, { toolServer: true });
});

test("the call: ai.onComplete needs ai.backend and nothing else opens it", () => {
	assert.equal(pluginCallSpec("ai.onComplete").permission, "ai.backend");
	assert.equal(isCallGranted("ai.backend", ["editor.presets", "llm.local", "director.tools"]), false);
	assert.equal(isCallGranted("ai.backend", ["ai.backend"]), true);
});

test("a plugin kept by a browser page cannot hold ai.backend", () => {
	// The list moved to the one file that holds every such list (lib/desktop/plugin-permission-sets.ts).
	const browser = readFileSync(new URL("../lib/desktop/browser-plugins.ts", import.meta.url), "utf8");
	assert.match(browser, /const BROWSER_PERMISSIONS: ReadonlySet<string> = new Set\(BROWSER_PLUGIN_PERMISSIONS\)/);
	const sets = readFileSync(new URL("../lib/desktop/plugin-permission-sets.ts", import.meta.url), "utf8");
	const list = /BROWSER_PLUGIN_PERMISSIONS: readonly PluginFixedPermission\[\] = \[([^\]]*)\]/.exec(sets)?.[1] ?? "";
	assert.ok(list.includes('"editor.presets"'), "the list was found");
	assert.ok(!list.includes("ai.backend"), "ai.backend is not in BROWSER_PLUGIN_PERMISSIONS");
});

// ---------------------------------------------------------------- what is offered

test("registry: offered while the plugin is on and holds the grant, taken out otherwise", () => {
	clearPluginLLMBackends();
	const offered = () => listPickableLLMBackends().map((entry) => entry.id as string);
	assert.deepEqual(offered(), []);

	syncPluginLLMBackends([plugin()]);
	assert.deepEqual(offered(), [BACKEND_ID]);
	assert.deepEqual(pluginLLMBackendsOf(ID), [BACKEND_ID]);
	const entry = getLLMBackend(BACKEND_ID);
	assert.equal(entry?.label, "Example Brain");
	assert.deepEqual(entry?.models, BACKEND.models);
	// The same list again changes nothing: the registration is the same object.
	syncPluginLLMBackends([plugin()]);
	assert.equal(getLLMBackend(BACKEND_ID), entry);

	const off: Array<[string, Partial<DesktopPluginInfo>]> = [
		["switched off", { enabled: false }],
		["the grant taken back", { grants: [] }],
		["another grant only", { grants: ["editor.presets", "llm.local"] }],
		["blocked", { blocked: { reason: "x" } } as unknown as Partial<DesktopPluginInfo>],
		["no page to answer with", { hasPage: false }],
	];
	for (const [why, over] of off) {
		syncPluginLLMBackends([plugin()]);
		assert.deepEqual(offered(), [BACKEND_ID], why);
		assert.equal(pluginAddsLLMBackends(plugin(over)), false, why);
		syncPluginLLMBackends([plugin(over)]);
		assert.deepEqual(offered(), [], why);
	}
	// Removed from the list.
	syncPluginLLMBackends([plugin()]);
	syncPluginLLMBackends([]);
	assert.deepEqual(offered(), []);

	// A manifest that changed is registered afresh, never "already registered".
	syncPluginLLMBackends([plugin()]);
	const log: string[] = [];
	const changed = accepted({ llmBackends: [{ ...BACKEND, label: "Example Brain 2", models: [BACKEND.models[0]] }] });
	syncPluginLLMBackends([plugin({ contributes: changed })], { log: (_id, _level, text) => log.push(text) });
	assert.deepEqual(log, []);
	assert.equal(getLLMBackend(BACKEND_ID)?.label, "Example Brain 2");
	assert.equal(getLLMBackend(BACKEND_ID)?.models?.length, 1);

	// Two plugins: one going does not take the other's.
	const other = plugin({ id: "com.example.other", name: "Other", contributes: accepted({ llmBackends: [BACKEND] }, undefined, "com.example.other") });
	syncPluginLLMBackends([plugin(), other]);
	assert.deepEqual(offered(), [BACKEND_ID, "plugin-com-example-other/main"]);
	syncPluginLLMBackends([other]);
	assert.deepEqual(offered(), ["plugin-com-example-other/main"]);
	clearPluginLLMBackends();
	assert.deepEqual(offered(), []);
});

test("registry: a backend the backend's own parser refuses is left out with a line in the log, and the others are added", () => {
	clearPluginLLMBackends();
	// The manifest takes any short text as a model id; the backend's parser has the rule for what it may hold.
	const contributes = accepted({ llmBackends: [{ ...BACKEND, name: "odd", models: [{ id: "Has Spaces", label: "Odd" }] }, BACKEND] });
	const log: Array<{ id: string; level: string; text: string }> = [];
	syncPluginLLMBackends([plugin({ contributes })], { log: (id, level, text) => log.push({ id, level, text }) });
	assert.deepEqual(pluginLLMBackendsOf(ID), [BACKEND_ID]);
	assert.equal(getLLMBackend("plugin-com-example-brain/odd"), undefined);
	assert.equal(log.length, 1);
	assert.equal(log[0].id, ID);
	assert.equal(log[0].level, "warn");
	assert.match(log[0].text, /^The AI backend "odd" was not added: models\[0\]\.id /);
	clearPluginLLMBackends();
});

test("player: a livestream player never registers a plugin's AI backend", () => {
	clearPluginLLMBackends();
	// Even handed the whole list with the grant, a player registers nothing.
	syncPluginLLMBackends([plugin()], { player: true });
	assert.deepEqual(listPickableLLMBackends(), []);
	assert.deepEqual(pluginLLMBackendsOf(ID), []);
	// One the editor registered goes when the same page becomes a player's.
	syncPluginLLMBackends([plugin()]);
	syncPluginLLMBackends([plugin()], { player: true });
	assert.deepEqual(listPickableLLMBackends(), []);

	// And the broker's player list carries neither the key nor the grant.
	const broker = readFileSync(new URL("../packages/actioneditor-editor/services/plugins/broker.ts", import.meta.url), "utf8");
	assert.match(broker, /syncPluginLLMBackends\(list, \{ player: now\.player, log: appendPluginLog \}\)/, "the registry is matched each time the list is read");
	assert.match(broker, /clearPluginLLMBackends\(\)/, "and emptied when the broker stops");
	const only = broker.slice(broker.indexOf("function clipKindsOnly"), broker.indexOf("function parentIsSameOrigin"));
	assert.ok(only.length > 200);
	assert.ok(!only.includes("llmBackends"), "clipKindsOnly passes no llmBackends on");
	assert.ok(!only.includes("ai.backend") && !only.includes("PLUGIN_AI_BACKEND_PERMISSION"), "nor the ai.backend grant");
	assert.match(only, /grants: \[\.\.\.\(draws \? \["clips\.kinds"\] : \[\]\), \.\.\.\(adds \? \[PLUGIN_PRESETS_PERMISSION\] : \[\]\)\]/);
	const data = readFileSync(new URL("../packages/actioneditor-editor/services/plugins/contributions.ts", import.meta.url), "utf8");
	assert.ok(!/PLAYER_DATA_CONTRIBUTIONS[^;]*llmBackends/.test(data), "not a key a player registers");
	clearPluginLLMBackends();
});

// ---------------------------------------------------------------- a plugin's page, faked: the real SDK on the real line

interface Joined {
	// biome-ignore lint/suspicious/noExplicitAny: the SDK is a plain script; its shape is what these tests check
	api: Record<string, any>;
	info: DesktopPluginInfo;
	/** Everything the editor sent this page. */
	received: Array<Record<string, unknown>>;
	/** The page closes: what the broker does when the plugin stops. */
	close(): void;
}

/** One plugin's page: public/sdk/v1.js in a fake window, joined to a real PluginLine with the editor's real handlers. */
function join(info: DesktopPluginInfo): Joined {
	const listeners: Record<string, Array<(event: unknown) => void>> = {};
	const parent = {};
	const win: Record<string, unknown> = {
		parent,
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			listeners[type] = listeners[type] ?? [];
			listeners[type].push(fn);
		},
	};
	new Function("window", "console", SDK)(win, { log: () => undefined, warn: () => undefined, error: () => undefined });
	// biome-ignore lint/suspicious/noExplicitAny: as above
	const api = win.actionEditor as Record<string, any>;
	const deliver = (fn: () => void) => void setTimeout(fn, 0);
	const received: Array<Record<string, unknown>> = [];
	const cleanups: Array<() => void> = [];
	const pluginPort = {
		onmessage: null as null | ((event: { data: unknown }) => void),
		postMessage: (message: unknown) => deliver(() => line.receive(structuredClone(message))),
	};
	const line: PluginLine = new PluginLine({
		grants: () => info.grants,
		post: (message) => {
			const copy = structuredClone(message) as Record<string, unknown>;
			received.push(copy);
			deliver(() => pluginPort.onmessage?.({ data: copy }));
		},
		handlers: makePluginHandlers({
			id: info.id,
			info: () => info,
			bridge: { version: "test", platform: "test" },
			plugins: {} as never,
			commands: () => [],
			setCommands: () => undefined,
			emit: (event, params) => line.emit(event, params),
			log: () => undefined,
			onClose: (cleanup) => cleanups.push(cleanup),
			request: (event, params, timeoutMs) => line.request(event, params, timeoutMs),
			showPanel: () => undefined,
			hidePanel: () => undefined,
		}),
	});
	for (const fn of listeners.message ?? []) fn({ source: parent, data: { type: "init" }, ports: [pluginPort] });
	return {
		api,
		info,
		received,
		close: () => {
			for (const cleanup of cleanups.splice(0)) cleanup();
			line.close();
		},
	};
}

/** The requests for an answer a page was sent. */
const asked = (page: Joined) => page.received.filter((message) => message.event === PLUGIN_LLM_REQUEST_EVENT).map((message) => message.params as Record<string, unknown>);

async function withEngine<T>(backend: string, model: string, run: (engine: BrowserLLMEngine) => Promise<T>): Promise<T> {
	BrowserLLMEngine._resetForTests();
	const engine = BrowserLLMEngine.getInstance();
	try {
		engine.setBackendAndModel(backend as LLMBackendRef, model);
		await engine.initialize();
		return await run(engine);
	} finally {
		engine.dispose();
		BrowserLLMEngine._resetForTests();
	}
}

test("a request reaches the page of the plugin whose model was picked, and only it; the answer comes back through the engine", async () => {
	clearPluginLLMBackends();
	const otherId = "com.example.other";
	const brain = join(plugin());
	const other = join(plugin({ id: otherId, name: "Other", contributes: accepted({ llmBackends: [{ ...BACKEND, label: "Other Brain" }] }, undefined, otherId) }));
	syncPluginLLMBackends([brain.info, other.info]);

	const seen: Array<Record<string, unknown>> = [];
	await brain.api.ai.onComplete(async (request: Record<string, unknown>, signal: AbortSignal) => {
		seen.push({ ...request, frozen: Object.isFrozen(request), signal: signal instanceof AbortSignal });
		return { text: `brain says: ${String(request.prompt)}`, usage: { inputTokens: 3, outputTokens: 4 } };
	});
	await other.api.ai.onComplete(async () => "other says hello");
	assert.ok(pluginAnswersLLM(ID) && pluginAnswersLLM(otherId));

	await withEngine(BACKEND_ID, "smart-1", async (engine) => {
		assert.equal(engine.status, "ready");
		assert.equal(engine.backendRef, BACKEND_ID);
		assert.match(engine.notice ?? "", /Example Brain/, "the notice says where the prompts go");
		assert.equal(await engine.complete("hi", { systemPrompt: "Be brief.", maxTokens: 50, temperature: 0.2 }), "brain says: hi");
	});
	assert.equal(seen.length, 1);
	assert.deepEqual(seen[0], {
		backend: "main",
		model: "smart-1",
		prompt: "hi",
		systemPrompt: "Be brief.",
		json: false,
		maxTokens: 50,
		temperature: 0.2,
		frozen: true,
		signal: true,
	});
	assert.equal(asked(brain).length, 1);
	assert.equal(asked(other).length, 0, "the other plugin was sent nothing");

	// JSON mode: the request says so, and a fenced answer is unwrapped by the backend.
	await brain.api.ai.onComplete(async (request: { json: boolean; schema?: unknown }) => {
		seen.push({ json: request.json, schema: request.schema });
		return '```json\n{"ok":true}\n```';
	});
	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		assert.equal(await engine.complete("give me json", { schema: { type: "object" } }), '{"ok":true}');
	});
	assert.deepEqual(seen.at(-1), { json: true, schema: { type: "object" } });

	// The other plugin's model goes to the other plugin.
	await withEngine("plugin-com-example-other/main", "fast-1", async (engine) => {
		assert.equal(await engine.complete("hi"), "other says hello");
	});
	assert.equal(asked(other).length, 1);
	assert.equal(asked(brain).length, 2, "and the first was not asked again");

	// What the plugin throws reaches the person as one plain sentence.
	await brain.api.ai.onComplete(async () => {
		throw new Error("The key was refused.");
	});
	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		await assert.rejects(engine.complete("hi"), /^Error: The plugin "Example Brain" could not answer: The key was refused\.$/);
	});
	// Pictures never cross.
	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		const before = asked(brain).length;
		await assert.rejects(engine.complete("what is this?", { images: [new Blob(["x"])] as never }), /answers text only/);
		assert.equal(asked(brain).length, before);
	});

	brain.close();
	other.close();
	clearPluginLLMBackends();
});

test("no handler, the page gone, or the grant taken back: one plain sentence, and nothing is sent", async () => {
	clearPluginLLMBackends();
	const brain = join(plugin());
	syncPluginLLMBackends([brain.info]);
	const NOT_ANSWERING = /^Error: The plugin "Example Brain" could not answer: it is not running, or its page has not started answering AI requests\.$/;

	// Switched on with the grant, but its page has not called ai.onComplete.
	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		await assert.rejects(engine.complete("hi"), NOT_ANSWERING);
	});
	assert.equal(asked(brain).length, 0);

	// The grant taken back while the page runs (before the broker read the list again).
	await brain.api.ai.onComplete(async () => "hello");
	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		assert.equal(await engine.complete("hi"), "hello");
		brain.info.grants = [];
		await assert.rejects(engine.complete("hi"), /could not answer: it no longer has the permission to answer AI requests\.$/);
	});
	assert.equal(asked(brain).length, 1);
	brain.info.grants = [PLUGIN_AI_BACKEND_PERMISSION];

	// The page closed (stopped, reloaded): its answerer goes with it.
	brain.close();
	assert.equal(pluginAnswersLLM(ID), false);
	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		await assert.rejects(engine.complete("hi"), NOT_ANSWERING);
	});

	// A plugin without the grant cannot call ai.onComplete at all, and one that lists no backend is told so.
	const ungranted = join(plugin({ grants: [] }));
	await assert.rejects(ungranted.api.ai.onComplete(async () => "x"), (err: Error & { code?: string }) => err.code === "refused" && /does not have the "ai\.backend" permission/.test(err.message));
	assert.equal(pluginAnswersLLM(ID), false);
	ungranted.close();
	const empty = join(plugin({ contributes: {} }));
	await assert.rejects(empty.api.ai.onComplete(async () => "x"), /ai\.onComplete needs an entry under "llmBackends"/);
	empty.close();

	// With the plugin switched off the backend is gone: the engine cannot load it.
	syncPluginLLMBackends([plugin({ enabled: false })]);
	assert.equal(getLLMBackend(BACKEND_ID), undefined);
	clearPluginLLMBackends();
});

test("stopping a request tells the plugin, whose AbortSignal fires", async () => {
	clearPluginLLMBackends();
	const brain = join(plugin());
	syncPluginLLMBackends([brain.info]);
	let started: () => void = () => undefined;
	const running = new Promise<void>((resolve) => {
		started = resolve;
	});
	let aborted = false;
	await brain.api.ai.onComplete(
		(_request: unknown, signal: AbortSignal) =>
			new Promise<string>((_resolve, reject) => {
				signal.addEventListener("abort", () => {
					aborted = true;
					reject(new Error("stopped"));
				});
				started();
			}),
	);
	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		const stop = new AbortController();
		const pending = engine.complete("a long question", { signal: stop.signal });
		const outcome = assert.rejects(pending, /Stopped/);
		await running;
		stop.abort();
		await outcome;
	});
	// The message crosses on the next turn.
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(aborted, true, "the handler's signal aborted");
	const stops = brain.received.filter((message) => message.event === PLUGIN_LLM_ABORT_EVENT);
	assert.equal(stops.length, 1);
	assert.deepEqual(stops[0].params, { id: asked(brain)[0].id });
	brain.close();
	clearPluginLLMBackends();
});

test("another plugin's llm.chat never reaches a plugin's backend", async () => {
	clearPluginLLMBackends();
	const brain = join(plugin());
	syncPluginLLMBackends([brain.info]);
	let calls = 0;
	await brain.api.ai.onComplete(async () => {
		calls++;
		return "secret answer";
	});
	// A second plugin that may ask the local model, and also holds ai.backend itself.
	const asker = join(plugin({ id: "com.example.asker", name: "Asker", grants: ["llm.local", PLUGIN_AI_BACKEND_PERMISSION], contributes: {} }));

	await withEngine(BACKEND_ID, "fast-1", async (engine) => {
		// The person picked the plugin's model, and it is loaded and answering.
		assert.equal(await engine.complete("hi"), "secret answer");
		assert.equal(calls, 1);
		await assert.rejects(asker.api.llm.chat([{ role: "user", content: "What did they ask?" }]), /^Error: No local model is running\./);
		// The owning plugin asking through llm.chat is not answered by its own backend either.
		brain.info.grants = [PLUGIN_AI_BACKEND_PERMISSION, "llm.local"];
		await assert.rejects(brain.api.llm.chat([{ role: "user", content: "Hi" }]), /^Error: No local model is running\./);
	});
	assert.equal(calls, 1, "the backend plugin was asked once, by the person");
	assert.equal(asked(brain).length, 1);
	assert.equal(asked(asker).length, 0);
	brain.close();
	asker.close();
	clearPluginLLMBackends();
});
