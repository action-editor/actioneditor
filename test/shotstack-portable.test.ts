/**
 * The ShotStack JSON copied out of the editor pastes into ShotStack Studio as
 * it is, and pastes back into the editor as it was saved
 * (lib/template/portable.ts).
 *
 * What Studio refused, found by pasting our copies into it: a `type` on a merge
 * entry, the editor's `openreel*` clip keys, a track `name`, `align` (not
 * `alignment`) on a `text` asset, a `"bold"` weight, a fractional `text` width,
 * `inDuration` / `outDuration` in a text animation, a `title` asset, and any
 * shape but rectangle, circle and line.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { PORTABLE_META_MERGE_KEY, fromPortableShotstack, toPortableShotstack } from "../lib/template/portable";

// biome-ignore lint/suspicious/noExplicitAny: fixtures reach into loose shapes.
type Json = Record<string, any>;

function saved(): Json {
	return {
		timeline: {
			tracks: [
				{
					name: "Titles",
					clips: [
						{
							id: "t1",
							asset: {
								type: "text",
								text: "{{ HEADLINE }}",
								font: { family: "Inter", size: 64, weight: "bold" },
								align: { horizontal: "left", vertical: "center", offsetX: 3 },
								width: 993.6,
								animation: { preset: "typewriter", duration: 1.2, inDuration: 1.2, outDuration: 0 },
							},
							start: 0,
							length: 3,
							openreelMerge: { key: "HEADLINE" },
							openreelTrack: { id: "track-a", name: "Titles" },
							openreelClip: { keyframes: [{ id: "k", time: 0, property: "opacity", value: 0 }] },
						},
						{ asset: { type: "title", text: "Old title", style: "minimal" }, start: 3, length: 2 },
					],
				},
				{
					clips: [
						{ id: "s1", asset: { type: "shape", shape: "star", fill: { color: "#ff0000" }, rectangle: { width: 200, height: 100 } }, start: 0, length: 5 },
						{ id: "s2", asset: { type: "shape", shape: "circle", fill: { color: "#00ff00" }, rectangle: { width: 80, height: 60 } }, start: 0, length: 5 },
						{ id: "s3", asset: { type: "shape", shape: "rectangle", rectangle: { width: 80, height: 60 } }, start: 0, length: 5 },
						{ id: "v1", asset: { type: "video", src: "{{ VIDEO }}" }, start: 0, length: 5, openreelTrack: { id: "track-b" } },
					],
				},
			],
		},
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
		merge: [
			{ find: "HEADLINE", replace: "Hello", type: "text" },
			{ find: "VIDEO", replace: "https://example.com/a.mp4", type: "video" },
			{ find: "__OPENREEL_EXT__", replace: "{}" },
		],
	};
}

/** Equal as JSON values, key order aside. */
function sameJson(a: unknown, b: unknown, what: string): void {
	const sort = (v: unknown): unknown =>
		Array.isArray(v)
			? v.map(sort)
			: v && typeof v === "object"
				? Object.fromEntries(Object.keys(v as Json).sort().map((k) => [k, sort((v as Json)[k])]))
				: v;
	assert.deepEqual(sort(a), sort(b), what);
}

test("the copy has only what ShotStack's schema takes", () => {
	const input = saved();
	const out = toPortableShotstack(input);
	sameJson(input, saved(), "the saved edit is not changed");

	for (const entry of out.merge) assert.deepEqual(Object.keys(entry).sort(), ["find", "replace"], `merge ${entry.find}`);
	for (const track of out.timeline.tracks) {
		assert.deepEqual(Object.keys(track), ["clips"], "a track has clips only");
		for (const clip of track.clips) {
			for (const k of Object.keys(clip)) assert.ok(!k.startsWith("openreel"), `clip key ${k}`);
		}
	}
	const text = out.timeline.tracks[0].clips[0];
	assert.equal(text.id, "t1", "the id stays: ShotStack accepts it");
	assert.deepEqual(text.asset.alignment, { horizontal: "left", vertical: "center" });
	assert.equal(text.asset.align, undefined);
	assert.equal(text.asset.font.weight, 700);
	assert.equal(text.asset.width, 994);
	assert.deepEqual(text.asset.animation, { preset: "typewriter", duration: 1.2 });
	assert.equal(text.asset.text, "{{ HEADLINE }}", "the merge token stays");

	assert.equal(out.timeline.tracks[0].clips[1].asset.type, "text", "a title goes as text");
	const [star, circle, rect] = out.timeline.tracks[1].clips;
	assert.equal(star.asset.type, "svg");
	assert.match(star.asset.src, /<polygon points="[^"]+" fill="#ff0000"/);
	assert.deepEqual(circle.asset.circle, { radius: 30 });
	assert.equal(circle.asset.rectangle, undefined);
	sameJson(rect.asset, saved().timeline.tracks[1].clips[2].asset, "a rectangle is left as it is");

	const meta = out.merge.find((m: Json) => m.find === PORTABLE_META_MERGE_KEY);
	assert.ok(meta, "the editor's fields ride in one merge entry");
	assert.equal(out.merge.at(-1).find, PORTABLE_META_MERGE_KEY);
});

test("a caption background hugs the words in the copy", () => {
	const edit = {
		timeline: { tracks: [{ clips: [{ asset: { type: "rich-caption", src: "https://x/a.srt", background: { color: "#000000" } }, start: 0, length: 2 }] }] },
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	const out = toPortableShotstack(edit) as Json;
	assert.deepEqual(out.timeline.tracks[0].clips[0].asset.background, { color: "#000000", wrap: true });
	sameJson(fromPortableShotstack(out), edit, "and comes back as saved");
});

test("pasted back, the copy is the saved edit", () => {
	sameJson(fromPortableShotstack(toPortableShotstack(saved())), saved(), "straight back");
});

test("pasted back from Studio, which drops clip ids, it is still the saved edit", () => {
	const copy = toPortableShotstack(saved());
	for (const track of copy.timeline.tracks) for (const clip of track.clips) delete clip.id;
	sameJson(fromPortableShotstack(copy), saved(), "matched by place");
});

test("a copy of a copy does not nest the entry", () => {
	const twice = toPortableShotstack(fromPortableShotstack(toPortableShotstack(saved())));
	assert.equal(twice.merge.filter((m: Json) => m.find === PORTABLE_META_MERGE_KEY).length, 1);
	sameJson(fromPortableShotstack(twice), saved(), "still the saved edit");
});

test("an asset edited in ShotStack keeps the edit", () => {
	const copy = toPortableShotstack(saved());
	copy.timeline.tracks[0].clips[0].asset.text = "Typed in Studio";
	copy.timeline.tracks[1].clips[0].asset.src = "<svg xmlns=\"http://www.w3.org/2000/svg\"/>";
	const back = fromPortableShotstack(copy);
	assert.equal(back.timeline.tracks[0].clips[0].asset.text, "Typed in Studio");
	assert.equal(back.timeline.tracks[1].clips[0].asset.type, "svg");
	// The clip's own fields still come back.
	assert.deepEqual(back.timeline.tracks[0].clips[0].openreelMerge, { key: "HEADLINE" });
	assert.equal(back.merge.find((m: Json) => m.find === "HEADLINE").type, "text");
});

test("an edit with no entry is returned as it is", () => {
	const edit = saved();
	assert.equal(fromPortableShotstack(edit), edit);
});

test("a narration the editor has made copies as its audio, and comes back as text-to-speech", () => {
	const edit: Json = {
		timeline: { tracks: [{ clips: [{ id: "n1", asset: { type: "text-to-speech", text: "Hello there", voice: "Matthew", src: "https://x.test/n.mp3", localVoice: "af_heart" }, start: 0, length: "auto" }] }] },
		output: { format: "mp4", size: { width: 1080, height: 1920 } },
	};
	const copy = toPortableShotstack(edit);
	// ShotStack plays the audio the editor made, so the voice is the one heard here.
	assert.deepEqual(copy.timeline.tracks[0].clips[0].asset, { type: "audio", src: "https://x.test/n.mp3" });
	assert.equal(copy.timeline.tracks[0].clips[0].length, "auto");
	sameJson(fromPortableShotstack(copy), edit, "audio and browser voice back");
	// Without a made narration the asset is copied as it is.
	const plain = { type: "text-to-speech", text: "Hi", voice: "Matthew" };
	const plainCopy: Json = toPortableShotstack<Json>({ ...edit, timeline: { tracks: [{ clips: [{ asset: plain, start: 0, length: 2 }] }] } });
	assert.deepEqual(plainCopy.timeline.tracks[0].clips[0].asset, plain);
	assert.equal(plainCopy.merge, undefined);
});

test("a narration not made yet, or made only in this browser, stays text-to-speech", () => {
	const local = { type: "text-to-speech", text: "Hi", voice: "Matthew", src: "local://n.mp3", localVoice: "af_heart" };
	const copy: Json = toPortableShotstack<Json>({ timeline: { tracks: [{ clips: [{ asset: local, start: 0, length: 2 }] }] } });
	assert.deepEqual(copy.timeline.tracks[0].clips[0].asset, { type: "text-to-speech", text: "Hi", voice: "Matthew" });
	assert.deepEqual(fromPortableShotstack(copy).timeline.tracks[0].clips[0].asset, local);
});

test("a rich-text's vertical alignment and animation copy in ShotStack's words, and come back", () => {
	const asset = {
		type: "rich-text",
		text: "Wellness Co.",
		align: { horizontal: "right", vertical: "center" },
		animation: { preset: "fadeIn", style: "word", duration: 2, inDuration: 2, outDuration: 0, unit: "word", stagger: 0.1 },
	};
	const edit: Json = { timeline: { tracks: [{ clips: [{ asset, start: 0, length: 5 }] }] } };
	const copy = toPortableShotstack(edit);
	assert.deepEqual(copy.timeline.tracks[0].clips[0].asset, {
		type: "rich-text",
		text: "Wellness Co.",
		align: { horizontal: "right", vertical: "middle" },
		animation: { preset: "fadeIn", style: "word", duration: 2 },
	});
	sameJson(fromPortableShotstack(copy), edit, "our form back");
});

test("a text fade, which ShotStack's render API refuses on a text asset, is left out of the copy and comes back", () => {
	// The API answered `expected "typewriter" at ...asset.animation.preset` for our slideshows (2026-12-20).
	const asset = { type: "text", text: "Home Gym Safety", width: 907, animation: { preset: "fade", duration: 0.5 } };
	const edit: Json = { timeline: { tracks: [{ clips: [{ asset, start: 0, length: 5 }] }] } };
	const copy: Json = toPortableShotstack(edit);
	assert.equal(copy.timeline.tracks[0].clips[0].asset.animation, undefined);
	sameJson(fromPortableShotstack(copy), edit, "the fade back");
});
