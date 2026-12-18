/**
 * Scene kinds take motion knobs on their media slots: a `motionSpec` on the
 * slot's recipe wraps it, the defaults stay byte-for-byte what they were, and a
 * deck Look applies to every media clip of every scene kind.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { KIND_DEFS } from "../lib/template/components/catalog";
import { motionForLook } from "../lib/template/components/motion";
import { compileScene, compileScenes, mediaSlotMotion } from "../lib/template/components/recipes";
import type { AtomicScene, CompiledScene } from "../lib/template/components/types";

const PIC = "https://cdn.example.com/a.jpg";
const PICS = [PIC, "https://cdn.example.com/b.jpg", "https://cdn.example.com/c.jpg"];

const strip = (scene: CompiledScene) => ({
	...scene,
	clips: scene.clips.map(({ id: _id, ...rest }) => rest),
});

test("mediaSlotMotion: nothing by default, only the named knobs without a Look, the Look's five with one", () => {
	assert.equal(mediaSlotMotion({}), undefined);
	assert.deepEqual(mediaSlotMotion({ motionSpec: { enter: "pop" } }), { enter: "pop" });
	assert.deepEqual(mediaSlotMotion({ motionSpec: { enter: "pop", rest: "pip-tl", exit: "shrink" } }), { enter: "pop", exit: "shrink" }, "rest never comes through: the zone decides");
	assert.deepEqual(mediaSlotMotion({ motionSpec: { enter: "nonsense" as never } }), undefined, "an unknown value is dropped");
	const look = motionForLook("punchy");
	assert.deepEqual(mediaSlotMotion({}, "punchy"), { enter: look.enter, exit: look.exit, frame: look.frame, emphasis: look.emphasis, idle: look.idle, shadow: look.shadow });
	assert.deepEqual(mediaSlotMotion({ motionSpec: { idle: "breathe", shadow: false } }, "punchy"), { enter: look.enter, exit: look.exit, frame: look.frame, emphasis: look.emphasis, idle: "breathe", shadow: false }, "a slot override wins over the Look");
});

test("defaults unchanged: no clip carries motion unless a motionSpec or a Look is given", () => {
	for (const kind of KIND_DEFS) {
		if (kind.role === "expander") continue;
		const values: Record<string, string | string[]> = {};
		for (const slot of kind.slots) {
			if (slot.type === "media" || slot.type === "video") values[slot.key] = slot.multi ? PICS : PIC;
			else if (slot.type === "text") values[slot.key] = slot.multi ? ["One", "Two"] : `${slot.key} words`;
			else if (slot.type === "captions") values[slot.key] = "spoken words";
		}
		const scene = compileScene({ kind: kind.slug, values }, "9:16", { karaokeCaptions: true });
		for (const clip of scene.clips) assert.equal(clip.motion, undefined, `${kind.slug} ${clip.slotKey} has no motion by default`);
	}
});

test("a scene kind accepts a MotionSpec on its media slot: enter/exit/frame/emphasis wrap the recipe, idle replaces hold", () => {
	const base: AtomicScene = { kind: "split_media_end", values: { TITLE: "Hi", BODY: "One\nTwo", MEDIA: PIC } };
	const plain = compileScene(base, "16:9");
	const moved = compileScene({ ...base, motion: { MEDIA: { recipe: "hold", motionSpec: { enter: "pop", exit: "shrink", frame: "circle", emphasis: "pulse", idle: "float", rest: "pip-bl" } } } }, "16:9");
	const media = moved.clips.find((c) => c.slotKey === "MEDIA");
	assert.ok(media);
	assert.deepEqual(media.motion, { enter: "pop", exit: "shrink", frame: "circle", emphasis: "pulse", idle: "float" });
	assert.deepEqual(media.zone, plain.clips.find((c) => c.slotKey === "MEDIA")?.zone, "the zone decides where it rests, not the spec");
	assert.equal(media.start, plain.clips.find((c) => c.slotKey === "MEDIA")?.start);
	assert.equal(media.duration, plain.clips.find((c) => c.slotKey === "MEDIA")?.duration);
	for (const clip of moved.clips) if (clip.slotKey !== "MEDIA") assert.equal(clip.motion, undefined, `${clip.slotKey} is untouched`);
	// A sequence recipe carries the spec on every item.
	const seq = compileScene({ kind: "media_frame", values: { TITLE: "T", MEDIA: PICS }, motion: { MEDIA: { recipe: "sequence", motionSpec: { enter: "drop" } } } }, "16:9");
	const items = seq.clips.filter((c) => c.slotKey === "MEDIA");
	assert.ok(items.length >= 2);
	for (const item of items) assert.deepEqual(item.motion, { enter: "drop" });
});

test("a Look applies deck-wide: every media clip of every scene gets the Look's knobs; everything else is the same", () => {
	const scenes: AtomicScene[] = [
		{ kind: "title", values: { TITLE: "Welcome" } },
		{ kind: "split_media_end", values: { TITLE: "Pic", BODY: "One", MEDIA: PIC } },
		{ kind: "footage_title", values: { TITLE: "Clip", CLIP_SRC: "https://cdn.example.com/a.mp4" } },
		{ kind: "media_frame", values: { TITLE: "Many", MEDIA: PICS }, motion: { MEDIA: { recipe: "sequence" } } },
	];
	const without = compileScenes(scenes, "9:16", { karaokeCaptions: true });
	const withLook = compileScenes(scenes, "9:16", { karaokeCaptions: true, deckLook: "cinematic" });
	const expected = mediaSlotMotion({}, "cinematic");
	assert.ok(expected);
	withLook.scenes.forEach((scene, i) => {
		const before = without.scenes[i];
		scene.clips.forEach((clip, j) => {
			const prev = before.clips[j];
			assert.equal(clip.slotKey, prev.slotKey);
			if (clip.kind === "media" || clip.kind === "video") {
				assert.deepEqual(clip.motion, expected, `${scene.kind} ${clip.slotKey} carries the Look`);
			} else {
				assert.equal(clip.motion, undefined);
			}
			const { motion: _a, ...restA } = clip;
			const { motion: _b, ...restB } = prev;
			assert.deepEqual({ ...restA, id: "" }, { ...restB, id: "" }, `${scene.kind} ${clip.slotKey} is otherwise identical`);
		});
	});
	assert.deepEqual(strip(compileScene(scenes[0], "9:16")), strip(compileScene(scenes[0], "9:16", { deckLook: "punchy" })), "a text-only scene does not change with a Look");
	// graphics.look wins when both are given, for the media slots as for the graphics.
	const both = compileScene(scenes[1], "9:16", { deckLook: "punchy", graphics: { look: "corporate" } });
	assert.deepEqual(both.clips.find((c) => c.slotKey === "MEDIA")?.motion, mediaSlotMotion({}, "corporate"));
});
