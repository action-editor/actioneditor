/**
 * The AI Director answering through the account's own key (Claude, OpenAI,
 * Gemini): the completion goes to our own-key route and nowhere else, a key
 * that cannot be used falls back to Built In AI for that call, a limit or a
 * failure at the provider is the reply, and the key takes the box's paths.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { browserModelAnswering, directorAnswerEngine } from "../lib/ai-director/agent-loop";
import { completeDirectorPrompt, directorDeckProfile, setDirectorTurn } from "../lib/ai-director/director-complete";
import { getDirectorModelChoice } from "../lib/ai-director/model-choice";
import { setOwnKeysState } from "../lib/llm/own-keys/client";

type Call = { url: string; method: string; body: Record<string, unknown> | null };
type Reply = { status: number; body: unknown } | "abort";

const KEY = "ec.directorModel";
const store = new Map<string, string>();
const g = globalThis as { window?: unknown; fetch: typeof fetch };
const realFetch = g.fetch;

const keyState = (director: unknown) => ({
	configured: true,
	providers: [{ id: "anthropic", label: "Claude", keyUrl: "", connected: true, hint: "abcd", status: "ok", lastError: null }],
	uses: { director },
});
const CHOICE = { provider: "anthropic", model: "claude-sonnet-4-5" };

/** A page with the key chosen on this device, and a fetch that answers by path. */
function page(routes: Record<string, Reply>): Call[] {
	const calls: Call[] = [];
	g.window = {
		localStorage: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, String(v)),
		},
	};
	store.set(KEY, "ownkey");
	setOwnKeysState(keyState(CHOICE));
	g.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const path = url.split("?")[0];
		calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
		const reply = routes[path];
		if (!reply) throw new Error(`unexpected fetch: ${url}`);
		if (reply === "abort") {
			await new Promise((resolve) => setTimeout(resolve, 5));
			throw new DOMException("aborted", "AbortError");
		}
		return new Response(JSON.stringify(reply.body), { status: reply.status, headers: { "Content-Type": "application/json" } });
	}) as typeof fetch;
	return calls;
}

function leave(): void {
	g.fetch = realFetch;
	setDirectorTurn(null);
	setOwnKeysState(null);
	store.clear();
	delete g.window;
}

test("the key answers through the own-key route: no box, no trial credit, no thinking flag", async () => {
	const calls = page({ "/api/llm/own-key/complete": { status: 200, body: { text: "mcp_tool | tool=pipeline_list | args={}" } } });
	try {
		assert.equal(getDirectorModelChoice(), "ownkey");
		setDirectorTurn({ threadId: "t1", turn: 1 });
		const statuses: string[] = [];
		const schema = { type: "object" };
		const text = await completeDirectorPrompt({
			prompt: "list my pipelines",
			systemPrompt: "SYSTEM",
			maxTokens: 300,
			temperature: 0.2,
			thinking: true,
			schema,
			onStatus: (s) => statuses.push(s),
		});
		assert.equal(text, "mcp_tool | tool=pipeline_list | args={}");
		assert.deepEqual(statuses, ["Asking Claude…"]);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "/api/llm/own-key/complete");
		assert.deepEqual(calls[0].body, {
			use: "director",
			prompt: "list my pipelines",
			systemPrompt: "SYSTEM",
			maxTokens: 300,
			temperature: 0.2,
			schema,
		});

		// The box's paths: the full writer, the open loop, two-step planning without asking the box.
		assert.equal(await directorDeckProfile(), "box");
		assert.equal(browserModelAnswering(true), false);
		assert.equal(await directorAnswerEngine(), "qwen9b");
		assert.equal(calls.length, 1, "the engine question is not put to the box");
	} finally {
		leave();
	}
});

test("a limit or a failure at the provider is the reply, in the server's words", async () => {
	const line = "Claude is rate limiting your key. Wait a minute and send that again.";
	const calls = page({ "/api/llm/own-key/complete": { status: 429, body: { error: line, code: "rate_limited" } } });
	try {
		await assert.rejects(completeDirectorPrompt({ prompt: "hi" }), (err: Error) => {
			assert.equal(err.message, line);
			assert.equal(err.name, "Error");
			return true;
		});
		assert.deepEqual(calls.map((c) => c.url), ["/api/llm/own-key/complete"]);
	} finally {
		leave();
	}
	const failed = page({ "/api/llm/own-key/complete": { status: 502, body: { error: "Claude had a problem. Try again.", code: "failed" } } });
	try {
		await assert.rejects(completeDirectorPrompt({ prompt: "hi" }), /Claude had a problem\. Try again\./);
		assert.equal(failed.length, 1, "Built In AI is not asked instead");
	} finally {
		leave();
	}
});

for (const code of ["key_refused", "no_key"] as const) {
	test(`a key that cannot be used (${code}) hands that call to Built In AI`, async () => {
		const calls = page({
			"/api/llm/own-key/complete": { status: code === "no_key" ? 409 : 401, body: { error: "That key did not work.", code } },
			"/api/user/ai-keys": { status: 200, body: keyState(null) },
			"/api/ai-director/ask": { status: 200, body: { text: "from the box" } },
		});
		try {
			setDirectorTurn({ threadId: "t1", turn: 2 });
			const statuses: string[] = [];
			const text = await completeDirectorPrompt({ prompt: "hi", onStatus: (s) => statuses.push(s) });
			assert.equal(text, "from the box");
			assert.equal(statuses[0], "Asking Claude…");
			assert.match(statuses[1], /Built In AI is answering…$/);
			assert.equal(statuses.length, 2, "the key's line is not replaced by the usual waiting line");
			const ask = calls.find((c) => c.url === "/api/ai-director/ask");
			assert.deepEqual(ask?.body?.trial, { threadId: "t1", turn: 2, first: true }, "our compute: the turn's credit applies");
			// The reload the failure started says the use is gone: the menu reads Built In AI.
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(calls.some((c) => c.url === "/api/user/ai-keys"));
			assert.equal(getDirectorModelChoice(), "builtin");
			assert.equal(store.get(KEY), "ownkey", "storage is not rewritten");
		} finally {
			leave();
		}
	});
}

test("Stop while the key is answering is a stop, not a fallback", async () => {
	const calls = page({ "/api/llm/own-key/complete": "abort" });
	try {
		const stop = new AbortController();
		const pending = completeDirectorPrompt({ prompt: "hi", signal: stop.signal });
		stop.abort();
		await assert.rejects(pending, /^Error: Stopped$/);
		assert.ok(stop.signal.aborted);
		assert.equal(calls.length, 1);
	} finally {
		leave();
	}
});

test("a dropped connection says so and does not fall back", async () => {
	const calls = page({});
	try {
		await assert.rejects(completeDirectorPrompt({ prompt: "hi" }), /I could not reach Claude\./);
		assert.equal(calls.length, 1);
	} finally {
		leave();
	}
});
