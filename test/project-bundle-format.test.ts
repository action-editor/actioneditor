/**
 * The project file's format (lib/project-bundle/format.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	buildProjectBundle,
	editAssetSrcs,
	editSrcs,
	isProjectBundleName,
	PROJECT_BUNDLE_FORMAT,
	ProjectBundleError,
	projectBundleZipName,
	readProjectBundle,
	rewriteEditSrcs,
} from "../lib/project-bundle/format";

const bytes = (s: string) => new TextEncoder().encode(s);
const edit = {
	timeline: {
		tracks: [
			{ clips: [{ asset: { type: "video", src: "local://vid1" }, start: 0 }, { asset: { type: "video", src: "local://vid1" }, start: 5 }] },
			{ clips: [{ asset: { type: "audio", src: "disk://disk_0123456789abcdef" } }, { asset: { type: "image", src: "https://cdn.example/logo.png" } }] },
		],
	},
	output: { format: "mp4" },
};

test("file names", () => {
	assert.equal(projectBundleZipName('Spring: "sale" / v2.'), "Spring sale v2.aeproject.zip");
	assert.equal(projectBundleZipName("  "), "Untitled.aeproject.zip");
	assert.equal(isProjectBundleName("My Ad.AEPROJECT.zip"), true);
	assert.equal(isProjectBundleName("notes.zip"), false);
});

test("a project goes into entries and comes back the same, media bytes included", () => {
	const built = buildProjectBundle({
		name: "Spring sale",
		edit,
		now: Date.UTC(2026, 10, 17),
		media: [
			{ src: "local://vid1", name: "My clip (1).mp4", type: "video/mp4", size: 5, bytes: bytes("video"), metadata: { duration: 12 } },
			{ src: "local://vid1", name: "dup.mp4", type: "video/mp4", size: 5, bytes: bytes("video") },
			{ src: "disk://disk_0123456789abcdef", name: "music.mp3", type: "audio/mpeg", size: 5, bytes: bytes("music") },
		],
	});
	assert.deepEqual(Object.keys(built.entries).sort(), ["manifest.json", "media/001-My_clip_1_.mp4", "media/003-music.mp3", "template.json"]);
	assert.equal(built.manifest.format, PROJECT_BUNDLE_FORMAT);
	assert.equal(built.manifest.exportedAt, "2026-11-17T00:00:00.000Z");
	assert.equal(built.manifest.media.length, 2, "one row per src");
	assert.deepEqual(built.withoutBytes, []);

	const back = readProjectBundle(built.entries);
	assert.equal(back.name, "Spring sale");
	assert.deepEqual(back.edit, edit);
	assert.deepEqual(back.media.map((m) => [m.src, m.name, m.type, m.size, new TextDecoder().decode(m.bytes ?? new Uint8Array())]), [
		["local://vid1", "My clip (1).mp4", "video/mp4", 5, "video"],
		["disk://disk_0123456789abcdef", "music.mp3", "audio/mpeg", 5, "music"],
	]);
	assert.deepEqual(back.media[0].metadata, { duration: 12 });
});

test("a file past the size limit, or with no bytes, is listed without them", () => {
	const built = buildProjectBundle({
		name: "Big",
		edit,
		maxBytes: 8,
		media: [
			{ src: "local://a", name: "a.mp4", type: "video/mp4", size: 5, bytes: bytes("12345") },
			{ src: "local://b", name: "b.mp4", type: "video/mp4", size: 5, bytes: bytes("12345") },
			{ src: "disk://disk_gone000000000000", name: "gone.mov", type: "video/quicktime", size: 900, bytes: null },
			{ src: "local://c", name: "c.png", type: "image/png", size: 2, bytes: bytes("12") },
		],
	});
	assert.deepEqual(built.withoutBytes.map((r) => [r.src, r.missing, r.size]), [
		["local://b", "too-large", 5],
		["disk://disk_gone000000000000", "unavailable", 900],
	]);
	const back = readProjectBundle(built.entries);
	assert.deepEqual(back.media.map((m) => [m.src, m.bytes ? m.bytes.byteLength : null, m.missing]), [
		["local://a", 5, undefined],
		["local://b", null, "too-large"],
		["disk://disk_gone000000000000", null, "unavailable"],
		["local://c", 2, undefined],
	]);
});

test("a file that is not a project file, is from a newer app, or names a path outside itself is refused or made harmless", () => {
	assert.throws(() => readProjectBundle({}), ProjectBundleError);
	assert.throws(() => readProjectBundle({ "manifest.json": "{", "template.json": "{}" }), /cannot be read/);
	assert.throws(() => readProjectBundle({ "manifest.json": JSON.stringify({ format: "something.else", version: 1 }), "template.json": "{}" }), /not an Action Editor project file/);
	assert.throws(() => readProjectBundle({ "manifest.json": JSON.stringify({ format: PROJECT_BUNDLE_FORMAT, version: 99 }), "template.json": "{}" }), /newer Action Editor/);
	assert.throws(() => readProjectBundle({ "manifest.json": JSON.stringify({ format: PROJECT_BUNDLE_FORMAT, version: 1 }), "template.json": "[1]" }), /no project in it/);
	const sneaky = readProjectBundle({
		"manifest.json": JSON.stringify({
			format: PROJECT_BUNDLE_FORMAT,
			version: 1,
			name: "x",
			media: [
				{ src: "local://a", name: "a", path: "../template.json" },
				{ src: "local://b", name: "b", path: "media/../manifest.json" },
				{ src: "local://c", name: "c", path: "template.json" },
				{ name: "no src", path: "media/001-a" },
			],
		}),
		"template.json": "{}",
		"media/001-a": bytes("x"),
	});
	assert.deepEqual(sneaky.media.map((m) => [m.src, m.bytes, m.path]), [
		["local://a", null, null],
		["local://b", null, null],
		["local://c", null, null],
	]);
});

test("srcs are found and rewritten at any depth, and the input is left alone", () => {
	assert.deepEqual(editSrcs(edit, (s) => s.startsWith("local://") || s.startsWith("disk://")), ["local://vid1", "disk://disk_0123456789abcdef"]);
	assert.deepEqual(editAssetSrcs({ ...edit, fonts: [{ url: "https://fonts.example/a.ttf" }], src: 5 }), ["local://vid1", "disk://disk_0123456789abcdef", "https://cdn.example/logo.png"]);
	const copy = structuredClone(edit);
	const out = rewriteEditSrcs(edit, new Map([["local://vid1", "local://new9"], ["disk://disk_0123456789abcdef", "local://new8"]]));
	assert.deepEqual(edit, copy);
	assert.equal(out.timeline.tracks[0].clips[0].asset.src, "local://new9");
	assert.equal(out.timeline.tracks[0].clips[1].asset.src, "local://new9");
	assert.equal(out.timeline.tracks[1].clips[0].asset.src, "local://new8");
	assert.equal(out.timeline.tracks[1].clips[1].asset.src, "https://cdn.example/logo.png");
	assert.equal(rewriteEditSrcs(edit, new Map()), edit);
});
