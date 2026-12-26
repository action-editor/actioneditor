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
}

interface Harness {
	send: (data: Record<string, unknown>) => void;
	messages: WorkerMessage[];
	/** Highest number of createChatCompletion calls ever in flight at once. */
	maxConcurrent: () => number;
	callCount: () => number;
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
	opts: { delayMs?: number; clock?: { now: number } } = {},
): Harness {
	const delayMs = opts.delayMs ?? 5;
	const messages: WorkerMessage[] = [];
	let inFlight = 0;
	let maxConcurrent = 0;
	let callCount = 0;

	class FakeWllama {
		isModelLoaded() {
			return true;
		}
		async loadModelFromUrl() {}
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

	console.log("llm-worker-serialization tests passed");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
