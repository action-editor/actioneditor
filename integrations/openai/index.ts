/**
 * OpenAI models through a person's own key: the models the key can use, and one answer.
 * Plain `fetch` against the Responses API; see README.md for the request shapes and where
 * they come from. Core reaches this through `lib/llm/own-keys/providers.ts`.
 *
 * The server calls it for a key kept on an account, and a tab calls it for a key kept on the
 * device. The requests are the same: the API answers any origin and allows these two headers.
 */

import {
	clampMaxTokens,
	clampTemperature,
	completeWithFallbacks,
	count,
	isStrictSchema,
	type OwnKeyCompletion,
	type OwnKeyProvider,
	OwnKeyProviderError,
	providerRequest,
	REASONING_HEADROOM_TOKENS,
	type VendorError,
} from "@/lib/llm/own-keys/provider";
import type { OwnKeyModel, OwnKeyRequest } from "@/lib/llm/own-keys/uses";

const LABEL = "OpenAI";
const API = "https://api.openai.com/v1";

function headers(key: string): Record<string, string> {
	return { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
}

/** `{ "error": { "message", "type", "param", "code" } }` */
function readError(body: unknown): VendorError {
	const error = (body as { error?: { message?: unknown; param?: unknown; code?: unknown } } | null)?.error;
	return { message: error?.message, param: error?.param, code: error?.code };
}

/**
 * The models list has ids and dates but nothing that says what a model does, so text chat
 * models are picked by id: the gpt-, o<digit> and chatgpt- families, less everything that
 * makes or hears something other than text, and less the families that have been retired.
 */
const NOT_CHAT =
	/embedding|whisper|tts|audio|realtime|transcribe|translate|image|dall-e|sora|moderation|search|computer-use|deep-research|instruct|live|cyber|codex|babbage|davinci/;

export function isOpenAiChatModel(id: string): boolean {
	if (!/^(gpt-|o\d|chatgpt-)/.test(id)) return false;
	if (NOT_CHAT.test(id)) return false;
	// gpt-3.5 and the first gpt-4 (gpt-4, gpt-4-turbo, gpt-4-0613); gpt-4.1 and gpt-4o stay.
	if (/^gpt-3\.5/.test(id) || /^gpt-4(-|$)/.test(id)) return false;
	return true;
}

type ModelRow = { id?: unknown; created?: unknown };

async function listModels(key: string, signal?: AbortSignal): Promise<OwnKeyModel[]> {
	const body = (await providerRequest({
		label: LABEL,
		key,
		url: `${API}/models`,
		init: { method: "GET", headers: headers(key) },
		signal,
		readError,
	})) as { data?: ModelRow[] };
	const rows = (Array.isArray(body.data) ? body.data : [])
		.filter((row): row is { id: string; created?: unknown } => typeof row.id === "string" && isOpenAiChatModel(row.id))
		.map((row) => ({ id: row.id, created: typeof row.created === "number" ? row.created : 0 }));
	const ids = new Set(rows.map((row) => row.id));
	return (
		rows
			// A dated snapshot ("gpt-x-2026-01-15") is left out when the plain name is offered too.
			.filter((row) => {
				const dated = row.id.match(/^(.*)-\d{4}-\d{2}-\d{2}$/);
				return !dated || !ids.has(dated[1]);
			})
			.sort((a, b) => b.created - a.created || a.id.localeCompare(b.id))
			.map((row) => ({ id: row.id, label: row.id }))
	);
}

type ResponseBody = {
	status?: unknown;
	incomplete_details?: { reason?: unknown } | null;
	output?: { type?: unknown; content?: { type?: unknown; text?: unknown; refusal?: unknown }[] }[];
	usage?: { input_tokens?: unknown; output_tokens?: unknown };
};

async function complete(key: string, model: string, request: OwnKeyRequest, signal?: AbortSignal): Promise<OwnKeyCompletion> {
	const maxTokens = clampMaxTokens(request.maxTokens);
	const temperature = clampTemperature(request.temperature);
	const body = await completeWithFallbacks(
		`openai:${model}`,
		{ schema: Boolean(request.schema), temperature: temperature !== undefined, reasoning: true },
		async (use) => {
			const payload: Record<string, unknown> = { model, input: request.prompt, store: false };
			if (request.systemPrompt) payload.instructions = request.systemPrompt;
			if (use.reasoning) {
				// A reasoning model: "low" is the lowest effort every current model accepts. Reasoning tokens
				// count against max_output_tokens, so room is added for them. These models refuse temperature.
				payload.reasoning = { effort: "low" };
				payload.max_output_tokens = maxTokens + REASONING_HEADROOM_TOKENS;
			} else {
				// The model refused the reasoning setting, so it does not reason and takes a temperature.
				payload.max_output_tokens = maxTokens;
				if (use.temperature) payload.temperature = temperature;
			}
			if (use.schema && request.schema) {
				payload.text = {
					format: {
						type: "json_schema",
						name: "answer",
						schema: request.schema,
						// Strict mode needs every object closed and every property required; our schemas
						// often are not, and are then sent as guidance the model follows without enforcement.
						strict: isStrictSchema(request.schema),
					},
				};
			}
			return (await providerRequest({
				label: LABEL,
				key,
				url: `${API}/responses`,
				init: { method: "POST", headers: headers(key), body: JSON.stringify(payload) },
				signal,
				readError,
			})) as ResponseBody;
		},
	);
	let text = "";
	let refusal = "";
	// The raw response has no `output_text`; that is an SDK convenience. Text is in the message items.
	for (const item of Array.isArray(body.output) ? body.output : []) {
		if (item.type !== "message" || !Array.isArray(item.content)) continue;
		for (const part of item.content) {
			if (part.type === "output_text" && typeof part.text === "string") text += part.text;
			else if (part.type === "refusal" && typeof part.refusal === "string") refusal = part.refusal;
		}
	}
	const wrote = count(body.usage?.output_tokens);
	if (!text.trim()) {
		if (refusal) throw new OwnKeyProviderError("bad_request", `${LABEL} declined this request.`, 200, null, wrote);
		if (body.status === "incomplete" && body.incomplete_details?.reason === "max_output_tokens") {
			throw new OwnKeyProviderError("bad_request", `${LABEL} ran out of room before answering. Try a shorter request.`, 200, null, wrote);
		}
		throw new OwnKeyProviderError("unavailable", `${LABEL} sent an empty answer.`, 200, null, wrote);
	}
	return { text, inputTokens: count(body.usage?.input_tokens), outputTokens: wrote, ...(body.status === "incomplete" ? { cut: true } : {}) };
}

export const openaiProvider: OwnKeyProvider = {
	id: "openai",
	label: "OpenAI",
	keyUrl: "https://platform.openai.com/api-keys",
	looksLikeKey: (key) => /^sk-[A-Za-z0-9_-]{16,}$/.test(key) && !key.startsWith("sk-ant-"),
	listModels,
	complete,
};
