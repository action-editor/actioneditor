import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseMediaRefs } from "../lib/avatar/types";
import {
	mergeObjectMedia,
	splitObjectMedia,
	stillPhotos,
} from "../lib/object/models";
import {
	meshUrlFromResult,
	parseMeshSourceImageUrl,
} from "../lib/object/generate-mesh";
import { avatarPatchWithGeneratedMesh, meshesFromFinishedJobs } from "../lib/avatar/meshes";
import {
	objectPatchWithGeneratedMesh,
	parseMeshDestination,
	requireMeshDestination,
} from "../lib/object/mesh-destination";

test("parseMeshSourceImageUrl accepts http(s)", () => {
	assert.equal(
		parseMeshSourceImageUrl("https://cdn.example/obj.jpg"),
		"https://cdn.example/obj.jpg",
	);
	assert.equal(
		parseMeshSourceImageUrl("  http://cdn.example/obj.png  "),
		"http://cdn.example/obj.png",
	);
});

test("parseMeshSourceImageUrl rejects missing or non-http", () => {
	assert.throws(() => parseMeshSourceImageUrl(""), /required/);
	assert.throws(() => parseMeshSourceImageUrl(null), /required/);
	assert.throws(() => parseMeshSourceImageUrl("ftp://x/a.jpg"), /http/);
	assert.throws(() => parseMeshSourceImageUrl("not-a-url"), /http/);
});

test("meshUrlFromResult prefers glbUrl then url", () => {
	assert.equal(meshUrlFromResult({ glbUrl: "https://cdn/a.glb", url: "https://cdn/b.glb" }), "https://cdn/a.glb");
	assert.equal(meshUrlFromResult({ url: "https://cdn/b.glb" }), "https://cdn/b.glb");
	assert.equal(meshUrlFromResult({ ok: true }), null);
	assert.equal(meshUrlFromResult(null), null);
});

test("split/merge keeps extra meshes in photos as kind:model", () => {
	const { photos, modelUrl } = mergeObjectMedia(
		[{ url: "https://cdn/p.jpg", kind: "photo" }],
		[
			{ url: "https://cdn/a.glb", name: "A", kind: "model" },
			{ url: "https://cdn/b.glb", name: "B", kind: "model" },
		],
	);
	assert.equal(modelUrl, "https://cdn/a.glb");
	assert.equal(photos.length, 2);
	assert.equal(photos[0]?.kind, "photo");
	assert.equal(photos[1]?.kind, "model");
	assert.equal(photos[1]?.url, "https://cdn/b.glb");

	const split = splitObjectMedia(photos, modelUrl);
	assert.deepEqual(split.stills.map((s) => s.url), ["https://cdn/p.jpg"]);
	assert.deepEqual(split.models.map((m) => m.url), ["https://cdn/a.glb", "https://cdn/b.glb"]);
	assert.deepEqual(stillPhotos(photos).map((p) => p.url), ["https://cdn/p.jpg"]);
});

test("parseMeshDestination requires an object or a name", () => {
	assert.deepEqual(parseMeshDestination({}), { objectId: null, name: null });
	assert.deepEqual(parseMeshDestination({ objectId: "  ob-1  ", name: "Skip" }), {
		objectId: "ob-1",
		name: "Skip",
	});
	assert.throws(() => requireMeshDestination({}), /Choose an object/);
	assert.equal(requireMeshDestination({ name: "Mug" }).name, "Mug");
});

test("objectPatchWithGeneratedMesh is idempotent and keeps stills", () => {
	const first = objectPatchWithGeneratedMesh({
		photos: [{ url: "https://cdn/p.jpg", kind: "photo" }],
		modelUrl: null,
		glbUrl: "https://cdn/a.glb",
		sourcePhoto: { url: "https://cdn/p.jpg", kind: "photo" },
	});
	assert.equal(first.changed, true);
	assert.equal(first.modelUrl, "https://cdn/a.glb");
	assert.deepEqual(first.photos.map((p) => p.url), ["https://cdn/p.jpg"]);

	const again = objectPatchWithGeneratedMesh({
		photos: first.photos,
		modelUrl: first.modelUrl,
		glbUrl: "https://cdn/a.glb",
	});
	assert.equal(again.changed, false);
	assert.equal(again.modelUrl, "https://cdn/a.glb");

	const second = objectPatchWithGeneratedMesh({
		photos: first.photos,
		modelUrl: first.modelUrl,
		glbUrl: "https://cdn/b.glb",
		sourcePhoto: { url: "https://cdn/q.jpg", kind: "photo" },
	});
	assert.equal(second.changed, true);
	assert.equal(second.modelUrl, "https://cdn/a.glb");
	assert.ok(second.photos.some((p) => p.url === "https://cdn/b.glb" && p.kind === "model"));
	assert.ok(second.photos.some((p) => p.url === "https://cdn/q.jpg"));
});

test("avatar meshes stay attached to the photo they were built from", () => {
	const first = avatarPatchWithGeneratedMesh({
		sourceImages: [{ url: "https://cdn/p.jpg", kind: "photo" }],
		modelUrl: null,
		glbUrl: "https://cdn/a.glb",
		sourcePhotoUrl: "https://cdn/p.jpg",
	});
	assert.equal(first.modelUrl, "https://cdn/a.glb");
	assert.equal(first.sourceImages.find((row) => row.kind === "model")?.editedFrom?.[0], "https://cdn/p.jpg");
	const again = avatarPatchWithGeneratedMesh({
		sourceImages: first.sourceImages,
		modelUrl: first.modelUrl,
		glbUrl: "https://cdn/a.glb",
		sourcePhotoUrl: "https://cdn/p.jpg",
	});
	assert.equal(again.changed, false);
	const second = avatarPatchWithGeneratedMesh({
		sourceImages: first.sourceImages,
		modelUrl: first.modelUrl,
		glbUrl: "https://cdn/b.glb",
		sourcePhotoUrl: "https://cdn/q.jpg",
	});
	assert.equal(second.modelUrl, "https://cdn/b.glb");
	assert.equal(
		second.sourceImages.filter((row) => row.kind === "model").length,
		2,
	);
	assert.equal(
		second.sourceImages.find((row) => row.url === "https://cdn/a.glb")?.editedFrom?.[0],
		"https://cdn/p.jpg",
	);
});

test("finished mesh jobs group by the photo and the avatar", () => {
	const meshes = meshesFromFinishedJobs(
		[
			{
				args: { image: "https://cdn/p.jpg", avatarId: "ava" },
				result: { glbUrl: "https://cdn/a.glb" },
			},
			{
				args: { image: "https://cdn/p.jpg", avatarId: "ava" },
				result: { url: "https://cdn/b.glb" },
			},
			{
				args: { image: "https://cdn/other.jpg", avatarId: "someone-else" },
				result: { glbUrl: "https://cdn/nope.glb" },
			},
		],
		"ava",
		new Set(["https://cdn/p.jpg"]),
	);
	assert.deepEqual(
		meshes.map((mesh) => mesh.url),
		["https://cdn/a.glb", "https://cdn/b.glb"],
	);
	assert.equal(meshes[0]?.editedFrom?.[0], "https://cdn/p.jpg");
	assert.equal(meshes[1]?.editedFrom?.[0], "https://cdn/p.jpg");
});

test("Add object folds library pickers into the same modal", () => {
	const dialog = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/editor/ObjectEditorDialog.tsx"),
		"utf8",
	);
	assert.match(dialog, /embedded/);
	assert.match(dialog, /embedded\s*\n\s*title=\{t\("choosePhotoFor3d"\)\}/);
	// The dialog's copy lives in the English messages (lib/i18n).
	const copy = readFileSync(join(process.cwd(), "lib/i18n/messages/en/editorPanelsB.json"), "utf8");
	assert.match(copy, /"choosePhotoFor3d": "Choose a photo to turn into a 3D model"/);
	assert.doesNotMatch(
		dialog,
		/EDITOR_PICKER_OVERLAY_CLASS/,
		"the 3D photo picker must not open a second overlay",
	);
	const attachBlocks = dialog.split("<LibraryFileAttachButtons");
	assert.ok(attachBlocks.length >= 4, "photos, videos, and models each have a picker");
	for (const block of attachBlocks.slice(1)) {
		assert.match(block, /embedded/, "Choose from Sources expands in the Add object card");
	}
	assert.match(copy, /Save 3D to/);
	assert.match(copy, /Make packshot 3D from a photo/);
	assert.match(copy, /Clear glass \/ see-through packaging/);
	assert.doesNotMatch(dialog, /Mixamo/);
	assert.doesNotMatch(dialog, /Make a 3D character/);
	assert.match(dialog, /objectId: destId/);
	assert.match(dialog, /leaveModelUntouched/);
	assert.match(
		copy,
		/you can\s+close this window/,
		"destination is server-side so closing the dialog is safe",
	);
	assert.match(
		dialog,
		/libraryObjects.find/,
		"finished mesh must appear in the same modal via the objects store",
	);
	assert.match(
		dialog,
		/\(meshProgress\.job\?\.done \|\| meshMadeHere\) && !meshBusy \?/,
		"a finished job must not leave a 100% bar with no preview",
	);
});

test("Add avatar folds library pickers into the same modal", () => {
	const dialog = readFileSync(
		join(process.cwd(), "packages/actioneditor-editor/editor/AvatarEditorDialog.tsx"),
		"utf8",
	);
	assert.doesNotMatch(
		dialog,
		/EDITOR_PICKER_OVERLAY_CLASS/,
		"avatar source pickers must not open a second overlay",
	);
	const attachBlocks = dialog.split("<LibraryFileAttachButtons");
	assert.ok(attachBlocks.length >= 4, "images, voice samples, and clips each have a picker");
	for (const block of attachBlocks.slice(1)) {
		assert.match(block, /embedded/, "Choose from Sources expands in the Add avatar card");
	}
	// The copy lives in the English messages since the dialog was translated.
	const copy = JSON.stringify(
		JSON.parse(
			readFileSync(join(process.cwd(), "lib/i18n/messages/en/editorPanelsA.json"), "utf8"),
		).avatarEditorDialog ?? {},
	);
	assert.match(dialog, /t\("make"\)/);
	assert.match(copy, /Make a 3D character from this photo/);
	assert.match(copy, /Photos used for 3D/);
	assert.match(copy, /Add a photo/);
	assert.match(copy, /This avatar’s photos/);
	assert.match(dialog, /meshProgress\.job\?\.failed/);
	assert.match(dialog, /setMeshBusy\(false\)/);
	assert.match(dialog, /t\("addPhotoFirst"\)/);
	assert.match(copy, /Add a photo first/);
	assert.match(dialog, /\/api\/avatars\/generate-mesh/);
	assert.match(copy, /Mixamo/);
	assert.match(dialog, /persistAvatar/);
	const saveFn = dialog.slice(
		dialog.indexOf("const save ="),
		dialog.indexOf("const startCharacterMesh"),
	);
	assert.doesNotMatch(saveFn, /generate-mesh/);
});

test("mesh jobs record the object destination before enqueue", () => {
	const start = readFileSync(join(process.cwd(), "lib/object/generate-mesh.ts"), "utf8");
	assert.match(start, /requireMeshDestination/);
	assert.match(start, /ensureMeshDestinationObject/);
	assert.match(start, /objectId: ensured.objectId/);
	const objectFn = start.slice(
		start.indexOf("startObjectMeshGeneration"),
		start.indexOf("startAvatarMeshGeneration"),
	);
	assert.match(objectFn, /editor_generate_product_mesh/);
	assert.doesNotMatch(objectFn, /tool: "editor_generate_mesh"/);
	assert.match(objectFn, /assertProductMeshReady/);
	assert.match(objectFn, /clearGlass/);
	assert.match(objectFn, /watertight/);
	assert.match(start, /startAvatarMeshGeneration/);
	assert.match(start, /assertCharacterMeshReady/);
	assert.match(start, /CHARACTER_MESH_NOT_READY/);
	assert.doesNotMatch(start, /CHARACTER_RIG_NOT_READY/);
	assert.match(start, /avatarId: ensured.avatarId/);
	assert.doesNotMatch(start, /Hunyuan Mini/);
	const route = readFileSync(join(process.cwd(), "app/api/objects/generate-mesh/route.ts"), "utf8");
	assert.match(route, /objectId: body.objectId/);
	assert.match(route, /name: body.name/);
});

test("parseMediaRefs keeps kind:model", () => {
	const refs = parseMediaRefs([
		{ url: "https://cdn/a.glb", name: "Mesh", kind: "model" },
		{ url: "https://cdn/p.jpg", kind: "photo" },
	]);
	assert.equal(refs[0]?.kind, "model");
	assert.equal(refs[1]?.kind, "photo");
	assert.equal(refs[0]?.top, undefined);
	const tagged = parseMediaRefs([
		{ url: "https://cdn/p.jpg", kind: "model", top: "hoodie", topColor: "Red", contentHash: "h", duplicateOf: "https://cdn/c.jpg" },
	]);
	assert.equal(tagged[0]?.kind, "model");
	assert.equal(tagged[0]?.top, "hoodie");
	assert.equal(tagged[0]?.topColor, "red");
	assert.equal(tagged[0]?.contentHash, "h");
	assert.equal(tagged[0]?.duplicateOf, "https://cdn/c.jpg");
});
