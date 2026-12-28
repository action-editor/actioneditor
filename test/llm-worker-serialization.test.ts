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
	program: FakeProgram;
	/** What the worker does every few seconds, now. */
	tick: () => void;
	/** Resolves once every message sent so far has been handled. */
	settle: () => Promise<void>;
}

/** The queue marker's requestId prefix; its "unknown type" reply is dropped from `messages`. */
const SETTLE_PREFIX = "__settle__";

/**
 * Run the real worker script in a sandbox. The only edit is swapping its dynamic
 * `import()` of the wllama bundle for a stub — the message queue under test runs
 * verbatim.
 */
function createWorker(
	completion: (callIndex: number, request: Record<string, unknown>) => unknown,
	opts: { delayMs?: number; clock?: { now: number }; load?: () => unknown } = {},
): Harness {
	const delayMs = opts.delayMs ?? 5;
	const messages: WorkerMessage[] = [];
	let inFlight = 0;
	let maxConcurrent = 0;
	let callCount = 0;
	const program = new FakeProgram();
	const ticks = new Set<() => void>();

	class FakeWllama {
		proxy = { worker: program };
		isModelLoaded() {
			return true;
		}
		async loadModelFromUrl() {
			await opts.load?.();
		}
		async exit() {}
		async createChatCompletion(request: Record<string, unknown>) {
			inFlight += 1;
			maxConcurrent = Math.max(maxConcurrent, inFlight);
			const index = callCount++;
			try {
				await new Promise((r) => setTimeout(r, delayMs));
				return completion(index, request);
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
	const importLine = 'const mod = await import("/wllama/wllama.esm.js");';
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

	console.log("llm-worker-serialization tests passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
