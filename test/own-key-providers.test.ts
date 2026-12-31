/**
 * The three "your own AI key" providers (integrations/anthropic, openai, gemini) against a
 * faked `fetch`: the models a key can use, one answer, the retry that leaves out a part of a
 * request the provider refuses, how failures are read, and that the key is sent in a header
 * and never appears in anything thrown.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { anthropicProvider } from "../integrations/anthropic";
import { geminiProvider, isGeminiChatModel } from "../integrations/gemini";
import { isOpenAiChatModel, openaiProvider } from "../integrations/openai";
import { forgetRefusedParts, type OwnKeyProvider, OwnKeyProviderError } from "../lib/llm/own-keys/provider";

type Call = { url: string; method: string; headers: Headers; body: Record<string, unknown> | null; signal?: AbortSignal | null };
type Reply = { status: number; body: unknown } | Error;

const realFetch = globalThis.fetch;

/** Answer each request with the next reply. Every request is recorded. */
function fake(replies: Reply[]): Call[] {
	const calls: Call[] = [];
	let at = 0;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push({
			url: String(input),
			method: init?.method ?? "GET",
			headers: new Headers(init?.headers),
			body: typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : null,
			signal: init?.signal,
		});
		const reply = replies[Math.min(at++, replies.length - 1)];
		if (reply instanceof Error) throw reply;
		return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch;
	return calls;
}

function restore(): void {
	globalThis.fetch = realFetch;
	forgetRefusedParts();
}

async function thrown(run: () => Promise<unknown>): Promise<OwnKeyProviderError> {
	try {
		await run();
	} catch (err) {
		assert.ok(err instanceof OwnKeyProviderError, `an OwnKeyProviderError, got ${String(err)}`);
		return err;
	}
	throw new Error("expected a failure");
}

/** Nothing about a failure may hold the key: not the message, not the stack, not its JSON. */
function assertNoKey(err: OwnKeyProviderError, key: string): void {
	const all = `${err.message}\n${err.stack ?? ""}\n${JSON.stringify(err)}\n${String(err)}`;
	assert.ok(!all.includes(key), "the key is not in the error");
	assert.ok(!all.includes(key.slice(0, 12)), "nor is its start");
}

const ANTHROPIC_KEY = "sk-ant-api03-AAAAbbbbCCCCddddEEEEffff1234";
const OPENAI_KEY = "sk-proj-AAAAbbbbCCCCddddEEEEffffGGGG5678";
const GEMINI_KEY = "AIzaSyAAAAbbbbCCCCddddEEEEffffGGGG9012";

const SCHEMA = {
	type: "object",
	properties: {
		title: { type: "string", minLength: 3, maxLength: 80 },
		tags: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 5 },
		minimum: { type: "number", minimum: 0 },
	},
	required: ["title"],
};

// ─── Shared behaviour, once per provider ─────────────────────────────────────

type Kit = {
	provider: OwnKeyProvider;
	key: string;
	model: string;
	/** The header the key travels in. */
	keyHeader: string;
	modelsOk: unknown;
	answerOk: unknown;
	/** A provider's error body with this message. */
	error(message: string, extra?: Record<string, unknown>): unknown;
	/** The schema as it sits in a sent request, or undefined. */
	sentSchema(body: Record<string, unknown>): unknown;
};

const kits: Kit[] = [
	{
		provider: anthropicProvider,
		key: ANTHROPIC_KEY,
		model: "claude-opus-5-5",
		keyHeader: "x-api-key",
		modelsOk: { data: [{ type: "model", id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }], has_more: false, last_id: "claude-opus-5-5" },
		answerOk: { content: [{ type: "thinking", thinking: "" }, { type: "text", text: "hello" }], stop_reason: "end_turn", usage: { input_tokens: 11, output_tokens: 7 } },
		error: (message, extra) => ({ type: "error", error: { type: "invalid_request_error", message, ...extra } }),
		sentSchema: (body) => (body.output_config as { format?: { schema?: unknown } } | undefined)?.format?.schema,
	},
	{
		provider: openaiProvider,
		key: OPENAI_KEY,
		model: "gpt-5.1",
		keyHeader: "authorization",
		modelsOk: { data: [{ id: "gpt-5.1", created: 20 }] },
		answerOk: {
			status: "completed",
			output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "hello" }] }],
			usage: { input_tokens: 11, output_tokens: 7 },
		},
		error: (message, extra) => ({ error: { message, type: "invalid_request_error", ...extra } }),
		sentSchema: (body) => (body.text as { format?: { schema?: unknown } } | undefined)?.format?.schema,
	},
	{
		provider: geminiProvider,
		key: GEMINI_KEY,
		model: "gemini-3.5-flash",
		keyHeader: "x-goog-api-key",
		modelsOk: { models: [{ name: "models/gemini-3.5-flash", displayName: "Gemini 3.5 Flash", supportedGenerationMethods: ["generateContent"] }] },
		answerOk: {
			status: "completed",
			steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "text", text: "hello" }] }],
			usage: { total_input_tokens: 11, total_output_tokens: 4, total_thought_tokens: 3 },
		},
		error: (message, extra) => ({ error: { code: 400, message, status: "INVALID_ARGUMENT", ...extra } }),
		sentSchema: (body) => (body.response_format as { schema?: unknown } | undefined)?.schema,
	},
];

for (const kit of kits) {
	const { provider, key, model } = kit;
	const name = provider.id;

	test(`${name}: a key of the right shape passes the format check, another provider's does not`, () => {
		assert.equal(provider.looksLikeKey(key), true);
		assert.equal(provider.looksLikeKey("nope"), false);
		assert.equal(provider.looksLikeKey(""), false);
		if (name === "openai") assert.equal(provider.looksLikeKey(ANTHROPIC_KEY), false, "an Anthropic key is not an OpenAI key");
		if (name === "anthropic") assert.equal(provider.looksLikeKey(OPENAI_KEY), false);
	});

	test(`${name}: the models list, with the key in a header and never in the address`, async () => {
		const calls = fake([{ status: 200, body: kit.modelsOk }]);
		try {
			const models = await provider.listModels(key);
			assert.equal(models.length, 1);
			assert.equal(models[0].id, model);
			assert.ok(models[0].label);
			assert.equal(calls.length, 1);
			assert.equal(calls[0].method, "GET");
			assert.ok(calls[0].headers.get(kit.keyHeader)?.includes(key), "the key is in its header");
			assert.ok(!calls[0].url.includes(key), "the key is not in the address");
		} finally {
			restore();
		}
	});

	test(`${name}: one answer, its tokens, and room for reasoning`, async () => {
		const calls = fake([{ status: 200, body: kit.answerOk }]);
		try {
			const answer = await provider.complete(key, model, { prompt: "Say hello", systemPrompt: "Be brief", maxTokens: 100, temperature: 0.2 });
			assert.deepEqual(answer, { text: "hello", inputTokens: 11, outputTokens: 7 });
			assert.equal(calls.length, 1);
			const sent = calls[0];
			assert.equal(sent.method, "POST");
			assert.ok(sent.headers.get(kit.keyHeader)?.includes(key));
			assert.ok(!sent.url.includes(key));
			const text = JSON.stringify(sent.body);
			assert.ok(!text.includes(key), "the key is not in the body");
			assert.ok(text.includes("Say hello") && text.includes("Be brief") && text.includes(model));
			assert.ok(text.includes("8292"), "100 tokens asked for, 8192 added for reasoning");
			assert.ok(!text.includes("temperature"), "a reasoning request carries no temperature");
		} finally {
			restore();
		}
	});

	test(`${name}: a 400 that blames the schema is sent again without it`, async () => {
		const calls = fake([
			{ status: 400, body: kit.error("Invalid schema for response_format: 'minItems' is not supported") },
			{ status: 200, body: kit.answerOk },
		]);
		try {
			const answer = await provider.complete(key, model, { prompt: "p", schema: SCHEMA });
			assert.equal(answer.text, "hello");
			assert.equal(calls.length, 2);
			assert.ok(kit.sentSchema(calls[0].body ?? {}), "the first request carries the schema");
			assert.equal(kit.sentSchema(calls[1].body ?? {}), undefined, "the second does not");
			// A refused schema is not remembered: the next request brings a different one.
			const again = fake([{ status: 200, body: kit.answerOk }]);
			await provider.complete(key, model, { prompt: "p", schema: SCHEMA });
			assert.ok(kit.sentSchema(again[0].body ?? {}), "the next request tries its schema");
		} finally {
			restore();
		}
	});

	test(`${name}: a 400 that blames the reasoning setting drops it, and the model is remembered`, async () => {
		const calls = fake([
			{ status: 400, body: kit.error("Unsupported parameter: reasoning effort is not supported with this model.") },
			{ status: 200, body: kit.answerOk },
			{ status: 200, body: kit.answerOk },
		]);
		try {
			await provider.complete(key, model, { prompt: "p", maxTokens: 100 });
			assert.equal(calls.length, 2);
			const second = JSON.stringify(calls[1].body);
			assert.ok(!/"effort"|"thinking_level"/.test(second), "no reasoning setting the second time");
			assert.ok(second.includes("100") && !second.includes("8292"), "and no added room");
			await provider.complete(key, model, { prompt: "p", maxTokens: 100 });
			assert.equal(calls.length, 3, "the next request is right the first time");
			assert.ok(!/"effort"|"thinking_level"/.test(JSON.stringify(calls[2].body)));
		} finally {
			restore();
		}
	});

	test(`${name}: a 400 that blames nothing and has no schema to drop is the error`, async () => {
		const calls = fake([{ status: 400, body: kit.error("The prompt has a character in it that is not text.") }]);
		try {
			const err = await thrown(() => provider.complete(key, model, { prompt: "p" }));
			assert.equal(err.kind, "bad_request");
			assert.match(err.message, /that is not text/);
			assert.equal(calls.length, 1, "nothing is sent again");
		} finally {
			restore();
		}
	});

	test(`${name}: a refused key is key_refused, and the key the provider echoes back is removed`, async () => {
		const calls = fake([{ status: 401, body: kit.error(`Incorrect API key provided: ${key}. Find yours at the console.`) }]);
		try {
			const err = await thrown(() => provider.listModels(key));
			assert.equal(err.kind, "key_refused");
			assert.equal(err.status, 401);
			assertNoKey(err, key);
			assert.match(err.message, /\[key\]/);
			const onAnswer = await thrown(() => provider.complete(key, model, { prompt: "p", schema: SCHEMA }));
			assert.equal(onAnswer.kind, "key_refused");
			assertNoKey(onAnswer, key);
			assert.equal(calls.length, 2, "a refused key is never retried");
		} finally {
			restore();
		}
	});

	test(`${name}: a limit, an outage and no connection are told apart`, async () => {
		try {
			fake([{ status: 429, body: kit.error("Rate limit reached") }]);
			assert.equal((await thrown(() => provider.complete(key, model, { prompt: "p" }))).kind, "rate_limited");
			const unpaid = fake([{ status: 402, body: kit.error("There is a bill to pay.") }]);
			const owing = await thrown(() => provider.complete(key, model, { prompt: "p", schema: SCHEMA }));
			assert.deepEqual([owing.kind, owing.status, unpaid.length], ["rate_limited", 402, 1], "a good key without credit: not refused, and not asked again without the schema");
			fake([{ status: 503, body: "upstream" }]);
			const down = await thrown(() => provider.complete(key, model, { prompt: "p" }));
			assert.equal(down.kind, "unavailable");
			fake([new TypeError(`fetch failed for ${key}`)]);
			const offline = await thrown(() => provider.complete(key, model, { prompt: "p" }));
			assert.equal(offline.kind, "unavailable");
			assert.equal(offline.status, 0);
			assertNoKey(offline, key);
		} finally {
			restore();
		}
	});

	test(`${name}: the caller's stop ends the request and is not turned into a provider error`, async () => {
		const stop = new AbortController();
		const calls: Call[] = [];
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			calls.push({ url: "", method: "POST", headers: new Headers(), body: null, signal: init?.signal });
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			});
		}) as typeof fetch;
		try {
			const pending = provider.complete(key, model, { prompt: "p" }, stop.signal);
			await new Promise((resolve) => setTimeout(resolve, 5));
			stop.abort();
			await assert.rejects(pending, (err: unknown) => !(err instanceof OwnKeyProviderError) && (err as Error).name === "AbortError");
			assert.equal(calls[0].signal?.aborted, true, "the provider request was ended");
		} finally {
			restore();
		}
	});

	test(`${name}: an answer with no text is a failure, not an empty string`, async () => {
		fake([{ status: 200, body: {} }]);
		try {
			assert.equal((await thrown(() => provider.complete(key, model, { prompt: "p" }))).kind, "unavailable");
		} finally {
			restore();
		}
	});
}

// ─── Claude ──────────────────────────────────────────────────────────────────

test("anthropic: a spend limit its owner set, or an empty balance, is a limit and not a faulty request", async () => {
	const said = (message: string) => fake([{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message } } }]);
	const asked = () => thrown(() => anthropicProvider.complete(ANTHROPIC_KEY, "claude-opus-5-5", { prompt: "p", schema: SCHEMA }));
	try {
		for (const line of [
			"You have reached your specified API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
			"You have reached your specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC.",
			"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
		]) {
			const calls = said(line);
			const err = await asked();
			assert.deepEqual([err.kind, err.status, err.message, calls.length], ["rate_limited", 400, `Claude: ${line}`, 1], "asked once: another request would be refused too");
		}
		said("You have reached your specified API usage limits.");
		assert.equal((await thrown(() => anthropicProvider.listModels(ANTHROPIC_KEY))).kind, "rate_limited");
		said("messages: You have reached your specified API usage limits, says the text to translate");
		assert.equal((await asked()).kind, "bad_request", "only how the line begins says so");
	} finally {
		restore();
	}
});

test("anthropic: the request is a Messages request on the current API version, with no temperature", async () => {
	const calls = fake([{ status: 200, body: kits[0].answerOk }]);
	try {
		await anthropicProvider.complete(ANTHROPIC_KEY, "claude-opus-5-5", { prompt: "Say hello", systemPrompt: "Be brief", maxTokens: 100, temperature: 0.2, schema: SCHEMA });
		const sent = calls[0];
		assert.equal(sent.url, "https://api.anthropic.com/v1/messages");
		assert.equal(sent.headers.get("anthropic-version"), "2026-10-21");
		assert.equal(sent.headers.get("x-api-key"), ANTHROPIC_KEY);
		assert.equal(sent.headers.get("anthropic-beta"), null);
		const body = sent.body ?? {};
		assert.deepEqual(Object.keys(body).sort(), ["max_tokens", "messages", "model", "output_config", "system"]);
		assert.equal(body.max_tokens, 8292);
		assert.equal(body.system, "Be brief");
		assert.deepEqual(body.messages, [{ role: "user", content: "Say hello" }]);
		const config = body.output_config as { effort: string; format: { type: string; schema: Record<string, unknown> } };
		assert.equal(config.effort, "low");
		assert.equal(config.format.type, "json_schema");
		// What structured outputs refuse is taken out; a property that is only named like a keyword stays.
		assert.deepEqual(config.format.schema, {
			type: "object",
			properties: {
				title: { type: "string" },
				tags: { type: "array", items: { type: "string" }, minItems: 1 },
				minimum: { type: "number" },
			},
			required: ["title"],
			additionalProperties: false,
		});
	} finally {
		restore();
	}
});

test("anthropic: the models list follows pages and leaves out retired models", async () => {
	const calls = fake([
		{ status: 200, body: { data: [{ type: "model", id: "claude-b", display_name: "B" }, { type: "model", id: "claude-old", display_name: "Old", lifecycle: "retired" }], has_more: true, last_id: "claude-old" } },
		{ status: 200, body: { data: [{ type: "model", id: "claude-a" }], has_more: false, last_id: "claude-a" } },
	]);
	try {
		const models = await anthropicProvider.listModels(ANTHROPIC_KEY);
		assert.deepEqual(models, [{ id: "claude-b", label: "B" }, { id: "claude-a", label: "claude-a" }]);
		assert.equal(calls[0].url, "https://api.anthropic.com/v1/models?limit=1000");
		assert.equal(calls[1].url, "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-old");
		assert.equal(calls[0].headers.get("anthropic-version"), "2026-10-21");
	} finally {
		restore();
	}
});

test("anthropic: a refusal is declined whatever text came with it, and running out of room says so", async () => {
	try {
		fake([{ status: 200, body: { content: [{ type: "text", text: "I can't help with" }], stop_reason: "refusal", usage: {} } }]);
		const declined = await thrown(() => anthropicProvider.complete(ANTHROPIC_KEY, "claude-opus-5-5", { prompt: "p" }));
		assert.equal(declined.kind, "bad_request");
		assert.match(declined.message, /declined/);
		const calls = fake([{ status: 200, body: { content: [{ type: "thinking", thinking: "" }], stop_reason: "max_tokens", usage: {} } }]);
		const cut = await thrown(() => anthropicProvider.complete(ANTHROPIC_KEY, "claude-opus-5-5", { prompt: "p", schema: SCHEMA }));
		assert.match(cut.message, /ran out of room/);
		assert.equal(calls.length, 1, "neither is sent again");
	} finally {
		restore();
	}
});

test("an answer that ends at the most the model may write says so, a whole one does not", async () => {
	/** What each provider sends when half an answer fit. */
	const half: Record<string, unknown> = {
		anthropic: { content: [{ type: "text", text: "hel" }], stop_reason: "max_tokens", usage: { input_tokens: 11, output_tokens: 7 } },
		openai: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "message", content: [{ type: "output_text", text: "hel" }] }], usage: { input_tokens: 11, output_tokens: 7 } },
		gemini: { status: "incomplete", steps: [{ type: "model_output", content: [{ type: "text", text: "hel" }] }], usage: { total_input_tokens: 11, total_output_tokens: 7 } },
	};
	try {
		for (const { provider, key, model, answerOk } of kits) {
			fake([{ status: 200, body: half[provider.id] }]);
			assert.deepEqual(await provider.complete(key, model, { prompt: "p" }), { text: "hel", inputTokens: 11, outputTokens: 7, cut: true }, provider.id);
			fake([{ status: 200, body: answerOk }]);
			assert.ok(!("cut" in (await provider.complete(key, model, { prompt: "p" }))), provider.id);
		}
	} finally {
		restore();
	}
});

// ─── OpenAI ──────────────────────────────────────────────────────────────────

test("openai: the request is a Responses request that stores nothing", async () => {
	const calls = fake([{ status: 200, body: kits[1].answerOk }]);
	try {
		const strict = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
		await openaiProvider.complete(OPENAI_KEY, "gpt-5.1", { prompt: "Say hello", systemPrompt: "Be brief", maxTokens: 100, schema: strict });
		const sent = calls[0];
		assert.equal(sent.url, "https://api.openai.com/v1/responses");
		assert.equal(sent.headers.get("authorization"), `Bearer ${OPENAI_KEY}`);
		assert.deepEqual(sent.body, {
			model: "gpt-5.1",
			input: "Say hello",
			store: false,
			instructions: "Be brief",
			reasoning: { effort: "low" },
			max_output_tokens: 8292,
			text: { format: { type: "json_schema", name: "answer", schema: strict, strict: true } },
		});
		// A schema that leaves a property optional is sent as guidance, not as a strict one.
		const loose = fake([{ status: 200, body: kits[1].answerOk }]);
		await openaiProvider.complete(OPENAI_KEY, "gpt-5.1", { prompt: "p", schema: SCHEMA });
		assert.equal((loose[0].body?.text as { format: { strict: boolean } }).format.strict, false);
	} finally {
		restore();
	}
});

test("openai: a model that does not reason is asked again with the caller's temperature", async () => {
	const calls = fake([
		{ status: 400, body: { error: { message: "Unsupported parameter: 'reasoning.effort' is not supported with this model.", param: "reasoning.effort", code: "unsupported_parameter" } } },
		{ status: 200, body: kits[1].answerOk },
	]);
	try {
		await openaiProvider.complete(OPENAI_KEY, "gpt-4.1", { prompt: "p", maxTokens: 100, temperature: 3 });
		assert.equal(calls.length, 2);
		assert.equal(calls[0].body?.temperature, undefined);
		assert.equal(calls[1].body?.reasoning, undefined);
		assert.equal(calls[1].body?.max_output_tokens, 100);
		assert.equal(calls[1].body?.temperature, 1, "kept within 0 to 1");
	} finally {
		restore();
	}
});

test("openai: only text chat models are offered, newest first, without dated copies", async () => {
	fake([
		{
			status: 200,
			body: {
				data: [
					{ id: "gpt-4.1", created: 10 },
					{ id: "gpt-5.1", created: 30 },
					{ id: "gpt-5.1-2025-11-13", created: 30 },
					{ id: "o4-mini", created: 20 },
					{ id: "text-embedding-3-large", created: 40 },
					{ id: "gpt-4o-audio-preview", created: 40 },
					{ id: "gpt-image-1", created: 40 },
					{ id: "gpt-3.5-turbo", created: 1 },
					{ id: "gpt-4-turbo", created: 2 },
					{ id: "whisper-1", created: 3 },
				],
			},
		},
	]);
	try {
		const models = await openaiProvider.listModels(OPENAI_KEY);
		assert.deepEqual(models.map((m) => m.id), ["gpt-5.1", "o4-mini", "gpt-4.1"]);
		assert.equal(isOpenAiChatModel("gpt-4o"), true);
		assert.equal(isOpenAiChatModel("gpt-4"), false);
		assert.equal(isOpenAiChatModel("dall-e-3"), false);
	} finally {
		restore();
	}
});

test("openai: a refusal and an answer cut short are told apart", async () => {
	try {
		fake([{ status: 200, body: { status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "No." }] }] } }]);
		assert.match((await thrown(() => openaiProvider.complete(OPENAI_KEY, "gpt-5.1", { prompt: "p" }))).message, /declined/);
		fake([{ status: 200, body: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "reasoning" }] } }]);
		assert.match((await thrown(() => openaiProvider.complete(OPENAI_KEY, "gpt-5.1", { prompt: "p" }))).message, /ran out of room/);
	} finally {
		restore();
	}
});

// ─── Gemini ──────────────────────────────────────────────────────────────────

test("gemini: the request is an Interactions request that stores nothing", async () => {
	const calls = fake([{ status: 200, body: kits[2].answerOk }]);
	try {
		await geminiProvider.complete(GEMINI_KEY, "models/gemini-3.5-flash", { prompt: "Say hello", systemPrompt: "Be brief", maxTokens: 100, temperature: 0.2, schema: SCHEMA });
		const sent = calls[0];
		assert.equal(sent.url, "https://generativelanguage.googleapis.com/v1beta/interactions");
		assert.equal(sent.headers.get("x-goog-api-key"), GEMINI_KEY);
		assert.deepEqual(sent.body, {
			model: "gemini-3.5-flash",
			input: "Say hello",
			store: false,
			generation_config: { max_output_tokens: 8292, thinking_level: "low" },
			system_instruction: "Be brief",
			response_format: { type: "text", mime_type: "application/json", schema: SCHEMA },
		});
	} finally {
		restore();
	}
});

test("gemini: a bad key answered 400 API_KEY_INVALID is a refused key, not a bad request", async () => {
	const calls = fake([
		{
			status: 400,
			body: { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } },
		},
	]);
	try {
		const err = await thrown(() => geminiProvider.listModels(GEMINI_KEY));
		assert.equal(err.kind, "key_refused");
		const onAnswer = await thrown(() => geminiProvider.complete(GEMINI_KEY, "gemini-3.5-flash", { prompt: "p", schema: SCHEMA }));
		assert.equal(onAnswer.kind, "key_refused");
		assert.equal(calls.length, 2, "and is not sent again without the schema");
	} finally {
		restore();
	}
});

test("gemini: only text chat models are offered, newer families first", async () => {
	const calls = fake([
		{
			status: 200,
			body: {
				models: [
					{ name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", supportedGenerationMethods: ["generateContent"] },
					{ name: "models/gemini-3.5-pro", supportedGenerationMethods: ["generateContent"] },
					{ name: "models/gemini-embedding-001", supportedGenerationMethods: ["embedContent"] },
					{ name: "models/gemini-3.5-flash-image", supportedGenerationMethods: ["generateContent"] },
					{ name: "models/imagen-4", supportedGenerationMethods: ["predict"] },
				],
				nextPageToken: "next",
			},
		},
		{ status: 200, body: { models: [{ name: "models/gemini-3.5-flash" }] } },
	]);
	try {
		const models = await geminiProvider.listModels(GEMINI_KEY);
		assert.deepEqual(models, [
			{ id: "gemini-3.5-pro", label: "gemini-3.5-pro" },
			{ id: "gemini-3.5-flash", label: "gemini-3.5-flash" },
			{ id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
		]);
		assert.ok(calls[1].url.endsWith("pageToken=next"));
		assert.ok(calls.every((call) => !call.url.includes(GEMINI_KEY)), "the key is never in the address");
		assert.equal(isGeminiChatModel("gemini-3.5-flash-tts"), false);
	} finally {
		restore();
	}
});
