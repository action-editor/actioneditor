/**
 * Quadruped gate and rig. Mixamo stays a biped library. A long body with four
 * ground contacts gets this skeleton; anything else on the avatar tool stays
 * a biped. A product never reaches this file.
 */

import { parseGlb, serializeGlb } from "./viseme-morphs.mjs";

const BONES = [
	{ name: "mixamorig:Hips", u: 0.5, v: 0.55, w: 0.5 },
	{ name: "mixamorig:Spine", u: 0.5, v: 0.62, w: 0.62 },
	{ name: "mixamorig:Neck", u: 0.5, v: 0.72, w: 0.84 },
	{ name: "mixamorig:Head", u: 0.5, v: 0.8, w: 0.94 },
	{ name: "mixamorig:LeftUpLeg", u: 0.32, v: 0.42, w: 0.22 },
	{ name: "mixamorig:LeftLeg", u: 0.32, v: 0.16, w: 0.22 },
	{ name: "mixamorig:RightUpLeg", u: 0.68, v: 0.42, w: 0.22 },
	{ name: "mixamorig:RightLeg", u: 0.68, v: 0.16, w: 0.22 },
	{ name: "mixamorig:LeftArm", u: 0.32, v: 0.42, w: 0.78 },
	{ name: "mixamorig:LeftForeArm", u: 0.32, v: 0.16, w: 0.78 },
	{ name: "mixamorig:RightArm", u: 0.68, v: 0.42, w: 0.78 },
	{ name: "mixamorig:RightForeArm", u: 0.68, v: 0.16, w: 0.78 },
];

function aabb(positions) {
	let minX = Infinity, minY = Infinity, minZ = Infinity;
	let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
	const n = positions.length / 3;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (z < minZ) minZ = z;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
		if (z > maxZ) maxZ = z;
	}
	return { minX, minY, minZ, maxX, maxY, maxZ };
}

export function classifyBody(positions) {
	if (!positions || positions.length < 9) return "biped";
	const box = aabb(positions);
	const height = Math.max(box.maxY - box.minY, 1e-6);
	const spanX = box.maxX - box.minX;
	const spanZ = box.maxZ - box.minZ;
	const longer = Math.max(spanX, spanZ) > height * 1.15;
	const cell = Math.max(height * 0.12, 1e-4);
	const yCut = box.minY + 0.08 * height;
	const buckets = new Map();
	const n = positions.length / 3;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y > yCut) continue;
		const key = `${Math.floor(positions[i * 3] / cell)}|${Math.floor(positions[i * 3 + 2] / cell)}`;
		buckets.set(key, (buckets.get(key) ?? 0) + 1);
	}
	const contacts = [...buckets.values()].filter((c) => c >= 2).length;
	if (contacts >= 4 && longer) return "quadruped";
	return "biped";
}

function readPositions(json, bin) {
	const prim = json.meshes?.[0]?.primitives?.[0];
	if (prim?.attributes?.POSITION == null) return null;
	const acc = json.accessors[prim.attributes.POSITION];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const out = new Float32Array(acc.count * 3);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset, out.length * 4);
	for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
	return { prim, positions: out };
}

function writeF32(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setFloat32(i * 4, arr[i], true);
	return out;
}

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function quatX(rad) {
	const h = rad * 0.5;
	return [Math.sin(h), 0, 0, Math.cos(h)];
}

/**
 * @param {Uint8Array} bytes
 * @param {{ legLength?: number, height?: number, hipWidth?: number }} [profile]
 */
export function applyQuadrupedRig(bytes, profile) {
	const { json, bin } = parseGlb(bytes);
	if (json.skins?.length) return bytes;
	const found = readPositions(json, bin);
	if (!found) return bytes;
	const { prim, positions } = found;
	const box = aabb(positions);
	const rest = BONES.map((b) => [
		box.minX + b.u * (box.maxX - box.minX),
		box.minY + b.v * (box.maxY - box.minY),
		box.minZ + b.w * (box.maxZ - box.minZ),
	]);
	const n = positions.length / 3;
	const joints = new Uint8Array(n * 4);
	const weights = new Float32Array(n * 4);
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
		let best = 0;
		let bestD = Infinity;
		for (let b = 0; b < rest.length; b++) {
			const dx = x - rest[b][0], dy = y - rest[b][1], dz = z - rest[b][2];
			const d = dx * dx + dy * dy + dz * dz;
			if (d < bestD) {
				bestD = d;
				best = b;
			}
		}
		joints[i * 4] = best;
		weights[i * 4] = 1;
	}
	const start = json.nodes.length;
	for (let i = 0; i < BONES.length; i++) {
		const parent = i === 0 ? null : 0;
		const local = parent == null
			? rest[i]
			: [rest[i][0] - rest[0][0], rest[i][1] - rest[0][1], rest[i][2] - rest[0][2]];
		json.nodes.push({ name: BONES[i].name, translation: local });
	}
	const kids = [];
	for (let i = 1; i < BONES.length; i++) kids.push(start + i);
	json.nodes[start].children = kids;
	const arm = json.nodes.length;
	json.nodes.push({ name: "Armature", children: [start] });
	let meshNode = json.nodes.findIndex((node) => node.mesh === 0);
	if (meshNode < 0) {
		meshNode = json.nodes.length;
		json.nodes.push({ mesh: 0, name: "skinned_mesh" });
	}
	json.scenes[json.scene ?? 0].nodes = [arm, meshNode];
	const ibm = new Float32Array(rest.length * 16);
	for (let i = 0; i < rest.length; i++) {
		const o = i * 16;
		ibm[o] = 1;
		ibm[o + 5] = 1;
		ibm[o + 10] = 1;
		ibm[o + 15] = 1;
		ibm[o + 12] = -rest[i][0];
		ibm[o + 13] = -rest[i][1];
		ibm[o + 14] = -rest[i][2];
	}
	let extra = new Uint8Array(0);
	const base = bin.length + ((4 - (bin.length % 4)) % 4);
	const working = base === bin.length ? bin : concat(bin, new Uint8Array(base - bin.length));
	const push = (raw) => {
		const offset = working.length + extra.length;
		extra = concat(extra, raw);
		const view = json.bufferViews.length;
		json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: raw.length });
		return view;
	};
	json.bufferViews = json.bufferViews ?? [];
	json.accessors = json.accessors ?? [];
	const jRaw = joints;
	const jView = push(jRaw);
	const jAcc = json.accessors.length;
	json.accessors.push({ bufferView: jView, componentType: 5121, count: n, type: "VEC4" });
	const wRaw = writeF32(weights);
	const wView = push(wRaw);
	const wAcc = json.accessors.length;
	json.accessors.push({ bufferView: wView, componentType: 5126, count: n, type: "VEC4" });
	const iRaw = writeF32(ibm);
	const iView = push(iRaw);
	const iAcc = json.accessors.length;
	json.accessors.push({ bufferView: iView, componentType: 5126, count: rest.length, type: "MAT4" });
	prim.attributes.JOINTS_0 = jAcc;
	prim.attributes.WEIGHTS_0 = wAcc;
	json.nodes[meshNode].skin = 0;
	json.skins = [{ name: "quadruped", joints: BONES.map((_, i) => start + i), inverseBindMatrices: iAcc }];
	const stride = profile?.legLength && profile?.height
		? Math.min(1.2, Math.max(0.6, profile.legLength / (profile.height * 0.45)))
		: 1;
	const frames = 9;
	const times = new Float32Array(frames);
	for (let i = 0; i < frames; i++) times[i] = i / (frames - 1);
	const clip = (name, amp) => {
		const samplers = [];
		const channels = [];
		const tRaw = writeF32(times);
		const tView = push(tRaw);
		const tAcc = json.accessors.length;
		json.accessors.push({ bufferView: tView, componentType: 5126, count: frames, type: "SCALAR" });
		for (const boneName of ["mixamorig:LeftUpLeg", "mixamorig:LeftArm", "mixamorig:RightUpLeg", "mixamorig:RightArm"]) {
			const node = start + BONES.findIndex((b) => b.name === boneName);
			const phase = boneName.includes("Right") ? Math.PI : 0;
			const data = new Float32Array(frames * 4);
			for (let i = 0; i < frames; i++) {
				const q = quatX(amp * stride * Math.sin(times[i] * Math.PI * 2 + phase));
				data.set(q, i * 4);
			}
			const raw = writeF32(data);
			const view = push(raw);
			const acc = json.accessors.length;
			json.accessors.push({ bufferView: view, componentType: 5126, count: frames, type: "VEC4" });
			const si = samplers.length;
			samplers.push({ input: tAcc, output: acc, interpolation: "LINEAR" });
			channels.push({ sampler: si, target: { node, path: "rotation" } });
		}
		json.animations = json.animations ?? [];
		json.animations.push({ name, samplers, channels });
	};
	clip("idle", 0.04);
	clip("walk", 0.55);
	clip("sit", 0.9);
	json.buffers[0].byteLength = working.length + extra.length;
	return serializeGlb(json, concat(working, extra));
}
