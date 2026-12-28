/**
 * The model under test, loaded by the app's own wllama backend and worker, with
 * every question it is asked written down. The Director, the clip finder and
 * the social copy writer all ask through `engine.ask`.
 */

import { MODEL_CATALOG } from "@/lib/llm/backends/model-catalog";
import { WllamaBackend } from "@/lib/llm/backends/wllama-backend";

export interface ModelRow {
	id: string;
	label: string;
	maker: string;
	parameterCount: string;
	sizeGb: number;
	ggufUrl: string;
	inUse?: boolean;
}

export interface AskOpts {
	prompt: string;
	systemPrompt?: string;
	maxTokens?: number;
	temperature?: number;
	thinking?: boolean;
	schema?: Record<string, unknown>;
	signal?: AbortSignal;
}

export interface CallRecord {
	/** Which kind of question this was, read off its system prompt. */
	step: string;
	/** Milliseconds inside the worker: no time spent waiting behind another question. */
	ms: number;
	promptTokens: number | null;
	outTokens: number | null;
	/** Prompt tokens already held from the question before, so not read again. */
	cachedTokens: number | null;
	readPerSec: number | null;
	writePerSec: number | null;
	/** "length": the reply hit its token limit and was cut off. */
	finish: string | null;
	schema: boolean;
	/** The tab was in the background, which slows the browser down. */
	hidden: boolean;
	/** The engine's own memory after this answer. It holds 4,096 MB at most and never gets smaller. */
	heapMb: number | null;
	/** What the engine said of the prompts it keeps. */
	kept?: string[];
	/** The times the app loaded the model again for this question, and why. Not part of `ms`. */
	reloads?: Reload[];
	text: string;
	prompt?: string;
}

interface Reload {
	/** "nearly full": before the question, in the same worker. "broken": the engine failed under it, and the page started a new one. */
	was: string;
	ms: number;
}

/** What the served copy of public/wllama/llm-worker.js adds to each answer (server.mjs). */
interface WorkerMeta {
	usage: { prompt_tokens?: number; completion_tokens?: number } | null;
	timings: Record<string, number> | null;
	finish: string | null;
	ms: number;
	reloads?: Reload[];
	memory?: { heapMb: number; lines: string[] };
}

/** The engine broke under a question, and again when the app had loaded the model anew and asked once more. */
export interface Fault {
	message: string;
	/** Questions it had answered since the model was loaded. */
	answered: number;
	heapMb: number | null;
	lines: string[];
}

/** The engine is fine and says no: the question did not fit. */
const REFUSED = /exceed|context (?:size|length|window)|too (?:long|large)/i;

const STEPS: Array<[RegExp, string]> = [
	[/Choose the one tool/, "pick"],
	[/You fill in one tool's arguments/, "arguments"],
	[/telling the user what just happened/, "reply"],
	[/You sort a request/, "intent"],
	[/choosing short social clips/, "clip-pick"],
	[/judging one clip/, "clip-score"],
	[/STANDALONE/, "clip-standalone"],
	[/viral content editor/, "clip-hook"],
	[/splits long clips/, "clip-split"],
	[/edit a slideshow plan/, "deck-patch"],
];

function stepOf(system: string | undefined, prompt: string): string {
	const text = system ?? "";
	if (/You write social media fields/.test(text)) return HASHTAG_PROMPT.test(prompt) ? "social-tags" : "social-field";
	for (const [pattern, name] of STEPS) if (pattern.test(text)) return name;
	return text.replace(/\s+/g, " ").slice(0, 48) || "plain";
}

/** The app's question for the hashtags of a post (lib/social/meta-llm.ts). */
export const HASHTAG_PROMPT = /List \d+ hashtags for a/;

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Longer than any answer took in testing: past it the model is stuck. */
const ASK_LIMIT_MS = 10 * 60_000;

export class ModelStuckError extends Error {}

class Engine {
	model: ModelRow | null = null;
	/** Keep the whole prompt with each answer. Large; for reading what a model was given. */
	keepPrompts = false;
	private backend: WllamaBackend | null = null;
	private calls: CallRecord[] = [];
	/** What was asked, one for each of `calls`. */
	private asked: AskOpts[] = [];
	private lastMeta: WorkerMeta | null = null;
	private answered = 0;
	private contextSize = 0;
	/** One question at a time, as the worker has it, so `lastMeta` is of the question just answered. */
	private queue: Promise<unknown> = Promise.resolve();
	/** Set when the engine breaks, whoever asked: the clip finder and the copy writer swallow the error and fall back on rules. */
	fault: Fault | null = null;
	heapMb: number | null = null;
	/** The first raw answer of a load, so the report can say what the runtime returns. */
	notice: string | null = null;

	async load(model: ModelRow, contextSize: number, onProgress: (share: number, text: string) => void): Promise<void> {
		await this.unload();
		this.contextSize = contextSize;
		// A catalog row gives the model its window; a bare link would load with 4,096.
		const known = MODEL_CATALOG.find((entry) => entry.id === model.id);
		if (known) known.contextSize = contextSize;
		else {
			MODEL_CATALOG.push({
				id: model.id,
				label: model.label,
				backend: "wllama",
				sizeLabel: `~${model.sizeGb} GB`,
				parameterCount: model.parameterCount,
				contextSize,
				ggufUrl: model.ggufUrl,
				description: "Loaded by scripts/model-compare",
			});
		}
		await fetch(`/loading?model=${encodeURIComponent(model.id)}`);
		const backend = new WllamaBackend();
		await backend.initialize(model.id, onProgress);
		this.listen(backend);
		this.backend = backend;
		this.model = model;
		this.answered = 0;
		this.fault = null;
		this.heapMb = null;
		this.notice = backend.notice;
	}

	/** Hear what the worker adds to its answers. */
	private listen(backend: WllamaBackend): void {
		const worker = (backend as unknown as { worker: Worker | null }).worker;
		worker?.addEventListener("message", (event: MessageEvent) => {
			if (event.data?.type !== "result" && event.data?.type !== "error") return;
			this.lastMeta = (event.data.meta as WorkerMeta | undefined) ?? null;
			this.heapMb = this.lastMeta?.memory?.heapMb ?? this.heapMb;
		});
	}

	/** The same model on a new engine, which remembers none of the prompts it has read. */
	async loadAgain(): Promise<void> {
		if (this.model) await this.load(this.model, this.contextSize, () => {});
	}

	async unload(): Promise<void> {
		const backend = this.backend;
		this.backend = null;
		this.model = null;
		if (backend) await backend.dispose();
	}

	ask = (opts: AskOpts): Promise<string> => {
		const answer = this.queue.then(() => this.askNow(opts));
		this.queue = answer.catch(() => undefined);
		return answer;
	};

	private async askNow(opts: AskOpts): Promise<string> {
		const backend = this.backend;
		if (!backend) throw new Error("no model is loaded");
		const hiddenAtStart = document.visibilityState !== "visible";
		const started = performance.now();
		const reloads: Reload[] = [];
		let reloadAt = 0;
		let timer = 0;
		const stuck = new Promise<never>((_, reject) => {
			timer = window.setTimeout(() => reject(new ModelStuckError(`no answer in ${ASK_LIMIT_MS / 60_000} minutes`)), ASK_LIMIT_MS);
		});
		let text: string;
		try {
			text = await Promise.race([
				backend.complete(opts.prompt, {
					systemPrompt: opts.systemPrompt,
					maxTokens: opts.maxTokens,
					temperature: opts.temperature,
					schema: opts.schema,
					thinking: opts.thinking === true,
					onReload: (loading) => {
						if (loading) {
							reloadAt = performance.now();
							return;
						}
						reloads.push({ was: "broken", ms: Math.round(performance.now() - reloadAt) });
						this.listen(backend);
					},
				}),
				stuck,
			]);
			this.answered++;
		} catch (err) {
			const message = String((err as Error)?.message ?? err);
			if (!this.fault && !REFUSED.test(message)) this.fault = { message, answered: this.answered, heapMb: this.heapMb, lines: this.lastMeta?.memory?.lines ?? [] };
			throw err;
		} finally {
			window.clearTimeout(timer);
		}
		const meta = this.lastMeta;
		const timings = meta?.timings ?? {};
		reloads.push(...(meta?.reloads ?? []));
		this.asked.push(opts);
		this.calls.push({
			step: stepOf(opts.systemPrompt, opts.prompt),
			ms: Math.round(meta?.ms ?? performance.now() - started),
			promptTokens: num(meta?.usage?.prompt_tokens) ?? num(timings.prompt_n),
			outTokens: num(meta?.usage?.completion_tokens) ?? num(timings.predicted_n),
			cachedTokens: num(timings.cache_n),
			readPerSec: num(timings.prompt_per_second),
			writePerSec: num(timings.predicted_per_second),
			finish: meta?.finish ?? null,
			schema: Boolean(opts.schema),
			hidden: hiddenAtStart || document.visibilityState !== "visible",
			heapMb: meta?.memory?.heapMb ?? null,
			...(meta?.memory?.lines.length ? { kept: meta.memory.lines } : {}),
			...(reloads.length ? { reloads } : {}),
			text,
			...(this.keepPrompts ? { prompt: `${opts.systemPrompt ?? ""}\n\n${opts.prompt}` } : {}),
		});
		return text;
	}

	/** The last answer to one kind of question. */
	lastAnswer(step: string): string | null {
		return this.calls.findLast((call) => call.step === step)?.text ?? null;
	}

	/** The questions asked since the last call of this, and forget them. */
	takeCalls(): CallRecord[] {
		return this.takeAsked().map(({ call }) => call);
	}

	/** The same, with what it takes to ask each of them again. */
	takeAsked(): Array<{ call: CallRecord; opts: AskOpts }> {
		const out = this.calls.map((call, i) => ({ call, opts: this.asked[i] }));
		this.calls = [];
		this.asked = [];
		return out;
	}
}

export const engine = new Engine();
