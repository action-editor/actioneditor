/**
 * Named assets in the media stage: "[Coin 1]" is generated once, on the first
 * slide that names it; later slides wait for that picture and get the same
 * file when it lands; a slide whose asset already has a file (a picked file
 * counts) reuses it without a job; a composition of two names is its own shot.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	namedAssetOf,
	planAssetShots,
	recordNamedAsset,
	resetShotMedia,
	shotMediaStates,
} from "../lib/ai-director/storyboard-media";
import type { SlidePlanItem } from "../lib/template/components/slide-plan";

function slide(imagePrompt: string, extra: Partial<SlidePlanItem> = {}): SlidePlanItem {
	return { format: "text_and_image", title: "t", lines: [], imageFrom: "ai", imagePrompt, ...extra };
}

test("namedAssetOf reads one bracketed name, none for several or none", () => {
	assert.equal(namedAssetOf(slide("[Coin 1] spinning")), "coin 1");
	assert.equal(namedAssetOf(slide("[Coin 1] and [Coin 2] fall into [the pool]")), null);
	assert.equal(namedAssetOf(slide("a gold coin")), null);
});

test("planAssetShots generates each name once, the rest wait, a known one is reused", () => {
	resetShotMedia();
	const slides = [
		slide("[Coin 1] on a table"),
		slide("[Coin 2] glinting"),
		slide("[Coin 1] again"),
		slide("[Coin 1] and [Coin 2] fall into [the pool]"),
		slide("[Coin 2]"),
		slide("[Logo]", { mediaUrl: "https://cdn.example.com/logo.png" }),
		slide("[Logo] on the end card"),
	];
	const plan = planAssetShots(slides, [0, 1, 2, 3, 4, 6]);
	assert.deepEqual([...plan.generate.keys()], [0, 1]);
	assert.equal(plan.generate.get(0)?.name, "Coin 1");
	assert.equal(plan.generate.get(0)?.removeBackground, true, "a prop is cut out");
	assert.deepEqual([...plan.waitFor.entries()], [[2, 0], [4, 1]]);
	assert.deepEqual(plan.reused, [{ index: 6, url: "https://cdn.example.com/logo.png" }], "a picked file for the same name is reused");
	assert.ok(!plan.generate.has(3) && !plan.waitFor.has(3), "a composition is an ordinary shot");
});

test("planAssetShots takes the deck registry first and only plans AI-image slides", () => {
	resetShotMedia();
	const registry = new Map([["coin 1", "https://cdn.example.com/coin1.png"]]);
	const slides = [slide("[Coin 1]"), slide("[Coin 1]", { imageFrom: "source" }), slide("[Pool]", { format: "ai_video" })];
	const plan = planAssetShots(slides, [0, 1, 2], registry);
	assert.deepEqual(plan.reused, [{ index: 0, url: "https://cdn.example.com/coin1.png" }]);
	assert.equal(plan.generate.size, 0);
});

test("recordNamedAsset fills every later slide that names the asset and marks it ready", () => {
	resetShotMedia();
	const slides = [slide("[Coin 1]"), slide("[Coin 2]"), slide("[Coin 1] close up"), slide("[Coin 1]", { mediaUrl: "https://cdn.example.com/own.png" })];
	const filled = recordNamedAsset(slides, 0, "https://cdn.example.com/coin1.png");
	assert.deepEqual(filled, [2]);
	assert.equal(slides[2].mediaUrl, "https://cdn.example.com/coin1.png");
	assert.equal(slides[1].mediaUrl, undefined, "another name is untouched");
	assert.equal(slides[3].mediaUrl, "https://cdn.example.com/own.png", "a slide with its own picture keeps it");
	assert.equal(shotMediaStates()[2]?.status, "ready");
	assert.match(shotMediaStates()[2]?.engine ?? "", /slide 1/);
	// The registry now knows the asset: a later stage reuses it without a job.
	const plan = planAssetShots([slide("[Coin 1] once more")], [0]);
	assert.deepEqual(plan.reused, [{ index: 0, url: "https://cdn.example.com/coin1.png" }]);
	assert.deepEqual(recordNamedAsset(slides, 1, ""), [], "no file, nothing recorded");
	resetShotMedia();
	assert.equal(planAssetShots([slide("[Coin 1]")], [0]).reused.length, 0, "reset forgets the deck's assets");
});
