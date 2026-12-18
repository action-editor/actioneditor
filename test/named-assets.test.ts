/**
 * Named assets: bracketed names parse from a storyboard `visual`, each asset
 * is generated once on the first slide that names it and attached to later
 * slides by index, a variant is its own asset, and every asset has a merge key.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { compiledToEdit } from "../lib/template/components/build-edit";
import { resolveMediaValue } from "../lib/template/components/media-value";
import { compileScenes } from "../lib/template/components/recipes";
import { type SlidePlanItem, slidePlanScenes } from "../lib/template/components/slide-plan";
import {
	assetKey,
	attachGeneratedAssets,
	extractAssetNames,
	normalizeAssetName,
	planNamedAssets,
	splitVariant,
} from "../lib/template/components/named-assets";
import { parseBracketedNames } from "../lib/template/components/parse-slots";

const slides = [
	{ title: "Two coins", visual: "[Coin 1] and [Coin 2] fall into [the pool]" },
	{ title: "Splash", visual: "[the pool] ripples as [Coin 1] sinks" },
	{ title: "Glow", visual: "[Coin 1, glowing] rises out of [the pool]" },
	{ title: "Plain", visual: "a wide shot of the beach" },
];

test("bracketed names parse from a visual line, each once, in order", () => {
	assert.deepEqual(parseBracketedNames("[Coin 1] and [Coin 2] fall into [the pool]"), ["Coin 1", "Coin 2", "the pool"]);
	assert.deepEqual(extractAssetNames("[Coin 1] hits [coin 1] again"), ["Coin 1"], "case does not make a second asset");
	assert.deepEqual(extractAssetNames("no brackets"), []);
	assert.deepEqual(extractAssetNames(undefined), []);
	assert.deepEqual(extractAssetNames("[  spaced   name ] and []"), ["spaced name"]);
	assert.equal(normalizeAssetName("Coin-1!"), "coin 1");
	assert.deepEqual(splitVariant("Coin 1, glowing"), { base: "Coin 1", variant: "glowing" });
	assert.deepEqual(splitVariant("Coin 1"), { base: "Coin 1" });
});

test("assetKey is a merge key per asset, namespaced per deck", () => {
	assert.equal(assetKey("", "Coin 1"), "ASSET_COIN_1");
	assert.equal(assetKey(null, "the pool"), "ASSET_THE_POOL");
	assert.equal(assetKey("deck-7", "Coin 1, glowing"), "DECK_7_ASSET_COIN_1_GLOWING");
	assert.notEqual(assetKey("a", "Coin 1"), assetKey("b", "Coin 1"));
});

test("planNamedAssets generates each asset once on its first slide; a variant is its own asset", () => {
	const plan = planNamedAssets(slides);
	assert.deepEqual(plan.map((a) => [a.name, a.firstSlide]), [
		["Coin 1", 0],
		["Coin 2", 0],
		["the pool", 0],
		["Coin 1, glowing", 2],
	]);
	const coin = plan[0];
	assert.deepEqual(coin.slides, [0, 1]);
	assert.equal(coin.removeBackground, true, "a prop is cut out");
	assert.match(coin.prompt, /^Coin 1/);
	assert.match(coin.prompt, /fall into the pool/, "the prompt carries the shot it was named in");
	assert.equal(plan[2].removeBackground, false, "a place keeps its background");
	const glowing = plan[3];
	assert.equal(glowing.variantOf, "Coin 1");
	assert.match(glowing.prompt, /^Coin 1 \(glowing\)/);
	assert.deepEqual(glowing.slides, [2]);
});

test("attachGeneratedAssets attaches finished assets to later slides by index and leaves the rest pending", () => {
	const generated = new Map([
		["Coin 1", "https://cdn.example.com/coin-1.png"],
		["the pool", "https://cdn.example.com/pool.png"],
	]);
	const { attached, refs } = attachGeneratedAssets(slides, generated);
	assert.deepEqual(attached, ["https://cdn.example.com/coin-1.png", "https://cdn.example.com/pool.png"]);
	assert.deepEqual(refs[0]["Coin 1"], { from: "attached", index: 0 });
	assert.deepEqual(refs[1]["Coin 1"], { from: "attached", index: 0 }, "the later slide points at the same attachment");
	assert.deepEqual(refs[1]["the pool"], { from: "attached", index: 1 });
	assert.deepEqual(refs[0]["Coin 2"], { from: "ai_image", prompt: refs[0]["Coin 2"] && typeof refs[0]["Coin 2"] === "object" && "prompt" in refs[0]["Coin 2"] ? refs[0]["Coin 2"].prompt : "", name: "Coin 2", removeBackground: true });
	assert.equal(refs[2]["Coin 1"], undefined, "slide three names the variant, not the base");
	assert.equal((refs[2]["Coin 1, glowing"] as { from: string }).from, "ai_image");
	assert.deepEqual(refs[3], {});
	// The refs resolve through the same media-value path the slots use.
	const ctx = { attached, generated, fallbackPlate: "data:plate" };
	assert.equal(resolveMediaValue(refs[1]["Coin 1"], ctx).src, "https://cdn.example.com/coin-1.png");
	assert.equal(resolveMediaValue(refs[0]["Coin 2"], ctx).fallback, true);
	assert.equal(resolveMediaValue(refs[0]["Coin 2"], ctx).pending?.name, "Coin 2");
	// A plain record works as well as a Map.
	assert.deepEqual(attachGeneratedAssets(slides, { "coin 2": "https://cdn.example.com/coin-2.png" }).attached, ["https://cdn.example.com/coin-2.png"]);
});

test("commit binds a named asset's slides to one merge key, and the edit carries it once", () => {
	const coin = "https://cdn.example.com/coin.png";
	const plan: SlidePlanItem[] = [
		{ format: "full_image", title: "Two coins", lines: [], imageFrom: "ai", imagePrompt: "[Coin 1] on a table", mediaUrl: coin },
		{ format: "text_and_image", title: "Still here", lines: ["same coin"], imageFrom: "ai", imagePrompt: "[Coin 1] spinning", mediaUrl: coin },
		{ format: "text_and_image", title: "Two", lines: ["a pair"], imageFrom: "ai", imagePrompt: "[Coin 1] and [Coin 2]", mediaUrl: "https://cdn.example.com/pair.png" },
		{ format: "text_and_image", title: "Plain", lines: ["no asset"], imageFrom: "ai", imagePrompt: "a beach", mediaUrl: "https://cdn.example.com/beach.png" },
	];
	const built = slidePlanScenes(plan);
	assert.equal(built.pending.length, 0);
	assert.deepEqual(built.scenes[0].slotMergeKeys, { MEDIA: "ASSET_COIN_1" });
	assert.deepEqual(built.scenes[1].slotMergeKeys, { MEDIA: "ASSET_COIN_1" });
	assert.equal(built.scenes[2].slotMergeKeys, undefined, "a composition of two names is its own picture");
	assert.equal(built.scenes[3].slotMergeKeys, undefined);
	assert.deepEqual(slidePlanScenes(plan, undefined, { deckId: "deck-7" }).scenes[0].slotMergeKeys, { MEDIA: "DECK_7_ASSET_COIN_1" });

	const compiled = compileScenes(built.scenes, "9:16");
	const mediaKeys = compiled.scenes.map((s) => s.clips.find((c) => c.kind === "media")?.mergeKey);
	assert.deepEqual(mediaKeys, ["ASSET_COIN_1", "ASSET_COIN_1", "S3_MEDIA", "S4_MEDIA"], "bound slots take the asset key, the rest keep the scene's own");
	assert.equal(compiled.mergeKeys.filter((k) => k === "ASSET_COIN_1").length, 2, "each scene lists it; the compose dedupes");
	assert.ok(compiled.mergeKeys.includes("S1_TITLE"), "text slots are untouched");

	const edit = compiledToEdit(compiled.scenes, "9:16", "coins") as {
		merge: Array<{ find: string; replace: string }>;
		timeline: { tracks: Array<{ clips: Array<{ asset?: { src?: string } }> }> };
	};
	const coinEntries = edit.merge.filter((m) => m.find === "{{ ASSET_COIN_1 }}");
	assert.equal(coinEntries.length, 1, "one merge entry stands for every slide that shows the asset");
	assert.equal(coinEntries[0].replace, coin);
	const srcs = edit.timeline.tracks
		.flatMap((t) => t.clips)
		.map((c) => c.asset?.src)
		.filter((src) => src === coin);
	assert.equal(srcs.length, 2, "both slides still render the picture");
});
