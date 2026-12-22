/**
 * glTF/GLB helpers for Mixamo inspect + facial morphs.
 * Morphs and skins coexist: we append POSITION targets and never touch
 * JOINTS_0 / WEIGHTS_0.
 *
 * Speech: aa/ih/ou/ee/oh + jawOpen (additive with visemes).
 * Idle/expression: blinks, look, brows, happy, cheekSquint — driven separately.
 */

export const VISEME_MORPH_NAMES = ["aa", "ih", "ou", "ee", "oh"];

export const SPEECH_MORPH_NAMES = [...VISEME_MORPH_NAMES, "jawOpen"];

export const FACE_MORPH_NAMES = [
	...SPEECH_MORPH_NAMES,
	"blinkLeft",
	"blinkRight",
	"lookUp",
	"lookDown",
	"lookLeft",
	"lookRight",
	"eyeSquintLeft",
	"eyeSquintRight",
	"browInnerUp",
	"browLeftUp",
	"browRightUp",
	"happy",
	"cheekSquint",
];

export const MIXAMO_CORE_BONES = [
	"Hips",
	"Spine",
	"Spine1",
	"Spine2",
	"Neck",
	"Head",
	"LeftArm",
	"RightArm",
	"LeftUpLeg",
	"RightUpLeg",
];

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

export function normalizeBoneName(name) {
	return String(name ?? "")
		.replace(/^mixamorig[:_]/i, "")
		.replace(/^Armature\|/i, "")
		.trim();
}

function pad4(n) {
	return (4 - (n % 4)) % 4;
}

function u32(buf, offset) {
	return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(offset, true);
}

/**
 * @param {Uint8Array | ArrayBuffer} bytes
 * @returns {{
 *   json: {
 *     nodes: Array<{ name?: string, translation?: number[], mesh?: number }>,
 *     animations: Array<{ name?: string, channels: Array<{ target: { node: number, path?: string } }> }>,
 *     meshes: Array<{ primitives: Array<{ attributes: Record<string, number>, indices?: number, targets?: unknown[], material?: number }> }>,
 *     skins: Array<{ joints: number[] }>,
 *     accessors: Array<{ bufferView: number, byteOffset?: number, count?: number, componentType?: number }>,
 *     bufferViews: Array<{ buffer?: number, byteOffset?: number, byteLength?: number }>,
 *     images: Array<{ bufferView: number, mimeType?: string, uri?: string }>,
 *     textures: Array<{ source?: number }>,
 *     materials: Array<Record<string, unknown>>,
 *   },
 *   bin: Uint8Array,
 * }}
 */
export function parseGlb(bytes) {
	const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	if (buf.byteLength < 12 || u32(buf, 0) !== GLB_MAGIC) {
		throw new Error("not a GLB");
	}
	let offset = 12;
	let json = null;
	let bin = new Uint8Array(0);
	while (offset + 8 <= buf.byteLength) {
		const len = u32(buf, offset);
		const type = u32(buf, offset + 4);
		const start = offset + 8;
		const slice = buf.subarray(start, start + len);
		if (type === CHUNK_JSON) {
			json = JSON.parse(new TextDecoder().decode(slice));
		} else if (type === CHUNK_BIN) {
			bin = slice;
		}
		offset = start + len + pad4(len);
	}
	if (!json) throw new Error("GLB missing JSON chunk");
	return { json, bin };
}

export function serializeGlb(json, bin) {
	const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
	const jsonPad = pad4(jsonBytes.length);
	const binPad = pad4(bin.length);
	const jsonChunkLen = jsonBytes.length + jsonPad;
	const binChunkLen = bin.length + binPad;
	const total = 12 + 8 + jsonChunkLen + 8 + binChunkLen;
	const out = new Uint8Array(total);
	const view = new DataView(out.buffer);
	view.setUint32(0, GLB_MAGIC, true);
	view.setUint32(4, 2, true);
	view.setUint32(8, total, true);
	view.setUint32(12, jsonChunkLen, true);
	view.setUint32(16, CHUNK_JSON, true);
	out.set(jsonBytes, 20);
	for (let i = 0; i < jsonPad; i++) out[20 + jsonBytes.length + i] = 0x20;
	const binHeader = 20 + jsonChunkLen;
	view.setUint32(binHeader, binChunkLen, true);
	view.setUint32(binHeader + 4, CHUNK_BIN, true);
	out.set(bin, binHeader + 8);
	return out;
}

/**
 * fill/split/seal rewrite primitives by appending new bufferViews and leaving
 * the previous mesh bytes in the BIN chunk. Follow live mesh/skin/animation
 * accessors and images so the file stays under typical 50 MB object-storage caps.
 */
export function compactGlb(bytes) {
	const { json, bin } = parseGlb(bytes);
	const usedAcc = new Set();
	const markAcc = (i) => {
		if (typeof i === "number" && i >= 0) usedAcc.add(i);
	};
	for (const mesh of json.meshes ?? []) {
		for (const prim of mesh.primitives ?? []) {
			for (const a of Object.values(prim.attributes ?? {})) markAcc(a);
			markAcc(prim.indices);
			for (const t of prim.targets ?? []) {
				for (const a of Object.values(t)) markAcc(a);
			}
		}
	}
	for (const skin of json.skins ?? []) markAcc(skin.inverseBindMatrices);
	for (const anim of json.animations ?? []) {
		for (const s of anim.samplers ?? []) {
			markAcc(s.input);
			markAcc(s.output);
		}
	}
	const usedView = new Set();
	for (const i of usedAcc) {
		const acc = json.accessors?.[i];
		if (!acc) continue;
		if (typeof acc.bufferView === "number") usedView.add(acc.bufferView);
		if (acc.sparse) {
			if (typeof acc.sparse.indices?.bufferView === "number") {
				usedView.add(acc.sparse.indices.bufferView);
			}
			if (typeof acc.sparse.values?.bufferView === "number") {
				usedView.add(acc.sparse.values.bufferView);
			}
		}
	}
	for (const im of json.images ?? []) {
		if (typeof im.bufferView === "number") usedView.add(im.bufferView);
	}
	const views = json.bufferViews ?? [];
	const viewRemap = new Map();
	const parts = [];
	const newViews = [];
	let offset = 0;
	for (let i = 0; i < views.length; i++) {
		if (!usedView.has(i)) continue;
		const v = views[i];
		const pad = pad4(offset);
		if (pad) {
			parts.push(new Uint8Array(pad));
			offset += pad;
		}
		const start = v.byteOffset ?? 0;
		const slice = bin.subarray(start, start + (v.byteLength ?? 0));
		parts.push(slice);
		viewRemap.set(i, newViews.length);
		newViews.push({ ...v, buffer: 0, byteOffset: offset, byteLength: slice.length });
		offset += slice.length;
	}
	const accRemap = new Map();
	const newAcc = [];
	const accOrder = [...usedAcc].sort((a, b) => a - b);
	for (const i of accOrder) {
		const acc = JSON.parse(JSON.stringify(json.accessors[i]));
		if (typeof acc.bufferView === "number") acc.bufferView = viewRemap.get(acc.bufferView);
		if (acc.sparse) {
			if (typeof acc.sparse.indices?.bufferView === "number") {
				acc.sparse.indices.bufferView = viewRemap.get(acc.sparse.indices.bufferView);
			}
			if (typeof acc.sparse.values?.bufferView === "number") {
				acc.sparse.values.bufferView = viewRemap.get(acc.sparse.values.bufferView);
			}
		}
		accRemap.set(i, newAcc.length);
		newAcc.push(acc);
	}
	const remapAcc = (i) => (typeof i === "number" ? accRemap.get(i) : i);
	const next = JSON.parse(JSON.stringify(json));
	next.bufferViews = newViews;
	next.accessors = newAcc;
	for (const mesh of next.meshes ?? []) {
		for (const prim of mesh.primitives ?? []) {
			const attrs = {};
			for (const [k, a] of Object.entries(prim.attributes ?? {})) attrs[k] = remapAcc(a);
			prim.attributes = attrs;
			if (prim.indices != null) prim.indices = remapAcc(prim.indices);
			if (prim.targets) {
				prim.targets = prim.targets.map((t) => {
					const out = {};
					for (const [k, a] of Object.entries(t)) out[k] = remapAcc(a);
					return out;
				});
			}
		}
	}
	for (const skin of next.skins ?? []) {
		if (skin.inverseBindMatrices != null) {
			skin.inverseBindMatrices = remapAcc(skin.inverseBindMatrices);
		}
	}
	for (const anim of next.animations ?? []) {
		for (const s of anim.samplers ?? []) {
			s.input = remapAcc(s.input);
			s.output = remapAcc(s.output);
		}
	}
	for (const im of next.images ?? []) {
		if (typeof im.bufferView === "number") im.bufferView = viewRemap.get(im.bufferView);
	}
	next.buffers = [{ byteLength: offset }];
	const outBin = new Uint8Array(offset);
	let w = 0;
	for (const p of parts) {
		outBin.set(p, w);
		w += p.length;
	}
	return serializeGlb(next, outBin);
}

function concatBin(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function alignBin(bin) {
	const p = pad4(bin.length);
	if (!p) return bin;
	return concatBin(bin, new Uint8Array(p));
}

function readF32(bin, byteOffset, count) {
	const view = new DataView(bin.buffer, bin.byteOffset + byteOffset, count * 4);
	const out = new Float32Array(count);
	for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
	return out;
}

function writeF32(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setFloat32(i * 4, arr[i], true);
	return out;
}

function accessorFloats(json, bin, accessorIndex) {
	const acc = json.accessors[accessorIndex];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const comps = acc.type === "VEC3" ? 3 : acc.type === "VEC2" ? 2 : acc.type === "SCALAR" ? 1 : 4;
	return readF32(bin, offset, acc.count * comps);
}

function firstPrimitive(json) {
	for (const mesh of json.meshes ?? []) {
		for (const prim of mesh.primitives ?? []) {
			if (prim.attributes?.POSITION != null) {
				return { mesh, prim };
			}
		}
	}
	return null;
}

function percentile(sorted, p) {
	if (!sorted.length) return 0;
	const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
	return sorted[i];
}

/**
 * Mouth / chin sit in the top fifth of a standing figure. A leftover hole at
 * the neck (after seal) is lower; visemes on that ring look like the throat
 * talking. Mixamo T-pose arms also inflate AABB width, which used to drop the
 * "tall figure" head cut onto the chest.
 */
export const MOUTH_MIN_Y_FRAC = 0.8;
export const HEAD_Y_FRAC = 0.82;

function torsoSpanX(positions, count, minY, spanY) {
	const y0 = minY + 0.42 * spanY;
	const y1 = minY + 0.62 * spanY;
	let lo = Infinity;
	let hi = -Infinity;
	let n = 0;
	for (let i = 0; i < count; i++) {
		const y = positions[i * 3 + 1];
		if (y < y0 || y > y1) continue;
		const x = positions[i * 3];
		if (x < lo) lo = x;
		if (x > hi) hi = x;
		n += 1;
	}
	return n >= 8 ? Math.max(hi - lo, 1e-6) : 0;
}

export function filterIndicesAboveY(indices, positions, minY) {
	if (!Array.isArray(indices) || !indices.length) return [];
	return indices.filter((i) => {
		const o = i * 3;
		return Number.isInteger(i) && o >= 0 && o + 1 < positions.length && positions[o + 1] >= minY;
	});
}

/**
 * @param {{ missFace?: boolean, lipIndices: number[], jawIndices?: number[], morphScale?: number }} detect
 * @param {Float32Array | number[]} positions
 * @returns {{ missFace: boolean, lipIndices: number[], jawIndices?: number[], morphScale?: number }}
 */
export function clampFaceDetectToHead(detect, positions) {
	if (!detect) return { missFace: true, lipIndices: [] };
	if (detect.missFace) return detect;
	const count = positions.length / 3;
	if (count < 3) return detect;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let minZ = Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < count; i++) {
		const x = positions[i * 3];
		const y = positions[i * 3 + 1];
		const z = positions[i * 3 + 2];
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
		if (z < minZ) minZ = z;
		if (z > maxZ) maxZ = z;
	}
	const spanY = Math.max(1e-6, maxY - minY);
	const spanX = Math.max(1e-6, maxX - minX);
	const spanZ = Math.max(1e-6, maxZ - minZ);
	const torso = torsoSpanX(positions, count, minY, spanY) || spanX;
	const tall = spanY / Math.max(torso, spanZ) >= 1.35;
	const scale = 1;
	if (!tall) return { ...detect, morphScale: scale };
	const mouthY = minY + MOUTH_MIN_Y_FRAC * spanY;
	const keep = (arr) => filterIndicesAboveY(arr, positions, mouthY);
	const lipIndices = keep(detect.lipIndices);
	if (lipIndices.length < 4) {
		return { missFace: true, lipIndices: [] };
	}
	return {
		...detect,
		missFace: false,
		lipIndices,
		upperIndices: keep(detect.upperIndices),
		lowerIndices: keep(detect.lowerIndices),
		jawIndices: keep(detect.jawIndices),
		mouthCorners: keep(detect.mouthCorners),
		leftEyeUpper: keep(detect.leftEyeUpper),
		leftEyeLower: keep(detect.leftEyeLower),
		rightEyeUpper: keep(detect.rightEyeUpper),
		rightEyeLower: keep(detect.rightEyeLower),
		leftBrow: keep(detect.leftBrow),
		rightBrow: keep(detect.rightBrow),
		innerBrow: keep(detect.innerBrow),
		cheekIndices: keep(detect.cheekIndices),
		morphScale: scale,
	};
}

/**
 * When MediaPipe misses (stylized animals), pick a front-of-head snout cluster.
 * A generated mesh faces +Z, Y-up, sealed mouth — puppet lips, no cavity.
 */
function readScalarIndices(json, bin, accessorIndex) {
	const acc = json.accessors[accessorIndex];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset);
	const out = new Uint32Array(acc.count);
	const cs = acc.componentType;
	for (let i = 0; i < acc.count; i++) {
		out[i] =
			cs === 5121 ? dv.getUint8(i) : cs === 5123 ? dv.getUint16(i * 2, true) : dv.getUint32(i * 4, true);
	}
	return out;
}

/**
 * After per-part seal the mouth is the leftover hole on the front of the
 * head. Driving visemes from that ring avoids pulling the whole face cap.
 */
function findFrontHeadMouthLoop(json, bin, prim, positions, box) {
	if (prim?.indices == null) return [];
	try {
		const idx = readScalarIndices(json, bin, prim.indices);
		const triCount = Math.floor(idx.length / 3);
		const weldOf = new Map();
		const weldToOrig = [];
		const map = new Map();
		const keyOf = (i) =>
			`${positions[i * 3].toFixed(5)}|${positions[i * 3 + 1].toFixed(5)}|${positions[i * 3 + 2].toFixed(5)}`;
		const weld = (i) => {
			const k = keyOf(i);
			let w = map.get(k);
			if (w == null) {
				w = weldToOrig.length;
				map.set(k, w);
				weldToOrig.push(i);
			}
			weldOf.set(i, w);
			return w;
		};
		const seen = new Set();
		const adj = new Map();
		for (let t = 0; t < triCount; t++) {
			const a = weld(idx[t * 3]);
			const b = weld(idx[t * 3 + 1]);
			const c = weld(idx[t * 3 + 2]);
			if (a === b || b === c || c === a) continue;
			for (const [i, j] of [
				[a, b],
				[b, c],
				[c, a],
			]) {
				seen.add(`${i},${j}`);
				if (!adj.has(i)) adj.set(i, []);
				adj.get(i).push(j);
			}
		}
		const unpaired = new Map();
		for (const [i, outs] of adj) {
			for (const j of outs) {
				if (seen.has(`${j},${i}`)) continue;
				if (!unpaired.has(i)) unpaired.set(i, []);
				unpaired.get(i).push(j);
			}
		}
		const used = new Set();
		let best = [];
		for (const [start, outs] of unpaired) {
			for (const first of outs) {
				const seed = `${start},${first}`;
				if (used.has(seed)) continue;
				const loop = [start];
				used.add(seed);
				let nxt = first;
				let guard = 0;
				while (nxt !== start && guard++ < 8000) {
					loop.push(nxt);
					const nextOut = (unpaired.get(nxt) ?? []).find((o) => !used.has(`${nxt},${o}`));
					if (nextOut == null) break;
					used.add(`${nxt},${nextOut}`);
					nxt = nextOut;
				}
				if (nxt !== start || loop.length < 8 || loop.length > 80) continue;
				let cx = 0;
				let cy = 0;
				let cz = 0;
				for (const w of loop) {
					const i = weldToOrig[w];
					cx += positions[i * 3];
					cy += positions[i * 3 + 1];
					cz += positions[i * 3 + 2];
				}
				const n = loop.length;
				cx /= n;
				cy /= n;
				cz /= n;
				const head = cy > box.minY + MOUTH_MIN_Y_FRAC * box.spanY;
				const front = cz > box.minZ + 0.48 * box.spanZ;
				const mid = Math.abs(cx - (box.minX + box.maxX) * 0.5) < 0.18 * box.spanX;
				if (!(head && front && mid)) continue;
				if (!best.length || loop.length < best.length) best = loop.map((w) => weldToOrig[w]);
			}
		}
		return best;
	} catch {
		return [];
	}
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ missFace: boolean, lipIndices: number[], morphScale?: number }}
 */
export function guessFaceGroups(bytes) {
	/** @type {{ missFace: boolean, lipIndices: number[], morphScale?: number }} */
	const empty = { missFace: true, lipIndices: [] };
	const { json, bin } = parseGlb(bytes);
	const found = firstPrimitive(json);
	if (!found) return empty;
	const positions = accessorFloats(json, bin, found.prim.attributes.POSITION);
	const count = positions.length / 3;
	if (count < 12) return empty;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let minZ = Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < count; i++) {
		const x = positions[i * 3];
		const y = positions[i * 3 + 1];
		const z = positions[i * 3 + 2];
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
		if (z < minZ) minZ = z;
		if (z > maxZ) maxZ = z;
	}
	const spanY = Math.max(1e-6, maxY - minY);
	const spanX = Math.max(1e-6, maxX - minX);
	const spanZ = Math.max(1e-6, maxZ - minZ);
	// Bust: upper half is already the face. A standing figure is taller than
	// its *torso* — Mixamo T-pose arms must not count or the cut lands on the chest.
	const torso = torsoSpanX(positions, count, minY, spanY) || spanX;
	const tall = spanY / Math.max(torso, spanZ) >= 1.35;
	const headCut = tall ? HEAD_Y_FRAC : 0.52;
	const head = [];
	for (let i = 0; i < count; i++) {
		if ((positions[i * 3 + 1] - minY) / spanY > headCut) head.push(i);
	}
	if (head.length < 24) return empty;
	const headZ = head.map((i) => positions[i * 3 + 2]).sort((a, b) => a - b);
	const zCut = percentile(headZ, 0.62);
	const front = head.filter((i) => positions[i * 3 + 2] >= zCut);
	if (front.length < 12) return empty;
	const frontY = front.map((i) => positions[i * 3 + 1]);
	const yLo = Math.min(...frontY);
	const yHi = Math.max(...frontY);
	const ySpan = Math.max(1e-6, yHi - yLo);
	let hx0 = Infinity;
	let hx1 = -Infinity;
	for (const i of front) {
		const x = positions[i * 3];
		if (x < hx0) hx0 = x;
		if (x > hx1) hx1 = x;
	}
	const headMidX = (hx0 + hx1) * 0.5;
	const headSpanX = Math.max(hx1 - hx0, 1e-6);
	const mouth = front.filter((i) => {
		const t = (positions[i * 3 + 1] - yLo) / ySpan;
		const x = positions[i * 3];
		const mid = Math.abs(x - headMidX) < 0.55 * headSpanX;
		return t < 0.48 && mid;
	});
	const hole = findFrontHeadMouthLoop(json, bin, found.prim, positions, {
		minX,
		maxX,
		minY,
		maxY,
		minZ,
		maxZ,
		spanX,
		spanY,
		spanZ,
	});
	const mouthY = minY + MOUTH_MIN_Y_FRAC * spanY;
	const holeOnMouth = hole.filter((i) => positions[i * 3 + 1] >= mouthY);
	const lips = holeOnMouth.length >= 8 ? holeOnMouth : mouth.length >= 8 ? mouth : [];
	if (lips.length < 8) return empty;
	let cy = 0;
	for (const i of lips) cy += positions[i * 3 + 1];
	cy /= lips.length;
	const upperIndices = lips.filter((i) => positions[i * 3 + 1] >= cy);
	const lowerIndices = lips.filter((i) => positions[i * 3 + 1] < cy);
	const jawIndices = lowerIndices.slice();
	const xs = lips.map((i) => positions[i * 3]).sort((a, b) => a - b);
	const leftX = percentile(xs, 0.12);
	const rightX = percentile(xs, 0.88);
	const mouthCorners = lips.filter((i) => {
		const x = positions[i * 3];
		return x <= leftX || x >= rightX;
	});
	const eyeBand = front.filter((i) => {
		const t = (positions[i * 3 + 1] - yLo) / ySpan;
		return t > 0.52 && t < 0.82;
	});
	const leftEye = eyeBand.filter((i) => positions[i * 3] < 0);
	const rightEye = eyeBand.filter((i) => positions[i * 3] >= 0);
	const splitEye = (idxs) => {
		if (idxs.length < 4) return { upper: idxs, lower: [] };
		let ey = 0;
		for (const i of idxs) ey += positions[i * 3 + 1];
		ey /= idxs.length;
		return {
			upper: idxs.filter((i) => positions[i * 3 + 1] >= ey),
			lower: idxs.filter((i) => positions[i * 3 + 1] < ey),
		};
	};
	const le = splitEye(leftEye);
	const re = splitEye(rightEye);
	const browBand = front.filter((i) => {
		const t = (positions[i * 3 + 1] - yLo) / ySpan;
		return t > 0.78;
	});
	return {
		missFace: false,
		lipIndices: lips,
		upperIndices,
		lowerIndices,
		jawIndices,
		mouthCorners,
		leftEyeUpper: le.upper,
		leftEyeLower: le.lower,
		rightEyeUpper: re.upper,
		rightEyeLower: re.lower,
		leftBrow: browBand.filter((i) => positions[i * 3] < 0),
		rightBrow: browBand.filter((i) => positions[i * 3] >= 0),
		innerBrow: browBand.filter((i) => Math.abs(positions[i * 3]) < (maxZ - minZ) * 0.08),
		cheekIndices: mouthCorners,
		morphScale: 1,
	};
}

/** Head is the forward end of the long axis, for a dog or any animal that is not a standing person. */
export function guessSnoutGroups(bytes) {
	const empty = { missFace: true, lipIndices: [], morphScale: 1 };
	try {
		const { json, bin } = parseGlb(bytes);
		const found = firstPrimitive(json);
		if (!found) return empty;
		const positions = accessorFloats(json, bin, found.prim.attributes.POSITION);
		const count = positions.length / 3;
		if (count < 12) return empty;
		let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
		for (let i = 0; i < count; i++) {
			const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
			if (x < minX) minX = x;
			if (x > maxX) maxX = x;
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
			if (z < minZ) minZ = z;
			if (z > maxZ) maxZ = z;
		}
		const spanX = Math.max(maxX - minX, 1e-6);
		const spanY = Math.max(maxY - minY, 1e-6);
		const spanZ = Math.max(maxZ - minZ, 1e-6);
		const alongZ = spanZ >= spanX;
		const span = alongZ ? spanZ : spanX;
		const origin = alongZ ? minZ : minX;
		const lips = [];
		for (let i = 0; i < count; i++) {
			const along = ((alongZ ? positions[i * 3 + 2] : positions[i * 3]) - origin) / span;
			const yf = (positions[i * 3 + 1] - minY) / spanY;
			if (along > 0.82 && yf > 0.35 && yf < 0.8) lips.push(i);
		}
		if (lips.length < 4) return empty;
		return { missFace: false, lipIndices: lips, jawIndices: lips, morphScale: 1 };
	} catch {
		return empty;
	}
}

/** A shallow beveled cavity. The viseme then opens that interior instead of dropping the chin. */
export function carveMouthCavity(bytes, detect) {
	if (!detect?.lipIndices?.length) return bytes;
	try {
		const { json, bin } = parseGlb(bytes);
		const found = firstPrimitive(json);
		if (!found) return bytes;
		const positions = accessorFloats(json, bin, found.prim.attributes.POSITION);
		let cx = 0, cy = 0, cz = 0;
		for (const i of detect.lipIndices) {
			cx += positions[i * 3];
			cy += positions[i * 3 + 1];
			cz += positions[i * 3 + 2];
		}
		const n = detect.lipIndices.length;
		cx /= n;
		cy /= n;
		cz /= n;
		let radius = 0;
		for (const i of detect.lipIndices) {
			const d = Math.hypot(positions[i * 3] - cx, positions[i * 3 + 1] - cy, positions[i * 3 + 2] - cz);
			if (d > radius) radius = d;
		}
		radius = Math.max(radius, 1e-4);
		const count = positions.length / 3;
		for (let i = 0; i < count; i++) {
			const dx = positions[i * 3] - cx;
			const dy = positions[i * 3 + 1] - cy;
			const dz = positions[i * 3 + 2] - cz;
			const d = Math.hypot(dx, dy, dz) / radius;
			if (d > 1.35) continue;
			const falloff = d < 1 ? 1 - d * d : Math.max(0, (1.35 - d) / 0.35) * 0.35;
			positions[i * 3 + 2] -= radius * 0.28 * falloff;
		}
		const raw = new Uint8Array(positions.buffer.slice(positions.byteOffset, positions.byteOffset + positions.byteLength));
		const acc = json.accessors[found.prim.attributes.POSITION];
		const view = json.bufferViews[acc.bufferView];
		const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
		const next = new Uint8Array(bin.length);
		next.set(bin);
		next.set(raw, offset);
		return serializeGlb(json, next);
	} catch {
		return bytes;
	}
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ bones: string[], mixamoBones: string[], rigged: boolean, animations: string[], visemeMorphs: string[], faceMorphs: string[], hasSkin: boolean }}
 */
export function inspectGlb(bytes) {
	const { json } = parseGlb(bytes);
	const bones = [];
	for (const node of json.nodes ?? []) {
		if (typeof node.name === "string" && node.name) {
			bones.push(normalizeBoneName(node.name));
		}
	}
	const core = new Set(MIXAMO_CORE_BONES);
	const hit = bones.filter((b) => core.has(b));
	const rigged =
		hit.includes("Hips") &&
		hit.includes("Head") &&
		(hit.includes("LeftArm") || hit.includes("LeftUpLeg"));
	const animations = (json.animations ?? [])
		.map((a) => a.name)
		.filter((n) => typeof n === "string" && n);
	const visemeMorphs = [];
	const faceMorphs = [];
	for (const mesh of json.meshes ?? []) {
		const names = mesh.extras?.targetNames ?? [];
		for (const n of names) {
			if (VISEME_MORPH_NAMES.includes(n) && !visemeMorphs.includes(n)) {
				visemeMorphs.push(n);
			}
			if (FACE_MORPH_NAMES.includes(n) && !faceMorphs.includes(n)) {
				faceMorphs.push(n);
			}
		}
	}
	return {
		bones,
		mixamoBones: hit,
		rigged,
		animations,
		visemeMorphs,
		faceMorphs,
		hasSkin: Array.isArray(json.skins) && json.skins.length > 0,
	};
}

function splitLips(lipIndices, positions, upperIndices, lowerIndices) {
	if (upperIndices?.length && lowerIndices?.length) {
		return { upper: upperIndices, lower: lowerIndices };
	}
	let cy = 0;
	for (const i of lipIndices) cy += positions[i * 3 + 1];
	cy /= Math.max(1, lipIndices.length);
	const upper = [];
	const lower = [];
	for (const i of lipIndices) {
		if (positions[i * 3 + 1] >= cy) upper.push(i);
		else lower.push(i);
	}
	return { upper, lower };
}

function nudge(d, i, count, xyz) {
	if (i < 0 || i >= count) return;
	const o = i * 3;
	d[o] += xyz[0] ?? 0;
	d[o + 1] += xyz[1] ?? 0;
	d[o + 2] += xyz[2] ?? 0;
}

function alongX(positions, i, mag) {
	const x = positions[i * 3];
	return Math.sign(x || 1) * mag;
}

/**
 * Conservative vertex deltas. Generated mouths are often sealed — no cavity,
 * no teeth — so jawOpen is a chin drop, not an interior.
 */
function morphDeltas(name, count, groups, positions, scale = 1) {
	const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
	const d = new Float32Array(count * 3);
	const {
		upper = [],
		lower = [],
		jaw = [],
		leftEyeUpper = [],
		leftEyeLower = [],
		rightEyeUpper = [],
		rightEyeLower = [],
		leftBrow = [],
		rightBrow = [],
		innerBrow = [],
		corners = [],
		cheeks = [],
	} = groups;

	const lips = {
		aa: { lowerY: -0.012, lowerZ: 0.004, upperY: 0.004 },
		ih: { lowerY: -0.005, spreadX: 0.004 },
		ou: { lowerY: -0.004, lowerZ: 0.008, purseX: -0.003 },
		ee: { lowerY: -0.003, spreadX: 0.008 },
		oh: { lowerY: -0.008, lowerZ: 0.006, purseX: -0.002 },
	};

	if (lips[name]) {
		const spec = lips[name];
		for (const i of upper) {
			nudge(d, i, count, [
				(spec.spreadX ? alongX(positions, i, spec.spreadX) : spec.purseX ? alongX(positions, i, spec.purseX) : 0) * s,
				(spec.upperY ?? 0) * s,
				0,
			]);
		}
		for (const i of lower) {
			nudge(d, i, count, [
				(spec.spreadX ? alongX(positions, i, spec.spreadX) : spec.purseX ? alongX(positions, i, spec.purseX) : 0) * s,
				(spec.lowerY ?? 0) * s,
				(spec.lowerZ ?? 0) * s,
			]);
		}
		return d;
	}

	if (name === "jawOpen") {
		for (const i of jaw.length ? jaw : lower) {
			nudge(d, i, count, [0, -0.018 * s, 0.006 * s]);
		}
		return d;
	}

	if (name === "blinkLeft") {
		for (const i of leftEyeUpper) nudge(d, i, count, [0, -0.006, 0.001]);
		for (const i of leftEyeLower) nudge(d, i, count, [0, 0.004, 0]);
		return d;
	}
	if (name === "blinkRight") {
		for (const i of rightEyeUpper) nudge(d, i, count, [0, -0.006, 0.001]);
		for (const i of rightEyeLower) nudge(d, i, count, [0, 0.004, 0]);
		return d;
	}
	if (name === "eyeSquintLeft") {
		for (const i of leftEyeUpper) nudge(d, i, count, [0, -0.003, 0]);
		for (const i of leftEyeLower) nudge(d, i, count, [0, 0.002, 0]);
		return d;
	}
	if (name === "eyeSquintRight") {
		for (const i of rightEyeUpper) nudge(d, i, count, [0, -0.003, 0]);
		for (const i of rightEyeLower) nudge(d, i, count, [0, 0.002, 0]);
		return d;
	}
	if (name === "lookUp") {
		for (const i of [...leftEyeUpper, ...rightEyeUpper]) nudge(d, i, count, [0, 0.004, 0]);
		for (const i of [...leftEyeLower, ...rightEyeLower]) nudge(d, i, count, [0, 0.002, 0]);
		return d;
	}
	if (name === "lookDown") {
		for (const i of [...leftEyeUpper, ...rightEyeUpper]) nudge(d, i, count, [0, -0.003, 0]);
		for (const i of [...leftEyeLower, ...rightEyeLower]) nudge(d, i, count, [0, -0.002, 0]);
		return d;
	}
	if (name === "lookLeft") {
		for (const i of [...leftEyeUpper, ...leftEyeLower, ...rightEyeUpper, ...rightEyeLower]) {
			nudge(d, i, count, [-0.004, 0, 0]);
		}
		return d;
	}
	if (name === "lookRight") {
		for (const i of [...leftEyeUpper, ...leftEyeLower, ...rightEyeUpper, ...rightEyeLower]) {
			nudge(d, i, count, [0.004, 0, 0]);
		}
		return d;
	}
	if (name === "browInnerUp") {
		for (const i of innerBrow) nudge(d, i, count, [0, 0.006, 0]);
		return d;
	}
	if (name === "browLeftUp") {
		for (const i of leftBrow) nudge(d, i, count, [0, 0.007, 0]);
		return d;
	}
	if (name === "browRightUp") {
		for (const i of rightBrow) nudge(d, i, count, [0, 0.007, 0]);
		return d;
	}
	if (name === "happy") {
		for (const i of corners.length ? corners : upper) {
			nudge(d, i, count, [alongX(positions, i, 0.002), 0.006, 0]);
		}
		return d;
	}
	if (name === "cheekSquint") {
		for (const i of cheeks.length ? cheeks : corners) {
			nudge(d, i, count, [0, 0.004, 0.001]);
		}
		return d;
	}
	return d;
}

function canBake(name, groups) {
	if (VISEME_MORPH_NAMES.includes(name)) {
		return groups.upper.length + groups.lower.length > 0;
	}
	if (name === "jawOpen") return groups.jaw.length + groups.lower.length > 0;
	if (name === "blinkLeft" || name === "eyeSquintLeft") {
		return groups.leftEyeUpper.length + groups.leftEyeLower.length > 0;
	}
	if (name === "blinkRight" || name === "eyeSquintRight") {
		return groups.rightEyeUpper.length + groups.rightEyeLower.length > 0;
	}
	if (name.startsWith("look")) {
		return (
			groups.leftEyeUpper.length +
				groups.rightEyeUpper.length +
				groups.leftEyeLower.length +
				groups.rightEyeLower.length >
			0
		);
	}
	if (name === "browInnerUp") return groups.innerBrow.length > 0;
	if (name === "browLeftUp") return groups.leftBrow.length > 0;
	if (name === "browRightUp") return groups.rightBrow.length > 0;
	if (name === "happy") return groups.corners.length + groups.upper.length > 0;
	if (name === "cheekSquint") return groups.cheeks.length + groups.corners.length > 0;
	return false;
}

function writeU32(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setUint32(i * 4, arr[i], true);
	return out;
}

function sparseOrDenseVec3(deltas, count) {
	const idxs = [];
	const vals = [];
	for (let i = 0; i < count; i++) {
		const o = i * 3;
		if (deltas[o] !== 0 || deltas[o + 1] !== 0 || deltas[o + 2] !== 0) {
			idxs.push(i);
			vals.push(deltas[o], deltas[o + 1], deltas[o + 2]);
		}
	}
	const denseBytes = count * 12;
	const sparseBytes = idxs.length * 16;
	if (!idxs.length || sparseBytes >= denseBytes * 0.85) {
		return { kind: "dense", raw: writeF32(deltas) };
	}
	return {
		kind: "sparse",
		idxRaw: writeU32(idxs),
		valRaw: writeF32(vals),
		sparseCount: idxs.length,
	};
}

/**
 * @param {Uint8Array} bytes
 * @param {Record<string, unknown>} detect
 */
export function bakeVisemeMorphs(bytes, detect = {}) {
	if (detect.missFace || !Array.isArray(detect.lipIndices) || detect.lipIndices.length === 0) {
		return { bytes, visemeMorphs: [], faceMorphs: [] };
	}
	const { json, bin } = parseGlb(bytes);
	const found = firstPrimitive(json);
	if (!found) return { bytes, visemeMorphs: [], faceMorphs: [] };
	const { mesh, prim } = found;
	const posAcc = prim.attributes.POSITION;
	const positions = accessorFloats(json, bin, posAcc);
	const count = json.accessors[posAcc].count;
	const clamped = clampFaceDetectToHead(detect, positions);
	if (clamped.missFace || !clamped.lipIndices.length) {
		return { bytes, visemeMorphs: [], faceMorphs: [] };
	}
	const { upper, lower } = splitLips(
		clamped.lipIndices,
		positions,
		clamped.upperIndices,
		clamped.lowerIndices,
	);
	const groups = {
		upper,
		lower,
		jaw: Array.isArray(clamped.jawIndices) ? clamped.jawIndices : [],
		leftEyeUpper: Array.isArray(clamped.leftEyeUpper) ? clamped.leftEyeUpper : [],
		leftEyeLower: Array.isArray(clamped.leftEyeLower) ? clamped.leftEyeLower : [],
		rightEyeUpper: Array.isArray(clamped.rightEyeUpper) ? clamped.rightEyeUpper : [],
		rightEyeLower: Array.isArray(clamped.rightEyeLower) ? clamped.rightEyeLower : [],
		leftBrow: Array.isArray(clamped.leftBrow) ? clamped.leftBrow : [],
		rightBrow: Array.isArray(clamped.rightBrow) ? clamped.rightBrow : [],
		innerBrow: Array.isArray(clamped.innerBrow) ? clamped.innerBrow : [],
		corners: Array.isArray(clamped.mouthCorners) ? clamped.mouthCorners : [],
		cheeks: Array.isArray(clamped.cheekIndices) ? clamped.cheekIndices : [],
	};

	json.bufferViews = json.bufferViews ?? [];
	json.accessors = json.accessors ?? [];
	prim.targets = prim.targets ?? [];
	mesh.extras = mesh.extras ?? {};
	const names = Array.isArray(mesh.extras.targetNames) ? [...mesh.extras.targetNames] : [];
	mesh.weights = Array.isArray(mesh.weights) ? [...mesh.weights] : [];

	let working = alignBin(bin);
	json.buffers = json.buffers ?? [{ byteLength: working.length }];
	json.buffers[0].byteLength = working.length;

	let extra = new Uint8Array(0);
	const added = [];
	for (const name of FACE_MORPH_NAMES) {
		if (!canBake(name, groups)) continue;
		if (names.includes(name)) {
			added.push(name);
			continue;
		}
		const deltas = morphDeltas(
			name,
			count,
			groups,
			positions,
			Number(clamped.morphScale) || 1,
		);
		const packed = sparseOrDenseVec3(deltas, count);
		let accessor;
		if (packed.kind === "sparse") {
			extra = alignBin(extra);
			const idxView = json.bufferViews.length;
			json.bufferViews.push({
				buffer: 0,
				byteOffset: working.length + extra.length,
				byteLength: packed.idxRaw.length,
			});
			extra = concatBin(extra, packed.idxRaw);
			extra = alignBin(extra);
			const valView = json.bufferViews.length;
			json.bufferViews.push({
				buffer: 0,
				byteOffset: working.length + extra.length,
				byteLength: packed.valRaw.length,
			});
			extra = concatBin(extra, packed.valRaw);
			accessor = {
				componentType: 5126,
				count,
				type: "VEC3",
				sparse: {
					count: packed.sparseCount,
					indices: { bufferView: idxView, componentType: 5125 },
					values: { bufferView: valView },
				},
			};
		} else {
			extra = alignBin(extra);
			const viewIndex = json.bufferViews.length;
			json.bufferViews.push({
				buffer: 0,
				byteOffset: working.length + extra.length,
				byteLength: packed.raw.length,
				target: 34962,
			});
			extra = concatBin(extra, packed.raw);
			accessor = {
				bufferView: viewIndex,
				componentType: 5126,
				count,
				type: "VEC3",
			};
		}
		const accIndex = json.accessors.length;
		json.accessors.push(accessor);
		prim.targets.push({ POSITION: accIndex });
		names.push(name);
		mesh.weights.push(0);
		added.push(name);
	}
	mesh.extras.targetNames = names;
	json.buffers[0].byteLength = working.length + extra.length;
	const next = serializeGlb(json, concatBin(working, extra));
	return {
		bytes: next,
		visemeMorphs: added.filter((n) => VISEME_MORPH_NAMES.includes(n)),
		faceMorphs: added,
	};
}

function findNodeIndex(json, bone) {
	const want = bone.toLowerCase();
	return (json.nodes ?? []).findIndex((n) => normalizeBoneName(n.name).toLowerCase() === want);
}

/** Tiny Mixamo idle (hips sway) when the GLB is rigged but has no clips. */
export function ensureIdleClip(bytes) {
	const { json, bin } = parseGlb(bytes);
	const animNames = (json.animations ?? []).map((a) => String(a.name ?? "").toLowerCase());
	if (animNames.some((n) => n.includes("idle") || n.includes("walk"))) {
		return bytes;
	}
	const hips = findNodeIndex(json, "Hips");
	if (hips < 0) return bytes;
	const times = new Float32Array([0, 1, 2]);
	const trans = new Float32Array([0, 0, 0, 0, 0.012, 0, 0, 0, 0]);
	const tRaw = writeF32(times);
	const xRaw = writeF32(trans);
	const working = alignBin(bin);
	let extra = concatBin(tRaw, xRaw);
	json.bufferViews = json.bufferViews ?? [];
	json.accessors = json.accessors ?? [];
	const tView = json.bufferViews.length;
	json.bufferViews.push({
		buffer: 0,
		byteOffset: working.length,
		byteLength: tRaw.length,
	});
	const xView = json.bufferViews.length;
	json.bufferViews.push({
		buffer: 0,
		byteOffset: working.length + tRaw.length,
		byteLength: xRaw.length,
	});
	const tAcc = json.accessors.length;
	json.accessors.push({
		bufferView: tView,
		componentType: 5126,
		count: 3,
		type: "SCALAR",
		max: [2],
		min: [0],
	});
	const xAcc = json.accessors.length;
	json.accessors.push({
		bufferView: xView,
		componentType: 5126,
		count: 3,
		type: "VEC3",
	});
	json.animations = json.animations ?? [];
	json.animations.push({
		name: "idle",
		samplers: [{ input: tAcc, output: xAcc, interpolation: "LINEAR" }],
		channels: [{ sampler: 0, target: { node: hips, path: "translation" } }],
	});
	json.buffers = json.buffers ?? [{ byteLength: working.length }];
	json.buffers[0].byteLength = working.length + extra.length;
	return serializeGlb(json, concatBin(working, extra));
}

/**
 * Mixamo bind leaves the hips at the origin, so a ground plane at y=0 cuts
 * the waist. Lift scene roots so the rest-pose mesh sits on y=0. Joint-relative
 * clips (walk / sit) still work; the whole figure just stands on the floor.
 */
export function placeFeetOnGround(bytes) {
	try {
		const { json, bin } = parseGlb(bytes);
		if (!json.skins?.length) return bytes;
		const hit = firstPrimitive(json);
		if (!hit) return bytes;
		const pos = accessorFloats(json, bin, hit.prim.attributes.POSITION);
		let minY = Infinity;
		for (let i = 1; i < pos.length; i += 3) {
			if (pos[i] < minY) minY = pos[i];
		}
		if (!Number.isFinite(minY) || Math.abs(minY) < 0.01) return bytes;
		const dy = -minY;
		const scene = json.scenes?.[json.scene ?? 0];
		const roots = scene?.nodes;
		if (!roots?.length) return bytes;
		for (const ni of roots) {
			const node = json.nodes[ni];
			if (!node) continue;
			const t = node.translation ?? [0, 0, 0];
			node.translation = [t[0], t[1] + dy, t[2]];
		}
		return serializeGlb(json, bin);
	} catch {
		return bytes;
	}
}

/**
 * Tiny triangle GLB for tests. Optional Mixamo-named nodes + skin + morphs.
 */
export function buildTriangleGlb(opts = {}) {
	const positions = new Float32Array([
		-0.1, 0.02, 0, 0.1, 0.02, 0, 0, -0.02, 0,
	]);
	const indices = new Uint16Array([0, 1, 2]);
	const posRaw = writeF32(positions);
	const idxRaw = new Uint8Array(indices.buffer.slice(0));
	let bin = alignBin(concatBin(posRaw, idxRaw));
	const json = {
		asset: { version: "2.0" },
		buffers: [{ byteLength: 0 }],
		bufferViews: [
			{ buffer: 0, byteOffset: 0, byteLength: posRaw.length, target: 34962 },
			{ buffer: 0, byteOffset: posRaw.length, byteLength: idxRaw.length, target: 34963 },
		],
		accessors: [
			{
				bufferView: 0,
				componentType: 5126,
				count: 3,
				type: "VEC3",
				max: [0.1, 0.02, 0],
				min: [-0.1, -0.02, 0],
			},
			{ bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
		],
		meshes: [
			{
				primitives: [
					{
						attributes: { POSITION: 0 },
						indices: 1,
					},
				],
			},
		],
		nodes: [{ mesh: 0, name: "HeadMesh" }],
		scenes: [{ nodes: [0] }],
		scene: 0,
	};

	if (opts.withSkin) {
		const joints = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
		const weights = writeF32(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]));
		const ibm = writeF32(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
		const jOff = bin.length;
		bin = concatBin(bin, joints);
		const wOff = bin.length;
		bin = concatBin(bin, weights);
		const ibmOff = bin.length;
		bin = concatBin(bin, ibm);
		json.bufferViews.push(
			{ buffer: 0, byteOffset: jOff, byteLength: joints.length },
			{ buffer: 0, byteOffset: wOff, byteLength: weights.length },
			{ buffer: 0, byteOffset: ibmOff, byteLength: ibm.length },
		);
		const jAcc = json.accessors.length;
		json.accessors.push({
			bufferView: json.bufferViews.length - 3,
			componentType: 5121,
			count: 3,
			type: "VEC4",
		});
		const wAcc = json.accessors.length;
		json.accessors.push({
			bufferView: json.bufferViews.length - 2,
			componentType: 5126,
			count: 3,
			type: "VEC4",
		});
		const ibmAcc = json.accessors.length;
		json.accessors.push({
			bufferView: json.bufferViews.length - 1,
			componentType: 5126,
			count: 1,
			type: "MAT4",
		});
		json.meshes[0].primitives[0].attributes.JOINTS_0 = jAcc;
		json.meshes[0].primitives[0].attributes.WEIGHTS_0 = wAcc;
		const boneNames = opts.bones ?? ["Hips", "Spine", "Head", "LeftArm", "RightArm"];
		json.nodes = [];
		const boneIdx = [];
		for (const name of boneNames) {
			boneIdx.push(json.nodes.length);
			json.nodes.push({ name, translation: [0, 0, 0] });
		}
		const meshNode = json.nodes.length;
		json.nodes.push({ mesh: 0, name: "HeadMesh", skin: 0 });
		json.skins = [{ joints: boneIdx, inverseBindMatrices: ibmAcc }];
		json.scenes = [{ nodes: [meshNode, ...boneIdx] }];
	}

	json.buffers[0].byteLength = bin.length;
	let bytes = serializeGlb(json, bin);
	if (opts.withMorphs) {
		const baked = bakeVisemeMorphs(bytes, {
			lipIndices: [0, 1, 2],
			upperIndices: [0, 1],
			lowerIndices: [2],
			jawIndices: [2],
			mouthCorners: [0, 1],
			leftEyeUpper: [0],
			leftEyeLower: [0],
			rightEyeUpper: [1],
			rightEyeLower: [1],
			leftBrow: [0],
			rightBrow: [1],
			innerBrow: [0, 1],
			cheekIndices: [0, 1],
			missFace: false,
		});
		bytes = baked.bytes;
	}
	if (opts.idle) {
		bytes = ensureIdleClip(bytes);
	}
	return bytes;
}

export function primitiveHasSkin(bytes) {
	const { json } = parseGlb(bytes);
	const found = firstPrimitive(json);
	if (!found) return false;
	return (
		found.prim.attributes.JOINTS_0 != null && found.prim.attributes.WEIGHTS_0 != null
	);
}
