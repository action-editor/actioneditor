/** One llama-server call. The browser engine and the 27B box share this shape. */
export type LlmCompleteOpts = {
	maxTokens?: number;
	temperature?: number;
	systemPrompt?: string;
	/** Qwen 3.8 design pass. Every other call leaves this unset. */
	thinking?: boolean;
	/** JSON Schema the answer must satisfy (llama-server `response_format`). */
	schema?: Record<string, unknown>;
};

export type LlmCompleteFn = (
	prompt: string,
	opts?: LlmCompleteOpts,
) => Promise<string>;

/**
 * Thrown when a replayed text job needs the next llama-server answer.
 * Callers that catch model failures must rethrow this so a missing answer
 * is not stored as an empty title.
 */
export class LlmPause extends Error {
	readonly prompt: string;
	readonly systemPrompt?: string;
	readonly maxTokens?: number;
	readonly temperature?: number;
	readonly thinking?: boolean;
	readonly schema?: Record<string, unknown>;

	constructor(spec: {
		prompt: string;
		systemPrompt?: string;
		maxTokens?: number;
		temperature?: number;
		thinking?: boolean;
		schema?: Record<string, unknown>;
	}) {
		super("llm-pause");
		this.name = "LlmPause";
		this.prompt = spec.prompt;
		this.systemPrompt = spec.systemPrompt;
		this.maxTokens = spec.maxTokens;
		this.temperature = spec.temperature;
		this.thinking = spec.thinking;
		this.schema = spec.schema;
	}
}

export function isLlmPause(err: unknown): err is LlmPause {
	return err instanceof LlmPause || (err instanceof Error && err.name === "LlmPause");
}

export type LlmSlot = {
	complete: LlmCompleteFn;
	contextSize: number;
	/** The model answering, when it is not the language box's: the model of the account's own AI key. */
	answeredBy?: string;
};

/**
 * The browser module must not import `node:async_hooks`. The language-box
 * route installs an AsyncLocalStorage store from `llm-complete-slot-node`.
 * This fallback only covers a single in-flight run.
 */
export type LlmSlotStore = {
	getStore(): LlmSlot | undefined;
	run<T>(value: LlmSlot, fn: () => Promise<T>): Promise<T>;
};

let fallbackCurrent: LlmSlot | undefined;

const fallbackStore: LlmSlotStore = {
	getStore: () => fallbackCurrent,
	run(value, fn) {
		const previous = fallbackCurrent;
		fallbackCurrent = value;
		return fn().finally(() => {
			fallbackCurrent = previous;
		});
	},
};

let store: LlmSlotStore = fallbackStore;

export function installLlmSlotStore(next: LlmSlotStore): void {
	store = next;
}

export function llmSlotActive(): boolean {
	return store.getStore() != null;
}

export function llmContextSize(): number | null {
	return store.getStore()?.contextSize ?? null;
}

/** The model named by the slot (`answeredBy`), or null: no slot, or the language box's own model. */
export function llmSlotAnsweredBy(): string | null {
	return store.getStore()?.answeredBy ?? null;
}

/**
 * Run clip-idea and social-copy prompts against llama-server instead of WebLLM.
 * `answeredBy` names the model when the account's own AI key answers instead.
 */
export function runWithLlmComplete<T>(
	complete: LlmCompleteFn,
	contextSize: number,
	fn: () => Promise<T>,
	answeredBy?: string,
): Promise<T> {
	return store.run({ complete, contextSize, ...(answeredBy ? { answeredBy } : {}) }, fn);
}

export async function completeWithSlot(
	fallback: LlmCompleteFn,
	prompt: string,
	opts?: LlmCompleteOpts,
): Promise<string> {
	const active = store.getStore();
	if (active) return active.complete(prompt, opts);
	return fallback(prompt, opts);
}

/** Stable identity for one prompt so a replay can return the answer already gathered. */
export function llmCallKey(prompt: string, opts?: LlmCompleteOpts): string {
	return JSON.stringify({
		prompt,
		systemPrompt: opts?.systemPrompt ?? null,
		maxTokens: opts?.maxTokens ?? null,
		temperature: opts?.temperature ?? null,
		thinking: opts?.thinking === true,
		schema: opts?.schema ?? null,
	});
}
