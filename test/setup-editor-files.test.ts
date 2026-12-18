/**
 * The /setup editor-files step (src/routes/api/setup/assets.ts, lib/setup/editor-files.ts): what is
 * held is read from one marker per file, never from a single list each batch rewrites.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { heldMarkerName, pendingEditorFiles } from "../lib/setup/editor-files";

const read = (p: string) => readFileSync(join(import.meta.dirname, "..", p), "utf8");
const files = [
	{ path: "lib/a.wasm", size: 10, sha256: "aa" },
	{ path: "lib/b.js", size: 20, sha256: "bb" },
	{ path: "lib/c.js", size: 30, sha256: "bb" },
];

test("a marker names one path at one version", async () => {
	const a = await heldMarkerName(files[0]);
	assert.match(a, /^[0-9a-f]{64}$/);
	assert.equal(a, await heldMarkerName({ path: "lib/a.wasm", sha256: "aa" }));
	assert.notEqual(a, await heldMarkerName({ path: "lib/a.wasm", sha256: "a2" }), "a new version is not held");
	assert.notEqual(await heldMarkerName(files[1]), await heldMarkerName(files[2]), "same bytes at two paths: two markers");
});

test("pending: no marker and not in the old list; every batch's markers count", async () => {
	assert.deepEqual((await pendingEditorFiles(files, new Set())).map((f) => f.path), ["lib/a.wasm", "lib/b.js", "lib/c.js"]);
	// Two batches written back to back: both markers are there, whatever order they landed in.
	const markers = new Set([await heldMarkerName(files[0]), await heldMarkerName(files[2])]);
	assert.deepEqual((await pendingEditorFiles(files, markers)).map((f) => f.path), ["lib/b.js"]);
	// An install copied with the old single list keeps what it holds; an old version there does not count.
	assert.deepEqual((await pendingEditorFiles(files, new Set(), { "lib/a.wasm": "aa", "lib/b.js": "old" })).map((f) => f.path), ["lib/b.js", "lib/c.js"]);
});

test("the route writes a marker after each file and never rewrites a shared list", () => {
	const route = read("src/routes/api/setup/assets.ts");
	assert.match(route, /await storage\.upload\(`\$\{HELD_FOLDER\}\/\$\{await heldMarkerName\(want\)\}`/);
	assert.match(route, /storage\.list\(HELD_FOLDER/);
	assert.doesNotMatch(route, /upload\(LEGACY_MANIFEST|upload\(BUCKET_MANIFEST/);
});
