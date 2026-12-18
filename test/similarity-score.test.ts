import assert from "node:assert/strict";
import test from "node:test";
import {
	cosine,
	DEFAULT_MIN_BODY,
	DEFAULT_MIN_FACE,
	decideSimilarity,
} from "../workers/ai-image-video/src/similarity.mjs";

test("cosine is 1 for the same direction and 0 for mismatched input", () => {
	assert.ok(cosine([1, 0, 0, 0], [2, 0, 0, 0]) > 0.99);
	assert.equal(cosine([1, 0], [0, 1]), 0);
	assert.equal(cosine([1, 0], [1, 0, 0]), 0);
	assert.equal(cosine([], []), 0);
	assert.equal(cosine([0, 0], [0, 0]), 0);
});

test("same-face is kept; low face is discarded", () => {
	const keep = decideSimilarity({ face: 0.72, body: 0.4 });
	assert.equal(keep.keep, true);
	assert.equal(keep.reason, "ok");

	const drop = decideSimilarity({ face: 0.12, body: 0.9 });
	assert.equal(drop.keep, false);
	assert.equal(drop.reason, "similarity");
});

test("a good face still drops on a body score under the floor", () => {
	const r = decideSimilarity({ face: 0.9, body: DEFAULT_MIN_BODY - 0.01 });
	assert.equal(r.keep, false);
	assert.equal(r.reason, "similarity");
	assert.equal(
		decideSimilarity({ face: DEFAULT_MIN_FACE, body: DEFAULT_MIN_BODY }).keep,
		true,
	);
});

test("no face discards by default; optional face falls back to body", () => {
	const none = decideSimilarity({ face: null, body: 0.5 });
	assert.equal(none.keep, false);
	assert.equal(none.reason, "no-face");

	const optional = decideSimilarity({
		face: null,
		body: 0.5,
		requireFace: false,
	});
	assert.equal(optional.keep, true);

	const lowBody = decideSimilarity({
		face: null,
		body: 0.1,
		requireFace: false,
	});
	assert.equal(lowBody.keep, false);
});
