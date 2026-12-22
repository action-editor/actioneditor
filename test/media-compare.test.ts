/**
 * lib/media/compare.ts mirrors the box's compare (workers/ai-image-video/src/similarity.mjs,
 * gate-still.mjs) so the tab's editor_compare_media keeps and discards the
 * same stills; this test holds the two in lockstep.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type CompareDiscarded,
	type CompareKept,
	cosine,
	DEFAULT_MIN_BODY,
	DEFAULT_MIN_FACE,
	decideSimilarity,
	gateStill,
	HISTOGRAM_SIDE,
	rgbHistogram,
	sortGated,
} from "../lib/media/compare";
import {
	cosine as boxCosine,
	DEFAULT_MIN_BODY as BOX_MIN_BODY,
	DEFAULT_MIN_FACE as BOX_MIN_FACE,
	decideSimilarity as boxDecide,
	rgbHistogram as boxHistogram,
} from "../workers/ai-image-video/src/similarity.mjs";
import { readSource } from "./helpers/read-source";

const root = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("thresholds, cosine and the histogram match the box", () => {
	assert.equal(DEFAULT_MIN_FACE, BOX_MIN_FACE);
	assert.equal(DEFAULT_MIN_BODY, BOX_MIN_BODY);
	const pairs: Array<[number[], number[]]> = [
		[[1, 0, 0], [2, 0, 0]],
		[[1, 0], [0, 1]],
		[[1, 0], [1, 0, 0]],
		[[], []],
		[[0.3, -0.2, 0.9], [0.1, 0.4, 0.7]],
	];
	for (const [a, b] of pairs) assert.equal(cosine(a, b), boxCosine(a, b));
	const rgb: number[] = [];
	for (let i = 0; i < 64 * 64 * 3; i++) rgb.push((i * 37) % 256);
	assert.deepEqual(rgbHistogram(rgb), boxHistogram(rgb));
	const rgba: number[] = [];
	for (let i = 0; i < rgb.length; i += 3) rgba.push(rgb[i], rgb[i + 1], rgb[i + 2], 255);
	assert.deepEqual(rgbHistogram(rgba, 4), boxHistogram(rgb), "a canvas's RGBA pixels give the box's RGB histogram");
	assert.equal(HISTOGRAM_SIDE, 64);
	const box = read("workers/ai-image-video/src/similarity.mjs");
	assert.match(box, /jpegToRgb\(candidateJpeg, 64, 64\)/, "the box scales to 64×64 for the histogram");
});

test("keep / discard decisions match the box", () => {
	const cases = [
		{ face: 0.72, body: 0.4 },
		{ face: 0.2, body: 0.9 },
		{ face: 0.5, body: 0.1 },
		{ face: null, body: 0.5 },
		{ face: null, body: 0.5, requireFace: false },
		{ face: null, body: 0.1, requireFace: false },
		{ face: null, body: null, requireFace: false },
		{ face: 0.3, body: 0.3, minFace: 0.25 },
		{ face: 0.6, body: 0.3, minBody: 0.5 },
	];
	for (const c of cases) assert.deepEqual(decideSimilarity(c), boxDecide(c), JSON.stringify(c));
});

test("the still's own gate follows gate-still.mjs: nudity keeps no URL, no face is dropped, the first face becomes the reference", () => {
	const nude = { pass: false, nsfw: true, hasFace: true, issues: ["exposed"] };
	const g = gateStill(nude, { requireFace: true, hasReference: false });
	assert.ok(g && !g.keep && g.reason === "nudity");
	const kept: CompareKept[] = [];
	const discarded: CompareDiscarded[] = [];
	sortGated("https://x/1.png", g as NonNullable<typeof g>, kept, discarded);
	assert.deepEqual(discarded, [{ reason: "nudity", face: null, body: null, issues: ["exposed"] }]);
	assert.ok(!("url" in discarded[0]));

	const faceless = gateStill({ pass: true, nsfw: false, hasFace: false }, { requireFace: true, hasReference: false });
	assert.equal(faceless?.reason, "no-face");
	sortGated("https://x/2.png", faceless as NonNullable<typeof faceless>, kept, discarded);
	assert.equal(discarded[1].url, "https://x/2.png");

	const first = gateStill({ pass: true, nsfw: false, hasFace: true }, { requireFace: true, hasReference: false });
	assert.equal(first?.keep, true);
	assert.equal(first?.useAsReference, true);
	sortGated("https://x/3.png", first as NonNullable<typeof first>, kept, discarded);
	assert.deepEqual(kept, [{ url: "https://x/3.png", face: null, body: null, nsfw: false }]);

	assert.equal(gateStill({ pass: true, nsfw: true, hasFace: true }, { requireFace: true, hasReference: true }), null, "scored against the reference");
	const noFaceOk = gateStill({ pass: true, nsfw: false, hasFace: false }, { requireFace: false, hasReference: false });
	assert.equal(noFaceOk?.useAsReference, true, "without a face requirement the first still is the reference");

	const box = read("workers/ai-image-video/src/gate-still.mjs");
	assert.match(box, /reason: "nudity"/);
	assert.match(box, /reason: "no-face"/);
});

test("the tab handler, the tool and the relay take the compare when no GPU box can", () => {
	const handler = read("packages/actioneditor-editor/services/browser-compare.ts");
	assert.match(handler, /detectNudenetInTab\(bitmap, \{ level \}\)/);
	assert.match(handler, /embedStillFaces\(frame\)/);
	assert.match(handler, /rgbHistogram\(ctx\.getImageData\(0, 0, HISTOGRAM_SIDE, HISTOGRAM_SIDE\)\.data, 4\)/);
	assert.match(handler, /where: "browser"/);
	const editor = readSource("lib/mcp/tools/editor.ts");
	assert.match(editor, /pickIdleControlBox\(\{ needFeature: "face_compare" \}\)/, "with no box that has a face recognition model, the compare goes to the browser");
	assert.match(editor, /tool: "editor_compare_media",\n\t\t\t\targs: \{ \.\.\.payload, __trial: true \}/);
	assert.match(editor, /handoff: true,\n\t\t\t\}\);\n\t\t\},\n\t\},/);
	const relay = read("lib/mcp/relay.ts");
	assert.match(relay, /opts\.tool === "media_understand" \|\| opts\.tool === "queue_qc_render" \|\| opts\.tool === "editor_compare_media"\n\t\t\t\t\? await browserUnderstandRoute/);
	// The rule moved to lib/mcp/vision-tab-route.ts so the post-render QC rows take it too.
	assert.match(read("lib/mcp/vision-tab-route.ts"), /const compare = input\.tool === "editor_compare_media";/);
	const client = read("packages/actioneditor-editor/services/mcp-relay-client.ts");
	assert.match(client, /\(job\.tool === "queue_qc_render" \|\| job\.tool === "editor_compare_media"\) &&\n\t\tjob\.args\?\.__browserIndex !== true &&\n\t\t!editorVisionHere/);
});

test("the unit chain runs this file", () => {
	assert.match(read("package.json"), /tsx --test test\/media-compare\.test\.ts/);
});
