# AI

Two registries decide which models can do the editor's on-device AI work. Both are used by the app's own code. **Neither is reachable from a plugin yet.** What a plugin can do for AI today is different: it can register tools for the AI in the editor (`director.tools`), list tool servers (`contributes.mcpServers`), and use the model that runs on the computer (`llm.local`). See [Editor plugins](/developers/editor-plugins).

## On-device AI providers

- **Seam:** on-device AI providers
- **Defining file:** `packages/actioneditor-core/src/ai/provider-registry.ts`
- **What plugs in:** A provider for one of three jobs: segmentation, face detection, object detection
- **Who can add one today:** Built-in code only. Nothing outside the tests calls the three register functions, and `plugin.json` has no entry for them

Each job has its own registry, made by `createProviderRegistry`, and its own register function:

| Job | File | Register function |
|---|---|---|
| Segmentation | `packages/actioneditor-core/src/ai/segmentation-provider.ts` | `registerSegmentationProvider` |
| Face detection | `packages/actioneditor-core/src/ai/face-detector-provider.ts` | `registerFaceDetectorProvider` |
| Object detection | `packages/actioneditor-core/src/ai/object-detector-provider.ts` | `registerObjectDetectorProvider` |

The built-in chain (MediaPipe, then a heuristic) is registered like any other entry, at priorities that keep its order. Selection takes the preferred entry when it is available, otherwise the available entry with the highest priority; ties go to whichever registered first. An entry that throws while it is asked whether it is available, created or initialized is skipped and logged once, and the next one is tried.

### Functions and types

```ts
export interface ProviderRegistration<T> {
	readonly id: string;
	readonly label: string;
	readonly priority: number;
	isAvailable(): Promise<boolean> | boolean;
	create(): T | Promise<T>;
}

export interface ProviderRegistry<T> {
	register(entry: ProviderRegistration<T>): void;
	unregister(id: string): boolean;
	list(): ProviderRegistration<T>[];
	get(id: string): ProviderRegistration<T> | undefined;
	setPreferred(id: string | null): void;
	getPreferred(): string | null;
	candidates(): ProviderRegistration<T>[];
	select(initialize: (provider: T) => Promise<void> | void): Promise<ProviderSelection<T>>;
	onChanged(fn: () => void): () => void;
}

export function createProviderRegistry<T>(tag: string): ProviderRegistry<T>

export function registerSegmentationProvider(entry: SegmentationRegistration): void
export function registerFaceDetectorProvider(entry: FaceDetectorRegistration): void
export function registerObjectDetectorProvider(entry: ObjectDetectorRegistration): void

export const SEGMENTATION_PRIORITY = { mediapipe: 200, heuristic: 0 } as const;
export const FACE_DETECTOR_PRIORITY = { native: 300, mediapipe: 200, fallback: 0 } as const;
export const OBJECT_DETECTOR_PRIORITY = { mediapipe: 200 } as const;
```

### Id rules

`register` checks a non-empty id, a finite priority and the two functions. `owner/name` for an id that is not built in is a convention here; nothing enforces it.

### Add one

From the app's own code: implement the job's provider interface and call the job's register function with an id, a label, a priority, `isAvailable()` and `create()`. A built-in also gets a line in the job's priority table, which is where its place in the chain is written down.

Nothing else lists providers: each job file's factory calls `select()`. Do not write "try MediaPipe, then X" in a factory or a caller. The chain is the priorities; another fallback is another entry.

### Not pluggable yet

- No plugin, pack or site setting reaches the register functions.
- A new job needs its own file and its own registry.
- Nothing in the editor calls the `setPreferred…Provider` functions: the order is the priorities.

### Tests

`test/provider-registries.test.ts`.

## LLM backends

- **Seam:** LLM backends
- **Defining file:** `lib/llm/backends/registry.ts`
- **What plugs in:** An `LLMBackendRegistration`: an id, a label, `create()` returning an `LLMBackend` (`lib/llm/backends/types.ts`), a runtime the in-browser engine can load a model in, and optionally the `models` it offers so the model picker can list them
- **Who can add one today:** Built-in code, and an editor plugin in the desktop app. The three built-ins (`wllama`, `webllm`, `remote`) are registered by `lib/llm/backends/builtin-backends.ts`. A plugin lists its models under `contributes.llmBackends` in `plugin.json`, asks for the `ai.backend` permission and answers with `ai.onComplete`; `packages/actioneditor-editor/services/plugins/llm-backends.ts` registers each backend as `plugin-<plugin id, dots as dashes>/<name>` while the plugin is switched on and holds the grant

The registry file imports no backend, so a settings list can read the registry without pulling a runtime into its bundle.

### Functions and types

```ts
export type LLMBackendId = "wllama" | "webllm" | "remote";
export type PluginLLMBackendId = `${string}/${string}`;
export type LLMBackendRef = LLMBackendId | PluginLLMBackendId;

export interface LLMBackendModel {
	readonly id: string;
	readonly label: string;
	readonly contextTokens?: number;
}

export interface LLMBackendRegistration {
	readonly id: LLMBackendRef;
	readonly label: string;
	create(): LLMBackend;
}

export const BUILTIN_LLM_BACKEND_IDS: readonly BuiltinLLMBackendId[] = ["wllama", "webllm", "remote"];
export function isBuiltinLLMBackendId(value: unknown): value is BuiltinLLMBackendId
export function isPluginLLMBackendId(value: unknown): value is PluginLLMBackendId
export function registerLLMBackend(backend: LLMBackendRegistration): void
export function unregisterLLMBackend(id: string): boolean
export function getLLMBackend(id: string): LLMBackendRegistration | undefined
export function listLLMBackends(): LLMBackendRegistration[]
export function createLLMBackend(id: LLMBackendRef): LLMBackend
export function listPickableLLMBackends(): Array<LLMBackendRegistration & { readonly models: readonly LLMBackendModel[] }>
export function getRegisteredLLMModel(backendId: string, modelId: string): LLMBackendModel | undefined
export function onLLMBackendsChanged(fn: () => void): () => void
```

An `LLMBackend` has a `name` (its id), `initialize(modelId, onProgress?)`, `complete(prompt, options?)` and `isWebGPUAvailable()`, among others: see the types file.

### Id rules

A backend that is not built in registers under `owner/name`: lower case, digits and hyphens, 80 characters at most.

### Add one

From the app's own code: call `registerLLMBackend` with an `owner/name` id, `create()` and `models`, before the engine is asked to load it. `BrowserLLMEngine.setBackendAndModel` in `lib/llm/engine.ts` selects it, and `backendRef` reports it. The model picker lists `listPickableLLMBackends()`, each backend's models in a group under its label, for the primary model and the tasks that take any model.

For an editor plugin there is an adapter, `lib/llm/backends/plugin-backend.ts`. `parsePluginLLMBackend(raw)` checks what the plugin declares (an `owner/name` id, a label of 60 characters at most, 1 to 8 models with ids of lower-case letters, digits, dots, hyphens and underscores). `registerPluginLLMBackend(def, transport)` registers it and returns the function that takes it out again. The `transport` is the one thing the plugin host supplies: `request(input, onDelta, signal)` sends one question to the plugin as plain JSON and resolves with `{ text }`, calling `onDelta(text)` with each piece of the answer that arrives first. The adapter caps the question and the answer in size, gives up after five minutes, passes Stop on, and treats the answer as untrusted text. It passes the pieces to the caller's `CompletionOptions.onDelta` (`lib/llm/backends/types.ts`), in order, and counts them: together they may be `maxReplyChars` long, and there may be `maxChunks` (20,000) of them at `maxChunksPerSecond` (200), or the request ends with an error. A piece that arrives after the request ended (answered, stopped, timed out, failed) is dropped. The resolved text is the answer; the pieces are for showing while the caller waits.

The host for it is `packages/actioneditor-editor/services/plugins/llm-backends.ts`. The plugin broker hands it the list of plugins each time it reads it; a plugin's `contributes.llmBackends` are registered while the plugin is switched on, is not blocked, has a page and holds `ai.backend`, and taken out when any of those stops being true or its manifest changes. The transport sends `{ id, stream, backend, model, prompt, systemPrompt?, json, schema?, maxTokens?, temperature?, thinking? }` over that plugin's own message line (the event `ai.complete`) and waits for `{ text, usage? }`; Stop is sent as the event `ai.abort` with the same `id`, which aborts the `AbortSignal` the plugin's function was given. A piece of the answer crosses as `{ res, part: { text } }`, where `res` is the request's own number on the line (`PluginLine.request(event, params, timeoutMs, onPart)` in `services/plugins/line.ts`; a piece for a request that has ended is dropped there). `stream: true` in the request tells the SDK the editor takes pieces; the SDK sends what the plugin's function emits about 30 times a second. When the page closes mid-answer the line rejects the request, so the stream ends with an error. A plugin whose page has not called `ai.onComplete` answers with one sentence. A livestream player registers none, and a plugin kept by a browser page cannot hold the permission. The author's side is in `docs/PLUGINS.md` ("Answering AI requests with the plugin's own models").

A registered backend is used only when the person picked one of its models. A plugin's `llm.chat` is answered by built-in backends only, so no plugin reads what another plugin's model is asked. No default names one and no fallback turns to one: the defaults and the fallbacks read the model catalog, which holds built-in models only. A choice saved for a backend that is no longer registered loads the default model instead, with the engine's "Switched from … to …" note.

A fourth built-in is more than a registration: `LLMBackendId` in the types file and `BUILTIN_LLM_BACKEND_IDS` are the same three names, and the engine and its callers branch on them. Keep those two and the `BUILTINS` list in the built-in backends file in step.

Do not add `if (backendId === "owner/name")` to the engine. A registered backend is its own runtime: the engine creates it from the registry and wraps it in none of the stand-ins the built-ins get.

### Models a person adds themselves

Settings → AI Models → "Your own models" adds a GGUF file from a Hugging Face page, a direct link or the person's computer. That is not a backend: the built-in `wllama` one runs it, and `lib/llm/backends/own-models.ts` keeps the list in the browser and hands each model to the catalog's lookups as an ordinary `ModelEntry` with an `own-…` id. Which jobs it is offered for comes from a short quality test (`lib/browser-ai/own-model-test.ts`) and from the person, not from its size. No default and no fallback ever names one. `test/own-models.test.ts` covers it; `lib/browser-ai/AGENTS.md` lists the files.

### Not pluggable yet

- No pack or site setting reaches `registerLLMBackend`; a plugin does, in the desktop app only (a plugin kept by a browser page cannot hold `ai.backend`).
- A plugin's backend is never sent a picture.
- Only a plugin's backend streams. The built-in backends ignore `onDelta`, and only the presenter script field passes one, so everywhere else a streamed answer is shown when it ends.
- The engine's `"wllama"` / `"webllm"` / `"remote"` branches (availability, fallback, the AI window, the desktop server) are not descriptors; a registered backend takes none of those paths.
- `engine.backendId` is still typed for the three built-ins (the AI window's messages and the worker read it, and hold built-ins only); read `backendRef` where a registered backend can be loaded.
- The AI Director's own model menu and the SVG task list the catalog's models and the person's own only, and so do the clip-ideas panel's own backend tabs (the panel leaves a registered choice alone and loads it).
- The legacy per-task map (`taskModelPreferences`) holds built-ins only: a registered choice lives in the `browserAi` preference.

### Tests

`test/llm-engine-plugin-backend.test.ts`, `test/plugin-llm-backend.test.ts`.
