/**
 * The desktop app's language-model backend (lib/llm/backends/desktop-llama-backend.ts):
 * what it asks the app's llama-server, and that it is only built inside the app.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MachineUnavailableError, setMachineFallback } from "../lib/desktop/machine-fallback";
import { DesktopLlamaBackend, desktopLlm } from "../lib/llm/backends/desktop-llama-backend";
import { DIRECTOR_4B_URL, DIRECTOR_9B_URL, directorModelUrl } from "../lib/llm/backends/director-9b";
import { getModelById } from "../lib/llm/backends/model-catalog";

type Call = { url: string; init: RequestInit };

function install(start: (url: string) => unknown, hardware?: { gpu: string; vramGb?: number }) {
	const calls: Call[] = [];
	const started: string[] = [];
	let stops = 0;
	const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
	const before = { window: g.window, fetch: g.fetch };
	g.window = {
		actionEditorDesktop: {
			version: "0.0.0",
			platform: "test",
			arch: "test",
			mode: "bundled",
			open: async () => true,
			...(hardware ? { hardware: async () => ({ facts: { ramGb: 31, cores: 8, ...hardware }, plan: {} }) } : {}),
			llm: {
				start: async (url: string) => {
					started.push(url);
					return start(url);
				},
				stop: async () => {
					stops++;
					return true;
				},
			},
		},
	};
	g.fetch = (async (url: string, init: RequestInit) => {
		calls.push({ url: String(url), init });
		return new Response(JSON.stringify({ choices: [{ message: { content: "hello" } }] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
	return {
		calls,
		started,
		stops: () => stops,
		restore() {
			g.window = before.window;
			g.fetch = before.fetch;
		},
	};
}

test("outside the desktop app there is no desktop language model", () => {
	assert.equal(desktopLlm(), null);
});

test("a catalogued model is started by its GGUF address and asked over the loopback address with the key", async () => {
	const env = install(() => ({ ok: true, baseUrl: "http://127.0.0.1:5000/llm", key: "k123" }));
	try {
		const model = getModelById("gemma3-270m-it");
		assert.ok(model?.ggufUrl);
		const backend = new DesktopLlamaBackend();
		assert.equal(backend.name, "wllama");
		const progress: number[] = [];
		await backend.initialize("gemma3-270m-it", (p) => progress.push(p));
		assert.deepEqual(env.started, [model.ggufUrl]);
		assert.equal(progress.at(-1), 1);

		const text = await backend.complete("Say hi", {
			systemPrompt: "Be brief",
			maxTokens: 50,
			temperature: 0.2,
			schema: { type: "object", properties: { a: { type: "string" } } },
		});
		assert.equal(text, "hello");
		assert.equal(env.calls.length, 1);
		assert.equal(env.calls[0].url, "http://127.0.0.1:5000/llm/v1/chat/completions");
		const headers = env.calls[0].init.headers as Record<string, string>;
		assert.equal(headers.authorization, "Bearer k123");
		const body = JSON.parse(String(env.calls[0].init.body));
		assert.deepEqual(body.messages, [
			{ role: "system", content: "Be brief" },
			{ role: "user", content: "Say hi" },
		]);
		assert.equal(body.max_tokens, 50);
		assert.equal(body.temperature, 0.2);
		assert.equal(body.stream, false);
		assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
		assert.equal(body.response_format.type, "json_schema");
		assert.deepEqual(body.response_format.json_schema.schema, { type: "object", properties: { a: { type: "string" } } });

		await backend.complete("Think", { thinking: true, json: true });
		const second = JSON.parse(String(env.calls[1].init.body));
		assert.deepEqual(second.chat_template_kwargs, { enable_thinking: true });
		assert.deepEqual(second.response_format, { type: "json_object" });
		assert.deepEqual(second.messages, [{ role: "user", content: "Think" }]);

		await assert.rejects(backend.complete("Look", { images: [new ArrayBuffer(1)] }), /does not read pictures/);

		await backend.dispose();
		assert.equal(env.stops(), 1);
		await assert.rejects(backend.complete("After"), /not loaded/);
	} finally {
		env.restore();
	}
});

test("a stopped request rejects with Stopped, and a refused one says what the program answered", async () => {
	const env = install(() => ({ ok: true, baseUrl: "http://127.0.0.1:5000/llm", key: "k" }));
	try {
		const backend = new DesktopLlamaBackend();
		await backend.initialize("gemma3-270m-it");
		const g = globalThis as unknown as { fetch: typeof fetch };
		const controller = new AbortController();
		g.fetch = (async () => {
			controller.abort();
			throw new DOMException("aborted", "AbortError");
		}) as typeof fetch;
		await assert.rejects(backend.complete("x", { signal: controller.signal }), /^Error: Stopped$/);
		g.fetch = (async () => new Response("Invalid API Key", { status: 401 })) as typeof fetch;
		await assert.rejects(backend.complete("x"), /answered 401: Invalid API Key/);
	} finally {
		env.restore();
	}
});

test("the engine builds this backend for wllama only inside the desktop app", async () => {
	const { readFileSync } = await import("node:fs");
	const engine = readFileSync(new URL("../lib/llm/engine.ts", import.meta.url), "utf8");
	assert.match(engine, /if \(id === "wllama" && desktopLlm\(\)\) return new DesktopLlamaBackend\(\);/);
});

test("the Director's 4B becomes the 9B on a machine with a 10 GB+ card that has the 9B", async () => {
	const fourB = getModelById("qwen3.5-4b")?.ggufUrl;
	assert.ok(fourB);
	const ok = { ok: true, baseUrl: "http://127.0.0.1:5000/llm", key: "k" };

	const big = install(() => ok, { gpu: "discrete", vramGb: 15 });
	try {
		await new DesktopLlamaBackend().initialize("qwen3.5-4b");
		assert.deepEqual(big.started, [DIRECTOR_9B_URL]);
	} finally {
		big.restore();
	}

	const noNine = install((url) => (url === DIRECTOR_9B_URL ? { ok: false, error: "that model is not on this machine" } : ok), { gpu: "discrete", vramGb: 15 });
	try {
		await new DesktopLlamaBackend().initialize("qwen3.5-4b");
		assert.deepEqual(noNine.started, [DIRECTOR_9B_URL, fourB]);
	} finally {
		noNine.restore();
	}

	for (const hw of [{ gpu: "none" }, { gpu: "discrete", vramGb: 8 }, undefined]) {
		const small = install(() => ok, hw);
		try {
			await new DesktopLlamaBackend().initialize("qwen3.5-4b");
			assert.deepEqual(small.started, [fourB], JSON.stringify(hw));
		} finally {
			small.restore();
		}
	}

	const other = install(() => ok, { gpu: "discrete", vramGb: 24 });
	try {
		await new DesktopLlamaBackend().initialize("qwen3-1.7b");
		assert.deepEqual(other.started, [getModelById("qwen3-1.7b")?.ggufUrl], "only the Director's 4B is swapped");
	} finally {
		other.restore();
	}
});

test("the 9B rule: only the Director's 4B, only on a 10 GB+ discrete card", () => {
	assert.equal(getModelById("qwen3.5-4b")?.ggufUrl, DIRECTOR_4B_URL, "the rule names the catalogue's 4B");
	assert.equal(directorModelUrl(DIRECTOR_4B_URL, { ramGb: 31, cores: 8, gpu: "discrete", vramGb: 15 }), DIRECTOR_9B_URL);
	assert.equal(directorModelUrl(DIRECTOR_4B_URL, { ramGb: 31, cores: 8, gpu: "discrete", vramGb: 8 }), DIRECTOR_4B_URL);
	assert.equal(directorModelUrl(DIRECTOR_4B_URL, { ramGb: 64, cores: 10, gpu: "apple" }), DIRECTOR_4B_URL);
	assert.equal(directorModelUrl(DIRECTOR_4B_URL, null), DIRECTOR_4B_URL);
	const other = "https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf";
	assert.equal(directorModelUrl(other, { ramGb: 31, cores: 8, gpu: "discrete", vramGb: 24 }), other);
});


test("a model the machine cannot start stops with the machine's reason, not a download in the browser", async () => {
	setMachineFallback("stop");
	const env = install(() => ({ ok: false, error: "the model's file is not on this machine" }));
	try {
		const model = getModelById("qwen3.5-4b");
		assert.ok(model, "the catalogue has the Director's 4B");
		const backend = new DesktopLlamaBackend();
		await assert.rejects(backend.initialize(model.id), (err: unknown) => {
			assert.ok(err instanceof MachineUnavailableError);
			assert.equal(err.work, "language");
			assert.match(err.message, /The language model could not run on this machine: the model's file is not on this machine/);
			return true;
		});
		assert.equal(env.started.length, 1, "asked the machine once");
	} finally {
		env.restore();
	}
});

test("a program that throws is the same as one that says no", async () => {
	setMachineFallback("stop");
	const env = install(() => {
		throw new Error("bridge offline");
	});
	try {
		const backend = new DesktopLlamaBackend();
		await assert.rejects(backend.initialize("qwen3.5-4b"), /bridge offline/);
	} finally {
		env.restore();
	}
});
