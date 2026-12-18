/**
 * Slides carry graphics: at most three a slide, laid over the slide at their
 * anchor second with keys namespaced `S3_G1_MEDIA`, kept out of the caption
 * band, and never running past the slide.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { CAPTION_BAND_TOP } from "../lib/template/components/catalog";
import { LEAD_IN_SEC } from "../lib/template/components/motion";
import { compileScene, compileScenes } from "../lib/template/components/recipes";
import {
	normalizeSlideGraphics,
	parseSlidePlan,
	slideGraphicsToOverlays,
	slidePlanScenes,
} from "../lib/template/components/slide-plan";
import { type AtomicScene, MAX_SLIDE_OVERLAYS } from "../lib/template/components/types";

const PIC = "https://cdn.example.com/a.jpg";

test("normalizeSlideGraphics keeps at most three known kinds with clean values", () => {
	assert.equal(MAX_SLIDE_OVERLAYS, 3);
	const list = normalizeSlideGraphics([
		{ kind: "keyword_pop", values: { TEXT: "  Liquidity " }, atSec: 2.04, motion: { enter: "pop", rest: "pip-tl", bogus: "x", shadow: false } },
		{ kind: "not_a_kind", values: { TEXT: "x" } },
		{ kind: "Number Counter", values: { STAT: 1250, LABEL: "a month" } },
		{ kind: "sticker", values: { EMOJI: "🔥" }, atSec: -1 },
		{ kind: "floating_clip", values: { MEDIA: PIC } },
		"junk",
	]);
	assert.equal(list.length, 3, "the first three valid ones win");
	assert.deepEqual(list[0], { kind: "keyword_pop", values: { TEXT: "Liquidity" }, atSec: 2, motion: { enter: "pop", rest: "pip-tl", shadow: false } });
	assert.deepEqual(list[1], { kind: "number_counter", values: { STAT: "1250", LABEL: "a month" } });
	assert.deepEqual(list[2], { kind: "sticker", values: { EMOJI: "🔥" } }, "a negative anchor is dropped, not kept");
	assert.deepEqual(normalizeSlideGraphics(undefined), []);
	assert.deepEqual(normalizeSlideGraphics("x"), []);
});

test("parseSlidePlan carries graphics on a slide and slideGraphicsToOverlays maps them", () => {
	const { slides } = parseSlidePlan([
		{ format: "bullets", title: "Why", lines: ["One", "Two"], graphics: [{ kind: "keyword_pop", values: { TEXT: "Why" }, atSec: 1.5 }] },
		{ format: "bullets", title: "Plain", lines: ["One"] },
	]);
	assert.deepEqual(slides[0].graphics, [{ kind: "keyword_pop", values: { TEXT: "Why" }, atSec: 1.5 }]);
	assert.equal("graphics" in slides[1], false, "a slide without graphics has no key");
	assert.deepEqual(slideGraphicsToOverlays(slides[0]), [{ kind: "keyword_pop", values: { TEXT: "Why" }, atSec: 1.5 }]);
	assert.equal(slideGraphicsToOverlays(slides[1]), undefined);
	const { scenes } = slidePlanScenes(slides);
	assert.deepEqual(scenes[0].overlays, [{ kind: "keyword_pop", values: { TEXT: "Why" }, atSec: 1.5 }]);
	assert.equal(scenes[1].overlays, undefined);
});

test("overlays compile over the slide at atSec with keys namespaced S3_G1_MEDIA and never run past the slide", () => {
	const scenes: AtomicScene[] = [
		{ kind: "title", values: { TITLE: "A" } },
		{ kind: "title", values: { TITLE: "B" } },
		{
			kind: "title_bullets",
			values: { TITLE: "Three things", BODY: "One\nTwo\nThree" },
			duration: 6,
			overlays: [
				{ kind: "floating_clip", values: { MEDIA: PIC }, atSec: 2, durationSec: 2 },
				{ kind: "keyword_pop", values: { TEXT: "Now" }, atSec: 5 },
			],
		},
	];
	const { scenes: compiled, mergeKeys } = compileScenes(scenes, "9:16", { karaokeCaptions: true, reserveCaptionBand: true });
	const third = compiled[2];
	assert.equal(third.duration, 6, "the slide keeps its own length");
	const media = third.clips.find((c) => c.slotKey === "MEDIA" && c.graphicKind === "floating_clip");
	assert.ok(media, "the floating clip is in the slide");
	assert.equal(media.mergeKey, "S3_G1_MEDIA");
	assert.equal(media.start, 2);
	assert.ok(Math.abs(media.duration - (2 + LEAD_IN_SEC)) < 0.01);
	assert.ok(mergeKeys.includes("S3_G1_MEDIA"));
	assert.ok(mergeKeys.includes("S3_G2_TEXT"));
	assert.ok(mergeKeys.includes("S3_TITLE") && mergeKeys.includes("S3_BODY_LINE_1"), "the slide's own keys stay");
	const word = third.clips.find((c) => c.mergeKey === "S3_G2_TEXT");
	assert.ok(word);
	assert.equal(word.start, 5);
	assert.ok(word.start + word.duration <= 6 + 1e-6, "an overlay near the end is cut at the slide's end");
	for (const clip of third.clips) {
		assert.ok(clip.start + clip.duration <= 6 + 1e-6, `${clip.slotKey} ends inside the slide`);
		if (clip.kind === "sound") continue;
		if (clip.graphicKind && clip.kind === "text") {
			assert.ok(clip.zone.y + clip.zone.h <= CAPTION_BAND_TOP + 1e-6, `${clip.slotKey} respects the caption band`);
		}
	}
	// Sounds ride along, shifted with their graphic.
	const sfx = third.clips.filter((c) => c.kind === "sound");
	assert.ok(sfx.length > 0 && sfx.every((s) => s.start >= 2), "sounds are shifted to the anchor");
});

test("more than three overlays are cut to three; a slide without overlays compiles exactly as before", () => {
	const many = compileScene(
		{
			kind: "title",
			values: { TITLE: "A" },
			duration: 8,
			overlays: [1, 2, 3, 4].map((n) => ({ kind: "keyword_pop", values: { TEXT: `W${n}` }, atSec: n })),
		},
		"16:9",
		{ mergePrefix: "S1_" },
	);
	const keys = many.mergeKeys.filter((k) => k.startsWith("S1_G"));
	assert.deepEqual(keys, ["S1_G1_TEXT", "S1_G2_TEXT", "S1_G3_TEXT"]);
	const strip = (s: ReturnType<typeof compileScene>) => ({ ...s, clips: s.clips.map(({ id: _i, ...c }) => c) });
	assert.deepEqual(strip(compileScene({ kind: "title", values: { TITLE: "A" }, overlays: [] }, "16:9")), strip(compileScene({ kind: "title", values: { TITLE: "A" } }, "16:9")));
});

test("overlays follow the deck Look and the face box the deck lays out against", () => {
	const scene = compileScene(
		{ kind: "title", values: { TITLE: "A" }, duration: 6, overlays: [{ kind: "floating_clip", values: { MEDIA: PIC } }] },
		"9:16",
		{ mergePrefix: "S2_", deckLook: "playful", graphics: { face: { x: 0.3, y: 0.1, w: 0.4, h: 0.4 } } },
	);
	const media = scene.clips.find((c) => c.mergeKey === "S2_G1_MEDIA");
	assert.ok(media?.motion);
	// A kind's own knobs win over the Look (floating_clip always flies in); the
	// Look shows through on the knobs the kind leaves open.
	assert.equal(media.motion.enter, "fly-left");
	assert.equal(media.motion.path, "bounce", "the playful Look's path");
	const plain = compileScene({ kind: "title", values: { TITLE: "A" }, duration: 6, overlays: [{ kind: "floating_clip", values: { MEDIA: PIC } }] }, "9:16", { mergePrefix: "S2_" });
	assert.equal(plain.clips.find((c) => c.mergeKey === "S2_G1_MEDIA")?.motion?.path, "none", "without the Look the path is the clean default");
	assert.ok(media.zone.y + media.zone.h <= 0.1 - 0.02 + 1e-6 || media.zone.y >= 0.5 + 0.02 - 1e-6, "rests clear of the face box");
});
