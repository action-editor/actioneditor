/**
 * PLUGGABLE SEAM: LLM backends (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The LLM backend registry: which runtimes the engine can load a model in.
 * The three built-ins (`wllama`, `webllm`, `remote`) are registered by
 * `builtin-backends.ts`, which the engine imports; anything else registers
 * under a namespaced `owner/name` id.
 *
 * This file imports no backend, so a settings list or a plugin can read and
 * add to the registry without pulling a runtime into its bundle. Pure: runs
 * under `tsx` on Node.
 *
 * What plugs in: an `LLMBackendRegistration` (id, label, `create()` returning
 * an `LLMBackend`, ./types.ts, and optionally the `models` it offers so a
 * picker can list them). The built-ins add theirs; ./plugin-backend.ts adds
 * one for an editor plugin (`registerPluginLLMBackend(def, transport)`), where
 * the plugin answers through a small `PluginLLMTransport` the plugin host
 * supplies. An editor plugin reaches it through plugin.json: the backends it
 * lists under `contributes.llmBackends`, with the `ai.backend` permission, are
 * registered as `plugin-<plugin id, dots as dashes>/<name>` by
 * packages/actioneditor-editor/services/plugins/llm-backends.ts while the
 * plugin is switched on and holds that grant, and taken out when it is not.
 * The plugin's page answers each request (`ai.onComplete` in public/sdk/v1.js).
 * Never in a livestream player, and a plugin kept by a browser page cannot
 * hold the permission (lib/desktop/browser-plugins.ts says why).
 *
 * To add one: call `registerLLMBackend` with an `owner/name` id (lower case,
 * digits, hyphens, at most 80 characters), `create()` and `models`, before the
 * engine is asked to load it. `BrowserLLMEngine.setBackendAndModel` (../engine.ts)
 * selects it, and `backendRef` reports it. The model picker
 * (BrowserAiModelPicker.tsx) lists `listPickableLLMBackends()` under each
 * backend's label, for the primary model and the tasks that take any model.
 * A fourth built-in is more than a registration: `LLMBackendId` in ./types.ts
 * and BUILTIN_LLM_BACKEND_IDS below are the same three names, and the engine
 * and its callers branch on them.
 *
 * Keep in step: `LLMBackendId` (./types.ts) with BUILTIN_LLM_BACKEND_IDS, and
 * the BUILTINS list in builtin-backends.ts. For a plugin's backend: the
 * manifest's own copies of two limits (PLUGIN_MAX_LLM_MODELS and
 * PLUGIN_MAX_LLM_LABEL in lib/desktop/plugin-manifest.ts, which imports
 * nothing) with PLUGIN_LLM_MAX_MODELS and PLUGIN_LLM_MAX_LABEL in
 * ./plugin-backend.ts, and the numbers docs/PLUGINS.md gives for
 * PLUGIN_LLM_LIMITS there.
 *
 * Privacy rule: a registered backend is used only when the person picked it.
 * Nothing chooses one automatically and nothing falls back to one: the
 * defaults (`scopeDefault`, `defaultPrimary` in
 * lib/browser-ai/browser-ai-preference.ts) and the fallbacks
 * (`getFallbackModel` in ./model-catalog.ts, `candidateChoices` in
 * lib/browser-ai/llm-session.ts) read the model catalog, which holds built-in
 * models only. Keep it that way: do not add a registered backend's model to
 * the catalog or to a default. A choice saved for a backend that is no longer
 * registered (its plugin is off) loads the default model instead, with the
 * engine's "Switched from … to …" note. A plugin's own `llm.chat` is answered
 * by built-in backends only (packages/actioneditor-editor/services/plugins/
 * handlers-ai.ts), so one plugin cannot read what another's model is asked.
 *
 * Do not: add `if (backendId === "owner/name")` to the engine. A registered
 * backend is its own runtime: the engine creates it from this registry and
 * wraps it in none of the stand-ins the built-ins get.
 *
 * Not pluggable yet:
 *   - a plugin kept by a browser page (a site's web editor) cannot be one;
 *   - the engine's `"wllama"` / `"webllm"` / `"remote"` branches (availability,
 *     fallback, the AI window, the desktop server, Claude's plan) are not
 *     descriptors; a registered backend takes none of those paths;
 *   - `engine.backendId` is still typed for the three built-ins (the AI
 *     window's messages and the worker read it, and hold built-ins only);
 *     read `backendRef` where a registered backend can be loaded;
 *   - the AI Director's own model menu and the SVG task list catalog models
 *     only; the clip-ideas panel's own backend tabs too (it leaves a
 *     registered choice alone and loads it);
 *   - the legacy per-task map (`taskModelPreferences`) holds built-ins only: a
 *     registered choice lives in the `browserAi` preference.
 *
 * Tests: test/llm-engine-plugin-backend.test.ts, test/plugin-llm-backend.test.ts,
 * test/plugin-llm-contribution.test.ts (plugin.json to the engine and back).
 */

import type { BuiltinLLMBackendId, LLMBackend, LLMBackendRef, PluginLLMBackendId } from "./types";

/** A model a registered backend offers, as a picker lists it. */
export interface LLMBackendModel {
	readonly id: string;
	readonly label: string;
	/** The model's context window in tokens, when the backend knows it. */
	readonly contextTokens?: number;
}

export interface LLMBackendRegistration {
	/** A built-in id, or `owner/name` for any other backend. */
	readonly id: LLMBackendRef;
	/** A name a person can read in a model picker. */
	readonly label: string;
	/**
	 * The models this backend offers. The built-ins leave it out (theirs are the
	 * model catalog's); a registered backend with none cannot be picked.
	 */
	readonly models?: readonly LLMBackendModel[];
	/** A fresh backend, not yet initialized. Its `name` should be this id. */
	create(): LLMBackend;
}

export const BUILTIN_LLM_BACKEND_IDS: readonly BuiltinLLMBackendId[] = ["wllama", "webllm", "remote"];

const PLUGIN_ID = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

const backends = new Map<string, LLMBackendRegistration>();
const listeners = new Set<() => void>();

export function isBuiltinLLMBackendId(value: unknown): value is BuiltinLLMBackendId {
	return typeof value === "string" && (BUILTIN_LLM_BACKEND_IDS as readonly string[]).includes(value);
}

/** `owner/name`, lowercase letters, digits and hyphens, 80 characters at most. */
export function isPluginLLMBackendId(value: unknown): value is PluginLLMBackendId {
	return typeof value === "string" && value.length <= 80 && PLUGIN_ID.test(value);
}

/**
 * Add a backend. Registering the same object again is a no-op; a different
 * object under a taken id is refused, so a plugin cannot replace a built-in.
 */
export function registerLLMBackend(backend: LLMBackendRegistration): void {
	if (!isBuiltinLLMBackendId(backend.id) && !isPluginLLMBackendId(backend.id))
		throw new Error(`LLM backend id "${backend.id}" must look like owner/name.`);
	if (typeof backend.create !== "function") throw new Error(`LLM backend "${backend.id}" needs create().`);
	const existing = backends.get(backend.id);
	if (existing === backend) return;
	if (existing) throw new Error(`LLM backend "${backend.id}" is already registered.`);
	backends.set(backend.id, backend);
	for (const fn of listeners) fn();
}

/** A built-in stays: the engine falls back to it. Returns whether anything was removed. */
export function unregisterLLMBackend(id: string): boolean {
	if (isBuiltinLLMBackendId(id)) return false;
	const gone = backends.delete(id);
	if (gone) for (const fn of listeners) fn();
	return gone;
}

export function getLLMBackend(id: string): LLMBackendRegistration | undefined {
	return backends.get(id);
}

/** Every registered backend, built-ins first, in the order they registered. */
export function listLLMBackends(): LLMBackendRegistration[] {
	return [...backends.values()];
}

/**
 * The registered (not built-in) backends a person can pick a model from, in
 * the order they registered. Only a picker reads this: nothing chooses from it
 * on its own (the privacy rule in this file's header).
 */
export function listPickableLLMBackends(): Array<LLMBackendRegistration & { readonly models: readonly LLMBackendModel[] }> {
	const out: Array<LLMBackendRegistration & { readonly models: readonly LLMBackendModel[] }> = [];
	for (const entry of backends.values()) {
		if (isBuiltinLLMBackendId(entry.id) || !entry.models?.length) continue;
		out.push(entry as LLMBackendRegistration & { readonly models: readonly LLMBackendModel[] });
	}
	return out;
}

/** A model of a registered (not built-in) backend, or undefined when the backend is gone or does not offer it. */
export function getRegisteredLLMModel(backendId: string, modelId: string): LLMBackendModel | undefined {
	if (isBuiltinLLMBackendId(backendId)) return undefined;
	return backends.get(backendId)?.models?.find((m) => m.id === modelId);
}

/** A fresh backend for an id. Throws for an id nothing registered. */
export function createLLMBackend(id: LLMBackendRef): LLMBackend {
	const entry = backends.get(id);
	if (!entry) throw new Error(`No LLM backend is registered as "${id}".`);
	return entry.create();
}

/** Called after a backend is added or removed. Returns the unsubscribe. */
export function onLLMBackendsChanged(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}
