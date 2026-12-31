/**
 * Graphics on the timeline, on the real project store and engines.
 *
 * One in a video an AI app or the Director composes is the one a person inserts: the same parts, as large,
 * in the same places, moving alike and stacked alike. Until 2026-12-28 each part was shrunk by its share of
 * the frame once more, a later part lay behind an earlier one, and a picture graphic behind the slide's own
 * picture. A before/after uncovers its second picture from the left; it was squeezed open from its middle.
 * And an undo gives the video the length of what is left; it stayed as long as the graphic had made it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GRAPHIC_KIND_DEFS } from "../lib/template/components/graphics-catalog";
import { compileGraphic } from "../lib/template/components/graphics-recipes";
import { compileScene, compileScenes } from "../lib/template/components/recipes";
import type { AtomicScene, ComponentRatio } from "../lib/template/components/types";
import { EASING_FUNCTIONS } from "../packages/actioneditor-core/src/animation/easing-functions";
import { createClip } from "../packages/actioneditor-core/src/timeline/clip-manager";
import { createTrack } from "../packages/actioneditor-core/src/timeline/track-manager";
import { AnimationEngine } from "../packages/actioneditor-core/src/video/animation-engine";
import { keyframeEngine } from "../packages/actioneditor-core/src/video/keyframe-engine";
import { setProjectLook } from "../packages/actioneditor-editor/editor/motion/apply-motion";
import { findEditorClip, readKeyframes } from "../packages/actioneditor-editor/editor/motion/editor-clips";
import { insertGraphic } from "../packages/actioneditor-editor/editor/motion/insert-graphic";
import { useEngineStore } from "../packages/actioneditor-editor/stores/engine-store";
import { commitPendingClipHistory, useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { openDeck, PICTURES, place, reopen, store } from "./helpers/graphics-store";

const RATIOS: Array<[ComponentRatio, number, number]> = [["16:9", 1920, 1080], ["9:16", 1080, 1920]];
const LINKS = PICTURES.map((name) => `https://files.example/${name}.jpg`);
/** Particles are drawn by an engine of their own, and an animation file has to be read first. */
const KINDS = GRAPHIC_KIND_DEFS.filter((kind) => kind.group !== "particle" && kind.group !== "lottie");

/** What each slot of this kind gets: words, a place to point at, and as many of these pictures as it needs. */
const filled = (kind: (typeof KINDS)[number], from: string[]) =>
	Object.fromEntries(
		kind.slots.flatMap(({ key, type, multi, minItems = 1 }): Array<[string, string | string[]]> => {
			if (key.startsWith("MEDIA")) return from.length ? [[key, Array.from({ length: minItems }, (_, i) => from[i % from.length])]] : [];
			if (type === "target") return [[key, "0.6,0.3,0.2,0.3"]];
			return key === "SVG" ? [] : [[key, multi ? ["Plan", "Film", "Edit"] : "24 shops"]];
		}),
	);

/** The same, numbers to within a hundredth: a deck keeps a shape's size in whole pixels. */
function alike(got: unknown, want: unknown, what: string) {
	if (typeof got === "number" && typeof want === "number") assert.ok(Math.abs(got - want) <= 0.01 * Math.max(1, Math.abs(want)), `${what}: ${got} is not ${want}`);
	else if (Array.isArray(got) && Array.isArray(want)) {
		assert.equal(got.length, want.length, `${what}: how many`);
		for (const [i, value] of got.entries()) alike(value, want[i], `${what}, ${typeof got[0] === "string" ? got[0] : i + 1}`);
	} else assert.equal(got, want, what);
}

/** Everything on the timeline, sorted: what it is, where it rests and how large it is, how it moves, and which others lie over it while it is on. */
function seen(nameDrawing = (svg: string) => svg) {
	const { project, getAllTextClips } = store();
	const graphics = useEngineStore.getState().getGraphicsEngine();
	const own = [...getAllTextClips(), ...(graphics?.getAllShapeClips() ?? []), ...(graphics?.getAllSVGClips() ?? [])];
	const rows = project.timeline.tracks.filter((track) => track.type !== "background" && track.type !== "audio");
	const parts = rows.flatMap((track, row) =>
		[...track.clips, ...own.filter((clip) => clip.trackId === track.id)].map(({ id }) => {
			const clip = findEditorClip(id);
			assert.ok(clip);
			const { fitBox, position } = clip.transform;
			const at = fitBox ? [fitBox.x + fitBox.w / 2, fitBox.y + fitBox.h / 2] : [position.x, position.y];
			const svg = store().getSVGClip(id)?.svgContent;
			const what = store().getTextClip(id)?.text ?? (svg && nameDrawing(svg)) ?? store().getShapeClip(id)?.shapeType ?? "picture";
			return { row, clip, what, order: [clip.startTime, ...at] };
		}),
	);
	parts.sort((a, b) => a.what.localeCompare(b.what) || a.order.map((n, i) => n - b.order[i]).find((n) => Math.abs(n) > 0.01) || 0);
	const first = Math.min(...parts.map(({ clip }) => clip.startTime));
	const over = (a: (typeof parts)[number], b: (typeof parts)[number]) =>
		a.row < b.row && a.clip.startTime < b.clip.startTime + b.clip.duration && b.clip.startTime < a.clip.startTime + a.clip.duration;
	return parts.map((part) => {
		const { position, scale, rotation, fitBox } = part.clip.transform;
		return [
			part.what,
			["rests at", position.x, position.y, scale.x, scale.y, rotation, ...(fitBox ? [fitBox.x, fitBox.y, fitBox.w, fitBox.h] : [])],
			["comes in at", part.clip.startTime - first],
			["moves", ...readKeyframes(part.clip).map((k) => [k.property, k.time, k.value, k.easing])],
			["lies under", ...parts.flatMap((other, i) => (over(other, part) ? [`part ${i + 1}`] : []))],
		];
	});
}

test("a graphic composed as a scene is the one that is inserted, in every kind", async () => {
	for (const kind of KINDS) {
		// An empty slot is a slot in a deck and a grey plate on the timeline: those that need a picture are compared with one.
		const fillings = kind.slots.some((slot) => slot.key.startsWith("MEDIA") && slot.required) ? [LINKS] : [[], LINKS];
		for (const [ratio, width, height] of RATIOS) {
			for (const links of fillings) {
				await place(kind.slug, "clean", filled(kind, links.length ? PICTURES : []), [width, height]);
				const inserted = seen();
				await openDeck([compileGraphic({ kind: kind.slug, values: filled(kind, links) }, ratio, { look: "clean", captionBand: false })], ratio);
				alike(seen(), inserted, `${kind.slug}${links.length ? " with pictures" : ""}, ${ratio}`);
			}
		}
	}
});

const slide = (words: string, ...overlays: NonNullable<AtomicScene["overlays"]>): AtomicScene => ({ kind: "full_bleed", values: { TITLE: words, MEDIA: LINKS[2] }, duration: 8, overlays });

test("a graphic on a slide lies over the slide, and a later one over an earlier one", async () => {
	const rowsOf = (kind: string) => {
		const rows = store().project.timeline.tracks.map((track) => track.id);
		const parts = Object.entries(store().project.motion?.clips ?? {}).filter(([, entry]) => entry.kind === kind);
		return parts.map(([id]) => rows.indexOf(findEditorClip(id)?.trackId ?? ""));
	};
	for (const kind of KINDS.filter(({ slug, exclusive }) => slug !== "sticker" && !exclusive)) {
		const overlays = [{ kind: kind.slug, values: filled(kind, LINKS), atSec: 1 }, { kind: "sticker", values: { EMOJI: "★" }, atSec: 1.5 }];
		await openDeck([compileScene(slide("A slide", ...overlays), "16:9", { mergePrefix: "S1_" })]);
		const title = store().getAllTextClips().find((clip) => clip.text === "A slide");
		const picture = store().project.timeline.tracks.findIndex((track) => track.clips.some((clip) => clip.transform.fitBox?.w === 1 && !store().project.motion?.clips?.[clip.id]));
		const behind = Math.min(picture, store().project.timeline.tracks.findIndex((track) => track.id === title?.trackId));
		const [graphic, sticker] = [rowsOf(kind.slug), rowsOf("sticker")];
		assert.ok(graphic.length && sticker.length && behind >= 0, `${kind.slug}: all of it is there`);
		assert.ok(Math.max(...graphic) < behind, `${kind.slug}: in row ${graphic}, the slide from ${behind} on`);
		assert.ok(Math.max(...sticker) < Math.min(...graphic), `${kind.slug}: in row ${graphic}, the sticker after it in ${sticker}`);
	}
});

test("a deck composed before that is mended when it is opened", async () => {
	const older = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/composed-deck-2026-12-27.json"), "utf8"));
	const scenes = [
		slide("A slide", { kind: "callout_box", values: { TEXT: "Open every day", LABEL: "Tip" }, atSec: 0.5, durationSec: 5 }),
		slide("Our week", { kind: "cycle", values: { ITEMS: ["Plan", "Film", "Edit"], MEDIA: LINKS }, atSec: 0.5, durationSec: 7 }),
	];
	// Its arrows keep their drawing: all the same.
	const drawing = () => "arrow";
	await openDeck(compileScenes(scenes, "16:9").scenes);
	const now = seen(drawing);
	await openDeck([], "16:9", older);
	alike(seen(drawing), now, "the older deck");
	assert.equal(store().canUndo(), false, "opening it leaves nothing to undo");
});

test("a before/after uncovers its second picture from the left, and never squeezes it", async () => {
	const masks = await useEngineStore.getState().getMaskEngine();
	/** The left and the right side of what is seen of the second picture, at the start, on the way and at the end. */
	const seenAt = (when: string) => {
		const [mask, ...more] = masks.getAllMasks();
		assert.ok(mask && more.length === 0, `${when}: one mask`);
		const clip = findEditorClip(mask.clipId);
		assert.ok(clip);
		assert.deepEqual(readKeyframes(clip).filter((k) => k.property.startsWith("scale")), [], `${when}: its size stays`);
		return [0, clip.duration / 4, clip.duration].map((second) => {
			const xs = masks.getMaskAtTime(mask.id, second)?.points.map((point) => point.x) ?? [];
			return [Math.min(...xs), Math.max(...xs)];
		});
	};
	const opens = (when: string) => {
		const [start, middle, end] = seenAt(when);
		assert.deepEqual([start, end], [[0, 0], [0, 1]], when);
		assert.ok(middle[0] === 0 && middle[1] > 0.3 && middle[1] < 0.95, `${when}: ${middle} on the way`);
	};
	const [left, right] = PICTURES;
	await place("before_after", "clean", { MEDIA_LEFT: left, MEDIA_RIGHT: right });
	opens("inserted");
	await store().undo();
	assert.equal(masks.getAllMasks().length, 0, "undone with the graphic");
	await store().redo();
	opens("done again");
	await setProjectLook("punchy");
	opens("in another Look");
	await reopen();
	opens("opened again");
	await openDeck([compileGraphic({ kind: "before_after", values: { MEDIA_LEFT: LINKS[0], MEDIA_RIGHT: LINKS[1] } }, "16:9")]);
	opens("in a deck");

	// The plate that stands in for a picture that is not there yet opens from its left side too.
	const [, plate] = (await place("before_after", "clean")).map((id) => findEditorClip(id)).filter((clip) => clip?.kind === "shape");
	assert.ok(plate);
	const values = (property: string) => readKeyframes(plate).filter((k) => k.property === property).map((k) => k.value);
	const widths = values("scale.x").map((scale) => (scale * 1080 * 0.15) / 1920);
	const sides = values("position.x").map((x, i) => [x - widths[i] / 2, x + widths[i] / 2]);
	assert.equal(sides.length, 3);
	alike(sides, [[0, 0], [0, 0], [0, 1]], "the plate");
});

test("an undo gives the video the length of what is left on it, and a redo the longer one", async () => {
	/** How long the timeline says it is, and how long its background is. */
	const lengths = () => {
		const { duration, tracks } = store().project.timeline;
		return [duration, ...tracks.filter((track) => track.type === "background").flatMap((track) => track.clips.map((clip) => clip.duration))];
	};
	const graphics = useEngineStore.getState().getGraphicsEngine();
	for (const background of [true, false]) {
		// An empty video with pictures in its library.
		await place("sticker", "clean");
		await store().undo();
		if (background) {
			const track = createTrack("background", "Background");
			const { project } = store();
			const tracks = [{ ...track, clips: [createClip("backdrop", track.id, 0, 5)] }];
			useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, duration: 5, tracks } } });
		}
		const before = lengths();
		assert.deepEqual(before, background ? [5, 5] : [0]);
		const insert = () => insertGraphic({ kind: "stack_3d", values: { MEDIA: PICTURES }, atTime: 6, face: null });
		await insert();
		const longer = lengths();
		assert.ok(longer.every((n) => n > 9), `${longer}`);
		await store().undo();
		assert.deepEqual(lengths(), before, "undone");
		await store().redo();
		assert.deepEqual(lengths(), longer, "done again");

		// A backdrop drawn for an hour does not make the video an hour long, and a 3D scene counts.
		await store().undo();
		graphics?.importSVG('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 9"/>', "drawings", 0, 3600);
		await store().addTrack("scene3d");
		store().createSceneClip(store().project.timeline.tracks.find((track) => track.type === "scene3d")?.id ?? "", { startTime: 0, duration: 7 });
		commitPendingClipHistory();
		await insert();
		await store().undo();
		assert.deepEqual(lengths(), before.map(() => 7), "as long as the 3D scene");
	}
});

test("an exported picture moves along the same curve as its frame, whichever curve it is", () => {
	// The export asked an engine that knew five curves and moved evenly along every other one.
	const preview = new AnimationEngine();
	for (const easing of [...Object.keys(EASING_FUNCTIONS), "linear", "ease-in", "ease-out", "ease-in-out", "bezier"]) {
		const keys = [[0, 0], [1, 100]].map(([time, value]) => ({ id: `${time}`, time, property: "position.x", value, easing: easing as never }));
		for (const at of [0.1, 0.35, 0.6, 0.9]) {
			alike(keyframeEngine.getValueAtTime(keys, at).value, preview.getValueAtTime(keys, at).value, `${easing} at ${at}`);
		}
	}
});

test("a flow that runs down a wide or square video has nothing on top of anything else", () => {
	for (const ratio of ["16:9", "1:1"] as ComponentRatio[]) {
		for (const count of [2, 3, 4, 5]) {
			for (const captionBand of [false, true]) {
				for (const pictures of [false, true]) {
					const ITEMS = ["Plan", "Film", "Edit", "Post", "Rest"].slice(0, count);
					const MEDIA = pictures ? Array.from({ length: count }, (_, i) => LINKS[i % LINKS.length]) : [];
					const { clips } = compileGraphic({ kind: "flow", values: { ITEMS, MEDIA, direction: "tb" } }, ratio, { captionBand });
					const what = `${ratio}, ${count} ${pictures ? "pictures" : "words"}${captionBand ? " above captions" : ""}`;
					// Words alone lie on their own plate; everything else has a place to itself.
					const own = clips.filter((clip) => clip.kind !== "sound" && (pictures || clip.kind !== "text"));
					assert.equal(own.length, pictures ? count * 3 - 1 : count * 2 - 1, what);
					for (const [i, a] of own.entries()) {
						assert.ok(a.zone.x >= 0 && a.zone.x + a.zone.w <= 1 && a.zone.y >= 0 && a.zone.y + a.zone.h <= (captionBand ? 0.78 : 0.94) + 1e-6, `${what}: ${a.slotKey} in the picture`);
						for (const b of own.slice(i + 1)) {
							const apart = a.zone.x + a.zone.w <= b.zone.x + 1e-6 || b.zone.x + b.zone.w <= a.zone.x + 1e-6 || a.zone.y + a.zone.h <= b.zone.y + 1e-6 || b.zone.y + b.zone.h <= a.zone.y + 1e-6;
							assert.ok(apart, `${what}: ${a.slotKey} and ${b.slotKey}`);
						}
					}
				}
			}
		}
	}
});

test("a flow's arrows are whole, large enough to see and between the things they join", () => {
	for (const [ratio, W, H] of [["9:16", 1080, 1920], ["4:5", 1080, 1350], ["16:9", 1920, 1080]] as Array<[ComponentRatio, number, number]>) {
		for (const count of [2, 3, 5]) {
			for (const pictures of [false, true]) {
				const ITEMS = ["Plan", "Film", "Edit", "Post", "Rest"].slice(0, count);
				const MEDIA = pictures ? Array.from({ length: count }, (_, i) => LINKS[i % LINKS.length]) : [];
				const { clips } = compileGraphic({ kind: "flow", values: { ITEMS, MEDIA } }, ratio);
				const box = (name: string) => clips.find((clip) => clip.slotKey === name)?.zone as { x: number; y: number; w: number; h: number };
				for (let i = 1; i < count; i++) {
					const what = `${ratio}, ${count} ${pictures ? "pictures" : "words"}, arrow ${i}`;
					const arrow = box(`ARROW_${i}`);
					const [from, to] = [box(`${pictures ? "MEDIA" : "NODE"}_${i}`), box(`${pictures ? "MEDIA" : "NODE"}_${i + 1}`)];
					const svg = clips.find((clip) => clip.slotKey === `ARROW_${i}`)?.svg ?? "";
					const down = to.y > from.y + 0.01;
					assert.match(svg, down ? /viewBox="0 0 40 100"/ : /viewBox="0 0 100 40"/, what);
					if (!down) continue;
					const words = pictures ? box(`ITEMS_${i}`) : from;
					// Five pictures with words on a 4:5 video leave no room: the arrow keeps its size there.
					const room = to.y - words.y - words.h;
					assert.ok((room < 0.03 || arrow.y >= words.y + words.h - 1e-6) && arrow.y + arrow.h <= to.y + 1e-6, `${what}: ${arrow.y} to ${arrow.y + arrow.h}, between ${words.y + words.h} and ${to.y}`);
					alike((arrow.w * W) / (arrow.h * H), 0.4, `${what}: its shape`);
					assert.ok(arrow.h * H >= 40, `${what}: ${arrow.h * H} pixels long`);
				}
			}
		}
	}
});
