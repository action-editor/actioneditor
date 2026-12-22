/**
 * A product's 3D model on the Hugging Face Studio Space (workers/zerogpu-studio, kind `product_mesh`) is made the way
 * the GPU boxes make it: the Space runs the boxes' own node and after-steps, copied byte for byte, and this
 * holds the copies and the few things product_mesh.py and app.py repeat (prompts, sizes, the order of the steps)
 * to the box's.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { TRELLIS_SKIP_LONG, MAX_OUT_LONG, stillScaleForTrellis } from "../workers/ai-image-video/src/upscale-job.mjs";
import { PLAIN_BACKDROP_PROMPT } from "../workers/ai-image-video/src/comfy-jobs.mjs";

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url));
const text = (p: string) => read(p).toString("utf8");
const BOX_NODE = "workers/ai-image-video/comfy/custom_nodes/openreel_locked";
const BOX_SRC = "workers/ai-image-video/src";
const SPACE = "workers/zerogpu-studio";

test("the Space's mesh files are the box's own, byte for byte", () => {
	for (const name of ["__init__.py", "nodes.py", "trellis_v1.py", "mesh_bake.py"]) {
		assert.ok(read(`${SPACE}/mesh/openreel_locked/${name}`).equals(read(`${BOX_NODE}/${name}`)), `${name} differs from the box's`);
	}
	for (const name of ["mesh-solidify.mjs", "atlas-dilate.mjs", "viseme-morphs.mjs", "split-character-legs.mjs"]) {
		assert.ok(read(`${SPACE}/mesh/${name}`).equals(read(`${BOX_SRC}/${name}`)), `${name} differs from the box's`);
	}
	// What those four import is all there: nothing else of the box's is needed beside them.
	for (const name of ["mesh-solidify.mjs", "atlas-dilate.mjs", "viseme-morphs.mjs", "split-character-legs.mjs", "mesh-post.mjs"]) {
		for (const m of text(`${SPACE}/mesh/${name}`).matchAll(/^import .* from "(\.\/[^"]+)";$/gm)) {
			assert.doesNotThrow(() => read(`${SPACE}/mesh/${m[1].slice(2)}`), `${name} imports ${m[1]}`);
		}
	}
});

test("the Space pins the code the boxes pin, and installs no renderer with a non-commercial licence", () => {
	const py = text(`${SPACE}/product_mesh.py`);
	const install = text("workers/ai-image-video/scripts/install-comfy.sh");
	for (const repo of ["microsoft/TRELLIS", "facebookresearch/dinov2"]) {
		const sha = new RegExp(`${repo}\\.git "\\$VENDOR/\\w+" ([0-9a-f]{40})`).exec(install)?.[1];
		assert.ok(sha, `install-comfy.sh pins ${repo}`);
		assert.ok(py.includes(`"https://github.com/${repo}.git", "${sha}"`), `product_mesh.py pins ${repo} at ${sha}`);
	}
	const wanted = /want = \(([^)]+)\)/.exec(text(`${BOX_NODE}/trellis_v1.py`))?.[1];
	assert.equal(/WEIGHT_KEYS = \(([^)]+)\)/.exec(py)?.[1], wanted, "the same four models");
	const requirements = text(`${SPACE}/requirements.txt`);
	for (const banned of ["nvdiffrast", "diffoctreerast", "diff-gaussian", "diff_gaussian", "kaolin", "pymeshfix", "plyfile", "easydict", "rembg"]) {
		assert.ok(!requirements.includes(banned), `${banned} is not installed`);
	}
	assert.match(requirements, /^xformers==/m);
	assert.match(requirements, /^spconv-cu\d+==/m);
	// xformers is for TRELLIS alone: ComfyUI on the Space keeps torch's own attention.
	assert.match(text(`${SPACE}/app.py`), /"--disable-xformers",/);
});

test("the prompts, the sharpen rule and the flat-model rule are the box's", () => {
	const py = text(`${SPACE}/product_mesh.py`);
	const jobs = text(`${BOX_SRC}/comfy-jobs.mjs`);
	const joined = (name: string) => {
		const body = new RegExp(`${name} = \\(\\n([\\s\\S]*?)\\n\\)`).exec(py)?.[1] ?? "";
		return [...body.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]).join("");
	};
	assert.equal(joined("PLAIN_BACKDROP_PROMPT"), PLAIN_BACKDROP_PROMPT);
	const glass = /const GLASS_STANDIN_PROMPT =\s*"([^"]+)";/.exec(jobs)?.[1];
	assert.ok(glass);
	assert.equal(joined("GLASS_STANDIN_PROMPT"), glass);
	assert.equal(Number(/TRELLIS_SKIP_LONG = (\d+)/.exec(py)?.[1]), TRELLIS_SKIP_LONG);
	assert.equal(Number(/UPSCALE_MAX_LONG = (\d+)/.exec(py)?.[1]), MAX_OUT_LONG);
	// still_scale is stillScaleForTrellis: 4 when it fits, else 2, else nothing.
	const stillScale = (w: number, h: number) => {
		const long = Math.max(w, h);
		if (long < 8 || long >= TRELLIS_SKIP_LONG) return null;
		if (long * 4 <= MAX_OUT_LONG) return 4;
		return long * 2 <= MAX_OUT_LONG ? 2 : null;
	};
	for (const [w, h] of [[4, 4], [512, 512], [960, 540], [961, 400], [1200, 900], [1535, 1535], [1536, 800], [4000, 3000]]) {
		assert.equal(stillScale(w, h), stillScaleForTrellis(w, h), `${w}×${h}`);
	}
	assert.match(py, /if long < 8 or long >= TRELLIS_SKIP_LONG:\n\s+return None\n\s+if long \* 4 <= UPSCALE_MAX_LONG:\n\s+return 4\n\s+return 2 if long \* 2 <= UPSCALE_MAX_LONG else None/);
	// A dark subject's flat result is tried once more on the other plate (buildTrellisMesh).
	assert.match(jobs, /solid\.husk && median != null && median < 80 && inputs\.plate !== "flip"/);
	assert.equal(Number(/DARK_SUBJECT_MEDIAN = (\d+)/.exec(py)?.[1]), 80);
	assert.equal(Number(/MESH_SEED = (\d+)/.exec(py)?.[1]), Number(/trellis_v1\.generate\(pipe, cond, seed=(\d+)\)/.exec(text(`${BOX_NODE}/nodes.py`))?.[1]));
});

test("the Space's job runs the box's steps in the box's order", () => {
	const app = text(`${SPACE}/app.py`);
	const job = app.slice(app.indexOf("def product_mesh("), app.indexOf("def logged(fn):"));
	const box = text(`${BOX_SRC}/comfy-jobs.mjs`);
	const boxJob = box.slice(box.indexOf("export async function runProductMeshJob"));
	const order = (source: string, marks: string[]) => marks.map((m) => source.indexOf(m));
	const rising = (at: number[]) => at.every((n, i) => n >= 0 && (i === 0 || n > at[i - 1]));
	assert.ok(rising(order(boxJob, ["GLASS_STANDIN_PROMPT", "upscaleStillBytes", "ensurePlainBackdrop", "buildTrellisMesh", "dilateGlbAtlases", "flattenPlainGarments"])), "the box's order");
	assert.ok(rising(order(job, ["MESH.GLASS_STANDIN_PROMPT", "upscale(None, src, scale", "MESH.PLAIN_BACKDROP_PROMPT", '_mesh_pass(run, src, "", "mesh")', '"solidify"', '"flip"', 'solid["rejects"]', '"finish"'])), "the Space's order");
	// The node is asked for a watertight product mesh, as buildTrellisMesh asks.
	assert.match(box, /inputs: \{ \.\.\.inputs, watertight: true/);
	assert.equal([...text(`${SPACE}/product_mesh.py`).matchAll(/_generate\(_tensor\(path\), watertight=True, character=False\)/g)].length, 2);
	const post = text(`${SPACE}/mesh/mesh-post.mjs`);
	assert.match(post, /huskRejectsJob\(solid, false\)/);
	assert.match(post, /flattenPlainGarments\(painted\.bytes\)/);
	// The kind is one the API names, and the app's own name for it (lib/desktop/comfy/features.ts).
	assert.match(app, /if kind == "product_mesh":/);
	assert.match(text("lib/desktop/comfy/features.ts"), /jobKinds: \["product_mesh"\]/);
});
