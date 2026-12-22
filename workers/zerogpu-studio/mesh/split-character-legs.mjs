/**
 * TRELLIS (and similar photo-to-3D) welds a standing figure's calves into one
 * sheet. Distance-weight skinning then stretches that webbing when the legs
 * swing. Avatars only: clip a sagittal gap through the lower body, cap the
 * inner cut, leave the pelvis/torso connected.
 */

import { MOUTH_MIN_Y_FRAC, parseGlb, serializeGlb } from "./viseme-morphs.mjs";

/** Cut below this fraction of AABB height (hips sit ~0.42). */
export const LEG_HIP_FRAC = 0.41;
/** Half-width of the air gap as a fraction of AABB width. Tight — inner walls add the rest. */
export const LEG_GAP_FRAC = 0.008;
/** Full-figure test: taller than wide (busts skip the split). */
export const LEG_TALL_ASPECT = 1.35;

/**
 * Map a photo face box (MediaPipe, 0..1, y=0 at the top) onto the mesh AABB.
 * That is the opening the hair helmet must not cover, and the UV island.
 * @param {{ minX: number, maxX: number, minY: number, maxY: number }} box
 * @param {{ u0: number, v0: number, u1: number, v1: number } | null | undefined} crop
 * @returns {{ minX: number, maxX: number, minY: number, maxY: number } | null}
 */
export function faceBoxFromPhotoCrop(box, crop) {
	if (!crop || !(crop.u1 > crop.u0) || !(crop.v1 > crop.v0)) return null;
	const spanX = Math.max(box.maxX - box.minX, 1e-6);
	const spanY = Math.max(box.maxY - box.minY, 1e-6);
	return {
		minX: box.minX + crop.u0 * spanX,
		maxX: box.minX + crop.u1 * spanX,
		minY: box.maxY - crop.v1 * spanY,
		maxY: box.maxY - crop.v0 * spanY,
	};
}

function pad4(n) {
	return (4 - (n % 4)) % 4;
}

function concatBin(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function alignBin(bin) {
	const p = pad4(bin.length);
	return p ? concatBin(bin, new Uint8Array(p)) : bin;
}

function writeF32(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setFloat32(i * 4, arr[i], true);
	return out;
}

function writeU16(arr) {
	const out = new Uint8Array(arr.length * 2);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setUint16(i * 2, arr[i], true);
	return out;
}

function writeU32(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setUint32(i * 4, arr[i], true);
	return out;
}

function accessorOffset(json, accessorIndex) {
	const acc = json.accessors[accessorIndex];
	const view = json.bufferViews[acc.bufferView];
	return {
		acc,
		offset: (view.byteOffset ?? 0) + (acc.byteOffset ?? 0),
	};
}

function readF32(bin, byteOffset, count) {
	const view = new DataView(bin.buffer, bin.byteOffset + byteOffset, count * 4);
	const out = new Float32Array(count);
	for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
	return out;
}

function readPositions(json, bin, accessorIndex) {
	const { acc, offset } = accessorOffset(json, accessorIndex);
	return readF32(bin, offset, acc.count * 3);
}

function readVec2(json, bin, accessorIndex) {
	if (accessorIndex == null) return null;
	const { acc, offset } = accessorOffset(json, accessorIndex);
	if (acc.componentType !== 5126 || acc.type !== "VEC2") return null;
	return readF32(bin, offset, acc.count * 2);
}

function readVec3(json, bin, accessorIndex) {
	if (accessorIndex == null) return null;
	const { acc, offset } = accessorOffset(json, accessorIndex);
	if (acc.componentType !== 5126 || acc.type !== "VEC3") return null;
	return readF32(bin, offset, acc.count * 3);
}

export function readIndices(json, bin, accessorIndex, vertCount) {
	if (accessorIndex == null) {
		const out = new Uint32Array(vertCount);
		for (let i = 0; i < vertCount; i++) out[i] = i;
		return out;
	}
	const { acc, offset } = accessorOffset(json, accessorIndex);
	const out = new Uint32Array(acc.count);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset);
	const cs = acc.componentType;
	for (let i = 0; i < acc.count; i++) {
		out[i] =
			cs === 5121
				? dv.getUint8(i)
				: cs === 5123
					? dv.getUint16(i * 2, true)
					: dv.getUint32(i * 4, true);
	}
	return out;
}

function vertAt(positions, normals, uvs, i) {
	const v = {
		x: positions[i * 3],
		y: positions[i * 3 + 1],
		z: positions[i * 3 + 2],
	};
	if (normals) {
		v.nx = normals[i * 3];
		v.ny = normals[i * 3 + 1];
		v.nz = normals[i * 3 + 2];
	}
	if (uvs) {
		v.u = uvs[i * 2];
		v.v = uvs[i * 2 + 1];
	}
	return v;
}

function lerpVert(a, b, t) {
	const v = {
		x: a.x + (b.x - a.x) * t,
		y: a.y + (b.y - a.y) * t,
		z: a.z + (b.z - a.z) * t,
	};
	if (a.nx != null && b.nx != null) {
		v.nx = a.nx + (b.nx - a.nx) * t;
		v.ny = a.ny + (b.ny - a.ny) * t;
		v.nz = a.nz + (b.nz - a.nz) * t;
	}
	if (a.u != null && b.u != null) {
		v.u = a.u + (b.u - a.u) * t;
		v.v = a.v + (b.v - a.v) * t;
	}
	return v;
}

function intersectX(a, b, planeX) {
	const dx = b.x - a.x;
	const t = Math.abs(dx) < 1e-12 ? 0 : (planeX - a.x) / dx;
	return lerpVert(a, b, Math.min(1, Math.max(0, t)));
}

function clipKeep(poly, planeX, keepLeft) {
	const eps = 1e-8;
	const inside = (p) => (keepLeft ? p.x <= planeX + eps : p.x >= planeX - eps);
	const out = [];
	const n = poly.length;
	for (let i = 0; i < n; i++) {
		const s = poly[i];
		const e = poly[(i + 1) % n];
		const sIn = inside(s);
		const eIn = inside(e);
		if (eIn) {
			if (!sIn) out.push(intersectX(s, e, planeX));
			out.push(e);
		} else if (sIn) {
			out.push(intersectX(s, e, planeX));
		}
	}
	return out;
}

function triArea2(a, b, c) {
	const abx = b.x - a.x;
	const aby = b.y - a.y;
	const abz = b.z - a.z;
	const acx = c.x - a.x;
	const acy = c.y - a.y;
	const acz = c.z - a.z;
	const nx = aby * acz - abz * acy;
	const ny = abz * acx - abx * acz;
	const nz = abx * acy - aby * acx;
	return { nx, ny, nz, mag: nx * nx + ny * ny + nz * nz };
}

function fan(poly, out) {
	for (let i = 1; i + 1 < poly.length; i++) {
		const a = poly[0];
		const b = poly[i];
		const c = poly[i + 1];
		if (triArea2(a, b, c).mag < 1e-18) continue;
		out.push([a, b, c]);
	}
}

function aabbOf(positions) {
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

function weldKey(v) {
	const uv =
		v.u != null ? `|${Number(v.u).toFixed(5)}|${Number(v.v).toFixed(5)}` : "";
	return `${v.x.toFixed(5)}|${v.y.toFixed(5)}|${v.z.toFixed(5)}${uv}`;
}

function weldKeyXyz(v) {
	return `${v.x.toFixed(5)}|${v.y.toFixed(5)}|${v.z.toFixed(5)}`;
}

function weldTris(tris, hasNrm, hasUv) {
	const map = new Map();
	const verts = [];
	const faces = [];
	const push = (v) => {
		const k = weldKey(v);
		let i = map.get(k);
		if (i == null) {
			i = verts.length;
			map.set(k, i);
			verts.push({ ...v });
		}
		return i;
	};
	for (const [a, b, c] of tris) {
		const ia = push(a);
		const ib = push(b);
		const ic = push(c);
		if (ia !== ib && ib !== ic && ic !== ia) faces.push([ia, ib, ic]);
	}
	return { verts, faces, hasNrm, hasUv };
}

function smoothNormalsByPosition(verts) {
	const groups = new Map();
	for (let i = 0; i < verts.length; i++) {
		const v = verts[i];
		const k = `${v.x.toFixed(5)}|${v.y.toFixed(5)}|${v.z.toFixed(5)}`;
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(i);
	}
	for (const idxs of groups.values()) {
		let nx = 0;
		let ny = 0;
		let nz = 0;
		for (const i of idxs) {
			nx += verts[i].nx ?? 0;
			ny += verts[i].ny ?? 0;
			nz += verts[i].nz ?? 1;
		}
		const mag = Math.hypot(nx, ny, nz) || 1;
		nx /= mag;
		ny /= mag;
		nz /= mag;
		for (const i of idxs) {
			verts[i].nx = nx;
			verts[i].ny = ny;
			verts[i].nz = nz;
		}
	}
}

function boundaryLoops(faces) {
	const directed = [];
	const seen = new Set();
	for (const [a, b, c] of faces) {
		for (const [i, j] of [
			[a, b],
			[b, c],
			[c, a],
		]) {
			seen.add(`${i},${j}`);
			directed.push([i, j]);
		}
	}
	const adj = new Map();
	for (const [i, j] of directed) {
		if (seen.has(`${j},${i}`)) continue;
		if (!adj.has(i)) adj.set(i, []);
		adj.get(i).push(j);
	}
	const used = new Set();
	const loops = [];
	for (const [start, outs] of adj) {
		for (const first of outs) {
			const seed = `${start},${first}`;
			if (used.has(seed)) continue;
			const loop = [start];
			used.add(seed);
			let cur = start;
			let nxt = first;
			let guard = 0;
			while (nxt !== start && guard++ < 200000) {
				loop.push(nxt);
				const nextOut = (adj.get(nxt) ?? []).find((o) => !used.has(`${nxt},${o}`));
				if (nextOut == null) break;
				used.add(`${nxt},${nextOut}`);
				cur = nxt;
				nxt = nextOut;
				void cur;
			}
			if (nxt === start && loop.length >= 3) loops.push(loop);
		}
	}
	return loops;
}

function fillLoop(verts, faces, loop, _meshCenter, opts = {}) {
	let sx = 0;
	let sy = 0;
	let sz = 0;
	let su = 0;
	let sv = 0;
	let snx = 0;
	let sny = 0;
	let snz = 0;
	let hasUv = false;
	let hasNrm = false;
	for (const i of loop) {
		const v = verts[i];
		sx += v.x;
		sy += v.y;
		sz += v.z;
		if (v.u != null) {
			su += v.u;
			sv += v.v;
			hasUv = true;
		}
		if (v.nx != null) {
			snx += v.nx;
			sny += v.ny;
			snz += v.nz;
			hasNrm = true;
		}
	}
	const n = loop.length;
	const sentinel = Boolean(opts.sentinelUv);
	const c = { x: sx / n, y: sy / n, z: sz / n };
	if (hasUv) {
		c.u = sentinel ? 10 : su / n;
		c.v = sentinel ? 10 : sv / n;
	} else if (sentinel) {
		c.u = 10;
		c.v = 10;
	}
	if (hasNrm) {
		const mag = Math.hypot(snx, sny, snz) || 1;
		c.nx = snx / mag;
		c.ny = sny / mag;
		c.nz = snz / mag;
	}
	const ring = [];
	for (const i of loop) {
		const src = verts[i];
		ring.push(verts.length);
		verts.push({
			x: src.x,
			y: src.y,
			z: src.z,
			u: sentinel ? 10 : src.u,
			v: sentinel ? 10 : src.v,
			nx: src.nx,
			ny: src.ny,
			nz: src.nz,
		});
	}
	const ci = verts.length;
	verts.push({
		x: c.x,
		y: c.y,
		z: c.z,
		u: sentinel ? 10 : c.u,
		v: sentinel ? 10 : c.v,
		nx: c.nx,
		ny: c.ny,
		nz: c.nz,
	});
	if (n >= 32) {
		const mid = [];
		for (let i = 0; i < n; i++) {
			const a = verts[ring[i]];
			mid.push(verts.length);
			verts.push({
				x: a.x * 0.55 + c.x * 0.45,
				y: a.y * 0.55 + c.y * 0.45,
				z: a.z * 0.55 + c.z * 0.45,
				u: sentinel ? 10 : hasUv ? a.u * 0.55 + c.u * 0.45 : undefined,
				v: sentinel ? 10 : hasUv ? a.v * 0.55 + c.v * 0.45 : undefined,
				nx: c.nx,
				ny: c.ny,
				nz: c.nz,
			});
		}
		for (let i = 0; i < n; i++) {
			const j = (i + 1) % n;
			faces.push([ring[j], ring[i], mid[i]]);
			faces.push([ring[j], mid[i], mid[j]]);
			faces.push([mid[j], mid[i], ci]);
		}
		return;
	}
	for (let i = 0; i < n; i++) {
		faces.push([ring[(i + 1) % n], ring[i], ci]);
	}
}

function loopRadius(verts, loop) {
	let cx = 0;
	let cy = 0;
	let cz = 0;
	for (const i of loop) {
		cx += verts[i].x;
		cy += verts[i].y;
		cz += verts[i].z;
	}
	const n = loop.length;
	cx /= n;
	cy /= n;
	cz /= n;
	let r = 0;
	for (const i of loop) {
		const d = Math.hypot(verts[i].x - cx, verts[i].y - cy, verts[i].z - cz);
		if (d > r) r = d;
	}
	return r;
}

/**
 * TRELLIS leaves dozens of puncture holes (hair, underarms, inner joints)
 * without being a watertight solid. Fill the small ones; leave the silhouette.
 */
function fillHolesInFaces(verts, faces, opts = {}) {
	const maxLoop = opts.maxLoop ?? 40;
	const maxRadius = opts.maxRadius ?? Infinity;
	const fillAll = Boolean(opts.fillAll);
	const skipLoop = opts.skipLoop;
	if (!faces.length) return 0;
	const used = new Set();
	for (const [a, b, c] of faces) {
		used.add(a);
		used.add(b);
		used.add(c);
	}
	const weldOf = new Map();
	const weldToOrig = [];
	const map = new Map();
	for (const i of used) {
		const k = weldKeyXyz(verts[i]);
		let w = map.get(k);
		if (w == null) {
			w = weldToOrig.length;
			map.set(k, w);
			weldToOrig.push(i);
		}
		weldOf.set(i, w);
	}
	const wfaces = faces
		.map(([a, b, c]) => [weldOf.get(a), weldOf.get(b), weldOf.get(c)])
		.filter(([a, b, c]) => a !== b && b !== c && c !== a);
	const loops = boundaryLoops(wfaces);
	if (!loops.length) return 0;
	let cx = 0;
	let cy = 0;
	let cz = 0;
	let vn = 0;
	for (const i of used) {
		cx += verts[i].x;
		cy += verts[i].y;
		cz += verts[i].z;
		vn += 1;
	}
	const meshCenter = vn
		? { x: cx / vn, y: cy / vn, z: cz / vn }
		: { x: 0, y: 0, z: 0 };
	const largest = Math.max(...loops.map((l) => l.length));
	let filled = 0;
	for (const loop of loops) {
		if (loop.length < 3 || loop.length > maxLoop) continue;
		if (!fillAll && loop.length > 12 && loop.length >= largest) continue;
		const orig = loop.map((w) => weldToOrig[w]);
		if (loopRadius(verts, orig) > maxRadius) continue;
		if (typeof skipLoop === "function" && skipLoop(orig, verts)) continue;
		fillLoop(verts, faces, orig, meshCenter, { sentinelUv: Boolean(opts.sentinelUv) });
		filled += 1;
	}
	return filled;
}

function isMouthLoop(loop, verts, box) {
	const spanY = box.maxY - box.minY;
	const spanX = box.maxX - box.minX;
	const spanZ = box.maxZ - box.minZ;
	let cx = 0;
	let cy = 0;
	let cz = 0;
	for (const i of loop) {
		cx += verts[i].x;
		cy += verts[i].y;
		cz += verts[i].z;
	}
	const n = loop.length;
	cx /= n;
	cy /= n;
	cz /= n;
	const head = cy > box.minY + MOUTH_MIN_Y_FRAC * spanY;
	const front = cz > box.minZ + 0.48 * spanZ;
	const mid = Math.abs(cx - (box.minX + box.maxX) * 0.5) < 0.14 * spanX;
	const mouthSized = loopRadius(verts, loop) < 0.09 * spanY;
	return head && front && mid && mouthSized;
}

function fillHolesOnMesh(positions, normals, uvs, indices, spanY, opts = {}) {
	const maxLoop = opts.maxLoop ?? 40;
	const maxRadius = opts.maxRadius ?? Math.max(spanY * 0.15, 1e-4);
	const n = positions.length / 3;
	const verts = [];
	for (let i = 0; i < n; i++) verts.push(vertAt(positions, normals, uvs, i));
	const faces = [];
	const triCount = Math.floor(indices.length / 3);
	for (let t = 0; t < triCount; t++) {
		const a = indices[t * 3];
		const b = indices[t * 3 + 1];
		const c = indices[t * 3 + 2];
		if (a === b || b === c || c === a) continue;
		faces.push([a, b, c]);
	}
	const filled = fillHolesInFaces(verts, faces, { maxLoop, maxRadius, fillAll: false });
	return {
		changed: filled > 0,
		filled,
		verts,
		faces,
		hasNrm: Boolean(normals),
		hasUv: Boolean(uvs),
	};
}

function collectCutVertGroups(faces, verts, midX, gap, hipY) {
	const leftPlane = midX - gap;
	const rightPlane = midX + gap;
	const slop = Math.max(gap * 0.75, 1e-5);
	const directed = [];
	const seen = new Set();
	for (const [a, b, c] of faces) {
		for (const [i, j] of [
			[a, b],
			[b, c],
			[c, a],
		]) {
			seen.add(`${i},${j}`);
			directed.push([i, j]);
		}
	}
	const left = new Set();
	const right = new Set();
	for (const [i, j] of directed) {
		if (seen.has(`${j},${i}`)) continue;
		for (const idx of [i, j]) {
			const v = verts[idx];
			if (v.y >= hipY) continue;
			if (Math.abs(v.x - leftPlane) < slop) left.add(idx);
			if (Math.abs(v.x - rightPlane) < slop) right.add(idx);
		}
	}
	return [left, right].map((set) => [...set]).filter((g) => g.length >= 6);
}

function capLoops(verts, faces, loops, midX) {
	for (const loop of loops) {
		let sx = 0;
		let sy = 0;
		let sz = 0;
		let su = 0;
		let sv = 0;
		let snx = 0;
		let sny = 0;
		let snz = 0;
		let hasUv = false;
		let hasNrm = false;
		for (const i of loop) {
			const v = verts[i];
			sx += v.x;
			sy += v.y;
			sz += v.z;
			if (v.u != null) {
				su += v.u;
				sv += v.v;
				hasUv = true;
			}
			if (v.nx != null) {
				snx += v.nx;
				sny += v.ny;
				snz += v.nz;
				hasNrm = true;
			}
		}
		const n = loop.length;
		const c = {
			x: sx / n,
			y: sy / n,
			z: sz / n,
		};
		if (hasUv) {
			c.u = su / n;
			c.v = sv / n;
		}
		if (hasNrm) {
			c.nx = snx / n;
			c.ny = sny / n;
			c.nz = snz / n;
		}
		c.u = 10;
		c.v = 10;
		c.x = c.x < midX ? Math.min(c.x, midX) : Math.max(c.x, midX);
		const ci = verts.length;
		verts.push(c);
		const wantNx = c.x < midX ? 1 : -1;
		let nxSum = 0;
		const trial = [];
		for (let i = 0; i < n; i++) {
			const a = loop[i];
			const b = loop[(i + 1) % n];
			const area = triArea2(verts[a], verts[b], c);
			nxSum += area.nx;
			trial.push([a, b, ci]);
		}
		const flip = Math.sign(nxSum) !== 0 && Math.sign(nxSum) !== wantNx;
		for (const [a, b, k] of trial) {
			faces.push(flip ? [a, k, b] : [a, b, k]);
		}
	}
}

/** Loft a rounded inner-thigh / inner-calf wall so the split is not a laser plane. */
function buildInnerLimbWalls(verts, faces, loops, midX, gap) {
	let built = 0;
	for (const loop of loops) {
		if (loop.length < 6) {
			capLoops(verts, faces, [loop], midX);
			continue;
		}
		let minY = Infinity;
		let maxY = -Infinity;
		let sx = 0;
		for (const i of loop) {
			const v = verts[i];
			sx += v.x;
			if (v.y < minY) minY = v.y;
			if (v.y > maxY) maxY = v.y;
		}
		const side = sx / loop.length < midX ? -1 : 1;
		const planeX = midX + side * gap;
		const spanY = maxY - minY;
		if (spanY < gap * 2) {
			capLoops(verts, faces, [loop], midX);
			continue;
		}
		const slices = Math.min(32, Math.max(10, Math.round(loop.length / 5)));
		const arc = 8;
		const buckets = Array.from({ length: slices + 1 }, () => []);
		for (const i of loop) {
			const s = Math.round(((verts[i].y - minY) / spanY) * slices);
			buckets[Math.max(0, Math.min(slices, s))].push(i);
		}
		const rings = [];
		for (let s = 0; s <= slices; s++) {
			const y0 = minY + (s / slices) * spanY;
			const band = buckets[s].length >= 2 ? buckets[s] : null;
			if (!band) continue;
			let minZ = Infinity;
			let maxZ = -Infinity;
			for (const i of band) {
				const z = verts[i].z;
				if (z < minZ) minZ = z;
				if (z > maxZ) maxZ = z;
			}
			const depth = Math.max(maxZ - minZ, gap * 8);
			const rad = Math.max(depth * 0.42, gap * 8);
			const ring = [];
			for (let k = 0; k <= arc; k++) {
				const t = k / arc;
				const z = minZ + t * (maxZ - minZ) + (t > 0.8 ? ((t - 0.8) / 0.2) * depth * 0.05 : 0);
				const intoLimb = rad * Math.sin(Math.PI * t);
				const cover = gap * 0.92 * t * t;
				const x = planeX + side * intoLimb - side * cover;
				let nearest = band[0];
				let nearestD = Infinity;
				const preferFront = t > 0.65;
				for (const i of band) {
					const d = preferFront
						? Math.abs(verts[i].z - maxZ)
						: Math.abs(verts[i].z - (minZ + t * (maxZ - minZ)));
					if (d < nearestD) {
						nearestD = d;
						nearest = i;
					}
				}
				const src = verts[nearest];
				const p = {
					x,
					y: y0,
					z,
					nx: -side * (1 - t * 0.65),
					ny: 0,
					nz: 0.15 + t * t * 0.85,
					u: 10,
					v: 10,
				};
				if (src.nx != null) {
					p.ny = src.ny * 0.2;
				}
				ring.push(verts.length);
				verts.push(p);
			}
			const wantNx = side < 0 ? 1 : -1;
			const orig = band.slice().sort((i, j) => verts[i].z - verts[j].z);
			const nearestRing = (z) => {
				let best = ring[0];
				let bestD = Infinity;
				for (const ri of ring) {
					const d = Math.abs(verts[ri].z - z);
					if (d < bestD) {
						bestD = d;
						best = ri;
					}
				}
				return best;
			};
			for (let k = 0; k + 1 < orig.length; k++) {
				const a0 = orig[k];
				const a1 = orig[k + 1];
				const r0 = nearestRing(verts[a0].z);
				const r1 = nearestRing(verts[a1].z);
				if (r0 === r1) {
					const area = triArea2(verts[a0], verts[a1], verts[r0]);
					const flip = Math.sign(area.nx) !== 0 && Math.sign(area.nx) !== wantNx;
					faces.push(flip ? [a0, r0, a1] : [a0, a1, r0]);
					continue;
				}
				const area = triArea2(verts[a0], verts[a1], verts[r1]);
				const flip = Math.sign(area.nx) !== 0 && Math.sign(area.nx) !== wantNx;
				if (flip) {
					faces.push([a0, r1, a1]);
					faces.push([a0, r0, r1]);
				} else {
					faces.push([a0, a1, r1]);
					faces.push([a0, r1, r0]);
				}
			}
			rings.push(ring);
		}
		if (rings.length < 2) {
			capLoops(verts, faces, [loop], midX);
			continue;
		}
		const wantNx = side < 0 ? 1 : -1;
		for (let s = 0; s + 1 < rings.length; s++) {
			const a = rings[s];
			const b = rings[s + 1];
			const n = Math.min(a.length, b.length);
			for (let k = 0; k + 1 < n; k++) {
				const area = triArea2(verts[a[k]], verts[a[k + 1]], verts[b[k + 1]]);
				const flip = Math.sign(area.nx) !== 0 && Math.sign(area.nx) !== wantNx;
				if (flip) {
					faces.push([a[k], b[k + 1], a[k + 1]]);
					faces.push([a[k], b[k], b[k + 1]]);
				} else {
					faces.push([a[k], a[k + 1], b[k + 1]]);
					faces.push([a[k], b[k + 1], b[k]]);
				}
			}
		}
		built += 1;
	}
	return built;
}

function stripPlanarStubs(verts, faces, midX, gap, hipY) {
	const leftPlane = midX - gap;
	const rightPlane = midX + gap;
	const slop = gap * 1.25;
	let w = 0;
	for (let i = 0; i < faces.length; i++) {
		const f = faces[i];
		const y = (verts[f[0]].y + verts[f[1]].y + verts[f[2]].y) / 3;
		if (y >= hipY) {
			faces[w++] = f;
			continue;
		}
		const ax = verts[f[0]].x;
		const bx = verts[f[1]].x;
		const cx = verts[f[2]].x;
		const span = Math.max(ax, bx, cx) - Math.min(ax, bx, cx);
		const nearL =
			Math.abs(ax - leftPlane) < slop &&
			Math.abs(bx - leftPlane) < slop &&
			Math.abs(cx - leftPlane) < slop;
		const nearR =
			Math.abs(ax - rightPlane) < slop &&
			Math.abs(bx - rightPlane) < slop &&
			Math.abs(cx - rightPlane) < slop;
		if ((nearL || nearR) && span < gap * 2.2) continue;
		faces[w++] = f;
	}
	faces.length = w;
}

function splitPrimitive(positions, normals, uvs, indices, box, gap, hipY) {
	const midX = (box.minX + box.maxX) * 0.5;
	const leftPlane = midX - gap;
	const rightPlane = midX + gap;
	const tris = [];
	let clipped = 0;
	const triCount = Math.floor(indices.length / 3);
	for (let t = 0; t < triCount; t++) {
		const ia = indices[t * 3];
		const ib = indices[t * 3 + 1];
		const ic = indices[t * 3 + 2];
		const a = vertAt(positions, normals, uvs, ia);
		const b = vertAt(positions, normals, uvs, ib);
		const c = vertAt(positions, normals, uvs, ic);
		const cy = (a.y + b.y + c.y) / 3;
		const minX = Math.min(a.x, b.x, c.x);
		const maxX = Math.max(a.x, b.x, c.x);
		const inLegs = cy < hipY;
		const hitsSlab = inLegs && minX < rightPlane && maxX > leftPlane;
		if (!hitsSlab) {
			tris.push([a, b, c]);
			continue;
		}
		clipped += 1;
		const left = clipKeep([a, b, c], leftPlane, true);
		const right = clipKeep([a, b, c], rightPlane, false);
		if (left.length >= 3) fan(left, tris);
		if (right.length >= 3) fan(right, tris);
	}
	if (clipped < 1) {
		return { changed: false, clipped };
	}
	const welded = weldTris(tris, Boolean(normals), Boolean(uvs));
	const loops = collectCutVertGroups(welded.faces, welded.verts, midX, gap, hipY);
	const innerWalls = buildInnerLimbWalls(welded.verts, welded.faces, loops, midX, gap);
	stripPlanarStubs(welded.verts, welded.faces, midX, gap, hipY);
	smoothNormalsByPosition(welded.verts);
	return { changed: true, clipped, capped: loops.length, innerWalls, ...welded };
}

function posMinMax(verts) {
	let minX = Infinity;
	let minY = Infinity;
	let minZ = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let maxZ = -Infinity;
	for (const v of verts) {
		if (v.x < minX) minX = v.x;
		if (v.y < minY) minY = v.y;
		if (v.z < minZ) minZ = v.z;
		if (v.x > maxX) maxX = v.x;
		if (v.y > maxY) maxY = v.y;
		if (v.z > maxZ) maxZ = v.z;
	}
	return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function pushView(json, workingLen, extraLen, byteLength, extra = {}) {
	const idx = json.bufferViews.length;
	json.bufferViews.push({
		buffer: 0,
		byteOffset: workingLen + extraLen,
		byteLength,
		...extra,
	});
	return idx;
}

function pushAcc(json, bufferView, componentType, count, type, extra = {}) {
	const idx = json.accessors.length;
	json.accessors.push({ bufferView, componentType, count, type, ...extra });
	return idx;
}

function writePrimitive(json, working, extra, prim, result) {
	const { verts, faces, hasNrm, hasUv } = result;
	const pos = new Float32Array(verts.length * 3);
	const nrm = hasNrm ? new Float32Array(verts.length * 3) : null;
	const uv = hasUv ? new Float32Array(verts.length * 2) : null;
	for (let i = 0; i < verts.length; i++) {
		const v = verts[i];
		pos[i * 3] = v.x;
		pos[i * 3 + 1] = v.y;
		pos[i * 3 + 2] = v.z;
		if (nrm) {
			nrm[i * 3] = v.nx ?? 0;
			nrm[i * 3 + 1] = v.ny ?? 0;
			nrm[i * 3 + 2] = v.nz ?? 1;
		}
		if (uv) {
			uv[i * 2] = v.u ?? 0;
			uv[i * 2 + 1] = v.v ?? 0;
		}
	}
	const idx = new Uint32Array(faces.length * 3);
	for (let i = 0; i < faces.length; i++) {
		idx[i * 3] = faces[i][0];
		idx[i * 3 + 1] = faces[i][1];
		idx[i * 3 + 2] = faces[i][2];
	}
	const bounds = posMinMax(verts);
	const posRaw = writeF32(pos);
	const posView = pushView(json, working.length, extra.length, posRaw.length, {
		target: 34962,
	});
	extra = concatBin(extra, posRaw);
	extra = alignBin(extra);
	const attributes = {
		POSITION: pushAcc(json, posView, 5126, verts.length, "VEC3", bounds),
	};
	if (nrm) {
		const raw = writeF32(nrm);
		const view = pushView(json, working.length, extra.length, raw.length, {
			target: 34962,
		});
		extra = concatBin(extra, raw);
		extra = alignBin(extra);
		attributes.NORMAL = pushAcc(json, view, 5126, verts.length, "VEC3");
	}
	if (uv) {
		const raw = writeF32(uv);
		const view = pushView(json, working.length, extra.length, raw.length, {
			target: 34962,
		});
		extra = concatBin(extra, raw);
		extra = alignBin(extra);
		attributes.TEXCOORD_0 = pushAcc(json, view, 5126, verts.length, "VEC2");
	}
	prim.attributes = attributes;
	delete prim.targets;
	const use32 = verts.length > 65535;
	const idxRaw = use32 ? writeU32(idx) : writeU16(idx);
	const idxView = pushView(json, working.length, extra.length, idxRaw.length, {
		target: 34963,
	});
	extra = concatBin(extra, idxRaw);
	extra = alignBin(extra);
	prim.indices = pushAcc(
		json,
		idxView,
		use32 ? 5125 : 5123,
		idx.length,
		"SCALAR",
	);
	prim.mode = 4;
	return extra;
}

/**
 * Close puncture holes on a character GLB without making a watertight solid.
 *
 * @param {Uint8Array} bytes
 * @returns {{ bytes: Uint8Array, filled: number, reason?: string }}
 */
export function fillCharacterHoles(bytes, opts = {}) {
	try {
		const { json, bin } = parseGlb(bytes);
		const prims = [];
		for (const mesh of json.meshes ?? []) {
			for (const prim of mesh.primitives ?? []) {
				if (prim.attributes?.POSITION == null) continue;
				if (prim.mode != null && prim.mode !== 4) continue;
				prims.push(prim);
			}
		}
		if (!prims.length) return { bytes, filled: 0, reason: "no triangles" };
		let minY = Infinity;
		let maxY = -Infinity;
		const loaded = prims.map((prim) => {
			const positions = readPositions(json, bin, prim.attributes.POSITION);
			const box = aabbOf(positions);
			if (box.minY < minY) minY = box.minY;
			if (box.maxY > maxY) maxY = box.maxY;
			return { prim, positions };
		});
		const spanY = Math.max(maxY - minY, 1e-5);
		json.bufferViews = json.bufferViews ?? [];
		json.accessors = json.accessors ?? [];
		let working = alignBin(bin);
		let extra = new Uint8Array(0);
		let filledTotal = 0;
		let any = false;
		for (const { prim, positions } of loaded) {
			const normals = readVec3(json, bin, prim.attributes.NORMAL);
			const uvs = readVec2(json, bin, prim.attributes.TEXCOORD_0);
			const indices = readIndices(json, bin, prim.indices, positions.length / 3);
			const result = fillHolesOnMesh(positions, normals, uvs, indices, spanY, opts);
			filledTotal += result.filled ?? 0;
			if (!result.changed) continue;
			any = true;
			extra = writePrimitive(json, working, extra, prim, result);
		}
		if (!any) return { bytes, filled: filledTotal };
		json.buffers = json.buffers ?? [{ byteLength: 0 }];
		json.buffers[0].byteLength = working.length + extra.length;
		return {
			bytes: serializeGlb(json, concatBin(working, extra)),
			filled: filledTotal,
		};
	} catch (e) {
		return {
			bytes,
			filled: 0,
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}

function loadPrimMesh(json, bin, prim) {
	const positions = readPositions(json, bin, prim.attributes.POSITION);
	const normals = readVec3(json, bin, prim.attributes.NORMAL);
	const uvs = readVec2(json, bin, prim.attributes.TEXCOORD_0);
	const indices = readIndices(json, bin, prim.indices, positions.length / 3);
	const verts = [];
	for (let i = 0; i < positions.length / 3; i++) {
		verts.push(vertAt(positions, normals, uvs, i));
	}
	const faces = [];
	for (let t = 0; t < Math.floor(indices.length / 3); t++) {
		const a = indices[t * 3];
		const b = indices[t * 3 + 1];
		const c = indices[t * 3 + 2];
		if (a === b || b === c || c === a) continue;
		faces.push([a, b, c]);
	}
	return { positions, normals, uvs, indices, verts, faces };
}

function collectPrims(json) {
	const prims = [];
	for (const mesh of json.meshes ?? []) {
		for (const prim of mesh.primitives ?? []) {
			if (prim.attributes?.POSITION == null) continue;
			if (prim.mode != null && prim.mode !== 4) continue;
			prims.push(prim);
		}
	}
	return prims;
}

/**
 * Boundary-loop census after an xyz weld. Used to verify per-leg fill
 * and that the mouth opening is still a hole.
 *
 * @param {Uint8Array} bytes
 */
export function countOpenLoops(bytes) {
	try {
		const { json, bin } = parseGlb(bytes);
		const lengths = [];
		for (const prim of collectPrims(json)) {
			const { verts, faces } = loadPrimMesh(json, bin, prim);
			if (!faces.length) continue;
			const weldOf = new Map();
			const weldToOrig = [];
			const map = new Map();
			for (let i = 0; i < verts.length; i++) {
				const k = weldKeyXyz(verts[i]);
				let w = map.get(k);
				if (w == null) {
					w = weldToOrig.length;
					map.set(k, w);
					weldToOrig.push(i);
				}
				weldOf.set(i, w);
			}
			const wfaces = faces
				.map(([a, b, c]) => [weldOf.get(a), weldOf.get(b), weldOf.get(c)])
				.filter(([a, b, c]) => a !== b && b !== c && c !== a);
			for (const loop of boundaryLoops(wfaces)) lengths.push(loop.length);
		}
		lengths.sort((a, b) => b - a);
		return {
			total: lengths.length,
			small: lengths.filter((n) => n <= 40).length,
			lengths,
		};
	} catch (e) {
		return {
			total: 0,
			small: 0,
			lengths: [],
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}

/**
 * Object watertight is CuMesh fill_holes(0.4) on the whole mesh, then a
 * re-unwrap. Avatars cannot be one solid (legs must swing, mouth must open),
 * so after the sagittal split we fill every hole on each leg and on the body
 * except a mouth-sized opening on the front of the head. One primitive so
 * Mixamo still skins the whole figure.
 *
 * @param {Uint8Array} bytes
 * @returns {{ bytes: Uint8Array, sealed: boolean, filled?: number, filledLeft?: number, filledRight?: number, filledBody?: number, leftover?: number, reason?: string }}
 */
export function sealCharacterParts(bytes, opts = {}) {
	const hipFrac = opts.hipFrac ?? LEG_HIP_FRAC;
	try {
		const { json, bin } = parseGlb(bytes);
		const prims = collectPrims(json);
		if (!prims.length) return { bytes, sealed: false, reason: "no triangles" };

		let minX = Infinity;
		let minY = Infinity;
		let minZ = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxZ = -Infinity;
		const loaded = prims.map((prim) => {
			const mesh = loadPrimMesh(json, bin, prim);
			const box = aabbOf(mesh.positions);
			if (box.minX < minX) minX = box.minX;
			if (box.minY < minY) minY = box.minY;
			if (box.minZ < minZ) minZ = box.minZ;
			if (box.maxX > maxX) maxX = box.maxX;
			if (box.maxY > maxY) maxY = box.maxY;
			if (box.maxZ > maxZ) maxZ = box.maxZ;
			return { prim, ...mesh };
		});
		const spanX = maxX - minX;
		const spanY = maxY - minY;
		const spanZ = maxZ - minZ;
		if (spanY < 1e-5) return { bytes, sealed: false, reason: "flat" };
		const aspect = spanY / Math.max(spanX, spanZ, 1e-6);
		if (aspect < (opts.tallAspect ?? LEG_TALL_ASPECT)) {
			return { bytes, sealed: false, reason: "not a full figure" };
		}
		const box = { minX, minY, minZ, maxX, maxY, maxZ };
		const midX = (minX + maxX) * 0.5;
		const hipY = minY + hipFrac * spanY;
		const legOpts = {
			fillAll: true,
			maxLoop: opts.legMaxLoop ?? 400,
			maxRadius: spanY * (opts.legRadiusFrac ?? 0.55),
			sentinelUv: false,
		};
		const bodyOpts = {
			fillAll: true,
			maxLoop: opts.bodyMaxLoop ?? 240,
			maxRadius: spanY * (opts.bodyRadiusFrac ?? 0.55),
			skipLoop: (loop) => isMouthLoop(loop, loaded[0].verts, box),
			sentinelUv: false,
		};

		json.bufferViews = json.bufferViews ?? [];
		json.accessors = json.accessors ?? [];
		let working = alignBin(bin);
		let extra = new Uint8Array(0);
		let filledLeft = 0;
		let filledRight = 0;
		let filledBody = 0;
		let leftover = 0;
		let any = false;
		for (const item of loaded) {
			const { prim, verts, faces, normals, uvs } = item;
			bodyOpts.skipLoop = (loop) => isMouthLoop(loop, verts, box);
			const left = [];
			const right = [];
			const body = [];
			for (const face of faces) {
				const a = verts[face[0]];
				const b = verts[face[1]];
				const c = verts[face[2]];
				const cy = (a.y + b.y + c.y) / 3;
				const cx = (a.x + b.x + c.x) / 3;
				if (cy < hipY) {
					(cx < midX ? left : right).push(face);
				} else {
					body.push(face);
				}
			}
			filledLeft += fillHolesInFaces(verts, left, legOpts);
			filledRight += fillHolesInFaces(verts, right, legOpts);
			filledBody += fillHolesInFaces(verts, body, bodyOpts);
			const facesOut = left.concat(right, body);
			leftover += fillHolesInFaces(verts, facesOut, {
				maxLoop: 48,
				maxRadius: spanY * 0.12,
				skipLoop: (loop) => isMouthLoop(loop, verts, box),
				sentinelUv: false,
			});
			any = true;
			extra = writePrimitive(json, working, extra, prim, {
				verts,
				faces: facesOut,
				hasNrm: Boolean(normals),
				hasUv: Boolean(uvs),
			});
		}
		if (!any) return { bytes, sealed: false, reason: "empty" };
		json.buffers = json.buffers ?? [{ byteLength: 0 }];
		json.buffers[0].byteLength = working.length + extra.length;
		return {
			bytes: serializeGlb(json, concatBin(working, extra)),
			sealed: true,
			filledLeft,
			filledRight,
			filledBody,
			leftover,
			filled: filledLeft + filledRight + filledBody + leftover,
		};
	} catch (e) {
		return {
			bytes,
			sealed: false,
			filled: 0,
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ bytes: Uint8Array, split: boolean, clipped: number, innerWalls?: number, reason?: string }}
 */
export function splitCharacterLegs(bytes, opts = {}) {
	const hipFrac = opts.hipFrac ?? LEG_HIP_FRAC;
	const gapFrac = opts.gapFrac ?? LEG_GAP_FRAC;
	try {
		const { json, bin } = parseGlb(bytes);
		const prims = [];
		for (const mesh of json.meshes ?? []) {
			for (const prim of mesh.primitives ?? []) {
				if (prim.attributes?.POSITION == null) continue;
				if (prim.mode != null && prim.mode !== 4) continue;
				prims.push(prim);
			}
		}
		if (!prims.length) return { bytes, split: false, clipped: 0, reason: "no triangles" };

		let minX = Infinity;
		let minY = Infinity;
		let minZ = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxZ = -Infinity;
		const loaded = prims.map((prim) => {
			const positions = readPositions(json, bin, prim.attributes.POSITION);
			const box = aabbOf(positions);
			if (box.minX < minX) minX = box.minX;
			if (box.minY < minY) minY = box.minY;
			if (box.minZ < minZ) minZ = box.minZ;
			if (box.maxX > maxX) maxX = box.maxX;
			if (box.maxY > maxY) maxY = box.maxY;
			if (box.maxZ > maxZ) maxZ = box.maxZ;
			return { prim, positions };
		});
		const spanY = maxY - minY;
		const spanX = maxX - minX;
		const spanZ = maxZ - minZ;
		if (spanY < 1e-5) return { bytes, split: false, clipped: 0, reason: "flat" };
		const aspect = spanY / Math.max(spanX, spanZ, 1e-6);
		if (aspect < (opts.tallAspect ?? LEG_TALL_ASPECT)) {
			return { bytes, split: false, clipped: 0, reason: "not a full figure" };
		}
		const box = { minX, minY, minZ, maxX, maxY, maxZ };
		const gap = Math.max(spanX * gapFrac, 1e-5);
		const hipY = minY + hipFrac * spanY;

		json.bufferViews = json.bufferViews ?? [];
		json.accessors = json.accessors ?? [];
		let working = alignBin(bin);
		let extra = new Uint8Array(0);
		let clippedTotal = 0;
		let innerWallsTotal = 0;
		let any = false;
		for (const { prim, positions } of loaded) {
			const normals = readVec3(json, bin, prim.attributes.NORMAL);
			const uvs = readVec2(json, bin, prim.attributes.TEXCOORD_0);
			const indices = readIndices(
				json,
				bin,
				prim.indices,
				positions.length / 3,
			);
			const result = splitPrimitive(positions, normals, uvs, indices, box, gap, hipY);
			clippedTotal += result.clipped ?? 0;
			innerWallsTotal += result.innerWalls ?? 0;
			if (!result.changed) continue;
			any = true;
			extra = writePrimitive(json, working, extra, prim, result);
		}
		if (!any) {
			return { bytes, split: false, clipped: clippedTotal, reason: "no webbing" };
		}
		json.buffers = json.buffers ?? [{ byteLength: 0 }];
		json.buffers[0].byteLength = working.length + extra.length;
		return {
			bytes: serializeGlb(json, concatBin(working, extra)),
			split: true,
			clipped: clippedTotal,
			innerWalls: innerWallsTotal,
		};
	} catch (e) {
		return {
			bytes,
			split: false,
			clipped: 0,
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}

/** Test helper: triangles whose three verts do not share a side of midX. */
export function lowerBodyStraddleCount(bytes, hipFrac = LEG_HIP_FRAC) {
	const { json, bin } = parseGlb(bytes);
	let count = 0;
	for (const mesh of json.meshes ?? []) {
		for (const prim of mesh.primitives ?? []) {
			if (prim.attributes?.POSITION == null) continue;
			const positions = readPositions(json, bin, prim.attributes.POSITION);
			const box = aabbOf(positions);
			const midX = (box.minX + box.maxX) * 0.5;
			const hipY = box.minY + hipFrac * (box.maxY - box.minY);
			const indices = readIndices(
				json,
				bin,
				prim.indices,
				positions.length / 3,
			);
			for (let t = 0; t < indices.length; t += 3) {
				const ys = [0, 1, 2].map((k) => positions[indices[t + k] * 3 + 1]);
				if ((ys[0] + ys[1] + ys[2]) / 3 >= hipY) continue;
				const xs = [0, 1, 2].map((k) => positions[indices[t + k] * 3]);
				if (Math.min(...xs) < midX && Math.max(...xs) > midX) count += 1;
			}
		}
	}
	return count;
}

/** How far inner-limb verts recede from the clip plane (planar caps ≈ 0). */
export function innerLimbXSpread(bytes, hipFrac = LEG_HIP_FRAC) {
	const { json, bin } = parseGlb(bytes);
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	const meshes = [];
	for (const mesh of json.meshes ?? []) {
		for (const prim of mesh.primitives ?? []) {
			if (prim.attributes?.POSITION == null) continue;
			const positions = readPositions(json, bin, prim.attributes.POSITION);
			meshes.push(positions);
			for (let i = 0; i < positions.length; i += 3) {
				if (positions[i] < minX) minX = positions[i];
				if (positions[i] > maxX) maxX = positions[i];
				if (positions[i + 1] < minY) minY = positions[i + 1];
				if (positions[i + 1] > maxY) maxY = positions[i + 1];
			}
		}
	}
	const midX = (minX + maxX) * 0.5;
	const hipY = minY + hipFrac * (maxY - minY);
	const gap = Math.max((maxX - minX) * LEG_GAP_FRAC, 1e-5);
	let leftMin = Infinity;
	let leftMax = -Infinity;
	let rightMin = Infinity;
	let rightMax = -Infinity;
	for (const positions of meshes) {
		for (let i = 0; i < positions.length; i += 3) {
			const x = positions[i];
			const y = positions[i + 1];
			if (y >= hipY) continue;
			if (x < midX) {
				if (x < leftMin) leftMin = x;
				if (x > leftMax) leftMax = x;
			} else {
				if (x < rightMin) rightMin = x;
				if (x > rightMax) rightMax = x;
			}
		}
	}
	return {
		left: Number.isFinite(leftMin) ? leftMax - leftMin : 0,
		right: Number.isFinite(rightMin) ? rightMax - rightMin : 0,
	};
}

function shrinkHairHelmet(positions, box, faceCrop) {
	const { minX, minY, maxX, maxY } = box;
	const spanY = maxY - minY;
	const spanX = maxX - minX;
	const n = positions.length / 3;
	const headMinY = minY + 0.76 * spanY;
	const neckY = minY + 0.68 * spanY;
	const photoFace = faceBoxFromPhotoCrop(box, faceCrop);
	const faceMinY = photoFace?.minY ?? minY + 0.8 * spanY;
	const faceMaxYBand = photoFace?.maxY ?? minY + 0.935 * spanY;
	let hMinX = Infinity;
	let hMaxX = -Infinity;
	let hMinZ = Infinity;
	let hMaxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y < headMinY) continue;
		const x = positions[i * 3];
		const z = positions[i * 3 + 2];
		if (x < hMinX) hMinX = x;
		if (x > hMaxX) hMaxX = x;
		if (z < hMinZ) hMinZ = z;
		if (z > hMaxZ) hMaxZ = z;
	}
	if (!Number.isFinite(hMinZ)) return 0;
	const headSpanX = Math.max(hMaxX - hMinX, 1e-6);
	const headSpanZ = Math.max(hMaxZ - hMinZ, 1e-6);
	const headMidX = (hMinX + hMaxX) * 0.5;
	const frontZ = hMinZ + 0.45 * headSpanZ;
	const innerHalf = photoFace
		? Math.max((photoFace.maxX - photoFace.minX) * 0.5, 0.12 * spanX)
		: 0.42 * headSpanX;
	const faceMidX = photoFace ? (photoFace.minX + photoFace.maxX) * 0.5 : headMidX;
	let sx = 0;
	let sy = 0;
	let sz = 0;
	let sc = 0;
	let faceMaxY = -Infinity;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y < faceMinY || y > faceMaxYBand) continue;
		const x = positions[i * 3];
		if (Math.abs(x - faceMidX) > innerHalf) continue;
		const z = positions[i * 3 + 2];
		if (z < frontZ) continue;
		sx += x;
		sy += y;
		sz += z;
		sc += 1;
		if (y > faceMaxY) faceMaxY = y;
	}
	if (sc < 3) {
		for (let i = 0; i < n; i++) {
			const y = positions[i * 3 + 1];
			if (y < headMinY) continue;
			const z = positions[i * 3 + 2];
			if (z < frontZ) continue;
			sx += positions[i * 3];
			sy += y;
			sz += z;
			sc += 1;
			if (y > faceMaxY) faceMaxY = y;
		}
	}
	if (sc < 3) return 0;
	const cx = sx / sc;
	const cy = sy / sc;
	const faceZ = sz / sc;
	const cz = faceZ - 0.18 * headSpanZ;
	let rSum = 0;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y < faceMinY || y > faceMaxYBand) continue;
		if (Math.abs(positions[i * 3] - cx) > innerHalf) continue;
		const z = positions[i * 3 + 2];
		if (z < frontZ) continue;
		rSum += Math.hypot(positions[i * 3] - cx, y - cy, z - faceZ);
	}
	const skullR = Math.max((sc > 0 ? rSum / sc : 0.2 * headSpanX), 0.16 * spanX) * 1.08;
	let moved = 0;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y < neckY) continue;
		const x = positions[i * 3];
		const z = positions[i * 3 + 2];
		const inFace = photoFace
			? x >= photoFace.minX &&
				x <= photoFace.maxX &&
				y >= photoFace.minY &&
				y <= photoFace.maxY &&
				z >= faceZ - 0.08 * headSpanZ
			: y >= faceMinY &&
				y <= faceMaxYBand &&
				Math.abs(x - cx) <= innerHalf &&
				z >= faceZ - 0.08 * headSpanZ;
		if (inFace) {
			if (z < faceZ) {
				positions[i * 3 + 2] = z * 0.35 + faceZ * 0.65;
				moved += 1;
			}
			continue;
		}
		const dx = x - cx;
		const dy = y - cy;
		const dz = z - cz;
		const dist = Math.hypot(dx, dy, dz);
		if (dist < 1e-6) continue;
		const spike = y > faceMaxYBand + 0.005 * spanY;
		const back = z < frontZ;
		const visor = z > faceZ + 0.012 * headSpanZ;
		const wrap = photoFace
			? y >= photoFace.minY &&
				y <= photoFace.maxY &&
				(x < photoFace.minX || x > photoFace.maxX)
			: Math.abs(x - cx) > innerHalf && y >= faceMinY;
		if (!spike && !back && !visor && !wrap) continue;
		if (visor || wrap) {
			if (visor) positions[i * 3 + 2] = z * 0.18 + faceZ * 0.82;
			if (wrap) {
				const limit = innerHalf * 1.15;
				if (Math.abs(x - cx) > limit) {
					const sign = x < cx ? -1 : 1;
					positions[i * 3] = x * 0.35 + (cx + sign * limit) * 0.65;
				}
			}
			moved += 1;
			continue;
		}
		let target = skullR;
		if (spike) target *= 0.62;
		else target *= 0.78;
		if (dist <= target) continue;
		const t = target / dist;
		const blend = spike ? 0.9 : 0.75;
		const s = 1 - blend + blend * t;
		positions[i * 3] = cx + dx * s;
		positions[i * 3 + 1] = cy + dy * s;
		positions[i * 3 + 2] = cz + dz * s;
		moved += 1;
	}
	return moved;
}

function shrinkArmWebbing(positions, box) {
	const { minX, minY, maxX, maxY } = box;
	const spanX = Math.max(maxX - minX, 1e-6);
	const spanY = Math.max(maxY - minY, 1e-6);
	const pitMinY = minY + 0.62 * spanY;
	const pitMaxY = minY + 0.76 * spanY;
	const midX = (minX + maxX) * 0.5;
	const n = positions.length / 3;
	let moved = 0;
	for (const sign of [-1, 1]) {
		const oxes = [];
		for (let i = 0; i < n; i++) {
			const y = positions[i * 3 + 1];
			if (y < pitMinY || y > pitMaxY) continue;
			const ox = (positions[i * 3] - midX) * sign;
			if (ox > 0.02 * spanX) oxes.push(ox);
		}
		if (oxes.length < 3) continue;
		const lo = Math.min(...oxes);
		const hi = Math.max(...oxes);
		if (hi - lo < 0.04 * spanX) continue;
		const torsoEdge = lo + 0.25 * (hi - lo);
		const armInner = lo + 0.75 * (hi - lo);
		const midGap = (torsoEdge + armInner) * 0.5;
		for (let i = 0; i < n; i++) {
			const y = positions[i * 3 + 1];
			if (y < pitMinY || y > pitMaxY) continue;
			const ox = (positions[i * 3] - midX) * sign;
			if (ox <= torsoEdge || ox >= armInner) continue;
			const dest = ox < midGap ? torsoEdge * 0.96 : armInner * 1.02;
			const nx = midX + sign * dest;
			positions[i * 3] = positions[i * 3] * 0.22 + nx * 0.78;
			moved += 1;
		}
	}
	return moved;
}

/**
 * TRELLIS inflates hair into a helmet that wraps in front of the face.
 * Flatten that cowl back to the inner face plane and pull spikes/back in
 * before the photo paint, so later avatars get the same silhouette cleanup.
 */
export function shrinkCharacterExtras(bytes, opts = {}) {
	try {
		const { json, bin } = parseGlb(bytes);
		const prims = [];
		for (const mesh of json.meshes ?? []) {
			for (const prim of mesh.primitives ?? []) {
				if (prim.attributes?.POSITION == null) continue;
				if (prim.mode != null && prim.mode !== 4) continue;
				prims.push(prim);
			}
		}
		if (!prims.length) return { bytes, hair: 0, arms: 0, reason: "no triangles" };
		let minX = Infinity;
		let minY = Infinity;
		let minZ = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxZ = -Infinity;
		const loaded = prims.map((prim) => {
			const positions = readPositions(json, bin, prim.attributes.POSITION);
			const box = aabbOf(positions);
			if (box.minX < minX) minX = box.minX;
			if (box.minY < minY) minY = box.minY;
			if (box.minZ < minZ) minZ = box.minZ;
			if (box.maxX > maxX) maxX = box.maxX;
			if (box.maxY > maxY) maxY = box.maxY;
			if (box.maxZ > maxZ) maxZ = box.maxZ;
			return { prim, positions };
		});
		const spanY = maxY - minY;
		const spanX = maxX - minX;
		const spanZ = maxZ - minZ;
		const aspect = spanY / Math.max(spanX, spanZ, 1e-6);
		if (aspect < LEG_TALL_ASPECT) {
			return { bytes, hair: 0, arms: 0, reason: "not a full figure" };
		}
		const box = { minX, minY, minZ, maxX, maxY, maxZ };
		let hair = 0;
		let arms = 0;
		for (const row of loaded) {
			hair += shrinkHairHelmet(row.positions, box, opts.faceCrop);
			arms += shrinkArmWebbing(row.positions, box);
		}
		if (!hair && !arms) return { bytes, hair: 0, arms: 0, reason: "nothing to shrink" };
		json.bufferViews = json.bufferViews ?? [];
		json.accessors = json.accessors ?? [];
		let working = alignBin(bin);
		let extra = new Uint8Array(0);
		for (const { prim, positions } of loaded) {
			const normals = readVec3(json, bin, prim.attributes.NORMAL);
			const uvs = readVec2(json, bin, prim.attributes.TEXCOORD_0);
			const indices = readIndices(json, bin, prim.indices, positions.length / 3);
			const verts = [];
			for (let i = 0; i < positions.length / 3; i++) {
				verts.push(vertAt(positions, normals, uvs, i));
			}
			const faces = [];
			for (let t = 0; t < indices.length; t += 3) {
				faces.push([indices[t], indices[t + 1], indices[t + 2]]);
			}
			extra = writePrimitive(json, working, extra, prim, {
				verts,
				faces,
				hasNrm: Boolean(normals),
				hasUv: Boolean(uvs),
			});
		}
		json.buffers = json.buffers ?? [{ byteLength: 0 }];
		json.buffers[0].byteLength = working.length + extra.length;
		return {
			bytes: serializeGlb(json, concatBin(working, extra)),
			hair,
			arms,
		};
	} catch (e) {
		return {
			bytes,
			hair: 0,
			arms: 0,
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}

function bandFrontMaxZ(positions, box, y0, y1) {
	const n = positions.length / 3;
	const midZ = (box.minZ + box.maxZ) * 0.5;
	let peak = -Infinity;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y < y0 || y > y1) continue;
		const z = positions[i * 3 + 2];
		if (z < midZ) continue;
		if (z > peak) peak = z;
	}
	return peak;
}

function chestInflateWeight(x, y, z, box, chestX) {
	const spanY = Math.max(box.maxY - box.minY, 1e-6);
	const fy = (y - box.minY) / spanY;
	if (fy < 0.56 || fy > 0.76) return 0;
	let yw = 0;
	if (fy < 0.64) yw = (fy - 0.56) / 0.08;
	else if (fy < 0.72) yw = 1;
	else yw = 1 - (fy - 0.72) / 0.04;
	yw = Math.max(0, Math.min(1, yw));
	yw = yw * yw * (3 - 2 * yw);
	const spanZ = Math.max(box.maxZ - box.minZ, 1e-6);
	const midZ = (box.minZ + box.maxZ) * 0.5;
	if (z < midZ + 0.08 * spanZ) return 0;
	const midX = chestX?.mid ?? (box.minX + box.maxX) * 0.5;
	const spanX = chestX?.span || Math.max(box.maxX - box.minX, 1e-6);
	if (Math.abs(x - midX) > 0.42 * spanX) return 0;
	const nx = (x - midX) / (0.5 * spanX);
	const left = Math.exp(-((nx + 0.28) ** 2) / (2 * 0.2 ** 2));
	const right = Math.exp(-((nx - 0.28) ** 2) / (2 * 0.2 ** 2));
	const centre = 0.55 * Math.exp(-(nx * nx) / (2 * 0.22 ** 2));
	const xw = Math.max(left, right, centre);
	const zw = Math.min(
		1,
		Math.max(0, (z - (midZ + 0.08 * spanZ)) / Math.max(0.35 * spanZ, 1e-6)),
	);
	return yw * xw * (0.45 + 0.55 * zw);
}

/**
 * TRELLIS often keeps a round belly and flattens the bust into a slab on
 * top of it. Push front chest verts forward (two lobes, not a brick) so
 * the bind pose has a bust in front of the stomach. Back verts stay put.
 *
 * @param {Uint8Array} bytes
 * @param {{ amount?: number }} [opts]
 */
export function inflateFrontChest(bytes, opts = {}) {
	try {
		const { json, bin } = parseGlb(bytes);
		const prims = [];
		for (const mesh of json.meshes ?? []) {
			for (const prim of mesh.primitives ?? []) {
				if (prim.attributes?.POSITION == null) continue;
				if (prim.mode != null && prim.mode !== 4) continue;
				prims.push(prim);
			}
		}
		if (!prims.length) return { bytes, moved: 0, peak: 0, reason: "no triangles" };
		const loaded = prims.map((prim) => {
			const positions = readPositions(json, bin, prim.attributes.POSITION);
			return { prim, positions, box: aabbOf(positions) };
		});
		let minX = Infinity;
		let minY = Infinity;
		let minZ = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxZ = -Infinity;
		for (const row of loaded) {
			if (row.box.minX < minX) minX = row.box.minX;
			if (row.box.minY < minY) minY = row.box.minY;
			if (row.box.minZ < minZ) minZ = row.box.minZ;
			if (row.box.maxX > maxX) maxX = row.box.maxX;
			if (row.box.maxY > maxY) maxY = row.box.maxY;
			if (row.box.maxZ > maxZ) maxZ = row.box.maxZ;
		}
		const spanY = maxY - minY;
		const spanX = maxX - minX;
		const spanZ = maxZ - minZ;
		const aspect = spanY / Math.max(spanX, spanZ, 1e-6);
		if (aspect < LEG_TALL_ASPECT) {
			return { bytes, moved: 0, peak: 0, reason: "not a full figure" };
		}
		const box = { minX, minY, minZ, maxX, maxY, maxZ };
		const chestY0 = minY + 0.58 * spanY;
		const chestY1 = minY + 0.74 * spanY;
		let chestMinX = Infinity;
		let chestMaxX = -Infinity;
		let bellyPeak = -Infinity;
		let chestPeak = -Infinity;
		for (const row of loaded) {
			const n = row.positions.length / 3;
			for (let i = 0; i < n; i++) {
				const x = row.positions[i * 3];
				const y = row.positions[i * 3 + 1];
				if (y < chestY0 || y > chestY1) continue;
				if (x < chestMinX) chestMinX = x;
				if (x > chestMaxX) chestMaxX = x;
			}
			const belly = bandFrontMaxZ(
				row.positions,
				box,
				minY + 0.48 * spanY,
				minY + 0.58 * spanY,
			);
			const chest = bandFrontMaxZ(row.positions, box, chestY0, minY + 0.72 * spanY);
			if (belly > bellyPeak) bellyPeak = belly;
			if (chest > chestPeak) chestPeak = chest;
		}
		const chestX = Number.isFinite(chestMinX)
			? { mid: (chestMinX + chestMaxX) * 0.5, span: Math.max(chestMaxX - chestMinX, 1e-6) }
			: { mid: (minX + maxX) * 0.5, span: Math.max(spanX, 1e-6) };
		const gap =
			(Number.isFinite(bellyPeak) ? bellyPeak : 0) - (Number.isFinite(chestPeak) ? chestPeak : 0);
		const amount = opts.amount ?? Math.max(0.06, gap + 0.05);
		if (!(amount > 0.005)) return { bytes, moved: 0, peak: 0, reason: "nothing to inflate" };
		let moved = 0;
		let peak = 0;
		const working = new Uint8Array(bin);
		for (const { prim, positions } of loaded) {
			const { acc, offset } = accessorOffset(json, prim.attributes.POSITION);
			const dv = new DataView(working.buffer, working.byteOffset + offset);
			let locMinX = Infinity;
			let locMinY = Infinity;
			let locMinZ = Infinity;
			let locMaxX = -Infinity;
			let locMaxY = -Infinity;
			let locMaxZ = -Infinity;
			for (let i = 0; i < positions.length / 3; i++) {
				const x = positions[i * 3];
				const y = positions[i * 3 + 1];
				let z = positions[i * 3 + 2];
				const w = chestInflateWeight(x, y, z, box, chestX);
				if (w > 0.02) {
					z += amount * w;
					positions[i * 3 + 2] = z;
					moved += 1;
					if (amount * w > peak) peak = amount * w;
				}
				if (x < locMinX) locMinX = x;
				if (y < locMinY) locMinY = y;
				if (z < locMinZ) locMinZ = z;
				if (x > locMaxX) locMaxX = x;
				if (y > locMaxY) locMaxY = y;
				if (z > locMaxZ) locMaxZ = z;
				dv.setFloat32((i * 3 + 2) * 4, z, true);
			}
			acc.min = [locMinX, locMinY, locMinZ];
			acc.max = [locMaxX, locMaxY, locMaxZ];
		}
		json.buffers = json.buffers ?? [{ byteLength: 0 }];
		json.buffers[0].byteLength = working.length;
		return {
			bytes: serializeGlb(json, working),
			moved,
			peak,
			amount,
		};
	} catch (e) {
		return {
			bytes,
			moved: 0,
			peak: 0,
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}
