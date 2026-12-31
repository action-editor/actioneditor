/**
 * Gemini through a person's own Gemini API key: the models the key can use, and one answer.
 * Plain `fetch` against the Gemini API's Interactions endpoint; see README.md for the request
 * shapes and where they come from. Core reaches this through `lib/llm/own-keys/providers.ts`.
 *
 * The server calls it for a key kept on an account, and a tab calls it for a key kept on the
 * device (`geminiProvider.inBrowser`). A tab's request leaves out the `Api-Revision` header:
 * the API's cross-origin rules refuse it, and the API has ignored it since 2026-06-08.
 */

import {
	clampMaxTokens,
	completeWithFallbacks,
	count,
	type OwnKeyCompletion,
	type OwnKeyProvider,
	OwnKeyProviderError,
	type OwnKeyProviderErrorKind,
	providerRequest,
	REASONING_HEADROOM_TOKENS,
	type VendorError,
} from "@/lib/llm/own-keys/provider";
import type { OwnKeyModel, OwnKeyRequest } from "@/lib/llm/own-keys/uses";

const LABEL = "Gemini";
const API = "https://generativelanguage.googleapis.com/v1beta";
/**
 * The revision that brought the `steps` answer. It is the only one since 2026-06-08, when the
 * older one was removed and the header stopped being read. The server still sends it. A browser
 * cannot: the preflight for a request that names this header is answered 403.
 */
const API_REVISION = "2026-05-20";

/** Who is calling: our server, or a person's tab with a key kept on their device. */
type Caller = "server" | "browser";

/** The key goes in a header, never in the URL, so it is not written to anyone's request log. */
function headers(key: string): Record<string, string> {
	return { "x-goog-api-key": key, "Content-Type": "application/json" };
}

type GoogleError = { code?: unknown; message?: unknown; status?: unknown; details?: { reason?: unknown }[] };

/** `{ "error": { "code", "message" } }`; the older methods add `status` and `details[].reason`. */
function readError(body: unknown): VendorError {
	const error = (body as { error?: GoogleError } | null)?.error;
	const reasons = Array.isArray(error?.details) ? error.details.map((d) => (typeof d?.reason === "string" ? d.reason : "")).join(" ") : "";
	return { message: error?.message, code: `${String(error?.code ?? "")} ${String(error?.status ?? "")} ${reasons}`.trim() };
}

/** The models list answers a bad key with 400 (reason API_KEY_INVALID), not 401. */
function classify(status: number, error: VendorError): OwnKeyProviderErrorKind | null {
	if (status !== 400) return null;
	const text = `${typeof error.code === "string" ? error.code : ""} ${typeof error.message === "string" ? error.message : ""}`;
	return /API_KEY_INVALID|api key not valid|api key expired|API_KEY_EXPIRED/i.test(text) ? "key_refused" : null;
}

/**
 * The list covers every kind of Gemini API model, so text chat models are picked by id: the
 * gemini- family, less the ones that make or hear something other than text.
 */
const NOT_CHAT =
	/image|banana|tts|live|audio|embedding|transcribe|translate|robotics|computer-use|omni|decision|learnlm|aqa|deep-research|antigravity/;

export function isGeminiChatModel(id: string): boolean {
	return id.startsWith("gemini-") && !NOT_CHAT.test(id);
}

/** "gemini-3.8-flash" → 3.8, so newer families come first. */
function family(id: string): number {
	const match = id.match(/^gemini-(\d+(?:\.\d+)?)/);
	return match ? Number(match[1]) : 0;
}

type ModelRow = { name?: unknown; displayName?: unknown; supportedGenerationMethods?: unknown };
type ModelPage = { models?: ModelRow[]; nextPageToken?: unknown };

async function listModels(key: string, signal?: AbortSignal): Promise<OwnKeyModel[]> {
	const found: OwnKeyModel[] = [];
	let token: string | null = null;
	for (let page = 0; page < 5; page++) {
		const url = `${API}/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
		const body = (await providerRequest({
			label: LABEL,
			key,
			url,
			init: { method: "GET", headers: headers(key) },
			signal,
			readError,
			classify,
		})) as ModelPage;
		for (const row of Array.isArray(body.models) ? body.models : []) {
			if (typeof row.name !== "string") continue;
			const id = row.name.replace(/^models\//, "");
			if (!isGeminiChatModel(id)) continue;
			// A model that lists its methods and has none for generating (embedding only) is not a chat model.
			const methods = Array.isArray(row.supportedGenerationMethods) ? row.supportedGenerationMethods : [];
			if (methods.length > 0 && !methods.some((m) => typeof m === "string" && /generate|interaction/i.test(m))) continue;
			found.push({ id, label: typeof row.displayName === "string" && row.displayName ? row.displayName : id });
		}
		if (typeof body.nextPageToken !== "string" || !body.nextPageToken) break;
		token = body.nextPageToken;
	}
	return found
		.map((model, at) => ({ model, at }))
		.sort((a, b) => family(b.model.id) - family(a.model.id) || a.at - b.at)
		.map((entry) => entry.model);
}

type Interaction = {
	status?: unknown;
	steps?: { type?: unknown; content?: { type?: unknown; text?: unknown }[] }[];
	usage?: { total_input_tokens?: unknown; total_output_tokens?: unknown; total_thought_tokens?: unknown };
};

async function complete(
	caller: Caller,
	key: string,
	model: string,
	request: OwnKeyRequest,
	signal?: AbortSignal,
): Promise<OwnKeyCompletion> {
	const maxTokens = clampMaxTokens(request.maxTokens);
	const body = await completeWithFallbacks(
		`gemini:${model}`,
		// No temperature: Gemini 3.6 and later ignore it and are documented to refuse it in a later release.
		{ schema: Boolean(request.schema), temperature: false, reasoning: true },
		async (use) => {
			const payload: Record<string, unknown> = {
				model: model.replace(/^models\//, ""),
				input: request.prompt,
				// Nothing is kept at Google for later retrieval.
				store: false,
				generation_config: {
					// Thought tokens count against max_output_tokens. "low" is the one level every current
					// model accepts, so it is asked for and room is added for it.
					max_output_tokens: maxTokens + (use.reasoning ? REASONING_HEADROOM_TOKENS : 0),
					...(use.reasoning ? { thinking_level: "low" } : {}),
				},
			};
			if (request.systemPrompt) payload.system_instruction = request.systemPrompt;
			if (use.schema && request.schema) {
				// Keywords the API does not enforce (minLength, uniqueItems, ...) are dropped there, not refused.
				payload.response_format = { type: "text", mime_type: "application/json", schema: request.schema };
			}
			return (await providerRequest({
				label: LABEL,
				key,
				url: `${API}/interactions`,
				init: {
					method: "POST",
					headers: { ...headers(key), ...(caller === "server" ? { "Api-Revision": API_REVISION } : {}) },
					body: JSON.stringify(payload),
				},
				signal,
				readError,
				classify,
			})) as Interaction;
		},
	);
	let text = "";
	for (const step of Array.isArray(body.steps) ? body.steps : []) {
		if (step.type !== "model_output" || !Array.isArray(step.content)) continue;
		for (const part of step.content) if (part.type === "text" && typeof part.text === "string") text += part.text;
	}
	// Thought tokens are billed as output.
	const wrote = count(body.usage?.total_output_tokens) + count(body.usage?.total_thought_tokens);
	if (!text.trim()) {
		if (body.status === "incomplete") {
			throw new OwnKeyProviderError("bad_request", `${LABEL} ran out of room before answering. Try a shorter request.`, 200, null, wrote);
		}
		if (body.status === "failed" || body.status === "cancelled") {
			throw new OwnKeyProviderError("unavailable", `${LABEL} did not finish this request.`, 200, null, wrote);
		}
		throw new OwnKeyProviderError("unavailable", `${LABEL} sent an empty answer.`, 200, null, wrote);
	}
	return { text, inputTokens: count(body.usage?.total_input_tokens), outputTokens: wrote, ...(body.status === "incomplete" ? { cut: true } : {}) };
}

function provider(caller: Caller): OwnKeyProvider {
	return {
		id: "gemini",
		label: "Gemini (Google)",
		keyUrl: "https://aistudio.google.com/apikey",
		// Google's key formats have changed over time; only the obviously wrong is turned away here.
		looksLikeKey: (key) => /^[A-Za-z0-9_.-]{20,200}$/.test(key),
		listModels,
		complete: (key, model, request, signal) => complete(caller, key, model, request, signal),
	};
}

export const geminiProvider: OwnKeyProvider = { ...provider("server"), inBrowser: provider("browser") };
