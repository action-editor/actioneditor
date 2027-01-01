/**
 * One schema-constrained completion, on whichever tier is answering.
 *
 * The decoder enforces the JSON Schema (llama-server on the box, llama.cpp
 * inside wllama, WebLLM's grammar engine), `parseLooseJson` strips a stray
 * code fence or think block, and `validate` turns the JSON into the caller's
 * type or throws a short reason. A failure gets one retry with that reason in
 * the prompt, the way the editor interpreter retries op lines. Deterministic
 * callers then fall back on their own (a heuristic deck, a regex intent).
 *
 * This module imports nothing from the director runtime, so the writer and
 * the clip board can use it without a cycle. The runtime passes its
 * `completeDirectorPrompt` in as `complete`.
 */

export interface StructuredCompleteOpts {
	prompt: string;
	systemPrompt?: string;
	maxTokens?: number;
	temperature?: number;
	thinking?: boolean;
	/** JSON Schema for the reply. Keep one frozen object per call site. */
	schema?: Record<string, unknown>;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}

export type StructuredCompleteFn = (opts: StructuredCompleteOpts) => Promise<string>;

export interface StructuredOpts<T> extends StructuredCompleteOpts {
	schema: Record<string, unknown>;
	/** Turn the parsed JSON into T, or throw an Error whose message says what was wrong. */
	validate: (raw: unknown) => T;
	/** Extra attempts after the first. Default 1. */
	retries?: number;
}

export class StructuredOutputError extends Error {
	readonly raw: string;
	constructor(message: string, raw: string) {
		super(message);
		this.name = "StructuredOutputError";
		this.raw = raw;
	}
}

/** A reply without its think block and code fence. */
const replyBody = (text: string) =>
	text
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/```(?:json)?/gi, "")
		.trim();

/** The characters from `start` on that are not inside a string, each with its place. */
function* outsideStrings(body: string, start: number): Generator<[number, string]> {
	let inString = false;
	let escaped = false;
	for (let i = start; i < body.length; i++) {
		const ch = body[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else yield [i, ch];
	}
}

/** First JSON object or array in a reply. Fences, prose, think blocks, and trailing commas are tolerated. */
export function parseLooseJson(text: string): unknown {
	const body = replyBody(text);
	const starts = [body.indexOf("{"), body.indexOf("[")].filter((i) => i >= 0);
	if (starts.length === 0) return null;
	const start = Math.min(...starts);
	const open = body[start];
	const close = open === "{" ? "}" : "]";
	let depth = 0;
	for (const [i, ch] of outsideStrings(body, start)) {
		if (ch === open) depth++;
		else if (ch === close) {
			depth--;
			if (depth === 0) {
				const raw = body.slice(start, i + 1).replace(/,\s*([}\]])/g, "$1");
				try {
					return JSON.parse(raw);
				} catch {
					return null;
				}
			}
		}
	}
	return null;
}

/**
 * The fields an object had in full when the answer was cut off at its length, or null: a small model can write
 * on in one field until then. The one it was in is left out.
 */
export function finishedFields(text: string): Record<string, unknown> | null {
	const body = replyBody(text);
	const start = body.indexOf("{");
	if (start < 0) return null;
	let depth = 0;
	let end = -1;
	for (const [i, ch] of outsideStrings(body, start)) {
		if (ch === "{" || ch === "[") depth++;
		else if (ch === "}" || ch === "]") depth--;
		else if (ch === "," && depth === 1) end = i;
		if (depth === 0) return null;
	}
	if (end < 0) return null;
	try {
		return JSON.parse(`${body.slice(start, end)}}`) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** The repair hint appended to the prompt on a retry. */
export function structuredRetryHint(reason: string): string {
	const why = reason.replace(/\s+/g, " ").trim().slice(0, 240);
	return `\n\nYour last reply was not usable: ${why}. Reply with JSON only, matching the schema exactly.`;
}

export async function completeStructuredWith<T>(
	complete: StructuredCompleteFn,
	opts: StructuredOpts<T>,
): Promise<T> {
	const retries = Math.max(0, opts.retries ?? 1);
	const { validate, retries: _retries, ...rest } = opts;
	let hint = "";
	let lastRaw = "";
	let lastReason = "";
	for (let attempt = 0; attempt <= retries; attempt++) {
		if (opts.signal?.aborted) throw new Error("Stopped");
		const raw = await complete({ ...rest, prompt: opts.prompt + hint });
		lastRaw = raw;
		const parsed = parseLooseJson(raw);
		if (parsed === null) {
			lastReason = "it was not JSON";
		} else {
			try {
				return validate(parsed);
			} catch (err) {
				lastReason = err instanceof Error ? err.message : String(err);
			}
		}
		hint = structuredRetryHint(lastReason);
	}
	throw new StructuredOutputError(lastReason || "no usable reply", lastRaw);
}
