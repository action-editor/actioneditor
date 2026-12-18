/**
 * Mixamo-named biped rig for every character mesh.
 * Same-side distance weights + an in-place walk clip. Cartoon gait, not Mixamo FBX.
 */

import { parseGlb, serializeGlb } from "./viseme-morphs.mjs";

const BONES = [
	{ name: "mixamorig:Hips", parent: null, u: 0.5, v: 0.42, w: 0.5 },
	{ name: "mixamorig:Spine", parent: "mixamorig:Hips", u: 0.5, v: 0.52, w: 0.5 },
	{ name: "mixamorig:Belly", parent: "mixamorig:Spine", u: 0.5, v: 0.52, w: 0.88 },
	{ name: "mixamorig:Spine1", parent: "mixamorig:Spine", u: 0.5, v: 0.6, w: 0.5 },
	{ name: "mixamorig:Spine2", parent: "mixamorig:Spine1", u: 0.5, v: 0.68, w: 0.5 },
	{ name: "mixamorig:Neck", parent: "mixamorig:Spine2", u: 0.5, v: 0.78, w: 0.5 },
	{ name: "mixamorig:Head", parent: "mixamorig:Neck", u: 0.5, v: 0.9, w: 0.52 },
	{ name: "mixamorig:LeftShoulder", parent: "mixamorig:Spine2", u: 0.38, v: 0.7, w: 0.5 },
	{ name: "mixamorig:LeftArm", parent: "mixamorig:LeftShoulder", u: 0.28, v: 0.62, w: 0.5 },
	{ name: "mixamorig:LeftForeArm", parent: "mixamorig:LeftArm", u: 0.22, v: 0.48, w: 0.5 },
	{ name: "mixamorig:LeftHand", parent: "mixamorig:LeftForeArm", u: 0.18, v: 0.36, w: 0.5 },
	{ name: "mixamorig:RightShoulder", parent: "mixamorig:Spine2", u: 0.62, v: 0.7, w: 0.5 },
	{ name: "mixamorig:RightArm", parent: "mixamorig:RightShoulder", u: 0.72, v: 0.62, w: 0.5 },
	{ name: "mixamorig:RightForeArm", parent: "mixamorig:RightArm", u: 0.78, v: 0.48, w: 0.5 },
	{ name: "mixamorig:RightHand", parent: "mixamorig:RightForeArm", u: 0.82, v: 0.36, w: 0.5 },
	{ name: "mixamorig:LeftUpLeg", parent: "mixamorig:Hips", u: 0.44, v: 0.4, w: 0.5 },
	{ name: "mixamorig:LeftLeg", parent: "mixamorig:LeftUpLeg", u: 0.44, v: 0.2, w: 0.5 },
	{ name: "mixamorig:LeftFoot", parent: "mixamorig:LeftLeg", u: 0.44, v: 0.03, w: 0.55 },
	{ name: "mixamorig:RightUpLeg", parent: "mixamorig:Hips", u: 0.56, v: 0.4, w: 0.5 },
	{ name: "mixamorig:RightLeg", parent: "mixamorig:RightUpLeg", u: 0.56, v: 0.2, w: 0.5 },
	{ name: "mixamorig:RightFoot", parent: "mixamorig:RightLeg", u: 0.56, v: 0.03, w: 0.55 },
];

function pad4(n) {
	return (4 - (n % 4)) % 4;
}

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function alignBin(bin) {
	const p = pad4(bin.length);
	return p ? concat(bin, new Uint8Array(p)) : bin;
}

function writeF32(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setFloat32(i * 4, arr[i], true);
	return out;
}

function quatX(rad) {
	const h = rad * 0.5;
	return [Math.sin(h), 0, 0, Math.cos(h)];
}

function quatY(rad) {
	const h = rad * 0.5;
	return [0, Math.sin(h), 0, Math.cos(h)];
}

function quatZ(rad) {
	const h = rad * 0.5;
	return [0, 0, Math.sin(h), Math.cos(h)];
}

function aabb(positions) {
	let minX = Infinity;
	let minY = Infinity;
	let minZ = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let maxZ = -Infinity;
	const n = positions.length / 3;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3];
		const y = positions[i * 3 + 1];
		const z = positions[i * 3 + 2];
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (z < minZ) minZ = z;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
		if (z > maxZ) maxZ = z;
	}
	return { minX, minY, minZ, maxX, maxY, maxZ };
}

function restPos(def, box) {
	return [
		box.minX + def.u * (box.maxX - box.minX),
		box.minY + def.v * (box.maxY - box.minY),
		box.minZ + def.w * (box.maxZ - box.minZ),
	];
}

function accessorFloats(json, bin, accessorIndex) {
	const acc = json.accessors[accessorIndex];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const comps = acc.type === "VEC3" ? 3 : acc.type === "VEC4" ? 4 : 1;
	const out = new Float32Array(acc.count * comps);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset, out.length * 4);
	for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
	return out;
}

function overhangAmount(x, y, z, box) {
	const spanX = Math.max(box.maxX - box.minX, 1e-6);
	const spanY = Math.max(box.maxY - box.minY, 1e-6);
	const spanZ = Math.max(box.maxZ - box.minZ, 1e-6);
	const midX = (box.minX + box.maxX) * 0.5;
	const y0 = box.minY + 0.3 * spanY;
	const y1 = box.minY + 0.72 * spanY;
	if (y < y0 || y > y1) return 0;
	if (Math.abs(x - midX) > 0.42 * spanX) return 0;
	const z0 = box.minZ + 0.55 * spanZ;
	if (z < z0) return 0;
	return Math.min(1, (z - z0) / Math.max(box.maxZ - z0, 1e-6));
}

function bandOverhang(x, y, z, box, y0Frac, y1Frac) {
	const spanX = Math.max(box.maxX - box.minX, 1e-6);
	const spanY = Math.max(box.maxY - box.minY, 1e-6);
	const spanZ = Math.max(box.maxZ - box.minZ, 1e-6);
	const midX = (box.minX + box.maxX) * 0.5;
	const yf = (y - box.minY) / spanY;
	if (yf < y0Frac || yf > y1Frac) return 0;
	if (Math.abs(x - midX) > 0.42 * spanX) return 0;
	const z0 = box.minZ + 0.55 * spanZ;
	if (z < z0) return 0;
	return Math.min(1, (z - z0) / Math.max(box.maxZ - z0, 1e-6));
}

export function measureBodyProfile(positions) {
	const box = aabb(positions);
	const height = Math.max(box.maxY - box.minY, 1e-6);
	const width = box.maxX - box.minX;
	const depth = box.maxZ - box.minZ;
	let overhang = 0;
	let overhangN = 0;
	let chest = 0;
	let chestN = 0;
	let hipMin = Infinity;
	let hipMax = -Infinity;
	let hipN = 0;
	const n = positions.length / 3;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3];
		const y = positions[i * 3 + 1];
		const z = positions[i * 3 + 2];
		const yf = (y - box.minY) / height;
		const o = overhangAmount(x, y, z, box);
		if (o > 0) {
			overhang += o;
			overhangN += 1;
		}
		const c = bandOverhang(x, y, z, box, 0.58, 0.78);
		if (c > 0) {
			chest += c;
			chestN += 1;
		}
		if (Math.abs(yf - 0.42) < 0.05) {
			if (x < hipMin) hipMin = x;
			if (x > hipMax) hipMax = x;
			hipN += 1;
		}
	}
	const frontOverhang = overhangN ? overhang / overhangN : 0;
	const chestOverhang = chestN ? chest / chestN : 0;
	const widthOverHeight = width / height;
	const depthOverHeight = depth / height;
	const hipWidth = hipN ? hipMax - hipMin : width * 0.4;
	const legLength = 0.4 * height;
	const high = frontOverhang >= 0.35 || chestOverhang >= 0.35 || depthOverHeight >= 0.5 || widthOverHeight >= 0.55;
	return {
		widthOverHeight,
		depthOverHeight,
		frontOverhang,
		chestOverhang,
		hipWidth,
		legLength,
		height,
		high,
	};
}

export function writeBodyProfile(bytes, profile) {
	const { json, bin } = parseGlb(bytes);
	json.asset = json.asset ?? { version: "2.0" };
	json.asset.extras = { ...(json.asset.extras ?? {}), bodyProfile: profile };
	return serializeGlb(json, bin);
}

function boneSide(name) {
	if (String(name).includes("Left")) return "L";
	if (String(name).includes("Right")) return "R";
	return "C";
}

function skinWeights(positions, rest, bones, box) {
	const n = positions.length / 3;
	const joints = new Uint8Array(n * 4);
	const weights = new Float32Array(n * 4);
	const midX = (box.minX + box.maxX) * 0.5;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3];
		const y = positions[i * 3 + 1];
		const z = positions[i * 3 + 2];
		const side = x < midX ? "L" : "R";
		const dist = rest.map((p, j) => {
			const bside = boneSide(bones[j].name);
			if (bside !== "C" && bside !== side) {
				return { j, d: Number.POSITIVE_INFINITY };
			}
			const dx = x - p[0];
			const dy = y - p[1];
			const dz = z - p[2];
			return { j, d: dx * dx + dy * dy + dz * dz };
		});
		dist.sort((a, b) => a.d - b.d);
		const top = dist.filter((t) => Number.isFinite(t.d)).slice(0, 4);
		let sum = 0;
		const w = top.map((t) => {
			const ww = 1 / (t.d + 1e-5);
			sum += ww;
			return ww;
		});
		for (let k = 0; k < 4; k++) {
			joints[i * 4 + k] = top[k]?.j ?? 0;
			weights[i * 4 + k] = sum > 0 ? (w[k] ?? 0) / sum : k === 0 ? 1 : 0;
		}
		const bellyIdx = bones.findIndex((b) => /belly/i.test(b.name));
		const hold = overhangAmount(x, y, z, box);
		if (bellyIdx >= 0 && hold > 0.02) {
			const amount = 0.4 + 0.55 * hold;
			const o = i * 4;
			for (let k = 3; k > 0; k--) {
				joints[o + k] = joints[o + k - 1];
				weights[o + k] = weights[o + k - 1] * (1 - amount);
			}
			joints[o] = bellyIdx;
			weights[o] = amount;
			let s = 0;
			for (let k = 0; k < 4; k++) s += weights[o + k];
			if (s > 1e-8) {
				for (let k = 0; k < 4; k++) weights[o + k] /= s;
			}
		}
	}
	return { joints, weights };
}

function inverseBind(rest) {
	const out = new Float32Array(rest.length * 16);
	for (let i = 0; i < rest.length; i++) {
		const o = i * 16;
		out[o] = 1;
		out[o + 5] = 1;
		out[o + 10] = 1;
		out[o + 15] = 1;
		out[o + 12] = -rest[i][0];
		out[o + 13] = -rest[i][1];
		out[o + 14] = -rest[i][2];
	}
	return out;
}

function pushView(json, workingLen, extraLen, byteLength) {
	const idx = json.bufferViews.length;
	json.bufferViews.push({
		buffer: 0,
		byteOffset: workingLen + extraLen,
		byteLength,
	});
	return idx;
}

function pushAcc(json, bufferView, componentType, count, type, extra = {}) {
	const idx = json.accessors.length;
	json.accessors.push({ bufferView, componentType, count, type, ...extra });
	return idx;
}

function stripBipedRig(json) {
	const keep = [];
	const remap = new Map();
	for (let i = 0; i < (json.nodes ?? []).length; i++) {
		const n = json.nodes[i];
		const name = String(n?.name ?? "");
		if (name.startsWith("mixamorig:") || name === "Armature") continue;
		remap.set(i, keep.length);
		keep.push({ ...n });
	}
	for (const n of keep) {
		if (!n.children) continue;
		n.children = n.children.map((c) => remap.get(c)).filter((c) => c != null);
		if (!n.children.length) delete n.children;
	}
	json.nodes = keep;
	for (const scene of json.scenes ?? []) {
		scene.nodes = (scene.nodes ?? []).map((i) => remap.get(i)).filter((i) => i != null);
	}
	delete json.skins;
	json.animations = (json.animations ?? []).filter(
		(a) =>
			!/^(walk|idle|sit|stand|lie|wave|raiseHand|lowerHand|eat|lift)$/i.test(
				String(a.name ?? ""),
			),
	);
	for (const mesh of json.meshes ?? []) {
		for (const p of mesh.primitives ?? []) {
			if (!p.attributes) continue;
			delete p.attributes.JOINTS_0;
			delete p.attributes.WEIGHTS_0;
		}
	}
}

/**
 * @param {Uint8Array} bytes
 * @param {{ replace?: boolean }} [opts]
 */
export function applyBipedAutorig(bytes, opts = {}) {
	const { json, bin } = parseGlb(bytes);
	if (Array.isArray(json.skins) && json.skins.length) {
		if (!opts.replace) return bytes;
		stripBipedRig(json);
	}
	json.nodes = json.nodes ?? [];
	json.scenes = json.scenes ?? [{ nodes: [0] }];
	json.scene = json.scene ?? 0;
	let meshIndex = 0;
	let prim = null;
	for (let mi = 0; mi < (json.meshes ?? []).length; mi++) {
		for (const p of json.meshes[mi].primitives ?? []) {
			if (p.attributes?.POSITION != null) {
				meshIndex = mi;
				prim = p;
				break;
			}
		}
		if (prim) break;
	}
	if (!prim) return bytes;
	const positions = accessorFloats(json, bin, prim.attributes.POSITION);
	const box = aabb(positions);
	const rest = BONES.map((b) => restPos(b, box));
	const nameToRest = Object.fromEntries(BONES.map((b, i) => [b.name, rest[i]]));
	const { joints, weights } = skinWeights(positions, rest, BONES, box);

	const boneStart = json.nodes.length;
	const nameToIndex = {};
	for (let i = 0; i < BONES.length; i++) {
		nameToIndex[BONES[i].name] = boneStart + i;
	}
	for (let i = 0; i < BONES.length; i++) {
		const def = BONES[i];
		const world = rest[i];
		let local = world;
		if (def.parent) {
			const pw = nameToRest[def.parent];
			local = [world[0] - pw[0], world[1] - pw[1], world[2] - pw[2]];
		}
		const children = [];
		for (const other of BONES) {
			if (other.parent === def.name) children.push(nameToIndex[other.name]);
		}
		const node = {
			name: def.name,
			translation: local,
		};
		if (children.length) node.children = children;
		json.nodes.push(node);
	}

	let meshNode = json.nodes.findIndex((n) => n.mesh === meshIndex);
	if (meshNode < 0) {
		meshNode = json.nodes.length;
		json.nodes.push({ mesh: meshIndex, name: "skinned_mesh" });
	}

	const armature = json.nodes.length;
	json.nodes.push({
		name: "Armature",
		children: [nameToIndex["mixamorig:Hips"]],
	});

	const scene = json.scenes[json.scene] ?? json.scenes[0];
	scene.nodes = [armature, meshNode];

	json.bufferViews = json.bufferViews ?? [];
	json.accessors = json.accessors ?? [];
	let working = alignBin(bin);
	let extra = new Uint8Array(0);

	const ibm = inverseBind(rest);
	const ibmRaw = writeF32(ibm);
	const ibmView = pushView(json, working.length, extra.length, ibmRaw.length);
	extra = concat(extra, ibmRaw);
	const ibmAcc = pushAcc(json, ibmView, 5126, rest.length, "MAT4");

	const jRaw = joints;
	const jView = pushView(json, working.length, extra.length, jRaw.length);
	extra = concat(extra, jRaw);
	extra = alignBin(extra);
	const jAcc = pushAcc(json, jView, 5121, positions.length / 3, "VEC4");

	const wRaw = writeF32(weights);
	const wView = pushView(json, working.length, extra.length, wRaw.length);
	extra = concat(extra, wRaw);
	const wAcc = pushAcc(json, wView, 5126, positions.length / 3, "VEC4");

	prim.attributes.JOINTS_0 = jAcc;
	prim.attributes.WEIGHTS_0 = wAcc;
	json.nodes[meshNode].skin = 0;
	json.skins = [
		{
			name: "mixamo",
			joints: BONES.map((b) => nameToIndex[b.name]),
			inverseBindMatrices: ibmAcc,
		},
	];

	const frames = 9;
	const times = new Float32Array(frames);
	for (let i = 0; i < frames; i++) times[i] = i / (frames - 1);
	const hipsRest = json.nodes[nameToIndex["mixamorig:Hips"]].translation;
	const hipsTrans = new Float32Array(frames * 3);
	const leftUp = new Float32Array(frames * 4);
	const rightUp = new Float32Array(frames * 4);
	const leftLeg = new Float32Array(frames * 4);
	const rightLeg = new Float32Array(frames * 4);
	const leftFoot = new Float32Array(frames * 4);
	const rightFoot = new Float32Array(frames * 4);
	const leftArm = new Float32Array(frames * 4);
	const rightArm = new Float32Array(frames * 4);
	const leftFore = new Float32Array(frames * 4);
	const rightFore = new Float32Array(frames * 4);
	const leftShoulder = new Float32Array(frames * 4);
	const rightShoulder = new Float32Array(frames * 4);
	const spine = new Float32Array(frames * 4);
	const profile = opts.profile;
	const stride = profile
		? Math.min(1.2, Math.max(0.6, profile.legLength / (profile.height * 0.45)))
		: 1;
	const armScale = profile && profile.widthOverHeight > 0.5 ? 0.55 : 1;
	const stance = profile ? profile.hipWidth * 0.08 : 0;
	for (let i = 0; i < frames; i++) {
		const t = times[i];
		const phase = t * Math.PI * 2;
		hipsTrans[i * 3] = hipsRest[0] + stance * Math.sin(phase);
		hipsTrans[i * 3 + 1] = hipsRest[1] + 0.025 * Math.abs(Math.sin(phase * 2));
		hipsTrans[i * 3 + 2] = hipsRest[2] - 0.06 * stride * Math.sin(phase * 2);
		const qL = quatX(0.85 * stride * Math.sin(phase));
		const qR = quatX(0.85 * stride * Math.sin(phase + Math.PI));
		const kL = quatX(0.55 * Math.max(0, -Math.sin(phase)));
		const kR = quatX(0.55 * Math.max(0, -Math.sin(phase + Math.PI)));
		const fL = quatX(0.35 * Math.sin(phase));
		const fR = quatX(0.35 * Math.sin(phase + Math.PI));
		const aL = quatX(-0.7 * armScale * Math.sin(phase));
		const aR = quatX(-0.7 * armScale * Math.sin(phase + Math.PI));
		const faL = quatX(-0.5 * Math.max(0, Math.sin(phase)));
		const faR = quatX(-0.5 * Math.max(0, Math.sin(phase + Math.PI)));
		const sL = quatZ(0.12 * Math.sin(phase));
		const sR = quatZ(-0.12 * Math.sin(phase + Math.PI));
		const sp = quatY(0.03 * Math.sin(phase));
		leftUp.set(qL, i * 4);
		rightUp.set(qR, i * 4);
		leftLeg.set(kL, i * 4);
		rightLeg.set(kR, i * 4);
		leftFoot.set(fL, i * 4);
		rightFoot.set(fR, i * 4);
		leftArm.set(aL, i * 4);
		rightArm.set(aR, i * 4);
		leftFore.set(faL, i * 4);
		rightFore.set(faR, i * 4);
		leftShoulder.set(sL, i * 4);
		rightShoulder.set(sR, i * 4);
		spine.set(sp, i * 4);
	}

	const tRaw = writeF32(times);
	const tView = pushView(json, working.length, extra.length, tRaw.length);
	extra = concat(extra, tRaw);
	const tAcc = pushAcc(json, tView, 5126, frames, "SCALAR", {
		min: [0],
		max: [1],
	});

	const rotTracks = [
		[nameToIndex["mixamorig:LeftUpLeg"], leftUp],
		[nameToIndex["mixamorig:RightUpLeg"], rightUp],
		[nameToIndex["mixamorig:LeftLeg"], leftLeg],
		[nameToIndex["mixamorig:RightLeg"], rightLeg],
		[nameToIndex["mixamorig:LeftFoot"], leftFoot],
		[nameToIndex["mixamorig:RightFoot"], rightFoot],
		[nameToIndex["mixamorig:LeftShoulder"], leftShoulder],
		[nameToIndex["mixamorig:RightShoulder"], rightShoulder],
		[nameToIndex["mixamorig:LeftArm"], leftArm],
		[nameToIndex["mixamorig:RightArm"], rightArm],
		[nameToIndex["mixamorig:LeftForeArm"], leftFore],
		[nameToIndex["mixamorig:RightForeArm"], rightFore],
		[nameToIndex["mixamorig:Spine"], spine],
	];
	const samplers = [];
	const channels = [];
	const hipsRaw = writeF32(hipsTrans);
	const hipsView = pushView(json, working.length, extra.length, hipsRaw.length);
	extra = concat(extra, hipsRaw);
	const hipsAcc = pushAcc(json, hipsView, 5126, frames, "VEC3");
	samplers.push({ input: tAcc, output: hipsAcc, interpolation: "LINEAR" });
	channels.push({
		sampler: 0,
		target: { node: nameToIndex["mixamorig:Hips"], path: "translation" },
	});
	for (const [node, data] of rotTracks) {
		const raw = writeF32(data);
		const view = pushView(json, working.length, extra.length, raw.length);
		extra = concat(extra, raw);
		const acc = pushAcc(json, view, 5126, frames, "VEC4");
		const si = samplers.length;
		samplers.push({ input: tAcc, output: acc, interpolation: "LINEAR" });
		channels.push({ sampler: si, target: { node, path: "rotation" } });
	}
	json.animations = json.animations ?? [];
	json.animations.push({ name: "walk", samplers, channels });

	json.buffers = json.buffers ?? [{ byteLength: 0 }];
	json.buffers[0].byteLength = working.length + extra.length;
	return ensureCharacterActions(serializeGlb(json, concat(working, extra)));
}

function findBone(json, short) {
	const want = short.replace(/^mixamorig:/i, "").toLowerCase();
	const nodes = json.nodes ?? [];
	let idx = nodes.findIndex(
		(n) => String(n?.name ?? "").toLowerCase() === `mixamorig:${want}`,
	);
	if (idx >= 0) return idx;
	return nodes.findIndex(
		(n) =>
			String(n?.name ?? "")
				.replace(/^mixamorig:/i, "")
				.toLowerCase() === want,
	);
}

function hasAnim(json, name) {
	const want = name.toLowerCase();
	return (json.animations ?? []).some(
		(a) => String(a.name ?? "").toLowerCase() === want,
	);
}

function restTrans(node) {
	const t = node?.translation;
	return Array.isArray(t) && t.length >= 3 ? [t[0], t[1], t[2]] : [0, 0, 0];
}

function fillRot(frames, fn) {
	const out = new Float32Array(frames * 4);
	for (let i = 0; i < frames; i++) {
		const q = fn(i / Math.max(1, frames - 1), i);
		out.set(q, i * 4);
	}
	return out;
}

function fillTrans(frames, rest, fn) {
	const out = new Float32Array(frames * 3);
	for (let i = 0; i < frames; i++) {
		const d = fn(i / Math.max(1, frames - 1), i);
		out[i * 3] = rest[0] + (d[0] ?? 0);
		out[i * 3 + 1] = rest[1] + (d[1] ?? 0);
		out[i * 3 + 2] = rest[2] + (d[2] ?? 0);
	}
	return out;
}

/**
 * Cartoon body clips every Mixamo-named rig can play. Mixamo/MIA walk is left
 * alone when it already exists; sit/lie/eat/lift/wave are filled in so Scene3D
 * verbs resolve on every new avatar, not only the biped fallback.
 *
 * @param {Uint8Array} bytes
 */
export function ensureCharacterActions(bytes, opts = {}) {
	const { json, bin } = parseGlb(bytes);
	if (!Array.isArray(json.skins) || !json.skins.length) return bytes;
	const hips = findBone(json, "Hips");
	if (hips < 0) return bytes;
	const dropAnim = (name) => {
		json.animations = (json.animations ?? []).filter(
			(a) => String(a?.name ?? "").toLowerCase() !== name,
		);
	};
	if (opts.generatedWalk) dropAnim("walk");
	if (opts.customSitLie) {
		dropAnim("sit");
		dropAnim("lie");
	}

	const bones = {
		hips,
		spine: findBone(json, "Spine"),
		head: findBone(json, "Head"),
		leftUpLeg: findBone(json, "LeftUpLeg"),
		rightUpLeg: findBone(json, "RightUpLeg"),
		leftLeg: findBone(json, "LeftLeg"),
		rightLeg: findBone(json, "RightLeg"),
		leftShoulder: findBone(json, "LeftShoulder"),
		rightShoulder: findBone(json, "RightShoulder"),
		leftArm: findBone(json, "LeftArm"),
		rightArm: findBone(json, "RightArm"),
		leftFore: findBone(json, "LeftForeArm"),
		rightFore: findBone(json, "RightForeArm"),
		leftHand: findBone(json, "LeftHand"),
		rightHand: findBone(json, "RightHand"),
	};

	json.bufferViews = json.bufferViews ?? [];
	json.accessors = json.accessors ?? [];
	json.animations = json.animations ?? [];
	json.buffers = json.buffers ?? [{ byteLength: bin.length }];
	const working = alignBin(bin);
	let extra = new Uint8Array(0);

	const pushClip = (name, duration, tracks) => {
		if (hasAnim(json, name)) return;
		const live = tracks.filter((t) => t.node >= 0 && t.data);
		if (!live.length) return;
		const frames = live[0].data.length / (live[0].path === "translation" ? 3 : 4);
		const times = new Float32Array(frames);
		for (let i = 0; i < frames; i++) {
			times[i] = (duration * i) / Math.max(1, frames - 1);
		}
		const tRaw = writeF32(times);
		const tView = pushView(json, working.length, extra.length, tRaw.length);
		extra = concat(extra, tRaw);
		const tAcc = pushAcc(json, tView, 5126, frames, "SCALAR", {
			min: [0],
			max: [duration],
		});
		const samplers = [];
		const channels = [];
		for (const track of live) {
			const raw = writeF32(track.data);
			const view = pushView(json, working.length, extra.length, raw.length);
			extra = concat(extra, raw);
			const type = track.path === "translation" ? "VEC3" : "VEC4";
			const acc = pushAcc(json, view, 5126, frames, type);
			const si = samplers.length;
			samplers.push({ input: tAcc, output: acc, interpolation: "LINEAR" });
			channels.push({
				sampler: si,
				target: { node: track.node, path: track.path },
			});
		}
		json.animations.push({ name, samplers, channels });
	};

	const frames = 9;
	const hipsRest = restTrans(json.nodes[hips]);

	const profile = opts.profile;
	const stride = profile
		? Math.min(1.2, Math.max(0.6, profile.legLength / (profile.height * 0.45)))
		: 1;
	const armScale = profile && profile.widthOverHeight > 0.5 ? 0.55 : 1;
	const stance = profile ? profile.hipWidth * 0.08 : 0;
	const sitScale = opts.customSitLie && profile
		? Math.min(1.6, Math.max(0.85, profile.widthOverHeight / 0.4))
		: 1;

	if (!hasAnim(json, "walk") && bones.leftUpLeg >= 0 && bones.rightUpLeg >= 0) {
		const walkHips = fillTrans(frames, hipsRest, (t) => {
			const phase = t * Math.PI * 2;
			return [
				stance * Math.sin(phase),
				0.025 * Math.abs(Math.sin(phase * 2)),
				-0.06 * stride * Math.sin(phase * 2),
			];
		});
		pushClip("walk", 1, [
			{ node: hips, path: "translation", data: walkHips },
			{
				node: bones.leftUpLeg,
				path: "rotation",
				data: fillRot(frames, (t) => quatX(0.85 * stride * Math.sin(t * Math.PI * 2))),
			},
			{
				node: bones.rightUpLeg,
				path: "rotation",
				data: fillRot(frames, (t) =>
					quatX(0.85 * stride * Math.sin(t * Math.PI * 2 + Math.PI)),
				),
			},
			{
				node: bones.leftLeg,
				path: "rotation",
				data: fillRot(frames, (t) =>
					quatX(0.55 * Math.max(0, -Math.sin(t * Math.PI * 2))),
				),
			},
			{
				node: bones.rightLeg,
				path: "rotation",
				data: fillRot(frames, (t) =>
					quatX(0.55 * Math.max(0, -Math.sin(t * Math.PI * 2 + Math.PI))),
				),
			},
			{
				node: bones.leftArm,
				path: "rotation",
				data: fillRot(frames, (t) => quatX(-0.7 * armScale * Math.sin(t * Math.PI * 2))),
			},
			{
				node: bones.rightArm,
				path: "rotation",
				data: fillRot(frames, (t) =>
					quatX(-0.7 * armScale * Math.sin(t * Math.PI * 2 + Math.PI)),
				),
			},
			{
				node: bones.leftFore,
				path: "rotation",
				data: fillRot(frames, (t) =>
					quatX(-0.5 * Math.max(0, Math.sin(t * Math.PI * 2))),
				),
			},
			{
				node: bones.rightFore,
				path: "rotation",
				data: fillRot(frames, (t) =>
					quatX(-0.5 * Math.max(0, Math.sin(t * Math.PI * 2 + Math.PI))),
				),
			},
		]);
	}

	pushClip("idle", 2, [
		{
			node: hips,
			path: "translation",
			data: fillTrans(5, hipsRest, (t) => [0, 0.012 * Math.sin(t * Math.PI * 2), 0]),
		},
		{
			node: bones.spine,
			path: "rotation",
			data: fillRot(5, (t) => quatY(0.04 * Math.sin(t * Math.PI * 2))),
		},
	]);

	const sitAmount = (t) => t * t * (3 - 2 * t);
	pushClip("sit", 1.2, [
		{
			node: hips,
			path: "translation",
			data: fillTrans(frames, hipsRest, (t) => [0, -0.28 * sitScale * sitAmount(t), 0.04 * sitAmount(t)]),
		},
		{
			node: bones.leftUpLeg,
			path: "rotation",
				data: fillRot(frames, (t) => quatX(-1.2 * sitScale * sitAmount(t))),
		},
		{
			node: bones.rightUpLeg,
			path: "rotation",
				data: fillRot(frames, (t) => quatX(-1.2 * sitScale * sitAmount(t))),
		},
		{
			node: bones.leftLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(1.25 * sitAmount(t))),
		},
		{
			node: bones.rightLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(1.25 * sitAmount(t))),
		},
		{
			node: bones.spine,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(0.22 * sitAmount(t))),
		},
		{
			node: bones.leftArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.18 * sitAmount(t))),
		},
		{
			node: bones.rightArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.18 * sitAmount(t))),
		},
	]);

	pushClip("getUp", 1.2, [
		{
			node: hips,
			path: "translation",
			data: fillTrans(frames, hipsRest, (t) => {
				const s = sitAmount(1 - t);
				return [0, -0.28 * s, 0.04 * s];
			}),
		},
		{
			node: bones.leftUpLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-1.2 * sitAmount(1 - t))),
		},
		{
			node: bones.rightUpLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-1.2 * sitAmount(1 - t))),
		},
		{
			node: bones.leftLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(1.25 * sitAmount(1 - t))),
		},
		{
			node: bones.rightLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(1.25 * sitAmount(1 - t))),
		},
		{
			node: bones.spine,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(0.22 * sitAmount(1 - t))),
		},
	]);

	pushClip("lie", 1.4, [
		{
			node: hips,
			path: "translation",
			data: fillTrans(frames, hipsRest, (t) => {
				const s = sitAmount(t);
				return [0, -0.12 * s, 0.38 * s];
			}),
		},
		{
			node: hips,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-1.45 * sitAmount(t))),
		},
		{
			node: bones.spine,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.12 * sitAmount(t))),
		},
		{
			node: bones.leftArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatZ(0.35 * sitAmount(t))),
		},
		{
			node: bones.rightArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatZ(-0.35 * sitAmount(t))),
		},
		{
			node: bones.leftUpLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.12 * sitAmount(t))),
		},
		{
			node: bones.rightUpLeg,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.12 * sitAmount(t))),
		},
	]);

	pushClip("wave", 1.2, [
		{
			node: bones.rightShoulder,
			path: "rotation",
			data: fillRot(frames, () => quatZ(-0.25)),
		},
		{
			node: bones.rightArm,
			path: "rotation",
			data: fillRot(frames, () => quatX(-0.35)),
		},
		{
			node: bones.rightFore,
			path: "rotation",
			data: fillRot(frames, (t) =>
				quatX(-0.25 + 0.55 * Math.sin(t * Math.PI * 4)),
			),
		},
	]);

	pushClip("raiseHand", 0.8, [
		{
			node: bones.rightArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-2.35 * sitAmount(t))),
		},
		{
			node: bones.rightFore,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.15 * sitAmount(t))),
		},
	]);

	pushClip("lowerHand", 0.8, [
		{
			node: bones.rightArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-2.35 * sitAmount(1 - t))),
		},
		{
			node: bones.rightFore,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.15 * sitAmount(1 - t))),
		},
	]);

	pushClip("eat", 1.5, [
		{
			node: bones.head,
			path: "rotation",
			data: fillRot(frames, () => quatX(0.18)),
		},
		{
			node: bones.rightArm,
			path: "rotation",
			data: fillRot(frames, (t) =>
				quatX(-1.05 - 0.12 * Math.sin(t * Math.PI * 2)),
			),
		},
		{
			node: bones.rightFore,
			path: "rotation",
			data: fillRot(frames, (t) =>
				quatX(-1.35 - 0.22 * Math.sin(t * Math.PI * 2)),
			),
		},
		{
			node: bones.rightHand,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.2 * Math.sin(t * Math.PI * 2))),
		},
	]);

	pushClip("lift", 0.9, [
		{
			node: bones.spine,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.12 * sitAmount(t))),
		},
		{
			node: bones.leftArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-1.15 * sitAmount(t))),
		},
		{
			node: bones.rightArm,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-1.15 * sitAmount(t))),
		},
		{
			node: bones.leftFore,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.4 * sitAmount(t))),
		},
		{
			node: bones.rightFore,
			path: "rotation",
			data: fillRot(frames, (t) => quatX(-0.4 * sitAmount(t))),
		},
	]);

	extra = appendVolumeSpring(json, working, extra, profile);

	if (!extra.length) return bytes;
	json.buffers[0].byteLength = working.length + extra.length;
	return serializeGlb(json, concat(working, extra));
}

/** Small up/down, side-to-side, and a faster settle, scaled by how far the band hangs. */
function appendVolumeSpring(json, working, extra, profile) {
	if (!profile) return extra;
	const belly = findBone(json, "Belly");
	const chest = findBone(json, "Chest");
	if (belly < 0 && chest < 0) return extra;
	const height = profile.height || 1;
	const bounce = [];
	const settle = [];
	const add = (into, node, overhang, lag, quiet) => {
		if (node < 0 || overhang < 0.35) return;
		const amp = Math.min(0.025 * height, overhang * 0.04 * height);
		const side = amp * 0.5;
		const rest = restTrans(json.nodes[node]);
		into.push({
			node,
			path: "translation",
			data: fillTrans(9, rest, (t) => {
				const step = t * Math.PI * 2;
				const lagged = step - lag * Math.PI * 2;
				const jiggle = Math.exp(-t * 3) * Math.sin(lagged * 2);
				const fade = quiet ? Math.exp(-t * 6) : 1;
				return [
					side * Math.sin(lagged + Math.PI) * fade,
					(quiet ? amp : amp * Math.abs(Math.sin(lagged * 2)) + amp * 0.35 * jiggle) * (quiet ? fade : 1),
					0,
				];
			}),
		});
	};
	add(bounce, belly, profile.frontOverhang, 0.12, false);
	add(bounce, chest, profile.chestOverhang ?? 0, 0.08, false);
	add(settle, belly, profile.frontOverhang, 0.12, true);
	add(settle, chest, profile.chestOverhang ?? 0, 0.08, true);
	const groups = [
		{ names: ["walk", "idle"], tracks: bounce },
		{ names: ["sit", "lie"], tracks: settle },
	];
	for (const group of groups) {
	const tracks = group.tracks;
	if (!tracks.length) continue;
	for (const name of group.names) {
		const anim = (json.animations ?? []).find((a) => String(a?.name).toLowerCase() === name);
		if (!anim) continue;
		const already = new Set(
			(anim.channels ?? []).map((c) => `${c.target?.node}|${c.target?.path}`),
		);
		const live = tracks.filter((t) => !already.has(`${t.node}|${t.path}`));
		if (!live.length) continue;
		const frames = live[0].data.length / 3;
		const duration = name === "idle" ? 2 : 1;
		const times = new Float32Array(frames);
		for (let i = 0; i < frames; i++) times[i] = (duration * i) / Math.max(1, frames - 1);
		const tRaw = writeF32(times);
		const tView = pushView(json, working.length, extra.length, tRaw.length);
		extra = concat(extra, tRaw);
		const tAcc = pushAcc(json, tView, 5126, frames, "SCALAR", { min: [0], max: [duration] });
		anim.samplers = anim.samplers ?? [];
		anim.channels = anim.channels ?? [];
		for (const track of live) {
			const raw = writeF32(track.data);
			const view = pushView(json, working.length, extra.length, raw.length);
			extra = concat(extra, raw);
			const acc = pushAcc(json, view, 5126, frames, "VEC3");
			const si = anim.samplers.length;
			anim.samplers.push({ input: tAcc, output: acc, interpolation: "LINEAR" });
			anim.channels.push({ sampler: si, target: { node: track.node, path: "translation" } });
		}
	}
	}
	return extra;
}

function parentOf(json, child) {
	const nodes = json.nodes ?? [];
	for (let i = 0; i < nodes.length; i++) {
		if ((nodes[i]?.children ?? []).includes(child)) return i;
	}
	return -1;
}

function worldTranslation(json, index) {
	let x = 0;
	let y = 0;
	let z = 0;
	let i = index;
	const seen = new Set();
	while (i >= 0 && !seen.has(i)) {
		seen.add(i);
		const t = json.nodes[i]?.translation ?? [0, 0, 0];
		x += t[0];
		y += t[1];
		z += t[2];
		i = parentOf(json, i);
	}
	return [x, y, z];
}

function readJointVecs(json, bin, accIdx) {
	const acc = json.accessors[accIdx];
	const view = json.bufferViews[acc.bufferView];
	const off = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const n = acc.count * 4;
	const out = new Uint16Array(n);
	if (acc.componentType === 5121) {
		for (let i = 0; i < n; i++) out[i] = bin[off + i];
	} else if (acc.componentType === 5123) {
		const dv = new DataView(bin.buffer, bin.byteOffset + off);
		for (let i = 0; i < n; i++) out[i] = dv.getUint16(i * 2, true);
	} else {
		const dv = new DataView(bin.buffer, bin.byteOffset + off);
		for (let i = 0; i < n; i++) out[i] = dv.getUint32(i * 4, true);
	}
	return { values: out, componentType: acc.componentType, count: acc.count };
}

/**
 * Front-hanging stomach and chest ride bones parented to the spine, so they
 * travel with the torso. Hips and legs still walk behind them.
 *
 * @param {Uint8Array} bytes
 */
export function holdFrontOverhang(bytes, profile) {
	try {
		if (profile && !profile.high) return bytes;
		const { json, bin } = parseGlb(bytes);
		if (!json.skins?.length) return bytes;
		const skin = json.skins[0];
		const hips = findBone(json, "Hips");
		if (hips < 0 || !skin.joints?.length) return bytes;
		const prim = json.meshes?.flatMap((m) => m.primitives ?? []).find(
			(p) => p?.attributes?.JOINTS_0 != null && p?.attributes?.POSITION != null,
		);
		if (!prim) return bytes;
		const pos = accessorFloats(json, bin, prim.attributes.POSITION);
		const box = aabb(pos);
		const n = pos.length / 3;
		let belly = findBone(json, "Belly");
		let cx = 0;
		let cy = 0;
		let cz = 0;
		let hits = 0;
		for (let i = 0; i < n; i++) {
			const x = pos[i * 3];
			const y = pos[i * 3 + 1];
			const z = pos[i * 3 + 2];
			if (overhangAmount(x, y, z, box) < 0.25) continue;
			cx += x;
			cy += y;
			cz += z;
			hits += 1;
		}
		let chestX = 0;
		let chestY = 0;
		let chestZ = 0;
		let chestHits = 0;
		for (let i = 0; i < n; i++) {
			const x = pos[i * 3];
			const y = pos[i * 3 + 1];
			const z = pos[i * 3 + 2];
			if (bandOverhang(x, y, z, box, 0.58, 0.78) < 0.25) continue;
			chestX += x;
			chestY += y;
			chestZ += z;
			chestHits += 1;
		}
		const wantChest = !profile || (profile.chestOverhang ?? 0) >= 0.35;
		if (hits < 3 && !(wantChest && chestHits >= 3)) return bytes;
		if (hits >= 3) {
			cx /= hits;
			cy /= hits;
			cz /= hits;
		}
		if (chestHits >= 3) {
			chestX /= chestHits;
			chestY /= chestHits;
			chestZ /= chestHits;
		}
		json.bufferViews = json.bufferViews ?? [];
		json.accessors = json.accessors ?? [];
		json.buffers = json.buffers ?? [{ byteLength: bin.length }];
		const working = alignBin(bin);
		let extra = new Uint8Array(0);
		const fresh = [];
		const parentVolume = (name, px, py, pz) => {
			const idx = json.nodes.length;
			const spine = findBone(json, "Spine");
			const parent = spine >= 0 ? spine : parentOf(json, hips);
			const origin = parent >= 0 ? worldTranslation(json, parent) : [0, 0, 0];
			json.nodes.push({
				name,
				translation: [px - origin[0], py - origin[1], pz - origin[2]],
			});
			if (parent >= 0) {
				const kids = json.nodes[parent].children ?? [];
				if (!kids.includes(idx)) json.nodes[parent].children = [...kids, idx];
			} else {
				const scene = json.scenes[json.scene ?? 0];
				scene.nodes = [...(scene.nodes ?? []), idx];
			}
			fresh.push({ idx, x: px, y: py, z: pz });
			return idx;
		};
		if (belly < 0 && hits >= 3) belly = parentVolume("mixamorig:Belly", cx, cy, cz);
		let chest = findBone(json, "Chest");
		if (wantChest && chest < 0 && chestHits >= 3) {
			chest = parentVolume("mixamorig:Chest", chestX, chestY, chestZ);
		}
		if (fresh.length) {
			const ibm = accessorFloats(json, bin, skin.inverseBindMatrices);
			const next = new Float32Array(ibm.length + fresh.length * 16);
			next.set(ibm);
			fresh.forEach((bone, i) => {
				const o = ibm.length + i * 16;
				next[o] = 1;
				next[o + 5] = 1;
				next[o + 10] = 1;
				next[o + 15] = 1;
				next[o + 12] = -bone.x;
				next[o + 13] = -bone.y;
				next[o + 14] = -bone.z;
			});
			const ibmRaw = writeF32(next);
			const ibmView = pushView(json, working.length, extra.length, ibmRaw.length);
			extra = concat(extra, ibmRaw);
			skin.inverseBindMatrices = pushAcc(json, ibmView, 5126, next.length / 16, "MAT4");
			skin.joints = [...skin.joints, ...fresh.map((bone) => bone.idx)];
		}
		const bellyJoint = skin.joints.indexOf(belly);
		const chestJoint = chest >= 0 ? skin.joints.indexOf(chest) : -1;
		if (bellyJoint < 0 && chestJoint < 0) return bytes;
		const jointPack = readJointVecs(json, bin, prim.attributes.JOINTS_0);
		const weights = accessorFloats(json, bin, prim.attributes.WEIGHTS_0);
		let changed = 0;
		for (let i = 0; i < n; i++) {
			const x = pos[i * 3];
			const y = pos[i * 3 + 1];
			const z = pos[i * 3 + 2];
			const spanY = Math.max(box.maxY - box.minY, 1e-6);
			const yf = (y - box.minY) / spanY;
			const bellyHold = overhangAmount(x, y, z, box);
			const chestHold = bandOverhang(x, y, z, box, 0.58, 0.78);
			const useChest = chestJoint >= 0 && yf >= 0.58 && chestHold >= 0.02;
			const hold = useChest ? chestHold : bellyHold;
			const joint = useChest ? chestJoint : bellyJoint;
			if (hold < 0.02 || joint < 0) continue;
			const amount = 0.4 + 0.55 * hold;
			const o = i * 4;
			for (let k = 3; k > 0; k--) {
				jointPack.values[o + k] = jointPack.values[o + k - 1];
				weights[o + k] = weights[o + k - 1] * (1 - amount);
			}
			jointPack.values[o] = joint;
			weights[o] = amount;
			let s = 0;
			for (let k = 0; k < 4; k++) s += weights[o + k];
			if (s > 1e-8) {
				for (let k = 0; k < 4; k++) weights[o + k] /= s;
			}
			changed += 1;
		}
		if (!changed && !extra.length) return bytes;
		const maxJ = Math.max(...jointPack.values);
		const jRaw =
			maxJ > 255
				? (() => {
						const out = new Uint8Array(jointPack.values.length * 2);
						const dv = new DataView(out.buffer);
						for (let i = 0; i < jointPack.values.length; i++) {
							dv.setUint16(i * 2, jointPack.values[i], true);
						}
						return { raw: out, componentType: 5123 };
					})()
				: { raw: Uint8Array.from(jointPack.values), componentType: 5121 };
		const jView = pushView(json, working.length, extra.length, jRaw.raw.length);
		extra = concat(extra, jRaw.raw);
		extra = alignBin(extra);
		prim.attributes.JOINTS_0 = pushAcc(
			json,
			jView,
			jRaw.componentType,
			jointPack.count,
			"VEC4",
		);
		const wRaw = writeF32(weights);
		const wView = pushView(json, working.length, extra.length, wRaw.length);
		extra = concat(extra, wRaw);
		prim.attributes.WEIGHTS_0 = pushAcc(json, wView, 5126, jointPack.count, "VEC4");
		json.buffers[0].byteLength = working.length + extra.length;
		return serializeGlb(json, concat(working, extra));
	} catch {
		return bytes;
	}
}
