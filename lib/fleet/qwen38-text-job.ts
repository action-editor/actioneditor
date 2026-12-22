import "@/lib/llm/complete-slot-node";
import { answerKeyHash } from "@/lib/fleet/text-llm-answers";
import { DIRECTOR_ASK_TOOL } from "@/lib/fleet/features";
import {
	isLlmPause,
	LlmPause,
	completeWithSlot,
	runWithLlmComplete,
	type LlmCompleteOpts,
} from "@/lib/llm/complete-slot";

/** Qwen 3.8 context on the language box. Same floor the quote clip prompts require. */
const QWEN38_CONTEXT = 4096;

export type Qwen38Completion = {
	prompt: string;
	systemPrompt?: string | null;
	maxTokens?: number | null;
	temperature?: number | null;
	thinking?: boolean | null;
	schema?: Record<string, unknown> | null;
	text: string;
};

export type Qwen38Step =
	| {
			done: false;
			prompt: string;
			systemPrompt?: string;
			maxTokens?: number;
			temperature?: number;
			thinking?: boolean;
			/** JSON Schema the box passes to llama-server as `response_format`. */
			schema?: Record<string, unknown>;
			/** The answer's key (text-llm-answers.ts): the box posts it back with the text. */
			promptKey: string;
	  }
	| { done: true; result: Record<string, unknown> };

/**
 * One step of a director question, the only job still stepped here: clip ideas
 * and social copy run whole in a browser page (lib/clip/ideas-run.ts,
 * lib/social/social-job-data.ts). Cached answers are replayed. The first
 * missing prompt is returned so the language box can call llama-server on
 * localhost and come back.
 */
export async function stepQwen38TextJob(input: {
	tool: string;
	args: Record<string, unknown>;
	userId: string;
	completions: Qwen38Completion[];
	/** Answers the server kept for this job, by answerKeyHash. */
	answers?: ReadonlyMap<string, string>;
}): Promise<Qwen38Step> {
	if (input.tool !== DIRECTOR_ASK_TOOL) {
		throw new Error(`Not a Qwen 3.8 text job: ${input.tool}`);
	}
	// One map by key hash: stored answers, then any the box posted whole
	// (a box on an older pack, or answers saved in args at a yield).
	const done = new Map<string, string>(input.answers ?? []);
	const seeded = Array.isArray(input.args.__qwenCompletions)
		? (input.args.__qwenCompletions as Qwen38Completion[])
		: [];
	for (const row of [...seeded, ...input.completions]) {
		if (!row || typeof row.prompt !== "string") continue;
		done.set(
			answerKeyHash(row.prompt, {
				systemPrompt: row.systemPrompt ?? undefined,
				maxTokens: row.maxTokens ?? undefined,
				temperature: row.temperature ?? undefined,
				thinking: row.thinking === true,
				schema: row.schema ?? undefined,
			}),
			String(row.text ?? ""),
		);
	}
	const complete = async (prompt: string, opts?: LlmCompleteOpts) => {
		const key = answerKeyHash(prompt, opts);
		const hit = done.get(key);
		if (hit !== undefined) return hit;
		throw new LlmPause({
			prompt,
			systemPrompt: opts?.systemPrompt,
			maxTokens: opts?.maxTokens,
			temperature: opts?.temperature,
			thinking: opts?.thinking === true,
			schema: opts?.schema,
		});
	};
	try {
		const result = await runWithLlmComplete(complete, QWEN38_CONTEXT, () => runDirectorAsk(input.args));
		return { done: true, result };
	} catch (err) {
		if (!isLlmPause(err)) throw err;
		return {
			done: false,
			promptKey: answerKeyHash(err.prompt, {
				systemPrompt: err.systemPrompt,
				maxTokens: err.maxTokens,
				temperature: err.temperature,
				thinking: err.thinking === true,
				schema: err.schema,
			}),
			prompt: err.prompt,
			systemPrompt: err.systemPrompt,
			maxTokens: err.maxTokens,
			temperature: err.temperature,
			thinking: err.thinking === true,
			...(err.schema ? { schema: err.schema } : {}),
		};
	}
}

/** One chat question. The worker calls llama-server, then the next user's question. */
async function runDirectorAsk(args: Record<string, unknown>): Promise<Record<string, unknown>> {
	const prompt = String(args.prompt ?? "").trim();
	if (!prompt) throw new Error("prompt is required");
	const systemPrompt = typeof args.systemPrompt === "string" ? args.systemPrompt : undefined;
	const maxTokens = typeof args.maxTokens === "number" ? args.maxTokens : 480;
	const temperature = typeof args.temperature === "number" ? args.temperature : 0.4;
	const thinking = args.thinking === true;
	const schema =
		args.schema && typeof args.schema === "object" && !Array.isArray(args.schema)
			? (args.schema as Record<string, unknown>)
			: undefined;
	const ask = (useThinking: boolean) =>
		completeWithSlot(
			async () => {
				throw new Error("director_ask runs on the language box");
			},
			prompt,
			{ systemPrompt, maxTokens, temperature, thinking: useThinking, schema },
		);
	// A thinking reply that never leaves the trace is empty after the worker
	// strips it. Ask once more with thinking off so the design still comes back.
	let text = await ask(thinking);
	if (thinking && !text.trim()) text = await ask(false);
	if (!text.trim()) throw new Error("Built In AI returned an empty answer. Try again.");
	return { ok: true, text };
}
