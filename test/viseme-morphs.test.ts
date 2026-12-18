/**
 * Mixamo inspect, viseme morph bake, skin+morph coexistence.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	FACE_MORPH_NAMES,
	VISEME_MORPH_NAMES,
	bakeVisemeMorphs,
	buildTriangleGlb,
	clampFaceDetectToHead,
	ensureIdleClip,
	guessFaceGroups,
	inspectGlb,
	parseGlb,
	placeFeetOnGround,
	primitiveHasSkin,
	serializeGlb,
	MIXAMO_CORE_BONES,
} from "../workers/ai-image-video/src/viseme-morphs.mjs";

test("Mixamo-like fixture reports core joint names and rigged:true", () => {
	const glb = buildTriangleGlb({ withSkin: true });
	const info = inspectGlb(glb);
	assert.equal(info.rigged, true);
	assert.ok(info.mixamoBones.includes("Hips"));
	assert.ok(info.mixamoBones.includes("Head"));
	assert.ok(info.hasSkin);
	for (const name of ["Hips", "Head", "LeftArm"]) {
		assert.ok(MIXAMO_CORE_BONES.includes(name), name);
	}
});

test("mouth bake writes five viseme names; miss-face returns empty", () => {
	const glb = buildTriangleGlb({ withSkin: true });
	const miss = bakeVisemeMorphs(glb, { missFace: true, lipIndices: [] });
	assert.deepEqual(miss.visemeMorphs, []);
	assert.deepEqual(miss.faceMorphs, []);
	assert.equal(inspectGlb(miss.bytes).visemeMorphs.length, 0);

	const lipsOnly = bakeVisemeMorphs(glb, {
		lipIndices: [0, 1, 2],
		upperIndices: [0, 1],
		lowerIndices: [2],
	});
	assert.deepEqual(lipsOnly.visemeMorphs, [...VISEME_MORPH_NAMES]);
	assert.ok(lipsOnly.faceMorphs.includes("jawOpen"));
	assert.ok(!lipsOnly.faceMorphs.includes("blinkLeft"));
	assert.deepEqual(inspectGlb(lipsOnly.bytes).visemeMorphs, [...VISEME_MORPH_NAMES]);
});

test("full face detect bakes jaw, blinks, look, brows, smile", () => {
	const glb = buildTriangleGlb({ withSkin: true, withMorphs: true });
	const info = inspectGlb(glb);
	assert.deepEqual(info.visemeMorphs, [...VISEME_MORPH_NAMES]);
	for (const name of [
		"jawOpen",
		"blinkLeft",
		"blinkRight",
		"lookUp",
		"happy",
		"browInnerUp",
	]) {
		assert.ok(info.faceMorphs.includes(name), name);
	}
	assert.ok(info.faceMorphs.length > 5);
	assert.ok(FACE_MORPH_NAMES.includes("cheekSquint"));
});

test("aa morph on a skinned mesh does not drop JOINTS_0 / WEIGHTS_0", () => {
	const glb = buildTriangleGlb({ withSkin: true, withMorphs: true });
	assert.equal(primitiveHasSkin(glb), true);
	const { json } = parseGlb(glb);
	const prim = json.meshes[0].primitives[0];
	assert.ok(prim.attributes.JOINTS_0 != null);
	assert.ok(prim.attributes.WEIGHTS_0 != null);
	assert.ok((prim.targets?.length ?? 0) >= 5);
	const aa = inspectGlb(glb);
	assert.ok(aa.visemeMorphs.includes("aa"));
	assert.equal(aa.rigged, true);
});

test("bind-pose Mixamo mesh gets an idle clip", () => {
	const glb = buildTriangleGlb({ withSkin: true });
	assert.equal(inspectGlb(glb).animations.length, 0);
	const withIdle = ensureIdleClip(glb);
	const info = inspectGlb(withIdle);
	assert.ok(info.animations.includes("idle"));
});

test("placeFeetOnGround lifts a hips-origin bind onto y=0", () => {
	const glb = buildTriangleGlb({ withSkin: true });
	const lifted = placeFeetOnGround(glb);
	const { json } = parseGlb(lifted);
	const hips = json.nodes.find((n) => n.name === "Hips");
	assert.ok(hips);
	assert.ok((hips.translation?.[1] ?? 0) > 0.015, `hips y=${hips.translation?.[1]}`);
});

test("guessFaceGroups on a tall figure uses the head, not the chest", () => {
	const nHead = 36;
	const nBody = 36;
	const positions = new Float32Array((nHead + nBody) * 3);
	for (let i = 0; i < nHead; i++) {
		positions[i * 3] = (i % 6) * 0.02 - 0.05;
		positions[i * 3 + 1] = 0.9 + (i % 3) * 0.02;
		positions[i * 3 + 2] = 0.12;
	}
	for (let i = 0; i < nBody; i++) {
		const o = (nHead + i) * 3;
		positions[o] = (i % 6) * 0.04 - 0.1;
		positions[o + 1] = 0.2;
		positions[o + 2] = 0.05;
	}
	const posRaw = new Uint8Array(positions.buffer.slice(0));
	const json = {
		asset: { version: "2.0" },
		buffers: [{ byteLength: posRaw.length }],
		bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: posRaw.length }],
		accessors: [
			{
				bufferView: 0,
				componentType: 5126,
				count: nHead + nBody,
				type: "VEC3",
				max: [0.1, 0.94, 0.12],
				min: [-0.1, 0.2, 0.05],
			},
		],
		meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
		nodes: [{ mesh: 0, name: "body" }],
		scenes: [{ nodes: [0] }],
		scene: 0,
	};
	const detect = guessFaceGroups(serializeGlb(json, posRaw));
	assert.equal(detect.missFace, false);
	assert.ok(detect.lipIndices.length >= 8);
	assert.ok((detect.morphScale ?? 1) <= 1.5, "TRELLIS visemes must not yank the whole front cap");
	for (const i of detect.lipIndices) {
		assert.ok(positions[i * 3 + 1] > 0.8, `lip ${i} y=${positions[i * 3 + 1]}`);
	}
});

test("guessFaceGroups on a T-pose still uses the head, not the chest", () => {
	const nHead = 36;
	const nChest = 24;
	const nHips = 24;
	const nArms = 24;
	const count = nHead + nChest + nHips + nArms;
	const positions = new Float32Array(count * 3);
	for (let i = 0; i < nHead; i++) {
		positions[i * 3] = (i % 6) * 0.02 - 0.05;
		positions[i * 3 + 1] = 0.9 + (i % 3) * 0.02;
		positions[i * 3 + 2] = 0.12;
	}
	for (let i = 0; i < nChest; i++) {
		const o = (nHead + i) * 3;
		positions[o] = (i % 6) * 0.03 - 0.08;
		positions[o + 1] = 0.55;
		positions[o + 2] = 0.08;
	}
	for (let i = 0; i < nHips; i++) {
		const o = (nHead + nChest + i) * 3;
		positions[o] = (i % 6) * 0.03 - 0.08;
		positions[o + 1] = 0.12;
		positions[o + 2] = 0.04;
	}
	for (let i = 0; i < nArms; i++) {
		const o = (nHead + nChest + nHips + i) * 3;
		positions[o] = i < nArms / 2 ? -0.9 : 0.9;
		positions[o + 1] = 0.72;
		positions[o + 2] = 0.02;
	}
	const posRaw = new Uint8Array(positions.buffer.slice(0));
	const json = {
		asset: { version: "2.0" },
		buffers: [{ byteLength: posRaw.length }],
		bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: posRaw.length }],
		accessors: [
			{
				bufferView: 0,
				componentType: 5126,
				count,
				type: "VEC3",
				max: [0.9, 0.94, 0.12],
				min: [-0.9, 0.12, 0.02],
			},
		],
		meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
		nodes: [{ mesh: 0, name: "body" }],
		scenes: [{ nodes: [0] }],
		scene: 0,
	};
	const detect = guessFaceGroups(serializeGlb(json, posRaw));
	assert.equal(detect.missFace, false);
	for (const i of detect.lipIndices) {
		assert.ok(positions[i * 3 + 1] > 0.85, `lip ${i} y=${positions[i * 3 + 1]} landed on the neck`);
	}
});

test("clampFaceDetectToHead drops neck verts from MediaPipe lips", () => {
	const n = 40;
	const positions = new Float32Array(n * 3);
	for (let i = 0; i < 20; i++) {
		positions[i * 3] = (i % 5) * 0.02 - 0.04;
		positions[i * 3 + 1] = 0.9;
		positions[i * 3 + 2] = 0.12;
	}
	for (let i = 20; i < n; i++) {
		positions[i * 3] = (i % 5) * 0.02 - 0.04;
		positions[i * 3 + 1] = 0.55;
		positions[i * 3 + 2] = 0.1;
	}
	const clamped = clampFaceDetectToHead(
		{
			missFace: false,
			lipIndices: [0, 1, 2, 3, 4, 5, 6, 7, 20, 21, 22, 23],
			jawIndices: [20, 21],
			morphScale: 2.4,
		},
		positions,
	);
	assert.equal(clamped.missFace, false);
	assert.ok(clamped.lipIndices.every((i) => positions[i * 3 + 1] > 0.8));
	assert.equal(clamped.jawIndices?.length, 0);
	assert.ok((clamped.morphScale ?? 0) <= 1.2);
});

test("biped fallback skins an unrigged mesh and writes a walk clip", async () => {
	const { applyBipedAutorig } = await import("../workers/ai-image-video/src/biped-autorig.mjs");
	const glb = buildTriangleGlb();
	assert.equal(inspectGlb(glb).rigged, false);
	const rigged = applyBipedAutorig(glb);
	const info = inspectGlb(rigged);
	assert.equal(info.rigged, true);
	assert.equal(info.hasSkin, true);
	assert.ok(info.animations.includes("walk"));
	assert.ok(info.animations.includes("sit"));
	assert.ok(info.animations.includes("getUp"));
	assert.ok(info.animations.includes("lie"));
	assert.ok(info.animations.includes("eat"));
	assert.ok(info.animations.includes("lift"));
	assert.ok(info.animations.includes("wave"));
	assert.equal(primitiveHasSkin(rigged), true);
	const parsed = parseGlb(rigged);
	const walk = parsed.json.animations.find((a) => a.name === "walk");
	assert.ok(walk);
	const walkBones = walk.channels.map((c) => parsed.json.nodes[c.target.node].name);
	assert.ok(walkBones.some((n) => String(n).includes("LeftArm")));
	assert.ok(walkBones.some((n) => String(n).includes("RightArm")));
	assert.ok(walkBones.some((n) => String(n).includes("LeftForeArm")));
	assert.ok(walkBones.some((n) => String(n).includes("RightForeArm")));
});

test("biped walk does not skin a left foot vertex to the right leg", async () => {
	const { applyBipedAutorig } = await import("../workers/ai-image-video/src/biped-autorig.mjs");
	const { serializeGlb } = await import("../workers/ai-image-video/src/viseme-morphs.mjs");
	const positions = new Float32Array([
		-0.2, 0, 0, 0.2, 0, 0, -0.2, 1, 0, 0.2, 1, 0,
	]);
	const posRaw = new Uint8Array(positions.buffer.slice(0));
	const json = {
		asset: { version: "2.0" },
		buffers: [{ byteLength: posRaw.length }],
		bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: posRaw.length }],
		accessors: [
			{
				bufferView: 0,
				componentType: 5126,
				count: 4,
				type: "VEC3",
				max: [0.2, 1, 0],
				min: [-0.2, 0, 0],
			},
		],
		meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
		nodes: [{ mesh: 0, name: "body" }],
		scenes: [{ nodes: [0] }],
		scene: 0,
	};
	const glb = applyBipedAutorig(serializeGlb(json, posRaw));
	const parsed = parseGlb(glb);
	const prim = parsed.json.meshes[0].primitives[0];
	const bones = parsed.json.skins[0].joints.map((i) => parsed.json.nodes[i].name);
	const jAcc = parsed.json.accessors[prim.attributes.JOINTS_0];
	const wAcc = parsed.json.accessors[prim.attributes.WEIGHTS_0];
	const jView = parsed.json.bufferViews[jAcc.bufferView];
	const wView = parsed.json.bufferViews[wAcc.bufferView];
	const joints = parsed.bin.subarray(
		(jView.byteOffset ?? 0) + (jAcc.byteOffset ?? 0),
		(jView.byteOffset ?? 0) + (jAcc.byteOffset ?? 0) + 16,
	);
	const wDv = new DataView(
		parsed.bin.buffer,
		parsed.bin.byteOffset + (wView.byteOffset ?? 0) + (wAcc.byteOffset ?? 0),
		16 * 4,
	);
	const leftNames = [];
	for (let k = 0; k < 4; k++) {
		if (wDv.getFloat32(k * 4, true) < 0.05) continue;
		leftNames.push(bones[joints[k]]);
	}
	assert.ok(leftNames.some((n) => String(n).includes("Left")));
	assert.equal(
		leftNames.some((n) => String(n).includes("Right")),
		false,
	);
	const again = applyBipedAutorig(glb, { replace: true });
	assert.equal(inspectGlb(again).animations.filter((n) => n === "walk").length, 1);
});

test("front overhang skins to Belly so hips can stride behind it", async () => {
	const { applyBipedAutorig } = await import("../workers/ai-image-video/src/biped-autorig.mjs");
	const { serializeGlb } = await import("../workers/ai-image-video/src/viseme-morphs.mjs");
	const positions = new Float32Array([
		0, 0.42, -0.12, 0, 0.52, 0.38, -0.15, 0.02, 0.05, 0.15, 0.02, 0.05, 0, 0.95, 0.08,
	]);
	const posRaw = new Uint8Array(positions.buffer.slice(0));
	const json = {
		asset: { version: "2.0" },
		buffers: [{ byteLength: posRaw.length }],
		bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: posRaw.length }],
		accessors: [
			{
				bufferView: 0,
				componentType: 5126,
				count: 5,
				type: "VEC3",
				max: [0.15, 0.95, 0.38],
				min: [-0.15, 0.02, -0.12],
			},
		],
		meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
		nodes: [{ mesh: 0, name: "body" }],
		scenes: [{ nodes: [0] }],
		scene: 0,
	};
	const glb = applyBipedAutorig(serializeGlb(json, posRaw));
	const parsed = parseGlb(glb);
	const prim = parsed.json.meshes[0].primitives[0];
	const bones = parsed.json.skins[0].joints.map((i) => parsed.json.nodes[i].name);
	assert.ok(
		bones.some((n) => String(n).toLowerCase().includes("belly")),
		`bones ${bones.join(",")}`,
	);
	const jAcc = parsed.json.accessors[prim.attributes.JOINTS_0];
	const wAcc = parsed.json.accessors[prim.attributes.WEIGHTS_0];
	const jView = parsed.json.bufferViews[jAcc.bufferView];
	const wView = parsed.json.bufferViews[wAcc.bufferView];
	const jOff = (jView.byteOffset ?? 0) + (jAcc.byteOffset ?? 0);
	const wOff = (wView.byteOffset ?? 0) + (wAcc.byteOffset ?? 0);
	const bellyI = parsed.json.skins[0].joints.findIndex((i) =>
		String(parsed.json.nodes[i].name).toLowerCase().includes("belly"),
	);
	assert.ok(bellyI >= 0);
	const front = 1;
	let best = 0;
	let bestW = -1;
	const jDv = new DataView(parsed.bin.buffer, parsed.bin.byteOffset + jOff);
	const wDv = new DataView(parsed.bin.buffer, parsed.bin.byteOffset + wOff);
	for (let k = 0; k < 4; k++) {
		const j =
			jAcc.componentType === 5121
				? parsed.bin[jOff + front * 4 + k]
				: jDv.getUint16((front * 4 + k) * 2, true);
		const w = wDv.getFloat32((front * 4 + k) * 4, true);
		if (w > bestW) {
			bestW = w;
			best = j;
		}
	}
	assert.equal(best, bellyI, `front vert heaviest joint ${bones[best]} w=${bestW}`);
	const walk = parsed.json.animations.find((a) => a.name === "walk");
	assert.ok(walk);
	assert.ok(
		walk.channels.some(
			(c) =>
				c.target.path === "translation" &&
				String(parsed.json.nodes[c.target.node].name).includes("Hips"),
		),
		"walk translates hips so the butt can stride behind the belly",
	);
});

test("ensureCharacterActions is idempotent and does not duplicate walk", async () => {
	const { applyBipedAutorig, ensureCharacterActions } = await import(
		"../workers/ai-image-video/src/biped-autorig.mjs"
	);
	const once = applyBipedAutorig(buildTriangleGlb());
	const twice = ensureCharacterActions(once);
	const names = inspectGlb(twice).animations;
	assert.equal(names.filter((n) => n === "walk").length, 1);
	assert.equal(names.filter((n) => n === "sit").length, 1);
	assert.equal(names.filter((n) => n === "lie").length, 1);
	assert.equal(names.filter((n) => n === "eat").length, 1);
	assert.equal(names.filter((n) => n === "lift").length, 1);
	assert.equal(names.filter((n) => n === "getUp").length, 1);
});

function f32bytes(arr: number[]) {
	return new Uint8Array(Float32Array.from(arr).buffer.slice(0));
}

function u16bytes(arr: number[]) {
	return new Uint8Array(Uint16Array.from(arr).buffer.slice(0));
}

function buildIndexedGlb(positions: number[], indices: number[]) {
	let minX = Infinity;
	let minY = Infinity;
	let minZ = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < positions.length; i += 3) {
		if (positions[i] < minX) minX = positions[i];
		if (positions[i + 1] < minY) minY = positions[i + 1];
		if (positions[i + 2] < minZ) minZ = positions[i + 2];
		if (positions[i] > maxX) maxX = positions[i];
		if (positions[i + 1] > maxY) maxY = positions[i + 1];
		if (positions[i + 2] > maxZ) maxZ = positions[i + 2];
	}
	const posRaw = f32bytes(positions);
	const idxRaw = u16bytes(indices);
	const json = {
		asset: { version: "2.0" },
		buffers: [{ byteLength: posRaw.length + idxRaw.length }],
		bufferViews: [
			{ buffer: 0, byteOffset: 0, byteLength: posRaw.length, target: 34962 },
			{ buffer: 0, byteOffset: posRaw.length, byteLength: idxRaw.length, target: 34963 },
		],
		accessors: [
			{
				bufferView: 0,
				componentType: 5126,
				count: positions.length / 3,
				type: "VEC3",
				min: [minX, minY, minZ],
				max: [maxX, maxY, maxZ],
			},
			{ bufferView: 1, componentType: 5123, count: indices.length, type: "SCALAR" },
		],
		meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
		nodes: [{ mesh: 0, name: "body" }],
		scenes: [{ nodes: [0] }],
		scene: 0,
	};
	const bin = new Uint8Array(posRaw.length + idxRaw.length);
	bin.set(posRaw, 0);
	bin.set(idxRaw, posRaw.length);
	return serializeGlb(json, bin);
}

test("avatar leg split cuts calf webbing and leaves the torso connected", async () => {
	const { splitCharacterLegs, lowerBodyStraddleCount } = await import(
		"../workers/ai-image-video/src/split-character-legs.mjs"
	);
	const positions = [
		-0.15, 0.0, 0, -0.05, 0.0, 0, -0.1, 0.3, 0,
		0.05, 0.0, 0, 0.15, 0.0, 0, 0.1, 0.3, 0,
		-0.05, 0.12, 0.02, 0.05, 0.12, 0.02, 0.0, 0.22, 0.02,
		-0.1, 0.8, 0, 0.1, 0.8, 0, 0.0, 0.95, 0,
	];
	const indices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
	const src = buildIndexedGlb(positions, indices);
	assert.ok(lowerBodyStraddleCount(src) >= 1, "fixture welds the calves");
	const out = splitCharacterLegs(src);
	assert.equal(out.split, true);
	assert.equal(lowerBodyStraddleCount(out.bytes), 0);
	const { json, bin } = parseGlb(out.bytes);
	const prim = json.meshes[0].primitives[0];
	const acc = json.accessors[prim.attributes.POSITION];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset);
	const vertCount = acc.count ?? 0;
	let torso = false;
	for (let i = 0; i < vertCount; i++) {
		const y = dv.getFloat32((i * 3 + 1) * 4, true);
		if (y > 0.7) torso = true;
	}
	assert.equal(torso, true, "pelvis/torso verts stay");
});

test("small puncture holes are filled without a watertight solid", async () => {
	const { fillCharacterHoles } = await import(
		"../workers/ai-image-video/src/split-character-legs.mjs"
	);
	const positions = [
		-0.1, 0, 0, 0.1, 0, 0, 0, 0, 0.1, -0.1, 1, 0, 0.1, 1, 0, 0, 1, 0.1, -0.05,
		0.62, 0.12, 0.05, 0.62, 0.12, 0.05, 0.72, 0.12,
	];
	const indices = [0, 1, 2, 3, 4, 5, 6, 7, 8];
	const src = buildIndexedGlb(positions, indices);
	const out = fillCharacterHoles(src);
	assert.ok(out.filled >= 1, `filled ${out.filled}`);
	const { json, bin } = parseGlb(out.bytes);
	const prim = json.meshes[0].primitives[0];
	assert.ok(prim.indices != null);
	const acc = json.accessors[prim.indices];
	assert.ok((acc.count ?? 0) >= 12, "missing tet face comes back as at least one extra triangle");
	void bin;
});

test("inner limb walls recede into each thigh instead of a planar clip", async () => {
	const { splitCharacterLegs, lowerBodyStraddleCount, innerLimbXSpread } =
		await import("../workers/ai-image-video/src/split-character-legs.mjs");
	const positions: number[] = [];
	const indices: number[] = [];
	const push = (x: number, y: number, z: number) => {
		positions.push(x, y, z);
		return positions.length / 3 - 1;
	};
	const quad = (a: number, b: number, c: number, d: number) => {
		indices.push(a, b, c, a, c, d);
	};
	for (let s = 0; s < 8; s++) {
		const y0 = (s / 8) * 0.4;
		const y1 = ((s + 1) / 8) * 0.4;
		const z0 = -0.06;
		const z1 = 0.06;
		const l0 = push(-0.16, y0, z0);
		const l1 = push(-0.04, y0, z0);
		const l2 = push(-0.04, y1, z1);
		const l3 = push(-0.16, y1, z1);
		quad(l0, l1, l2, l3);
		const r0 = push(0.04, y0, z0);
		const r1 = push(0.16, y0, z0);
		const r2 = push(0.16, y1, z1);
		const r3 = push(0.04, y1, z1);
		quad(r0, r1, r2, r3);
		const w0 = push(-0.05, y0 + 0.02, 0.01);
		const w1 = push(0.05, y0 + 0.02, 0.01);
		const w2 = push(0.05, y1 - 0.02, 0.02);
		const w3 = push(-0.05, y1 - 0.02, 0.02);
		quad(w0, w1, w2, w3);
	}
	const head = push(0, 0.95, 0);
	const hl = push(-0.1, 0.8, 0);
	const hr = push(0.1, 0.8, 0);
	indices.push(hl, hr, head);
	const src = buildIndexedGlb(positions, indices);
	const out = splitCharacterLegs(src);
	assert.equal(out.split, true);
	assert.equal(lowerBodyStraddleCount(out.bytes), 0);
	assert.ok((out.innerWalls ?? 0) >= 1, "inner thigh/calf walls lofted");
	const spread = innerLimbXSpread(out.bytes);
	assert.ok(spread.left > 0 && spread.right > 0, "both legs keep mesh");
});

test("already-separate legs and busts are left alone", async () => {
	const { splitCharacterLegs } = await import(
		"../workers/ai-image-video/src/split-character-legs.mjs"
	);
	const separate = buildIndexedGlb(
		[-0.15, 0, 0, -0.05, 0, 0, -0.1, 0.9, 0, 0.05, 0, 0, 0.15, 0, 0, 0.1, 0.9, 0],
		[0, 1, 2, 3, 4, 5],
	);
	const sep = splitCharacterLegs(separate);
	assert.equal(sep.split, false);
	const bust = buildIndexedGlb(
		[-0.2, 0, 0, 0.2, 0, 0, 0, 0.15, 0],
		[0, 1, 2],
	);
	const short = splitCharacterLegs(bust);
	assert.equal(short.split, false);
	assert.equal(short.reason, "not a full figure");
});

test("atlas dilate pads UV occupancy without eating the chart", async () => {
	const {
		decodePng8,
		dilateRgba,
		encodePngRgba,
		rasterizeUvOccupancy,
	} = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	rgba[0] = 200;
	rgba[1] = 10;
	rgba[2] = 10;
	rgba[3] = 255;
	const occ = new Uint8Array(w * h);
	occ[0] = 1;
	const out = dilateRgba(rgba, occ, w, h, 1);
	assert.equal(out[4], 200);
	assert.equal(out[w * 4], 200);
	assert.equal(out[w * 4 + 4], 0);
	const png = encodePngRgba(w, h, rgba);
	const back = decodePng8(png);
	assert.equal(back.width, 8);
	assert.equal(back.rgba[0], 200);
	const u = new Float32Array([0, 0, 0]);
	const v = new Float32Array([0, 0, 0]);
	const mask = rasterizeUvOccupancy(u, v, new Uint32Array([0, 1, 2]), 8, 8);
	assert.equal(mask[0], 1);
});

test("photo projection overwrites front-head atlas with still colors", async () => {
	const { paintPhotoOnHead } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 80;
		rgba[i + 1] = 80;
		rgba[i + 2] = 80;
		rgba[i + 3] = 255;
	}
	const positions = new Float32Array([
		-0.2, 0.9, 0.2, 0.2, 0.9, 0.2, 0, 1.0, 0.2, -0.2, 0, 0.2, 0.2, 0, 0.2, 0, 0.1, 0.2,
	]);
	const u = new Float32Array([0, 1, 0.5, 0, 1, 0.5]);
	const v = new Float32Array([1, 1, 0.5, 0.2, 0.2, 0]);
	const indices = new Uint32Array([0, 1, 2]);
	const pw = 4;
	const ph = 4;
	const photo = new Uint8Array(pw * ph * 4);
	for (let y = 0; y < ph; y++) {
		for (let x = 0; x < pw; x++) {
			const i = (y * pw + x) * 4;
			photo[i] = y < 2 ? 20 : 200;
			photo[i + 1] = y < 2 ? 220 : 20;
			photo[i + 2] = 20;
			photo[i + 3] = 255;
		}
	}
	const out = paintPhotoOnHead(rgba, w, h, positions, u, v, indices, {
		rgba: photo,
		width: pw,
		height: ph,
	});
	let green = 0;
	for (let i = 0; i < out.length; i += 4) {
		if (out[i + 1] > 150 && out[i] < 80) green += 1;
	}
	assert.ok(green >= 3, `front head should pick up the still, painted ${green} px`);
});

test("sealCharacterParts caps each leg and leaves a mouth-sized head hole", async () => {
	const { sealCharacterParts, countOpenLoops } = await import(
		"../workers/ai-image-video/src/split-character-legs.mjs"
	);
	const positions = [
		-0.16, 0, 0, -0.04, 0, 0, -0.1, 0, 0.08, -0.1, 0.32, 0,
		0.04, 0, 0, 0.16, 0, 0, 0.1, 0, 0.08, 0.1, 0.32, 0,
		-0.08, 0.7, 0.05, 0.08, 0.7, 0.05, 0, 0.95, 0.05,
		-0.03, 0.78, 0.18, 0.03, 0.78, 0.18, 0, 0.84, 0.18,
		-0.03, 0.78, 0.12, 0.03, 0.78, 0.12, 0, 0.84, 0.12,
	];
	const indices = [
		0, 1, 2, 0, 1, 3, 1, 2, 3,
		4, 5, 6, 4, 5, 7, 5, 6, 7,
		8, 9, 10,
		11, 12, 13, 14, 16, 15,
	];
	const src = buildIndexedGlb(positions, indices);
	const before = countOpenLoops(src);
	const out = sealCharacterParts(src);
	assert.equal(out.sealed, true, out.reason ?? "sealed");
	assert.ok((out.filledLeft ?? 0) + (out.filledRight ?? 0) >= 1, `legs filled ${out.filledLeft}/${out.filledRight}`);
	const after = countOpenLoops(out.bytes);
	assert.ok(after.total >= 1, "mouth opening stays a hole");
	assert.ok(after.total <= before.total, "other holes close");
});

test("photo face crop maps onto the mesh AABB with y=0 at the top", async () => {
	const { faceBoxFromPhotoCrop } = await import(
		"../workers/ai-image-video/src/split-character-legs.mjs"
	);
	const { resolveFaceCrop } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const box = faceBoxFromPhotoCrop(
		{ minX: -1, maxX: 1, minY: 0, maxY: 2 },
		{ u0: 0.25, v0: 0.1, u1: 0.75, v1: 0.3 },
	);
	if (!box) throw new Error("expected a mapped face box");
	assert.equal(box.minX, -0.5);
	assert.equal(box.maxX, 0.5);
	assert.equal(box.maxY, 1.8);
	assert.equal(box.minY, 1.4);
	const guessed = resolveFaceCrop({ width: 512, height: 1024 });
	assert.ok(guessed.u0 > 0.3 && guessed.u1 < 0.7, "tall-photo fallback is a face window, not the full figure");
	assert.ok(guessed.v1 <= 0.2, "tall-photo fallback stays on the head");
});

test("front-face UV island collapses puppet chart seams", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 40;
		rgba[i + 1] = 40;
		rgba[i + 2] = 40;
		rgba[i + 3] = 255;
	}
	const positions = new Float32Array([
		-0.2, 0.9, 0.2, 0.2, 0.9, 0.2, 0, 1.0, 0.3, -0.2, 0.1, 0.2, 0.2, 0.1, 0.2, 0, 0.2, 0.3,
	]);
	const u = new Float32Array([0.05, 0.95, 0.5, 0.1, 0.9, 0.4]);
	const v = new Float32Array([0.2, 0.25, 0.9, 0.1, 0.15, 0.4]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.remapped >= 3, `remapped ${packed.remapped}`);
	assert.ok(packed.u[0] > 0.6 && packed.v[0] > 0.6, "front head lands on the reserved island");
	assert.ok(packed.u[3] < 0.65 && packed.v[3] < 0.65, "body charts stay in the scaled corner");
});

test("front-face island leaves shared silhouette verts on body charts", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(40);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.1, 0.9, 0.2, 0.1, 0.9, 0.2, 0, 1.0, 0.25, -0.1, 0.9, -0.15, 0.1, 0.9, -0.15,
		-0.2, 0.1, 0.1, 0.2, 0.1, 0.1, 0, 0.15, 0.1, 0, 0.95, 0.28,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.7, 0.85, 0.05, 0.2, 0.12, 0.3]);
	const v = new Float32Array([0.2, 0.2, 0.5, 0.15, 0.15, 0.05, 0.08, 0.04, 0.35]);
	const indices = new Uint32Array([0, 1, 2, 1, 8, 2, 0, 3, 4, 5, 6, 7]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.u[1] > 0.6 && packed.v[1] > 0.6, "exclusive front verts move to the island");
	assert.ok(packed.u[0] < 0.65, `shared rim vert stays on body charts, got ${packed.u[0]}`);
});

test("fillPhotoOnIsland blits the still into the reserved face rect", async () => {
	const { packFrontFaceIsland, fillPhotoOnIsland } = await import(
		"../workers/ai-image-video/src/atlas-dilate.mjs"
	);
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 12;
		rgba[i + 1] = 12;
		rgba[i + 2] = 12;
		rgba[i + 3] = 255;
	}
	const positions = new Float32Array([
		-0.2, 0.9, 0.2, 0.2, 0.9, 0.2, 0, 1.0, 0.3, -0.2, 0.1, 0.2, 0.2, 0.1, 0.2, 0, 0.15, 0.2,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.05, 0.2, 0.12]);
	const v = new Float32Array([0.2, 0.25, 0.5, 0.05, 0.08, 0.04]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.remapped >= 3, `remapped ${packed.remapped}`);
	const photo = {
		width: 4,
		height: 4,
		rgba: new Uint8Array(4 * 4 * 4),
	};
	for (let i = 0; i < photo.rgba.length; i += 4) {
		photo.rgba[i] = 30;
		photo.rgba[i + 1] = 200;
		photo.rgba[i + 2] = 40;
		photo.rgba[i + 3] = 255;
	}
	const out = fillPhotoOnIsland(packed.rgba, w, h, packed, photo, positions);
	let green = 0;
	for (let i = 0; i < out.length; i += 4) {
		if (out[i + 1] > 150 && out[i] < 80) green += 1;
	}
	assert.ok(green >= 8, `island should pick up the still, painted ${green} px`);
});

test("fillPhotoOnIsland with faceCrop samples the portrait box, not the body", async () => {
	const { packFrontFaceIsland, fillPhotoOnIsland } = await import(
		"../workers/ai-image-video/src/atlas-dilate.mjs"
	);
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(12);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.2, 0.9, 0.2, 0.2, 0.9, 0.2, 0, 1.0, 0.3, -0.2, 0.1, 0.2, 0.2, 0.1, 0.2, 0, 0.15, 0.2,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.05, 0.2, 0.12]);
	const v = new Float32Array([0.2, 0.25, 0.5, 0.05, 0.08, 0.04]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	const pw = 8;
	const ph = 8;
	const photoRgba = new Uint8Array(pw * ph * 4);
	for (let y = 0; y < ph; y++) {
		for (let x = 0; x < pw; x++) {
			const i = (y * pw + x) * 4;
			const face = y < 3 && x >= 2 && x <= 5;
			photoRgba[i] = face ? 20 : 200;
			photoRgba[i + 1] = face ? 220 : 20;
			photoRgba[i + 2] = 20;
			photoRgba[i + 3] = 255;
		}
	}
	const out = fillPhotoOnIsland(packed.rgba, w, h, packed, {
		width: pw,
		height: ph,
		rgba: photoRgba,
		faceCrop: { u0: 0.25, v0: 0, u1: 0.75, v1: 0.35 },
	}, positions);
	let green = 0;
	let red = 0;
	for (let i = 0; i < out.length; i += 4) {
		if (out[i + 1] > 150 && out[i] < 80) green += 1;
		if (out[i] > 150 && out[i + 1] < 80) red += 1;
	}
	assert.ok(green >= 8, `face crop should paint green, got ${green}`);
	assert.equal(red, 0, "body pixels of the still must not land on the face island");
});

test("back-of-head verts stay off the front-face photo island", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(40);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.15, 0.92, 0.28, 0.15, 0.92, 0.28, 0, 1.0, 0.32,
		-0.15, 0.92, -0.22, 0.15, 0.92, -0.22, 0, 1.0, -0.25,
		-0.2, 0.1, 0.1, 0.2, 0.1, 0.1, 0, 0.15, 0.12,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.6, 0.8, 0.7, 0.05, 0.2, 0.12]);
	const v = new Float32Array([0.2, 0.2, 0.5, 0.15, 0.18, 0.4, 0.05, 0.08, 0.04]);
	const indices = new Uint32Array([0, 1, 2, 3, 5, 4, 6, 7, 8]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.u[0] > 0.6 && packed.v[0] > 0.6, "front face uses the photo island");
	assert.ok(packed.u[3] < 0.65 && packed.v[3] < 0.65, "occiput stays on TRELLIS charts");
	assert.ok(packed.u[5] < 0.65, "back-of-head crown stays off the face island");
});

test("faceCrop keeps the helmet wrap off the photo island", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(40);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.08, 0.92, 0.32, 0.08, 0.92, 0.32, 0, 1.0, 0.34,
		-0.38, 0.92, 0.28, -0.28, 0.92, 0.28, -0.33, 0.99, 0.3,
		-0.2, 0.1, 0.2, 0.2, 0.1, 0.2, 0, 0.15, 0.2,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.55, 0.7, 0.62, 0.05, 0.2, 0.12]);
	const v = new Float32Array([0.2, 0.2, 0.5, 0.18, 0.18, 0.4, 0.05, 0.08, 0.04]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]);
	const crop = { u0: 0.45, v0: 0, u1: 0.85, v1: 0.15 };
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices, { faceCrop: crop });
	assert.ok(packed.remapped >= 3, `remapped ${packed.remapped}`);
	assert.ok(packed.u[0] > 0.6 && packed.v[0] > 0.6, "photo-face verts use the island");
	assert.ok(packed.u[3] < 0.65, `helmet wrap must stay off the island, u=${packed.u[3]}`);
	assert.ok(packed.u[4] < 0.65, `helmet wrap edge stays off the island, u=${packed.u[4]}`);
});

test("front chest verts land on the body photo island, not TRELLIS charts", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(40);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.1, 0.92, 0.28, 0.1, 0.92, 0.28, 0, 1.0, 0.32,
		-0.14, 0.52, 0.22, 0.14, 0.52, 0.22, 0, 0.62, 0.25,
		-0.12, 0.08, 0.12, 0.12, 0.08, 0.12, 0, 0.14, 0.14,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.08, 0.22, 0.15, 0.05, 0.18, 0.11]);
	const v = new Float32Array([0.2, 0.2, 0.5, 0.08, 0.08, 0.2, 0.04, 0.04, 0.1]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.bodyCount >= 3, `bodyCount ${packed.bodyCount}`);
	assert.ok(
		packed.u[3] >= packed.bodyIslandU0 - 0.002 &&
			packed.v[3] >= packed.bodyIslandV0 - 0.002 &&
			packed.v[3] <= packed.bodyIslandV0 + packed.bodyIslandH + 0.02,
		`chest u=${packed.u[3]} v=${packed.v[3]} island ${packed.bodyIslandU0},${packed.bodyIslandV0}`,
	);
	assert.ok(packed.u[0] > 0.6 && packed.v[0] > 0.6, "face stays on the face island");
});

test("back-facing torso verts stay off the front chest island", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(40);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.1, 0.92, 0.28, 0.1, 0.92, 0.28, 0, 1.0, 0.32,
		-0.14, 0.52, 0.22, 0.14, 0.52, 0.22, 0, 0.62, 0.25,
		-0.14, 0.52, 0.2, 0, 0.62, 0.18, 0.14, 0.52, 0.2,
		-0.1, 0.52, -0.22, 0.1, 0.52, -0.22, 0, 0.62, -0.25,
		-0.12, 0.08, 0.12, 0.12, 0.08, 0.12, 0, 0.14, 0.14,
	]);
	const u = new Float32Array([
		0.1, 0.4, 0.25, 0.08, 0.22, 0.15, 0.7, 0.75, 0.8, 0.05, 0.06, 0.07, 0.05, 0.18, 0.11,
	]);
	const v = new Float32Array([
		0.2, 0.2, 0.5, 0.08, 0.08, 0.2, 0.4, 0.5, 0.4, 0.3, 0.3, 0.35, 0.04, 0.04, 0.1,
	]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.bodyCount >= 3, `bodyCount ${packed.bodyCount}`);
	const onBody = (i: number) =>
		packed.u[i] >= packed.bodyIslandU0 - 0.002 &&
		packed.u[i] <= packed.bodyIslandU0 + packed.bodyIslandW + 0.02 &&
		packed.v[i] >= packed.bodyIslandV0 - 0.002 &&
		packed.v[i] <= packed.bodyIslandV0 + packed.bodyIslandH + 0.02;
	assert.ok(onBody(3), `front chest stays on the body island u=${packed.u[3]}`);
	assert.equal(onBody(6), false, `inward chest tri must not steal the front photo, u=${packed.u[6]}`);
	assert.equal(onBody(7), false, `inward chest tri must not steal the front photo, u=${packed.u[7]}`);
	assert.equal(onBody(8), false, `inward chest tri must not steal the front photo, u=${packed.u[8]}`);
});

test("inflateFrontChest pushes a flat bust past the belly", async () => {
	const { inflateFrontChest } = await import("../workers/ai-image-video/src/split-character-legs.mjs");
	const positions = [
		-0.1, -0.05, 0, 0.1, -0.05, 0, 0, 0, 0.02,
		-0.12, 0.52, 0.23, 0.12, 0.52, 0.23, 0, 0.56, 0.24,
		-0.08, 0.64, 0.16, 0.08, 0.64, 0.16, 0, 0.7, 0.17,
		-0.08, 0.92, 0.1, 0.08, 0.92, 0.1, 0, 1.0, 0.12,
		-0.08, 0.64, -0.16, 0.08, 0.64, -0.16, 0, 0.7, -0.17,
		-0.22, 0.66, 0.04, 0.22, 0.66, 0.04, 0.22, 0.7, 0.02,
	];
	const indices = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
	const src = buildIndexedGlb(positions, indices);
	const out = inflateFrontChest(src, { amount: 0.08 });
	assert.ok(out.moved >= 1, `moved ${out.moved} ${out.reason ?? ""}`);
	const { json, bin } = parseGlb(out.bytes);
	const prim = json.meshes[0].primitives[0];
	const acc = json.accessors[prim.attributes.POSITION];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset);
	const chestZ = dv.getFloat32((6 * 3 + 2) * 4, true);
	const bellyZ = dv.getFloat32((3 * 3 + 2) * 4, true);
	const backZ = dv.getFloat32((12 * 3 + 2) * 4, true);
	assert.ok(chestZ > 0.16 + 0.02, `flat chest must move forward, z=${chestZ}`);
	assert.ok(Math.abs(bellyZ - 0.23) < 0.005, `belly stays put, z=${bellyZ}`);
	assert.ok(Math.abs(backZ + 0.16) < 0.005, `back of the chest stays put, z=${backZ}`);
});

test("front calves with ordinary UVs land on photo islands", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(40);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.1, 0.92, 0.28, 0.1, 0.92, 0.28, 0, 1.0, 0.32,
		-0.22, 0.06, 0.18, -0.08, 0.06, 0.18, -0.15, 0.2, 0.2,
		0.08, 0.06, 0.18, 0.22, 0.06, 0.18, 0.15, 0.2, 0.2,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.08, 0.12, 0.1, 0.18, 0.22, 0.2]);
	const v = new Float32Array([0.2, 0.2, 0.5, 0.04, 0.04, 0.1, 0.04, 0.04, 0.1]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.leftCount >= 3, `leftCount ${packed.leftCount}`);
	assert.ok(packed.rightCount >= 3, `rightCount ${packed.rightCount}`);
	assert.ok(
		packed.u[3] >= packed.leftCalfIslandU0 - 0.002 &&
			packed.v[3] >= packed.leftCalfIslandV0 - 0.002 &&
			packed.v[3] <= packed.leftCalfIslandV0 + packed.leftCalfIslandH + 0.02,
		`left calf u=${packed.u[3]} v=${packed.v[3]}`,
	);
	assert.ok(
		packed.u[6] >= packed.rightCalfIslandU0 - 0.002,
		`right calf u=${packed.u[6]}`,
	);
});

test("figure crop includes the hairline and hanging-arm column", async () => {
	const { resolveFigureCrop, resolveFaceCrop } = await import(
		"../workers/ai-image-video/src/atlas-dilate.mjs"
	);
	const face = { u0: 0.44, v0: 0.05, u1: 0.56, v1: 0.155 };
	const fig = resolveFigureCrop({ faceCrop: face, width: 8, height: 16 });
	assert.ok(fig.v0 < face.v0, `hairline above the face, v0=${fig.v0}`);
	assert.ok(fig.u0 < face.u0 && fig.u1 > face.u1, "figure is wider than the face");
	assert.ok(fig.u0 > 0.05 && fig.u1 < 0.95, `street margins stay out, ${fig.u0}..${fig.u1}`);
	assert.ok(fig.v1 > 0.9, `figure crop reaches the feet, v1=${fig.v1}`);
	const fallback = resolveFaceCrop({ width: 8, height: 16 });
	assert.ok(fallback.v0 <= 0.01, `default face crop keeps the hairline, v0=${fallback.v0}`);
});

test("front projection samples the figure, not the street", async () => {
	const { paintPhotoOnHead } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 10;
		rgba[i + 1] = 10;
		rgba[i + 2] = 10;
		rgba[i + 3] = 255;
	}
	const pw = 10;
	const ph = 16;
	const photoRgba = new Uint8Array(pw * ph * 4);
	for (let y = 0; y < ph; y++) {
		for (let x = 0; x < pw; x++) {
			const i = (y * pw + x) * 4;
			photoRgba[i + 3] = 255;
			const street = x === 0 || x === pw - 1;
			photoRgba[i] = street ? 220 : 30;
			photoRgba[i + 1] = street ? 30 : 200;
			photoRgba[i + 2] = 30;
		}
	}
	const positions = new Float32Array([
		-0.2, 0.2, 0.3, 0.2, 0.2, 0.3, 0, 0.9, 0.3,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25]);
	const v = new Float32Array([0.2, 0.2, 0.5]);
	const indices = new Uint32Array([0, 1, 2]);
	const out = paintPhotoOnHead(rgba, w, h, positions, u, v, indices, {
		width: pw,
		height: ph,
		rgba: photoRgba,
		faceCrop: { u0: 0.44, v0: 0.05, u1: 0.56, v1: 0.155 },
	}, {
		headFrac: 0,
		headMaxFrac: 1,
		frontOnly: true,
		uvSpanLimit: 1,
		blend: 1,
	});
	let green = 0;
	let red = 0;
	for (let i = 0; i < out.length; i += 4) {
		if (out[i + 1] > 150 && out[i] < 80) green += 1;
		if (out[i] > 150 && out[i + 1] < 80) red += 1;
	}
	assert.ok(green >= 1, `figure pixels should land on the mesh, green=${green}`);
	assert.equal(red, 0, `street columns must stay off the front, red=${red}`);
});

test("side still paints left-facing charts, not the front", async () => {
	const { paintPhotoOnSide } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 10;
		rgba[i + 1] = 10;
		rgba[i + 2] = 10;
		rgba[i + 3] = 255;
	}
	const photoRgba = new Uint8Array(4 * 4 * 4);
	for (let i = 0; i < photoRgba.length; i += 4) {
		photoRgba[i] = 20;
		photoRgba[i + 1] = 220;
		photoRgba[i + 2] = 20;
		photoRgba[i + 3] = 255;
	}
	const photo = { width: 4, height: 4, rgba: photoRgba };
	const positions = new Float32Array([
		-0.3, 0.2, -0.2, -0.3, 0.2, 0.2, -0.3, 0.8, 0,
		0.2, 0.2, 0.3, -0.2, 0.2, 0.3, 0, 0.8, 0.35,
	]);
	const u = new Float32Array([0.1, 0.3, 0.2, 0.6, 0.9, 0.75]);
	const v = new Float32Array([0.2, 0.2, 0.5, 0.6, 0.6, 0.9]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5]);
	const out = paintPhotoOnSide(rgba, w, h, positions, u, v, indices, photo, {
		side: "left",
		blend: 1,
		uvSpanLimit: 1,
	});
	const at = (uu: number, vv: number) => {
		const x = Math.round(uu * (w - 1));
		const y = Math.round(vv * (h - 1));
		const i = (y * w + x) * 4;
		return [out[i], out[i + 1], out[i + 2]];
	};
	const [lr, lg] = at(0.2, 0.3);
	const [fr, fg] = at(0.75, 0.7);
	assert.ok(lg > 150 && lr < 80, `left side picks up the still, rgb=${lr},${lg}`);
	assert.ok(fg < 80, `front atlas must stay off the side still, rgb=${fr},${fg}`);
});

test("left-facing torso verts land on the side photo island", async () => {
	const { packFrontFaceIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 16;
	const h = 16;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(40);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const positions = new Float32Array([
		-0.1, 0.92, 0.28, 0.1, 0.92, 0.28, 0, 1.0, 0.32,
		-0.14, 0.52, 0.22, 0.14, 0.52, 0.22, 0, 0.62, 0.25,
		-0.4, 0.55, -0.1, -0.4, 0.55, 0.16, -0.4, 0.78, 0.02,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.08, 0.22, 0.15, 0.05, 0.12, 0.08]);
	const v = new Float32Array([0.2, 0.2, 0.5, 0.08, 0.08, 0.2, 0.5, 0.5, 0.62]);
	const indices = new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7, 8]);
	const packed = packFrontFaceIsland(rgba, w, h, positions, u, v, indices);
	assert.ok(packed.leftSideCount >= 3, `leftSideCount ${packed.leftSideCount}`);
	let sideOnIsland = 0;
	for (let i = 0; i < packed.u.length; i++) {
		if (packed.positions[i * 3] > -0.35) continue;
		if (
			packed.u[i] >= packed.leftSideIslandU0 - 0.002 &&
			packed.u[i] <= packed.leftSideIslandU0 + packed.leftSideIslandW + 0.002 &&
			packed.v[i] >= packed.leftSideIslandV0 - 0.002 &&
			packed.v[i] <= packed.leftSideIslandV0 + packed.leftSideIslandH + 0.02
		) {
			sideOnIsland += 1;
		}
	}
	assert.ok(sideOnIsland >= 3, `left-facing verts on side island ${sideOnIsland}`);
});

test("side island fill uses the figure crop, not the face crop", async () => {
	const { fillPhotoOnIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const atlas = new Uint8Array(w * h * 4);
	atlas.fill(10);
	for (let i = 3; i < atlas.length; i += 4) atlas[i] = 255;
	const photoRgba = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const i = (y * w + x) * 4;
			photoRgba[i + 3] = 255;
			photoRgba[i] = y < 2 ? 220 : 30;
			photoRgba[i + 1] = y < 2 ? 80 : 180;
			photoRgba[i + 2] = 40;
		}
	}
	const out = fillPhotoOnIsland(
		atlas,
		w,
		h,
		{ islandU0: 0.02, islandV0: 0.02, islandW: 0.4, islandH: 0.4 },
		{
			width: w,
			height: h,
			rgba: photoRgba,
			figureCrop: { u0: 0.1, v0: 0.3, u1: 0.9, v1: 0.95 },
		},
		new Float32Array([-0.2, 0.2, 0, 0.2, 0.2, 0, 0, 0.8, 0]),
		{ useFaceCrop: false, useFigureCrop: true },
	);
	const sample = (out[2 * w * 4] << 16) | (out[2 * w * 4 + 1] << 8) | out[2 * w * 4 + 2];
	assert.ok(
		out[2 * w * 4 + 1] > 120,
		`figure crop should sample the body band, rgb=${out[2 * w * 4]},${out[2 * w * 4 + 1]} sample=${sample}`,
	);
});

test("body island fill samples the still, not the face crop", async () => {
	const { fillPhotoOnIsland } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const atlas = new Uint8Array(w * h * 4);
	atlas.fill(10);
	for (let i = 3; i < atlas.length; i += 4) atlas[i] = 255;
	const photoRgba = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const i = (y * w + x) * 4;
			photoRgba[i + 3] = 255;
			if (y < 2) {
				photoRgba[i] = 220;
				photoRgba[i + 1] = 80;
				photoRgba[i + 2] = 80;
			} else {
				photoRgba[i] = 40;
				photoRgba[i + 1] = 90;
				photoRgba[i + 2] = 180;
			}
		}
	}
	const positions = new Float32Array([-0.2, 0, 0, 0.2, 0, 0, 0, 1, 0]);
	const packed = {
		islandU0: 0.5,
		islandV0: 0,
		islandW: 0.5,
		islandH: 0.5,
		faceMinX: -0.15,
		faceMinY: 0.35,
		faceSpanX: 0.3,
		faceSpanY: 0.3,
	};
	const photo = {
		rgba: photoRgba,
		width: w,
		height: h,
		faceCrop: { u0: 0, v0: 0, u1: 1, v1: 0.25 },
	};
	const cropped = fillPhotoOnIsland(atlas, w, h, packed, photo, positions);
	const body = fillPhotoOnIsland(atlas, w, h, packed, photo, positions, { useFaceCrop: false });
	const sample = (rgba: Uint8Array) => {
		const px = Math.round(0.75 * (w - 1));
		const py = Math.round(0.25 * (h - 1));
		const i = (py * w + px) * 4;
		return [rgba[i], rgba[i + 1], rgba[i + 2]];
	};
	const [cr] = sample(cropped);
	const [br, , bb] = sample(body);
	assert.ok(cr > 150, `face-crop fill should be skin, r=${cr}`);
	assert.ok(bb > br && bb > 120, `body fill should be shirt-blue, r=${br} b=${bb}`);
});

test("body island fill uses the bust crop, not the face", async () => {
	const { fillPhotoOnIsland, resolveBodyCrop } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const face = { u0: 0.44, v0: 0.05, u1: 0.56, v1: 0.155 };
	const derived = resolveBodyCrop({ faceCrop: face, width: 8, height: 16 });
	assert.ok(derived.v0 >= face.v1 - 0.001, `body crop starts below the face, v0=${derived.v0}`);
	assert.ok(derived.v1 > derived.v0 + 0.1, `body crop has height, v1=${derived.v1}`);
	assert.ok(derived.u0 < face.u0 && derived.u1 > face.u1, "body crop is wider than the face");
	const w = 8;
	const h = 8;
	const atlas = new Uint8Array(w * h * 4);
	atlas.fill(10);
	for (let i = 3; i < atlas.length; i += 4) atlas[i] = 255;
	const photoRgba = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const i = (y * w + x) * 4;
			photoRgba[i + 3] = 255;
			if (y < 2) {
				photoRgba[i] = 220;
				photoRgba[i + 1] = 80;
				photoRgba[i + 2] = 80;
			} else {
				photoRgba[i] = 40;
				photoRgba[i + 1] = 90;
				photoRgba[i + 2] = 180;
			}
		}
	}
	const positions = new Float32Array([-0.2, 0, 0, 0.2, 0, 0, 0, 1, 0]);
	const packed = {
		islandU0: 0.5,
		islandV0: 0,
		islandW: 0.5,
		islandH: 0.5,
		faceMinX: -0.15,
		faceMinY: 0.35,
		faceSpanX: 0.3,
		faceSpanY: 0.3,
	};
	const photo = {
		rgba: photoRgba,
		width: w,
		height: h,
		faceCrop: { u0: 0, v0: 0, u1: 1, v1: 0.2 },
		bodyCrop: { u0: 0, v0: 0.35, u1: 1, v1: 0.9 },
	};
	const body = fillPhotoOnIsland(atlas, w, h, packed, photo, positions, { useBodyCrop: true });
	const px = Math.round(0.75 * (w - 1));
	const py = Math.round(0.25 * (h - 1));
	const i = (py * w + px) * 4;
	assert.ok(body[i + 2] > body[i] && body[i + 2] > 120, `bust crop should be shirt-blue, r=${body[i]} b=${body[i + 2]}`);
});

test("blendSeamColors fades the face island into neighboring charts", async () => {
	const { blendSeamColors } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	rgba.fill(20);
	for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
	const bodyX = Math.round(0.1 * (w - 1));
	const bodyY = Math.round(0.1 * (h - 1));
	const faceX = Math.round(0.8 * (w - 1));
	const faceY = Math.round(0.8 * (h - 1));
	const bi = (bodyY * w + bodyX) * 4;
	const fi = (faceY * w + faceX) * 4;
	rgba[bi] = 200;
	rgba[bi + 1] = 20;
	rgba[bi + 2] = 20;
	rgba[fi] = 20;
	rgba[fi + 1] = 200;
	rgba[fi + 2] = 20;
	const positions = new Float32Array([0, 0, 0, 0, 0, 0]);
	const u = new Float32Array([0.1, 0.8]);
	const v = new Float32Array([0.1, 0.8]);
	const out = blendSeamColors(rgba, w, h, positions, u, v, {
		radius: 1,
		islandU0: 0.64,
		islandV0: 0.64,
	});
	assert.ok(out[bi + 1] > 70, `body chart should pick up island green, g=${out[bi + 1]}`);
	assert.ok(out[fi] > 40, `island edge should pick up body red, r=${out[fi]}`);
});

test("photo projection does not stamp the still onto the back of the head", async () => {
	const { paintPhotoOnHead } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	const w = 8;
	const h = 8;
	const rgba = new Uint8Array(w * h * 4);
	for (let i = 0; i < rgba.length; i += 4) {
		rgba[i] = 10;
		rgba[i + 1] = 10;
		rgba[i + 2] = 10;
		rgba[i + 3] = 255;
	}
	const positions = new Float32Array([
		-0.2, 0.9, 0.3, 0.2, 0.9, 0.3, 0, 1.0, 0.35,
		-0.2, 0.9, -0.3, 0.2, 0.9, -0.3, 0, 1.0, -0.35,
	]);
	const u = new Float32Array([0.1, 0.4, 0.25, 0.6, 0.9, 0.75]);
	const v = new Float32Array([0.7, 0.7, 0.95, 0.1, 0.1, 0.3]);
	const indices = new Uint32Array([0, 1, 2, 3, 5, 4]);
	const photo = {
		width: 4,
		height: 4,
		rgba: new Uint8Array(4 * 4 * 4),
	};
	for (let i = 0; i < photo.rgba.length; i += 4) {
		photo.rgba[i] = 20;
		photo.rgba[i + 1] = 220;
		photo.rgba[i + 2] = 20;
		photo.rgba[i + 3] = 255;
	}
	const out = paintPhotoOnHead(rgba, w, h, positions, u, v, indices, photo, {
		headFrac: 0,
		frontOnly: true,
		uvSpanLimit: 1,
	});
	let frontGreen = 0;
	let backGreen = 0;
	for (let i = 0; i < out.length; i += 4) {
		if (out[i + 1] <= 80 || out[i] >= 80) continue;
		const px = (i / 4) % w;
		const py = Math.floor(i / 4 / w);
		if (py >= h * 0.5) frontGreen += 1;
		else backGreen += 1;
	}
	assert.ok(frontGreen >= 1, `front atlas picks up the still, painted ${frontGreen}`);
	assert.equal(backGreen, 0, `back-of-head atlas must stay TRELLIS, painted ${backGreen}`);
});

test("materialClass keeps denim, skin, and hair in different buckets", async () => {
	const { materialClass } = await import("../workers/ai-image-video/src/atlas-dilate.mjs");
	assert.equal(materialClass(0.45, 0.52, 0.62, 0.5), 3, "blue-gray cloth");
	assert.equal(materialClass(0.72, 0.48, 0.38, 0.5), 2, "skin");
	assert.equal(materialClass(0.12, 0.1, 0.09, 0.85), 1, "dark hair");
});

test("hair helmet spike and armpit webbing shrink on a tall figure", async () => {
	const { shrinkCharacterExtras } = await import(
		"../workers/ai-image-video/src/split-character-legs.mjs"
	);
	const positions = [
		-0.12, 0.9, 0.28, 0.12, 0.9, 0.28, 0, 0.98, 0.3,
		-0.1, 0.88, 0.22, 0.1, 0.88, 0.22, 0, 0.94, 0.24,
		0, 1.12, -0.35,
		-0.08, 0.68, 0.05, 0.08, 0.68, 0.05, 0, 0.7, 0.06,
		-0.3, 0.66, 0.04, 0.3, 0.66, 0.04, -0.42, 0.67, 0.02, 0.42, 0.67, 0.02,
		-0.1, -0.2, 0, 0.1, -0.2, 0, 0, -0.15, 0.05,
		0.22, 0.93, 0.48,
	];
	const indices = [
		0, 1, 2, 3, 4, 5, 0, 2, 6, 7, 8, 9, 7, 10, 12, 8, 13, 11, 14, 15, 16, 0, 1, 17,
	];
	const src = buildIndexedGlb(positions, indices);
	const out = shrinkCharacterExtras(src);
	assert.ok(out.hair >= 1, `hair ${out.hair} ${out.reason ?? ""}`);
	assert.ok(out.arms >= 1, `arms ${out.arms} ${out.reason ?? ""}`);
	const { json, bin } = parseGlb(out.bytes);
	const prim = json.meshes[0].primitives[0];
	const acc = json.accessors[prim.attributes.POSITION];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset);
	const spikeY = dv.getFloat32((6 * 3 + 1) * 4, true);
	const spikeZ = dv.getFloat32((6 * 3 + 2) * 4, true);
	assert.ok(spikeY < 1.12, `helmet spike Y ${spikeY}`);
	assert.ok(spikeZ > -0.35, `helmet spike Z ${spikeZ}`);
	const cowlZ = dv.getFloat32((17 * 3 + 2) * 4, true);
	assert.ok(cowlZ < 0.46, `hair cowl in front of the face must flatten back, z=${cowlZ}`);
	const webX = Math.abs(dv.getFloat32(10 * 3 * 4, true));
	assert.ok(Math.abs(webX - 0.3) > 0.02, `armpit vert moved, |x|=${webX}`);
});

test("hair helmet uses the photo face box as the opening", async () => {
	const { shrinkCharacterExtras } = await import(
		"../workers/ai-image-video/src/split-character-legs.mjs"
	);
	const positions = [
		-0.08, 0.9, 0.28, 0.08, 0.9, 0.28, 0, 0.98, 0.3,
		-0.1, 0.88, 0.22, 0.1, 0.88, 0.22, 0, 0.94, 0.24,
		0, 1.12, -0.35,
		-0.08, 0.68, 0.05, 0.08, 0.68, 0.05, 0, 0.7, 0.06,
		-0.3, 0.66, 0.04, 0.3, 0.66, 0.04, -0.42, 0.67, 0.02, 0.42, 0.67, 0.02,
		-0.1, -0.2, 0, 0.1, -0.2, 0, 0, -0.15, 0.05,
		0.22, 0.93, 0.48,
		-0.36, 0.92, 0.28,
	];
	const indices = [
		0, 1, 2, 3, 4, 5, 0, 2, 6, 7, 8, 9, 7, 10, 12, 8, 13, 11, 14, 15, 16, 0, 1, 17, 0, 2, 18,
	];
	const src = buildIndexedGlb(positions, indices);
	const out = shrinkCharacterExtras(src, {
		faceCrop: { u0: 0.42, v0: 0.02, u1: 0.58, v1: 0.18 },
	});
	assert.ok(out.hair >= 1, `hair ${out.hair}`);
	const { json, bin } = parseGlb(out.bytes);
	const prim = json.meshes[0].primitives[0];
	const acc = json.accessors[prim.attributes.POSITION];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset);
	const wrapX = dv.getFloat32(18 * 3 * 4, true);
	assert.ok(wrapX > -0.36, `photo-face opening must pull the helmet wrap in, x=${wrapX}`);
});
