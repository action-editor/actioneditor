/**
 * Which model sizes the desktop app picks for a computer
 * (lib/desktop/hardware-tier.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { planFor, tierFor } from "../lib/desktop/hardware-tier";

test("a small laptop is low: the smallest captions model and no language model", () => {
	const plan = planFor({ ramGb: 4, cores: 4, gpu: "integrated" });
	assert.deepEqual(plan, { tier: "low", whisperModel: "tiny", llmSize: null, threads: 2, useGpu: false });
	assert.equal(tierFor({ ramGb: 16, cores: 2, gpu: "none" }), "low", "two cores is low whatever the memory");
});

test("an ordinary computer is mid, and the language model follows its memory", () => {
	assert.deepEqual(planFor({ ramGb: 8, cores: 8, gpu: "integrated" }), {
		tier: "mid",
		whisperModel: "base",
		llmSize: "1B",
		threads: 6,
		useGpu: false,
	});
	assert.equal(planFor({ ramGb: 16, cores: 8, gpu: "integrated" }).llmSize, "3B");
	// An 8 GB Apple chip shares about 5 GB with models: not enough for high.
	assert.equal(tierFor({ ramGb: 8, cores: 8, gpu: "apple" }), "mid");
	assert.equal(planFor({ ramGb: 8, cores: 8, gpu: "apple" }).useGpu, true);
});

test("memory, cores and a graphics card together make high", () => {
	assert.deepEqual(planFor({ ramGb: 16, cores: 10, gpu: "apple" }), {
		tier: "high",
		whisperModel: "small",
		llmSize: "3B",
		threads: 8,
		useGpu: true,
	});
	assert.equal(planFor({ ramGb: 32, cores: 12, gpu: "apple" }).llmSize, "7B");
	assert.equal(planFor({ ramGb: 32, cores: 16, gpu: "discrete", vramGb: 12 }).llmSize, "7B");
	assert.equal(planFor({ ramGb: 32, cores: 16, gpu: "discrete", vramGb: 8 }).llmSize, "3B");
	// A strong processor with a small card stays mid.
	assert.equal(tierFor({ ramGb: 32, cores: 16, gpu: "discrete", vramGb: 4 }), "mid");
	assert.equal(tierFor({ ramGb: 64, cores: 16, gpu: "none" }), "mid");
});

test("threads leave two cores free and stop at eight; odd facts do not throw", () => {
	assert.equal(planFor({ ramGb: 8, cores: 4, gpu: "none" }).threads, 2);
	assert.equal(planFor({ ramGb: 64, cores: 32, gpu: "none" }).threads, 8);
	assert.equal(planFor({ ramGb: 2, cores: 1, gpu: "none" }).threads, 1);
	const odd = planFor({ ramGb: Number.NaN, cores: Number.NaN, gpu: "none" });
	assert.equal(odd.tier, "low");
	assert.equal(odd.threads, 1);
	// A discrete card with unknown memory is not counted on.
	assert.equal(planFor({ ramGb: 32, cores: 16, gpu: "discrete" }).useGpu, false);
});

test("a 16 GB machine that reports 15.3 GB still gets the 3B model", () => {
	assert.equal(planFor({ ramGb: 15.3, cores: 4, gpu: "none" }).llmSize, "3B");
	assert.equal(tierFor({ ramGb: 15.3, cores: 8, gpu: "discrete", vramGb: 15 }), "high");
	assert.equal(planFor({ ramGb: 7.6, cores: 4, gpu: "none" }).llmSize, "1B");
});
