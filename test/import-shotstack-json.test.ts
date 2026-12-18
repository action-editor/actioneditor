/**
 * Generate → Templates → Import: pasted ShotStack JSON becomes a template in
 * the size slot its output fills.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { parseShotstackPaste, shotstackSizeKey } from "../lib/bulk-generate/import-shotstack-json";

const edit = {
	timeline: {
		tracks: [
			{ clips: [{ asset: { type: "title", text: "Hi" }, start: 0, length: 2 }] },
			{ clips: [{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 5 }, { asset: { type: "image", src: "https://example.com/b.png" }, start: 5, length: 2 }] },
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
};

test("a plain edit is read with its tracks, clips and size", () => {
	const r = parseShotstackPaste(JSON.stringify(edit));
	assert.ok(r.ok);
	if (!r.ok) return;
	assert.equal(r.tracks, 2);
	assert.equal(r.clips, 3);
	assert.equal(r.sizeKey, "9:16");
	assert.equal(r.name, null);
	assert.deepEqual(r.edit, edit);
});

test("ShotStack's API wrappers are unwrapped, keeping the template name", () => {
	const named = parseShotstackPaste(JSON.stringify({ name: "Promo", template: edit }));
	assert.ok(named.ok && named.name === "Promo" && named.tracks === 2);
	const api = parseShotstackPaste(JSON.stringify({ success: true, response: { data: { name: "From API", template: edit } } }));
	assert.ok(api.ok && api.name === "From API");
	const wrapped = parseShotstackPaste(JSON.stringify({ edit }));
	assert.ok(wrapped.ok && wrapped.name === null);
});

test("bad text says why", () => {
	assert.deepEqual(parseShotstackPaste("   "), { ok: false, error: "empty" });
	const bad = parseShotstackPaste("{ not json");
	assert.ok(!bad.ok && bad.error === "invalid");
	assert.deepEqual(parseShotstackPaste(JSON.stringify({ timeline: {} })), { ok: false, error: "noTracks" });
	assert.deepEqual(parseShotstackPaste("[1,2]"), { ok: false, error: "noTracks" });
});

test("size comes from pixels, then aspectRatio, then ShotStack's 16:9 default", () => {
	assert.equal(shotstackSizeKey({ output: { size: { width: 1920, height: 1080 } } }), "16:9");
	assert.equal(shotstackSizeKey({ output: { size: { width: 1080, height: 1350 } } }), "4:5");
	assert.equal(shotstackSizeKey({ output: { aspectRatio: "1:1", resolution: "hd" } }), "1:1");
	assert.equal(shotstackSizeKey({ output: { aspectRatio: "9:16" } }), "9:16");
	assert.equal(shotstackSizeKey({ output: { resolution: "sd" } }), "16:9");
	assert.equal(shotstackSizeKey({}), "16:9");
});
