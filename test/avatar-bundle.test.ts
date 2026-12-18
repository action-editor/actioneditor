/**
 * The avatar zip's manifest (lib/avatar/bundle.ts): what a zip says is
 * checked before it is trusted, and file names stay inside their folder.
 */
import assert from "node:assert/strict";
import {
	AvatarBundleError,
	avatarBundleZipName,
	avatarMediaFileName,
	lookTagsOf,
	readAvatarManifest,
} from "@/lib/avatar/bundle";

// Not an avatar zip, or a newer one, says why.
assert.throws(() => readAvatarManifest(null), AvatarBundleError);
assert.throws(() => readAvatarManifest("{nope"), AvatarBundleError);
assert.throws(() => readAvatarManifest('{"format":"actioneditor.pipeline-bundle"}'), /not an avatar/);
assert.throws(() => readAvatarManifest('{"format":"actioneditor.avatar","version":99}'), /newer/);

// Values fall back; only images/… and clips/… paths in their own list are read.
{
	const m = readAvatarManifest(
		JSON.stringify({
			format: "actioneditor.avatar",
			version: 1,
			name: "  Maya ",
			subjectKind: "robot",
			bio: " ",
			generationPrompts: ["a", 3, ""],
			images: [
				{ path: "images/1-face.jpg", name: "face.jpg", type: "image/jpeg" },
				{ path: "../avatar.json", name: "x" },
				{ path: "clips/1-a.mp4" },
				{ path: "images/sub/dir.png" },
				{ path: "images/.." },
				{ path: "images/2-side.png" },
			],
			clips: [{ path: "clips/1-walk.mp4", name: "walk.mp4", type: "video/mp4" }, "junk"],
		}),
	);
	assert.equal(m.name, "Maya");
	assert.equal(m.subjectKind, "ai");
	assert.equal(m.bio, null);
	assert.deepEqual(m.generationPrompts, ["a"]);
	assert.deepEqual(
		m.images.map((i) => [i.path, i.name, i.type]),
		[
			["images/1-face.jpg", "face.jpg", "image/jpeg"],
			["images/2-side.png", "2-side.png", ""],
		],
	);
	assert.deepEqual(m.clips.map((c) => c.path), ["clips/1-walk.mp4"]);
}

// File names: numbered, no slashes, the extension from the name or the type.
assert.equal(avatarMediaFileName(0, "../My Face!.JPG", "image/jpeg"), "1-My-Face.jpg");
assert.equal(avatarMediaFileName(2, "clip", "video/quicktime"), "3-clip.mov");
assert.equal(avatarMediaFileName(1, "", ""), "2-file");
assert.equal(avatarBundleZipName("Maya / v2"), "Maya-v2.avatar.actioneditor.zip");
assert.equal(avatarBundleZipName("***"), "avatar.avatar.actioneditor.zip");

// Look tags travel, checked; anything naming another file, or this browser's, stays behind.
{
	assert.equal(lookTagsOf(null), undefined);
	assert.equal(lookTagsOf({ url: "https://x/a.jpg", name: "a.jpg" }), undefined);
	const tags = lookTagsOf({
		url: "local://abc",
		name: "a.jpg",
		fileId: "f1",
		top: "t-shirt",
		topColor: "Red",
		build: 42.5,
		action: "standing",
		activity: "cooking",
		location: "kitchen",
		pinned: true,
		inspectedAt: "2026-12-03T00:00:00.000Z",
		editedFrom: ["https://x/b.jpg"],
		duplicateOf: "https://x/c.jpg",
		sourceStill: true,
	});
	assert.equal(tags?.top, "t-shirt");
	assert.equal(tags?.build, 42.5);
	assert.equal(tags?.activity, "cooking");
	assert.equal(tags?.pinned, true);
	for (const k of ["url", "name", "fileId", "editedFrom", "duplicateOf", "sourceStill"]) assert.ok(!(k in (tags ?? {})), k);
	const m = readAvatarManifest(
		JSON.stringify({
			format: "actioneditor.avatar",
			version: 1,
			images: [{ path: "images/1-a.jpg", look: { top: "hoodie", duplicateOf: "x" } }, { path: "images/2-b.jpg", look: "junk" }],
			clips: [{ path: "clips/1-a.mp4", look: { action: "walking", build: 10 } }],
		}),
	);
	assert.deepEqual(m.images[0].look, { top: "hoodie" });
	assert.equal(m.images[1].look, undefined);
	assert.equal(m.clips[0].look?.action, "walking");
}

console.log("avatar-bundle: ok");
