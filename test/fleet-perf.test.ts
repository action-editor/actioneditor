/**
 * Learned hardware performance: shrinkage, work units, shape keys.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	expectedSeconds,
	shapeKey,
	workUnitsFor,
	MIN_TRUSTED_SAMPLES,
} from "../lib/fleet/perf";

test("exports key on CPU; generative jobs key on GPU", () => {
	assert.match(
		shapeKey({
			tool: "template_render_video",
			gpuModel: "RTX 4090",
			cpuModel: "Ryzen 9",
			cores: 16,
		}),
		/^cpu:/,
	);
	assert.match(
		shapeKey({
			tool: "editor_generate_image",
			gpuModel: "RTX 4090",
			cpuModel: "Ryzen 9",
			cores: 16,
		}),
		/^gpu:/,
	);
});

test("few samples shrink toward the global median", () => {
	const table = [
		{
			shapeKey: "gpu:rtx 4090",
			tool: "editor_generate_image",
			medianSecondsPerUnit: 1,
			sampleCount: 400,
		},
		{
			shapeKey: "gpu:rtx 3090",
			tool: "editor_generate_image",
			medianSecondsPerUnit: 1.1,
			sampleCount: 200,
		},
		{
			shapeKey: "gpu:gtx 1660",
			tool: "editor_generate_image",
			medianSecondsPerUnit: 10,
			sampleCount: 3,
		},
	];
	const newbie = expectedSeconds(table, {
		tool: "editor_generate_image",
		gpuModel: "GTX 1660",
		cpuModel: null,
		cores: null,
	});
	const veteran = expectedSeconds(table, {
		tool: "editor_generate_image",
		gpuModel: "RTX 4090",
		cpuModel: null,
		cores: null,
	});
	assert.ok(newbie > veteran);
	assert.ok(newbie < 10, "3 samples cannot leapfrog the global median");
	assert.ok(MIN_TRUSTED_SAMPLES > 3);
});

test("work units normalize by frames / audio minutes / images×steps", () => {
	assert.equal(workUnitsFor("template_render_video", { frames: 2000 }), 2);
	assert.equal(workUnitsFor("source_transcribe", { audioMinutes: 5 }), 5);
	assert.equal(workUnitsFor("editor_generate_image", { images: 2, steps: 20 }), 40);
});
