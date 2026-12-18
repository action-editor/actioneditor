/**
 * Claude through a person's own Anthropic key: the models the key can use, and one answer.
 * Plain `fetch` against the Messages API; see README.md for the request shapes and where
 * they come from. Core reaches this through `lib/llm/own-keys/providers.ts`.
 *
 * The server calls it for a key kept on an account, and a tab calls it for a key kept on the
 * device (`anthropicProvider.inBrowser`). The API takes a browser's request only with one more
 * header, which the server's requests never carry.
 */

import {
	adjustSchema,
	clampMaxTokens,
	completeWithFallbacks,
	count,
	type OwnKeyCompletion,
	type OwnKeyProvider,
	OwnKeyProviderError,
	providerRequest,
	REASONING_HEADROOM_TOKENS,
	type VendorError,
} from "@/lib/llm/own-keys/provider";
import type { OwnKeyModel, OwnKeyRequest } from "@/lib/llm/own-keys/uses";

const LABEL = "Claude";
const API = "https://api.anthropic.com";
/**
 * The current API version (api/versioning). On it a Messages request that carries `temperature`,
 * `top_p` or `top_k` is answered 400 on every model, so none is sent.
 */
const API_VERSION = "2026-10-21";

/**
 * A request a browser sends is cross-origin, and the API answers one only when it carries this
 * header (manage-claude/authentication, "Requests sent from a browser"). It says the person
 * chose to use their own key from their own browser, which is what a device key is.
 *
 * An organization with zero data retention, or a workspace with its own encryption key, takes no
 * browser request even so: the API answers 401 ("CORS requests are not allowed for this
 * Organization") though the key is good. That reads as a refused key here, with the API's line;
 * the same key works when it is kept on an account.
 */
const BROWSER_HEADER = "anthropic-dangerous-direct-browser-access";

/** Who is calling: our server, or a person's tab with a key kept on their device. */
type Caller = "server" | "browser";

function headers(key: string, caller: Caller): Record<string, string> {
	return {
		"x-api-key": key,
		"anthropic-version": API_VERSION,
		"content-type": "application/json",
		...(caller === "browser" ? { [BROWSER_HEADER]: "true" } : {}),
	};
}

/** `{ "type": "error", "error": { "type", "message" } }` */
function readError(body: unknown): VendorError {
	const error = (body as { error?: { type?: unknown; message?: unknown } } | null)?.error;
	return { message: error?.message, code: error?.type };
}

/**
 * What structured outputs refuse in a schema (build-with-claude/structured-outputs, "JSON Schema
 * limitations"): numeric and string constraints, array constraints beyond `minItems` 0 or 1,
 * `not`, `oneOf`, and any object without `additionalProperties: false`. What cannot be fixed
 * here (a recursive schema, `anyOf` beside `type`, too many optional properties) is answered
 * 400, and the request is then sent again without the schema.
 */
const REFUSED_KEYWORDS = [
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"minLength",
	"maxLength",
	"maxItems",
	"uniqueItems",
	"minProperties",
	"maxProperties",
	"not",
];

type ModelInfo = { type?: unknown; id?: unknown; display_name?: unknown; lifecycle?: unknown };
type ModelPage = { data?: ModelInfo[]; has_more?: unknown; last_id?: unknown };

async function listModels(caller: Caller, key: string, signal?: AbortSignal): Promise<OwnKeyModel[]> {
	const models: OwnKeyModel[] = [];
	let after: string | null = null;
	// The list is newest first. Every model on it answers Messages requests; retired ones are left out by default.
	for (let page = 0; page < 5; page++) {
		const url = `${API}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
		const body = (await providerRequest({
			label: LABEL,
			key,
			url,
			init: { method: "GET", headers: headers(key, caller) },
			signal,
			readError,
		})) as ModelPage;
		for (const model of Array.isArray(body.data) ? body.data : []) {
			if (typeof model.id !== "string" || !model.id || model.lifecycle === "retired") continue;
			if (model.type !== undefined && model.type !== "model") continue;
			const label = typeof model.display_name === "string" && model.display_name ? model.display_name : model.id;
			models.push({ id: model.id, label });
		}
		if (body.has_more !== true || typeof body.last_id !== "string" || !body.last_id) break;
		after = body.last_id;
	}
	return models;
}

type Message = {
	content?: { type?: unknown; text?: unknown }[];
	stop_reason?: unknown;
	usage?: { input_tokens?: unknown; output_tokens?: unknown };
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
		`anthropic:${model}`,
		// No temperature: API version 2026-10-21 refuses it on every model.
		{ schema: Boolean(request.schema), temperature: false, reasoning: true },
		async (use) => {
			const outputConfig: Record<string, unknown> = {};
			// Current models think before answering, and thinking counts against max_tokens. "low" keeps it
			// brief; a model with no effort setting refuses the field, and it is then left out.
			if (use.reasoning) outputConfig.effort = "low";
			if (use.schema && request.schema) {
				outputConfig.format = {
					type: "json_schema",
					schema: adjustSchema(request.schema, {
						drop: REFUSED_KEYWORDS,
						closeObjects: true,
						oneOfToAnyOf: true,
						maxMinItems: 1,
					}),
				};
			}
			const payload: Record<string, unknown> = {
				model,
				max_tokens: maxTokens + (use.reasoning ? REASONING_HEADROOM_TOKENS : 0),
				messages: [{ role: "user", content: request.prompt }],
			};
			if (request.systemPrompt) payload.system = request.systemPrompt;
			if (Object.keys(outputConfig).length > 0) payload.output_config = outputConfig;
			return (await providerRequest({
				label: LABEL,
				key,
				url: `${API}/v1/messages`,
				init: { method: "POST", headers: headers(key, caller), body: JSON.stringify(payload) },
				signal,
				readError,
			})) as Message;
		},
	);
	// A refusal is a 200 whose text, if any, is not the answer that was asked for.
	if (body.stop_reason === "refusal") throw new OwnKeyProviderError("bad_request", `${LABEL} declined this request.`, 200);
	const text = (Array.isArray(body.content) ? body.content : [])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("");
	if (!text.trim()) {
		if (body.stop_reason === "max_tokens") {
			throw new OwnKeyProviderError("bad_request", `${LABEL} ran out of room before answering. Try a shorter request.`, 200);
		}
		throw new OwnKeyProviderError("unavailable", `${LABEL} sent an empty answer.`, 200);
	}
	return { text, inputTokens: count(body.usage?.input_tokens), outputTokens: count(body.usage?.output_tokens) };
}

function provider(caller: Caller): OwnKeyProvider {
	return {
		id: "anthropic",
		label: "Claude (Anthropic)",
		keyUrl: "https://platform.claude.com/settings/keys",
		looksLikeKey: (key) => /^sk-ant-[A-Za-z0-9_-]{16,}$/.test(key),
		listModels: (key, signal) => listModels(caller, key, signal),
		complete: (key, model, request, signal) => complete(caller, key, model, request, signal),
	};
}

export const anthropicProvider: OwnKeyProvider = { ...provider("server"), inBrowser: provider("browser") };
