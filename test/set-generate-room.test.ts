import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mergeFilledPhotos } from "../lib/sets/room-destination";
import { SET_TOUR_AMBIENT_SOUND_ID } from "../lib/sets/types";
import { facesToEdit, refsForFace } from "../workers/ai-image-video/src/set-cuboid.mjs";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

{
	const merged = mergeFilledPhotos(
		[{ url: "https://x/a.jpg", face: "PosZ" }],
		[{ url: "https://x/fill.jpg", face: "NegX", name: "NegX fill" }],
	);
	assert.equal(merged.find((p) => p.face === "PosZ")?.url, "https://x/a.jpg");
	assert.equal(merged.find((p) => p.face === "NegX")?.url, "https://x/fill.jpg");
}

// A photo taken off while the room was being built stays off; a face that had none is still filled.
{
	const made = [{ url: "https://x/made.jpg", face: "PosX", name: "PosX wall" }, { url: "https://x/fill.jpg", face: "NegX", name: "NegX fill" }];
	const start = [{ url: "https://x/z.jpg", face: "PosZ" }, { url: "https://x/p.jpg", face: "PosX" }];
	assert.deepEqual(mergeFilledPhotos([{ url: "https://x/z.jpg", face: "PosZ" }], made, start).map((p) => p.face).sort(), ["NegX", "PosZ"]);
	assert.equal(mergeFilledPhotos([...start] as never, made, start).find((p) => p.face === "PosX")?.url, "https://x/made.jpg");
	// Every way a finished room is filed says what it started with.
	assert.match(read("lib/sets/room-destination.ts"), /mergeFilledPhotos\(room\.photos, raw\.photos, \(opts\.args\.room/);
	assert.match(read("packages/actioneditor-editor/services/hf-studio-room.ts"), /startedWith: room\.photos/);
	assert.match(read("app/api/sets/[setId]/generate-room/route.ts"), /startedWith: body\.startedWith/);
	assert.match(read("packages/actioneditor-editor/services/local-library.ts"), /mergeFilledPhotos\(room\.photos, body\.photos, body\.startedWith\)/);
}

{
	const walls = [
		{ url: "https://x/z.jpg", face: "PosZ" },
		{ url: "https://x/x.jpg", face: "NegX" },
		{ url: "https://x/p.jpg", face: "PosX" },
		{ url: "https://x/n.jpg", face: "NegZ" },
	];
	const edits = facesToEdit(walls, { rectify: true });
	assert.deepEqual(
		edits.map((e) => `${e.kind}:${e.face}`),
		[
			"rectify:PosZ",
			"rectify:NegZ",
			"rectify:PosX",
			"rectify:NegX",
			"surface:floor",
			"surface:ceiling",
		],
	);
	const refs = refsForFace(walls, "NegZ");
	assert.equal(refs.image1, "https://x/n.jpg");
	assert.equal(refs.image2, "https://x/x.jpg");
	assert.equal(refs.image3, "https://x/p.jpg");
}

{
	// Job 92cec89b: one uploaded wall. By the time the floor is drawn the room also holds three flat fills;
	// the floor, the ceiling and each fill are drawn from the uploaded wall, never from a fill.
	const uploaded = [{ url: "https://x/upload.jpg", face: "PosZ" }];
	const now = [
		{ url: "https://x/rectified.jpg", face: "PosZ" },
		{ url: "https://x/fill-n.jpg", face: "NegZ" },
		{ url: "https://x/fill-p.jpg", face: "PosX" },
		{ url: "https://x/fill-x.jpg", face: "NegX" },
	];
	for (const face of ["floor", "ceiling", "NegZ", "PosX", "NegX"]) {
		assert.deepEqual(
			refsForFace(now, face, uploaded),
			{ image1: "https://x/upload.jpg", image2: undefined, image3: undefined },
			face,
		);
	}
	// The uploaded wall itself is still flattened from the room as it stands.
	assert.equal(refsForFace(uploaded, "PosZ", uploaded).image1, "https://x/upload.jpg");
	// Two uploaded walls: a missing wall takes its uploaded neighbour first.
	const two = [
		{ url: "https://x/far.jpg", face: "PosZ" },
		{ url: "https://x/left.jpg", face: "NegX" },
	];
	assert.deepEqual(refsForFace(two, "NegZ", two), { image1: "https://x/left.jpg", image2: "https://x/far.jpg", image3: undefined });
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /refsForFace\(drawn, face, uploadedPhotos\)/);
	// A filled wall or the floor is drawn without the colour lock written for people.
	// Flattening an uploaded wall keeps the lock: without it the window was lost.
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /kind === "rectify" \? \{\} : \{ skipLightingLock: true \}/);
	// The ceiling is the top strip of the uploaded wall itself, with no klein draw; neither surface prompt says what to leave out.
	assert.match(read("workers/ai-image-video/src/controller.mjs"), /strip\?\.byteLength\s*\? \{ bytes: strip \}\s*: viaStudio\s*\?[\s\S]{0,600}?: await locked\(/);
	const prompts = read("workers/ai-image-video/src/set-cuboid.mjs");
	assert.match(prompts, /Match the ceiling's own paint colour and lighting\. A flat texture\./);
	assert.match(prompts, /Match the flooring material and lighting\. A flat texture\./);
}

{
	const generate = read("lib/sets/generate-room.ts");
	assert.match(generate, /dispatchBrowserJob/);
	assert.match(generate, /tool: "set_generate_room"/);
	assert.doesNotMatch(
		generate,
		/usedBlender = await cuboidFeatureReady/,
		"usedBlender must not be the fleet feature flag",
	);
	assert.match(generate, /usedBlender: false/);
	assert.match(generate, /usedBlenderFromResult/);

	const blender = read("workers/ai-image-video/scripts/set-cuboid.py");
	assert.match(blender, /Inward quads/);
	assert.doesNotMatch(blender, /primitive_cube_add/);
	const sidecar = read("workers/ai-image-video/src/set-cuboid.mjs");
	assert.match(sidecar, /localizePhotos/);
	assert.match(sidecar, /rectifyWallPrompt/);
	assert.match(sidecar, /facesToEdit/);
	assert.match(sidecar, /refsForFace/);

	const controller = read("workers/ai-image-video/src/controller.mjs");
	assert.match(controller, /bakeSetCuboid/);
	assert.match(controller, /usedBlender: true/);
	assert.match(controller, /bundleReady\(composeBundleId\(\)\)/);
	assert.match(controller, /fillWallPrompt/);
	assert.match(controller, /rectifyWallPrompt/);
	// The person's own studio is asked otherwise: one photo a surface, in words of its own.
	assert.match(controller, /viaStudio \? \{ image1: studioPhotoFor\(uploadedPhotos, face\) \} : refsForFace\(drawn, face, uploadedPhotos\)/);
	assert.match(controller, /prompt: studioRoomPrompt\(kind, face\)/);
	assert.match(controller, /rectifyWalls/);
	assert.match(controller, /switchToIdle/);
	assert.match(generate, /rectifyWalls/);

	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /opts\.tool === "set_generate_room"/);

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(ops, /SET_TOUR_AMBIENT_SOUND_ID/);
	assert.match(ops, /editorAddSound/);
	assert.equal(SET_TOUR_AMBIENT_SOUND_ID, "ambient-interior-room-1");

	const catalog = read("packages/actioneditor-core/src/audio/sound-library-engine.ts");
	assert.match(catalog, /ambient-interior-room-1/);
	assert.match(catalog, /generateInteriorRoomTone/);

	// A failed room job unlocks the room through the shared job-end sync.
	const jobs = read("app/api/worker/jobs/route.ts");
	assert.match(jobs, /syncDomainOnJobEnd\(/);
	const sync = read("lib/mcp/job-domain-sync.ts");
	assert.match(
		sync,
		/row\.tool === "set_generate_room"[\s\S]{0,400}releaseGeneratingRoomFromJob/,
	);
}

console.log("set-generate-room: ok");
