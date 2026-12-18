/**
 * Media slot values that are not URLs yet: the shorthand and JSON forms parse,
 * a pending value composes with the brand plate, an attached index resolves,
 * and the slot fills when its job reports done.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import {
	fallbackPlateFor,
	fillMediaValue,
	generatedKey,
	isFallbackPlate,
	isPendingMediaValue,
	parseMediaValue,
	plateColorFor,
	resolveMediaValue,
} from "../lib/template/components/media-value";

const PLATE = fallbackPlateFor("ai_image", null);
const ctx = (over: Partial<Parameters<typeof resolveMediaValue>[1]> = {}) => ({
	attached: ["https://cdn.example.com/attached-0.png", "https://cdn.example.com/attached-1.png"],
	generated: new Map<string, string>(),
	fallbackPlate: PLATE,
	...over,
});

test("parsing: URLs, lists, JSON objects and the shorthand strings", () => {
	assert.equal(parseMediaValue("https://cdn.example.com/a.jpg"), "https://cdn.example.com/a.jpg");
	assert.deepEqual(parseMediaValue("a.jpg\nb.jpg"), ["a.jpg", "b.jpg"]);
	assert.deepEqual(parseMediaValue(["a.jpg", " ", "b.jpg"]), ["a.jpg", "b.jpg"]);
	assert.deepEqual(parseMediaValue("ai_image: a gold coin on a white table"), { from: "ai_image", prompt: "a gold coin on a white table" });
	assert.deepEqual(parseMediaValue("ai_image: Coin 1 | a gold coin, cut out"), { from: "ai_image", prompt: "a gold coin, cut out", name: "Coin 1" });
	assert.deepEqual(parseMediaValue("ai_video: the coin spins"), { from: "ai_video", prompt: "the coin spins", seconds: 5 });
	assert.deepEqual(parseMediaValue("attached:1"), { from: "attached", index: 1 });
	assert.equal(parseMediaValue("attached:-1"), "");
	assert.deepEqual(parseMediaValue(JSON.stringify({ from: "ai_image", prompt: "a pool", name: "the pool", removeBackground: false })), {
		from: "ai_image",
		prompt: "a pool",
		name: "the pool",
		removeBackground: false,
	});
	assert.deepEqual(parseMediaValue({ from: "attached", index: 2 }), { from: "attached", index: 2 });
	assert.equal(parseMediaValue("{not json"), "{not json");
	assert.equal(parseMediaValue(""), "");
	assert.ok(isPendingMediaValue(parseMediaValue("ai_image: x")));
	assert.ok(!isPendingMediaValue(parseMediaValue("attached:0")));
	assert.ok(!isPendingMediaValue("x.jpg"));
});

test("the fallback plate is a solid data: URL in the brand colour", () => {
	assert.ok(PLATE.startsWith("data:image/svg+xml;utf8,"));
	assert.ok(isFallbackPlate(PLATE));
	assert.ok(!isFallbackPlate("https://cdn.example.com/a.jpg"));
	assert.equal(plateColorFor(null), "#1a1d24");
	assert.equal(plateColorFor({ colors: { primary: "#ff0000" } }), "#ff0000");
	assert.equal(plateColorFor({ colors: { primary: "#ff0000", secondary: "#00ff00" } }), "#00ff00");
	assert.equal(plateColorFor({ colors: { primary: "red" } }), "#1a1d24", "a non-hex colour is not trusted into the SVG");
	const branded = decodeURIComponent(fallbackPlateFor("ai_video", { colors: { primary: "#123456" } }).split(",")[1]);
	assert.ok(branded.includes('fill="#123456"'));
	assert.ok(branded.includes('width="1600"'), "a video plate is wide");
});

test("a pending value composes with the plate and reports what it waits on", () => {
	const value = parseMediaValue("ai_image: Coin 1 | a gold coin");
	const resolved = resolveMediaValue(value, ctx());
	assert.equal(resolved.src, PLATE);
	assert.equal(resolved.fallback, true);
	assert.deepEqual(resolved.pending, { from: "ai_image", prompt: "a gold coin", name: "Coin 1" });
	assert.equal(generatedKey(resolved.pending ?? { from: "ai_image" }), "Coin 1");
	const unnamed = resolveMediaValue(parseMediaValue("ai_video: the coin spins"), ctx());
	assert.equal(unnamed.pending?.from, "ai_video");
	assert.equal(unnamed.pending?.seconds, 5);
	assert.equal(generatedKey(unnamed.pending ?? { from: "ai_video" }), "the coin spins", "an unnamed value is filed under its prompt");
});

test("attached indexes resolve, a missing one falls back, and a URL is itself", () => {
	assert.deepEqual(resolveMediaValue({ from: "attached", index: 1 }, ctx()), { src: "https://cdn.example.com/attached-1.png", fallback: false });
	const missing = resolveMediaValue({ from: "attached", index: 7 }, ctx());
	assert.equal(missing.src, PLATE);
	assert.equal(missing.fallback, true);
	assert.equal(missing.pending, undefined);
	assert.deepEqual(resolveMediaValue("https://cdn.example.com/a.jpg", ctx()), { src: "https://cdn.example.com/a.jpg", fallback: false });
	assert.deepEqual(resolveMediaValue(["", "b.jpg"], ctx()), { src: "b.jpg", fallback: false });
	assert.equal(resolveMediaValue("", ctx()).fallback, true);
});

test("the slot fills when the job for it reports done", () => {
	const value = parseMediaValue("ai_image: Coin 1 | a gold coin");
	// Through the generated map first (the deck's bookkeeping)…
	const generated = new Map([["Coin 1", "https://cdn.example.com/coin-1.png"]]);
	assert.deepEqual(resolveMediaValue(value, ctx({ generated })), { src: "https://cdn.example.com/coin-1.png", fallback: false });
	// …and as a value rewrite ("put the URL on mediaUrl and continue").
	assert.equal(fillMediaValue(value, { name: "Coin 1", url: "https://cdn.example.com/coin-1.png" }), "https://cdn.example.com/coin-1.png");
	assert.deepEqual(fillMediaValue(value, { name: "Coin 2", url: "https://cdn.example.com/coin-2.png" }), value, "another asset's job leaves it pending");
	const byPrompt = parseMediaValue("ai_video: the coin spins");
	assert.equal(fillMediaValue(byPrompt, { prompt: "the coin spins", url: "https://cdn.example.com/spin.mp4" }), "https://cdn.example.com/spin.mp4");
	assert.equal(fillMediaValue("x.jpg", { name: "Coin 1", url: "y.jpg" }), "x.jpg", "a URL is never overwritten");
});
