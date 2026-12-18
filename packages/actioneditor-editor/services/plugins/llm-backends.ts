/**
 * The AI backends a plugin answers (`contributes.llmBackends` in plugin.json;
 * the registry is lib/llm/backends/registry.ts, whose header is the seam's).
 *
 * Two halves, both here:
 *
 * - What is offered. The broker (./broker.ts) hands this file the app's list
 *   of plugins each time it reads it, and this file makes the backend registry
 *   match: a plugin's backends are registered while it is switched on, is not
 *   blocked, has a page and holds the `ai.backend` grant
 *   (`pluginAddsLLMBackends`). Switched off, removed, blocked, the grant taken
 *   back or a manifest that changed: they are taken out again, and the engine
 *   lets go of a model of theirs (lib/llm/engine.ts). The id is
 *   `plugin-<plugin id, dots as dashes>/<name>`, so no plugin can take a
 *   built-in's id or another plugin's.
 * - Who answers. The plugin's page calls `ai.onComplete(fn)` (./handlers.ts),
 *   which names its line here (`connectPluginLLMAnswerer`). A request for one
 *   of a plugin's models is sent over that plugin's line and no other: the
 *   transport made below is closed over the plugin's id.
 *
 * What crosses, host to plugin (the reverse of most calls; `clips.onRender`
 * is the same shape):
 *
 *   { req, event: "ai.complete", params: { id, stream: true, backend, model,
 *     prompt, systemPrompt?, json, schema?, maxTokens?, temperature?, thinking? } }
 *   { res, part: { text } }                    a piece of the answer, any number of times
 *   { res, result: { text, usage? } } | { res, error: { message } }
 *   { event: "ai.abort", params: { id } }      the request was stopped
 *
 * Streaming: `res` ties a piece to its request (./line.ts drops one for a
 * request that has ended). `stream: true` tells the SDK this editor takes
 * pieces. The transport hands each piece's text to the backend, which counts
 * them (size, how many, how fast: PLUGIN_LLM_LIMITS), drops what comes after
 * the request ended and passes the rest to the caller's `onDelta`. A page
 * that sends none answers as before. When the page closes mid-answer the line
 * rejects the request, so the stream ends with an error.
 *
 * Privacy (the rule is the registry's): registering only offers a backend in
 * the model picker. Nothing here chooses one, and a prompt reaches a plugin
 * only through `BrowserLLMEngine` after the person picked one of its models.
 * A plugin's own `llm.chat` never reaches a plugin's backend
 * (./handlers-ai.ts answers from built-in backends only).
 *
 * Never in a livestream player (`player: true`, from `clipKindsOnly` in the
 * broker): nobody is there to pick a model, and a player's plugins hold no
 * grant but the two a player passes on.
 *
 * Tests: test/plugin-llm-contribution.test.ts.
 */
import { type PluginContributes, pluginAddsLLMBackends, pluginLLMBackendId } from "@/lib/desktop/plugin-manifest";
import { PLUGIN_LLM_LIMITS, type PluginLLMRequest, type PluginLLMResult, type PluginLLMTransport, parsePluginLLMBackend, registerPluginLLMBackend } from "@/lib/llm/backends/plugin-backend";

/** The event a plugin's page is asked with, and the one that tells it a request was stopped. */
export const PLUGIN_LLM_REQUEST_EVENT = "ai.complete";
export const PLUGIN_LLM_ABORT_EVENT = "ai.abort";
/**
 * How long the line waits for the page. The backend stops waiting itself at
 * PLUGIN_LLM_LIMITS.timeoutMs and says so in its own words; this is the backstop behind it.
 */
const LINE_WAIT_MS = PLUGIN_LLM_LIMITS.timeoutMs + 10_000;

/** What the app lists for each plugin: only the parts read here. */
export interface PluginLLMBackendSource {
	id: string;
	name: string;
	enabled: boolean;
	grants: readonly string[];
	blocked?: unknown;
	hasPage?: boolean;
	contributes?: PluginContributes | null;
}

export interface PluginLLMBackendOptions {
	/** A livestream player: nothing is registered. */
	player?: boolean;
	/** Where a refusal is written: the plugin's log in the Plugins tab. */
	log?: (pluginId: string, level: "warn" | "error", text: string) => void;
}

/** A plugin page that said it answers (`ai.onComplete`): its line, and whether it may still answer. */
export interface PluginLLMAnswerer {
	/** `PluginLine.request`: ask the page and wait. */
	request(event: string, params: unknown, timeoutMs: number, onPart?: (part: unknown) => void): Promise<unknown>;
	/** `PluginLine.emit`: tell the page, no answer wanted. */
	emit(event: string, params?: unknown): void;
	/** Read at each request: the grant can be taken back while the page runs. */
	allowed(): boolean;
}

/** What a plugin's page is sent: the request the backend made, the backend's name in its manifest and an id to stop it by. */
export interface PluginLLMCompleteParams extends PluginLLMRequest {
	id: number;
	/** This editor takes pieces of the answer (`{ res, part: { text } }`) before the answer. */
	stream: true;
	backend: string;
}

interface Registered {
	/** What was registered, as text: the same text means nothing to do. */
	signature: string;
	undo: Array<() => void>;
	ids: string[];
}

const registered = new Map<string, Registered>();
const answerers = new Map<string, PluginLLMAnswerer>();
let nextRequest = 1;

function words(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The transport of one backend of one plugin. Every request goes to that plugin's own line. */
function transportFor(pluginId: string, backend: string): PluginLLMTransport {
	return {
		request: async (input, onDelta, signal): Promise<PluginLLMResult> => {
			const answerer = answerers.get(pluginId);
			// The sentences below end "The plugin "<label>" could not answer: …" (plugin-backend.ts).
			if (!answerer) throw new Error("it is not running, or its page has not started answering AI requests.");
			if (!answerer.allowed()) throw new Error("it no longer has the permission to answer AI requests.");
			const id = nextRequest++;
			const params: PluginLLMCompleteParams = { id, stream: true, backend, ...input };
			const stop = () => answerer.emit(PLUGIN_LLM_ABORT_EVENT, { id });
			if (signal.aborted) throw new Error("the request was stopped.");
			signal.addEventListener("abort", stop, { once: true });
			try {
				// A piece is untrusted. After a stop the line still waits for the page's answer, so pieces can
				// still arrive: they are dropped here. The backend counts the rest, whatever they hold.
				const onPart = (part: unknown) => {
					if (signal.aborted) return;
					const text = part && typeof part === "object" ? (part as { text?: unknown }).text : undefined;
					onDelta(typeof text === "string" ? text : "");
				};
				const answer = await answerer.request(PLUGIN_LLM_REQUEST_EVENT, params, LINE_WAIT_MS, onPart);
				// Untrusted: the backend checks that `text` is text and how long it is, and reads `usage` field by field.
				return answer as PluginLLMResult;
			} finally {
				signal.removeEventListener("abort", stop);
			}
		},
	};
}

function unregister(pluginId: string): void {
	const entry = registered.get(pluginId);
	if (!entry) return;
	registered.delete(pluginId);
	for (const fn of entry.undo.reverse()) {
		try {
			fn();
		} catch {
			/* nothing to do about an entry that will not go */
		}
	}
}

function register(info: PluginLLMBackendSource, signature: string, options: PluginLLMBackendOptions): Registered {
	const entry: Registered = { signature, undo: [], ids: [] };
	for (const item of info.contributes?.llmBackends ?? []) {
		const id = pluginLLMBackendId(info.id, item.name);
		try {
			// The manifest checked shape and count; what a model's id and label may hold is the backend's to say.
			const parsed = parsePluginLLMBackend({ id, label: item.label, models: item.models });
			if (!parsed.ok) throw new Error(parsed.error);
			entry.undo.push(registerPluginLLMBackend(parsed.def, transportFor(info.id, item.name)));
			entry.ids.push(id);
		} catch (error) {
			options.log?.(info.id, "warn", `The AI backend "${item.name}" was not added: ${words(error)}`);
		}
	}
	return entry;
}

/**
 * Make the backend registry match the app's list of plugins. Called by the
 * broker each time it reads the list. Never throws.
 */
export function syncPluginLLMBackends(list: readonly PluginLLMBackendSource[], options: PluginLLMBackendOptions = {}): void {
	const wanted = new Map<string, { info: PluginLLMBackendSource; signature: string }>();
	// A player offers no model to pick: whatever the list says, nothing is registered there.
	if (!options.player) {
		for (const info of list) {
			if (!pluginAddsLLMBackends(info)) continue;
			wanted.set(info.id, { info, signature: JSON.stringify(info.contributes?.llmBackends ?? []) });
		}
	}
	// Off, removed, blocked, the grant taken back, or a manifest that changed: out first.
	for (const [id, entry] of [...registered]) {
		if (wanted.get(id)?.signature !== entry.signature) unregister(id);
	}
	for (const [id, { info, signature }] of wanted) {
		if (registered.has(id)) continue;
		registered.set(id, register(info, signature, options));
	}
}

/** Take every plugin's backends out: the broker stopped. */
export function clearPluginLLMBackends(): void {
	syncPluginLLMBackends([]);
	answerers.clear();
}

/**
 * `ai.onComplete`: this page answers its plugin's backends from now on. A
 * page that loaded again replaces the one before. Returns the function that
 * takes it out (the page closed).
 */
export function connectPluginLLMAnswerer(pluginId: string, answerer: PluginLLMAnswerer): () => void {
	answerers.set(pluginId, answerer);
	return () => {
		if (answerers.get(pluginId) === answerer) answerers.delete(pluginId);
	};
}

/** The backend ids a plugin has in the registry now. For the Plugins tab and tests. */
export function pluginLLMBackendsOf(pluginId: string): string[] {
	return [...(registered.get(pluginId)?.ids ?? [])];
}

/** Whether a plugin's page has said it answers. For tests. */
export function pluginAnswersLLM(pluginId: string): boolean {
	return answerers.has(pluginId);
}
