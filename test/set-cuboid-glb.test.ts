import assert from "node:assert/strict";
import { encodeCuboidGlb, sniffImageMime } from "../lib/sets/cuboid-glb";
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
	assert.equal(posZ?.uvFlipX, true);
	assert.equal(posZ?.usePhoto, true);
	assert.equal(specs.find((s) => s.face === "ceiling")?.usePhoto, false);
	assert.equal(tourUsesPhoto("NegZ"), true);
	assert.equal(tourUsesPhoto("ceiling"), false);
	const flipped = tourUvTransform({ uvCropX: 0.1, uvCropY: 0.08, uvFlipX: true });
	assert.equal(flipped.repeatX, -0.8);
	assert.equal(flipped.offsetX, 0.9);
	assert.equal(roomTourable({ glbUrl: null, photos: [{ url: "/p" }] }), true);
	assert.equal(roomTourable({ glbUrl: null, photos: [] }), false);
	assert.equal(photoUrlByFace([{ url: "/a", face: "NegZ" }]).get("NegZ"), "/a");
	assert.equal(tourFacePhotoUrl([{ url: "/c", face: "ceiling", name: "ceiling fill" }], "ceiling"), undefined);
	assert.equal(
		tourFacePhotoUrl([{ url: "/c", face: "ceiling", name: "ceiling surface" }], "ceiling"),
		"/c",
	);
}

glbCases()
	.then(() => console.log("set-cuboid-glb: ok"))
	.catch((e) => {
		console.error(e);
		process.exit(1);
	});
