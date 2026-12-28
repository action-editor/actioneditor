/**
 * An LLM backend that runs nothing here: every completion goes to the copy
 * another tab of this browser holds (lib/browser-ai/shared-models/), so two
 * editor tabs never load the same multi-GB model twice. The model manager
 * installs it when `acquire("llm")` finds the build held elsewhere, and takes
 * it away when that tab closes or lets the model go.
 *
 * A completion that fails because the holder went away is re-routed once:
 * the manager loads the model here (or finds the next holder) and the
 * question is asked again there. A holder that stopped answering (frozen in
 * the background) is not retried: the error says which tab to wake.
 */

import type { RemoteModel } from "../../browser-ai/model-manager";
import { isRetryableSharedError } from "../../browser-ai/shared-models/protocol";
import type { CompletionOptions, LLMBackend, LLMBackendId } from "./types";

/** Options objects of a retried completion: a second loss is an error, not another hop. */
const retried = new WeakSet<object>();

export interface SharedBackendOptions {
	/** The build's backend in the holder ("wllama", "webllm"), so engine logic keyed on it stays right. */
	name: LLMBackendId;
	remote: RemoteModel;
	/** "Qwen 3.5 4B", for the notice. */
	label: string;
	/** Ask again once re-routed: through whatever now serves this realm (the engine, the picture model). */
	retry: (prompt: string, options: CompletionOptions) => Promise<string>;
}

export class SharedModelBackend implements LLMBackend {
	/** Marks the proxy for the engine (it skips its local self-healing for it). */
	readonly shared = true;
	readonly name: LLMBackendId;
	readonly notice: string | null;
	private readonly remote: RemoteModel;
	private readonly retryHere: SharedBackendOptions["retry"];

	constructor(opts: SharedBackendOptions) {
		this.name = opts.name;
		this.remote = opts.remote;
		this.retryHere = opts.retry;
		this.notice = `Using ${opts.label}, already loaded in ${opts.remote.where}.`;
	}

	async initialize(): Promise<void> {
		/* attached by the model manager; nothing loads here */
	}

	async complete(prompt: string, options: CompletionOptions = {}): Promise<string> {
		try {
			return await this.once(prompt, options);
		} catch (err) {
			if (!isRetryableSharedError(err) || options.signal?.aborted || retried.has(options)) throw err;
			await this.remote.reroute();
			const again: CompletionOptions = { ...options };
			retried.add(again);
			return this.retryHere(prompt, again);
		}
	}

	async isWebGPUAvailable(): Promise<boolean> {
		return typeof navigator !== "undefined" && "gpu" in navigator;
	}

	async dispose(): Promise<void> {
		/* the holder keeps its model; the manager closes this realm's lease there */
	}

	private async once(prompt: string, options: CompletionOptions): Promise<string> {
		// An AbortSignal cannot cross to another tab: it becomes the call's cancel.
		// A function cannot cross to another tab.
		const { signal, images, onDelta: _onDelta, onWork: _onWork, onReload: _onReload, onTimings: _onTimings, ...rest } = options;
		const out = await this.remote.call(
			"complete",
			{ prompt, options: rest, images: images ?? null },
			{ signal, priority: "interactive", reason: "completion" },
		);
		if (typeof out !== "string") throw new Error("The model in the other tab returned no text.");
		return out;
	}
}

/** True for the proxy, so callers can tell a shared copy from a local one. */
export function isSharedBackend(b: LLMBackend | null | undefined): b is SharedModelBackend {
	return !!b && (b as { shared?: unknown }).shared === true;
}
