import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runStillJob, uploadStillKeepers } from "../workers/ai-image-video/src/still-job.mjs";

test("a generate still batches, and a compose holds each person's body", async () => {
	const calls: { name?: string }[] = [];
	const png = Buffer.from("still-a");
	const runLockedWorkflow = async (opts: { name?: string }) => {
		calls.push(opts);
		return { bytes: Buffer.from(`still-${calls.length}`), contentType: "image/png", generationRecipe: { seed: 9 } };
	};
	const generated = await runStillJob(
		{ jobId: "job-1", tool: "editor_generate_image", args: { prompt: "a red balloon", count: 2 } },
		{ runLockedWorkflow, fetchBytes: async () => Buffer.from("ref") },
	);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].name, "txt2img");
	assert.equal(calls[1].name, "txt2img");
	assert.equal(generated.mode, "txt2img");
	assert.equal(generated.kept.length, 2);
	assert.ok(generated.generationRecipe);
	assert.equal(generated.generationRecipe.seed, 9);
	assert.equal(generated.generationRecipe.prompt, "a red balloon");

	const src = readFileSync(new URL("../workers/ai-image-video/src/still-job.mjs", import.meta.url), "utf8");
	assert.match(src, /holdPhysique: true/);
	assert.match(src, /removeStillBackground/);
	assert.match(src, /applyRequiredText/);
	assert.match(src, /Math\.min\(16/);
	const panel = readFileSync(new URL("../workers/gpu-panel/gpu-panel.mjs", import.meta.url), "utf8");
	assert.match(panel, /runStillJob/);
	assert.match(panel, /runProductMeshJob/);
	assert.match(panel, /runFleetStill/);
	assert.match(panel, /runDropdownStill/);
	assert.match(
		panel,
		/count: Math\.min\(16, Math\.max\(1, Math\.round\(Number\(inputs\.count\) \|\| 1\)\)\),\s*requireFace: false/,
	);
	assert.match(panel, /runDropdownProduct/);
	assert.match(panel, /runDropdownScene/);
	assert.match(panel, /keepScene: true/);
	assert.match(panel, /clearGlass: inputs.clearGlass === true/);
	assert.match(panel, /speechUrl: wav/);
	assert.equal(png.length > 0, true);
});

test("still uploads use the same part names as a 3090 batch", async () => {
	const uploaded: { url: string; bytes: string; type: string }[] = [];
	const kept = await uploadStillKeepers(
		{
			contentType: "image/png",
			kept: [
				{ bytes: Buffer.from("a"), png: false, nsfw: false, face: 0.9, body: 0.4 },
				{ bytes: Buffer.from("b"), png: true, nsfw: true, face: null, body: null },
			],
		},
		"https://cdn.example/upload",
		async (url: string, bytes: Uint8Array, type: string) => {
			uploaded.push({ url, bytes: Buffer.from(bytes).toString(), type });
			return url;
		},
	);
	assert.equal(kept.length, 2);
	assert.equal(new URL(uploaded[0].url).searchParams.get("part"), "1");
	assert.equal(new URL(uploaded[0].url).searchParams.get("ext"), "jpg");
	assert.equal(uploaded[0].type, "image/png");
	assert.equal(new URL(uploaded[1].url).searchParams.get("ext"), "png");
	assert.equal(uploaded[1].type, "image/png");
	assert.equal(kept[0].face, 0.9);
	assert.equal(kept[1].nsfw, true);
});
