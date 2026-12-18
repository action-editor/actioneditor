/**
 * A plugin's AI backend, streaming: `emit(delta)` in the SDK (public/sdk/v1.js),
 * the `{ res, part }` message on the plugin's line (services/plugins/line.ts),
 * the host's transport (services/plugins/llm-backends.ts) and the backend's
 * caps (lib/llm/backends/plugin-backend.ts), through the engine.
 *
 * - pieces reach the caller's `onDelta` in order, then the final text;
 * - a function that only returns text works as before and sends no piece;
 * - a function that emits and returns nothing answers with the pieces joined;
 * - a stop tells the plugin, and what it emits or posts afterwards is dropped;
 * - a piece for a request that has ended is dropped;
 * - the caps on size, count and rate end the request;
 * - the page closing mid-answer ends the stream with an error.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { PLUGIN_AI_BACKEND_PERMISSION, parsePluginManifest } from "../lib/desktop/plugin-manifest";
import type { DesktopPluginInfo } from "../lib/desktop/bridge";
import { type PluginLLMBackendDef, type PluginLLMTransport, PLUGIN_LLM_LIMITS, registerPluginLLMBackend } from "../lib/llm/backends/plugin-backend";
import type { LLMBackendRef } from "../lib/llm/backends/types";
import { BrowserLLMEngine } from "../lib/llm/engine";
import { makePluginHandlers } from "../packages/actioneditor-editor/services/plugins/handlers";
import { PluginLine } from "../packages/actioneditor-editor/services/plugins/line";
import { clearPluginLLMBackends, PLUGIN_LLM_ABORT_EVENT, PLUGIN_LLM_REQUEST_EVENT, syncPluginLLMBackends } from "../packages/actioneditor-editor/services/plugins/llm-backends";

const SDK = readFileSync(new URL("../public/sdk/v1.js", import.meta.url), "utf8");
const ID = "com.example.brain";
const BACKEND_ID = "plugin-com-example-brain/main";

function plugin(): DesktopPluginInfo {
	const parsed = parsePluginManifest({
		id: ID,
		name: "Example Brain",
		version: "1.0.0",
		apiVersion: 1,
		author: "Example Co",
		main: "index.html",
		permissions: [PLUGIN_AI_BACKEND_PERMISSION],
		contributes: { llmBackends: [{ name: "main", label: "Example Brain", models: [{ id: "fast-1", label: "Fast" }] }] },
	});
	assert.ok(parsed.ok, parsed.ok ? "" : parsed.error);
	return {
		id: ID,
		name: "Example Brain",
		version: "1.0.0",
		enabled: true,
		hasPage: true,
		grants: [PLUGIN_AI_BACKEND_PERMISSION],
		permissions: [PLUGIN_AI_BACKEND_PERMISSION],
		contributes: parsed.manifest.contributes,
	} as DesktopPluginInfo;
}

interface Joined {
	// biome-ignore lint/suspicious/noExplicitAny: the SDK is a plain script
	api: Record<string, any>;
	info: DesktopPluginInfo;
	/** Everything the editor sent this page. */
	received: Array<Record<string, unknown>>;
	/** Everything the page sent the editor. */
	sent: Array<Record<string, unknown>>;
	/** The page posts a message itself, as one that does not use the SDK could. */
	post(message: unknown): void;
	close(): void;
}

/** One plugin's page: the real SDK in a fake window, joined to a real PluginLine with the editor's real handlers. */
function join(info: DesktopPluginInfo): Joined {
	const listeners: Record<string, Array<(event: unknown) => void>> = {};
	const parent = {};
	const win: Record<string, unknown> = {
		parent,
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			listeners[type] = listeners[type] ?? [];
			listeners[type].push(fn);
		},
	};
	new Function("window", "console", SDK)(win, { log: () => undefined, warn: () => undefined, error: () => undefined });
	// biome-ignore lint/suspicious/noExplicitAny: as above
	const api = win.actionEditor as Record<string, any>;
	// In order, each on a later turn, as a MessagePort delivers.
	let queue = Promise.resolve();
	const deliver = (fn: () => void) => {
		queue = queue.then(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).then(fn);
	};
	const received: Array<Record<string, unknown>> = [];
	const sent: Array<Record<string, unknown>> = [];
	const cleanups: Array<() => void> = [];
	const toEditor = (message: unknown) => {
		const copy = structuredClone(message) as Record<string, unknown>;
		sent.push(copy);
		deliver(() => line.receive(copy));
	};
	const pluginPort = {
		onmessage: null as null | ((event: { data: unknown }) => void),
		postMessage: toEditor,
	};
	const line: PluginLine = new PluginLine({
		grants: () => info.grants,
		post: (message) => {
			const copy = structuredClone(message) as Record<string, unknown>;
			received.push(copy);
			deliver(() => pluginPort.onmessage?.({ data: copy }));
		},
		handlers: makePluginHandlers({
			id: info.id,
			info: () => info,
			bridge: { version: "test", platform: "test" },
			plugins: {} as never,
			commands: () => [],
			setCommands: () => undefined,
			emit: (event, params) => line.emit(event, params),
			log: () => undefined,
			onClose: (cleanup) => cleanups.push(cleanup),
			request: (event, params, timeoutMs, onPart) => line.request(event, params, timeoutMs, onPart),
			showPanel: () => undefined,
			hidePanel: () => undefined,
		}),
	});
	for (const fn of listeners.message ?? []) fn({ source: parent, data: { type: "init" }, ports: [pluginPort] });
	return {
		api,
		info,
		received,
		sent,
		post: toEditor,
		close: () => {
			for (const cleanup of cleanups.splice(0)) cleanup();
			line.close();
		},
	};
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const parts = (page: Joined) => page.sent.filter((m) => m.part !== undefined).map((m) => (m.part as { text: string }).text);
const lastRequest = (page: Joined) => page.received.filter((m) => m.event === PLUGIN_LLM_REQUEST_EVENT).at(-1) as { req: number; params: { id: number; stream?: boolean } };

async function withEngine<T>(run: (engine: BrowserLLMEngine) => Promise<T>, backend: string = BACKEND_ID, model = "fast-1"): Promise<T> {
	BrowserLLMEngine._resetForTests();
	const engine = BrowserLLMEngine.getInstance();
	try {
		engine.setBackendAndModel(backend as LLMBackendRef, model);
		await engine.initialize();
		return await run(engine);
	} finally {
		engine.dispose();
		BrowserLLMEngine._resetForTests();
	}
}

function start(): Joined {
	clearPluginLLMBackends();
	const brain = join(plugin());
	syncPluginLLMBackends([brain.info]);
	return brain;
}

function end(brain: Joined): void {
	brain.close();
	clearPluginLLMBackends();
}

test("pieces reach the caller in order, before the final text", async () => {
	const brain = start();
	let handed: unknown = null;
	await brain.api.ai.onComplete(async (request: Record<string, unknown>, _signal: AbortSignal, emit: (delta: string) => void) => {
		handed = { ...request, emit: typeof emit };
		for (const piece of ["Hel", "lo ", "the", "re"]) {
			emit(piece);
			// Longer than the SDK holds pieces for, so each crosses on its own.
			await wait(45);
		}
		// Ignored: not text, or empty.
		emit(42 as never);
		emit("");
		return { text: "Hello there", usage: { inputTokens: 1, outputTokens: 4 } };
	});
	await withEngine(async (engine) => {
		const seen: string[] = [];
		let textAtEnd = "";
		const answer = await engine.complete("hi", {
			onDelta: (text) => {
				seen.push(text);
				textAtEnd = seen.join("");
			},
		});
		assert.equal(answer, "Hello there");
		assert.deepEqual(seen, ["Hel", "lo ", "the", "re"]);
		assert.equal(textAtEnd, "Hello there", "every piece came before the answer");
	});
	assert.deepEqual(handed, { backend: "main", model: "fast-1", prompt: "hi", json: false, emit: "function" }, "the function is not handed the line's own fields");
	assert.equal(lastRequest(brain).params.stream, true, "the editor says it takes pieces");
	assert.deepEqual(parts(brain), ["Hel", "lo ", "the", "re"]);
	// Each piece carries the request's own number on the line.
	assert.ok(brain.sent.filter((m) => m.part !== undefined).every((m) => m.res === lastRequest(brain).req));
	end(brain);
});

test("pieces emitted at once are sent together, in order, and a caller's failing onDelta does not lose the answer", async () => {
	const brain = start();
	await brain.api.ai.onComplete(async (_request: unknown, _signal: AbortSignal, emit: (delta: string) => void) => {
		for (const ch of "abcdefghij") emit(ch);
		return "abcdefghij";
	});
	await withEngine(async (engine) => {
		const seen: string[] = [];
		const answer = await engine.complete("hi", {
			onDelta: (text) => {
				seen.push(text);
				throw new Error("the display broke");
			},
		});
		assert.equal(answer, "abcdefghij");
		assert.equal(seen.join(""), "abcdefghij");
		assert.equal(seen.length, 1, "ten pieces crossed as one message");
	});
	end(brain);
});

test("a function that only returns text works as before and sends no piece; one that emits and returns nothing answers with the pieces joined", async () => {
	const brain = start();
	// SDK v1 style: two arguments, a string back.
	await brain.api.ai.onComplete(async (request: { prompt: string }, _signal: AbortSignal) => `echo: ${request.prompt}`);
	await withEngine(async (engine) => {
		const seen: string[] = [];
		assert.equal(await engine.complete("hi", { onDelta: (t) => seen.push(t) }), "echo: hi");
		assert.deepEqual(seen, []);
		// And with no onDelta at all.
		assert.equal(await engine.complete("again"), "echo: again");
	});
	assert.deepEqual(parts(brain), []);

	await brain.api.ai.onComplete(async (_request: unknown, _signal: AbortSignal, emit: (delta: string) => void) => {
		emit("one ");
		emit("two");
	});
	await withEngine(async (engine) => {
		const seen: string[] = [];
		assert.equal(await engine.complete("hi", { onDelta: (t) => seen.push(t) }), "one two");
		assert.equal(seen.join(""), "one two");
	});
	// Nothing emitted and nothing returned is still no answer.
	await brain.api.ai.onComplete(async () => undefined);
	await withEngine(async (engine) => {
		await assert.rejects(engine.complete("hi"), /could not answer: ai\.onComplete: answer with text, or with \{ text \}\./);
	});
	end(brain);
});

test("an editor that does not say it takes pieces is sent the answer only", async () => {
	// The SDK alone, asked the way an editor before streaming asked: no `stream` in the request.
	const listeners: Record<string, Array<(event: unknown) => void>> = {};
	const parent = {};
	const win: Record<string, unknown> = {
		parent,
		addEventListener: (type: string, fn: (event: unknown) => void) => {
			listeners[type] = listeners[type] ?? [];
			listeners[type].push(fn);
		},
	};
	new Function("window", "console", SDK)(win, { log: () => undefined, warn: () => undefined, error: () => undefined });
	// biome-ignore lint/suspicious/noExplicitAny: the SDK is a plain script
	const api = win.actionEditor as Record<string, any>;
	const sent: Array<Record<string, unknown>> = [];
	const port = {
		onmessage: null as null | ((event: { data: unknown }) => void),
		postMessage: (message: Record<string, unknown>) => {
			sent.push(message);
			// The editor's answer to the ai.onComplete call itself.
			if (message.method === "ai.onComplete") setTimeout(() => port.onmessage?.({ data: { id: message.id, result: null } }), 0);
		},
	};
	for (const fn of listeners.message ?? []) fn({ source: parent, data: { type: "init" }, ports: [port] });
	await api.ai.onComplete(async (_request: unknown, _signal: AbortSignal, emit: (delta: string) => void) => {
		emit("a");
		await wait(45);
		emit("b");
		return "ab";
	});
	port.onmessage?.({ data: { req: 7, event: "ai.complete", params: { id: 1, backend: "main", model: "fast-1", prompt: "hi", json: false } } });
	await wait(120);
	const answers = sent.filter((m) => m.res === 7);
	assert.deepEqual(answers, [{ res: 7, result: { text: "ab" } }]);
});

test("a stop tells the plugin; what it emits or posts afterwards is dropped", async () => {
	const brain = start();
	let emitLater: (delta: string) => void = () => undefined;
	let aborted = false;
	let finishHandler: (text: string) => void = () => undefined;
	await brain.api.ai.onComplete(
		(_request: unknown, signal: AbortSignal, emit: (delta: string) => void) =>
			new Promise<string>((resolve) => {
				emitLater = emit;
				finishHandler = resolve;
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				emit("first");
			}),
	);
	await withEngine(async (engine) => {
		const seen: string[] = [];
		const stop = new AbortController();
		const pending = engine.complete("a long question", { signal: stop.signal, onDelta: (t) => seen.push(t) });
		const outcome = assert.rejects(pending, /Stopped/);
		await wait(100);
		assert.deepEqual(seen, ["first"]);
		stop.abort();
		await outcome;
		await wait(30);
		assert.equal(aborted, true, "the function's signal aborted");
		assert.equal(brain.received.filter((m) => m.event === PLUGIN_LLM_ABORT_EVENT).length, 1);

		// Through the SDK: emit does nothing after the stop.
		const before = parts(brain).length;
		emitLater("late");
		await wait(80);
		assert.equal(parts(brain).length, before, "the SDK sent nothing");
		// Posted by the page itself while the line still waits for its answer: dropped by the editor.
		brain.post({ res: lastRequest(brain).req, part: { text: "later still" } });
		await wait(30);
		assert.deepEqual(seen, ["first"]);
		// The plugin's own answer, late, is dropped too.
		finishHandler("too late");
		await wait(30);
		assert.deepEqual(seen, ["first"]);
		assert.equal(engine.status, "ready");
	});
	end(brain);
});

test("a piece for a request that has ended, or for none, is dropped", async () => {
	const brain = start();
	let emitLater: (delta: string) => void = () => undefined;
	await brain.api.ai.onComplete(async (_request: unknown, _signal: AbortSignal, emit: (delta: string) => void) => {
		emitLater = emit;
		emit("only");
		return "only";
	});
	await withEngine(async (engine) => {
		const seen: string[] = [];
		assert.equal(await engine.complete("one", { onDelta: (t) => seen.push(t) }), "only");
		assert.deepEqual(seen, ["only"]);
		const req = lastRequest(brain).req;
		// The function emits after it answered.
		const before = parts(brain).length;
		emitLater("late");
		await wait(80);
		assert.equal(parts(brain).length, before);
		// The page posts for the finished request, and for one that never was.
		brain.post({ res: req, part: { text: "late" } });
		brain.post({ res: req + 1000, part: { text: "nobody asked" } });
		await wait(30);
		assert.deepEqual(seen, ["only"]);

		// A second request does not get the first one's pieces.
		const second: string[] = [];
		assert.equal(await engine.complete("two", { onDelta: (t) => second.push(t) }), "only");
		assert.deepEqual(second, ["only"]);
		assert.notEqual(lastRequest(brain).req, req);
	});
	end(brain);
});

/** A page that posts its pieces itself, as fast as it likes, then waits. */
function flood(brain: Joined, piece: unknown, count: number): { ready: Promise<unknown>; asked: Promise<void>; signal: () => AbortSignal | null } {
	let handed: AbortSignal | null = null;
	let wasAsked: () => void = () => undefined;
	const asked = new Promise<void>((resolve) => {
		wasAsked = resolve;
	});
	const ready: Promise<unknown> = brain.api.ai.onComplete(
		(_request: unknown, signal: AbortSignal) =>
			new Promise<string>(() => {
				handed = signal;
				const req = lastRequest(brain).req;
				for (let i = 0; i < count; i++) brain.post({ res: req, part: piece });
				wasAsked();
			}),
	);
	// `ready`: the editor has heard that this page answers AI requests.
	return { ready, asked, signal: () => handed };
}

test("the caps: too many pieces at once, too many in all, and too much text end the request and stop the plugin", async () => {
	assert.equal(PLUGIN_LLM_LIMITS.maxChunks, 20_000);
	assert.equal(PLUGIN_LLM_LIMITS.maxChunksPerSecond, 200);

	// The real limits, the real line: 300 pieces at once is over 200 a second.
	const brain = start();
	const flooding = flood(brain, { text: "x" }, 300);
	await flooding.ready;
	await withEngine(async (engine) => {
		const seen: string[] = [];
		await assert.rejects(engine.complete("hi", { onDelta: (t) => seen.push(t) }), /^Error: The plugin "Example Brain" sent its answer in too many pieces, or too fast\.$/);
		// 200 at once, and what the bucket got back while the messages crossed.
		const passed = seen.length;
		assert.ok(passed >= 200 && passed < 300, `${passed} pieces were passed on before the cap`);
		await wait(200);
		assert.equal(seen.length, passed, "and nothing after it");
		assert.equal(flooding.signal()?.aborted, true, "the plugin was told to stop");
		assert.equal(engine.status, "ready");
	});
	end(brain);

	// Pieces that hold nothing, or no text, count too.
	const empty = start();
	await flood(empty, { text: "" }, 300).ready;
	await withEngine(async (engine) => {
		await assert.rejects(engine.complete("hi"), /too many pieces/);
	});
	end(empty);
	const junk = start();
	await flood(junk, 7, 300).ready;
	await withEngine(async (engine) => {
		await assert.rejects(engine.complete("hi"), /too many pieces/);
	});
	end(junk);

	// The count in all and the size, with small limits on the backend itself.
	const DEF: PluginLLMBackendDef = { id: "plugin-acme-llm/caps", label: "Acme", models: [{ id: "m", label: "M" }] };
	let stopped: AbortSignal | null = null;
	const slow: PluginLLMTransport = {
		request: async (_input, onDelta, signal) => {
			stopped = signal;
			for (let i = 0; i < 50 && !signal.aborted; i++) {
				onDelta("0123456789");
				await wait(1);
			}
			return { text: "short" };
		},
	};
	let off = registerPluginLLMBackend(DEF, slow, { maxChunks: 5, maxChunksPerSecond: 10_000 });
	await withEngine(
		async (engine) => {
			const seen: string[] = [];
			await assert.rejects(engine.complete("hi", { onDelta: (t) => seen.push(t) }), /too many pieces/);
			assert.equal(seen.length, 5);
			assert.equal((stopped as AbortSignal | null)?.aborted, true);
		},
		DEF.id,
		"m",
	);
	off();
	off = registerPluginLLMBackend(DEF, slow, { maxReplyChars: 35, maxChunksPerSecond: 10_000 });
	await withEngine(
		async (engine) => {
			const seen: string[] = [];
			await assert.rejects(engine.complete("hi", { onDelta: (t) => seen.push(t) }), /sent a longer answer than is accepted \(35 characters at most\)\./);
			assert.equal(seen.length, 3, "the piece that went over was not passed on");
		},
		DEF.id,
		"m",
	);
	off();
	// A slow stream under the rate is not cut off: the bucket refills.
	off = registerPluginLLMBackend(
		DEF,
		{
			request: async (_input, onDelta) => {
				for (let i = 0; i < 12; i++) {
					onDelta("ab");
					await wait(15);
				}
				return { text: "ab".repeat(12) };
			},
		},
		{ maxChunksPerSecond: 100 },
	);
	await withEngine(
		async (engine) => {
			const seen: string[] = [];
			assert.equal(await engine.complete("hi", { onDelta: (t) => seen.push(t) }), "ab".repeat(12));
			assert.equal(seen.length, 12);
		},
		DEF.id,
		"m",
	);
	off();
});

test("the page closing mid-answer ends the stream with an error; so does the request's time running out", async () => {
	const brain = start();
	await brain.api.ai.onComplete(
		(_request: unknown, _signal: AbortSignal, emit: (delta: string) => void) =>
			new Promise<string>(() => {
				emit("half an ans");
			}),
	);
	await withEngine(async (engine) => {
		const seen: string[] = [];
		const pending = engine.complete("hi", { onDelta: (t) => seen.push(t) });
		const outcome = assert.rejects(pending, /^Error: The plugin "Example Brain" could not answer: The plugin is not running\.$/);
		await wait(100);
		assert.deepEqual(seen, ["half an ans"]);
		// Switched off, reloaded or crashed: the broker closes the page's line.
		brain.close();
		await outcome;
		assert.deepEqual(seen, ["half an ans"]);
		assert.equal(engine.status, "ready");
		// And the next request says the plugin is not there.
		await assert.rejects(engine.complete("again"), /it is not running, or its page has not started answering AI requests\./);
	});
	clearPluginLLMBackends();

	const DEF: PluginLLMBackendDef = { id: "plugin-acme-llm/slow", label: "Acme", models: [{ id: "m", label: "M" }] };
	let late: (text: string) => void = () => undefined;
	const off = registerPluginLLMBackend(
		DEF,
		{
			request: (_input, onDelta) =>
				new Promise(() => {
					late = onDelta;
					onDelta("begun");
				}),
		},
		{ timeoutMs: 40 },
	);
	await withEngine(
		async (engine) => {
			const seen: string[] = [];
			await assert.rejects(engine.complete("hi", { onDelta: (t) => seen.push(t) }), /did not answer within 1 seconds\./);
			late("after the time ran out");
			assert.deepEqual(seen, ["begun"]);
		},
		DEF.id,
		"m",
	);
	off();
});
