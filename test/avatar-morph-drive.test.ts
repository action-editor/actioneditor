/**
 * Mixer + morphs together: idle clip selection, additive speech, idle blink.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	applyIdleFace,
	applyMorphWeights,
	applyVisemeToMorphMeshes,
	blendVisemeToMorphMeshes,
	pickClip,
	type MorphMeshLike,
} from "../packages/actioneditor-editor/editor/preview/avatar-morph-drive";
import {
	idleFaceWeights,
	visemeMorphWeights,
	VRM_MOUTH_EXPRESSIONS,
} from "../packages/actioneditor-editor/editor/preview/viseme-vrm-bridge";

test("visemeMorphWeights maps aa additively with jawOpen and zeros other vowels", () => {
	const w = visemeMorphWeights("aa");
	assert.equal(w.aa, 1);
	assert.equal(w.ih, 0);
	assert.ok((w.jawOpen ?? 0) > 0.5);
	assert.equal("sil" in w, false);
	assert.equal(visemeMorphWeights("sil").aa, 0);
	assert.equal(visemeMorphWeights("sil").jawOpen, 0);
	const pp = visemeMorphWeights("PP");
	assert.ok((pp.ou ?? 0) > 0.4);
	assert.ok((pp.jawOpen ?? 0) > 0);
	assert.ok((pp.jawOpen ?? 0) < 0.2);
});

test("applyVisemeToMorphMeshes sets aa+jaw without clearing blink", () => {
	const influences = [0, 0, 0, 0, 0, 0, 0.42];
	const mesh: MorphMeshLike = {
		morphTargetDictionary: {
			aa: 0,
			ih: 1,
			ou: 2,
			ee: 3,
			oh: 4,
			jawOpen: 5,
			blink: 6,
		},
		morphTargetInfluences: influences,
	};
	applyVisemeToMorphMeshes([mesh], "aa");
	assert.equal(influences[0], 1);
	assert.equal(influences[1], 0);
	assert.ok((influences[5] ?? 0) > 0.5);
	assert.equal(influences[6], 0.42, "non-speech morph (blink) is untouched");
});

test("idleFaceWeights blinks at mid-window and leaves a rest smile", () => {
	const rest = idleFaceWeights(1.6);
	assert.equal(rest.blinkLeft, 0);
	assert.ok((rest.happy ?? 0) > 0.1);

	const mid = idleFaceWeights(0.06);
	assert.ok((mid.blinkLeft ?? 0) > 0.9);
	assert.ok((mid.blinkRight ?? 0) > 0.9);

	const influences = [0, 0, 0, 1];
	const mesh: MorphMeshLike = {
		morphTargetDictionary: { blinkLeft: 0, blinkRight: 1, happy: 2, aa: 3 },
		morphTargetInfluences: influences,
	};
	applyIdleFace([mesh], idleFaceWeights(0.06));
	assert.ok((influences[0] ?? 0) > 0.9);
	assert.equal(influences[3], 1, "speech morph aa is untouched by idle");
});

test("blendToViseme aa moves the mouth while a fake mixer clip named idle is pickable", () => {
	const clips = [{ name: "mixamo.com|idle" }, { name: "walk" }] as { name: string }[];
	assert.equal(pickClip(clips as never, "idle")?.name, "mixamo.com|idle");
	assert.equal(pickClip(clips as never, "walk")?.name, "walk");

	const influences = [0, 0, 0, 0, 0];
	const mesh: MorphMeshLike = {
		morphTargetDictionary: Object.fromEntries(
			VRM_MOUTH_EXPRESSIONS.map((n, i) => [n, i]),
		),
		morphTargetInfluences: influences,
	};
	blendVisemeToMorphMeshes([mesh], "aa", 1);
	assert.ok((influences[0] ?? 0) > 0.9);
	applyMorphWeights([mesh], visemeMorphWeights("I"));
	assert.equal(influences[0], 0);
	assert.ok((influences[1] ?? 0) > 0.8);
});
