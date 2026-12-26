import assert from "node:assert/strict";
import test from "node:test";
import { compileScene } from "../lib/template/components/recipes";
import { contrastRatio, describeLayoutIssues, layoutQc } from "../lib/template/components/layout-qc";
import type { CompiledScene } from "../lib/template/components/types";

test("a compiled text slide passes the layout check", () => {
	const scene = compileScene(
		{ kind: "title_bullets", values: { TITLE: "Three things", BODY: "One\nTwo\nThree" } },
		"9:16",
		{ karaokeCaptions: true, reserveCaptionBand: true },
	);
	assert.deepEqual(layoutQc([scene], { captionBand: [true] }), []);
});

test("text on the caption band, overlapping text, low contrast and tiny text are reported", () => {
	const scene: CompiledScene = {
		kind: "x",
		duration: 5,
		background: "#eeeeee",
		mergeKeys: [],
		clips: [
			{ id: "a", trackHint: "text", slotKey: "TITLE", mergeKey: "TITLE", start: 0, duration: 5, zone: { x: 0.1, y: 0.7, w: 0.8, h: 0.2 }, kind: "text", text: "Hello", fontSize: 80, textColor: "#ffffff" },
			{ id: "b", trackHint: "text", slotKey: "BODY", mergeKey: "BODY", start: 0, duration: 5, zone: { x: 0.1, y: 0.75, w: 0.8, h: 0.1 }, kind: "text", text: "World", fontSize: 20, textColor: "#111111" },
			{ id: "c", trackHint: "text", slotKey: "LATER", mergeKey: "LATER", start: 6, duration: 2, zone: { x: 0.1, y: 0.75, w: 0.8, h: 0.1 }, kind: "text", text: "Later", fontSize: 60, textColor: "#111111" },
		],
	};
	const issues = layoutQc([scene], { captionBand: [true], canvasHeight: 1920 });
	const kinds = issues.map((i) => `${i.kind}:${i.slot}`);
	assert.ok(kinds.includes("caption-band:TITLE"), kinds.join(","));
	assert.ok(kinds.includes("contrast:TITLE"));
	assert.ok(kinds.includes("small-text:BODY"));
	assert.ok(kinds.includes("overlap:TITLE"));
	assert.ok(!kinds.some((k) => k.endsWith(":LATER") && k.startsWith("overlap")), "a clip that shows later does not overlap");
	assert.match(describeLayoutIssues(issues, 2), /^Layout check: Slide 1: TITLE .*; Slide 1: .* and \d+ more\.$/);
	assert.equal(describeLayoutIssues([]), "");
});

test("text that wraps past its box is an overflow", () => {
	const long = "word ".repeat(80).trim();
	const scene: CompiledScene = {
		kind: "x",
		duration: 5,
		background: "#000000",
		mergeKeys: [],
		clips: [
			{ id: "a", trackHint: "text", slotKey: "BODY", mergeKey: "BODY", start: 0, duration: 5, zone: { x: 0.1, y: 0.2, w: 0.8, h: 0.1 }, kind: "text", text: long, fontSize: 60, textColor: "#ffffff" },
		],
	};
	assert.deepEqual(layoutQc([scene]).map((i) => i.kind), ["overflow"]);
	// The same words in a box that is tall enough on a 9:16 canvas, and not on a square one.
	const part = { ...scene, clips: [{ ...scene.clips[0], zone: { x: 0.1, y: 0.1, w: 0.8, h: 0.35 }, fontSize: 40 }] };
	assert.deepEqual(layoutQc([part], { ratio: "9:16" }), []);
	assert.deepEqual(layoutQc([part], { ratio: "1:1" }).map((i) => i.kind), ["overflow"]);
	assert.ok(contrastRatio("#ffffff", "#000000") > 20);
	assert.ok(contrastRatio("#777777", "#888888") < 1.3);
});

test("a graphic outside the phone safe area on 9:16 / 4:5 is an off-safe-area issue; text and full-frame plates are not", () => {
	const scene: CompiledScene = {
		kind: "x",
		duration: 5,
		background: "#000000",
		mergeKeys: [],
		clips: [
			{ id: "a", trackHint: "image", slotKey: "MEDIA", mergeKey: "MEDIA", start: 0, duration: 5, zone: { x: 0.02, y: 0.1, w: 0.4, h: 0.2 }, kind: "media", graphicKind: "floating_clip", src: "a.jpg" },
			{ id: "b", trackHint: "image", slotKey: "MEDIA_2", mergeKey: "MEDIA_2", start: 0, duration: 5, zone: { x: 0.55, y: 0.1, w: 0.4, h: 0.2 }, kind: "media", graphicKind: "floating_clip", src: "b.jpg" },
			{ id: "c", trackHint: "image", slotKey: "MEDIA_3", mergeKey: "MEDIA_3", start: 0, duration: 5, zone: { x: 0.2, y: 0.1, w: 0.6, h: 0.2 }, kind: "media", graphicKind: "floating_clip", src: "c.jpg" },
			{ id: "d", trackHint: "graphics", slotKey: "PARTICLE", mergeKey: "", start: 0, duration: 5, zone: { x: 0, y: 0, w: 1, h: 1 }, kind: "particle", graphicKind: "confetti" },
			{ id: "e", trackHint: "text", slotKey: "TITLE", mergeKey: "TITLE", start: 0, duration: 5, zone: { x: 0.02, y: 0.3, w: 0.5, h: 0.1 }, kind: "text", text: "Plain slide text", fontSize: 80, textColor: "#ffffff" },
			{ id: "f", trackHint: "sfx", slotKey: "SFX", mergeKey: "", start: 0, duration: 0.4, zone: { x: 0, y: 0, w: 0, h: 0 }, kind: "sound", graphicKind: "floating_clip", sfx: "whoosh" },
		],
	};
	for (const ratio of ["9:16", "4:5"]) {
		const issues = layoutQc([scene], { ratio }).filter((i) => i.kind === "off-safe-area");
		assert.deepEqual(issues.map((i) => i.slot), ["MEDIA", "MEDIA_2"], `${ratio}: the two graphics past the 10 % inset, nothing else`);
		assert.match(issues[0].message, /floating_clip/);
	}
	assert.deepEqual(layoutQc([scene], { ratio: "16:9" }).filter((i) => i.kind === "off-safe-area"), [], "a landscape canvas has no phone safe area");
	assert.deepEqual(layoutQc([scene]).filter((i) => i.kind === "off-safe-area"), [], "no ratio given: the check does not run");
});
