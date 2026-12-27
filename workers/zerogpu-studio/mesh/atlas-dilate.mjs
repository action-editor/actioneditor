/**
 * TRELLIS ProcessMesh UV-splits into hundreds of tiny atlas charts. Mipmaps
 * and our xyz-only weld then show those chart edges as lines on the mesh.
 * Rasterize UV occupancy, dilate island borders, keep the same UVs.
 */

import { deflateSync, inflateSync } from "node:zlib";
import { parseGlb, serializeGlb } from "./viseme-morphs.mjs";
import { LEG_HIP_FRAC, faceBoxFromPhotoCrop, readIndices } from "./split-character-legs.mjs";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function pngCrc(type, data) {
	const buf = new Uint8Array(4 + data.length);
	buf[0] = type.charCodeAt(0);
	buf[1] = type.charCodeAt(1);
	buf[2] = type.charCodeAt(2);
	buf[3] = type.charCodeAt(3);
	buf.set(data, 4);
	let crc = ~0 >>> 0;
	const table = pngCrc.table || (pngCrc.table = makeCrcTable());
	for (let i = 0; i < buf.length; i++) {
		crc = table[(crc ^ buf[i]) & 255] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function makeCrcTable() {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
}

function u32be(b, o) {
	return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function paeth(a, b, c) {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	if (pb <= pc) return b;
	return c;
}

export function decodePng8(bytes) {
	const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	for (let i = 0; i < 8; i++) {
		if (b[i] !== PNG_SIG[i]) throw new Error("not a PNG");
	}
	let off = 8;
	let width = 0;
	let height = 0;
	let bitDepth = 8;
	let colorType = 6;
	const idat = [];
	while (off + 12 <= b.length) {
		const len = u32be(b, off);
		const type = String.fromCharCode(b[off + 4], b[off + 5], b[off + 6], b[off + 7]);
		const data = b.subarray(off + 8, off + 8 + len);
		if (type === "IHDR") {
			width = u32be(data, 0);
			height = u32be(data, 4);
			bitDepth = data[8];
			colorType = data[9];
		} else if (type === "IDAT") {
			idat.push(data);
		} else if (type === "IEND") break;
		off += 12 + len;
	}
	if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
		throw new Error(`unsupported PNG ${bitDepth}/${colorType}`);
	}
	const channels = colorType === 6 ? 4 : 3;
	const fused = new Uint8Array(idat.reduce((n, p) => n + p.length, 0));
	let woff = 0;
	for (const p of idat) {
		fused.set(p, woff);
		woff += p.length;
	}
	const raw = inflateSync(fused);
	const stride = width * channels;
	const rgba = new Uint8Array(width * height * 4);
	let src = 0;
	const prev = new Uint8Array(stride);
	const row = new Uint8Array(stride);
	for (let y = 0; y < height; y++) {
		const filter = raw[src++];
		for (let x = 0; x < stride; x++) {
			const cur = raw[src++];
			const a = x >= channels ? row[x - channels] : 0;
			const b = prev[x];
			const c = x >= channels ? prev[x - channels] : 0;
			let val = cur;
			if (filter === 1) val = (cur + a) & 255;
			else if (filter === 2) val = (cur + b) & 255;
			else if (filter === 3) val = (cur + ((a + b) >> 1)) & 255;
			else if (filter === 4) val = (cur + paeth(a, b, c)) & 255;
			row[x] = val;
		}
		for (let x = 0; x < width; x++) {
			const o = (y * width + x) * 4;
			if (channels === 4) {
				rgba[o] = row[x * 4];
				rgba[o + 1] = row[x * 4 + 1];
				rgba[o + 2] = row[x * 4 + 2];
				rgba[o + 3] = row[x * 4 + 3];
			} else {
				rgba[o] = row[x * 3];
				rgba[o + 1] = row[x * 3 + 1];
				rgba[o + 2] = row[x * 3 + 2];
				rgba[o + 3] = 255;
			}
		}
		prev.set(row);
	}
	return { width, height, rgba };
}

function putChunk(out, offset, type, data) {
	const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
	view.setUint32(offset, data.length, false);
	out[offset + 4] = type.charCodeAt(0);
	out[offset + 5] = type.charCodeAt(1);
	out[offset + 6] = type.charCodeAt(2);
	out[offset + 7] = type.charCodeAt(3);
	out.set(data, offset + 8);
	const crc = pngCrc(type, data);
	view.setUint32(offset + 8 + data.length, crc, false);
	return offset + 12 + data.length;
}

export function encodePngRgba(width, height, rgba) {
	const stride = width * 4;
	const raw = new Uint8Array((stride + 1) * height);
	for (let y = 0; y < height; y++) {
		raw[y * (stride + 1)] = 0;
		raw.set(rgba.subarray(y * stride, y * stride + stride), y * (stride + 1) + 1);
	}
	const idat = deflateSync(raw, { level: 6 });
	const ihdr = new Uint8Array(13);
	const dv = new DataView(ihdr.buffer);
	dv.setUint32(0, width, false);
	dv.setUint32(4, height, false);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const out = new Uint8Array(8 + 25 + 12 + idat.length + 12);
	out.set(PNG_SIG, 0);
	let off = 8;
	off = putChunk(out, off, "IHDR", ihdr);
	off = putChunk(out, off, "IDAT", idat);
	putChunk(out, off, "IEND", new Uint8Array(0));
	return out;
}

function uvToX(uv, width) {
	return Math.min(width - 1, Math.max(0, Math.round(uv * (width - 1))));
}

/** glTF / three.js GLTFLoader (flipY=false): v=0 is the first PNG row. */
function uvToY(uv, height) {
	return Math.min(height - 1, Math.max(0, Math.round(uv * (height - 1))));
}

/** TRELLIS RasterizePBR stores v=0 at the bottom of the PNG. */
function trellisUvToY(uv, height) {
	return Math.min(height - 1, Math.max(0, Math.round((1 - uv) * (height - 1))));
}

function triUvSpan(u, v, ia, ib, ic) {
	return Math.max(
		Math.max(u[ia], u[ib], u[ic]) - Math.min(u[ia], u[ib], u[ic]),
		Math.max(v[ia], v[ib], v[ic]) - Math.min(v[ia], v[ib], v[ic]),
	);
}

function sampleBilinear(rgba, width, height, fu, fv) {
	const x = Math.min(width - 1, Math.max(0, fu * (width - 1)));
	const y = Math.min(height - 1, Math.max(0, fv * (height - 1)));
	const x0 = Math.floor(x);
	const y0 = Math.floor(y);
	const x1 = Math.min(width - 1, x0 + 1);
	const y1 = Math.min(height - 1, y0 + 1);
	const tx = x - x0;
	const ty = y - y0;
	const i00 = (y0 * width + x0) * 4;
	const i10 = (y0 * width + x1) * 4;
	const i01 = (y1 * width + x0) * 4;
	const i11 = (y1 * width + x1) * 4;
	const r =
		(rgba[i00] * (1 - tx) + rgba[i10] * tx) * (1 - ty) +
		(rgba[i01] * (1 - tx) + rgba[i11] * tx) * ty;
	const g =
		(rgba[i00 + 1] * (1 - tx) + rgba[i10 + 1] * tx) * (1 - ty) +
		(rgba[i01 + 1] * (1 - tx) + rgba[i11 + 1] * tx) * ty;
	const b =
		(rgba[i00 + 2] * (1 - tx) + rgba[i10 + 2] * tx) * (1 - ty) +
		(rgba[i01 + 2] * (1 - tx) + rgba[i11 + 2] * tx) * ty;
	return [r, g, b];
}

/**
 * Island triangles that still share silhouette verts with body charts span
 * the whole atlas and smear TRELLIS sides/calves. Clone the mixed verts so
 * each chart stays local in UV.
 */
export function detachRemappedVerts(positions, u, v, indices, mask, normals = null) {
	const pos = Array.from(positions);
	const uu = Array.from(u);
	const vv = Array.from(v);
	const nrm = normals ? Array.from(normals) : null;
	const marked = Array.from(mask, (x) => (x ? 1 : 0));
	const idx = Uint32Array.from(indices);
	const clones = new Map();
	const triCount = Math.floor(idx.length / 3);
	let added = 0;
	for (let t = 0; t < triCount; t++) {
		const ia = idx[t * 3];
		const ib = idx[t * 3 + 1];
		const ic = idx[t * 3 + 2];
		const count = marked[ia] + marked[ib] + marked[ic];
		if (count === 0 || count === 3) continue;
		for (let k = 0; k < 3; k++) {
			const i = idx[t * 3 + k];
			if (marked[i]) continue;
			let j = clones.get(i);
			if (j == null) {
				j = pos.length / 3;
				pos.push(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
				uu.push(uu[i]);
				vv.push(vv[i]);
				if (nrm) nrm.push(nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]);
				marked.push(1);
				clones.set(i, j);
				added += 1;
			}
			idx[t * 3 + k] = j;
		}
	}
	return {
		positions: new Float32Array(pos),
		u: new Float32Array(uu),
		v: new Float32Array(vv),
		indices: idx,
		normals: nrm ? new Float32Array(nrm) : null,
		mask: Uint8Array.from(marked),
		added,
	};
}

export function rasterizeUvOccupancy(u, v, indices, width, height) {
	const occ = new Uint8Array(width * height);
	const triCount = Math.floor(indices.length / 3);
	const toX = (uv) => uvToX(uv, width);
	const toY = (uv) => uvToY(uv, height);
	for (let t = 0; t < triCount; t++) {
		const ia = indices[t * 3];
		const ib = indices[t * 3 + 1];
		const ic = indices[t * 3 + 2];
		const xs = [toX(u[ia]), toX(u[ib]), toX(u[ic])];
		const ys = [toY(v[ia]), toY(v[ib]), toY(v[ic])];
		const minX = Math.min(...xs);
		const maxX = Math.max(...xs);
		const minY = Math.min(...ys);
		const maxY = Math.max(...ys);
		const ax = xs[0];
		const ay = ys[0];
		const bx = xs[1];
		const by = ys[1];
		const cx = xs[2];
		const cy = ys[2];
		if (triUvSpan(u, v, ia, ib, ic) > 0.22) continue;
		const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
		if (area === 0) {
			occ[ys[0] * width + xs[0]] = 1;
			continue;
		}
		for (let y = minY; y <= maxY; y++) {
			for (let x = minX; x <= maxX; x++) {
				const w0 = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
				const w1 = (cx - bx) * (y - by) - (cy - by) * (x - bx);
				const w2 = (ax - cx) * (y - cy) - (ay - cy) * (x - cx);
				if (
					(w0 >= 0 && w1 >= 0 && w2 >= 0) ||
					(w0 <= 0 && w1 <= 0 && w2 <= 0)
				) {
					occ[y * width + x] = 1;
				}
			}
		}
	}
	return occ;
}

/**
 * A wide torso must not widen the face window. X limits are measured from
 * verts already in the Y band being painted, not the full AABB.
 */
function bandX(positions, minY, maxY) {
	let lo = Infinity;
	let hi = -Infinity;
	const n = positions.length / 3;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y < minY || y > maxY) continue;
		const x = positions[i * 3];
		if (x < lo) lo = x;
		if (x > hi) hi = x;
	}
	if (!Number.isFinite(lo)) return { mid: NaN, span: 0, lo, hi };
	return { mid: (lo + hi) * 0.5, span: Math.max(hi - lo, 1e-6), lo, hi };
}

function exclusiveFrontMask(pos, idx, opts = {}) {
	const n = pos.length / 3;
	const y0 = opts.y0;
	const y1 = opts.y1;
	const midX = opts.midX;
	const xPad = opts.xPad;
	const frontZ = opts.frontZ;
	const nzMin = opts.nzMin ?? 0.12;
	const nxMax = opts.nxMax ?? 1;
	const exclude = opts.exclude;
	const frontHits = new Uint16Array(n);
	const allHits = new Uint16Array(n);
	const triCount = Math.floor(idx.length / 3);
	for (let t = 0; t < triCount; t++) {
		const ia = idx[t * 3];
		const ib = idx[t * 3 + 1];
		const ic = idx[t * 3 + 2];
		allHits[ia] += 1;
		allHits[ib] += 1;
		allHits[ic] += 1;
		if (exclude?.[ia] && exclude[ib] && exclude[ic]) continue;
		const cy = (pos[ia * 3 + 1] + pos[ib * 3 + 1] + pos[ic * 3 + 1]) / 3;
		if (cy < y0 || cy > y1) continue;
		const cx = (pos[ia * 3] + pos[ib * 3] + pos[ic * 3]) / 3;
		if (Math.abs(cx - midX) > xPad) continue;
		const cz = (pos[ia * 3 + 2] + pos[ib * 3 + 2] + pos[ic * 3 + 2]) / 3;
		if (cz < frontZ) continue;
		const ax = pos[ia * 3];
		const ay = pos[ia * 3 + 1];
		const az = pos[ia * 3 + 2];
		const bx = pos[ib * 3];
		const by = pos[ib * 3 + 1];
		const bz = pos[ib * 3 + 2];
		const cxp = pos[ic * 3];
		const cyp = pos[ic * 3 + 1];
		const czp = pos[ic * 3 + 2];
		const e1x = bx - ax;
		const e1y = by - ay;
		const e1z = bz - az;
		const e2x = cxp - ax;
		const e2y = cyp - ay;
		const e2z = czp - az;
		const nx = e1y * e2z - e1z * e2y;
		const ny = e1z * e2x - e1x * e2z;
		const nz = e1x * e2y - e1y * e2x;
		const mag = Math.hypot(nx, ny, nz) || 1;
		if (nz / mag < nzMin) continue;
		if (Math.abs(nx / mag) > nxMax) continue;
		frontHits[ia] += 1;
		frontHits[ib] += 1;
		frontHits[ic] += 1;
	}
	const exclusive = opts.exclusive !== false;
	const mask = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		if (exclude?.[i]) continue;
		if (frontHits[i] <= 0) continue;
		if (exclusive && frontHits[i] !== allHits[i]) continue;
		mask[i] = 1;
	}
	return mask;
}

function exclusiveSideMask(pos, idx, opts = {}) {
	const n = pos.length / 3;
	const side = opts.side === "right" ? "right" : "left";
	const y0 = opts.y0;
	const y1 = opts.y1;
	const midX = opts.midX;
	const nxMin = opts.nxMin ?? 0.18;
	const nzMax = opts.nzMax ?? 0.92;
	const exclude = opts.exclude;
	const hits = new Uint16Array(n);
	const allHits = new Uint16Array(n);
	const triCount = Math.floor(idx.length / 3);
	for (let t = 0; t < triCount; t++) {
		const ia = idx[t * 3];
		const ib = idx[t * 3 + 1];
		const ic = idx[t * 3 + 2];
		allHits[ia] += 1;
		allHits[ib] += 1;
		allHits[ic] += 1;
		if (exclude?.[ia] && exclude[ib] && exclude[ic]) continue;
		const cy = (pos[ia * 3 + 1] + pos[ib * 3 + 1] + pos[ic * 3 + 1]) / 3;
		if (cy < y0 || cy > y1) continue;
		const cx = (pos[ia * 3] + pos[ib * 3] + pos[ic * 3]) / 3;
		if (side === "left" ? cx > midX : cx < midX) continue;
		const ax = pos[ia * 3];
		const ay = pos[ia * 3 + 1];
		const az = pos[ia * 3 + 2];
		const bx = pos[ib * 3];
		const by = pos[ib * 3 + 1];
		const bz = pos[ib * 3 + 2];
		const cxp = pos[ic * 3];
		const cyp = pos[ic * 3 + 1];
		const czp = pos[ic * 3 + 2];
		const e1x = bx - ax;
		const e1y = by - ay;
		const e1z = bz - az;
		const e2x = cxp - ax;
		const e2y = cyp - ay;
		const e2z = czp - az;
		const nx = e1y * e2z - e1z * e2y;
		const nz = e1x * e2y - e1y * e2x;
		const mag = Math.hypot(nx, e1z * e2x - e1x * e2z, nz) || 1;
		const facingNx = nx / mag;
		const facingNz = nz / mag;
		if (Math.abs(facingNz) > nzMax) continue;
		if (side === "left" ? facingNx > -nxMin : facingNx < nxMin) continue;
		hits[ia] += 1;
		hits[ib] += 1;
		hits[ic] += 1;
	}
	const exclusive = opts.exclusive !== false;
	const mask = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		if (exclude?.[i]) continue;
		if (hits[i] <= 0) continue;
		if (exclusive && hits[i] !== allHits[i]) continue;
		mask[i] = 1;
	}
	return mask;
}

function exclusiveBackMask(pos, idx, opts = {}) {
	const n = pos.length / 3;
	const y0 = opts.y0;
	const y1 = opts.y1;
	const nzMin = opts.nzMin ?? 0.32;
	const exclude = opts.exclude;
	const hits = new Uint16Array(n);
	const allHits = new Uint16Array(n);
	const triCount = Math.floor(idx.length / 3);
	for (let t = 0; t < triCount; t++) {
		const ia = idx[t * 3];
		const ib = idx[t * 3 + 1];
		const ic = idx[t * 3 + 2];
		allHits[ia] += 1;
		allHits[ib] += 1;
		allHits[ic] += 1;
		if (exclude?.[ia] && exclude[ib] && exclude[ic]) continue;
		const cy = (pos[ia * 3 + 1] + pos[ib * 3 + 1] + pos[ic * 3 + 1]) / 3;
		if (cy < y0 || cy > y1) continue;
		const ax = pos[ia * 3];
		const ay = pos[ia * 3 + 1];
		const az = pos[ia * 3 + 2];
		const bx = pos[ib * 3];
		const by = pos[ib * 3 + 1];
		const bz = pos[ib * 3 + 2];
		const cxp = pos[ic * 3];
		const cyp = pos[ic * 3 + 1];
		const czp = pos[ic * 3 + 2];
		const e1x = bx - ax;
		const e1y = by - ay;
		const e1z = bz - az;
		const e2x = cxp - ax;
		const e2y = cyp - ay;
		const e2z = czp - az;
		const nz = e1x * e2y - e1y * e2x;
		const mag = Math.hypot(e1y * e2z - e1z * e2y, e1z * e2x - e1x * e2z, nz) || 1;
		if (nz / mag > -nzMin) continue;
		hits[ia] += 1;
		hits[ib] += 1;
		hits[ic] += 1;
	}
	const exclusive = opts.exclusive !== false;
	const mask = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		if (exclude?.[i]) continue;
		if (hits[i] <= 0) continue;
		if (exclusive && hits[i] !== allHits[i]) continue;
		mask[i] = 1;
	}
	return mask;
}

function padMask(mask, n) {
	const out = new Uint8Array(n);
	if (mask) out.set(mask.subarray(0, Math.min(mask.length, n)));
	return out;
}

function uvHitsRect(uu, vv, rect) {
	if (!rect || !(rect.w > 0) || !(rect.h > 0)) return false;
	return (
		uu >= rect.u0 &&
		uu <= rect.u0 + rect.w &&
		vv >= rect.v0 &&
		vv <= rect.v0 + rect.h
	);
}

export function packedIslandRects(packed) {
	if (!packed) return [];
	const rects = [];
	const add = (u0, v0, w, h, count) => {
		if (!(w > 0) || !(h > 0)) return;
		if (count != null && count < 3) return;
		rects.push({ u0, v0, w, h });
	};
	add(packed.islandU0, packed.islandV0, packed.islandW, packed.islandH, packed.remapped);
	add(
		packed.bodyIslandU0,
		packed.bodyIslandV0,
		packed.bodyIslandW,
		packed.bodyIslandH,
		packed.bodyCount,
	);
	add(
		packed.leftCalfIslandU0,
		packed.leftCalfIslandV0,
		packed.leftCalfIslandW,
		packed.leftCalfIslandH,
		packed.leftCount,
	);
	add(
		packed.rightCalfIslandU0,
		packed.rightCalfIslandV0,
		packed.rightCalfIslandW,
		packed.rightCalfIslandH,
		packed.rightCount,
	);
	add(
		packed.leftSideIslandU0,
		packed.leftSideIslandV0,
		packed.leftSideIslandW,
		packed.leftSideIslandH,
		packed.leftSideCount,
	);
	add(
		packed.rightSideIslandU0,
		packed.rightSideIslandV0,
		packed.rightSideIslandW,
		packed.rightSideIslandH,
		packed.rightSideCount,
	);
	add(
		packed.backIslandU0,
		packed.backIslandV0,
		packed.backIslandW,
		packed.backIslandH,
		packed.backCount,
	);
	return rects;
}

export function paintPhotoOnHead(
	rgba,
	width,
	height,
	positions,
	u,
	v,
	indices,
	photo,
	opts = {},
) {
	const headFrac = opts.headFrac ?? 0.08;
	const headMaxFrac = opts.headMaxFrac ?? 1;
	const xSpanFrac = opts.xSpanFrac ?? 1;
	const blend = opts.blend ?? 0.9;
	const nzMin = opts.nzMin ?? 0.015;
	const frontOnly = opts.frontOnly !== false;
	const signedNz = opts.signedNz ?? frontOnly;
	const uvSpanLimit = opts.uvSpanLimit ?? 1;
	const n = positions.length / 3;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3];
		const y = positions[i * 3 + 1];
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}
	const spanX = Math.max(maxX - minX, 1e-6);
	const spanY = Math.max(maxY - minY, 1e-6);
	const headMinY = minY + headFrac * spanY;
	const headMaxY = minY + headMaxFrac * spanY;
	const band = bandX(positions, headMinY, headMaxY);
	const midX = Number.isFinite(band.mid) ? band.mid : (minX + maxX) * 0.5;
	const xPad = xSpanFrac * (band.span > 0 ? band.span : spanX) * 0.5;
	let bandMinZ = Infinity;
	let bandMaxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		if (y < headMinY || y > headMaxY) continue;
		const z = positions[i * 3 + 2];
		if (z < bandMinZ) bandMinZ = z;
		if (z > bandMaxZ) bandMaxZ = z;
	}
	const bandSpanZ = Math.max(bandMaxZ - bandMinZ, 0);
	const frontZ = bandSpanZ < 1e-5 ? -Infinity : bandMinZ + 0.42 * bandSpanZ;
	const out = rgba.slice();
	const pw = photo.width;
	const ph = photo.height;
	const pr = photo.rgba;
	const toX = (uv) => uvToX(uv, width);
	const toY = (uv) => uvToY(uv, height);
	const triCount = Math.floor(indices.length / 3);
	for (let t = 0; t < triCount; t++) {
		const ia = indices[t * 3];
		const ib = indices[t * 3 + 1];
		const ic = indices[t * 3 + 2];
		const ay = positions[ia * 3 + 1];
		const by = positions[ib * 3 + 1];
		const cy = positions[ic * 3 + 1];
		const centroidY = (ay + by + cy) / 3;
		if (centroidY < headMinY || centroidY > headMaxY) continue;
		const cu = (u[ia] + u[ib] + u[ic]) / 3;
		const cv = (v[ia] + v[ib] + v[ic]) / 3;
		if (
			opts.skipIslandU0 != null &&
			opts.skipIslandV0 != null &&
			cu >= opts.skipIslandU0 &&
			cv >= opts.skipIslandV0
		) {
			continue;
		}
		if (
			opts.bodyIslandU0 != null &&
			opts.bodyIslandW != null &&
			cu >= opts.bodyIslandU0 &&
			cu <= opts.bodyIslandU0 + opts.bodyIslandW &&
			cv >= (opts.bodyIslandV0 ?? 0) &&
			cv <= (opts.bodyIslandV0 ?? 0) + (opts.bodyIslandH ?? 0)
		) {
			continue;
		}
		if (opts.reservedRects?.some((r) => uvHitsRect(cu, cv, r))) continue;
		const ax = positions[ia * 3];
		const az = positions[ia * 3 + 2];
		const bx = positions[ib * 3];
		const bz = positions[ib * 3 + 2];
		const cx = positions[ic * 3];
		const cz = positions[ic * 3 + 2];
		if (Math.abs((ax + bx + cx) / 3 - midX) > xPad) continue;
		if (frontOnly && (az + bz + cz) / 3 < frontZ) continue;
		const e1x = bx - ax;
		const e1y = by - ay;
		const e1z = bz - az;
		const e2x = cx - ax;
		const e2y = cy - ay;
		const e2z = cz - az;
		const nx = e1y * e2z - e1z * e2y;
		const ny = e1z * e2x - e1x * e2z;
		const nz = e1x * e2y - e1y * e2x;
		const mag = Math.hypot(nx, ny, nz) || 1;
		const facingNz = nz / mag;
		if (signedNz ? facingNz < nzMin : Math.abs(facingNz) < nzMin) continue;
		if (triUvSpan(u, v, ia, ib, ic) > uvSpanLimit) continue;
		const uxs = [toX(u[ia]), toX(u[ib]), toX(u[ic])];
		const uys = [toY(v[ia]), toY(v[ib]), toY(v[ic])];
		const minUX = Math.min(...uxs);
		const maxUX = Math.max(...uxs);
		const minUY = Math.min(...uys);
		const maxUY = Math.max(...uys);
		const A0x = uxs[0];
		const A0y = uys[0];
		const v0x = uxs[1] - A0x;
		const v0y = uys[1] - A0y;
		const v1x = uxs[2] - A0x;
		const v1y = uys[2] - A0y;
		const d00 = v0x * v0x + v0y * v0y;
		const d01 = v0x * v1x + v0y * v1y;
		const d11 = v1x * v1x + v1y * v1y;
		const denom = d00 * d11 - d01 * d01;
		if (Math.abs(denom) < 1e-8) continue;
		for (let py = minUY; py <= maxUY; py++) {
			for (let px = minUX; px <= maxUX; px++) {
				const v2x = px - A0x;
				const v2y = py - A0y;
				const d20 = v2x * v0x + v2y * v0y;
				const d21 = v2x * v1x + v2y * v1y;
				const bw = (d11 * d20 - d01 * d21) / denom;
				const bh = (d00 * d21 - d01 * d20) / denom;
				const bu = 1 - bw - bh;
				if (bu < -0.02 || bw < -0.02 || bh < -0.02) continue;
				const wx = ax * bu + bx * bw + cx * bh;
				const wy = ay * bu + by * bw + cy * bh;
				const sample = projectWorldToPhoto(wx, wy, { minX, maxX, minY, maxY }, photo);
				const photoX = sample.x;
				const photoY = sample.y;
				const si = (photoY * pw + photoX) * 4;
				if (pr[si + 3] < 8) continue;
				const facing = Math.min(1, Math.max(0, (facingNz - nzMin) / 0.45));
				const wBlend = blend * (0.45 + 0.55 * facing);
				const i = (py * width + px) * 4;
				out[i] = Math.round(pr[si] * wBlend + out[i] * (1 - wBlend));
				out[i + 1] = Math.round(pr[si + 1] * wBlend + out[i + 1] * (1 - wBlend));
				out[i + 2] = Math.round(pr[si + 2] * wBlend + out[i + 2] * (1 - wBlend));
				out[i + 3] = 255;
			}
		}
	}
	return out;
}

/**
 * Project a left or right still onto outward side-facing triangles. Front
 * islands stay the front photo; this only covers the brown TRELLIS charts
 * where the still had no view.
 */
export function paintPhotoOnSide(
	rgba,
	width,
	height,
	positions,
	u,
	v,
	indices,
	photo,
	opts = {},
) {
	if (!photo?.rgba?.length) return rgba;
	const side = opts.side === "right" ? "right" : "left";
	const nxMin = opts.nxMin ?? 0.32;
	const blend = opts.blend ?? 1;
	const uvSpanLimit = opts.uvSpanLimit ?? 1;
	const n = positions.length / 3;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let minZ = Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < n; i++) {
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
	const spanY = Math.max(maxY - minY, 1e-6);
	const spanZ = Math.max(maxZ - minZ, 1e-6);
	const midX = (minX + maxX) * 0.5;
	const out = rgba.slice();
	const pw = photo.width;
	const ph = photo.height;
	const pr = photo.rgba;
	const toX = (uv) => uvToX(uv, width);
	const toY = (uv) => uvToY(uv, height);
	const triCount = Math.floor(indices.length / 3);
	for (let t = 0; t < triCount; t++) {
		const ia = indices[t * 3];
		const ib = indices[t * 3 + 1];
		const ic = indices[t * 3 + 2];
		const cu = (u[ia] + u[ib] + u[ic]) / 3;
		const cv = (v[ia] + v[ib] + v[ic]) / 3;
		if (
			opts.skipIslandU0 != null &&
			opts.skipIslandV0 != null &&
			cu >= opts.skipIslandU0 &&
			cv >= opts.skipIslandV0
		) {
			continue;
		}
		if (
			opts.bodyIslandU0 != null &&
			opts.bodyIslandW != null &&
			cu >= opts.bodyIslandU0 &&
			cu <= opts.bodyIslandU0 + opts.bodyIslandW &&
			cv >= (opts.bodyIslandV0 ?? 0) &&
			cv <= (opts.bodyIslandV0 ?? 0) + (opts.bodyIslandH ?? 0)
		) {
			continue;
		}
		if (opts.reservedRects?.some((r) => uvHitsRect(cu, cv, r))) continue;
		const ax = positions[ia * 3];
		const ay = positions[ia * 3 + 1];
		const az = positions[ia * 3 + 2];
		const bx = positions[ib * 3];
		const by = positions[ib * 3 + 1];
		const bz = positions[ib * 3 + 2];
		const cx = positions[ic * 3];
		const cy = positions[ic * 3 + 1];
		const cz = positions[ic * 3 + 2];
		const centroidX = (ax + bx + cx) / 3;
		if (side === "left" ? centroidX > midX : centroidX < midX) continue;
		const e1x = bx - ax;
		const e1y = by - ay;
		const e1z = bz - az;
		const e2x = cx - ax;
		const e2y = cy - ay;
		const e2z = cz - az;
		const nx = e1y * e2z - e1z * e2y;
		const ny = e1z * e2x - e1x * e2z;
		const nz = e1x * e2y - e1y * e2x;
		const mag = Math.hypot(nx, ny, nz) || 1;
		const facingNx = nx / mag;
		const facingNz = nz / mag;
		if (Math.abs(facingNz) > 0.55) continue;
		if (side === "left" ? facingNx > -nxMin : facingNx < nxMin) continue;
		if (triUvSpan(u, v, ia, ib, ic) > uvSpanLimit) continue;
		const uxs = [toX(u[ia]), toX(u[ib]), toX(u[ic])];
		const uys = [toY(v[ia]), toY(v[ib]), toY(v[ic])];
		const minUX = Math.min(...uxs);
		const maxUX = Math.max(...uxs);
		const minUY = Math.min(...uys);
		const maxUY = Math.max(...uys);
		const A0x = uxs[0];
		const A0y = uys[0];
		const v0x = uxs[1] - A0x;
		const v0y = uys[1] - A0y;
		const v1x = uxs[2] - A0x;
		const v1y = uys[2] - A0y;
		const d00 = v0x * v0x + v0y * v0y;
		const d01 = v0x * v1x + v0y * v1y;
		const d11 = v1x * v1x + v1y * v1y;
		const denom = d00 * d11 - d01 * d01;
		if (Math.abs(denom) < 1e-8) continue;
		for (let py = minUY; py <= maxUY; py++) {
			for (let px = minUX; px <= maxUX; px++) {
				const v2x = px - A0x;
				const v2y = py - A0y;
				const d20 = v2x * v0x + v2y * v0y;
				const d21 = v2x * v1x + v2y * v1y;
				const bw = (d11 * d20 - d01 * d21) / denom;
				const bh = (d00 * d21 - d01 * d20) / denom;
				const bu = 1 - bw - bh;
				if (bu < -0.02 || bw < -0.02 || bh < -0.02) continue;
				const wy = ay * bu + by * bw + cy * bh;
				const wz = az * bu + bz * bw + cz * bh;
				const fu = side === "left" ? (maxZ - wz) / spanZ : (wz - minZ) / spanZ;
				const fv = 1 - (wy - minY) / spanY;
				const crop = resolveFigureCrop(photo) ?? { u0: 0.08, v0: 0.005, u1: 0.92, v1: 0.99 };
				const photoX = Math.min(
					pw - 1,
					Math.max(0, Math.round((crop.u0 + fu * (crop.u1 - crop.u0)) * (pw - 1))),
				);
				const photoY = Math.min(
					ph - 1,
					Math.max(0, Math.round((crop.v0 + fv * (crop.v1 - crop.v0)) * (ph - 1))),
				);
				const si = (photoY * pw + photoX) * 4;
				if (pr[si + 3] < 8) continue;
				const facing = Math.min(1, Math.max(0, (Math.abs(facingNx) - nxMin) / 0.45));
				const wBlend = blend * (0.5 + 0.5 * facing);
				const i = (py * width + px) * 4;
				out[i] = Math.round(pr[si] * wBlend + out[i] * (1 - wBlend));
				out[i + 1] = Math.round(pr[si + 1] * wBlend + out[i + 1] * (1 - wBlend));
				out[i + 2] = Math.round(pr[si + 2] * wBlend + out[i + 2] * (1 - wBlend));
				out[i + 3] = 255;
			}
		}
	}
	return out;
}

export function blendSeamColors(rgba, width, height, positions, u, v, opts = {}) {
	const radius = Math.max(0, opts.radius ?? 3);
	const islandU0 = opts.islandU0 ?? 0.64;
	const islandV0 = opts.islandV0 ?? 0.64;
	const bodyU0 = opts.bodyIslandU0;
	const bodyV0 = opts.bodyIslandV0;
	const bodyU1 = bodyU0 != null ? bodyU0 + (opts.bodyIslandW ?? 0) : null;
	const bodyV1 = bodyV0 != null ? bodyV0 + (opts.bodyIslandH ?? 0) : null;
	const extraRects = opts.reservedRects ?? [];
	const onIslandUv = (uu, vv) => {
		if (uu >= islandU0 && vv >= islandV0) return true;
		if (
			bodyU1 != null &&
			uu >= bodyU0 &&
			uu <= bodyU1 &&
			vv >= bodyV0 &&
			vv <= bodyV1
		) {
			return true;
		}
		for (const r of extraRects) {
			if (
				uu >= r.u0 &&
				uu <= r.u0 + r.w &&
				vv >= r.v0 &&
				vv <= r.v0 + r.h
			) {
				return true;
			}
		}
		return false;
	};
	const n = positions.length / 3;
	const groups = new Map();
	for (let i = 0; i < n; i++) {
		const k = `${positions[i * 3].toFixed(4)}|${positions[i * 3 + 1].toFixed(4)}|${positions[i * 3 + 2].toFixed(4)}`;
		if (!groups.has(k)) groups.set(k, []);
		groups.get(k).push(i);
	}
	const toX = (uv) => uvToX(uv, width);
	const toY = (uv) => uvToY(uv, height);
	const out = rgba.slice();
	for (const idxs of groups.values()) {
		if (idxs.length < 2) continue;
		let inIsland = 0;
		for (const i of idxs) {
			if (onIslandUv(u[i], v[i])) inIsland += 1;
		}
		if (inIsland > 0 && inIsland < idxs.length) {
			let islandR = 0;
			let islandG = 0;
			let islandB = 0;
			let islandN = 0;
			let bodyR = 0;
			let bodyG = 0;
			let bodyB = 0;
			let bodyN = 0;
			const islandPx = [];
			const bodyPx = [];
			for (const i of idxs) {
				const x = toX(u[i]);
				const y = toY(v[i]);
				const o = (y * width + x) * 4;
				const onFace = onIslandUv(u[i], v[i]);
				if (onFace) {
					islandR += out[o];
					islandG += out[o + 1];
					islandB += out[o + 2];
					islandN += 1;
					islandPx.push([x, y]);
				} else {
					bodyR += out[o];
					bodyG += out[o + 1];
					bodyB += out[o + 2];
					bodyN += 1;
					bodyPx.push([x, y]);
				}
			}
			if (!islandN || !bodyN) continue;
			islandR /= islandN;
			islandG /= islandN;
			islandB /= islandN;
			bodyR /= bodyN;
			bodyG /= bodyN;
			bodyB /= bodyN;
			const fade = 0.62;
			const ir = Math.round(islandR * fade + bodyR * (1 - fade));
			const ig = Math.round(islandG * fade + bodyG * (1 - fade));
			const ib = Math.round(islandB * fade + bodyB * (1 - fade));
			const seamR = Math.max(1, Math.min(radius, 3));
			for (const [x, y] of [...islandPx, ...bodyPx]) {
				for (let dy = -seamR; dy <= seamR; dy++) {
					for (let dx = -seamR; dx <= seamR; dx++) {
						const px = x + dx;
						const py = y + dy;
						if (px < 0 || py < 0 || px >= width || py >= height) continue;
						const o = (py * width + px) * 4;
						out[o] = ir;
						out[o + 1] = ig;
						out[o + 2] = ib;
						out[o + 3] = 255;
					}
				}
			}
			continue;
		}
		let r = 0;
		let g = 0;
		let b = 0;
		const pixels = [];
		for (const i of idxs) {
			const x = toX(u[i]);
			const y = toY(v[i]);
			const o = (y * width + x) * 4;
			r += out[o];
			g += out[o + 1];
			b += out[o + 2];
			pixels.push([x, y]);
		}
		const c = idxs.length;
		r = Math.round(r / c);
		g = Math.round(g / c);
		b = Math.round(b / c);
		for (const [x, y] of pixels) {
			for (let dy = -radius; dy <= radius; dy++) {
				for (let dx = -radius; dx <= radius; dx++) {
					const px = x + dx;
					const py = y + dy;
					if (px < 0 || py < 0 || px >= width || py >= height) continue;
					const o = (py * width + px) * 4;
					out[o] = r;
					out[o + 1] = g;
					out[o + 2] = b;
					out[o + 3] = 255;
				}
			}
		}
	}
	return out;
}

/**
 * TRELLIS ProcessMesh splits the face into dozens of UV charts; those edges
 * read as puppet lines. Shrink existing charts into the lower-left of the
 * atlas and give front-head verts one rectangular island mapped from XY so
 * photo paint is continuous.
 * @returns {{
 *   rgba: Uint8Array,
 *   u: Float32Array,
 *   v: Float32Array,
 *   positions: Float32Array,
 *   indices: Uint32Array | number[],
 *   normals: Float32Array | null,
 *   duplicated: number,
 *   remapped: number,
 *   scale: number,
 *   islandU0: number,
 *   islandV0: number,
 *   islandW: number,
 *   islandH: number,
 *   faceMinX: number,
 *   faceMinY: number,
 *   faceSpanX: number,
 *   faceSpanY: number,
 *   bodyIslandU0: number,
 *   bodyIslandV0: number,
 *   bodyIslandW: number,
 *   bodyIslandH: number,
 *   bodyMinX: number,
 *   bodyMinY: number,
 *   bodySpanX: number,
 *   bodySpanY: number,
 *   bodyCount: number,
 *   leftCalfIslandU0: number,
 *   leftCalfIslandV0: number,
 *   leftCalfIslandW: number,
 *   leftCalfIslandH: number,
 *   leftMinX: number,
 *   leftMinY: number,
 *   leftSpanX: number,
 *   leftSpanY: number,
 *   leftCount: number,
 *   rightCalfIslandU0: number,
 *   rightCalfIslandV0: number,
 *   rightCalfIslandW: number,
 *   rightCalfIslandH: number,
 *   rightMinX: number,
 *   rightMinY: number,
 *   rightSpanX: number,
 *   rightSpanY: number,
 *   rightCount: number,
 *   leftSideIslandU0: number,
 *   leftSideIslandV0: number,
 *   leftSideIslandW: number,
 *   leftSideIslandH: number,
 *   leftSideMinZ: number,
 *   leftSideMinY: number,
 *   leftSideSpanZ: number,
 *   leftSideSpanY: number,
 *   leftSideCount: number,
 *   rightSideIslandU0: number,
 *   rightSideIslandV0: number,
 *   rightSideIslandW: number,
 *   rightSideIslandH: number,
 *   rightSideMinZ: number,
 *   rightSideMinY: number,
 *   rightSideSpanZ: number,
 *   rightSideSpanY: number,
 *   rightSideCount: number,
 *   backIslandU0: number,
 *   backIslandV0: number,
 *   backIslandW: number,
 *   backIslandH: number,
 *   backMinX: number,
 *   backMinY: number,
 *   backSpanX: number,
 *   backSpanY: number,
 *   backCount: number,
 * }}
 */
export function packFrontFaceIsland(rgba, width, height, positions, u, v, indices, opts = {}) {
	const scale = opts.scale ?? 0.62;
	const headFrac = opts.headFrac ?? 0.78;
	const headMaxFrac = opts.headMaxFrac ?? 0.98;
	const xSpanFrac = opts.xSpanFrac ?? 0.42;
	const nzMin = opts.nzMin ?? 0.12;
	const hipFrac = opts.hipFrac ?? LEG_HIP_FRAC;
	let pos = positions;
	let uu = u;
	let vv = v;
	let idx = indices;
	let nrm = opts.normals ?? null;
	let n = pos.length / 3;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let minZ = Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const x = pos[i * 3];
		const y = pos[i * 3 + 1];
		const z = pos[i * 3 + 2];
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
		if (z < minZ) minZ = z;
		if (z > maxZ) maxZ = z;
	}
	const spanX = Math.max(maxX - minX, 1e-6);
	const spanY = Math.max(maxY - minY, 1e-6);
	const crop = opts.faceCrop ?? resolveFaceCrop(opts.photo);
	const photoFace = faceBoxFromPhotoCrop({ minX, maxX, minY, maxY }, crop);
	const headMinY = photoFace?.minY ?? minY + headFrac * spanY;
	const headMaxY = photoFace?.maxY ?? minY + headMaxFrac * spanY;
	const hipY = minY + hipFrac * spanY;
	const bodyCrop = resolveBodyCrop(opts.photo);
	let torsoMinY = minY + 0.36 * spanY;
	let torsoMaxY = 0;
	if (bodyCrop) {
		torsoMinY = minY + (1 - bodyCrop.v1) * spanY;
	}
	const band = bandX(pos, headMinY, headMaxY);
	const midX = photoFace
		? (photoFace.minX + photoFace.maxX) * 0.5
		: Number.isFinite(band.mid)
			? band.mid
			: (minX + maxX) * 0.5;
	const xPad = photoFace
		? Math.max((photoFace.maxX - photoFace.minX) * 0.5, 1e-4)
		: xSpanFrac * (band.span > 0 ? band.span : spanX) * 0.5;
	let headMinZ = Infinity;
	let headMaxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const y = pos[i * 3 + 1];
		if (y < headMinY || y > headMaxY) continue;
		const z = pos[i * 3 + 2];
		if (z < headMinZ) headMinZ = z;
		if (z > headMaxZ) headMaxZ = z;
	}
	const headSpanZ = Math.max(headMaxZ - headMinZ, 0);
	const frontZ = headSpanZ < 1e-5 ? -Infinity : headMinZ + 0.42 * headSpanZ;
	const face = new Uint8Array(n);
	const frontHits = new Uint16Array(n);
	const allHits = new Uint16Array(n);
	const triCount = Math.floor(idx.length / 3);
	for (let t = 0; t < triCount; t++) {
		const ia = idx[t * 3];
		const ib = idx[t * 3 + 1];
		const ic = idx[t * 3 + 2];
		allHits[ia] += 1;
		allHits[ib] += 1;
		allHits[ic] += 1;
		const ay = pos[ia * 3 + 1];
		const by = pos[ib * 3 + 1];
		const cy = pos[ic * 3 + 1];
		const centroidY = (ay + by + cy) / 3;
		if (centroidY < headMinY || centroidY > headMaxY) continue;
		const ax = pos[ia * 3];
		const az = pos[ia * 3 + 2];
		const bx = pos[ib * 3];
		const bz = pos[ib * 3 + 2];
		const cx = pos[ic * 3];
		const cz = pos[ic * 3 + 2];
		const centroidX = (ax + bx + cx) / 3;
		if (Math.abs(centroidX - midX) > xPad) continue;
		if ((az + bz + cz) / 3 < frontZ) continue;
		const e1x = bx - ax;
		const e1y = by - ay;
		const e1z = bz - az;
		const e2x = cx - ax;
		const e2y = cy - ay;
		const e2z = cz - az;
		const nx = e1y * e2z - e1z * e2y;
		const ny = e1z * e2x - e1x * e2z;
		const nz = e1x * e2y - e1y * e2x;
		const mag = Math.hypot(nx, ny, nz) || 1;
		if (Math.abs(nz / mag) < nzMin) continue;
		frontHits[ia] += 1;
		frontHits[ib] += 1;
		frontHits[ic] += 1;
	}
	for (let i = 0; i < n; i++) {
		if (uu[i] >= 8) {
			const y = pos[i * 3 + 1];
			const z = pos[i * 3 + 2];
			const x = pos[i * 3];
			if (
				y >= headMinY &&
				y <= headMaxY &&
				z >= frontZ &&
				Math.abs(x - midX) <= xPad
			) {
				face[i] = 1;
			}
			continue;
		}
		if (frontHits[i] > 0 && frontHits[i] === allHits[i]) face[i] = 1;
	}
	let remapped = 0;
	for (let i = 0; i < n; i++) {
		if (face[i]) remapped += 1;
	}
	if (remapped < 3 && photoFace) {
		return packFrontFaceIsland(rgba, width, height, positions, u, v, indices, {
			...opts,
			faceCrop: null,
			photo: opts.photo ? { ...opts.photo, faceCrop: undefined } : opts.photo,
		});
	}
	if (remapped < 3) {
		return { rgba, u: uu, v: vv, remapped: 0, scale, islandU0: 0, islandV0: 0, islandW: 0, islandH: 0, duplicated: 0 };
	}
	let duplicated = 0;
	const faceDetached = detachRemappedVerts(pos, uu, vv, idx, face, nrm);
	pos = faceDetached.positions;
	uu = faceDetached.u;
	vv = faceDetached.v;
	idx = faceDetached.indices;
	nrm = faceDetached.normals;
	let faceMask = faceDetached.mask;
	duplicated += faceDetached.added;
	n = pos.length / 3;
	torsoMaxY = headMinY;
	if (bodyCrop) {
		torsoMaxY = Math.min(headMinY, minY + (1 - bodyCrop.v0) * spanY);
		if (!(torsoMaxY > torsoMinY + 0.02 * spanY)) {
			torsoMinY = minY + 0.36 * spanY;
			torsoMaxY = headMinY;
		}
	} else {
		torsoMaxY = headMinY;
	}
	const chest = bandX(pos, torsoMinY, torsoMaxY);
	const torsoMid = Number.isFinite(chest.mid) ? chest.mid : midX;
	const torsoPad = 0.92 * (chest.span > 0 ? chest.span : spanX) * 0.5;
	let torsoMinZ = Infinity;
	let torsoMaxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const y = pos[i * 3 + 1];
		if (y < torsoMinY || y > torsoMaxY) continue;
		const z = pos[i * 3 + 2];
		if (z < torsoMinZ) torsoMinZ = z;
		if (z > torsoMaxZ) torsoMaxZ = z;
	}
	const torsoSpanZ = Math.max(torsoMaxZ - torsoMinZ, 0);
	const torsoFrontZ = torsoSpanZ < 0.05 ? -Infinity : torsoMinZ + 0.45 * torsoSpanZ;
	const bodyMask = exclusiveFrontMask(pos, idx, {
		y0: torsoMinY,
		y1: torsoMaxY,
		midX: torsoMid,
		xPad: torsoPad,
		frontZ: torsoFrontZ,
		nzMin,
		nxMax: 0.32,
		exclude: faceMask,
	});
	const bodyDetached = detachRemappedVerts(pos, uu, vv, idx, bodyMask, nrm);
	pos = bodyDetached.positions;
	uu = bodyDetached.u;
	vv = bodyDetached.v;
	idx = bodyDetached.indices;
	nrm = bodyDetached.normals;
	duplicated += bodyDetached.added;
	n = pos.length / 3;
	const origU2 = Float32Array.from(uu);
	const faceMask2 = new Uint8Array(n);
	faceMask2.set(faceMask);
	const bodyMask2 = bodyDetached.mask;
	const excludeLegs = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		if (faceMask2[i] || bodyMask2[i]) excludeLegs[i] = 1;
	}
	let legsMinZ = Infinity;
	let legsMaxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		if (excludeLegs[i]) continue;
		if (pos[i * 3 + 1] >= torsoMinY) continue;
		const z = pos[i * 3 + 2];
		if (z < legsMinZ) legsMinZ = z;
		if (z > legsMaxZ) legsMaxZ = z;
	}
	const legsSpanZ = Math.max(legsMaxZ - legsMinZ, 0);
	const legsFrontZ = legsSpanZ < 0.05 ? -Infinity : legsMinZ + 0.22 * legsSpanZ;
	const calfMask = exclusiveFrontMask(pos, idx, {
		y0: minY,
		y1: torsoMinY,
		midX,
		xPad: spanX,
		frontZ: legsFrontZ,
		nzMin: Math.min(nzMin, 0.08),
		nxMax: 0.32,
		exclude: excludeLegs,
		exclusive: false,
	});
	for (let i = 0; i < n; i++) {
		if (excludeLegs[i] || calfMask[i]) continue;
		if (pos[i * 3 + 1] >= torsoMinY) continue;
		if (origU2[i] >= 8 && pos[i * 3 + 2] >= legsFrontZ) calfMask[i] = 1;
	}
	const calfDetached = detachRemappedVerts(pos, uu, vv, idx, calfMask, nrm);
	pos = calfDetached.positions;
	uu = calfDetached.u;
	vv = calfDetached.v;
	idx = calfDetached.indices;
	nrm = calfDetached.normals;
	duplicated += calfDetached.added;
	n = pos.length / 3;
	const faceFinal = new Uint8Array(n);
	faceFinal.set(faceMask2);
	const bodyFinal = new Uint8Array(n);
	bodyFinal.set(bodyMask2);
	const calfFinal = calfDetached.mask;
	const takenSides = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		if (faceFinal[i] || bodyFinal[i] || calfFinal[i]) takenSides[i] = 1;
	}
	const leftSideMask = exclusiveSideMask(pos, idx, {
		side: "left",
		y0: minY,
		y1: headMinY,
		midX,
		nxMin: 0.18,
		nzMax: 0.92,
		exclude: takenSides,
		exclusive: false,
	});
	const leftSideDetached = detachRemappedVerts(pos, uu, vv, idx, leftSideMask, nrm);
	pos = leftSideDetached.positions;
	uu = leftSideDetached.u;
	vv = leftSideDetached.v;
	idx = leftSideDetached.indices;
	nrm = leftSideDetached.normals;
	duplicated += leftSideDetached.added;
	n = pos.length / 3;
	const leftSideFinal = leftSideDetached.mask;
	const takenRight = padMask(takenSides, n);
	for (let i = 0; i < n; i++) {
		if (leftSideFinal[i]) takenRight[i] = 1;
	}
	const rightSideMask = exclusiveSideMask(pos, idx, {
		side: "right",
		y0: minY,
		y1: headMinY,
		midX,
		nxMin: 0.18,
		nzMax: 0.92,
		exclude: takenRight,
		exclusive: false,
	});
	const rightSideDetached = detachRemappedVerts(pos, uu, vv, idx, rightSideMask, nrm);
	pos = rightSideDetached.positions;
	uu = rightSideDetached.u;
	vv = rightSideDetached.v;
	idx = rightSideDetached.indices;
	nrm = rightSideDetached.normals;
	duplicated += rightSideDetached.added;
	n = pos.length / 3;
	const rightSideFinal = rightSideDetached.mask;
	const takenBack = padMask(takenRight, n);
	for (let i = 0; i < n; i++) {
		if (rightSideFinal[i]) takenBack[i] = 1;
	}
	let backFinal = new Uint8Array(n);
	if (opts.packBack) {
		const backMask = exclusiveBackMask(pos, idx, {
			y0: minY,
			y1: headMinY,
			nzMin: 0.32,
			exclude: takenBack,
			exclusive: false,
		});
		const backDetached = detachRemappedVerts(pos, uu, vv, idx, backMask, nrm);
		pos = backDetached.positions;
		uu = backDetached.u;
		vv = backDetached.v;
		idx = backDetached.indices;
		nrm = backDetached.normals;
		duplicated += backDetached.added;
		n = pos.length / 3;
		backFinal = backDetached.mask;
	}
	const facePacked = padMask(faceFinal, n);
	const bodyPacked = padMask(bodyFinal, n);
	const calfPacked = padMask(calfFinal, n);
	const leftSidePacked = padMask(leftSideFinal, n);
	const rightSidePacked = padMask(rightSideFinal, n);
	const blit = blitAtlasIntoCorner(rgba, width, height, scale);
	const nextU = new Float32Array(n);
	const nextV = new Float32Array(n);
	for (let i = 0; i < n; i++) {
		nextU[i] = uu[i] * scale;
		nextV[i] = vv[i] * scale;
	}
	const islandU0 = scale + 0.02;
	const islandV0 = scale + 0.02;
	const islandW = Math.max(0.08, 1 - islandU0 - 0.01);
	const islandH = Math.max(0.08, 1 - islandV0 - 0.01);
	let faceMinX = Infinity;
	let faceMaxX = -Infinity;
	let faceMinY = Infinity;
	let faceMaxY = -Infinity;
	for (let i = 0; i < n; i++) {
		if (!facePacked[i]) continue;
		const x = pos[i * 3];
		const y = pos[i * 3 + 1];
		if (x < faceMinX) faceMinX = x;
		if (x > faceMaxX) faceMaxX = x;
		if (y < faceMinY) faceMinY = y;
		if (y > faceMaxY) faceMaxY = y;
	}
	const faceSpanX = Math.max(faceMaxX - faceMinX, 1e-6);
	const faceSpanY = Math.max(faceMaxY - faceMinY, 1e-6);
	for (let i = 0; i < n; i++) {
		if (!facePacked[i]) continue;
		const x = pos[i * 3];
		const y = pos[i * 3 + 1];
		nextU[i] = islandU0 + ((x - faceMinX) / faceSpanX) * islandW;
		nextV[i] = islandV0 + ((y - faceMinY) / faceSpanY) * islandH;
	}
	const bodyIslandU0 = scale + 0.02;
	const bodyIslandV0 = 0.02;
	const bodyIslandW = islandW;
	const bodyIslandH = Math.min(
		0.3,
		Math.max(0.18, islandV0 - bodyIslandV0 - 0.22),
	);
	let bodyMinX = Infinity;
	let bodyMaxX = -Infinity;
	let bodyMinY = Infinity;
	let bodyMaxY = -Infinity;
	let bodyCount = 0;
	for (let i = 0; i < n; i++) {
		if (!bodyPacked[i]) continue;
		const x = pos[i * 3];
		const y = pos[i * 3 + 1];
		if (x < bodyMinX) bodyMinX = x;
		if (x > bodyMaxX) bodyMaxX = x;
		if (y < bodyMinY) bodyMinY = y;
		if (y > bodyMaxY) bodyMaxY = y;
		bodyCount += 1;
	}
	const bodySpanX = Math.max(bodyMaxX - bodyMinX, 1e-6);
	const bodySpanY = Math.max(bodyMaxY - bodyMinY, 1e-6);
	if (bodyCount >= 3) {
		for (let i = 0; i < n; i++) {
			if (!bodyPacked[i]) continue;
			const x = pos[i * 3];
			const y = pos[i * 3 + 1];
			nextU[i] = bodyIslandU0 + ((x - bodyMinX) / bodySpanX) * bodyIslandW;
			nextV[i] = bodyIslandV0 + ((y - bodyMinY) / bodySpanY) * bodyIslandH;
		}
	}
	const leftCalfIslandU0 = scale + 0.02;
	const leftCalfIslandV0 = bodyIslandV0 + bodyIslandH + 0.01;
	const leftCalfIslandW = islandW * 0.47;
	const leftCalfIslandH = Math.max(0.08, islandV0 - leftCalfIslandV0 - 0.01);
	const rightCalfIslandU0 = scale + 0.02 + islandW * 0.51;
	const rightCalfIslandV0 = leftCalfIslandV0;
	const rightCalfIslandW = islandW * 0.47;
	const rightCalfIslandH = leftCalfIslandH;
	let leftMinX = Infinity;
	let leftMaxX = -Infinity;
	let leftMinY = Infinity;
	let leftMaxY = -Infinity;
	let rightMinX = Infinity;
	let rightMaxX = -Infinity;
	let rightMinY = Infinity;
	let rightMaxY = -Infinity;
	let leftCount = 0;
	let rightCount = 0;
	for (let i = 0; i < n; i++) {
		const y = pos[i * 3 + 1];
		if (y >= torsoMinY) continue;
		const x = pos[i * 3];
		if (x < midX) {
			if (x < leftMinX) leftMinX = x;
			if (x > leftMaxX) leftMaxX = x;
			if (y < leftMinY) leftMinY = y;
			if (y > leftMaxY) leftMaxY = y;
			if (calfPacked[i]) leftCount += 1;
		} else {
			if (x < rightMinX) rightMinX = x;
			if (x > rightMaxX) rightMaxX = x;
			if (y < rightMinY) rightMinY = y;
			if (y > rightMaxY) rightMaxY = y;
			if (calfPacked[i]) rightCount += 1;
		}
	}
	const leftSpanX = Math.max(leftMaxX - leftMinX, 1e-6);
	const leftSpanY = Math.max(leftMaxY - leftMinY, 1e-6);
	const rightSpanX = Math.max(rightMaxX - rightMinX, 1e-6);
	const rightSpanY = Math.max(rightMaxY - rightMinY, 1e-6);
	if (leftCount >= 3) {
		for (let i = 0; i < n; i++) {
			if (!calfPacked[i] || pos[i * 3] >= midX) continue;
			nextU[i] = leftCalfIslandU0 + ((pos[i * 3] - leftMinX) / leftSpanX) * leftCalfIslandW;
			nextV[i] = leftCalfIslandV0 + ((pos[i * 3 + 1] - leftMinY) / leftSpanY) * leftCalfIslandH;
		}
	}
	if (rightCount >= 3) {
		for (let i = 0; i < n; i++) {
			if (!calfPacked[i] || pos[i * 3] < midX) continue;
			nextU[i] = rightCalfIslandU0 + ((pos[i * 3] - rightMinX) / rightSpanX) * rightCalfIslandW;
			nextV[i] = rightCalfIslandV0 + ((pos[i * 3 + 1] - rightMinY) / rightSpanY) * rightCalfIslandH;
		}
	}
	const leftSideIslandU0 = 0.02;
	const leftSideIslandV0 = 0.66;
	const leftSideIslandW = 0.28;
	const leftSideIslandH = 0.32;
	const rightSideIslandU0 = 0.32;
	const rightSideIslandV0 = 0.66;
	const rightSideIslandW = 0.28;
	const rightSideIslandH = 0.32;
	const backIslandU0 = 0.02;
	const backIslandV0 = 0.36;
	const backIslandW = 0.58;
	const backIslandH = 0.28;
	let leftSideMinZ = Infinity;
	let leftSideMaxZ = -Infinity;
	let leftSideMinY = Infinity;
	let leftSideMaxY = -Infinity;
	let leftSideCount = 0;
	let rightSideMinZ = Infinity;
	let rightSideMaxZ = -Infinity;
	let rightSideMinY = Infinity;
	let rightSideMaxY = -Infinity;
	let rightSideCount = 0;
	let backMinX = Infinity;
	let backMaxX = -Infinity;
	let backMinY = Infinity;
	let backMaxY = -Infinity;
	let backCount = 0;
	for (let i = 0; i < n; i++) {
		const y = pos[i * 3 + 1];
		const z = pos[i * 3 + 2];
		const x = pos[i * 3];
		if (leftSidePacked[i]) {
			if (z < leftSideMinZ) leftSideMinZ = z;
			if (z > leftSideMaxZ) leftSideMaxZ = z;
			if (y < leftSideMinY) leftSideMinY = y;
			if (y > leftSideMaxY) leftSideMaxY = y;
			leftSideCount += 1;
		}
		if (rightSidePacked[i]) {
			if (z < rightSideMinZ) rightSideMinZ = z;
			if (z > rightSideMaxZ) rightSideMaxZ = z;
			if (y < rightSideMinY) rightSideMinY = y;
			if (y > rightSideMaxY) rightSideMaxY = y;
			rightSideCount += 1;
		}
		if (backFinal[i]) {
			if (x < backMinX) backMinX = x;
			if (x > backMaxX) backMaxX = x;
			if (y < backMinY) backMinY = y;
			if (y > backMaxY) backMaxY = y;
			backCount += 1;
		}
	}
	const leftSideSpanZ = Math.max(leftSideMaxZ - leftSideMinZ, 1e-6);
	const leftSideSpanY = Math.max(leftSideMaxY - leftSideMinY, 1e-6);
	const rightSideSpanZ = Math.max(rightSideMaxZ - rightSideMinZ, 1e-6);
	const rightSideSpanY = Math.max(rightSideMaxY - rightSideMinY, 1e-6);
	const backSpanX = Math.max(backMaxX - backMinX, 1e-6);
	const backSpanY = Math.max(backMaxY - backMinY, 1e-6);
	if (leftSideCount >= 3) {
		for (let i = 0; i < n; i++) {
			if (!leftSidePacked[i]) continue;
			nextU[i] =
				leftSideIslandU0 + ((leftSideMaxZ - pos[i * 3 + 2]) / leftSideSpanZ) * leftSideIslandW;
			nextV[i] =
				leftSideIslandV0 + ((pos[i * 3 + 1] - leftSideMinY) / leftSideSpanY) * leftSideIslandH;
		}
	}
	if (rightSideCount >= 3) {
		for (let i = 0; i < n; i++) {
			if (!rightSidePacked[i]) continue;
			nextU[i] =
				rightSideIslandU0 + ((pos[i * 3 + 2] - rightSideMinZ) / rightSideSpanZ) * rightSideIslandW;
			nextV[i] =
				rightSideIslandV0 + ((pos[i * 3 + 1] - rightSideMinY) / rightSideSpanY) * rightSideIslandH;
		}
	}
	if (backCount >= 3) {
		for (let i = 0; i < n; i++) {
			if (!backFinal[i]) continue;
			nextU[i] = backIslandU0 + ((pos[i * 3] - backMinX) / backSpanX) * backIslandW;
			nextV[i] = backIslandV0 + ((pos[i * 3 + 1] - backMinY) / backSpanY) * backIslandH;
		}
	}
	return {
		rgba: blit,
		u: nextU,
		v: nextV,
		positions: pos,
		indices: idx,
		normals: nrm,
		duplicated,
		remapped,
		scale,
		islandU0,
		islandV0,
		islandW,
		islandH,
		faceMinX,
		faceMinY,
		faceSpanX,
		faceSpanY,
		bodyIslandU0,
		bodyIslandV0,
		bodyIslandW,
		bodyIslandH,
		bodyMinX,
		bodyMinY,
		bodySpanX,
		bodySpanY,
		bodyCount,
		leftCalfIslandU0,
		leftCalfIslandV0,
		leftCalfIslandW,
		leftCalfIslandH,
		leftMinX,
		leftMinY,
		leftSpanX,
		leftSpanY,
		leftCount,
		rightCalfIslandU0,
		rightCalfIslandV0,
		rightCalfIslandW,
		rightCalfIslandH,
		rightMinX,
		rightMinY,
		rightSpanX,
		rightSpanY,
		rightCount,
		leftSideIslandU0,
		leftSideIslandV0,
		leftSideIslandW,
		leftSideIslandH,
		leftSideMinZ,
		leftSideMinY,
		leftSideSpanZ,
		leftSideSpanY,
		leftSideCount,
		rightSideIslandU0,
		rightSideIslandV0,
		rightSideIslandW,
		rightSideIslandH,
		rightSideMinZ,
		rightSideMinY,
		rightSideSpanZ,
		rightSideSpanY,
		rightSideCount,
		backIslandU0,
		backIslandV0,
		backIslandW,
		backIslandH,
		backMinX,
		backMinY,
		backSpanX,
		backSpanY,
		backCount,
	};
}

/**
 * Fan-cap triangles can miss atlas pixels. Blit the still into the reserved
 * island from world XY so the filled front is a photo, not a black card.
 */
export function fillPhotoOnIsland(rgba, width, height, packed, photo, positions, opts = {}) {
	if (!packed?.islandW || !photo?.rgba?.length) return rgba;
	const n = positions.length / 3;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < n; i++) {
		const x = positions[i * 3];
		const y = positions[i * 3 + 1];
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}
	const spanX = Math.max(maxX - minX, 1e-6);
	const spanY = Math.max(maxY - minY, 1e-6);
	const faceMinX = packed.faceMinX ?? minX;
	const faceMinY = packed.faceMinY ?? minY;
	const faceSpanX = packed.faceSpanX ?? spanX;
	const faceSpanY = packed.faceSpanY ?? spanY;
	const toX = (uv) => uvToX(uv, width);
	const toY = (uv) => uvToY(uv, height);
	const x0 = Math.min(toX(packed.islandU0), toX(packed.islandU0 + packed.islandW));
	const x1 = Math.max(toX(packed.islandU0), toX(packed.islandU0 + packed.islandW));
	const y0 = Math.min(toY(packed.islandV0), toY(packed.islandV0 + packed.islandH));
	const y1 = Math.max(toY(packed.islandV0), toY(packed.islandV0 + packed.islandH));
	const out = rgba.slice();
	const pw = photo.width;
	const ph = photo.height;
	const pr = photo.rgba;
	const crop = opts.useFigureCrop
		? resolveFigureCrop(photo)
		: opts.useBodyCrop
			? resolveBodyCrop(photo)
			: opts.useFaceCrop === false
				? null
				: resolveFaceCrop(photo);
	for (let py = y0; py <= y1; py++) {
		for (let px = x0; px <= x1; px++) {
			const fu = x1 === x0 ? 0.5 : (px - x0) / (x1 - x0);
			const fv = y1 === y0 ? 0.5 : (py - y0) / (y1 - y0);
			let photoX;
			let photoY;
			if (crop) {
				// Island fv=0 is the chin (min 3D Y); MediaPipe v=0 is the top
				// of the photo. Flip so the forehead lands at the top of the crop.
				photoX = Math.min(
					pw - 1,
					Math.max(0, Math.round((crop.u0 + fu * (crop.u1 - crop.u0)) * (pw - 1))),
				);
				photoY = Math.min(
					ph - 1,
					Math.max(
						0,
						Math.round((crop.v0 + (1 - fv) * (crop.v1 - crop.v0)) * (ph - 1)),
					),
				);
			} else {
				const wx = faceMinX + fu * faceSpanX;
				const wy = faceMinY + fv * faceSpanY;
				const sample = projectWorldToPhoto(
					wx,
					wy,
					{ minX, maxX, minY, maxY },
					photo,
				);
				photoX = sample.x;
				photoY = sample.y;
			}
			const si = (photoY * pw + photoX) * 4;
			if (pr[si + 3] < 8) continue;
			const i = (py * width + px) * 4;
			out[i] = pr[si];
			out[i + 1] = pr[si + 1];
			out[i + 2] = pr[si + 2];
			out[i + 3] = 255;
		}
	}
	return out;
}

/**
 * A full-body still's face is a small patch at the top. Prefer MediaPipe's
 * box; otherwise assume the top-center band rather than XY-projecting helmet
 * verts across the whole photograph.
 */
export function resolveFaceCrop(photo) {
	const crop = photo?.faceCrop;
	if (
		crop &&
		Number.isFinite(crop.u0) &&
		Number.isFinite(crop.v0) &&
		crop.u1 > crop.u0 &&
		crop.v1 > crop.v0
	) {
		return crop;
	}
	const w = photo?.width ?? 0;
	const h = photo?.height ?? 0;
	if (h > w * 1.25) {
		return { u0: 0.36, v0: 0.005, u1: 0.64, v1: 0.19 };
	}
	return null;
}

/**
 * Front-torso island: the still's bust/shirt, not the face crop and not a
 * full-figure XY projection (that puts the portrait onto the collarbone).
 */
export function resolveBodyCrop(photo) {
	const crop = photo?.bodyCrop;
	if (
		crop &&
		Number.isFinite(crop.u0) &&
		Number.isFinite(crop.v0) &&
		crop.u1 > crop.u0 &&
		crop.v1 > crop.v0
	) {
		return crop;
	}
	const face = resolveFaceCrop(photo);
	if (face) {
		const fh = face.v1 - face.v0;
		const fw = face.u1 - face.u0;
		return {
			u0: Math.max(0, face.u0 - 2 * fw),
			v0: Math.min(0.52, face.v1 + 0.22 * fh),
			u1: Math.min(1, face.u1 + 2 * fw),
			v1: Math.min(0.72, face.v1 + 4.5 * fh),
		};
	}
	const w = photo?.width ?? 0;
	const h = photo?.height ?? 0;
	if (h > w * 1.25) {
		return { u0: 0.16, v0: 0.16, u1: 0.84, v1: 0.58 };
	}
	return null;
}

function validCrop(crop) {
	return Boolean(
		crop &&
			Number.isFinite(crop.u0) &&
			Number.isFinite(crop.v0) &&
			crop.u1 > crop.u0 &&
			crop.v1 > crop.v0,
	);
}

/**
 * The person in a full-body still, including hairline and hanging arms,
 * without the street on either side. Face/body/legs islands zoom further.
 */
export function resolveFigureCrop(photo) {
	if (validCrop(photo?.figureCrop)) return photo.figureCrop;
	const face = resolveFaceCrop(photo);
	if (face) {
		const fh = face.v1 - face.v0;
		const fw = face.u1 - face.u0;
		return {
			u0: Math.max(0, face.u0 - 2.4 * fw),
			v0: Math.max(0, face.v0 - 0.7 * fh),
			u1: Math.min(1, face.u1 + 2.4 * fw),
			v1: 0.91,
		};
	}
	const w = photo?.width ?? 0;
	const h = photo?.height ?? 0;
	if (h > w * 1.25) {
		return { u0: 0.08, v0: 0.005, u1: 0.92, v1: 0.91 };
	}
	return null;
}

export function projectWorldToPhoto(wx, wy, box, photo, crop = resolveFigureCrop(photo)) {
	const pw = photo.width;
	const ph = photo.height;
	const spanX = Math.max(box.maxX - box.minX, 1e-6);
	const spanY = Math.max(box.maxY - box.minY, 1e-6);
	const fu = (wx - box.minX) / spanX;
	const fv = 1 - (wy - box.minY) / spanY;
	const u = crop ? crop.u0 + fu * (crop.u1 - crop.u0) : fu;
	const v = crop ? crop.v0 + fv * (crop.v1 - crop.v0) : fv;
	return {
		x: Math.min(pw - 1, Math.max(0, Math.round(u * (pw - 1)))),
		y: Math.min(ph - 1, Math.max(0, Math.round(v * (ph - 1)))),
	};
}

/**
 * Keep cloth, skin, and hair from averaging into one dirt color. r,g,b are 0..1.
 * Hair is dark and high on the figure; skin is the warm mid-luma band; everything
 * else is treated as cloth so a blue shirt does not drink brown skin.
 */
export function materialClass(r, g, b, yFrac) {
	const maxc = Math.max(r, g, b);
	const minc = Math.min(r, g, b);
	const l = (maxc + minc) / 2;
	const d = maxc - minc;
	const s = d < 1e-4 ? 0 : d / (1 - Math.abs(2 * l - 1) || 1e-6);
	let h = 0;
	if (d > 1e-4) {
		if (maxc === r) h = ((g - b) / d) * 60;
		else if (maxc === g) h = (2 + (b - r) / d) * 60;
		else h = (4 + (r - g) / d) * 60;
		if (h < 0) h += 360;
	}
	if (yFrac > 0.7 && l < 0.32 && s < 0.48) return 1;
	if (h < 55 && s > 0.12 && s < 0.62 && l > 0.3 && l < 0.88) return 2;
	return 3;
}

/**
 * Average atlas colors in 3D so leftover TRELLIS charts do not read as a
 * quilt on the same garment, skin, or hair. Face-island pixels and the front
 * photo projection stay sharp — flattening only the sides and back.
 */
export function rebakeSpatialColors(rgba, width, height, positions, u, v, indices, opts = {}) {
	const islandU0 = opts.islandU0 ?? 0.64;
	const islandV0 = opts.islandV0 ?? 0.64;
	const bodyU0 = opts.bodyIslandU0;
	const bodyV0 = opts.bodyIslandV0;
	const bodyU1 = bodyU0 != null ? bodyU0 + (opts.bodyIslandW ?? 0) : null;
	const bodyV1 = bodyV0 != null ? bodyV0 + (opts.bodyIslandH ?? 0) : null;
	const extraRects = opts.reservedRects ?? [];
	const onReserved = (uu, vv) => {
		if (uu >= islandU0 && vv >= islandV0) return true;
		if (
			bodyU1 != null &&
			uu >= bodyU0 &&
			uu <= bodyU1 &&
			vv >= bodyV0 &&
			vv <= bodyV1
		) {
			return true;
		}
		for (const r of extraRects) {
			if (
				uu >= r.u0 &&
				uu <= r.u0 + r.w &&
				vv >= r.v0 &&
				vv <= r.v0 + r.h
			) {
				return true;
			}
		}
		return false;
	};
	const blend = opts.blend ?? 0.92;
	const hueMix = opts.hueMix ?? 0.35;
	const n = positions.length / 3;
	let minY = Infinity;
	let maxY = -Infinity;
	let minZ = Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const y = positions[i * 3 + 1];
		const z = positions[i * 3 + 2];
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
		if (z < minZ) minZ = z;
		if (z > maxZ) maxZ = z;
	}
	const spanY = Math.max(maxY - minY, 1e-6);
	const spanZ = Math.max(maxZ - minZ, 1e-6);
	const frontZ = minZ + 0.42 * spanZ;
	const mark = new Uint8Array(n);
	const cls = new Uint8Array(n);
	const triCount = Math.floor(indices.length / 3);
	const triMark = new Uint8Array(triCount);
	for (let t = 0; t < triCount; t++) {
		const ia = indices[t * 3];
		const ib = indices[t * 3 + 1];
		const ic = indices[t * 3 + 2];
		if (triUvSpan(u, v, ia, ib, ic) > 0.18) continue;
		const onIsland =
			onReserved(u[ia], v[ia]) && onReserved(u[ib], v[ib]) && onReserved(u[ic], v[ic]);
		if (onIsland) continue;
		const az = positions[ia * 3 + 2];
		const bz = positions[ib * 3 + 2];
		const cz = positions[ic * 3 + 2];
		if ((az + bz + cz) / 3 >= frontZ) continue;
		triMark[t] = 1;
		mark[ia] = 1;
		mark[ib] = 1;
		mark[ic] = 1;
	}
	const colors = new Float32Array(n * 3);
	for (let i = 0; i < n; i++) {
		if (!mark[i]) continue;
		const [r, g, b] = sampleBilinear(rgba, width, height, u[i], v[i]);
		colors[i * 3] = r;
		colors[i * 3 + 1] = g;
		colors[i * 3 + 2] = b;
		const yFrac = (positions[i * 3 + 1] - minY) / spanY;
		cls[i] = materialClass(r, g, b, yFrac);
	}
	const cell = spanY * 0.06;
	const buckets = new Map();
	const keyAt = (i) => {
		const x = Math.floor(positions[i * 3] / cell);
		const y = Math.floor(positions[i * 3 + 1] / cell);
		const z = Math.floor(positions[i * 3 + 2] / cell);
		return `${x}|${y}|${z}`;
	};
	for (let i = 0; i < n; i++) {
		if (!mark[i]) continue;
		const k = keyAt(i);
		if (!buckets.has(k)) buckets.set(k, []);
		buckets.get(k).push(i);
	}
	const smooth = new Float32Array(n * 3);
	const radius = cell * 1.8;
	const radius2 = radius * radius;
	const colorMax2 = 0.045;
	for (let i = 0; i < n; i++) {
		if (!mark[i]) continue;
		const ix = Math.floor(positions[i * 3] / cell);
		const iy = Math.floor(positions[i * 3 + 1] / cell);
		const iz = Math.floor(positions[i * 3 + 2] / cell);
		let wr = 0;
		let wg = 0;
		let wb = 0;
		let wsum = 0;
		for (let dx = -1; dx <= 1; dx++) {
			for (let dy = -1; dy <= 1; dy++) {
				for (let dz = -1; dz <= 1; dz++) {
					const list = buckets.get(`${ix + dx}|${iy + dy}|${iz + dz}`);
					if (!list) continue;
					for (const j of list) {
						if (cls[j] !== cls[i]) continue;
						const ddx = positions[i * 3] - positions[j * 3];
						const ddy = positions[i * 3 + 1] - positions[j * 3 + 1];
						const ddz = positions[i * 3 + 2] - positions[j * 3 + 2];
						const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
						if (d2 > radius2) continue;
						const cr = colors[i * 3] - colors[j * 3];
						const cg = colors[i * 3 + 1] - colors[j * 3 + 1];
						const cb = colors[i * 3 + 2] - colors[j * 3 + 2];
						if (cr * cr + cg * cg + cb * cb > colorMax2) continue;
						const w = 1 / (1 + d2 / (radius2 * 0.25));
						wr += colors[j * 3] * w;
						wg += colors[j * 3 + 1] * w;
						wb += colors[j * 3 + 2] * w;
						wsum += w;
					}
				}
			}
		}
		if (wsum < 1e-6) {
			smooth[i * 3] = colors[i * 3];
			smooth[i * 3 + 1] = colors[i * 3 + 1];
			smooth[i * 3 + 2] = colors[i * 3 + 2];
		} else {
			smooth[i * 3] = wr / wsum;
			smooth[i * 3 + 1] = wg / wsum;
			smooth[i * 3 + 2] = wb / wsum;
		}
	}
	if (hueMix > 0) {
		const hueBuckets = new Map();
		const hueAt = (i) => {
			const r = colors[i * 3];
			const g = colors[i * 3 + 1];
			const b = colors[i * 3 + 2];
			const maxc = Math.max(r, g, b);
			const minc = Math.min(r, g, b);
			const l = (maxc + minc) / 2;
			let h = 0;
			const d = maxc - minc;
			if (d > 1e-4) {
				if (maxc === r) h = ((g - b) / d) * 60;
				else if (maxc === g) h = (2 + (b - r) / d) * 60;
				else h = (4 + (r - g) / d) * 60;
				if (h < 0) h += 360;
			}
			return `${cls[i]}|${Math.floor(h / 20)}|${Math.floor(l * 5)}`;
		};
		for (let i = 0; i < n; i++) {
			if (!mark[i]) continue;
			const k = hueAt(i);
			if (!hueBuckets.has(k)) hueBuckets.set(k, [0, 0, 0, 0]);
			const acc = hueBuckets.get(k);
			acc[0] += colors[i * 3];
			acc[1] += colors[i * 3 + 1];
			acc[2] += colors[i * 3 + 2];
			acc[3] += 1;
		}
		for (let i = 0; i < n; i++) {
			if (!mark[i]) continue;
			const acc = hueBuckets.get(hueAt(i));
			if (!acc || acc[3] < 8) continue;
			smooth[i * 3] = smooth[i * 3] * (1 - hueMix) + (acc[0] / acc[3]) * hueMix;
			smooth[i * 3 + 1] =
				smooth[i * 3 + 1] * (1 - hueMix) + (acc[1] / acc[3]) * hueMix;
			smooth[i * 3 + 2] =
				smooth[i * 3 + 2] * (1 - hueMix) + (acc[2] / acc[3]) * hueMix;
		}
	}
	const out = rgba.slice();
	const toX = (uv) => uvToX(uv, width);
	const toY = (uv) => uvToY(uv, height);
	for (let t = 0; t < triCount; t++) {
		if (!triMark[t]) continue;
		const ia = indices[t * 3];
		const ib = indices[t * 3 + 1];
		const ic = indices[t * 3 + 2];
		const uxs = [toX(u[ia]), toX(u[ib]), toX(u[ic])];
		const uys = [toY(v[ia]), toY(v[ib]), toY(v[ic])];
		const minUX = Math.min(...uxs);
		const maxUX = Math.max(...uxs);
		const minUY = Math.min(...uys);
		const maxUY = Math.max(...uys);
		const A0x = uxs[0];
		const A0y = uys[0];
		const v0x = uxs[1] - A0x;
		const v0y = uys[1] - A0y;
		const v1x = uxs[2] - A0x;
		const v1y = uys[2] - A0y;
		const d00 = v0x * v0x + v0y * v0y;
		const d01 = v0x * v1x + v0y * v1y;
		const d11 = v1x * v1x + v1y * v1y;
		const denom = d00 * d11 - d01 * d01;
		if (Math.abs(denom) < 1e-8) continue;
		for (let py = minUY; py <= maxUY; py++) {
			for (let px = minUX; px <= maxUX; px++) {
				const v2x = px - A0x;
				const v2y = py - A0y;
				const d20 = v2x * v0x + v2y * v0y;
				const d21 = v2x * v1x + v2y * v1y;
				const bw = (d11 * d20 - d01 * d21) / denom;
				const bh = (d00 * d21 - d01 * d20) / denom;
				const bu = 1 - bw - bh;
				if (bu < -0.02 || bw < -0.02 || bh < -0.02) continue;
				const r = smooth[ia * 3] * bu + smooth[ib * 3] * bw + smooth[ic * 3] * bh;
				const g = smooth[ia * 3 + 1] * bu + smooth[ib * 3 + 1] * bw + smooth[ic * 3 + 1] * bh;
				const b = smooth[ia * 3 + 2] * bu + smooth[ib * 3 + 2] * bw + smooth[ic * 3 + 2] * bh;
				const o = (py * width + px) * 4;
				out[o] = Math.round(r * blend + out[o] * (1 - blend));
				out[o + 1] = Math.round(g * blend + out[o + 1] * (1 - blend));
				out[o + 2] = Math.round(b * blend + out[o + 2] * (1 - blend));
				out[o + 3] = 255;
			}
		}
	}
	return out;
}

function blitAtlasIntoCorner(rgba, width, height, scale) {
	const out = new Uint8Array(width * height * 4);
	const dw = Math.max(1, Math.floor(width * scale));
	const dh = Math.max(1, Math.floor(height * scale));
	for (let dy = 0; dy < dh; dy++) {
		for (let dx = 0; dx < dw; dx++) {
			const u = dw <= 1 ? 0 : dx / (dw - 1);
			const v = dh <= 1 ? 0 : dy / (dh - 1);
			const sx = Math.min(width - 1, Math.max(0, Math.round(u * (width - 1))));
			const sy = trellisUvToY(v, height);
			const si = (sy * width + sx) * 4;
			const destY = dy;
			const di = (destY * width + dx) * 4;
			out[di] = rgba[si];
			out[di + 1] = rgba[si + 1];
			out[di + 2] = rgba[si + 2];
			out[di + 3] = rgba[si + 3];
		}
	}
	return out;
}

function fillUvRect(rgba, width, height, u0, v0, u1, v1, rgb) {
	const toX = (uv) => uvToX(uv, width);
	const toY = (uv) => uvToY(uv, height);
	const x0 = Math.min(toX(u0), toX(u1));
	const x1 = Math.max(toX(u0), toX(u1));
	const y0 = Math.min(toY(v0), toY(v1));
	const y1 = Math.max(toY(v0), toY(v1));
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const o = (y * width + x) * 4;
			rgba[o] = rgb[0];
			rgba[o + 1] = rgb[1];
			rgba[o + 2] = rgb[2];
			rgba[o + 3] = 255;
		}
	}
}

export function dilateRgba(rgba, occupancy, width, height, radius = 8) {
	const occ = occupancy.slice();
	const out = rgba.slice();
	const dirs = [1, -1, width, -width];
	for (let step = 0; step < radius; step++) {
		const next = occ.slice();
		for (let i = 0; i < occ.length; i++) {
			if (occ[i]) continue;
			const x = i % width;
			for (const d of dirs) {
				if (d === 1 && x === width - 1) continue;
				if (d === -1 && x === 0) continue;
				const j = i + d;
				if (j < 0 || j >= occ.length || !occ[j]) continue;
				out[i * 4] = out[j * 4];
				out[i * 4 + 1] = out[j * 4 + 1];
				out[i * 4 + 2] = out[j * 4 + 2];
				out[i * 4 + 3] = out[j * 4 + 3];
				next[i] = 1;
				break;
			}
		}
		occ.set(next);
	}
	return out;
}

function pad4(n) {
	return (4 - (n % 4)) % 4;
}

function concat(a, b) {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

function readF32(bin, byteOffset, count) {
	const view = new DataView(bin.buffer, bin.byteOffset + byteOffset, count * 4);
	const out = new Float32Array(count);
	for (let i = 0; i < count; i++) out[i] = view.getFloat32(i * 4, true);
	return out;
}

function writeF32Bytes(arr) {
	const out = new Uint8Array(arr.length * 4);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setFloat32(i * 4, arr[i], true);
	return out;
}

function writeIndexBytes(arr) {
	let max = 0;
	for (let i = 0; i < arr.length; i++) {
		if (arr[i] > max) max = arr[i];
	}
	if (max > 65535) {
		const out = new Uint8Array(arr.length * 4);
		const view = new DataView(out.buffer);
		for (let i = 0; i < arr.length; i++) view.setUint32(i * 4, arr[i], true);
		return { raw: out, componentType: 5125 };
	}
	const out = new Uint8Array(arr.length * 2);
	const view = new DataView(out.buffer);
	for (let i = 0; i < arr.length; i++) view.setUint16(i * 2, arr[i], true);
	return { raw: out, componentType: 5123 };
}

function pushView(json, workingLen, extraLen, byteLength, extra = {}) {
	const i = json.bufferViews.length;
	json.bufferViews.push({
		buffer: 0,
		byteOffset: workingLen + extraLen,
		byteLength,
		...extra,
	});
	return i;
}

function pushAcc(json, bufferView, componentType, count, type, extra = {}) {
	const i = json.accessors.length;
	json.accessors.push({ bufferView, componentType, count, type, ...extra });
	return i;
}

function appendAligned(extra, raw) {
	const pad = pad4(extra.length);
	if (pad) extra = concat(extra, new Uint8Array(pad));
	return concat(extra, raw);
}

function rewritePackedPrim(json, workingLen, extra, prim, packed) {
	const pos = packed.positions;
	const n = pos.length / 3;
	let minX = Infinity;
	let minY = Infinity;
	let minZ = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	let maxZ = -Infinity;
	for (let i = 0; i < n; i++) {
		const x = pos[i * 3];
		const y = pos[i * 3 + 1];
		const z = pos[i * 3 + 2];
		if (x < minX) minX = x;
		if (y < minY) minY = y;
		if (z < minZ) minZ = z;
		if (x > maxX) maxX = x;
		if (y > maxY) maxY = y;
		if (z > maxZ) maxZ = z;
	}
	json.bufferViews = json.bufferViews ?? [];
	json.accessors = json.accessors ?? [];
	const posRaw = writeF32Bytes(pos);
	extra = appendAligned(extra, posRaw);
	const posView = pushView(json, workingLen, extra.length - posRaw.length, posRaw.length, {
		target: 34962,
	});
	const attributes = {
		POSITION: pushAcc(json, posView, 5126, n, "VEC3", {
			min: [minX, minY, minZ],
			max: [maxX, maxY, maxZ],
		}),
	};
	if (packed.normals && packed.normals.length === n * 3) {
		const nrmRaw = writeF32Bytes(packed.normals);
		extra = appendAligned(extra, nrmRaw);
		const nrmView = pushView(json, workingLen, extra.length - nrmRaw.length, nrmRaw.length, {
			target: 34962,
		});
		attributes.NORMAL = pushAcc(json, nrmView, 5126, n, "VEC3");
	}
	const uv = new Float32Array(n * 2);
	for (let i = 0; i < n; i++) {
		uv[i * 2] = packed.u[i];
		uv[i * 2 + 1] = packed.v[i];
	}
	const uvRaw = writeF32Bytes(uv);
	extra = appendAligned(extra, uvRaw);
	const uvView = pushView(json, workingLen, extra.length - uvRaw.length, uvRaw.length, {
		target: 34962,
	});
	attributes.TEXCOORD_0 = pushAcc(json, uvView, 5126, n, "VEC2");
	prim.attributes = attributes;
	delete prim.targets;
	const { raw: idxRaw, componentType } = writeIndexBytes(packed.indices);
	extra = appendAligned(extra, idxRaw);
	const idxView = pushView(json, workingLen, extra.length - idxRaw.length, idxRaw.length, {
		target: 34963,
	});
	prim.indices = pushAcc(json, idxView, componentType, packed.indices.length, "SCALAR");
	prim.mode = 4;
	return extra;
}

function fillNamedIsland(src, width, height, packed, photo, positions, spec) {
	if ((spec.count ?? 0) < 3 || !spec.w) return src;
	return fillPhotoOnIsland(
		src,
		width,
		height,
		{
			islandU0: spec.u0,
			islandV0: spec.v0,
			islandW: spec.w,
			islandH: spec.h,
			faceMinX: spec.minX,
			faceMinY: spec.minY,
			faceSpanX: spec.spanX,
			faceSpanY: spec.spanY,
		},
		photo,
		positions,
		{ useFaceCrop: false, useBodyCrop: Boolean(spec.useBodyCrop), useFigureCrop: Boolean(spec.useFigureCrop) },
	);
}

/**
 * `blendSeams: false` is for a plain bake: it colours each texel by its place on the model, so both sides of a seam
 * agree already, and the blending's squares reach into the small charts beside a seam and leave specks there.
 * @param {Uint8Array} bytes
 * @param {{ radius?: number, blendSeams?: boolean, photo?: { rgba: Uint8Array, width: number, height: number } }} [opts]
 */
export function dilateGlbAtlases(bytes, opts = {}) {
	const radius = opts.radius ?? (opts.photo ? 18 : 12);
	try {
		const { json, bin } = parseGlb(bytes);
		const prim = json.meshes?.[0]?.primitives?.[0];
		if (!prim?.attributes?.TEXCOORD_0 || prim.indices == null) {
			return { bytes, dilated: false, reason: "no uvs" };
		}
		const uvAcc = json.accessors[prim.attributes.TEXCOORD_0];
		const uvView = json.bufferViews[uvAcc.bufferView];
		const uvOff = (uvView.byteOffset ?? 0) + (uvAcc.byteOffset ?? 0);
		const uv = readF32(bin, uvOff, uvAcc.count * 2);
		let u = new Float32Array(uvAcc.count);
		let v = new Float32Array(uvAcc.count);
		for (let i = 0; i < uvAcc.count; i++) {
			u[i] = uv[i * 2];
			v[i] = uv[i * 2 + 1];
		}
		const posAcc = json.accessors[prim.attributes.POSITION];
		const posView = json.bufferViews[posAcc.bufferView];
		const posOff = (posView.byteOffset ?? 0) + (posAcc.byteOffset ?? 0);
		let positions = readF32(bin, posOff, posAcc.count * 3);
		let indices = readIndices(json, bin, prim.indices, posAcc.count);
		let normals = null;
		if (prim.attributes.NORMAL != null) {
			const nAcc = json.accessors[prim.attributes.NORMAL];
			const nView = json.bufferViews[nAcc.bufferView];
			const nOff = (nView.byteOffset ?? 0) + (nAcc.byteOffset ?? 0);
			normals = readF32(bin, nOff, nAcc.count * 3);
		}
		const images = json.images ?? [];
		if (!images.length) return { bytes, dilated: false, reason: "no images" };
		let packed = null;
		const packIslands = opts.packIslands !== false;
		if (opts.photo && packIslands) {
			for (const im of images) {
				if (im.bufferView == null) continue;
				const view = json.bufferViews[im.bufferView];
				try {
					const decoded = decodePng8(
						bin.subarray(
							view.byteOffset ?? 0,
							(view.byteOffset ?? 0) + view.byteLength,
						),
					);
					packed = packFrontFaceIsland(
						decoded.rgba,
						decoded.width,
						decoded.height,
						positions,
						u,
						v,
						indices,
						{
							normals,
							xSpanFrac: 0.55,
							headMaxFrac: 0.945,
							photo: opts.photo,
							faceCrop: opts.photo?.faceCrop,
							packBack: Boolean(opts.backPhoto),
						},
					);
					if (packed.remapped >= 3) {
						u = packed.u;
						v = packed.v;
						if (packed.positions) positions = packed.positions;
						if (packed.indices) indices = packed.indices;
						if (packed.normals) normals = packed.normals;
					} else {
						packed = null;
					}
				} catch {
					packed = null;
				}
				break;
			}
		}
		let working = bin;
		let extra = new Uint8Array(0);
		const pad = pad4(working.length);
		if (pad) {
			working = concat(working, new Uint8Array(pad));
		}
		const geomChanged = Boolean(packed && (packed.duplicated > 0 || packed.positions));
		if (geomChanged) {
			extra = rewritePackedPrim(json, working.length, extra, prim, packed);
		} else if (packed && uvAcc.componentType === 5126) {
			const dv = new DataView(working.buffer, working.byteOffset + uvOff);
			for (let i = 0; i < u.length; i++) {
				dv.setFloat32(i * 8, u[i], true);
				dv.setFloat32(i * 8 + 4, v[i], true);
			}
		}
		let any = false;
		let firstAlbedo = true;
		for (const im of images) {
			if (im.bufferView == null) continue;
			const view = json.bufferViews[im.bufferView];
			const slice = working.subarray(
				view.byteOffset ?? 0,
				(view.byteOffset ?? 0) + view.byteLength,
			);
			let decoded;
			try {
				decoded = decodePng8(slice);
			} catch {
				continue;
			}
			let src = decoded.rgba;
			if (packed) {
				src = firstAlbedo
					? packed.rgba
					: blitAtlasIntoCorner(src, decoded.width, decoded.height, packed.scale);
				if (!firstAlbedo) {
					fillUvRect(
						src,
						decoded.width,
						decoded.height,
						packed.islandU0,
						packed.islandV0,
						packed.islandU0 + packed.islandW,
						packed.islandV0 + packed.islandH,
						[128, 128, 255],
					);
				}
			}
			if (firstAlbedo && opts.photo) {
				src = paintPhotoOnHead(
					src,
					decoded.width,
					decoded.height,
					positions,
					u,
					v,
					indices,
					opts.photo,
					{ headFrac: 0.08, headMaxFrac: 0.55, blend: 1, uvSpanLimit: 1, frontOnly: true },
				);
				src = paintPhotoOnHead(
					src,
					decoded.width,
					decoded.height,
					positions,
					u,
					v,
					indices,
					opts.photo,
					{ headFrac: 0.48, headMaxFrac: 0.8, blend: 1, uvSpanLimit: 1, frontOnly: true },
				);
				src = paintPhotoOnHead(
					src,
					decoded.width,
					decoded.height,
					positions,
					u,
					v,
					indices,
					opts.photo,
					{
						headFrac: 0.8,
						headMaxFrac: 0.945,
						xSpanFrac: 0.52,
						blend: 0.96,
						nzMin: 0.18,
						frontOnly: true,
					},
				);
				src = paintPhotoOnHead(
					src,
					decoded.width,
					decoded.height,
					positions,
					u,
					v,
					indices,
					opts.photo,
					{
						headFrac: 0.28,
						headMaxFrac: 0.8,
						xSpanFrac: 0.9,
						blend: 1,
						nzMin: 0.08,
						frontOnly: true,
						uvSpanLimit: 1,
					},
				);
				src = paintPhotoOnHead(
					src,
					decoded.width,
					decoded.height,
					positions,
					u,
					v,
					indices,
					opts.photo,
					{
						headFrac: 0,
						headMaxFrac: 0.32,
						xSpanFrac: 1,
						blend: 0.92,
						nzMin: 0.05,
						frontOnly: true,
						uvSpanLimit: 0.55,
					},
				);
				if (packed) {
					src = fillPhotoOnIsland(
						src,
						decoded.width,
						decoded.height,
						packed,
						opts.photo,
						positions,
					);
					src = fillNamedIsland(src, decoded.width, decoded.height, packed, opts.photo, positions, {
						count: packed.bodyCount,
						u0: packed.bodyIslandU0,
						v0: packed.bodyIslandV0,
						w: packed.bodyIslandW,
						h: packed.bodyIslandH,
						minX: packed.bodyMinX,
						minY: packed.bodyMinY,
						spanX: packed.bodySpanX,
						spanY: packed.bodySpanY,
						useBodyCrop: true,
					});
					src = fillNamedIsland(src, decoded.width, decoded.height, packed, opts.photo, positions, {
						count: packed.leftCount,
						u0: packed.leftCalfIslandU0,
						v0: packed.leftCalfIslandV0,
						w: packed.leftCalfIslandW,
						h: packed.leftCalfIslandH,
						minX: packed.leftMinX,
						minY: packed.leftMinY,
						spanX: packed.leftSpanX,
						spanY: packed.leftSpanY,
					});
					src = fillNamedIsland(src, decoded.width, decoded.height, packed, opts.photo, positions, {
						count: packed.rightCount,
						u0: packed.rightCalfIslandU0,
						v0: packed.rightCalfIslandV0,
						w: packed.rightCalfIslandW,
						h: packed.rightCalfIslandH,
						minX: packed.rightMinX,
						minY: packed.rightMinY,
						spanX: packed.rightSpanX,
						spanY: packed.rightSpanY,
					});
					if (opts.leftPhoto) {
						src = fillNamedIsland(
							src,
							decoded.width,
							decoded.height,
							packed,
							opts.leftPhoto,
							positions,
							{
								count: packed.leftSideCount,
								u0: packed.leftSideIslandU0,
								v0: packed.leftSideIslandV0,
								w: packed.leftSideIslandW,
								h: packed.leftSideIslandH,
								useFigureCrop: true,
							},
						);
					}
					if (opts.rightPhoto) {
						src = fillNamedIsland(
							src,
							decoded.width,
							decoded.height,
							packed,
							opts.rightPhoto,
							positions,
							{
								count: packed.rightSideCount,
								u0: packed.rightSideIslandU0,
								v0: packed.rightSideIslandV0,
								w: packed.rightSideIslandW,
								h: packed.rightSideIslandH,
								useFigureCrop: true,
							},
						);
					}
					if (opts.backPhoto) {
						src = fillNamedIsland(
							src,
							decoded.width,
							decoded.height,
							packed,
							opts.backPhoto,
							positions,
							{
								count: packed.backCount,
								u0: packed.backIslandU0,
								v0: packed.backIslandV0,
								w: packed.backIslandW,
								h: packed.backIslandH,
								useFigureCrop: true,
							},
						);
					}
					src = paintPhotoOnHead(
						src,
						decoded.width,
						decoded.height,
						positions,
						u,
						v,
						indices,
						opts.photo,
						{
							headFrac: 0.72,
							headMaxFrac: 1,
							xSpanFrac: 1,
							blend: 0.9,
							nzMin: 0.04,
							frontOnly: true,
							uvSpanLimit: 0.9,
							skipIslandU0: packed.islandU0,
							skipIslandV0: packed.islandV0,
							bodyIslandU0: packed.bodyIslandU0,
							bodyIslandV0: packed.bodyIslandV0,
							bodyIslandW: packed.bodyIslandW,
							bodyIslandH: packed.bodyIslandH,
							reservedRects: packedIslandRects(packed),
						},
					);
				}
				src = rebakeSpatialColors(
					src,
					decoded.width,
					decoded.height,
					positions,
					u,
					v,
					indices,
					{
						islandU0: packed?.islandU0,
						islandV0: packed?.islandV0,
						bodyIslandU0: packed?.bodyIslandU0,
						bodyIslandV0: packed?.bodyIslandV0,
						bodyIslandW: packed?.bodyIslandW,
						bodyIslandH: packed?.bodyIslandH,
						reservedRects: packedIslandRects(packed),
					},
				);
			}
			if (opts.leftPhoto || opts.rightPhoto) {
				const sideOpts = packed
					? {
							skipIslandU0: packed.islandU0,
							skipIslandV0: packed.islandV0,
							bodyIslandU0: packed.bodyIslandU0,
							bodyIslandV0: packed.bodyIslandV0,
							bodyIslandW: packed.bodyIslandW,
							bodyIslandH: packed.bodyIslandH,
							reservedRects: packedIslandRects(packed),
							blend: 1,
							uvSpanLimit: 1,
						}
					: { blend: 1, uvSpanLimit: 1 };
				if (opts.leftPhoto) {
					src = paintPhotoOnSide(
						src,
						decoded.width,
						decoded.height,
						positions,
						u,
						v,
						indices,
						opts.leftPhoto,
						{ ...sideOpts, side: "left" },
					);
				}
				if (opts.rightPhoto) {
					src = paintPhotoOnSide(
						src,
						decoded.width,
						decoded.height,
						positions,
						u,
						v,
						indices,
						opts.rightPhoto,
						{ ...sideOpts, side: "right" },
					);
				}
			}
			firstAlbedo = false;
			if (opts.blendSeams !== false) {
				src = blendSeamColors(src, decoded.width, decoded.height, positions, u, v, {
					radius: opts.photo ? 5 : 3,
					islandU0: packed?.islandU0,
					islandV0: packed?.islandV0,
					bodyIslandU0: packed?.bodyIslandU0,
					bodyIslandV0: packed?.bodyIslandV0,
					bodyIslandW: packed?.bodyIslandW,
					bodyIslandH: packed?.bodyIslandH,
					reservedRects: packedIslandRects(packed),
				});
			}
			const occ = rasterizeUvOccupancy(u, v, indices, decoded.width, decoded.height);
			const dilated = dilateRgba(
				src,
				occ,
				decoded.width,
				decoded.height,
				radius,
			);
			const png = encodePngRgba(decoded.width, decoded.height, dilated);
			const extraPad = pad4(extra.length);
			if (extraPad) extra = concat(extra, new Uint8Array(extraPad));
			view.byteOffset = working.length + extra.length;
			view.byteLength = png.length;
			extra = concat(extra, png);
			any = true;
		}
		if (!any) return { bytes, dilated: false, reason: "decode failed" };
		for (const mat of json.materials ?? []) {
			const pbr = mat.pbrMetallicRoughness;
			if (!pbr) continue;
			const metal = typeof pbr.metallicFactor === "number" ? pbr.metallicFactor : 1;
			pbr.metallicFactor = Math.min(metal, 0.08);
		}
		json.buffers = json.buffers ?? [{ byteLength: 0 }];
		json.buffers[0].byteLength = working.length + extra.length;
		return {
			bytes: serializeGlb(json, concat(working, extra)),
			dilated: true,
			bodyCount: packed?.bodyCount ?? 0,
			leftSideCount: packed?.leftSideCount ?? 0,
			rightSideCount: packed?.rightSideCount ?? 0,
			backCount: packed?.backCount ?? 0,
		};
	} catch (e) {
		return {
			bytes,
			dilated: false,
			reason: e instanceof Error ? e.message : String(e),
		};
	}
}

function uvSpan(uvs, a, b, c) {
	const us = [uvs[a * 2], uvs[b * 2], uvs[c * 2]];
	const vs = [uvs[a * 2 + 1], uvs[b * 2 + 1], uvs[c * 2 + 1]];
	return Math.max(Math.max(...us) - Math.min(...us), Math.max(...vs) - Math.min(...vs));
}

function blurLuma(rgba, width, height) {
	const n = width * height;
	const src = new Float32Array(n);
	for (let i = 0; i < n; i++) src[i] = (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3;
	const radius = Math.max(1, Math.round(Math.min(width, height) / 48));
	const tmp = new Float32Array(n);
	const out = new Float32Array(n);
	const prefix = new Float32Array(Math.max(width, height) + 1);
	for (let y = 0; y < height; y++) {
		prefix[0] = 0;
		for (let x = 0; x < width; x++) prefix[x + 1] = prefix[x] + src[y * width + x];
		for (let x = 0; x < width; x++) {
			const lo = Math.max(0, x - radius);
			const hi = Math.min(width - 1, x + radius);
			tmp[y * width + x] = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
		}
	}
	for (let x = 0; x < width; x++) {
		prefix[0] = 0;
		for (let y = 0; y < height; y++) prefix[y + 1] = prefix[y] + tmp[y * width + x];
		for (let y = 0; y < height; y++) {
			const lo = Math.max(0, y - radius);
			const hi = Math.min(height - 1, y + radius);
			out[y * width + x] = (prefix[hi + 1] - prefix[lo]) / (hi - lo + 1);
		}
	}
	return out;
}

function articleRegion(name, yf) {
	const n = String(name || "").toLowerCase();
	if (n && /head|neck|jaw|hair/.test(n)) return "head";
	if (n && /upleg|leg|foot|toe/.test(n)) return "legs";
	if (n) return "torso";
	if (yf > 0.78) return "head";
	if (yf < 0.42) return "legs";
	return "torso";
}

/**
 * For a character's clothes: each piece of an unpatterned shirt or pants becomes one median color,
 * including texels the photos never reached. A print, and the head, stay photographic.
 */
export function flattenPlainGarments(bytes) {
	try {
		const { json, bin } = parseGlb(bytes);
		const prim = json.meshes?.[0]?.primitives?.[0];
		if (prim?.attributes?.POSITION == null || prim.attributes.TEXCOORD_0 == null || prim.indices == null) return bytes;
		const mat = json.materials?.[0];
		const texIndex = mat?.pbrMetallicRoughness?.baseColorTexture?.index;
		if (texIndex == null) return bytes;
		const imageIndex = json.textures?.[texIndex]?.source;
		const image = json.images?.[imageIndex];
		const view = json.bufferViews?.[image?.bufferView];
		if (!view) return bytes;
		const png = bin.subarray(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength);
		const decoded = decodePng8(png);
		if (!decoded) return bytes;
		const readF = (acc, comps) => {
			const v = json.bufferViews[acc.bufferView];
			const off = (v.byteOffset ?? 0) + (acc.byteOffset ?? 0);
			const out = new Float32Array(acc.count * comps);
			const dv = new DataView(bin.buffer, bin.byteOffset + off, out.length * 4);
			for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
			return out;
		};
		const positions = readF(json.accessors[prim.attributes.POSITION], 3);
		const uvs = readF(json.accessors[prim.attributes.TEXCOORD_0], 2);
		const indices = readIndices(json, bin, prim.indices);
		if (!indices?.length) return bytes;
		const n = positions.length / 3;
		let minY = Infinity;
		let maxY = -Infinity;
		for (let i = 0; i < n; i++) {
			const y = positions[i * 3 + 1];
			if (y < minY) minY = y;
			if (y > maxY) maxY = y;
		}
		const spanY = Math.max(maxY - minY, 1e-6);
		const jointName = new Array(n).fill("");
		if (prim.attributes.JOINTS_0 != null && prim.attributes.WEIGHTS_0 != null && json.skins?.[0]?.joints) {
			const names = json.skins[0].joints.map((ni) => json.nodes?.[ni]?.name ?? "");
			const joints = readJointVecsLocal(json, bin, prim.attributes.JOINTS_0);
			const weights = readF(json.accessors[prim.attributes.WEIGHTS_0], 4);
			if (joints) {
				for (let i = 0; i < n; i++) {
					let best = 0;
					let bestW = -1;
					for (let k = 0; k < 4; k++) {
						const w = weights[i * 4 + k];
						if (w > bestW) {
							bestW = w;
							best = joints[i * 4 + k];
						}
					}
					jointName[i] = names[best] ?? "";
				}
			}
		}
		const region = new Array(n);
		for (let i = 0; i < n; i++) {
			region[i] = articleRegion(jointName[i], (positions[i * 3 + 1] - minY) / spanY);
		}
		const colors = new Float32Array(n * 3);
		for (let i = 0; i < n; i++) {
			const [r, g, b] = sampleBilinear(decoded.rgba, decoded.width, decoded.height, uvs[i * 2], uvs[i * 2 + 1]);
			colors[i * 3] = r;
			colors[i * 3 + 1] = g;
			colors[i * 3 + 2] = b;
		}
		const adj = Array.from({ length: n }, () => []);
		const link = (a, b) => {
			adj[a].push(b);
			adj[b].push(a);
		};
		const triCount = Math.floor(indices.length / 3);
		for (let t = 0; t < triCount; t++) {
			const a = indices[t * 3];
			const b = indices[t * 3 + 1];
			const c = indices[t * 3 + 2];
			link(a, b);
			link(b, c);
			link(c, a);
		}
		const comp = new Int32Array(n);
		comp.fill(-1);
		const flat = new Map();
		let nextId = 0;
		for (let seed = 0; seed < n; seed++) {
			if (comp[seed] >= 0 || region[seed] === "head") continue;
			const id = nextId++;
			const members = [];
			const stack = [seed];
			comp[seed] = id;
			while (stack.length) {
				const v = stack.pop();
				members.push(v);
				const cr = colors[v * 3];
				const cg = colors[v * 3 + 1];
				const cb = colors[v * 3 + 2];
				for (const nb of adj[v]) {
					if (comp[nb] >= 0 || region[nb] !== region[v]) continue;
					const dr = colors[nb * 3] - cr;
					const dg = colors[nb * 3 + 1] - cg;
					const db = colors[nb * 3 + 2] - cb;
					if (dr * dr + dg * dg + db * db > 5500) continue;
					comp[nb] = id;
					stack.push(nb);
				}
			}
			if (members.length < 8) continue;
			let r = 0;
			let g = 0;
			let b = 0;
			for (const i of members) {
				r += colors[i * 3];
				g += colors[i * 3 + 1];
				b += colors[i * 3 + 2];
			}
			r /= members.length;
			g /= members.length;
			b /= members.length;
			let variance = 0;
			for (const i of members) {
				const dr = colors[i * 3] - r;
				const dg = colors[i * 3 + 1] - g;
				const db = colors[i * 3 + 2] - b;
				variance += dr * dr + dg * dg + db * db;
			}
			variance /= members.length;
			if (variance > 2400) continue;
			flat.set(id, [r, g, b]);
		}
		if (!flat.size) return bytes;
		const luma = blurLuma(decoded.rgba, decoded.width, decoded.height);
		const rgba = decoded.rgba.slice();
		const { width, height } = decoded;
		for (let t = 0; t < triCount; t++) {
			const a = indices[t * 3];
			const b = indices[t * 3 + 1];
			const c = indices[t * 3 + 2];
			const id = comp[a];
			if (id < 0 || id !== comp[b] || id !== comp[c] || !flat.has(id)) continue;
			if (uvSpan(uvs, a, b, c) > 0.45) continue;
			const [mr, mg, mb] = flat.get(id);
			const medL = (mr + mg + mb) / 3 || 1;
			const xs = [uvToX(uvs[a * 2], width), uvToX(uvs[b * 2], width), uvToX(uvs[c * 2], width)];
			const ys = [uvToY(uvs[a * 2 + 1], height), uvToY(uvs[b * 2 + 1], height), uvToY(uvs[c * 2 + 1], height)];
			const minX = Math.min(...xs);
			const maxX = Math.max(...xs);
			const minYp = Math.min(...ys);
			const maxYp = Math.max(...ys);
			const ax = xs[0];
			const ay = ys[0];
			const bx = xs[1];
			const by = ys[1];
			const cx = xs[2];
			const cy = ys[2];
			const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
			if (area === 0) continue;
			for (let y = minYp; y <= maxYp; y++) {
				for (let x = minX; x <= maxX; x++) {
					const w0 = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
					const w1 = (cx - bx) * (y - by) - (cy - by) * (x - bx);
					const w2 = (ax - cx) * (y - cy) - (ay - cy) * (x - cx);
					const inside = (w0 >= 0 && w1 >= 0 && w2 >= 0) || (w0 <= 0 && w1 <= 0 && w2 <= 0);
					if (!inside) continue;
					const shade = Math.max(0.72, Math.min(1.28, luma[y * width + x] / medL));
					const o = (y * width + x) * 4;
					rgba[o] = Math.max(0, Math.min(255, Math.round(mr * shade)));
					rgba[o + 1] = Math.max(0, Math.min(255, Math.round(mg * shade)));
					rgba[o + 2] = Math.max(0, Math.min(255, Math.round(mb * shade)));
					rgba[o + 3] = 255;
				}
			}
		}
		const nextPng = encodePngRgba(width, height, rgba);
		const next = new Uint8Array(bin.length - png.length + nextPng.length);
		next.set(bin.subarray(0, view.byteOffset ?? 0));
		next.set(nextPng, view.byteOffset ?? 0);
		next.set(bin.subarray((view.byteOffset ?? 0) + png.length), (view.byteOffset ?? 0) + nextPng.length);
		const delta = nextPng.length - png.length;
		view.byteLength = nextPng.length;
		for (const other of json.bufferViews) {
			if (other !== view && (other.byteOffset ?? 0) > (view.byteOffset ?? 0)) {
				other.byteOffset = (other.byteOffset ?? 0) + delta;
			}
		}
		json.buffers[0].byteLength = next.length;
		return serializeGlb(json, next);
	} catch {
		return bytes;
	}
}

function readJointVecsLocal(json, bin, accIdx) {
	const acc = json.accessors?.[accIdx];
	const view = json.bufferViews?.[acc?.bufferView];
	if (!acc || !view) return null;
	const off = (view.byteOffset ?? 0) + (acc.byteOffset ?? 0);
	const count = acc.count * 4;
	const out = new Uint16Array(count);
	if (acc.componentType === 5121) {
		for (let i = 0; i < count; i++) out[i] = bin[off + i];
	} else if (acc.componentType === 5123) {
		const dv = new DataView(bin.buffer, bin.byteOffset + off);
		for (let i = 0; i < count; i++) out[i] = dv.getUint16(i * 2, true);
	} else {
		return null;
	}
	return out;
}
