/**
 * The checks behind `media.list`, `media.open` and `media.add`
 * (packages/actioneditor-editor/services/plugins/media.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { PluginCallFailure } from "../packages/actioneditor-editor/services/plugins/line";
import {
	mediaAddParams,
	mediaFileName,
	mediaListEntries,
	mediaOpenParams,
	PLUGIN_MEDIA_HANDLES_MAX,
	PLUGIN_MEDIA_NAME_MAX,
	PLUGIN_MEDIA_TYPES,
	PluginMediaHandles,
} from "../packages/actioneditor-editor/services/plugins/media";

const failsWith = (code: string, pattern?: RegExp) => (err: unknown) => err instanceof PluginCallFailure && err.code === code && (!pattern || pattern.test(err.message));

test("media.open wants the id media.list gave", () => {
	assert.deepEqual(mediaOpenParams({ id: "m1" }), { id: "m1" });
	for (const bad of [null, {}, { id: "" }, { id: 5 }, { id: "x".repeat(500) }, ["m1"]]) assert.throws(() => mediaOpenParams(bad), failsWith("failed"), JSON.stringify(bad));
});

test("a file's name is a name, not a path, and ends in a kind the editor imports", () => {
	assert.deepEqual(mediaFileName("cover.png"), { name: "cover.png", type: "image/png" });
	assert.deepEqual(mediaFileName("  My Clip.final.MP4 "), { name: "My Clip.final.MP4", type: "video/mp4" });
	assert.deepEqual(mediaFileName("voice.m4a"), { name: "voice.m4a", type: "audio/mp4" });
	const bad = [
		undefined,
		5,
		"",
		"   ",
		"cover",
		"cover.",
		".png",
		".hidden.png",
		"../cover.png",
		"a/b.png",
		"a\\b.png",
		"C:cover.png",
		"cover\n.png",
		"cover\0.png",
		"page.html",
		"logo.svg",
		"run.exe",
		"cover.png.js",
		`${"x".repeat(PLUGIN_MEDIA_NAME_MAX)}.png`,
	];
	for (const name of bad) assert.throws(() => mediaFileName(name), failsWith("failed"), JSON.stringify(name));
	// Nothing on the list is markup or a program.
	for (const ending of Object.keys(PLUGIN_MEDIA_TYPES)) assert.match(PLUGIN_MEDIA_TYPES[ending], /^(image|video|audio)\//);
	for (const ending of ["svg", "html", "htm", "js", "json", "exe", "glb"]) assert.ok(!Object.hasOwn(PLUGIN_MEDIA_TYPES, ending));
});

test("media.add takes one of a Blob, a handle or an address, with a name", () => {
	const blob = new Blob(["png bytes"], { type: "text/html" });
	const added = mediaAddParams({ name: "cover.png", blob });
	// The kind is the name's ending, never what the plugin says the bytes are.
	assert.equal(added.type, "image/png");
	assert.deepEqual(added.source, { kind: "blob", blob });
	assert.deepEqual(mediaAddParams({ name: "a.mp4", handle: "h1_abc" }).source, { kind: "handle", handle: "h1_abc" });
	// What the SDK sends for the form not used: undefined, which is "not given".
	assert.equal(mediaAddParams({ name: "a.mp4", blob, handle: undefined, url: undefined }).source.kind, "blob");

	assert.throws(() => mediaAddParams({ name: "cover.png" }), failsWith("failed", /one of blob, handle or url/));
	assert.throws(() => mediaAddParams({ name: "cover.png", blob, handle: "h1" }), failsWith("failed", /one of/));
	assert.throws(() => mediaAddParams({ blob }), failsWith("failed", /name/));
	assert.throws(() => mediaAddParams({ name: "cover.exe", blob }), failsWith("failed", /must end in/));
	assert.throws(() => mediaAddParams({ name: "cover.png", blob: "bytes" }), failsWith("failed", /must be a Blob/));
	assert.throws(() => mediaAddParams({ name: "cover.png", blob: new ArrayBuffer(4) }), failsWith("failed", /must be a Blob/));
	assert.throws(() => mediaAddParams({ name: "cover.png", blob: new Blob([]) }), failsWith("failed", /empty/));
	assert.throws(() => mediaAddParams({ name: "cover.png", blob: new Blob(["12345"]) }, 4), failsWith("failed", /larger than/));
	assert.throws(() => mediaAddParams({ name: "cover.png", handle: 5 }), failsWith("failed", /handle/));
	assert.throws(() => mediaAddParams({ name: "cover.png", handle: "" }), failsWith("failed", /handle/));
	assert.throws(() => mediaAddParams(null), failsWith("failed"));
});

test("media.add from an address: the app fetches it, so only its shape is checked here", () => {
	assert.deepEqual(mediaAddParams({ name: "cover.png", url: "https://example.com/cover.png" }), { name: "cover.png", type: "image/png", source: { kind: "url", url: "https://example.com/cover.png" } });
	assert.deepEqual(mediaAddParams({ name: "clip.mp4", url: "http://127.0.0.1:8787/clip.mp4" }).source, { kind: "url", url: "http://127.0.0.1:8787/clip.mp4" });
	// The name is checked as for any file: the kind is its ending, never what the address says.
	assert.throws(() => mediaAddParams({ url: "https://example.com/cover.png" }), failsWith("failed"));
	assert.throws(() => mediaAddParams({ name: "run.exe", url: "https://example.com/cover.png" }), failsWith("failed"));
	for (const url of ["", 5, "file:///etc/passwd", "blob:abc", "data:image/png;base64,AAAA", "example.com/cover.png", `https://example.com/${"a".repeat(3000)}`]) {
		assert.throws(() => mediaAddParams({ name: "cover.png", url }), failsWith("failed", /url/), String(url).slice(0, 40));
	}
	// Two forms at once is a mistake in the call.
	assert.throws(() => mediaAddParams({ name: "cover.png", url: "https://example.com/a.png", blob: new Blob(["x"]) }), failsWith("failed", /one of/));
});

test("media.list is the files that are really in the project, with the facts a plugin needs", () => {
	const items = [
		{ id: "v", name: "take.mp4", type: "video", metadata: { duration: 12.5, width: 1920, height: 1080, fileSize: 400_000_000 }, blob: {}, thumbnailUrl: "blob:x" },
		{ id: "i", name: "logo.png", type: "image", metadata: { duration: 0, width: 512, height: 512, fileSize: 2048 } },
		{ id: "slot", name: "Drop a video", type: "video", isPlaceholder: true, metadata: null },
		{ id: "gen", name: "Generating…", type: "image", isPending: true },
		{ id: "odd", name: "odd.wav", type: "audio", metadata: { duration: Number.NaN, fileSize: -1 } },
	];
	assert.deepEqual(mediaListEntries(items), [
		{ id: "v", name: "take.mp4", kind: "video", size: 400_000_000, duration: 12.5, width: 1920, height: 1080 },
		{ id: "i", name: "logo.png", kind: "image", size: 2048, duration: 0, width: 512, height: 512 },
		{ id: "odd", name: "odd.wav", kind: "audio", size: 0, duration: 0, width: 0, height: 0 },
	]);
	assert.deepEqual(mediaListEntries([]), []);
});

test("handles: a short name for a file one frame was handed, unknown to any other, the oldest dropped", () => {
	let n = 0;
	const mine = new PluginMediaHandles<string>(() => `r${++n}`);
	const theirs = new PluginMediaHandles<string>(() => `r${++n}`);
	const a = mine.give("file a");
	const b = mine.give("file b");
	assert.notEqual(a, b);
	assert.equal(mine.take(a), "file a");
	assert.equal(mine.take(a), "file a", "a handle can be used more than once");
	assert.throws(() => theirs.take(a), failsWith("failed", /not a handle this plugin was given/));
	assert.throws(() => mine.take("h9_guess"), failsWith("failed"));
	for (const name of ["constructor", "__proto__", "toString"]) assert.throws(() => mine.take(name), failsWith("failed"));

	const first = mine.give("first of many");
	for (let i = 0; i < PLUGIN_MEDIA_HANDLES_MAX; i++) mine.give(`file ${i}`);
	assert.equal(mine.size, PLUGIN_MEDIA_HANDLES_MAX);
	assert.throws(() => mine.take(first), failsWith("failed"));
	mine.clear();
	assert.equal(mine.size, 0);
	assert.throws(() => mine.take(b), failsWith("failed"));
});
