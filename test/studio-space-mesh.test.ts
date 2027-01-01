/**
 * A product's 3D model on the Hugging Face Studio Space (workers/zerogpu-studio, kind `product_mesh`) is made the way
 * the GPU boxes make it: the Space runs the boxes' own node and after-steps, copied byte for byte, and this
 * holds the copies and the few things product_mesh.py and app.py repeat (prompts, sizes, the order of the steps)
 * to the box's.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { decodePng8, encodePngRgba } from "../workers/ai-image-video/src/atlas-dilate.mjs";
import { TRELLIS_SKIP_LONG, MAX_OUT_LONG, stillScaleForTrellis } from "../workers/ai-image-video/src/upscale-job.mjs";
import { BLACK_BACKDROP_PROMPT, PLAIN_BACKDROP_PROMPT } from "../workers/ai-image-video/src/comfy-jobs.mjs";
import { parseGlb, serializeGlb } from "../workers/ai-image-video/src/viseme-morphs.mjs";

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
	assert.equal(joined("BLACK_BACKDROP_PROMPT"), BLACK_BACKDROP_PROMPT);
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
	assert.ok(rising(order(boxJob, ["GLASS_STANDIN_PROMPT", "upscaleStillBytes", "ensurePlainBackdrop", "buildTrellisMesh", "dilateGlbAtlases"])), "the box's order");
	assert.ok(rising(order(job, ["MESH.GLASS_STANDIN_PROMPT", "upscale(None, src, scale", "MESH.PLAIN_BACKDROP_PROMPT", "MESH.is_pale_product(src)", "_klein_redraw(run, photo, MESH.BLACK_BACKDROP_PROMPT", '_mesh_pass(run, src, "", "mesh")', '"solidify"', '"flip"', 'solid["rejects"]', '"finish"'])), "the Space's order");
	// The node is asked for a watertight product mesh, as buildTrellisMesh asks.
	assert.match(box, /inputs: \{ \.\.\.inputs, watertight: true/);
	assert.equal([...text(`${SPACE}/product_mesh.py`).matchAll(/_generate\(_tensor\(path\), watertight=True, character=False\)/g)].length, 2);
	const post = text(`${SPACE}/mesh/mesh-post.mjs`);
	assert.match(post, /huskRejectsJob\(solid, false\)/);
	// Both leave a product's colours as baked, unlike a character's, and drop what the steps before left unused.
	for (const source of [boxJob.slice(0, boxJob.indexOf("export async function runMeshJob")), post]) {
		assert.doesNotMatch(source, /flattenPlainGarments/);
		assert.match(source, /dilateGlbAtlases\([\w.]+, \{ blendSeams: false \}\)/);
		assert.match(source, /compactGlb\(/);
	}
	// The kind is one the API names, and the app's own name for it (lib/desktop/comfy/features.ts).
	assert.match(app, /if kind == "product_mesh":/);
	assert.match(text("lib/desktop/comfy/features.ts"), /jobKinds: \["product_mesh"\]/);
});

/**
 * A wall two units wide whose colour runs smoothly from yellow to white, in two texture pieces that meet in its
 * middle: one in the left half of the atlas, one in the right. A small red square stands apart from it; its piece of
 * the atlas lies right beside the left one's edge, as the many small pieces of a real model do.
 */
const ATLAS = { width: 512, height: 256 };
const shade = (x: number) => [235 + 8 * x, 200 + 25 * x, 40 + 80 * x].map(Math.round);
const RED = { rgb: [150, 20, 20], cells: { left: 232, right: 238, top: 118, bottom: 138 } };
const pieceU = (piece: number, x: number) => (piece ? 0.55 : 0.05) + 0.4 * (x - piece);
function twoPieceWall(): Uint8Array {
	const rgba = new Uint8Array(ATLAS.width * ATLAS.height * 4).fill(255);
	for (let i = 0; i < ATLAS.width * ATLAS.height; i++) {
		const u = ((i % ATLAS.width) + 0.5) / ATLAS.width;
		const piece = u < 0.5 ? 0 : 1;
		rgba.set(shade(piece + Math.min(1, Math.max(0, (u - pieceU(piece, piece)) / 0.4))), i * 4);
		const [col, row] = [i % ATLAS.width, Math.floor(i / ATLAS.width)];
		const { left, right, top, bottom } = RED.cells;
		if (col >= left && col <= right && row >= top && row <= bottom) rgba.set(RED.rgb, i * 4);
	}
	const positions: number[] = [];
	const uvs: number[] = [];
	const indices: number[] = [];
	for (const piece of [0, 1]) {
		const from = positions.length / 3;
		for (let row = 0; row < 5; row++) {
			for (let col = 0; col < 5; col++) {
				positions.push(piece + col / 4, row / 4, 0);
				uvs.push(pieceU(piece, piece + col / 4), 0.1 + 0.2 * row);
				const at = from + row * 5 + col;
				if (row < 4 && col < 4) indices.push(at, at + 1, at + 5, at + 1, at + 6, at + 5);
			}
		}
	}
	const from = positions.length / 3;
	for (const [col, row] of [["left", "top"], ["right", "top"], ["left", "bottom"], ["right", "bottom"]] as const) {
		positions.push(col === "left" ? 5 : 5.1, row === "top" ? 0 : 0.1, 0);
		uvs.push((RED.cells[col] + 0.5) / ATLAS.width, (RED.cells[row] + 0.5) / ATLAS.height);
	}
	indices.push(from, from + 1, from + 2, from + 1, from + 3, from + 2);
	const parts = [new Float32Array(positions), new Float32Array(uvs), new Uint32Array(indices), encodePngRgba(ATLAS.width, ATLAS.height, rgba)].map(
		(part) => new Uint8Array(part.buffer, part.byteOffset, part.byteLength),
	);
	const bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number }> = [];
	let end = 0;
	for (const part of parts) {
		bufferViews.push({ buffer: 0, byteOffset: end, byteLength: part.length });
		end += (part.length + 3) & ~3;
	}
	const bin = new Uint8Array(end);
	parts.forEach((part, i) => bin.set(part, bufferViews[i].byteOffset));
	return serializeGlb(
		{
			asset: { version: "2.0" },
			buffers: [{ byteLength: end }],
			bufferViews,
			accessors: [
				{ bufferView: 0, componentType: 5126, count: positions.length / 3, type: "VEC3" },
				{ bufferView: 1, componentType: 5126, count: uvs.length / 2, type: "VEC2" },
				{ bufferView: 2, componentType: 5125, count: indices.length, type: "SCALAR" },
			],
			images: [{ bufferView: 3, mimeType: "image/png" }],
			textures: [{ source: 0 }],
			materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
			meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2, material: 0 }] }],
			nodes: [{ mesh: 0 }],
			scenes: [{ nodes: [0] }],
			scene: 0,
		},
		bin,
	);
}

test("a finished product keeps the colours it was baked with, and nothing unused stays in its file", () => {
	const dir = mkdtempSync(join(tmpdir(), "mesh-finish-"));
	try {
		writeFileSync(join(dir, "in.glb"), twoPieceWall());
		execFileSync(process.execPath, [`${SPACE}/mesh/mesh-post.mjs`, "finish", join(dir, "in.glb"), join(dir, "out.glb")]);
		const { json, bin } = parseGlb(new Uint8Array(readFileSync(join(dir, "out.glb"))));
		const view = json.bufferViews[json.images[0].bufferView];
		const start = view.byteOffset ?? 0;
		const { rgba } = decodePng8(bin.subarray(start, start + (view.byteLength ?? 0)));
		const cell = (col: number) => [...rgba.subarray(((ATLAS.height / 2) * ATLAS.width + col) * 4).subarray(0, 3)];
		const colour = (piece: number, x: number) => cell(Math.floor(pieceU(piece, x) * ATLAS.width));
		const off = (a: number[], b: number[]) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
		for (const [piece, x] of [[0, 0.1], [0, 0.5], [0, 0.9], [1, 1.1], [1, 1.5], [1, 1.9]]) {
			assert.ok(off(colour(piece, x), shade(x)) <= 4, `at ${x}: ${colour(piece, x)}, baked ${shade(x)}`);
		}
		assert.ok(off(colour(0, 0.98), colour(1, 1.02)) <= 6, `the seam shows: ${colour(0, 0.98)} beside ${colour(1, 1.02)}`);
		for (let col = RED.cells.left; col <= RED.cells.right; col++) assert.deepEqual(cell(col), RED.rgb, `a speck at ${col}`);
		const used = json.bufferViews.reduce((sum, v) => sum + (((v.byteLength ?? 0) + 3) & ~3), 0);
		assert.equal(bin.length, used);
		assert.equal(json.accessors.length, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
