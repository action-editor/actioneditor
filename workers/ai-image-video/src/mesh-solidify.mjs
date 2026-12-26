/**
 * Hole fill that does not replace the TRELLIS surface with the voxel grid.
 * The grid is occupancy: drop floaters, and drop inner faces only once the
 * outer surface is closed. A missing back is a smooth patch at the mesh's
 * own depth. A camera-facing opening (a mug, a bowl) stays open. A husk (a
 * flat card, a relief with nothing behind it) fails the job instead of
 * uploading; a hollow body with thin walls is none.
 */

import { parseGlb, serializeGlb } from "./viseme-morphs.mjs";

const CREASE_DEG = 50;
const CHORD_HEIGHT = 0.02;
const HUSK_THICKNESS = 0.012;
const HUSK_DEPTH = 0.08;
const DEPTH_CELLS = 64;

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

function faceNormal(positions, a, b, c) {
	const ax = positions[a * 3];
	const ay = positions[a * 3 + 1];
	const az = positions[a * 3 + 2];
	const bx = positions[b * 3] - ax;
	const by = positions[b * 3 + 1] - ay;
	const bz = positions[b * 3 + 2] - az;
	const cx = positions[c * 3] - ax;
	const cy = positions[c * 3 + 1] - ay;
	const cz = positions[c * 3 + 2] - az;
	const x = by * cz - bz * cy;
	const y = bz * cx - bx * cz;
	const z = bx * cy - by * cx;
	const size = Math.hypot(x, y, z);
	const m = size || 1;
	// A face with no area counts for none: half a unit each made a model look like all surface and no volume.
	return { x: x / m, y: y / m, z: z / m, area: size * 0.5 };
}

/**
 * Each vertex's first twin at the same position. TRELLIS's GLB splits
 * vertices along UV seams (one copy per atlas chart), so a closed mesh reads
 * as thousands of holes unless the topology looks through those copies.
 */
function weldMap(positions) {
	const n = Math.floor(positions.length / 3);
	const out = new Uint32Array(n);
	const seen = new Map();
	const q = 1e5;
	for (let i = 0; i < n; i++) {
		const k = `${Math.round(positions[i * 3] * q)},${Math.round(positions[i * 3 + 1] * q)},${Math.round(positions[i * 3 + 2] * q)}`;
		const first = seen.get(k);
		if (first === undefined) {
			seen.set(k, i);
			out[i] = i;
		} else out[i] = first;
	}
	return out;
}

function boundaryLoops(rawIndices, positions) {
	let indices = rawIndices;
	if (positions) {
		const weld = weldMap(positions);
		indices = new Uint32Array(rawIndices.length);
		for (let i = 0; i < rawIndices.length; i++) indices[i] = weld[rawIndices[i]];
	}
	const count = new Map();
	const key = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
	const triCount = Math.floor(indices.length / 3);
	for (let t = 0; t < triCount; t++) {
		const a = indices[t * 3];
		const b = indices[t * 3 + 1];
		const c = indices[t * 3 + 2];
		for (const [u, v] of [
			[a, b],
			[b, c],
			[c, a],
		]) {
			const k = key(u, v);
			count.set(k, (count.get(k) ?? 0) + 1);
		}
	}
	const adj = new Map();
	const link = (u, v) => {
		if (!adj.has(u)) adj.set(u, []);
		adj.get(u).push(v);
	};
	for (let t = 0; t < triCount; t++) {
		const a = indices[t * 3];
		const b = indices[t * 3 + 1];
		const c = indices[t * 3 + 2];
		for (const [u, v] of [
			[a, b],
			[b, c],
			[c, a],
		]) {
			if (count.get(key(u, v)) === 1) link(u, v);
		}
	}
	const loops = [];
	const seen = new Set();
	for (const start of adj.keys()) {
		if (seen.has(start)) continue;
		const loop = [start];
		seen.add(start);
		let cur = start;
		for (let guard = 0; guard < indices.length; guard++) {
			const next = (adj.get(cur) ?? []).find((n) => !seen.has(n));
			if (next == null) {
				if ((adj.get(cur) ?? []).includes(start) && loop.length >= 3) loops.push(loop);
				break;
			}
			loop.push(next);
			seen.add(next);
			cur = next;
		}
	}
	return { loops, boundaryEdges: [...count.values()].filter((n) => n === 1).length, edges: count.size };
}

function loopFrame(positions, loop) {
	let cx = 0;
	let cy = 0;
	let cz = 0;
	for (const i of loop) {
		cx += positions[i * 3];
		cy += positions[i * 3 + 1];
		cz += positions[i * 3 + 2];
	}
	const n = loop.length;
	cx /= n;
	cy /= n;
	cz /= n;
	let nx = 0;
	let ny = 0;
	let nz = 0;
	for (let i = 0; i < n; i++) {
		const a = loop[i];
		const b = loop[(i + 1) % n];
		const ax = positions[a * 3] - cx;
		const ay = positions[a * 3 + 1] - cy;
		const az = positions[a * 3 + 2] - cz;
		const bx = positions[b * 3] - cx;
		const by = positions[b * 3 + 1] - cy;
		const bz = positions[b * 3 + 2] - cz;
		nx += ay * bz - az * by;
		ny += az * bx - ax * bz;
		nz += ax * by - ay * bx;
	}
	const m = Math.hypot(nx, ny, nz) || 1;
	return { cx, cy, cz, nx: nx / m, ny: ny / m, nz: nz / m };
}

/**
 * A hole you look into, including a mouth whose loop normal points inward.
 * Position on the camera side is enough — requiring the normal to face the
 * camera made solidify cap the lips as a missing back, collapse the volume,
 * and fail the job. A flat card sits on one plane, so it is not a front hole.
 */
function isCameraOpening(positions, loop, box) {
	const frame = loopFrame(positions, loop);
	const spanZ = Math.max(box.maxZ - box.minZ, 1e-6);
	return frame.cz > box.minZ + 0.55 * spanZ;
}

export function depthRatioOf(box) {
	if (!box) return 0;
	const spanX = Math.max(box.maxX - box.minX, 0);
	const spanY = Math.max(box.maxY - box.minY, 0);
	const spanZ = Math.max(box.maxZ - box.minZ, 0);
	return spanZ / Math.max(spanX, spanY, 1e-6);
}

/**
 * Flat cards and empty shells fail the job. A character with real body depth
 * stays: the mouth is left open on purpose, and that opening used to zero the
 * volume score.
 */
export function huskRejectsJob(solid, character) {
	if (!solid?.husk) return false;
	if (character && depthRatioOf(solid.score?.box) >= 0.08) return false;
	return true;
}

function isBackOpening(positions, loop, box) {
	if (isCameraOpening(positions, loop, box)) return false;
	const frame = loopFrame(positions, loop);
	const spanZ = Math.max(box.maxZ - box.minZ, 1e-6);
	const back = frame.cz < box.minZ + 0.55 * spanZ;
	return back || frame.nz < -0.25;
}

/**
 * Smooth patch on a boundary loop. Interior verts bow into the volume so the
 * cap is not one flat wall. `deeper` shifts the patch along the loop normal
 * by the mesh's own depth, used only on the retry.
 */
function capLoop(positions, loop, box, deeper) {
	const frame = loopFrame(positions, loop);
	const spanZ = Math.max(box.maxZ - box.minZ, 1e-6);
	// No further out than the hole is wide: over a pinhole the full bow stood out as a thorn.
	let radius = 0;
	for (const i of loop) {
		radius += Math.hypot(positions[i * 3] - frame.cx, positions[i * 3 + 1] - frame.cy, positions[i * 3 + 2] - frame.cz) / loop.length;
	}
	const bow = Math.min(0.08 * spanZ, 0.5 * radius);
	const extra = deeper ? spanZ : 0;
	const push = (t) => ({
		x: frame.nx * (bow * t + extra),
		y: frame.ny * (bow * t + extra),
		z: frame.nz * (bow * t + extra),
	});
	const base = positions.length / 3;
	const next = Array.from(positions);
	const mid = [];
	for (let i = 0; i < loop.length; i++) {
		const vi = loop[i];
		const t = push(0.45);
		next.push(
			frame.cx * 0.45 + positions[vi * 3] * 0.55 + t.x,
			frame.cy * 0.45 + positions[vi * 3 + 1] * 0.55 + t.y,
			frame.cz * 0.45 + positions[vi * 3 + 2] * 0.55 + t.z,
		);
		mid.push(base + i);
	}
	const centerPush = push(1);
	const center = next.length / 3;
	next.push(frame.cx + centerPush.x, frame.cy + centerPush.y, frame.cz + centerPush.z);
	const tris = [];
	for (let i = 0; i < loop.length; i++) {
		const a = loop[i];
		const b = loop[(i + 1) % loop.length];
		const m0 = mid[i];
		const m1 = mid[(i + 1) % loop.length];
		tris.push(a, m0, b, b, m0, m1, m0, center, m1);
	}
	return {
		positions: Float32Array.from(next),
		tris,
		newFrom: base,
	};
}

/**
 * How far the back of the surface lies behind its front, over the width of the outline the camera sees (its area for
 * its length). A card or a relief has one wall there, however far it bulges: about 0.03. A teapot has its whole body
 * between two walls, however thin they are, and a pen is as deep as it is wide: about 1.
 */
function depthForWidth(positions, indices, box) {
	const n = DEPTH_CELLS;
	const near = new Float32Array(n * n).fill(-Infinity);
	const far = new Float32Array(n * n).fill(Infinity);
	const spans = [box.maxX - box.minX, box.maxY - box.minY, box.maxZ - box.minZ];
	const sx = n / Math.max(spans[0], 1e-6);
	const sy = n / Math.max(spans[1], 1e-6);
	const reach = (p, q, r) => [Math.max(0, Math.ceil(Math.min(p, q, r) - 0.5)), Math.min(n - 1, Math.floor(Math.max(p, q, r) - 0.5))];
	for (let t = 0; t + 2 < indices.length; t += 3) {
		const [a, b, c] = [indices[t] * 3, indices[t + 1] * 3, indices[t + 2] * 3];
		const ax = (positions[a] - box.minX) * sx;
		const ay = (positions[a + 1] - box.minY) * sy;
		const bx = (positions[b] - box.minX) * sx;
		const by = (positions[b + 1] - box.minY) * sy;
		const cx = (positions[c] - box.minX) * sx;
		const cy = (positions[c + 1] - box.minY) * sy;
		const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
		if (Math.abs(area) < 1e-9) continue;
		const [x0, x1] = reach(ax, bx, cx);
		const [y0, y1] = reach(ay, by, cy);
		for (let y = y0; y <= y1; y++) {
			for (let x = x0; x <= x1; x++) {
				const px = x + 0.5;
				const py = y + 0.5;
				const u = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
				const v = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
				if (u < 0 || v < 0 || u + v > 1) continue;
				const z = u * positions[a + 2] + v * positions[b + 2] + (1 - u - v) * positions[c + 2];
				const cell = y * n + x;
				if (z > near[cell]) near[cell] = z;
				if (z < far[cell]) far[cell] = z;
			}
		}
	}
	let sum = 0;
	let cells = 0;
	for (let i = 0; i < near.length; i++) {
		if (near[i] < far[i]) continue;
		sum += near[i] - far[i];
		cells += 1;
	}
	if (!cells) return 0;
	const width = cells / (sx * sy) / Math.max(spans[0], spans[1], 1e-6);
	return sum / cells / width;
}

function shellScore(positions, indices) {
	const loops = boundaryLoops(indices, positions);
	const triCount = Math.floor(indices.length / 3);
	let volume = 0;
	let area = 0;
	for (let t = 0; t < triCount; t++) {
		const a = indices[t * 3];
		const b = indices[t * 3 + 1];
		const c = indices[t * 3 + 2];
		const ax = positions[a * 3];
		const ay = positions[a * 3 + 1];
		const az = positions[a * 3 + 2];
		const bx = positions[b * 3];
		const by = positions[b * 3 + 1];
		const bz = positions[b * 3 + 2];
		const cx = positions[c * 3];
		const cy = positions[c * 3 + 1];
		const cz = positions[c * 3 + 2];
		volume += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);
		area += faceNormal(positions, a, b, c).area;
	}
	volume = Math.abs(volume) / 6;
	const box = aabb(positions);
	const diagonal = Math.hypot(box.maxX - box.minX, box.maxY - box.minY, box.maxZ - box.minZ);
	const thickness = area > 1e-8 ? volume / area : 0;
	const boundaryFraction = loops.edges > 0 ? loops.boundaryEdges / loops.edges : 0;
	const open = loops.boundaryEdges > 0;
	const thicknessRatio = thickness / Math.max(diagonal, 1e-6);
	// Little volume for its surface is a card, or a hollow body with thin walls: how deep it is tells them apart.
	const husk = open && thicknessRatio < HUSK_THICKNESS && depthForWidth(positions, indices, box) < HUSK_DEPTH;
	return { boundaryFraction, thickness, diagonal, thicknessRatio, open, husk, box, loops: loops.loops };
}

function voxelIndex(x, y, z, box, grid) {
	const sx = Math.max(box.maxX - box.minX, 1e-6);
	const sy = Math.max(box.maxY - box.minY, 1e-6);
	const sz = Math.max(box.maxZ - box.minZ, 1e-6);
	const ix = Math.max(0, Math.min(grid - 1, Math.floor(((x - box.minX) / sx) * (grid - 1))));
	const iy = Math.max(0, Math.min(grid - 1, Math.floor(((y - box.minY) / sy) * (grid - 1))));
	const iz = Math.max(0, Math.min(grid - 1, Math.floor(((z - box.minZ) / sz) * (grid - 1))));
	return ix + grid * (iy + grid * iz);
}

function largestComponent(positions, indices, box, grid) {
	const cells = grid * grid * grid;
	const mark = new Uint8Array(cells);
	const triCount = Math.floor(indices.length / 3);
	const samples = 4;
	for (let t = 0; t < triCount; t++) {
		const a = indices[t * 3];
		const b = indices[t * 3 + 1];
		const c = indices[t * 3 + 2];
		for (let i = 0; i <= samples; i++) {
			for (let j = 0; j <= samples - i; j++) {
				const u = i / samples;
				const v = j / samples;
				const w = 1 - u - v;
				const x = positions[a * 3] * w + positions[b * 3] * u + positions[c * 3] * v;
				const y = positions[a * 3 + 1] * w + positions[b * 3 + 1] * u + positions[c * 3 + 1] * v;
				const z = positions[a * 3 + 2] * w + positions[b * 3 + 2] * u + positions[c * 3 + 2] * v;
				mark[voxelIndex(x, y, z, box, grid)] = 1;
			}
		}
	}
	const comp = new Int32Array(cells);
	comp.fill(-1);
	let bestId = -1;
	let bestCount = 0;
	let nextId = 0;
	const stack = [];
	for (let i = 0; i < cells; i++) {
		if (!mark[i] || comp[i] >= 0) continue;
		const id = nextId++;
		let count = 0;
		stack.push(i);
		comp[i] = id;
		while (stack.length) {
			const cur = stack.pop();
			count += 1;
			const iz = Math.floor(cur / (grid * grid));
			const iy = Math.floor((cur - iz * grid * grid) / grid);
			const ix = cur - iz * grid * grid - iy * grid;
			for (const [dx, dy, dz] of [
				[1, 0, 0],
				[-1, 0, 0],
				[0, 1, 0],
				[0, -1, 0],
				[0, 0, 1],
				[0, 0, -1],
			]) {
				const nx = ix + dx;
				const ny = iy + dy;
				const nz = iz + dz;
				if (nx < 0 || ny < 0 || nz < 0 || nx >= grid || ny >= grid || nz >= grid) continue;
				const ni = nx + grid * (ny + grid * nz);
				if (!mark[ni] || comp[ni] >= 0) continue;
				comp[ni] = id;
				stack.push(ni);
			}
		}
		if (count > bestCount) {
			bestCount = count;
			bestId = id;
		}
	}
	return { comp, bestId, grid };
}

/** The connected piece of the surface each face belongs to, looking through the vertex copies along UV seams. */
function facePieces(positions, indices) {
	const parent = weldMap(positions);
	const root = (v) => {
		let at = v;
		while (parent[at] !== at) {
			parent[at] = parent[parent[at]];
			at = parent[at];
		}
		return at;
	};
	const triCount = Math.floor(indices.length / 3);
	for (let t = 0; t < triCount; t++) {
		const a = root(indices[t * 3]);
		parent[root(indices[t * 3 + 1])] = a;
		parent[root(indices[t * 3 + 2])] = a;
	}
	return Uint32Array.from({ length: triCount }, (_, t) => root(indices[t * 3]));
}

/**
 * Keeps each piece of the surface whole when the cell under any of its faces passes `stays`, else drops it whole.
 * Judged one by one, faces of a thin wall fell out where their middle lay in a cell nothing had marked: hundreds of pinholes.
 */
function keepPieces(positions, indices, box, grid, stays) {
	const piece = facePieces(positions, indices);
	const kept = new Set();
	const middle = (t, k) => (positions[indices[t * 3] * 3 + k] + positions[indices[t * 3 + 1] * 3 + k] + positions[indices[t * 3 + 2] * 3 + k]) / 3;
	for (let t = 0; t < piece.length; t++) {
		if (!kept.has(piece[t]) && stays(voxelIndex(middle(t, 0), middle(t, 1), middle(t, 2), box, grid))) kept.add(piece[t]);
	}
	const keep = [];
	for (let t = 0; t < piece.length; t++) {
		if (kept.has(piece[t])) keep.push(indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]);
	}
	return keep.length >= 3 ? Uint32Array.from(keep) : indices;
}

function dropFloaters(positions, indices, box, grid) {
	const { comp, bestId } = largestComponent(positions, indices, box, grid);
	if (bestId < 0) return indices;
	return keepPieces(positions, indices, box, grid, (cell) => comp[cell] === bestId);
}

function dropInnerFaces(positions, indices, box, grid) {
	const { comp, bestId } = largestComponent(positions, indices, box, grid);
	if (bestId < 0) return indices;
	const cells = grid * grid * grid;
	const surface = new Uint8Array(cells);
	for (let i = 0; i < cells; i++) if (comp[i] === bestId) surface[i] = 1;
	const outside = new Uint8Array(cells);
	const stack = [];
	const push = (i) => {
		if (outside[i] || surface[i]) return;
		outside[i] = 1;
		stack.push(i);
	};
	for (let i = 0; i < grid; i++) {
		for (let j = 0; j < grid; j++) {
			push(i + grid * (j + grid * 0));
			push(i + grid * (j + grid * (grid - 1)));
			push(i + grid * (0 + grid * j));
			push(i + grid * ((grid - 1) + grid * j));
			push(0 + grid * (i + grid * j));
			push(grid - 1 + grid * (i + grid * j));
		}
	}
	while (stack.length) {
		const cur = stack.pop();
		const iz = Math.floor(cur / (grid * grid));
		const iy = Math.floor((cur - iz * grid * grid) / grid);
		const ix = cur - iz * grid * grid - iy * grid;
		for (const [dx, dy, dz] of [
			[1, 0, 0],
			[-1, 0, 0],
			[0, 1, 0],
			[0, -1, 0],
			[0, 0, 1],
			[0, 0, -1],
		]) {
			const nx = ix + dx;
			const ny = iy + dy;
			const nz = iz + dz;
			if (nx < 0 || ny < 0 || nz < 0 || nx >= grid || ny >= grid || nz >= grid) continue;
			push(nx + grid * (ny + grid * nz));
		}
	}
	return keepPieces(positions, indices, box, grid, (cell) => surface[cell] === 1 || outside[cell] === 1);
}

function laplacian(positions, indices, pinBelow) {
	const n = positions.length / 3;
	const nbr = Array.from({ length: n }, () => []);
	const triCount = Math.floor(indices.length / 3);
	const link = (a, b) => {
		nbr[a].push(b);
		nbr[b].push(a);
	};
	for (let t = 0; t < triCount; t++) {
		link(indices[t * 3], indices[t * 3 + 1]);
		link(indices[t * 3 + 1], indices[t * 3 + 2]);
		link(indices[t * 3 + 2], indices[t * 3]);
	}
	let cur = Float32Array.from(positions);
	for (let iter = 0; iter < 4; iter++) {
		const next = Float32Array.from(cur);
		for (let i = pinBelow; i < n; i++) {
			const list = nbr[i];
			if (!list.length) continue;
			let x = 0;
			let y = 0;
			let z = 0;
			for (const j of list) {
				x += cur[j * 3];
				y += cur[j * 3 + 1];
				z += cur[j * 3 + 2];
			}
			next[i * 3] = x / list.length;
			next[i * 3 + 1] = y / list.length;
			next[i * 3 + 2] = z / list.length;
		}
		cur = next;
	}
	return cur;
}

function smoothNormals(positions, indices) {
	const triCount = Math.floor(indices.length / 3);
	const normals = [];
	const areas = [];
	for (let t = 0; t < triCount; t++) {
		const n = faceNormal(positions, indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]);
		normals.push(n);
		areas.push(n.area);
	}
	const crease = Math.cos((CREASE_DEG * Math.PI) / 180);
	/** @type {Map<number, { tri: number, out: number }[]>} */
	const byVert = new Map();
	const outPos = [];
	const outNrm = [];
	const outSrc = [];
	const outIndex = new Uint32Array(indices.length);
	for (let t = 0; t < triCount; t++) {
		for (let k = 0; k < 3; k++) {
			const vert = indices[t * 3 + k];
			const mine = normals[t];
			let list = byVert.get(vert);
			if (!list) {
				list = [];
				byVert.set(vert, list);
			}
			let cluster = null;
			for (const slot of list) {
				const n = normals[slot.tri];
				const dot = mine.x * n.x + mine.y * n.y + mine.z * n.z;
				if (dot >= crease) {
					cluster = slot.out;
					break;
				}
			}
			if (cluster == null) {
				cluster = outPos.length / 3;
				outPos.push(positions[vert * 3], positions[vert * 3 + 1], positions[vert * 3 + 2]);
				outNrm.push(0, 0, 0);
				outSrc.push(vert);
				list.push({ tri: t, out: cluster });
			}
			outIndex[t * 3 + k] = cluster;
			outNrm[cluster * 3] += normals[t].x * areas[t];
			outNrm[cluster * 3 + 1] += normals[t].y * areas[t];
			outNrm[cluster * 3 + 2] += normals[t].z * areas[t];
		}
	}
	for (let i = 0; i < outNrm.length / 3; i++) {
		const m = Math.hypot(outNrm[i * 3], outNrm[i * 3 + 1], outNrm[i * 3 + 2]) || 1;
		outNrm[i * 3] /= m;
		outNrm[i * 3 + 1] /= m;
		outNrm[i * 3 + 2] /= m;
	}
	return {
		positions: Float32Array.from(outPos),
		normals: Float32Array.from(outNrm),
		indices: outIndex,
		// Input vertex behind each output vertex: the order is new, so per-vertex
		// data (UVs) has to be carried through this map, not by index.
		src: Uint32Array.from(outSrc),
	};
}

function splitLongChords(positions, normals, indices, uvs = null) {
	const box = aabb(positions);
	const height = Math.max(box.maxY - box.minY, 1e-6);
	const limit = CHORD_HEIGHT * height;
	const triCount = Math.floor(indices.length / 3);
	const pos = Array.from(positions);
	const nrm = Array.from(normals);
	const uv = uvs ? Array.from(uvs) : null;
	const tris = [];
	const midpoint = new Map();
	const edgeKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);
	// pos is already a dense array. Copying it once per triangle turns a
	// 240k-face mesh into tens of minutes of allocation.
	const faceN = (a, b, c) => faceNormal(pos, a, b, c);
	for (let t = 0; t < triCount; t++) {
		const tri = [indices[t * 3], indices[t * 3 + 1], indices[t * 3 + 2]];
		const n = faceN(tri[0], tri[1], tri[2]);
		let split = -1;
		for (let e = 0; e < 3; e++) {
			const a = tri[e];
			const b = tri[(e + 1) % 3];
			const dx = pos[a * 3] - pos[b * 3];
			const dy = pos[a * 3 + 1] - pos[b * 3 + 1];
			const dz = pos[a * 3 + 2] - pos[b * 3 + 2];
			if (Math.hypot(dx, dy, dz) < limit) continue;
			const dot =
				nrm[a * 3] * nrm[b * 3] + nrm[a * 3 + 1] * nrm[b * 3 + 1] + nrm[a * 3 + 2] * nrm[b * 3 + 2];
			if (dot < 0.96) continue;
			if (Math.abs(n.x) + Math.abs(n.y) + Math.abs(n.z) < 1e-6) continue;
			split = e;
			break;
		}
		if (split < 0) {
			tris.push(tri[0], tri[1], tri[2]);
			continue;
		}
		const a = tri[split];
		const b = tri[(split + 1) % 3];
		const c = tri[(split + 2) % 3];
		const k = edgeKey(a, b);
		let mid = midpoint.get(k);
		if (mid == null) {
			mid = pos.length / 3;
			midpoint.set(k, mid);
			pos.push(
				(pos[a * 3] + pos[b * 3]) * 0.5,
				(pos[a * 3 + 1] + pos[b * 3 + 1]) * 0.5,
				(pos[a * 3 + 2] + pos[b * 3 + 2]) * 0.5,
			);
			const nx = nrm[a * 3] + nrm[b * 3];
			const ny = nrm[a * 3 + 1] + nrm[b * 3 + 1];
			const nz = nrm[a * 3 + 2] + nrm[b * 3 + 2];
			const m = Math.hypot(nx, ny, nz) || 1;
			nrm.push(nx / m, ny / m, nz / m);
			if (uv) uv.push((uv[a * 2] + uv[b * 2]) * 0.5, (uv[a * 2 + 1] + uv[b * 2 + 1]) * 0.5);
		}
		// a, b, c are already rotated so a-b is the split edge: one pattern keeps
		// the winding. (Rotating again for split 1 and 2 made a zero-area
		// triangle and left the other half of the face open.)
		tris.push(a, mid, c, mid, b, c);
	}
	return {
		positions: Float32Array.from(pos),
		normals: Float32Array.from(nrm),
		indices: Uint32Array.from(tris),
		uvs: uv ? Float32Array.from(uv) : null,
	};
}

/**
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {{ grid?: number, deeper?: boolean, uvs?: Float32Array | number[] | null }} [opts]
 */
export function solidifyMesh(positions, indices, opts = {}) {
	// Jobs use 128 so a thin shell and the body do not share a cell. Tests pass a smaller grid.
	const grid = opts.grid ?? 128;
	const box0 = aabb(positions);
	// A surface that is already closed (TRELLIS's, once its UV-seam copies are
	// welded) keeps every face: the voxel floater pass punches holes in thin
	// walls such as a mug's.
	const closedAlready = !shellScore(positions, indices).open;
	let idx = closedAlready ? indices : dropFloaters(positions, indices, box0, grid);
	let pos = positions;
	let uvs = opts.uvs ?? null;
	let capped = false;
	const score0 = shellScore(pos, idx);
	const spanY = Math.max(score0.box.maxY - score0.box.minY, 1e-6);
	const spanX = Math.max(score0.box.maxX - score0.box.minX, 1e-6);
	const spanZ = Math.max(score0.box.maxZ - score0.box.minZ, 1e-6);
	const flatCard = spanZ < 0.02 * Math.max(spanX, spanY);
	if (score0.open && !flatCard) {
		const back = score0.loops.filter((loop) => isBackOpening(pos, loop, score0.box));
		back.sort((a, b) => b.length - a.length);
		const loop = back[0];
		if (loop && loop.length >= 3) {
			const cap = capLoop(pos, loop, score0.box, opts.deeper === true);
			if (uvs) {
				// The cap is new surface: give it the UV of the loop's first vertex.
				const grown = new Float32Array((cap.positions.length / 3) * 2);
				grown.set(uvs);
				for (let i = cap.newFrom; i < cap.positions.length / 3; i++) {
					grown[i * 2] = uvs[loop[0] * 2];
					grown[i * 2 + 1] = uvs[loop[0] * 2 + 1];
				}
				uvs = grown;
			}
			pos = cap.positions;
			idx = Uint32Array.from([...idx, ...cap.tris]);
			pos = laplacian(pos, idx, cap.newFrom);
			capped = true;
		}
	}
	let score = shellScore(pos, idx);
	if (!score.open && !closedAlready) {
		idx = dropInnerFaces(pos, idx, score.box, grid);
		score = shellScore(pos, idx);
	}
	const shaded = smoothNormals(pos, idx);
	let shadedUvs = null;
	if (uvs) {
		shadedUvs = new Float32Array(shaded.src.length * 2);
		for (let i = 0; i < shaded.src.length; i++) {
			shadedUvs[i * 2] = uvs[shaded.src[i] * 2];
			shadedUvs[i * 2 + 1] = uvs[shaded.src[i] * 2 + 1];
		}
	}
	const split = splitLongChords(shaded.positions, shaded.normals, shaded.indices, shadedUvs);
	// Judge the shape before the chord split: a split edge whose neighbour is
	// not split is a T-junction, which reads as an open edge but is no hole.
	const finalScore = score;
	return {
		positions: split.positions,
		normals: split.normals,
		indices: split.indices,
		uvs: split.uvs,
		capped,
		husk: finalScore.husk,
		open: finalScore.open,
		score: finalScore,
	};
}

function pad4(n) {
	return (4 - (n % 4)) % 4;
}

function readVec3(json, bin, accessorIndex) {
	const acc = json.accessors[accessorIndex];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const out = new Float32Array(acc.count * 3);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset, out.length * 4);
	for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
	return out;
}

function readIndices(json, bin, accessorIndex) {
	if (accessorIndex == null) return null;
	const acc = json.accessors[accessorIndex];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const out = new Uint32Array(acc.count);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset);
	if (acc.componentType === 5125) {
		for (let i = 0; i < acc.count; i++) out[i] = dv.getUint32(i * 4, true);
	} else if (acc.componentType === 5123) {
		for (let i = 0; i < acc.count; i++) out[i] = dv.getUint16(i * 2, true);
	} else {
		for (let i = 0; i < acc.count; i++) out[i] = dv.getUint8(i);
	}
	return out;
}

function readVec2(json, bin, accessorIndex) {
	if (accessorIndex == null) return null;
	const acc = json.accessors[accessorIndex];
	const view = json.bufferViews[acc.bufferView];
	const offset = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const out = new Float32Array(acc.count * 2);
	const dv = new DataView(bin.buffer, bin.byteOffset + offset, out.length * 4);
	for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
	return out;
}

function writeF32(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setFloat32(i * 4, arr[i], true);
	return out;
}

/**
 * @param {Uint8Array} bytes
 * @param {{ grid?: number }} [opts]
 */
export function solidifyGlb(bytes, opts = {}) {
	const { json, bin } = parseGlb(bytes);
	const plate = json.asset?.extras?.openreelPlate ?? null;
	const prim = json.meshes?.[0]?.primitives?.[0];
	if (!prim?.attributes?.POSITION) {
		return { bytes, husk: true, open: true, capped: false, plate, reason: "no positions" };
	}
	const positions = readVec3(json, bin, prim.attributes.POSITION);
	let indices = readIndices(json, bin, prim.indices);
	if (!indices) {
		indices = new Uint32Array(positions.length / 3);
		for (let i = 0; i < indices.length; i++) indices[i] = i;
	}
	const uvs = readVec2(json, bin, prim.attributes?.TEXCOORD_0);
	let solid = solidifyMesh(positions, indices, { ...opts, uvs, deeper: false });
	if (solid.husk && solid.capped) {
		solid = solidifyMesh(positions, indices, { ...opts, uvs, deeper: true });
	}
	if (solid.husk) {
		return { bytes, husk: true, open: solid.open, capped: solid.capped, plate, score: solid.score };
	}
	// solidifyMesh carries the UVs through its re-ordering (smooth normals
	// renumbers vertices; copying by index scrambled the texture).
	const uvOut = solid.uvs ?? new Float32Array((solid.positions.length / 3) * 2);
	const posRaw = writeF32(solid.positions);
	const nrmRaw = writeF32(solid.normals);
	const idxRaw = new Uint8Array(solid.indices.length * 4);
	const idxView = new DataView(idxRaw.buffer);
	for (let i = 0; i < solid.indices.length; i++) idxView.setUint32(i * 4, solid.indices[i], true);
	let extra = new Uint8Array(0);
	const align = (n) => {
		const p = pad4(n);
		return p ? new Uint8Array(p) : new Uint8Array(0);
	};
	const working = bin.length % 4 === 0 ? bin : concatPad(bin);
	const push = (raw) => {
		const pad = align(extra.length);
		if (pad.length) extra = concat(extra, pad);
		const offset = working.length + extra.length;
		extra = concat(extra, raw);
		return offset;
	};
	json.bufferViews = json.bufferViews ?? [];
	json.accessors = json.accessors ?? [];
	const posOff = push(posRaw);
	const posView = json.bufferViews.length;
	json.bufferViews.push({ buffer: 0, byteOffset: posOff, byteLength: posRaw.length });
	const posAcc = json.accessors.length;
	json.accessors.push({
		bufferView: posView,
		componentType: 5126,
		count: solid.positions.length / 3,
		type: "VEC3",
	});
	const nrmOff = push(nrmRaw);
	const nrmView = json.bufferViews.length;
	json.bufferViews.push({ buffer: 0, byteOffset: nrmOff, byteLength: nrmRaw.length });
	const nrmAcc = json.accessors.length;
	json.accessors.push({
		bufferView: nrmView,
		componentType: 5126,
		count: solid.normals.length / 3,
		type: "VEC3",
	});
	const idxOff = push(idxRaw);
	const idxViewId = json.bufferViews.length;
	json.bufferViews.push({ buffer: 0, byteOffset: idxOff, byteLength: idxRaw.length });
	const idxAcc = json.accessors.length;
	json.accessors.push({
		bufferView: idxViewId,
		componentType: 5125,
		count: solid.indices.length,
		type: "SCALAR",
	});
	prim.attributes.POSITION = posAcc;
	prim.attributes.NORMAL = nrmAcc;
	prim.indices = idxAcc;
	if (uvs) {
		const uvRaw = writeF32(uvOut);
		const uvOff = push(uvRaw);
		const uvView = json.bufferViews.length;
		json.bufferViews.push({ buffer: 0, byteOffset: uvOff, byteLength: uvRaw.length });
		const uvAcc = json.accessors.length;
		json.accessors.push({
			bufferView: uvView,
			componentType: 5126,
			count: uvOut.length / 2,
			type: "VEC2",
		});
		prim.attributes.TEXCOORD_0 = uvAcc;
	}
	json.buffers[0].byteLength = working.length + extra.length;
	return {
		bytes: serializeGlb(json, concat(working, extra)),
		husk: false,
		open: solid.open,
		capped: solid.capped,
		plate,
		score: solid.score,
	};
}

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function concatPad(bin) {
	const p = pad4(bin.length);
	return p ? concat(bin, new Uint8Array(p)) : bin;
}
