/**
 * A model in the tab that stops answering (lib/llm/backends/wllama-backend.ts). A layout check once
 * stood on "Reviewing the layout" for 16 minutes with the graphics chip idle: its picture question
 * was never answered, and nothing ended it. Now the model is loaded again and asked once more, and
 * then the check fails with the reason. A machine that is only slow is left to finish.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { vlmBackend, vlmFamily } from "../lib/browser-ai/families/vlm";
import { createAnswerWatch, type ModelRunsOn } from "../lib/llm/backends/answer-stall";
import { WllamaBackend } from "../lib/llm/backends/wllama-backend";
import { isRetryableBrowserError } from "../lib/mcp/retryable";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

type Message = { type: string; requestId?: number; images?: ArrayBuffer[]; messages?: { content: string }[] };
/** The worker's side of the talk: it loads at once, and says only what the test has it say. */
class PlayedWorker extends EventTarget {
	static all: PlayedWorker[] = [];
	static loads: "at once" | "after its files" = "at once";
	static get last(): PlayedWorker {
		return PlayedWorker.all.at(-1) as PlayedWorker;
	}
	asked: Message[] = [];
	ended = false;
	constructor() {
		super();
		PlayedWorker.all.push(this);
	}
	/** As a real worker takes it: what is handed over is gone on the page's side. */
	postMessage(message: Message, handedOver: Transferable[] = []): void {
		this.asked.push(structuredClone(message, { transfer: handedOver }));
		if (message.type !== "init") return;
		if (PlayedWorker.loads === "at once") queueMicrotask(() => this.say({ type: "init-done" }));
		else queueMicrotask(() => this.say({ type: "progress", progress: 0.95, message: "Loading from this browser's cache: 1500 MB" }));
	}
	say(data: Record<string, unknown>): void {
		if (!this.ended) this.dispatchEvent(new MessageEvent("message", { data }));
	}
	get questions(): Message[] {
		return this.asked.filter((m) => m.type === "complete");
	}
	answer(content: string, question = this.questions.at(-1)): void {
		this.say({ type: "result", content, requestId: question?.requestId });
	}
	terminate(): void {
		this.ended = true;
	}
}

const g = globalThis as unknown as Record<string, unknown>;
g.Worker = PlayedWorker;
g.self = { location: { origin: "http://localhost" } };

/** Everything that waits for a promise has had its turn. */
const settled = async () => {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
/** Minutes go by in the page, five seconds at a time, with the worker saying `meanwhile` as they do. */
async function pass(t: TestContext, ms: number, meanwhile: () => void = () => {}): Promise<void> {
	for (let at = 0; at < ms; at += 5 * SECOND) {
		meanwhile();
		t.mock.timers.tick(5 * SECOND);
		if (at % MINUTE === 0) await settled();
	}
	await settled();
}

async function loaded(t: TestContext): Promise<WllamaBackend> {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
	const backend = new WllamaBackend();
	await backend.initialize("qwen3-vl-2b");
	return backend;
}

/** What became of a question: its answer, its error, or nothing yet. */
function follow(question: Promise<string>): { now: string } {
	const state = { now: "no answer" };
	question.then(
		(text) => {
			state.now = `answered ${text}`;
		},
		(err: Error) => {
			state.now = `failed: ${err.message}`;
		},
	);
	return state;
}

const quietWarnings = console.warn;
beforeEach(() => {
	PlayedWorker.all = [];
	PlayedWorker.loads = "at once";
	console.warn = () => {};
});
afterEach(() => {
	console.warn = quietWarnings;
});

test("a picture question that gets no answer is asked again of a model loaded anew", async (t) => {
	const backend = await loaded(t);
	const picture = new Uint8Array([1, 2, 3, 4]).buffer;
	const told: boolean[] = [];
	const answer = follow(backend.complete("Is the text cut off?", { images: [picture], onReload: (loading) => told.push(loading) }));
	const first = PlayedWorker.last;

	await pass(t, 4 * MINUTE);
	assert.equal(PlayedWorker.all.length, 1, "four quiet minutes are no proof: a weak chip prepares its programs");
	await pass(t, 2 * MINUTE);
	assert.deepEqual([PlayedWorker.all.length, first.ended], [2, true], "the model is let go of and loaded again");
	assert.equal(first.asked.at(-1)?.type, "end", "and its program is ended first: two copies are never held");
	assert.deepEqual(told, [true, false], "the person hears of both");

	const [again] = PlayedWorker.last.questions;
	assert.equal(again?.messages?.at(-1)?.content, "Is the text cut off?");
	assert.deepEqual([...new Uint8Array(again?.images?.[0] ?? new ArrayBuffer(0))], [1, 2, 3, 4], "with its picture");
	PlayedWorker.last.answer("no");
	await settled();
	assert.equal(answer.now, "answered no");
});

test("a model that stands still a second time fails the question with the reason, and the next one gets a fresh model", async (t) => {
	const backend = await loaded(t);
	const answer = follow(backend.complete("x"));
	await pass(t, 12 * MINUTE);
	assert.match(answer.now, /^failed: .*2B.* stopped answering on this device, and again after it was loaded anew\. Close other tabs/);
	assert.ok(isRetryableBrowserError(answer.now), "a machine of the account may do what this device could not");
	assert.deepEqual(
		PlayedWorker.all.map((w) => w.ended),
		[true, true],
		"nothing is left holding the model",
	);

	const next = backend.complete("y");
	await settled();
	assert.equal(PlayedWorker.all.length, 3);
	PlayedWorker.last.answer("fine");
	assert.equal(await next, "fine");
});

test("a program that ended, or a graphics chip that was reset, is not waited for", async (t) => {
	for (const failure of [
		{ ended: true, message: "the model's program ended: (ABORT) out of memory" },
		{ message: "Failed to execute 'mapAsync' on 'GPUBuffer': Buffer was unmapped before mapping was resolved." },
	]) {
		PlayedWorker.all = [];
		const backend = await loaded(t);
		const asked = [backend.complete("one"), backend.complete("two"), backend.complete("three")].map(follow);
		await settled();
		const [worker] = PlayedWorker.all;
		worker.say({ type: "error", ...failure, requestId: worker.questions[0].requestId });
		await settled();
		assert.equal(PlayedWorker.all.length, 2, "loaded again at once, and once for all of them");
		assert.equal(PlayedWorker.last.questions.length, 3, "the ones that waited in line are asked again too");
		for (const [i, question] of PlayedWorker.last.questions.entries()) PlayedWorker.last.answer(`answer ${i + 1}`, question);
		await settled();
		assert.deepEqual(asked.map((a) => a.now), ["answered answer 1", "answered answer 2", "answered answer 3"]);

		const doomed = follow(backend.complete("four"));
		await settled();
		for (let i = 0; i < 2; i++) {
			PlayedWorker.last.say({ type: "error", ...failure, requestId: PlayedWorker.last.questions.at(-1)?.requestId });
			await settled();
		}
		assert.match(doomed.now, failure.ended ? /loaded anew \(the model's program ended: \(ABORT\) out of memory\)\./ : /loaded anew \(the graphics chip was reset\)\./);
		t.mock.timers.reset();
	}
});

test("an ordinary refusal is the question's own: the model stays", async (t) => {
	const backend = await loaded(t);
	const answer = follow(backend.complete("x"));
	await settled();
	const worker = PlayedWorker.last;
	worker.say({ type: "error", message: "the request exceeds the available context size", requestId: worker.questions[0].requestId });
	await settled();
	assert.equal(answer.now, "failed: the request exceeds the available context size");
	assert.deepEqual([PlayedWorker.all.length, worker.ended], [1, false]);
});

test("a machine that is only slow is left to finish", async (t) => {
	const backend = await loaded(t);
	const worker = PlayedWorker.last;
	const slow = follow(backend.complete("x"));
	// No graphics chip in Node: the processor reads a picture in one step, and says it is at it.
	await pass(t, 25 * MINUTE, () => worker.say({ type: "pulse", calculating: true }));
	assert.equal(slow.now, "no answer");
	// A step is done: the next one has its own time.
	worker.say({ type: "working", requestId: worker.questions[0].requestId });
	await pass(t, 25 * MINUTE, () => worker.say({ type: "pulse", calculating: true }));
	worker.answer("yes");
	await settled();
	assert.deepEqual([slow.now, PlayedWorker.all.length], ["answered yes", 1]);

	// One that waits behind a long answer is not taken for a model gone quiet.
	const long = follow(backend.complete("long"));
	const waiting = follow(backend.complete("behind it"));
	await settled();
	await pass(t, 20 * MINUTE, () => worker.say({ type: "working", requestId: worker.questions.at(-2)?.requestId }));
	assert.deepEqual([long.now, waiting.now, PlayedWorker.all.length], ["no answer", "no answer", 1]);

	// Nobody asks anything: nothing is watched, whatever the hour.
	worker.answer("a", worker.questions.at(-2));
	worker.answer("b");
	await settled();
	await pass(t, 60 * MINUTE);
	assert.deepEqual([long.now, waiting.now, PlayedWorker.all.length], ["answered a", "answered b", 1]);
});

test("how long is too long depends on what the model runs on, and sleep is not counted", () => {
	const quietFor = (runsOn: ModelRunsOn, calculating: boolean, look = 5 * SECOND): number => {
		const watch = createAnswerWatch(runsOn, 0);
		for (let at = look; ; at += look) {
			if (calculating) watch.pulse(true);
			if (watch.stuck(at)) return at / MINUTE;
		}
	};
	assert.deepEqual([quietFor("chip", false), quietFor("chip", true)], [5, 10]);
	assert.deepEqual([quietFor("processor", false), quietFor("processor", true)], [5, 30]);
	assert.deepEqual([quietFor("software-chip", false), quietFor("software-chip", true)], [30, 30], "a chip played by the processor waits for itself");
	assert.equal(quietFor("chip", false, MINUTE), 5, "the page is hidden: it looks once a minute");

	const slept = createAnswerWatch("chip", 0);
	assert.equal(slept.stuck(9 * 60 * MINUTE), false, "the computer was asleep, and the model with it");
	assert.equal(slept.stuck(9 * 60 * MINUTE + 3 * MINUTE), false);
	slept.step();
	assert.equal(slept.stuck(9 * 60 * MINUTE + 4 * MINUTE), false);
});

test("a model that stands still while it starts is loaded once more, and then says so", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
	PlayedWorker.loads = "after its files";
	const backend = new WllamaBackend();
	const load = follow(backend.initialize("qwen3-vl-2b").then(() => "it"));
	await settled();
	// Gigabytes are read from the disk after the download: every piece is a sign of life.
	await pass(t, 20 * MINUTE, () => PlayedWorker.last.say({ type: "working" }));
	assert.deepEqual([load.now, PlayedWorker.all.length], ["no answer", 1]);
	await pass(t, 6 * MINUTE);
	assert.deepEqual([load.now, PlayedWorker.all.length], ["no answer", 2]);
	await pass(t, 6 * MINUTE);
	assert.match(load.now, /^failed: .*stopped answering on this device, and again after it was loaded anew/);
	assert.ok(PlayedWorker.all.every((w) => w.ended));
});

test("a model let go of while it loads ends the load: nobody waits for it for ever", async (t) => {
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
	PlayedWorker.loads = "after its files";
	const backend = new WllamaBackend();
	const load = follow(backend.initialize("qwen3-vl-2b").then(() => "it"));
	await settled();
	void backend.dispose();
	await settled();
	assert.equal(load.now, "failed: The model was unloaded while it was loading.");
	t.mock.timers.tick(SECOND);
	await settled();
	assert.ok(PlayedWorker.last.ended);

	// The same before there is a worker to end: none is started, or it would load a model nobody holds.
	const early = follow(backend.initialize("qwen3-vl-2b").then(() => "it"));
	void backend.dispose();
	await settled();
	assert.deepEqual([early.now, PlayedWorker.all.length], ["failed: The model was unloaded while it was loading.", 1]);
});

test("a cancel while the model is loaded again ends the question, and the model is there for the others", async (t) => {
	const backend = await loaded(t);
	const cancel = new AbortController();
	const cancelled = follow(backend.complete("one", { signal: cancel.signal }));
	const other = follow(backend.complete("two"));
	await settled();
	PlayedWorker.loads = "after its files";
	PlayedWorker.last.say({ type: "error", ended: true, message: "the model's program ended", requestId: PlayedWorker.last.questions[0].requestId });
	await settled();
	assert.equal(PlayedWorker.all.length, 2);
	cancel.abort();
	await settled();
	assert.equal(cancelled.now, "failed: Stopped");
	PlayedWorker.last.say({ type: "init-done" });
	await settled();
	assert.deepEqual(PlayedWorker.last.questions.map((q) => q.messages?.at(-1)?.content), ["two"]);
	PlayedWorker.last.answer("here");
	await settled();
	assert.equal(other.now, "answered here");
});

test("the layout check's own question goes through all of this", async (t) => {
	const family = vlmFamily as Required<typeof vlmFamily>;
	await family.unload();
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
	await family.load(null, { onProgress: () => {} });
	const verdict = follow(vlmBackend().complete("Frame at 1.00s of a rendered social clip. JSON only.", { images: [new ArrayBuffer(8)] }));
	await pass(t, 16 * MINUTE);
	assert.match(verdict.now, /^failed: /, "the 16 minutes of the one that hung");
});

test("what a question shares with the next ones goes along with it", async (t) => {
	const backend = await loaded(t);
	const answers = [follow(backend.complete("TOOLS one", { beginning: "TOOLS " })), follow(backend.complete("two"))];
	await settled();
	const [first, second] = PlayedWorker.last.questions as Array<Message & { options: { beginning?: string } }>;
	assert.deepEqual([first.options.beginning, "beginning" in second.options], ["TOOLS ", false]);
	for (const question of [first, second]) PlayedWorker.last.answer("yes", question);
	await settled();
	assert.deepEqual(answers.map(({ now }) => now), ["answered yes", "answered yes"]);
});
