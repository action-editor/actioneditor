/**
 * Graphics catalog: every slot has a zone in all four ratios; exclusive kinds
 * fill the frame; media_swap divides time evenly; compiledToEdit round-trips a
 * graphic through the ShotStack-shaped JSON; MEDIA binds a merge key.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { dimensionsForRatio } from "../lib/mcp/video-format";
import { compiledToEdit } from "../lib/template/components/build-edit";
import { CAPTION_BAND_TOP, getKind } from "../lib/template/components/catalog";
import {
	directorGraphicKinds,
	GRAPHIC_KIND_DEFS,
	GRAPHIC_MOTION_KNOBS,
	getGraphicKind,
	graphicsCatalogJson,
} from "../lib/template/components/graphics-catalog";
import { compileGraphic, lottieSeconds } from "../lib/template/components/graphics-recipes";
import { ENTER, EXIT, FRAME, IDLE, LEAD_IN_SEC, LOOKS, REST } from "../lib/template/components/motion";
import { compileScene } from "../lib/template/components/recipes";
import { COMPONENT_RATIOS } from "../lib/template/components/types";

const PIC = "https://cdn.example.com/a.jpg";
const PICS = [PIC, "https://cdn.example.com/b.jpg", "https://cdn.example.com/c.jpg", "https://cdn.example.com/d.jpg"];

function sampleValues(slug: string): Record<string, string | string[]> {
	const kind = getGraphicKind(slug);
	assert.ok(kind, slug);
	const values: Record<string, string | string[]> = {};
	for (const slot of kind.slots) {
		if (slot.type === "media") values[slot.key] = slot.multi ? PICS.slice(0, slot.maxItems ?? 4) : PIC;
		else if (slot.type === "target") values[slot.key] = "0.3,0.3,0.2,0.2";
		else if (slot.type === "lottie") values[slot.key] = JSON.stringify({ v: "5.7", fr: 30, ip: 0, op: 60, layers: [] });
		else if (slot.multi) values[slot.key] = ["One", "Two", "Three"];
		else values[slot.key] = slot.key === "STAT" ? "1,250" : slot.key === "EMOJI" ? "🔥" : slot.key === "URL" ? "actioneditor.com" : `${slot.key} text`;
	}
	return values;
}

test("every slot has a zone inside the canvas in all four ratios; nothing rests on the caption band", () => {
	for (const kind of GRAPHIC_KIND_DEFS) {
		for (const ratio of COMPONENT_RATIOS) {
			const scene = compileGraphic({ kind: kind.slug, values: sampleValues(kind.slug) }, ratio, { face: { x: 0.38, y: 0.2, w: 0.24, h: 0.36 } });
			assert.ok(scene.clips.length > 0, `${kind.slug} ${ratio} compiles clips`);
			for (const slot of kind.slots) {
				if (!slot.required) continue;
				const found = scene.clips.some((c) => c.slotKey === slot.key || c.slotKey.startsWith(`${slot.key}_`));
				assert.ok(found, `${kind.slug} ${ratio} has a clip for ${slot.key}`);
			}
			for (const clip of scene.clips) {
				if (clip.kind === "sound") continue;
				const z = clip.zone;
				assert.ok(z.x >= -1e-6 && z.y >= -1e-6 && z.x + z.w <= 1 + 1e-6 && z.y + z.h <= 1 + 1e-6, `${kind.slug} ${ratio} ${clip.slotKey} zone inside: ${JSON.stringify(z)}`);
				assert.ok(Number.isFinite(clip.start) && clip.duration > 0, `${kind.slug} ${clip.slotKey} timing`);
				if (clip.kind === "text" && !kind.exclusive) {
					assert.ok(z.y + z.h <= CAPTION_BAND_TOP + 1e-6, `${kind.slug} ${ratio} ${clip.slotKey} text stays above the caption band (${(z.y + z.h).toFixed(2)})`);
				}
				assert.equal(clip.graphicKind, kind.slug);
			}
		}
	}
});

test("a frame goes round a picture, never round a graphic's own words and plate", () => {
	const framed = new Set<string>();
	for (const kind of GRAPHIC_KIND_DEFS) {
		for (const look of LOOKS) {
			// Also when a frame is asked for: it is the picture's.
			for (const motion of [undefined, { frame: "pill" as const }]) {
				const { clips } = compileGraphic({ kind: kind.slug, values: sampleValues(kind.slug), motion }, "9:16", { look });
				for (const clip of clips) {
					if (!clip.motion || clip.motion.frame === "none") continue;
					assert.ok(clip.kind === "media" || clip.kind === "video", `${kind.slug} in ${look}: ${clip.slotKey} (${clip.kind}) has a ${clip.motion.frame} frame`);
					if (!motion) framed.add(kind.slug);
				}
			}
		}
	}
	for (const slug of ["floating_clip", "circle_bubble", "phone_frame", "cycle", "flow"]) assert.ok(framed.has(slug), `${slug}: its pictures keep their frame`);
});

test("exclusive kinds fill the frame", () => {
	for (const kind of GRAPHIC_KIND_DEFS.filter((k) => k.exclusive)) {
		const scene = compileGraphic({ kind: kind.slug, values: sampleValues(kind.slug) }, "16:9");
		const widest = scene.clips.filter((c) => c.kind !== "sound").reduce((m, c) => Math.max(m, c.zone.w), 0);
		const union = scene.clips.filter((c) => c.kind !== "sound").reduce(
			(acc, c) => ({ x0: Math.min(acc.x0, c.zone.x), x1: Math.max(acc.x1, c.zone.x + c.zone.w), y0: Math.min(acc.y0, c.zone.y), y1: Math.max(acc.y1, c.zone.y + c.zone.h) }),
			{ x0: 1, x1: 0, y0: 1, y1: 0 },
		);
		assert.ok(widest >= 0.5 || union.x1 - union.x0 >= 0.7, `${kind.slug} spans the width`);
		assert.ok(widest >= 0.5 || union.y1 - union.y0 >= 0.3, `${kind.slug} spans the height`);
	}
	const chapter = compileGraphic({ kind: "chapter_card", values: { TITLE: "Part two" } }, "9:16");
	const plate = chapter.clips.find((c) => c.slotKey === "PLATE");
	assert.deepEqual(plate?.zone, { x: 0, y: 0, w: 1, h: 1 });
});

test("media_swap divides time evenly and shares one lane", () => {
	const scene = compileGraphic({ kind: "media_swap", values: { MEDIA: PICS.slice(0, 3) }, durationSec: 6 }, "16:9");
	const items = scene.clips.filter((c) => c.slotKey.startsWith("MEDIA_"));
	assert.equal(items.length, 3);
	const per = (6 + LEAD_IN_SEC) / 3;
	for (const [i, item] of items.entries()) {
		assert.ok(Math.abs(item.duration - per) < 0.01, `${item.slotKey} duration ${item.duration}`);
		assert.ok(Math.abs(item.start - i * per) < 0.01);
		assert.equal(item.shareTrack, "MEDIA");
	}
	const stacked = compileGraphic({ kind: "media_swap", values: { MEDIA: PICS.slice(0, 2), mode: "stack" } }, "16:9");
	assert.ok(stacked.clips.filter((c) => c.slotKey.startsWith("MEDIA_")).every((c) => !c.shareTrack), "a stack keeps its own lanes");
});

test("compiledToEdit round-trips a graphic through the ShotStack-shaped JSON", () => {
	const scene = compileGraphic({ kind: "floating_clip", values: { MEDIA: PIC }, motion: { enter: "drop", rest: "pip-bl" } }, "16:9", { mergePrefix: "S1_" });
	const edit = compiledToEdit([scene], "16:9") as { timeline: { tracks: Array<{ clips: Array<Record<string, unknown>> }> }; merge: Array<{ find: string }> };
	const clips = edit.timeline.tracks.flatMap((t) => t.clips);
	const media = clips.find((c) => (c.asset as { type: string }).type === "image");
	assert.ok(media, "the picture is in the edit");
	const motion = media.openreelMotion as { kind: string; spec: { enter: string; rest: string } };
	assert.equal(motion.kind, "floating_clip");
	assert.equal(motion.spec.enter, "drop");
	assert.equal(motion.spec.rest, "pip-bl");
	assert.ok(clips.some((c) => (c.asset as { type: string }).type === "audio"), "the whoosh rides on an audio clip");
	assert.ok(edit.merge.some((m) => m.find === "{{ S1_MEDIA }}"), "MEDIA binds a merge key");
	// A shape kind and an svg kind serialise as their asset types, each as large as its zone.
	type Part = { asset: { type: string }; scale: number; width: number; height: number; openreelMotion?: { zone: { w: number; h: number }; over: number } };
	const parts = (values: Record<string, string[]>) =>
		(compiledToEdit([compileGraphic({ kind: "cycle", values }, "16:9")], "16:9") as { timeline: { tracks: Array<{ clips: Part[] }> } }).timeline.tracks.flatMap((t) => t.clips);
	const [words, pictures] = [parts({ ITEMS: ["In", "Out"] }), parts({ ITEMS: ["In", "Out"], MEDIA: PICS.slice(0, 2) })];
	for (const type of ["svg", "image", "text"]) assert.ok(pictures.some((c) => c.asset.type === type), type);
	for (const { asset, scale, width, height, openreelMotion } of words.filter((c) => c.asset.type !== "audio")) {
		assert.ok(openreelMotion, asset.type);
		assert.deepEqual([scale, openreelMotion.over], [1, 0], asset.type);
		const { w, h } = openreelMotion.zone;
		if (asset.type === "svg") assert.ok(Math.abs(Math.max(width / (w * 1920), height / (h * 1080)) - 1) < 0.001, `a drawing ${width} by ${height}`);
	}
});

test("compileScene delegates to the graphic recipes and getKind sees graphic kinds", () => {
	assert.ok(getKind("orbit_clip"));
	const scene = compileScene({ kind: "keyword_pop", values: { TEXT: "Liquidity" }, duration: 2 }, "9:16", { karaokeCaptions: true });
	assert.equal(scene.kind, "keyword_pop");
	const word = scene.clips.find((c) => c.slotKey === "TEXT");
	assert.ok(word?.motion?.enter === "pop");
	assert.ok(word && word.zone.y + word.zone.h <= CAPTION_BAND_TOP);
});

test("a number counter counts up over 0.8 s and lands on the stat", () => {
	const scene = compileGraphic({ kind: "number_counter", values: { STAT: "$1,250", LABEL: "per month" } }, "16:9");
	const steps = scene.clips.filter((c) => c.slotKey === "STAT");
	assert.equal(steps.length, 9);
	assert.equal(steps[0].text, "$0");
	assert.equal(steps[steps.length - 1].text, "$1,250");
	assert.ok(steps.every((c) => c.shareTrack === "STAT"));
	assert.ok(Math.abs(steps[steps.length - 1].start - 0.8) < 0.01);
	assert.equal(scene.mergeKeys.filter((k) => k === "STAT").length, 1, "only the final value binds the merge key");
	assert.ok(scene.clips.some((c) => c.kind === "sound" && c.sfx === "tick"));
});

test("diagram kinds keep every item on the canvas and end converge inside the target", () => {
	for (const ratio of COMPONENT_RATIOS) {
		const conv = compileGraphic({ kind: "converge", values: { MEDIA: PICS.slice(0, 3), TARGET: "Pool", LABELS: ["A", "B", "C"] } }, ratio);
		const target = conv.clips.find((c) => c.slotKey === "TARGET");
		assert.ok(target);
		for (const item of conv.clips.filter((c) => c.slotKey.startsWith("MEDIA_"))) {
			const end = item.pathPoints?.[item.pathPoints.length - 1];
			assert.ok(end, `${ratio} ${item.slotKey} has a path`);
			assert.ok(end.x >= target.zone.x && end.x <= target.zone.x + target.zone.w && end.y >= target.zone.y && end.y <= target.zone.y + target.zone.h, `${ratio} ${item.slotKey} ends inside the target`);
		}
		for (const slug of ["cycle", "flow"]) {
			const scene = compileGraphic({ kind: slug, values: { ITEMS: ["One", "Two", "Three"], MEDIA: PICS.slice(0, 3) } }, ratio);
			for (const clip of scene.clips) {
				if (clip.kind === "sound") continue;
				if (clip.kind === "svg") assert.ok(clip.zone.y + clip.zone.h <= CAPTION_BAND_TOP + 1e-6, `${slug} ${ratio} arrow stays off the caption band`);
				for (const p of clip.pathPoints ?? []) assert.ok(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1, `${slug} ${ratio} path on canvas`);
			}
		}
	}
});

test("each arrow of a cycle points from its step to the next one, whole and clear of both", () => {
	for (const ratio of COMPONENT_RATIOS) {
		const { width: W, height: H } = dimensionsForRatio(ratio, "1080p");
		for (const n of [2, 3, 4, 5]) {
			const { clips } = compileGraphic({ kind: "cycle", values: { ITEMS: ["Plan", "Film", "Edit", "Post", "Rest"].slice(0, n) } }, ratio);
			const part = (slotKey: string) => {
				const clip = clips.find((c) => c.slotKey === slotKey);
				assert.ok(clip, slotKey);
				const { x, y, w, h } = clip.zone;
				return { ...clip, middle: [(x + w / 2) * W, (y + h / 2) * H], size: w * W };
			};
			for (let i = 1; i <= n; i++) {
				const [from, to, arrow] = [part(`NODE_${i}`), part(`NODE_${(i % n) + 1}`), part(`ARROW_${i}`)];
				const [turn, scale] = [/rotate\(([-\d.]+)\)/, /scale\(([\d.]+)\)/].map((re) => Number(arrow.svg?.match(re)?.[1]));
				/** A point of the arrow as it was drawn, where it is in its box of 100 by 100. */
				const at = ([x, y]: number[]) => {
					const [dx, dy, a] = [(x - 52) * scale, (y - 53) * scale, (turn * Math.PI) / 180];
					return [50 + dx * Math.cos(a) - dy * Math.sin(a), 50 + dx * Math.sin(a) + dy * Math.cos(a)];
				};
				const [tail, tip] = [at([10, 80]), at([94, 26])];
				const angle = ([ax, ay]: number[], [bx, by]: number[]) => (Math.atan2(by - ay, bx - ax) * 180) / Math.PI;
				const off = Math.abs(angle(tail, tip) - angle(from.middle, to.middle)) % 360;
				const what = `${n} steps, ${ratio}, arrow ${i}`;
				assert.ok(Math.min(off, 360 - off) < 0.1, `${what}: ${off} degrees off`);
				assert.ok([tail, tip, at([68, 10]), at([66, 38])].flat().every((v) => v >= 0 && v <= 100), `${what}: cut off`);
				const between = Math.hypot(to.middle[0] - from.middle[0], to.middle[1] - from.middle[1]) - from.size;
				assert.ok(arrow.size <= Math.max(between, 0.04 * W) + 1, `${what}: ${arrow.size} wide in ${between}`);
			}
		}
	}
});

test("the static catalog JSON and the knob enums match the motion model", () => {
	const json = graphicsCatalogJson();
	assert.equal(json.kinds.length, GRAPHIC_KIND_DEFS.length);
	assert.ok(json.kinds.every((k) => k.family === "graphic" && k.defaultSeconds > 0));
	assert.deepEqual(GRAPHIC_MOTION_KNOBS.enter, [...ENTER]);
	assert.deepEqual(GRAPHIC_MOTION_KNOBS.rest, [...REST]);
	assert.deepEqual(GRAPHIC_MOTION_KNOBS.idle, [...IDLE]);
	assert.deepEqual(GRAPHIC_MOTION_KNOBS.exit, [...EXIT]);
	assert.deepEqual(GRAPHIC_MOTION_KNOBS.frame, [...FRAME]);
	assert.deepEqual(GRAPHIC_MOTION_KNOBS.look, [...LOOKS]);
	assert.ok(directorGraphicKinds().length <= 40 && directorGraphicKinds().includes("floating_clip"));
	assert.ok(!directorGraphicKinds().includes("progress_bar"));
	assert.equal(lottieSeconds({ fr: 30, ip: 0, op: 60 }), 2);
	assert.equal(lottieSeconds({ fr: 0, op: 60 }), null);
	const lottie = compileGraphic({ kind: "custom_lottie", values: { LOTTIE: JSON.stringify({ fr: 24, ip: 0, op: 72 }) } }, "16:9");
	assert.equal(lottie.clips.find((c) => c.kind === "lottie")?.duration, 3, "the animation's own length is the default duration");
});
