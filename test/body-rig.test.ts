import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { classifyBody } from "../workers/ai-image-video/src/quadruped-rig.mjs";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

function cloud(points: Array<[number, number, number]>) {
	const out = new Float32Array(points.length * 3);
	points.forEach((p, i) => {
		out[i * 3] = p[0];
		out[i * 3 + 1] = p[1];
		out[i * 3 + 2] = p[2];
	});
	return out;
}

test("a tall figure with two feet is a biped", () => {
	const feet = [
		[-0.12, 0.01, 0.02],
		[-0.1, 0.0, 0.04],
		[0.12, 0.01, 0.02],
		[0.1, 0.0, 0.04],
	] as Array<[number, number, number]>;
	const body = [
		[0, 1.7, 0],
		[0, 0.9, 0.05],
	] as Array<[number, number, number]>;
	assert.equal(classifyBody(cloud([...feet, ...body])), "biped");
});

test("a long body with four paws is a quadruped", () => {
	const paws = [
		[-0.2, 0.0, 0.1],
		[-0.18, 0.01, 0.12],
		[0.2, 0.0, 0.1],
		[0.18, 0.01, 0.12],
		[-0.2, 0.0, 1.4],
		[-0.18, 0.01, 1.42],
		[0.2, 0.0, 1.4],
		[0.18, 0.01, 1.42],
	] as Array<[number, number, number]>;
	const back = [
		[0, 0.45, 0.7],
		[0, 0.5, 0.2],
	] as Array<[number, number, number]>;
	assert.equal(classifyBody(cloud([...paws, ...back])), "quadruped");
});

test("an unclear avatar shape stays a biped", () => {
	assert.equal(classifyBody(cloud([[0, 1, 0], [0, 0, 0], [0.1, 0, 0]])), "biped");
});

test("mouths stay at scale 1 and a snout is guessed from the long axis", () => {
	const viseme = read("workers/ai-image-video/src/viseme-morphs.mjs");
	assert.match(viseme, /const scale = 1;/);
	assert.match(viseme, /export function guessSnoutGroups/);
	assert.match(viseme, /export function carveMouthCavity/);
	assert.match(read("workers/ai-image-video/src/mesh-postprocess.mjs"), /guessSnoutGroups/);
	assert.match(read("workers/ai-image-video/src/mesh-postprocess.mjs"), /morphScale: 1/);
});

test("texture turns drop only the turntable negatives", () => {
	const nodes = read("workers/ai-image-video/comfy/custom_nodes/openreel_locked/nodes.py");
	assert.match(nodes, /def _turn_negative/);
	assert.match(nodes, /camera orbit/);
	assert.match(read("workers/ai-image-video/src/comfy-jobs.mjs"), /captureQuarterTurns/);
	assert.match(read("workers/ai-image-video/src/comfy-jobs.mjs"), /free before texture turns/);
	assert.match(read("workers/ai-image-video/src/comfy-jobs.mjs"), /turntable: true/);
	assert.match(read("workers/ai-image-video/src/mesh-solidify.mjs"), /opts\.grid \?\? 128/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /export function flattenPlainGarments/);
	assert.match(read("workers/ai-image-video/src/atlas-dilate.mjs"), /JOINTS_0/);
});

test("a plain torso chart is filled and the head texel stays", async () => {
	const { decodePng8, encodePngRgba, flattenPlainGarments } = await import(
		"../workers/ai-image-video/src/atlas-dilate.mjs"
	);
	const { parseGlb, serializeGlb } = await import("../workers/ai-image-video/src/viseme-morphs.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) {
		rgba[i * 4] = 180;
		rgba[i * 4 + 1] = 180;
		rgba[i * 4 + 2] = 180;
		rgba[i * 4 + 3] = 255;
	}
	const splotch = (1 * w + 2) * 4;
	rgba[splotch] = 30;
	rgba[splotch + 1] = 30;
	rgba[splotch + 2] = 30;
	rgba[0] = 20;
	rgba[1] = 20;
	rgba[2] = 20;
	const png = encodePngRgba(w, h, rgba);
	const coords = [0.2, 0.5, 0.8];
	const pos: number[] = [];
	const uv: number[] = [];
	for (const v of coords) {
		for (const u of coords) {
			pos.push((u - 0.5) * 0.4, 1, (v - 0.5) * 0.2);
			uv.push(u, v);
		}
	}
	pos.push(0, 2, 0, 0, 0, 0);
	uv.push(0, 0, 0.5, 0.5);
	const indices: number[] = [];
	for (let j = 0; j < 2; j++) {
		for (let i = 0; i < 2; i++) {
			const a = j * 3 + i;
			const b = a + 1;
			const c = a + 3;
			const d = c + 1;
			indices.push(a, b, c, b, d, c);
		}
	}
	const packF32 = (values: number[]) => {
		const raw = new Uint8Array(values.length * 4);
		const view = new DataView(raw.buffer);
		for (let i = 0; i < values.length; i++) view.setFloat32(i * 4, values[i], true);
		return raw;
	};
	const posRaw = packF32(pos);
	const uvRaw = packF32(uv);
	const idxRaw = new Uint8Array(indices.length * 2);
	const idxView = new DataView(idxRaw.buffer);
	indices.forEach((v, i) => idxView.setUint16(i * 2, v, true));
	const align = (n: number) => (n + 3) & ~3;
	const uvOff = align(posRaw.length);
	const idxOff = align(uvOff + uvRaw.length);
	const pngOff = align(idxOff + idxRaw.length);
	const bin = new Uint8Array(pngOff + png.length);
	bin.set(posRaw, 0);
	bin.set(uvRaw, uvOff);
	bin.set(idxRaw, idxOff);
	bin.set(png, pngOff);
	const glb = serializeGlb(
		{
			asset: { version: "2.0" },
			buffers: [{ byteLength: bin.length }],
			bufferViews: [
				{ buffer: 0, byteOffset: 0, byteLength: posRaw.length },
				{ buffer: 0, byteOffset: uvOff, byteLength: uvRaw.length },
				{ buffer: 0, byteOffset: idxOff, byteLength: idxRaw.length },
				{ buffer: 0, byteOffset: pngOff, byteLength: png.length },
			],
			accessors: [
				{ bufferView: 0, componentType: 5126, count: pos.length / 3, type: "VEC3" },
				{ bufferView: 1, componentType: 5126, count: uv.length / 2, type: "VEC2" },
				{ bufferView: 2, componentType: 5123, count: indices.length, type: "SCALAR" },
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
	const parsed = parseGlb(flattenPlainGarments(glb));
	const image = parsed.json.images[0];
	assert.ok(image, "flattened GLB still has an atlas image");
	const view = parsed.json.bufferViews[image.bufferView];
	assert.ok(view, "atlas image bufferView is present");
	const start = view.byteOffset ?? 0;
	const decoded = decodePng8(parsed.bin.subarray(start, start + (view.byteLength ?? 0)));
	assert.ok(decoded);
	assert.ok(decoded.rgba[splotch] > 100, `splotch stayed ${decoded.rgba[splotch]}`);
	assert.ok(decoded.rgba[0] < 40, `head texel changed to ${decoded.rgba[0]}`);
});
