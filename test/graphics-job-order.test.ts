import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type HeavyJobDeps,
	type LeaseLike,
	runTopicVideoJobs,
	STEP_WORK_CLASS,
	TOPIC_STEP_ORDER,
} from "../lib/browser-ai/heavy-job-order";
import type { ModelFamily } from "../lib/browser-ai/types";
import type { WorkClass } from "../lib/browser-ai/work-gate";

/**
 * A topic video runs the LLM, Kokoro, Whisper and the export in one tab (its
 * pictures are a cloud box's). The fake manager below counts leases held at any instant and the fake
 * gate refuses a second heavy class while one runs, which is exactly what the
 * sequencer must never provoke.
 */

function fakeDeps() {
	const held = new Set<ModelFamily>();
	const events: string[] = [];
	let maxHeld = 0;
	let running: WorkClass | null = null;
	const deps: HeavyJobDeps = {
		async acquire(family): Promise<LeaseLike> {
			if (held.has(family)) throw new Error(`${family} already leased`);
			held.add(family);
			maxHeld = Math.max(maxHeld, held.size);
			events.push(`acquire:${family}`);
			return {
				release() {
					held.delete(family);
					events.push(`release:${family}`);
				},
			};
		},
		async runExclusive(cls, _opts, fn) {
			const heavy = cls !== "tts" && cls !== "load";
			if (heavy && running) throw new Error(`${cls} while ${running} runs`);
			const prev = running;
			if (heavy) running = cls;
			events.push(`gate:${cls}`);
			try {
				return await fn();
			} finally {
				running = prev;
			}
		},
	};
	return { deps, events, maxHeldLeases: () => maxHeld, held };
}

const fullPlan = () => ({
	plan: { run: async () => "outline" },
	images: { run: async () => ["a.png"] },
	narration: { run: async () => "wav" },
	captions: { run: async () => "srt" },
	export: { run: async () => "mp4" },
});

test("steps run in order, one lease and one heavy class at a time", async () => {
	const fake = fakeDeps();
	const out = await runTopicVideoJobs(fullPlan(), fake.deps);
	assert.deepEqual(Object.keys(out.results), [...TOPIC_STEP_ORDER]);
	assert.equal(fake.maxHeldLeases(), 1, "never two leases");
	assert.equal(fake.held.size, 0, "everything released at the end");
	const gates = fake.events.filter((e) => e.startsWith("gate:")).map((e) => e.slice(5));
	assert.deepEqual(gates, TOPIC_STEP_ORDER.map((s) => STEP_WORK_CLASS[s]));
	// The LLM lease is given back before diffusion even starts.
	assert.ok(fake.events.indexOf("release:llm") < fake.events.indexOf("gate:diffusion"));
	assert.ok(!fake.events.some((e) => e.startsWith("unload:")), "the LLM stays resident through the pictures");
	assert.ok(!out.trace.includes("rewarm:llm"));
});

test("disabled steps are skipped", async () => {
	const fake = fakeDeps();
	const skipped: string[] = [];
	fake.deps.onStep = (step, phase) => {
		if (phase === "skipped") skipped.push(step);
	};
	const plan = fullPlan();
	const out = await runTopicVideoJobs(
		{ images: plan.images, narration: { ...plan.narration, enabled: false }, export: plan.export },
		fake.deps,
	);
	assert.deepEqual(Object.keys(out.results), ["images", "export"]);
	assert.deepEqual(skipped, ["plan", "narration", "captions"]);
});

test("a failing step releases its lease and leaves the gate free", async () => {
	const fake = fakeDeps();
	const plan = fullPlan();
	plan.captions = { run: async () => { throw new Error("whisper blew up"); } };
	await assert.rejects(() => runTopicVideoJobs(plan, fake.deps), /whisper blew up/);
	assert.equal(fake.held.size, 0);
	assert.ok(fake.events.includes("release:whisper"));
});

test("the pictures lease nothing in the tab", async () => {
	const fake = fakeDeps();
	const out = await runTopicVideoJobs({ images: fullPlan().images }, fake.deps);
	assert.deepEqual(Object.keys(out.results), ["images"]);
	assert.deepEqual(fake.events, ["gate:diffusion"]);
});
