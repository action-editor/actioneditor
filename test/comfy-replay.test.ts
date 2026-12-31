import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { buildReplayArgs, clampScenePixels } from "@/lib/ai-content/comfy-replay";
import {
	armRecipeSidecar,
	readStillRecipe,
	takeRecipeSidecar,
} from "../workers/ai-image-video/src/comfy-runtime.mjs";

const root = new URL("..", import.meta.url);

function read(rel: string): string {
	return readFileSync(new URL(rel, root), "utf8");
}

test("replay pins seed and quality and replaces only the size", () => {
	const built = buildReplayArgs(
		{
			tool: "editor_animate_scene",
			replayOf: "seg-1",
			recipe: {
				kind: "i2v",
				seed: 42,
				quality: "standard",
				prompt: "walks left",
				scheduler: "dpm++_sde",
				steps: 20,
				cfg: 1,
				image: "https://example.com/still.jpg",
			},
			args: {
				motionPrompt: "old prompt",
				steps: 99,
				cfg: 8,
				scheduler: "euler",
				seed: 1,
				ratio: "16:9",
				__aiContentSegmentId: "old",
			},
		},
		{ ratio: "9:16" },
	);
	assert.equal(built.args.seed, 42);
	assert.equal(built.args.quality, "standard");
	assert.equal(built.args.motionPrompt, "walks left");
	assert.equal(built.args.image, "https://example.com/still.jpg");
	assert.equal(built.width, 480);
	assert.equal(built.height, 832);
	assert.equal(built.args.width, 480);
	assert.equal(built.args.height, 832);
	assert.equal("steps" in built.args, false);
	assert.equal("cfg" in built.args, false);
	assert.equal("scheduler" in built.args, false);
	assert.equal("ratio" in built.args, false);
	assert.equal(built.args.__recordedScheduler, "dpm++_sde");
	assert.equal(built.args.replayOf, "seg-1");
	assert.equal(built.args.__aiContentSegmentId, undefined);
});

test("replay of a background photo keeps that photo and reframes it", () => {
	const built = buildReplayArgs(
		{
			tool: "editor_compose_image",
			replayOf: "job-1",
			recipe: {
				kind: "compose",
				seed: 7,
				width: 768,
				height: 1344,
				images: ["https://example.com/person.jpg"],
			},
			args: {
				backgroundImage: "https://example.com/park.jpg",
				reframePlate: false,
				images: ["https://example.com/person.jpg"],
				seed: 1,
			},
		},
		{ width: 768, height: 1344 },
	);
	assert.equal(built.args.seed, 7);
	assert.equal(built.args.backgroundImage, "https://example.com/park.jpg");
	assert.equal(built.args.reframePlate, true);
	assert.deepEqual(built.args.images, ["https://example.com/person.jpg"]);
});

test("a replay of a HighLevel workflow's generation is the person's own: the step's stamps stay behind", () => {
	const args = { prompt: "a red cube", __workflowMachine: { sig: "s" }, __workflowSave: { sig: "s" }, __nudenetStrict: true };
	const built = buildReplayArgs(
		{ tool: "editor_generate_image", replayOf: "job-2", recipe: { kind: "txt2img", seed: 9, width: 768, height: 1344 }, args },
		{ width: 768, height: 1344 },
	);
	assert.deepEqual(Object.keys(built.args).filter((key) => key.startsWith("__workflow")), []);
	assert.equal(built.args.prompt, "a red cube");
	assert.equal(built.args.__nudenetStrict, true);
	assert.ok(args.__workflowMachine, "the job it is made from keeps its own");
});

test("normal scene dispatch still derives a seed and does not read a recipe", () => {
	const run = read("lib/ai-content/run.ts");
	assert.match(run, /const seed = opts\.seed \?\? sceneSeed\(opts\.segmentId, opts\.version\)/);
	assert.equal(run.includes("buildReplayArgs"), false);
	assert.equal(run.includes("editor_replay_generation"), false);
	assert.equal(run.includes("generationRecipe"), false);
});

test("readStillRecipe reports the graph seed and size without changing the graph", () => {
	const graph = {
		"5": { inputs: { text: "a cat" } },
		"7": { inputs: { width: 768, height: 1344 } },
		"8": { inputs: { seed: 9, steps: 20, cfg: 4 } },
	};
	const before = JSON.stringify(graph);
	const recipe = readStillRecipe("txt2img", graph) as {
		seed: number;
		width: number;
		height: number;
		steps: number;
		cfg: number;
		kind: string;
	} | null;
	assert.ok(recipe);
	assert.equal(JSON.stringify(graph), before);
	assert.equal(recipe.seed, 9);
	assert.equal(recipe.width, 768);
	assert.equal(recipe.height, 1344);
	assert.equal(recipe.steps, 20);
	assert.equal(recipe.cfg, 4);
	assert.equal(recipe.kind, "txt2img");
});

test("a missing or unreadable sidecar does not throw", () => {
	assert.equal(takeRecipeSidecar(), null);
	const path = armRecipeSidecar("comfy-replay-corrupt");
	writeFileSync(path, "{not json");
	assert.equal(takeRecipeSidecar(), null);
	const round = armRecipeSidecar("comfy-replay-round");
	writeFileSync(round, JSON.stringify({ seed: 5, width: 64, height: 64, kind: "t2v" }));
	const got = takeRecipeSidecar() as { seed: number; kind: string } | null;
	assert.ok(got);
	assert.equal(got.seed, 5);
	assert.equal(got.kind, "t2v");
	assert.equal(takeRecipeSidecar(), null);
});

test("video replay clamps above the Wan cap and reports the sampled size", () => {
	const size = clampScenePixels(500, 700);
	assert.equal(size.width, 480);
	assert.equal(size.height, 672);
	assert.equal(size.clamped, true);
});

test("the recipe stores the bed that was mixed and the uploaded anchor", () => {
	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	// The scene's result is built in scene-result.mjs, for the box's controller and the desktop's job host.
	const controller = read("workers/ai-image-video/src/scene-result.mjs");
	assert.match(jobs, /if \(picked\?\.id\) chosenBed = picked\.id/);
	assert.match(jobs, /\.\.\.\(chosenBed \? \{ bed: chosenBed \} : \{\}\)/);
	assert.match(jobs, /callerEndImage \? \{ endImage: callerEndImage \}/);
	assert.match(controller, /generationRecipe\.endImage = anchorStillUrl/);
});

test("the Wan node still returns one image and the seed note cannot fail the sample", () => {
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(nodes, /class ImageToVideo:[\s\S]*?RETURN_TYPES = \("IMAGE",\)/);
	assert.match(nodes, /def _note_recipe\([\s\S]*?except Exception:\s+return/);
	assert.match(nodes, /return random\.randrange\(1, 2\*\*32\)/);
	assert.match(nodes, /_note_recipe\("i2v", seed, width, height, steps, cfg\)/);
	assert.equal(nodes.includes("RETURN_TYPES = (\"IMAGE\", \"INT\")"), false);
});
