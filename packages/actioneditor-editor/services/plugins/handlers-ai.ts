/**
 * The AI half of what the editor does for a plugin: `tools.register`, `tools.unregister`
 * and `llm.chat`. Spread into the handlers of ./handlers.ts.
 *
 * A tool a plugin registers becomes two things on this page and nowhere else:
 *
 * - a relay handler named `plugin_<short id>_<tool>` (services/mcp-relay-client.ts),
 *   which is what the in-app AI's runner and the agent bridge call
 *   (lib/ai-director/run-mcp-tool.ts);
 * - a row in the list of lib/desktop/plugin-tools.ts, which the local
 *   catalogue reads (lib/ai-director/guest-tools.ts).
 *
 * A call is sent to the plugin over its line and waits `PLUGIN_TOOL_CALL_MS`.
 * The answer goes back to the model wrapped as data from outside
 * (`wrapPluginToolOutput`). Both go when the plugin's frame does: switched
 * off, removed, stopped or reloaded. A plugin that starts again registers
 * again.
 *
 * `llm.chat` asks the language model that is already loaded in this app, one
 * call at a time per plugin. It never loads or downloads one.
 *
 * Everything heavy is imported when first asked for, so importing this file
 * costs a page nothing and a test can run it under Node.
 */
import type { DesktopPluginInfo } from "@/lib/desktop/bridge";
import {
	dropPluginTool,
	isPluginToolActive,
	listPluginTools,
	PLUGIN_TOOL_ARGS_MAX_BYTES,
	PLUGIN_TOOL_CALL_MS,
	type PluginTool,
	PluginToolError,
	planPluginToolRegister,
	pluginToolArgs,
	pluginToolByName,
	putPluginTool,
	setPluginToolsOff,
	wrapPluginToolOutput,
} from "@/lib/desktop/plugin-tools";
import { isBuiltinLLMBackendId } from "@/lib/llm/backends/registry";
import { approximateSize } from "./call-table";
import { PluginCallFailure, type PluginCallHandlers } from "./line";

/** What a relay handler is (services/mcp-relay-client.ts `McpRelayHandler`), without importing that file. */
export type PluginToolRelayHandler = (args: Record<string, unknown>, onProgress: (p: { message?: string }) => void, signal?: AbortSignal) => Promise<unknown>;

/** The model `llm.chat` talks to: the one loaded in this app right now. */
export interface PluginLocalModel {
	/** The loaded model's name, or null when none is running here. */
	current(): Promise<string | null>;
	/** One completion on it. Rejects with "no local model" words when it went away meanwhile. */
	complete(input: { prompt: string; systemPrompt?: string; maxTokens: number; temperature: number; label: string; signal: AbortSignal }): Promise<{ text: string; model: string }>;
}

export interface PluginAiContext {
	id: string;
	info(): DesktopPluginInfo | null;
	log(level: "info" | "warn" | "error", text: string): void;
	/** Run when this frame's line closes. */
	onClose(cleanup: () => void): void;
	/** Ask the plugin over its line and wait for the answer. Left out (a test), tools cannot be called. */
	request?(event: string, params: unknown, timeoutMs: number): Promise<unknown>;
}

/** Swapped in tests; the defaults load the editor's own modules. */
export interface PluginAiDeps {
	registerHandler(name: string, handler: PluginToolRelayHandler): Promise<void> | void;
	unregisterHandler(name: string, handler: PluginToolRelayHandler): Promise<void> | void;
	/** Read the switches saved in Settings → Plugins, and follow them. Called before the first tool is listed. */
	followSwitches(): Promise<void> | void;
	model: PluginLocalModel;
}

function fail(message: string): never {
	throw new PluginCallFailure("failed", message);
}

function refuse(message: string): never {
	throw new PluginCallFailure("refused", message);
}

function record(params: unknown): Record<string, unknown> {
	return params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

function words(err: unknown): string {
	const text = err instanceof Error ? err.message : String(err);
	return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

// ---------------------------------------------------------------- llm.chat: what a plugin may send

export const PLUGIN_LLM_LIMITS = {
	/** Messages in one call. */
	maxMessages: 32,
	/** Characters in all of them together: a local model's window is small. */
	maxChars: 24_000,
	/** The longest answer asked for, and the one given when none is. */
	maxTokens: 1024,
	defaultTokens: 512,
	/** How long one call may take, the wait for other AI work included. */
	timeoutMs: 120_000,
} as const;

export interface PluginChatMessage {
	role: "system" | "user" | "assistant";
	content: string;
}

export interface PluginChatRequest {
	messages: PluginChatMessage[];
	maxTokens: number;
	temperature: number;
}

/** `llm.chat`: the messages and options, checked against the limits. */
export function llmChatParams(params: unknown): PluginChatRequest {
	const { messages, options } = record(params);
	if (!Array.isArray(messages) || messages.length === 0) fail('llm.chat needs a list of messages: [{ role: "user", content: "…" }].');
	const list = messages as unknown[];
	if (list.length > PLUGIN_LLM_LIMITS.maxMessages) fail(`llm.chat takes ${PLUGIN_LLM_LIMITS.maxMessages} messages at most.`);
	let chars = 0;
	const out: PluginChatMessage[] = [];
	for (const entry of list) {
		const { role, content } = record(entry);
		if (role !== "system" && role !== "user" && role !== "assistant") fail('A message\'s role is "system", "user" or "assistant".');
		if (typeof content !== "string" || !content.trim()) fail("A message needs text in content.");
		chars += (content as string).length;
		if (chars > PLUGIN_LLM_LIMITS.maxChars) fail(`The messages can be ${PLUGIN_LLM_LIMITS.maxChars} characters in all at most.`);
		out.push({ role: role as PluginChatMessage["role"], content: content as string });
	}
	if (out[out.length - 1].role !== "user") fail("The last message must be from the user: it is what the model answers.");
	const { maxTokens, temperature } = record(options);
	const tokens = typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.round(maxTokens) : PLUGIN_LLM_LIMITS.defaultTokens;
	const heat = typeof temperature === "number" && Number.isFinite(temperature) ? temperature : 0.7;
	return {
		messages: out,
		maxTokens: Math.max(1, Math.min(PLUGIN_LLM_LIMITS.maxTokens, tokens)),
		temperature: Math.max(0, Math.min(2, heat)),
	};
}

/**
 * The messages as the app's model takes them: one prompt and one system
 * prompt (lib/llm/backends/types.ts `complete`). A single question goes as it
 * is; an exchange is written out turn by turn, ending where the model answers.
 */
export function llmPromptFrom(messages: readonly PluginChatMessage[]): { prompt: string; systemPrompt?: string } {
	const system = messages
		.filter((m) => m.role === "system")
		.map((m) => m.content.trim())
		.join("\n\n");
	const turns = messages.filter((m) => m.role !== "system");
	const prompt =
		turns.length === 1
			? turns[0].content
			: `${turns.map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.trim()}`).join("\n")}\nAssistant:`;
	return system ? { prompt, systemPrompt: system } : { prompt };
}

export const NO_LOCAL_MODEL = "No local model is running. Load one first: open the AI chat in the editor, or Settings → AI models.";

/** The app's own loaded model, through the same lease and work gate as the editor's AI (lib/browser-ai). */
const appModel: PluginLocalModel = {
	current: async () => {
		const { currentLlm } = await import("@/lib/browser-ai/llm-session");
		const now = currentLlm();
		// "remote" is a model on a GPU box, not on this computer. Neither is a
		// registered backend's (another plugin's model): one plugin's prompt is
		// never passed to another plugin.
		return now.status === "ready" && now.backendId !== "remote" && isBuiltinLLMBackendId(now.backendId) ? now.modelId : null;
	},
	complete: async ({ prompt, systemPrompt, maxTokens, temperature, label, signal }) => {
		const [{ BrowserLLMEngine }, { acquireLlm }, { runExclusive }, { isDownloadConsentError }] = await Promise.all([
			import("@/lib/llm/engine"),
			import("@/lib/browser-ai/llm-session"),
			import("@/lib/browser-ai/work-gate"),
			import("@/lib/browser-ai/download-consent"),
		]);
		// One heavy job at a time in this app: a plugin's question waits behind the person's own work.
		return runExclusive("llm-generate", { priority: "background", label, signal }, async (gate) => {
			const engine = BrowserLLMEngine.getInstance();
			// It can be unloaded while this call waited its turn.
			const loaded = engine.backendRef;
			if (engine.status !== "ready" || loaded === "remote" || !isBuiltinLLMBackendId(loaded)) throw new Error(NO_LOCAL_MODEL);
			// The model that is loaded, by name, and never a download: this joins it, it does not choose one.
			const lease = await acquireLlm({
				modelId: engine.modelId,
				backendId: loaded,
				customGgufUrl: engine.customGgufUrl,
				reason: "plugin:llm.chat",
				priority: "background",
				noFallback: true,
				download: "never",
				signal: gate,
			}).catch((err) => {
				// It was unloaded in between and is not on this computer any more: that is "none is running", not a download.
				throw isDownloadConsentError(err) ? new Error(NO_LOCAL_MODEL) : err;
			});
			try {
				const text = await lease.engine.complete(prompt, { systemPrompt, maxTokens, temperature, thinking: false, signal: gate });
				return { text, model: lease.modelId };
			} finally {
				lease.release();
			}
		});
	},
};

/** Plugins with an `llm.chat` under way: one at a time each. */
const chatting = new Set<string>();

// ---------------------------------------------------------------- the switches

let followingSwitches: Promise<void> | null = null;

/** The tools switched off in Settings → Plugins (the settings store keeps them), now and whenever they change. */
function followSavedSwitches(): Promise<void> {
	if (!followingSwitches) {
		followingSwitches = import("../../stores/settings-store")
			.then(({ useSettingsStore }) => {
				setPluginToolsOff(useSettingsStore.getState().pluginToolsOff ?? []);
				useSettingsStore.subscribe((state, before) => {
					if (state.pluginToolsOff !== before.pluginToolsOff) setPluginToolsOff(state.pluginToolsOff ?? []);
				});
			})
			.catch(() => {
				followingSwitches = null;
			});
	}
	return followingSwitches;
}

/**
 * How a tool is put where the AI's runner finds it, and how the saved
 * switches are followed. Shared with ./tool-servers.ts, whose tools sit in
 * the same two places.
 */
export const pluginToolRelay: Pick<PluginAiDeps, "registerHandler" | "unregisterHandler" | "followSwitches"> = {
	registerHandler: async (name, handler) => {
		const relay = await import("../mcp-relay-client");
		relay.registerMcpRelayHandler(name, handler);
	},
	unregisterHandler: async (name, handler) => {
		const relay = await import("../mcp-relay-client");
		relay.unregisterMcpRelayHandler(name, handler);
	},
	followSwitches: followSavedSwitches,
};

const defaultDeps: PluginAiDeps = { ...pluginToolRelay, model: appModel };

// ---------------------------------------------------------------- the handlers

export function makePluginAiHandlers(ctx: PluginAiContext, given: Partial<PluginAiDeps> = {}): Pick<PluginCallHandlers, "tools.register" | "tools.unregister" | "llm.chat"> {
	const deps: PluginAiDeps = { ...defaultDeps, ...given };
	/** This frame's tools, by the name the AI calls, with the handler each was registered under. */
	const mine = new Map<string, PluginToolRelayHandler>();
	let closing = false;
	/** Stops this frame's `llm.chat` when the frame goes. */
	const chats = new Set<AbortController>();

	const pluginName = () => ctx.info()?.name ?? ctx.id;

	const remove = (name: string): void => {
		const handler = mine.get(name);
		if (!handler) return;
		mine.delete(name);
		dropPluginTool(name, ctx.id);
		void Promise.resolve(deps.unregisterHandler(name, handler)).catch(() => undefined);
	};

	ctx.onClose(() => {
		closing = true;
		for (const name of [...mine.keys()]) remove(name);
		for (const chat of chats) chat.abort();
		chats.clear();
	});

	/** What the AI's runner calls. Throws an Error whose words start with the plugin's name. */
	const handlerFor = (registered: PluginTool): PluginToolRelayHandler => {
		const handler: PluginToolRelayHandler = async (args, _onProgress, signal) => {
			const name = pluginName();
			const tool = pluginToolByName(registered.name);
			if (closing || !tool || mine.get(registered.name) !== handler) throw new Error(`${name} (plugin): this tool is not available. The plugin is not running.`);
			if (!isPluginToolActive(tool.name)) throw new Error(`${name} (plugin): this tool is switched off in Settings → Plugins.`);
			// The permission can be taken back while the plugin runs.
			if (!ctx.info()?.grants.includes("director.tools")) throw new Error(`${name} (plugin): it is no longer allowed to add tools for the AI.`);
			if (!ctx.request) throw new Error(`${name} (plugin): this tool cannot be called here.`);
			const sent = pluginToolArgs(args);
			if (approximateSize(sent, PLUGIN_TOOL_ARGS_MAX_BYTES) > PLUGIN_TOOL_ARGS_MAX_BYTES) throw new Error(`${name} (plugin): the arguments are too large.`);
			if (signal?.aborted) throw new Error(`${name} (plugin): ${tool.tool} was stopped before it started.`);
			ctx.log("info", `the AI called ${tool.tool}`);
			let raw: unknown;
			try {
				const asked = ctx.request("tool", { name: tool.tool, args: sent }, PLUGIN_TOOL_CALL_MS);
				raw = signal
					? await Promise.race([
							asked,
							new Promise<never>((_, reject) => {
								signal.addEventListener("abort", () => reject(new Error(`${tool.tool} was stopped.`)), { once: true });
							}),
						])
					: await asked;
			} catch (err) {
				const text = words(err);
				ctx.log("warn", `${tool.tool} failed for the AI: ${text}`);
				// A plugin's error is its own words: the model reads them under the plugin's name, as it does an answer.
				throw new Error(`${name} (plugin): ${text === "The plugin did not answer." ? `${tool.tool} did not answer in ${PLUGIN_TOOL_CALL_MS / 1000} seconds.` : text}`);
			}
			// A Blob or a megabyte of text is not an answer a model can read.
			if (approximateSize(raw, 1024 * 1024) > 1024 * 1024) throw new Error(`${name} (plugin): the answer of ${tool.tool} is too large.`);
			return wrapPluginToolOutput({ pluginId: ctx.id, pluginName: name, tool: tool.tool }, raw);
		};
		return handler;
	};

	return {
		"tools.register": async (params) => {
			if (!ctx.request) fail("Tools cannot be registered here.");
			let tool: PluginTool;
			try {
				tool = planPluginToolRegister(listPluginTools(), { id: ctx.id, name: pluginName() }, params);
			} catch (err) {
				if (err instanceof PluginToolError) fail(err.message);
				throw err;
			}
			await deps.followSwitches();
			const handler = handlerFor(tool);
			await deps.registerHandler(tool.name, handler);
			// The frame went, or another register of this name came through, while the handler was being put in place.
			if (closing) {
				void Promise.resolve(deps.unregisterHandler(tool.name, handler)).catch(() => undefined);
				fail("The plugin is not running.");
			}
			// The limits again, on the list as it is now: two registers can cross while the first waits above.
			try {
				tool = planPluginToolRegister(listPluginTools(), { id: ctx.id, name: pluginName() }, params);
			} catch (err) {
				void Promise.resolve(deps.unregisterHandler(tool.name, handler)).catch(() => undefined);
				if (err instanceof PluginToolError) fail(err.message);
				throw err;
			}
			mine.set(tool.name, handler);
			putPluginTool(tool);
			ctx.log("info", `added the AI tool ${tool.tool} (${tool.name})`);
			return { name: tool.name, enabled: isPluginToolActive(tool.name) };
		},

		"tools.unregister": (params) => {
			const { name } = record(params);
			const found = typeof name === "string" ? [...mine.keys()].find((full) => pluginToolByName(full)?.tool === name) : undefined;
			if (found) remove(found);
			return null;
		},

		"llm.chat": async (params) => {
			const request = llmChatParams(params);
			if (chatting.has(ctx.id)) throw new PluginCallFailure("rate", "llm.chat is already running for this plugin. Wait for its answer before asking again.");
			chatting.add(ctx.id);
			const stop = new AbortController();
			chats.add(stop);
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				stop.abort();
			}, PLUGIN_LLM_LIMITS.timeoutMs);
			try {
				if (!(await deps.model.current())) fail(NO_LOCAL_MODEL);
				if (!ctx.info()?.grants.includes("llm.local")) refuse('This plugin does not have the "llm.local" permission.');
				const { prompt, systemPrompt } = llmPromptFrom(request.messages);
				const answer = await deps.model.complete({
					prompt,
					systemPrompt,
					maxTokens: request.maxTokens,
					temperature: request.temperature,
					label: `${pluginName()} (plugin)`,
					signal: stop.signal,
				});
				return { text: answer.text, model: answer.model };
			} catch (err) {
				if (err instanceof PluginCallFailure) throw err;
				if (timedOut) throw new PluginCallFailure("timeout", `llm.chat took longer than ${PLUGIN_LLM_LIMITS.timeoutMs / 1000} seconds and was stopped.`);
				const text = words(err);
				if (text === NO_LOCAL_MODEL) fail(NO_LOCAL_MODEL);
				fail(`The local model could not answer: ${text}`);
			} finally {
				clearTimeout(timer);
				chats.delete(stop);
				chatting.delete(ctx.id);
			}
		},
	};
}

export function _resetPluginAiForTests(): void {
	chatting.clear();
}
