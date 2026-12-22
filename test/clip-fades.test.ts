/**
 * Fades on a clip: one generator, and the reader that shows its result.
 *
 * Three generators wrote entry/exit keyframes and disagreed: the Inspector
 * (`kf-entry-opacity-*`, the length the user typed), editor_set_transition and
 * template_author (`kf-entry-op-*`, a fixed min(0.8 s, half the clip) whatever
 * `duration` said, one preset for both ends). An agent that wanted a 0.5 s fade
 * on 54 slides wrote 27 hand-built keyframe calls instead. These pin the shared
 * module (packages/actioneditor-editor/editor/clip-fades.ts) and that every caller goes
 * through it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	clampPictureFade,
	clampSoundFade,
	detectCurrentTransitions,
	fadeKeyframes,
	mediaTransitionKeyframes,
	readClipFades,
	withClipFades,
} from "../packages/actioneditor-editor/editor/clip-fades";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const transform = { position: { x: 0, y: 0 } };
const media = {
	duration: 5,
	baseXpx: 0,
	baseYpx: 0,
	baseScale: 1,
	opacity: 1,
	width: 1920,
	height: 1080,
};

test("a fade is the Inspector's keyframes, to and from the clip's own opacity", () => {
	const kfs = fadeKeyframes({ duration: 5, opacity: 0.6, fadeIn: 0.5, fadeOut: 1 });
	assert.deepEqual(kfs, [
		{ id: "kf-entry-opacity-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
		{ id: "kf-entry-opacity-1", time: 0.5, property: "opacity", value: 0.6, easing: "ease-out" },
		{ id: "kf-exit-opacity-0", time: 4, property: "opacity", value: 0.6, easing: "ease-in" },
		{ id: "kf-exit-opacity-1", time: 5, property: "opacity", value: 0, easing: "ease-in" },
	]);
	// The fade out ends on the clip's last instant, whatever the length.
	assert.equal(fadeKeyframes({ duration: 7.3, fadeOut: 0.4 }).at(-1)?.time, 7.3);
	assert.deepEqual(fadeKeyframes({ duration: 5 }), []);
	assert.deepEqual(fadeKeyframes({ duration: 5, fadeIn: 0, fadeOut: 0 }), []);
	assert.equal(
		fadeKeyframes({ duration: 5, fadeIn: 1, easingIn: "linear" })[0].easing,
		"linear",
	);
});

test("a picture fade takes at most half the clip, a sound fade at most all of it", () => {
	assert.equal(clampPictureFade(4, 5), 2.5);
	assert.equal(clampPictureFade(-1, 5), 0);
	assert.equal(clampPictureFade(Number.NaN, 5), 0);
	assert.equal(clampSoundFade(9, 5), 5);
	assert.equal(clampSoundFade(2, 5), 2);
	const kfs = fadeKeyframes({ duration: 2, fadeIn: 9, fadeOut: 9 });
	assert.deepEqual(
		kfs.map((k) => k.time),
		[0, 1, 1, 2],
		"a fade in and a fade out never overlap",
	);
});

test("setting one side leaves the other side and every other keyframe alone", () => {
	const existing = [
		{ id: "kf-scale-0", time: 0, property: "scale.x", value: 1, easing: "linear" },
		// An older MCP fade: recognised by its prefix, replaced like any other.
		{ id: "kf-entry-op-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
		{ id: "kf-entry-op-1", time: 0.8, property: "opacity", value: 1, easing: "ease-out" },
		{ id: "kf-exit-px-0", time: 4.2, property: "position.x", value: 0, easing: "ease-in" },
		{ id: "kf-exit-px-1", time: 5, property: "position.x", value: 2112, easing: "ease-in" },
	];
	const next = withClipFades(existing, { duration: 5, fadeIn: 0.3 });
	assert.deepEqual(
		next.map((k) => k.id),
		["kf-scale-0", "kf-exit-px-0", "kf-exit-px-1", "kf-entry-opacity-0", "kf-entry-opacity-1"],
	);
	// 0 removes that side's animation and writes nothing.
	assert.deepEqual(
		withClipFades(existing, { duration: 5, fadeIn: 0 }).map((k) => k.id),
		["kf-scale-0", "kf-exit-px-0", "kf-exit-px-1"],
	);
	assert.equal(withClipFades(existing, { duration: 5 }).length, existing.length);
});

test("the Inspector reads generated fades back, old ids included", () => {
	const made = fadeKeyframes({ duration: 5, fadeIn: 0.5, fadeOut: 1.25 });
	const seen = detectCurrentTransitions({ duration: 5, transform, keyframes: made });
	assert.equal(seen.entry.preset, "fade");
	assert.equal(seen.entry.duration, 0.5);
	assert.equal(seen.exit.preset, "fade");
	assert.equal(seen.exit.duration, 1.25);
	assert.deepEqual(readClipFades({ duration: 5, keyframes: made }), { fadeIn: 0.5, fadeOut: 1.25 });

	const old = [
		{ id: "kf-entry-op-0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
		{ id: "kf-entry-op-1", time: 0.8, property: "opacity", value: 1, easing: "ease-out" },
		{ id: "kf-exit-op-0", time: 4.2, property: "opacity", value: 1, easing: "ease-in" },
		{ id: "kf-exit-op-1", time: 5, property: "opacity", value: 0, easing: "ease-in" },
	];
	const seenOld = detectCurrentTransitions({ duration: 5, transform, keyframes: old });
	assert.equal(seenOld.entry.preset, "fade");
	assert.equal(seenOld.exit.preset, "fade");
	assert.ok(Math.abs(seenOld.exit.duration - 0.8) < 1e-9);

	const none = detectCurrentTransitions({ duration: 5, transform, keyframes: [] });
	assert.equal(none.entry.preset, "none");
	assert.equal(none.exit.preset, "none");
});

test("a media transition honours its length and takes a preset per side", () => {
	// No length given: min(0.8 s, half the clip), as before.
	const byDefault = mediaTransitionKeyframes({ ...media, entry: "fade" });
	assert.equal(byDefault[1].time, 0.8);
	assert.equal(mediaTransitionKeyframes({ ...media, duration: 1, entry: "fade" })[1].time, 0.5);
	// A length given is used (it was ignored), held to half the clip.
	assert.equal(
		mediaTransitionKeyframes({ ...media, entry: "fade", entryDuration: 0.25 })[1].time,
		0.25,
	);
	assert.equal(
		mediaTransitionKeyframes({ ...media, entry: "fade", entryDuration: 4 })[1].time,
		2.5,
	);

	const mixed = mediaTransitionKeyframes({
		...media,
		entry: "slide-left",
		exit: "fade",
		entryDuration: 0.4,
		exitDuration: 0.6,
	});
	const seen = detectCurrentTransitions({ duration: 5, transform, keyframes: mixed });
	assert.equal(seen.entry.preset, "slide-left");
	assert.equal(seen.entry.duration, 0.4);
	assert.equal(seen.exit.preset, "fade");
	assert.ok(Math.abs(seen.exit.duration - 0.6) < 1e-9);

	const zoom = mediaTransitionKeyframes({ ...media, entry: "zoom-in", exit: "zoom-out" });
	const seenZoom = detectCurrentTransitions({ duration: 5, transform, keyframes: zoom });
	assert.equal(seenZoom.entry.preset, "zoom-in");
	assert.equal(seenZoom.exit.preset, "zoom-out");
	assert.ok(zoom.every((k) => k.id.startsWith("kf-entry-") || k.id.startsWith("kf-exit-")));

	assert.deepEqual(mediaTransitionKeyframes({ ...media, entry: "wobble" }), []);
	assert.deepEqual(mediaTransitionKeyframes({ ...media }), []);
});

test("every writer of a fade goes through the shared module", () => {
	const inspector = read("packages/actioneditor-editor/editor/inspector/ClipTransitionSection.tsx");
	assert.ok(inspector.includes('from "../clip-fades"'));
	assert.ok(!/function detectCurrentTransitions/.test(inspector), "the reader lives in the module");
	assert.ok(!inspector.includes("`kf-entry-opacity-0`") || inspector.includes("fadeKeyframes("));

	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(!/function mediaTransitionKeyframes/.test(ops), "the MCP has no copy of the generator");
	assert.ok(/entryDuration: asked/.test(ops), "editor_set_transition passes duration through");
	assert.ok(ops.includes("setClipFades(clipId"), "editor_add_media fades through the store");
	assert.ok(ops.includes("setClipAudioFade(clipId"), "editor_set_audio fades through the store");

	const author = read("lib/editor/template-author.ts");
	assert.ok(!/function mediaTransitionKeyframes/.test(author), "template_author has no copy either");
	assert.ok(author.includes("packages/actioneditor-editor/editor/clip-fades"));

	// Web users get the sound fade too: it had no control in the editor at all.
	const panel = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
	assert.ok(panel.includes("<AudioFadeSection clipId={clipId} />"));
	const section = read("packages/actioneditor-editor/editor/inspector/AudioFadeSection.tsx");
	assert.ok(section.includes('t("fadeIn")') && section.includes('t("fadeOut")'));
	const text = read("lib/i18n/messages/en/inspector.json");
	assert.ok(text.includes('"fadeIn": "Fade in (s)"') && text.includes('"fadeOut": "Fade out (s)"'));
	assert.ok(section.includes("setClipAudioFade"));
});
