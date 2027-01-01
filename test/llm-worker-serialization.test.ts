import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

/**
 * Regression tests for the request queue in public/wllama/llm-worker.js.
 *
 * A single wllama instance has one shared result queue. `self.onmessage` being
 * `async` does not serialize handlers, so a caller that fans out — clip scoring
 * issues six `complete` calls at once per clip — used to run six concurrent
 * `createChatCompletion()` calls against that one instance. One drained the
 * queue and the rest got `null` back, which the worker then read `.choices` off:
 * "Cannot read properties of null". Each rejection was in turn treated as a dead
 * backend, so five concurrent teardowns disposed the working worker and clip
 * detection stopped after the first chunk.
 *
 * And of an engine that runs full: the worker loads the model again before that
 * happens. Before, one such engine failed every later question until the page
 * was reloaded.
 */

interface WorkerMessage {
	type: string;
	content?: string;
	message?: string;
	requestId?: number;
	calculating?: boolean;
	ended?: boolean;
}

/** wllama's inner worker, where the model's program runs. It answers what has no id, unless it is calculating. */
class FakeProgram extends EventTarget {
	calculating = false;
	terminated = false;
	postMessage(data: unknown): void {
		if (!this.calculating) this.say({ verb: "console.error", args: ["callbackId is required", data] });
	}
	say(data: Record<string, unknown>): void {
		this.dispatchEvent(new MessageEvent("message", { data }));
	}
	terminate(): void {
		this.terminated = true;
	}
}

interface Harness {
	send: (data: Record<string, unknown>) => void;
	messages: WorkerMessage[];
	/** Highest number of createChatCompletion calls ever in flight at once. */
	maxConcurrent: () => number;
	callCount: () => number;
	/** How often the model was loaded. */
	loads: () => number;
	program: FakeProgram;
	/** What the worker does every few seconds, now. */
	tick: () => void;
	/** Resolves once every message sent so far has been handled. */
	settle: () => Promise<void>;
}

/** One loaded copy of the model, as a test's `completion` sees it. */
interface FakeEngine {
	proxy: { worker: FakeProgram; heapBytes?: number };
	dead: boolean;
}

const MB = 1024 * 1024;

/** The queue marker's requestId prefix; its "unknown type" reply is dropped from `messages`. */
const SETTLE_PREFIX = "__settle__";

/**
 * Run the real worker script in a sandbox. The only edit is swapping its dynamic
 * `import()` of the wllama bundle for a stub — the message queue under test runs
 * verbatim.
 */
function createWorker(
	completion: (callIndex: number, request: Record<string, unknown>, engine: FakeEngine) => unknown,
	opts: { delayMs?: number; startMb?: number; clock?: { now: number }; load?: (load: number) => unknown; fetch?: () => Promise<Response> } = {},
): Harness {
	const delayMs = opts.delayMs ?? 5;
	const messages: WorkerMessage[] = [];
	let inFlight = 0;
	let maxConcurrent = 0;
	let callCount = 0;
	let loads = 0;
	const program = new FakeProgram();
	const ticks = new Set<() => void>();

	class FakeWllama implements FakeEngine {
		proxy = { worker: program, heapBytes: opts.startMb === undefined ? undefined : opts.startMb * MB };
		dead = false;
		isModelLoaded() {
			return true;
		}
		async loadModelFromUrl() {
			loads += 1;
			await opts.load?.(loads);
		}
		async exit() {}
		async createChatCompletion(request: Record<string, unknown>) {
			inFlight += 1;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			const index = callCount++;
			try {
				await new Promise((r) => setTimeout(r, delayMs));
				return completion(index, request, this);
			} finally {
				inFlight -= 1;
			}
		}
	}

	const sandbox: Record<string, unknown> = {
		console,
		setTimeout,
		clearTimeout,
		setInterval: (fn: () => void) => {
			ticks.add(fn);
			return fn;
		},
		clearInterval: (fn: () => void) => ticks.delete(fn),
		Promise,
		Error,
		// A cancel from the work list trips wllama's abortSignal (833e73af); a vm
		// context has no web globals, so the worker's AbortController comes from here.
		AbortController,
		...(opts.clock ? { Date: { now: () => opts.clock?.now } } : {}),
		...(opts.fetch ? { fetch: opts.fetch, URL, Blob } : {}),
		location: { href: "http://localhost/wllama/llm-worker.js" },
		__testWllamaModule: { Wllama: FakeWllama },
	};
	sandbox.self = sandbox;
	const settleWaiters = new Map<string, () => void>();
	sandbox.postMessage = (msg: WorkerMessage) => {
		const id = typeof msg.requestId === "string" ? msg.requestId : "";
		if (id.startsWith(SETTLE_PREFIX)) {
			settleWaiters.get(id)?.();
			settleWaiters.delete(id);
			return;
		}
		messages.push(msg);
	};

	let src = readFileSync(join(process.cwd(), "public/wllama/llm-worker.js"), "utf8");
	const importLine = 'const mod = await import(import.meta.url.replace("llm-worker.js", "wllama.esm.js"));';
	assert.ok(src.includes(importLine), "worker still loads wllama via dynamic import");
	src = src.replace(importLine, "const mod = self.__testWllamaModule;");

	vm.createContext(sandbox);
	vm.runInContext(src, sandbox);

	const onmessage = sandbox.onmessage as (e: { data: unknown }) => void;

	return {
		send: (data) => onmessage({ data }),
		messages,
		maxConcurrent: () => maxConcurrent,
		callCount: () => callCount,
		loads: () => loads,
		program,
		tick: () => {
			for (const fn of ticks) fn();
		},
		settle: async () => {
			// The worker funnels every message through one promise chain, so a
			// marker sent now is answered (as "unknown type") only after everything
			// before it has run. Waiting for that reply is exact under any load;
			// the old "output stopped changing for 25 ms" check was not.
			const id = `${SETTLE_PREFIX}${++settleSeq}`;
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error("worker queue did not drain within 10 s")), 10_000);
				settleWaiters.set(id, () => {
					clearTimeout(timer);
					resolve();
				});
				onmessage({ data: { type: "settle-marker", requestId: id } });
			});
		},
	};
}

let settleSeq = 0;

const okCompletion = (i: number) => ({
	choices: [{ message: { content: `answer-${i}` } }],
});

const ask = (requestId: number, prompt = "") => ({ type: "complete", messages: [{ role: "user", content: prompt }], requestId });
const promptOf = (request: Record<string, unknown>) => (request.messages as Array<{ content: string }>)[0].content;

/** An engine whose memory grows with every question and that never works again once it is full, as wllama 3.4.1's does. */
const growing = (stepMb: (prompt: string) => number) => (i: number, request: Record<string, unknown>, engine: FakeEngine) => {
	const used = (engine.proxy.heapBytes ?? 0) + stepMb(promptOf(request)) * MB;
	engine.dead ||= used > 4096 * MB;
	if (engine.dead) throw new Error("Invalid magic number");
	engine.proxy.heapBytes = used;
	return okCompletion(i);
};

async function main() {
	// ── 1. Six fanned-out completions run one at a time and all get answers ───
	{
		const w = createWorker(okCompletion);
		w.send({ type: "init", modelUrl: "m.gguf" });
		for (let i = 0; i < 6; i++) {
			w.send({ type: "complete", messages: [], requestId: i });
		}
		await w.settle();

		assert.equal(
			w.maxConcurrent(),
			1,
			`only one inference may touch the shared wllama instance at a time (worker posted: ${JSON.stringify(
				w.messages.filter((m) => m.type === "error"),
			)})`,
		);
		assert.equal(w.callCount(), 6, "every request still runs");

		const errors = w.messages.filter((m) => m.type === "error");
		assert.deepEqual(errors, [], "no request fails");

		const results = w.messages.filter((m) => m.type === "result");
		assert.equal(results.length, 6);
		assert.deepEqual(
			results.map((r) => r.requestId),
			[0, 1, 2, 3, 4, 5],
			"each requestId gets its own result",
		);
		assert.deepEqual(
			results.map((r) => r.content),
			["answer-0", "answer-1", "answer-2", "answer-3", "answer-4", "answer-5"],
			"results are not crossed between requests",
		);
	}

	// ── 2. A null completion reports the real cause, not a TypeError ──────────
	{
		const w = createWorker(() => null);
		w.send({ type: "init", modelUrl: "m.gguf" });
		w.send({ type: "complete", messages: [], requestId: 7 });
		await w.settle();

		const errors = w.messages.filter((m) => m.type === "error");
		assert.equal(errors.length, 1, "the failure surfaces as an error message");
		assert.equal(errors[0].requestId, 7, "attributed to the right request");
		assert.match(
			String(errors[0].message),
			/no result/i,
			"names the empty completion queue instead of reading .choices off null",
		);
		assert.doesNotMatch(
			String(errors[0].message),
			/Cannot read propert/i,
			"must not be an opaque TypeError",
		);
	}

	// ── 3. One failure does not poison the requests behind it ─────────────────
	{
		const w = createWorker((i) => (i === 0 ? null : okCompletion(i)));
		w.send({ type: "init", modelUrl: "m.gguf" });
		w.send({ type: "complete", messages: [], requestId: 0 });
		w.send({ type: "complete", messages: [], requestId: 1 });
		await w.settle();

		assert.equal(w.messages.filter((m) => m.type === "error").length, 1);
		const results = w.messages.filter((m) => m.type === "result");
		assert.equal(results.length, 1, "the queue keeps draining after an error");
		assert.equal(results[0].requestId, 1);
	}

	// ── 4. dispose waits its turn instead of yanking the instance mid-call ────
	{
		const w = createWorker(okCompletion);
		w.send({ type: "init", modelUrl: "m.gguf" });
		w.send({ type: "complete", messages: [], requestId: 0 });
		w.send({ type: "dispose" });
		await w.settle();

		const order = w.messages.map((m) => m.type);
		const resultAt = order.indexOf("result");
		const disposedAt = order.indexOf("disposed");
		assert.ok(resultAt >= 0, "the in-flight completion finished");
		assert.ok(disposedAt >= 0, "dispose ran");
		assert.ok(
			resultAt < disposedAt,
			"dispose must not interleave with an in-flight completion",
		);
		assert.deepEqual(
			w.messages.filter((m) => m.type === "error"),
			[],
			"the completion was not killed by the dispose behind it",
		);
	}

	// ── 5. A model at work says so, and a stop still reaches it ────────────────
	{
		const clock = { now: 1_000 };
		const asked: boolean[] = [];
		let sent = "";
		const w = createWorker(
			(i, request) => {
				// wllama writes the request out as JSON, and reads the signal before every step.
				sent = JSON.stringify(request);
				const signal = request.abortSignal as { aborted: boolean };
				asked.push(signal.aborted);
				clock.now += 2_100;
				asked.push(signal.aborted);
				clock.now += 500;
				asked.push(signal.aborted);
				w.send({ type: "abort", requestId: 7 });
				asked.push(signal.aborted);
				return okCompletion(i);
			},
			{ clock },
		);
		w.send({ type: "init", modelUrl: "m.gguf" });
		w.send({ type: "complete", messages: [], requestId: 7 });
		await w.settle();

		assert.deepEqual(asked, [false, false, false, true], "the stop is seen at the next step");
		const working = w.messages.filter((m) => m.type === "working");
		assert.deepEqual(working.map((m) => m.requestId), [7], "told once in two seconds, and by which request");
		assert.ok(sent.includes('"messages"') && !sent.includes("abortSignal"), "the signal is no part of the request");
	}

	// ── 6. While an answer is under way the page hears whether the program calculates or waits ──
	{
		const w = createWorker((i) => {
			w.tick(); // nothing is known yet
			w.tick(); // it answered: it waits, for the graphics chip or for nothing
			w.program.calculating = true;
			w.tick(); // it had answered the last one
			w.tick(); // and not this one: it calculates
			w.program.say({ verb: "console.error", args: ["callbackId is required", { verb: "ping" }] });
			w.tick(); // done, it got round to it
			return okCompletion(i);
		});
		w.send({ type: "init", modelUrl: "m.gguf" });
		w.send({ type: "complete", messages: [], requestId: 3 });
		await w.settle();
		assert.deepEqual(
			w.messages.filter((m) => m.type === "pulse").map((m) => m.calculating),
			[false, false, false, true, false],
		);
		w.tick();
		assert.equal(w.messages.filter((m) => m.type === "pulse").length, 5, "nothing under way, nothing said");
	}

	// ── 7. A program that ended is not asked again: wllama never answers for it ──
	{
		const w = createWorker((i) => {
			if (i === 0) return okCompletion(i);
			w.program.say({ verb: "signal.abort", args: ["abort", "out of memory", ""] });
			throw new Error("(ABORT) out of memory");
		});
		w.send({ type: "init", modelUrl: "m.gguf" });
		for (const requestId of [0, 1, 2]) w.send({ type: "complete", messages: [], requestId });
		await w.settle();
		assert.equal(w.callCount(), 2, "the third would have waited for ever");
		assert.deepEqual(
			w.messages.filter((m) => m.type === "error").map((m) => [m.requestId, m.ended, m.message]),
			[
				[1, true, "the model's program ended: out of memory"],
				[2, true, "the model's program ended: out of memory"],
			],
		);

		const one = createWorker((i) => {
			if (i > 0) return okCompletion(i);
			one.program.say({ verb: "signal.abort", args: ["exception", "bad prompt", ""] });
			throw new Error("bad prompt");
		});
		one.send({ type: "init", modelUrl: "m.gguf" });
		for (const requestId of [0, 1]) one.send({ type: "complete", messages: [], requestId });
		await one.settle();
		assert.deepEqual(
			one.messages.filter((m) => m.requestId !== undefined).map((m) => [m.type, m.ended]),
			[
				["error", undefined],
				["result", undefined],
			],
			"an exception is one question's: the program goes on",
		);
	}

	// ── 8. An answer that goes round in circles ends ──
	{
		let steps = 0;
		const w = createWorker((_, request) => {
			const signal = request.abortSignal as { aborted: boolean };
			while (!signal.aborted && steps < 100_000) steps++;
			throw new Error("Operation aborted");
		});
		w.send({ type: "init", modelUrl: "m.gguf" });
		w.send({ type: "complete", messages: [], options: { maxTokens: 320 }, requestId: 0 });
		await w.settle();
		assert.equal(steps, 2_320, "its words, and a prompt far longer than any model here takes");
		const [error] = w.messages.filter((m) => m.type === "error");
		assert.deepEqual([error.ended, error.message], [true, "the model goes round in circles"]);
	}

	// ── 9. A model that is read from the disk says so, and one that stands still can be ended ──
	{
		const clock = { now: 1_000_000 };
		const w = createWorker(okCompletion, {
			clock,
			load: () => {
				for (let piece = 0; piece < 5; piece++) {
					clock.now += 1_100;
					w.program.say({ verb: "fs.read_req", args: ["model.gguf", piece, 1] });
				}
				w.program.say({ verb: "console.log", args: ["a line of its log"] });
				w.tick();
				return new Promise(() => {});
			},
		});
		w.send({ type: "init", modelUrl: "m.gguf" });
		// The program is heard from the first look on: the load brings it up part-way.
		await new Promise((r) => setTimeout(r, 20));
		assert.deepEqual(w.messages.map((m) => m.type), ["progress", "pulse"]);
		for (let piece = 0; piece < 5; piece++) {
			clock.now += 1_100;
			w.program.say({ verb: "fs.read_req", args: ["model.gguf", piece, 1] });
		}
		w.program.say({ verb: "console.log", args: ["a line of its log"] });
		assert.deepEqual(w.messages.slice(2).map((m) => [m.type, m.requestId]), [
			["working", undefined],
			["working", undefined],
			["working", undefined],
		]);
		w.send({ type: "end" });
		assert.equal(w.program.terminated, true, "at once, though the load holds the queue");
	}

	// ── 10. A long conversation does not fill the engine ──
	{
		// Qwen 3.5 4B as measured: 1,209 MB loaded, up to 313 MB more per question.
		const w = createWorker(growing(() => 250), { startMb: 1209, delayMs: 0 });
		w.send({ type: "init", modelUrl: "m.gguf" });
		for (let i = 0; i < 40; i++) w.send(ask(i));
		await w.settle();
		assert.equal(w.messages.filter((m) => m.type === "result").length, 40, "every question is answered");
		assert.equal(w.callCount(), 40, "none was asked of a full engine");
		assert.ok(w.loads() > 1 && w.loads() <= 5, `loaded again now and then, not for every question: ${w.loads()} loads`);
		assert.equal(w.messages.filter((m) => m.type === "init-done").length, 1, "the page hears of the first load only");
	}

	// ── 11. A model that leaves little room still gets some use out of each load ──
	{
		const w = createWorker(growing(() => 60), { startMb: 3700, delayMs: 0 });
		w.send({ type: "init", modelUrl: "m.gguf" });
		for (let i = 0; i < 12; i++) w.send(ask(i));
		await w.settle();
		assert.equal(w.messages.filter((m) => m.type === "result").length, 12);
		assert.ok(w.loads() <= 3, `${w.loads()} loads for 12 questions`);
	}

	// ── 12. An engine that broke all the same is reported as gone, for the page to load the model anew ──
	{
		const reported = async (w: Harness, ...prompts: string[]) => {
			w.send({ type: "init", modelUrl: "m.gguf" });
			for (const [i, prompt] of prompts.entries()) w.send(ask(i, prompt));
			await w.settle();
			return w.messages.filter((m) => m.requestId !== undefined && m.type !== "working").map((m) => [m.type, m.ended, m.message]);
		};
		const full = createWorker(growing((prompt) => (prompt === "long" ? 2600 : 250)), { startMb: 1209 });
		const gone = ["error", true, "the model's program broke: Invalid magic number"];
		assert.deepEqual(await reported(full, "a", "b", "long", "c"), [["result", undefined, undefined], ["result", undefined, undefined], gone, gone]);
		assert.equal(full.callCount(), 3, "nothing more is asked of it");

		const crashed = createWorker(() => {
			throw Object.assign(new Error("memory access out of bounds"), { name: "RuntimeError" });
		});
		assert.deepEqual(await reported(crashed, "a"), [["error", true, "the model's program broke: memory access out of bounds"]]);

		const noRoom = createWorker(growing(() => 1200), {
			startMb: 1209,
			load: (load) => {
				if (load === 2) throw new Error("no room on the graphics chip");
			},
		});
		assert.deepEqual((await reported(noRoom, "a", "b", "c")).slice(1), [
			["result", undefined, undefined],
			["error", true, "the model did not load again: no room on the graphics chip"],
		]);
	}

	// ── 13. A question the model cannot take is no reason to load it again ──
	{
		const w = createWorker(
			(i, request) => {
				if (promptOf(request) === "too long") throw Object.assign(new Error("exceeds the context size"), { type: "inference_error" });
				if (promptOf(request) === "refused") throw new Error("Invalid magic number");
				return okCompletion(i);
			},
			{ startMb: 1209 },
		);
		w.send({ type: "init", modelUrl: "m.gguf" });
		for (const [i, prompt] of ["refused", "refused", "a", "too long", "b"].entries()) w.send(ask(i, prompt));
		await w.settle();
		assert.deepEqual(w.messages.filter((m) => m.type === "error").map((m) => [m.requestId, m.ended]), [[0, undefined], [1, undefined], [3, undefined]]);
		assert.equal(w.loads(), 1);
	}

	// ── 14. A question stopped while it waits is never asked ──
	{
		const w = createWorker(okCompletion);
		w.send({ type: "init", modelUrl: "m.gguf" });
		for (let i = 0; i < 3; i++) w.send(ask(i));
		w.send({ type: "abort", requestId: 1 });
		await w.settle();
		assert.deepEqual(w.messages.filter((m) => m.type === "result").map((m) => m.requestId), [0, 2]);
		assert.equal(w.callCount(), 2);
	}

	// ── 15. The vendored wllama tells how much memory its engine uses ──
	{
		// Two lines of ours in wllama's own file: an upgrade has to bring them along.
		const runtime = readFileSync(join(process.cwd(), "public/wllama/wllama.esm.js"), "utf8");
		assert.ok(runtime.includes("msg({ callbackId, result: outputBuffer, heap: getHeapU8().byteLength }"), "the inner worker sends it with each answer");
		assert.ok(runtime.includes("if (e.data.heap) this.heapBytes = e.data.heap;"), "the proxy keeps it for llm-worker.js");

		// Changed here, so it goes with the site: from storage, the live site went on with the file from before.
		const { readSplit, splitOf } = await import("../scripts/tanstack/asset-split-check.mjs");
		assert.equal(splitOf("wllama/wllama.esm.js", readSplit()), "ship");
		assert.equal(splitOf("wllama/wllama.wasm", readSplit()), "remote");
	}

	// ── 16. Without room to save it, the model comes into memory: an error page is refused there too ──
	{
		const ERROR_PAGE = "<!doctype html><title>Sorry</title>";
		for (const [status, said] of [
			[429, "model download: HTTP 429 from huggingface.co"],
			[200, "model download: not a model file from huggingface.co"],
		] as const) {
			const w = createWorker(okCompletion, {
				load: () => {
					throw new Error("No space available for this operation");
				},
				fetch: async () => new Response(ERROR_PAGE, { status }),
			});
			w.send({ type: "init", modelUrl: "https://huggingface.co/a/b/resolve/main/c.gguf" });
			await w.settle();
			assert.deepEqual(w.messages.filter((m) => m.type === "error").map((m) => m.message), [said]);
		}
	}

	// ── 17. What the questions of a message begin with is read on its own, once for each load ──
	{
		const asked: Array<{ said: string[]; words: unknown; form: boolean }> = [];
		const w = createWorker(
			(i, request, engine) => {
				asked.push({ said: (request.messages as Array<{ content: string }>).map(({ content }) => content), words: request.max_tokens, form: Boolean(request.response_format) });
				return growing((prompt) => (prompt === "fills it" ? 2600 : 1))(i, request, engine);
			},
			{ startMb: 1209, delayMs: 0 },
		);
		const about = (requestId: number, content: string, beginning = "TOOLS ", system = "You help.") => w.send({
			type: "complete",
			requestId,
			messages: [{ role: "system", content: system }, { role: "user", content }],
			options: { maxTokens: 300, schema: { type: "object" }, beginning },
		});
		const last = () => asked.splice(0).map(({ said, words, form }) => [...said, words, form]);
		w.send({ type: "init", modelUrl: "m.gguf" });
		about(0, "TOOLS one");
		about(1, "TOOLS two");
		await w.settle();
		assert.deepEqual(last(), [
			["You help.", "TOOLS ", 1, false],
			["You help.", "TOOLS one", 300, true],
			["You help.", "TOOLS two", 300, true],
		]);
		assert.deepEqual(w.messages.filter((m) => m.type === "result").map((m) => m.requestId), [0, 1], "one answer each");
		// Another beginning, or other words before it: that is not what was read. Nor is it read when the question begins otherwise.
		about(2, "TOOLS three", "TOOLS ", "You help more.");
		about(3, "Other words");
		await w.settle();
		assert.deepEqual(last(), [
			["You help more.", "TOOLS ", 1, false],
			["You help more.", "TOOLS three", 300, true],
			["You help.", "Other words", 300, true],
		]);
		// The model was loaded again: it knows nothing any more.
		w.send(ask(4, "fills it"));
		about(5, "TOOLS four", "TOOLS ", "You help more.");
		await w.settle();
		assert.equal(w.loads(), 2);
		assert.deepEqual(last().slice(1), [
			["You help more.", "TOOLS ", 1, false],
			["You help more.", "TOOLS four", 300, true],
		]);

		// It fails on its own: the question is asked all the same.
		const picky = createWorker((i, request) => {
			if (request.max_tokens === 1) throw new Error("Failed to parse input at pos 0");
			return okCompletion(i);
		});
		picky.send({ type: "init", modelUrl: "m.gguf" });
		for (const requestId of [0, 1]) picky.send({ type: "complete", requestId, messages: [{ role: "user", content: `TOOLS ${requestId}` }], options: { beginning: "TOOLS " } });
		await picky.settle();
		assert.deepEqual(picky.messages.filter((m) => m.type === "result").map((m) => m.content), ["answer-1", "answer-2"]);

		// Stopped while it was read: that question is not asked, and the next one reads it.
		const read: unknown[] = [];
		const stopped = createWorker((i, request) => {
			read.push(request.max_tokens);
			if (i > 0) return okCompletion(i);
			stopped.send({ type: "abort", requestId: 0 });
			throw new Error("Operation aborted");
		});
		stopped.send({ type: "init", modelUrl: "m.gguf" });
		for (const requestId of [0, 1, 2]) stopped.send({ type: "complete", requestId, messages: [{ role: "user", content: `TOOLS ${requestId}` }], options: { maxTokens: 300, beginning: "TOOLS " } });
		await stopped.settle();
		assert.deepEqual(read, [1, 1, 300, 300]);
		assert.deepEqual(stopped.messages.filter((m) => m.type === "result").map((m) => m.requestId), [1, 2]);
	}

	console.log("llm-worker-serialization tests passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
