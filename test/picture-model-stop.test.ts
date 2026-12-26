/**
 * What a cancel ends in the model worker of the tab (lib/llm/backends/wllama-backend.ts): the load
 * it belongs to, or the one question. The model itself stays for the next check. Until 2026-12-26
 * the job that had loaded the picture model took it along when it was cancelled, and every later
 * check failed with "Worker not initialized" until the page was reloaded.
 */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { vlmBackend, vlmFamily } from "../lib/browser-ai/families/vlm";
import { WllamaBackend } from "../lib/llm/backends/wllama-backend";

const family = vlmFamily as Required<typeof vlmFamily>;
type Message = { type: string; requestId?: number };
/** The worker's side of the talk: it loads at once and answers when the test says so. */
class PlayedWorker extends EventTarget {
	static all: PlayedWorker[] = [];
	static loads: "at once" | "never" = "at once";
	asked: Message[] = [];
	ended = false;
	constructor() {
		super();
		PlayedWorker.all.push(this);
	}
	postMessage(message: Message): void {
		this.asked.push(message);
		if (message.type === "init" && PlayedWorker.loads === "at once") queueMicrotask(() => this.say({ type: "init-done" }));
	}
	say(data: Record<string, unknown>): void {
		if (!this.ended) this.dispatchEvent(new MessageEvent("message", { data }));
	}
	answer(content: string): void {
		this.say({ type: "result", content, requestId: this.asked.findLast((m) => m.type === "complete")?.requestId });
	}
	terminate(): void {
		this.ended = true;
	}
}

/** Counts what still listens for a cancel. */
function cancellable() {
	const controller = new AbortController();
	const listening = new Set<unknown>();
	const { signal } = controller;
	const add = signal.addEventListener.bind(signal);
	const remove = signal.removeEventListener.bind(signal);
	signal.addEventListener = ((type: string, fn: EventListener, opts?: AddEventListenerOptions) => (listening.add(fn), add(type, fn, opts))) as typeof signal.addEventListener;
	signal.removeEventListener = ((type: string, fn: EventListener) => (listening.delete(fn), remove(type, fn))) as typeof signal.removeEventListener;
	return { controller, signal, listening };
}

const g = globalThis as unknown as Record<string, unknown>;
g.Worker = PlayedWorker;
g.self = { location: { origin: "http://localhost" } };

beforeEach(async () => {
	await family.unload();
	PlayedWorker.all = [];
	PlayedWorker.loads = "at once";
});

test("a cancelled check leaves the picture model it brought in for the next one", async () => {
	const { controller, signal, listening } = cancellable();
	await family.load(null, { onProgress: () => {}, signal });
	assert.equal(listening.size, 0, "the load is over: the job's cancel is no longer its business");

	const first = vlmBackend().complete("Is there text in the picture?", { signal });
	controller.abort();
	await assert.rejects(first, /Stopped/);
	const [worker] = PlayedWorker.all;
	assert.deepEqual([worker.ended, worker.asked.at(-1)?.type], [false, "abort"], "the question ends, the model does not");

	assert.equal(family.isLoaded(null), true);
	const next = vlmBackend().complete("Is there text in the picture?");
	worker.answer("yes");
	assert.equal(await next, "yes");
	assert.equal(PlayedWorker.all.length, 1, "and it was not loaded again");
});

test("a cancel while the model loads ends the load and its download", async () => {
	PlayedWorker.loads = "never";
	const { controller, signal, listening } = cancellable();
	const backend = new WllamaBackend();
	const loading = backend.initialize("qwen3-vl-2b", () => {}, signal);
	const stopped = assert.rejects(loading, /Stopped/);
	while (!PlayedWorker.all[0]?.asked.length) await new Promise((r) => setTimeout(r));
	controller.abort();
	await stopped;
	assert.deepEqual([PlayedWorker.all[0].ended, listening.size], [true, 0]);
	await assert.rejects(backend.complete("x"), /not initialized/);

	const late = new WllamaBackend();
	await assert.rejects(late.initialize("qwen3-vl-2b", () => {}, controller.signal), /Stopped/, "cancelled before it began");
	assert.equal(PlayedWorker.all.at(-1)?.ended, true);
});

test("an answered question lets go of the cancel too", async () => {
	await family.load(null, { onProgress: () => {} });
	const { controller, signal, listening } = cancellable();
	const answer = vlmBackend().complete("x", { signal });
	assert.equal(listening.size, 1);
	PlayedWorker.all[0].answer("done");
	assert.equal(await answer, "done");
	assert.equal(listening.size, 0);
	controller.abort();
	assert.ok(!PlayedWorker.all[0].asked.some((m) => m.type === "abort"));
});
