import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Euler, Vector3 } from "three";
import { encodeCuboidGlb, facesFor, sniffImageMime } from "../lib/sets/cuboid-glb";
import { addRoom } from "../lib/sets/graph";
import { needsImageNormalize, jpegName } from "../lib/sets/photo-ingest";
import { canStartGenerate } from "../lib/sets/graph";
import { parseSetGraph } from "../lib/sets/parse";
import {
	photoUrlByFace,
	roomTourable,
	tourFacePhotoUrl,
	tourFaceSpecs,
	tourUsesPhoto,
	tourUvTransform,
} from "../lib/sets/tour-mesh";

async function glbCases() {
	const room = addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph.rooms[0];
	const bytes = await encodeCuboidGlb(room);
	assert.ok(bytes.byteLength > 12);
	const magic = new TextDecoder().decode(bytes.slice(0, 4));
	assert.equal(magic, "glTF");
	const json = new TextDecoder().decode(bytes);
	assert.ok(json.includes("Floor"));
	assert.ok(json.includes("Wall_PosZ"));
	assert.ok(json.includes("Ceiling"));
	// Walls face inward (same winding as Floor) so the first-person camera sees them.
	assert.equal(json.includes("[0,1,2,0,2,3]"), false);

	const well = addRoom({ rooms: [], placements: [] }, { name: "Stairs", kind: "stairwell" }).graph
		.rooms[0];
	const wellBytes = await encodeCuboidGlb(well);
	assert.ok(new TextDecoder().decode(wellBytes).includes("Stairs"));

	const shaft = addRoom({ rooms: [], placements: [] }, { name: "Lift", kind: "shaft" }).graph
		.rooms[0];
	const shaftBytes = await encodeCuboidGlb(shaft);
	assert.ok(new TextDecoder().decode(shaftBytes).includes("Cab"));
}

{
	assert.equal(needsImageNormalize("IMG_0001.HEIC"), true);
	assert.equal(needsImageNormalize("shot.avif"), true);
	assert.equal(needsImageNormalize("wall.webp"), true);
	assert.equal(needsImageNormalize("wall.jpg", "image/jpeg"), false);
	assert.equal(sniffImageMime(new Uint8Array([0xff, 0xd8, 0xff])), "image/jpeg");
	const webp = new Uint8Array(12);
	webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
	assert.equal(sniffImageMime(webp), "image/webp");
	assert.equal(jpegName("IMG_0001.HEIC"), "IMG_0001.jpg");
}

{
	const graph = parseSetGraph(
		[
			{
				id: "r1",
				name: "Hall",
				kind: "room",
				storey: 0,
				originMeters: { x: 0, y: 0, z: 0 },
				sizeMeters: { x: 4, y: 2.5, z: 3 },
				photos: [{ url: "https://x/a.jpg", face: "PosZ" }],
				glbUrl: null,
				portals: [],
			},
		],
		[],
	);
	assert.equal(graph.rooms[0].id, "r1");
	assert.equal(canStartGenerate([], "r1"), true);
}

{
	const specs = tourFaceSpecs({ x: 4, y: 2.5, z: 3 });
	const negZ = specs.find((s) => s.face === "NegZ");
	const posZ = specs.find((s) => s.face === "PosZ");
	assert.deepEqual(negZ?.position, [2, 1.25, 0]);
	assert.deepEqual(negZ?.rotation, [0, 0, 0]);
	assert.deepEqual(posZ?.position, [2, 1.25, 3]);
	assert.equal(posZ?.rotation[1], Math.PI);
	assert.equal(posZ?.usePhoto, true);
	assert.equal(specs.find((s) => s.face === "ceiling")?.usePhoto, false);
	assert.equal(tourUsesPhoto("NegZ"), true);
	assert.equal(tourUsesPhoto("ceiling"), false);
	const cropped = tourUvTransform({ uvCropX: 0.1, uvCropY: 0.08 });
	assert.equal(cropped.repeatX, 0.8);
	assert.equal(cropped.offsetX, 0.1);
	assert.equal(roomTourable({ glbUrl: null, photos: [{ url: "/p" }] }), true);
	assert.equal(roomTourable({ glbUrl: null, photos: [] }), false);
	assert.equal(photoUrlByFace([{ url: "/a", face: "NegZ" }]).get("NegZ"), "/a");
	assert.equal(tourFacePhotoUrl([{ url: "/c", face: "ceiling", name: "ceiling fill" }], "ceiling"), undefined);
	assert.equal(
		tourFacePhotoUrl([{ url: "/c", face: "ceiling", name: "ceiling surface" }], "ceiling"),
		"/c",
	);
}

/**
 * Whether a surface's picture reads the right way round for someone inside the room. `right` and `up` are where the
 * picture's own right and top point in the room: seen from the front, right × up points at the viewer; seen from the
 * back (mirrored) it points away.
 */
function readsRight(face: string, right: Vector3, up: Vector3, at: Vector3, size: { x: number; y: number; z: number }) {
	const toViewer = new Vector3(size.x / 2, size.y / 2, size.z / 2).sub(at);
	assert.ok(new Vector3().crossVectors(right, up).dot(toViewer) > 0, `${face}: the picture is mirrored`);
	if (!/floor|ceiling/i.test(face)) assert.ok(up.y > 0, `${face}: the picture stands on its head`);
}

/** The corners of a quad (x, y, z each) and their places in the picture (u, v up): the picture's right and top in the room. */
function pictureAxes(positions: number[], uvs: number[]) {
	const corner = (u: number, v: number) => {
		const i = [0, 1, 2, 3].find((n) => uvs[n * 2] === u && uvs[n * 2 + 1] === v);
		assert.ok(i !== undefined, `no corner at ${u}, ${v}`);
		return new Vector3(positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]);
	};
	const from = corner(0, 0);
	return { right: corner(1, 0).sub(from), up: corner(0, 1).sub(from), at: corner(0, 0).add(corner(1, 1)).multiplyScalar(0.5) };
}

async function picturesReadRight() {
	const size = { x: 4, y: 2.5, z: 3 };
	const faces = facesFor({ sizeMeters: size });
	assert.equal(faces.length, 6);
	for (const f of faces) {
		const { right, up, at } = pictureAxes(f.positions, f.uvs);
		readsRight(`the server's ${f.name}`, right, up, at, size);
	}

	// The Blender script lays them out with the same numbers.
	const script = readFileSync(join(import.meta.dirname, "../workers/ai-image-video/scripts/set-cuboid.py"), "utf8");
	const list = (text: string) => text.split(",").map((n) => ({ sx: size.x, sy: size.y, sz: size.z })[n.trim()] ?? Number(n));
	const quads = [...script.matchAll(/\(\s*"(\w+)",\s*"(\w+)",\s*\[([^\]]+)\],\s*\[([^\]]+)\],\s*\[([^\]]+)\],\s*\),/g)].map((m) => ({
		name: m[1],
		face: m[2],
		positions: list(m[3]),
		uvs: list(m[4]),
		indices: list(m[5]),
	}));
	assert.deepEqual(quads, faces);

	// In the file itself v counts from the top of the picture down.
	const bytes = await encodeCuboidGlb(addRoom({ rooms: [], placements: [] }, { name: "Hall" }).graph.rooms[0]);
	const view = new DataView(bytes.buffer, bytes.byteOffset);
	const length = view.getUint32(12, true);
	const gltf = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length)).replace(/\0+$/, "")) as {
		meshes: { name: string; primitives: { attributes: Record<string, number> }[] }[];
		accessors: { bufferView: number; count: number; type: string }[];
		bufferViews: { byteOffset: number }[];
	};
	const floats = (i: number) => {
		const a = gltf.accessors[i];
		return Array.from({ length: a.count * (a.type === "VEC3" ? 3 : 2) }, (_, n) =>
			view.getFloat32(28 + length + gltf.bufferViews[a.bufferView].byteOffset + n * 4, true),
		);
	};
	assert.equal(gltf.meshes.length, 6);
	for (const mesh of gltf.meshes) {
		const { POSITION, TEXCOORD_0 } = mesh.primitives[0].attributes;
		const { right, up, at } = pictureAxes(floats(POSITION), floats(TEXCOORD_0).map((n, i) => (i % 2 ? 1 - n : n)));
		readsRight(`the file's ${mesh.name}`, right, up, at, size);
	}

	// The walkthrough: three's plane shows its picture upright on the side it faces.
	for (const spec of tourFaceSpecs(size)) {
		const turn = new Euler(...spec.rotation);
		assert.ok(tourUvTransform(spec).repeatX > 0 && tourUvTransform(spec).repeatY > 0, spec.face);
		readsRight(spec.face, new Vector3(1, 0, 0).applyEuler(turn), new Vector3(0, 1, 0).applyEuler(turn), new Vector3(...spec.position), size);
	}
}

glbCases()
	.then(picturesReadRight)
	.then(() => console.log("set-cuboid-glb: ok"))
	.catch((e) => {
		console.error(e);
		process.exit(1);
	});
