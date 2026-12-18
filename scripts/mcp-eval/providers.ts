/**
 * scripts/mcp-eval/providers.ts — Model providers for the MCP eval harness,
 * over plain `fetch` (no SDK is installed in this repo). `fetchImpl` and
 * `sleep` are injectable so test/mcp-eval.test.ts runs them offline.
 *
 *   anthropic — Messages API, anthropic-version 2026-10-21. No temperature
 *               (a 400 on that version), tool_choice auto, thinking left at
 *               the model default and its blocks sent back untouched. The
 *               system block (and so the tool list ahead of it) and the newest
 *               user turn carry cache breakpoints. No server-side fallback
 *               models: a fallback would swap the model under test.
 *   openai    — any OpenAI-compatible /chat/completions endpoint (the Qwen box
 *               behind worker_llm, vLLM, llama.cpp). Arguments arrive as a
 *               JSON string; <think> blocks are stripped from the reply.
 */

import type {
	ModelCall,
	ModelTurn,
	Provider,
	ProviderSession,
	SessionInit,
	ToolResultMessage,
	Usage,
} from "./harness";

export const ANTHROPIC_VERSION = "2026-10-21";
const RETRY_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

export interface HttpOptions {
	fetchImpl?: typeof fetch;
	/** Per request, ms (default 600 s, the non-streaming ceiling). A timed-out request is not resent. */
	timeoutMs?: number;
	/** Retries on 408/409/429/5xx/529 and network errors, not on a timeout (default 4). */
	retries?: number;
	sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const backoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** attempt) + Math.floor(Math.random() * 250);

function errorMessage(text: string): string {
	try {
		const j = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
		if (typeof j.error === "string") return j.error;
		return j.error?.message ?? j.message ?? text.slice(0, 300);
	} catch {
		return text.slice(0, 300);
	}
}

export async function postJson(
	url: string,
	headers: Record<string, string>,
	body: unknown,
	opts: HttpOptions,
	label: string,
): Promise<unknown> {
	const fetchImpl = opts.fetchImpl ?? fetch;
	const retries = opts.retries ?? 4;
	const sleep = opts.sleep ?? defaultSleep;
	const timeoutMs = opts.timeoutMs ?? 600_000;
	let lastError = `${label}: no response`;
	for (let attempt = 0; attempt <= retries; attempt++) {
		let res: Response;
		try {
			res = await fetchImpl(url, {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (err) {
			// A timed-out request may still be generating (and billing) server side: never resend it.
			if (err instanceof Error && err.name === "TimeoutError")
				throw new Error(`${label}: no response after ${Math.round(timeoutMs / 1000)} s (raise --timeout-ms); not retried`);
			lastError = `${label} request failed: ${err instanceof Error ? err.message : String(err)}`;
			if (attempt < retries) {
				await sleep(backoff(attempt));
				continue;
			}
			throw new Error(lastError);
		}
		if (res.ok) return await res.json();
		const text = await res.text().catch(() => "");
		lastError = `${label} ${res.status}: ${errorMessage(text)}`;
		if (RETRY_STATUS.has(res.status) && attempt < retries) {
			const after = Number(res.headers.get("retry-after"));
			await sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 60_000) : backoff(attempt));
			continue;
		}
		throw new Error(lastError);
	}
	throw new Error(lastError);
}

// ─── Anthropic ───────────────────────────────────────────────────────────────

export interface AnthropicOptions extends HttpOptions {
	apiKey: string;
	model: string;
	baseUrl?: string;
	/** Default 16000. */
	maxTokens?: number;
	/** output_config.effort: low | medium | high | xhigh | max. Omitted: the model default. */
	effort?: string;
	/** Prompt caching breakpoints (default on). */
	cache?: boolean;
	version?: string;
}

type Block = Record<string, unknown> & { type: string };
interface AnthropicMessage {
	role: "user" | "assistant";
	content: Block[];
}
interface AnthropicResponse {
	content?: Block[];
	stop_reason?: string;
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_read_input_tokens?: number;
		cache_creation_input_tokens?: number;
	};
}

const EPHEMERAL = { type: "ephemeral" } as const;

/** A copy of the messages with a cache breakpoint on the newest block. */
function withTailBreakpoint(messages: AnthropicMessage[]): AnthropicMessage[] {
	const out = messages.map((m) => ({ ...m, content: m.content.map((b) => ({ ...b })) }));
	const last = out[out.length - 1];
	if (last?.content.length) {
		const i = last.content.length - 1;
		last.content[i] = { ...last.content[i], cache_control: EPHEMERAL };
	}
	return out;
}

export function anthropicProvider(o: AnthropicOptions): Provider {
	const base = (o.baseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
	const maxTokens = o.maxTokens ?? 16000;
	const cache = o.cache !== false;
	return {
		name: "anthropic",
		model: o.model,
		open(init: SessionInit): ProviderSession {
			const tools = init.tools.map((t) => ({
				name: t.name,
				description: t.description,
				input_schema: t.inputSchema,
			}));
			const messages: AnthropicMessage[] = [{ role: "user", content: [{ type: "text", text: init.user }] }];
			return {
				async next(): Promise<ModelTurn> {
					const body: Record<string, unknown> = {
						model: o.model,
						max_tokens: maxTokens,
						system: [{ type: "text", text: init.system, ...(cache ? { cache_control: EPHEMERAL } : {}) }],
						tools,
						tool_choice: { type: "auto" },
						messages: cache ? withTailBreakpoint(messages) : messages,
						...(o.effort ? { output_config: { effort: o.effort } } : {}),
					};
					const json = (await postJson(
						`${base}/v1/messages`,
						{ "x-api-key": o.apiKey, "anthropic-version": o.version ?? ANTHROPIC_VERSION },
						body,
						o,
						"anthropic",
					)) as AnthropicResponse;
					const content = Array.isArray(json.content) ? json.content : [];
					// Sent back whole: thinking blocks must reach the next turn unchanged.
					messages.push({ role: "assistant", content });
					const text = content
						.filter((b) => b.type === "text")
						.map((b) => String(b.text ?? ""))
						.join("\n")
						.trim();
					const calls: ModelCall[] = content
						.filter((b) => b.type === "tool_use")
						.map((b) => ({ id: String(b.id), name: String(b.name), args: b.input ?? {} }));
					const u = json.usage ?? {};
					const usage: Usage = {
						input: u.input_tokens ?? 0,
						output: u.output_tokens ?? 0,
						cacheRead: u.cache_read_input_tokens ?? 0,
						cacheWrite: u.cache_creation_input_tokens ?? 0,
					};
					const stop = json.stop_reason;
					// An empty end_turn ends the turn, as it does in a client; the judge grades it.
					const error =
						stop === "max_tokens"
							? `stopped at max_tokens (${maxTokens})`
							: stop === "refusal"
								? "the model refused"
								: stop === "model_context_window_exceeded"
									? "the conversation outgrew the context window"
									: !content.length && stop !== "end_turn"
										? `empty response (stop_reason ${stop ?? "missing"})`
										: undefined;
					return { text, calls, usage, stopReason: stop, ...(error ? { error } : {}) };
				},
				addToolResults(results: ToolResultMessage[]) {
					messages.push({
						role: "user",
						content: results.map((r) => ({
							type: "tool_result",
							tool_use_id: r.callId,
							content: r.text.map((text) => ({ type: "text", text })),
							...(r.isError ? { is_error: true } : {}),
						})),
					});
				},
				addUserMessage(text: string) {
					messages.push({ role: "user", content: [{ type: "text", text }] });
				},
			};
		},
	};
}

// ─── OpenAI-compatible ───────────────────────────────────────────────────────

export interface OpenAICompatOptions extends HttpOptions {
	/** Base URL including /v1, e.g. http://host:8000/v1. */
	baseUrl: string;
	apiKey?: string;
	model: string;
	/** Default 8192. */
	maxTokens?: number;
	/** Only sent when set. */
	temperature?: number;
	/** Merged into the request body, e.g. {"chat_template_kwargs":{"enable_thinking":false}}. */
	extraBody?: Record<string, unknown>;
}

interface ChatToolCall {
	id?: string;
	type?: string;
	function?: { name?: string; arguments?: unknown };
}
interface ChatResponse {
	choices?: Array<{
		message?: { content?: string | null; tool_calls?: ChatToolCall[] };
		finish_reason?: string;
	}>;
	usage?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		prompt_tokens_details?: { cached_tokens?: number };
	};
}

/** Drop Qwen-style reasoning: whole <think> blocks, or a leading one whose opening tag sat in the template. */
export function stripThink(s: string): string {
	return s
		.replace(/<think>[\s\S]*?<\/think>/g, "")
		.replace(/^[\s\S]*?<\/think>/, "")
		.trim();
}

export function parseArguments(raw: unknown): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
	if (raw === undefined || raw === null || raw === "") return { ok: true, value: {} };
	if (typeof raw === "object")
		return Array.isArray(raw)
			? { ok: false, error: "arguments are an array" }
			: { ok: true, value: raw as Record<string, unknown> };
	try {
		const v = JSON.parse(String(raw)) as unknown;
		return v && typeof v === "object" && !Array.isArray(v)
			? { ok: true, value: v as Record<string, unknown> }
			: { ok: false, error: "arguments are not a JSON object" };
	} catch (err) {
		return { ok: false, error: err instanceof Error ? err.message : String(err) };
	}
}

export function openaiCompatProvider(o: OpenAICompatOptions): Provider {
	const base = o.baseUrl.replace(/\/+$/, "");
	const maxTokens = o.maxTokens ?? 8192;
	return {
		name: "openai",
		model: o.model,
		open(init: SessionInit): ProviderSession {
			const tools = init.tools.map((t) => ({
				type: "function",
				function: { name: t.name, description: t.description, parameters: t.inputSchema },
			}));
			const messages: Array<Record<string, unknown>> = [
				{ role: "system", content: init.system },
				{ role: "user", content: init.user },
			];
			let turn = 0;
			return {
				async next(): Promise<ModelTurn> {
					turn++;
					const body: Record<string, unknown> = {
						model: o.model,
						messages,
						tools,
						tool_choice: "auto",
						max_tokens: maxTokens,
						...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
						...(o.extraBody ?? {}),
					};
					const json = (await postJson(
						`${base}/chat/completions`,
						o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {},
						body,
						o,
						"openai",
					)) as ChatResponse;
					const choice = json.choices?.[0];
					const content = typeof choice?.message?.content === "string" ? choice.message.content : "";
					const text = stripThink(content);
					const raw = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
					const calls: ModelCall[] = raw.map((tc, i) => {
						const parsed = parseArguments(tc.function?.arguments);
						return {
							id: tc.id || `call_${turn}_${i}`,
							name: tc.function?.name ?? "",
							...(parsed.ok ? { args: parsed.value } : { args: tc.function?.arguments, argsError: parsed.error }),
						};
					});
					messages.push({
						role: "assistant",
						content: text || (calls.length ? null : ""),
						...(calls.length
							? {
									tool_calls: calls.map((c, i) => ({
										id: c.id,
										type: "function",
										function: {
											name: c.name,
											arguments:
												typeof raw[i].function?.arguments === "string"
													? raw[i].function?.arguments
													: JSON.stringify(raw[i].function?.arguments ?? {}),
										},
									})),
								}
							: {}),
					});
					const u = json.usage ?? {};
					const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
					const usage: Usage = {
						input: Math.max(0, (u.prompt_tokens ?? 0) - cached),
						output: u.completion_tokens ?? 0,
						cacheRead: cached,
						cacheWrite: 0,
					};
					const finish = choice?.finish_reason;
					const error = !choice
						? "no choices in the response"
						: finish === "length"
							? `stopped at max_tokens (${maxTokens})`
							: !calls.length && content.includes("<tool_call>")
								? "the server returned tool calls as text; enable its tool-call parser (vLLM: --enable-auto-tool-choice --tool-call-parser hermes)"
								: undefined;
					return { text, calls, usage, stopReason: finish, ...(error ? { error } : {}) };
				},
				addToolResults(results: ToolResultMessage[]) {
					for (const r of results)
						messages.push({ role: "tool", tool_call_id: r.callId, content: r.text.join("\n\n") });
				},
				addUserMessage(text: string) {
					messages.push({ role: "user", content: text });
				},
			};
		},
	};
}
