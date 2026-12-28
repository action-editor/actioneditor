/**
 * Minimal textured cuboid GLB (metres, y-up). Named nodes match the plan:
 * Floor, Ceiling, Wall_PosZ, Wall_NegZ, Wall_PosX, Wall_NegX.
 * Stairwell / shaft add Stairs or Shaft+Cab empties (same box, extra node).
 */

import type { SetFace, SetRoom } from "./types";

type FaceSpec = {
	name: string;
	face: SetFace;
	positions: number[];
	/** Where each corner lies in the picture: u to the right, v up, so that it reads the right way round from inside the room. */
	uvs: number[];
	indices: number[];
};

/** The surfaces as workers/ai-image-video/scripts/set-cuboid.py has them, number for number (test/set-cuboid-glb.test.ts). */
export function facesFor(room: Pick<SetRoom, "sizeMeters">): FaceSpec[] {
	const sx = room.sizeMeters.x;
	const sy = room.sizeMeters.y;
	const sz = room.sizeMeters.z;
	return [
		{
			name: "Floor",
			face: "floor",
			positions: [0, 0, 0, sx, 0, 0, sx, 0, sz, 0, 0, sz],
			uvs: [0, 1, 1, 1, 1, 0, 0, 0],
			indices: [0, 2, 1, 0, 3, 2],
		},
		{
			name: "Ceiling",
			face: "ceiling",
			positions: [0, sy, 0, 0, sy, sz, sx, sy, sz, sx, sy, 0],
			uvs: [0, 0, 0, 1, 1, 1, 1, 0],
			indices: [0, 2, 1, 0, 3, 2],
		},
		{
			name: "Wall_PosZ",
			face: "PosZ",
			positions: [0, 0, sz, sx, 0, sz, sx, sy, sz, 0, sy, sz],
			uvs: [1, 0, 0, 0, 0, 1, 1, 1],
			indices: [0, 2, 1, 0, 3, 2],
		},
		{
			name: "Wall_NegZ",
			face: "NegZ",
			positions: [sx, 0, 0, 0, 0, 0, 0, sy, 0, sx, sy, 0],
			uvs: [1, 0, 0, 0, 0, 1, 1, 1],
			indices: [0, 2, 1, 0, 3, 2],
		},
		{
			name: "Wall_PosX",
			face: "PosX",
			positions: [sx, 0, sz, sx, 0, 0, sx, sy, 0, sx, sy, sz],
			uvs: [1, 0, 0, 0, 0, 1, 1, 1],
			indices: [0, 2, 1, 0, 3, 2],
		},
		{
			name: "Wall_NegX",
			face: "NegX",
			positions: [0, 0, 0, 0, 0, sz, 0, sy, sz, 0, sy, 0],
			uvs: [1, 0, 0, 0, 0, 1, 1, 1],
			indices: [0, 2, 1, 0, 3, 2],
		},
	];
}

function align4(n: number): number {
	return (n + 3) & ~3;
}

function concat(chunks: Uint8Array[]): Uint8Array {
	const len = chunks.reduce((s, c) => s + c.length, 0);
	const out = new Uint8Array(len);
	let o = 0;
	for (const c of chunks) {
		out.set(c, o);
		o += c.length;
	}
	return out;
}

export function sniffImageMime(bytes: Uint8Array): string {
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) {
		return "image/png";
	}
	return "image/jpeg";
}

/** A photo is a few MB; the cap keeps a wrong URL from filling memory. */
const PHOTO_MAX_BYTES = 25 * 1024 * 1024;

/** Photo URLs are the set owner's to type: read through the public-only reader (or our own storage). */
async function fetchPhotoBytes(url: string): Promise<Uint8Array | null> {
	try {
		const { readStoredOrPublicUrlBytes } = await import("@/lib/util/url-bytes");
		const read = await readStoredOrPublicUrlBytes(url, { cap: PHOTO_MAX_BYTES, timeoutMs: 60_000 });
		return new Uint8Array(read.bytes);
	} catch {
		return null;
	}
}

export async function encodeCuboidGlb(room: SetRoom): Promise<Uint8Array> {
	const faceList = facesFor(room);
	const photoByFace = new Map(room.photos.filter((p) => p.face).map((p) => [p.face as string, p.url]));

	const binParts: Uint8Array[] = [];
	let binOffset = 0;
	const bufferViews: Record<string, unknown>[] = [];
	const accessors: Record<string, unknown>[] = [];
	const images: Record<string, unknown>[] = [];
	const textures: Record<string, unknown>[] = [];
	const materials: Record<string, unknown>[] = [];
	const meshes: Record<string, unknown>[] = [];
	const nodes: Record<string, unknown>[] = [{ name: room.kind === "shaft" ? "Shaft" : room.name, children: [] as number[] }];
	const rootChildren: number[] = [];

	function pushView(bytes: Uint8Array, target?: number): number {
		const padded = new Uint8Array(align4(bytes.length));
		padded.set(bytes);
		binParts.push(padded);
		const viewIndex = bufferViews.length;
		bufferViews.push({
			buffer: 0,
			byteOffset: binOffset,
			byteLength: bytes.length,
			...(target != null ? { target } : {}),
		});
		binOffset += padded.length;
		return viewIndex;
	}

	function minMax(data: number[], stride: number): { min: number[]; max: number[] } {
		const min = Array.from({ length: stride }, () => Number.POSITIVE_INFINITY);
		const max = Array.from({ length: stride }, () => Number.NEGATIVE_INFINITY);
		for (let i = 0; i < data.length; i += stride) {
			for (let k = 0; k < stride; k++) {
				const v = data[i + k] ?? 0;
				if (v < min[k]) min[k] = v;
				if (v > max[k]) max[k] = v;
			}
		}
		return { min, max };
	}

	function pushFloatAttr(data: number[], type: string): number {
		const buf = new ArrayBuffer(data.length * 4);
		new Float32Array(buf).set(data);
		const view = pushView(new Uint8Array(buf), 34962);
		const stride = type === "VEC3" ? 3 : 2;
		const count = data.length / stride;
		const { min, max } = minMax(data, stride);
		const accessor = accessors.length;
		accessors.push({ bufferView: view, componentType: 5126, count, type, min, max });
		return accessor;
	}

	function pushIndices(data: number[]): number {
		const buf = new ArrayBuffer(data.length * 2);
		new Uint16Array(buf).set(data);
		const view = pushView(new Uint8Array(buf), 34963);
		const { min, max } = minMax(data, 1);
		const accessor = accessors.length;
		accessors.push({
			bufferView: view,
			componentType: 5123,
			count: data.length,
			type: "SCALAR",
			min,
			max,
		});
		return accessor;
	}

	for (const face of faceList) {
		const posAcc = pushFloatAttr(face.positions, "VEC3");
		// glTF counts v from the top of a picture down.
		const uvAcc = pushFloatAttr(face.uvs.map((n, i) => (i % 2 ? 1 - n : n)), "VEC2");
		const idxAcc = pushIndices(face.indices);
		let material = materials.length;
		const url = photoByFace.get(face.face);
		let imageBytes: Uint8Array | null = null;
		if (url) imageBytes = await fetchPhotoBytes(url);
		if (imageBytes && imageBytes.length > 0) {
			const imgView = pushView(imageBytes);
			const imageIndex = images.length;
			images.push({ mimeType: sniffImageMime(imageBytes), bufferView: imgView });
			const texIndex = textures.length;
			textures.push({ source: imageIndex });
			materials.push({
				name: face.name,
				pbrMetallicRoughness: {
					baseColorTexture: { index: texIndex },
					metallicFactor: 0,
					roughnessFactor: 0.9,
				},
			});
		} else {
			const dim = face.face === "floor" ? [0.35, 0.32, 0.28, 1] : [0.22, 0.22, 0.24, 1];
			materials.push({
				name: face.name,
				pbrMetallicRoughness: {
					baseColorFactor: dim,
					metallicFactor: 0,
					roughnessFactor: 0.95,
				},
			});
		}
		const meshIndex = meshes.length;
		meshes.push({
			name: face.name,
			primitives: [
				{
					attributes: { POSITION: posAcc, TEXCOORD_0: uvAcc },
					indices: idxAcc,
					material,
				},
			],
		});
		const nodeIndex = nodes.length;
		nodes.push({ name: face.name, mesh: meshIndex });
		rootChildren.push(nodeIndex);
	}

	if (room.kind === "stairwell") {
		const nodeIndex = nodes.length;
		nodes.push({ name: "Stairs", translation: [room.sizeMeters.x * 0.25, 0.01, 0.2] });
		rootChildren.push(nodeIndex);
	}
	if (room.kind === "shaft") {
		const nodeIndex = nodes.length;
		nodes.push({
			name: "Cab",
			translation: [0.1, 0.05, 0.1],
		});
		rootChildren.push(nodeIndex);
	}

	(nodes[0] as { children: number[] }).children = rootChildren;

	const json: Record<string, unknown> = {
		asset: { version: "2.0", generator: "extensible-content-set-cuboid" },
		scene: 0,
		scenes: [{ nodes: [0] }],
		nodes,
		meshes,
		materials,
		accessors,
		bufferViews,
		buffers: [{ byteLength: binOffset }],
	};
	if (images.length) json.images = images;
	if (textures.length) json.textures = textures;

	const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
	const jsonPad = new Uint8Array(align4(jsonBytes.length));
	jsonPad.set(jsonBytes);
	const bin = concat(binParts);
	const binPad = new Uint8Array(align4(bin.length));
	binPad.set(bin);

	const total = 12 + 8 + jsonPad.length + 8 + binPad.length;
	const out = new ArrayBuffer(total);
	const view = new DataView(out);
	const u8 = new Uint8Array(out);
	view.setUint32(0, 0x46546c67, true);
	view.setUint32(4, 2, true);
	view.setUint32(8, total, true);
	view.setUint32(12, jsonPad.length, true);
	view.setUint32(16, 0x4e4f534a, true);
	u8.set(jsonPad, 20);
	const binHeader = 20 + jsonPad.length;
	view.setUint32(binHeader, binPad.length, true);
	view.setUint32(binHeader + 4, 0x004e4942, true);
	u8.set(binPad, binHeader + 8);
	return u8;
}
