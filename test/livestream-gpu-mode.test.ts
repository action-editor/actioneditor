/**
 * gpuMode is chrome|comfy|llm|idle. Live compositor blocks switchToComfy / switchToLlm;
 * playlist mode does not stop stream processes (gpu-mode-state never imports them).
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { switchToComfy } from "../workers/ai-image-video/src/gpu-mode-state.mjs";
import { setLivestreamMode } from "../workers/ai-image-video/src/livestream-state.mjs";

function fakePool(opts: { jobs?: number; size?: number } = {}) {
	return {
		totalActiveJobs: async () => opts.jobs ?? 0,
		size: () => opts.size ?? 0,
		shutdown: async () => {},
	};
}

test("switchToComfy refuses live compositor", async () => {
	setLivestreamMode("live");
	try {
		await assert.rejects(
			() => switchToComfy(fakePool({ jobs: 0, size: 0 })),
			/livestreamMode=live/,
		);
	} finally {
		setLivestreamMode("off");
	}
});

test("playlist mode does not take the live-compositor branch", async () => {
	setLivestreamMode("playlist");
	try {
		await assert.rejects(
			() => switchToComfy(fakePool({ jobs: 1, size: 1 })),
			/chrome jobs in-flight/,
		);
	} finally {
		setLivestreamMode("off");
	}
});

test("gpu-mode-state never stops stream children", () => {
	const gpu = readFileSync(
		join(process.cwd(), "workers/ai-image-video/src/gpu-mode-state.mjs"),
		"utf8",
	);
	assert.doesNotMatch(gpu, /stopStream|stream-runtime/);
	assert.match(gpu, /livestreamMode=live/);
});
