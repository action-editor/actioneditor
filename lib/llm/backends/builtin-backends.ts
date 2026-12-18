/**
 * Registers the three built-in LLM backends (registry.ts). Imported by the
 * engine for its side effect; registering twice is a no-op.
 *
 * Keep in step with `LLMBackendId` in types.ts and BUILTIN_LLM_BACKEND_IDS in
 * registry.ts. A backend that is not built in does not go in this list: it
 * calls `registerLLMBackend` itself under an `owner/name` id.
 */

import { registerLLMBackend, type LLMBackendRegistration } from "./registry";
import { RemoteBackend } from "./remote-backend";
import { WebLLMBackend } from "./webllm-backend";
import { WllamaBackend } from "./wllama-backend";

const BUILTINS: readonly LLMBackendRegistration[] = [
	{ id: "wllama", label: "wllama (llama.cpp, GGUF)", create: () => new WllamaBackend() },
	{ id: "webllm", label: "WebLLM (MLC)", create: () => new WebLLMBackend() },
	{ id: "remote", label: "GPU box (llama-server)", create: () => new RemoteBackend() },
];

export function registerBuiltinLLMBackends(): void {
	for (const backend of BUILTINS) registerLLMBackend(backend);
}

registerBuiltinLLMBackends();
