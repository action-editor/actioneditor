/**
 * lib/template/pptx-to-template.ts turns a deck read as scenes into a
 * template: one scene per slide, every item its own editable clip.
 * The deck is the hand-built one
 * in test/fixtures/pptx-deck.ts; the edit is opened with the editor's own
 * importer (shotstackToOpenReel) to check every clip lands where it should.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePptxScenes } from "../lib/doc-parse/pptx-scene";
import { shotstackToOpenReel, type ShotstackEdit } from "../lib/template/converter";
import {
	defaultVideoSize,
	NARRATION_TAIL_SECONDS,
	type PptxAssetRequest,
	type PptxImportResult,
	type PptxToEditOptions,
	pptxScenesToEdit,
	standInFont,
} from "../lib/template/pptx-to-template";
import { pptxTestDeck } from "./fixtures/pptx-deck";

type Clip = Record<string, any>;

// The importer logs every clip it reads.
const realLog = console.log;
async function quiet<T>(fn: () => T | Promise<T>): Promise<T> {
	console.log = () => {};
	try {
		return await fn();
	} finally {
		console.log = realLog;
	}
}

async function build(options: { includeHidden?: boolean; narrate?: PptxToEditOptions["narrate"] } = {}) {
	const requests: PptxAssetRequest[] = [];
	const scenes = await parsePptxScenes(await pptxTestDeck());
	const result = await pptxScenesToEdit(scenes, {
		...options,
		assetUrl: async (req) => {
			requests.push(req);
			return `local://${req.path.split("/").pop()}`;
		},
	});
	return { result, requests };
}

function clips(result: PptxImportResult): { clip: Clip; track: number }[] {
	const tracks = (result.edit.timeline as { tracks: { clips: Clip[] }[] }).tracks;
	return tracks.flatMap((t, track) => t.clips.map((clip) => ({ clip, track })));
}

function clipsNamed(result: PptxImportResult, name: string) {
	const ids = new Set(result.scenes.flatMap((s) => s.items.filter((i) => i.name === name).map((i) => i.clipId)));
	return clips(result).filter((c) => ids.has(c.clip.id));
}

test("video size follows the slide shape; Office fonts get stand-ins", () => {
	assert.deepEqual(defaultVideoSize({ width: 960, height: 540 }), { width: 1920, height: 1080 });
	assert.deepEqual(defaultVideoSize({ width: 720, height: 540 }), { width: 1440, height: 1080 });
	assert.deepEqual(defaultVideoSize({ width: 540, height: 960 }), { width: 1080, height: 1920 });
	assert.equal(standInFont("Calibri"), "Carlito");
	assert.equal(standInFont("Aptos Display"), "Inter");
	assert.equal(standInFont("Montserrat"), "Montserrat");
});

test("one scene per shown slide, timed by auto-advance, hidden slides skipped", async () => {
	const { result } = await build();
	assert.equal(result.hiddenSkipped, 1);
	assert.equal(result.scenes.length, 1);
	const [scene] = result.scenes;
	assert.equal(scene!.slide, 2);
	assert.equal(scene!.start, 0);
	assert.equal(scene!.length, 4, "advTm 4000 → 4 s");
	assert.match(scene!.notes, /Say the numbers\./);
	for (const { clip } of clips(result)) {
		assert.equal(clip.start, 0);
		assert.equal(clip.length, 4);
		assert.equal(clip.transition, undefined, "the first scene has no way in");
	}
	assert.deepEqual((result.edit.output as Clip).size, { width: 1920, height: 1080 });

	const both = await build({ includeHidden: true });
	assert.deepEqual(
		both.result.scenes.map((s) => [s.slide, s.start, s.length]),
		[
			[1, 0, 5],
			[2, 5, 4],
		],
	);
	const second = clipsNamed(both.result, "Title 1");
	assert.deepEqual(second[0]!.clip.transition, { in: "fade" }, "slide 2 fades in");
});

test("text: one clip per same-looking paragraphs, placed in pixels", async () => {
	const { result } = await build();
	const [title] = clipsNamed(result, "Title 1");
	assert.ok(title);
	const a = title.clip.asset;
	assert.equal(a.type, "rich-text");
	assert.equal(a.text, "Quarterly results");
	assert.equal(a.font.family, "Montserrat");
	assert.equal(a.font.size, 88, "44 pt at 2 px per pt");
	assert.equal(a.font.weight, 700);
	assert.equal(a.font.color, "#1f2937");
	assert.equal(a.align.horizontal, "center");
	// The master's box: x 66 pt, width 828 pt, 7.2 pt insets → 146.4 to 1773.6 px.
	// Centred text is drawn on its centre, so `left` is the centre and `right`
	// keeps the box 1627 px wide.
	assert.equal(a.left, 960);
	assert.equal(1920 - a.left - a.right, 1627);

	const body = clipsNamed(result, "Content Placeholder 2").map((c) => c.clip.asset.text);
	assert.ok(body.length >= 2, `body split by level: ${JSON.stringify(body)}`);
	assert.equal(body[0], "• Revenue up\n• Costs down");
	assert.ok(body.some((t) => t.startsWith("1) First step")), JSON.stringify(body));

	assert.equal(clipsNamed(result, "Subtitle 3").length, 0, "an empty placeholder draws nothing");
});

test("shapes: plain fills as shape clips, the rest as SVG, groups flattened by name", async () => {
	const { result } = await build();
	const [inner] = clipsNamed(result, "Group 5 / Inner box");
	assert.ok(inner, "grouped item named after its group");
	assert.equal(inner.clip.asset.type, "shape");
	assert.equal(inner.clip.asset.shape, "circle");
	assert.equal(inner.clip.asset.fill.color, "#abcdef");

	const [freeform] = clipsNamed(result, "Freeform 6");
	assert.equal(freeform!.clip.asset.type, "svg");
	assert.match(decodeURIComponent(freeform!.clip.asset.src), /<path d="/);

	const rounded = clipsNamed(result, "Rounded Rectangle 7");
	const shape = rounded.find((c) => c.clip.asset.type === "svg");
	assert.ok(shape, "flipped rounded rectangle drawn as SVG");
	assert.equal(shape.clip.transform.rotate.angle, 90);
	assert.match(decodeURIComponent(shape.clip.asset.src), /rx="/);
	const text = rounded.find((c) => c.clip.asset.type === "rich-text");
	assert.equal(text?.clip.asset.text, "In a box");
	assert.ok(shape.track > text!.track, "a shape's text is drawn in front of it");

	const [arrow] = clipsNamed(result, "Straight Arrow Connector 8");
	assert.match(decodeURIComponent(arrow!.clip.asset.src), /marker-end="url\(#/);

	const [bar] = clipsNamed(result, "Brand bar");
	assert.ok(bar, "the master's drawings come along");
	assert.equal(bar.clip.asset.type, "shape");
});

test("pictures, video and tables; crop and missing items reported", async () => {
	const { result, requests } = await build();
	const [pic] = clipsNamed(result, "Picture 13");
	assert.equal(pic!.clip.asset.type, "image");
	assert.equal(pic!.clip.fit, "stretch");
	assert.equal(pic!.clip.opacity, 0.5);
	assert.deepEqual(pic!.clip.openreelZone, { x: 0.4921, y: 0.1458, w: 0.2461, h: 0.2916 });
	const req = requests.find((r) => r.name === "Picture 13");
	assert.deepEqual(req?.crop, { left: 0.1, top: 0, right: 0.2, bottom: 0 });
	// An oval frame: the stored picture is cut to it, so it needs no note.
	assert.match(req?.shape?.d ?? "", /^M[\d.]+ [\d.]+A/, "the oval goes with the picture");
	assert.deepEqual([req?.shape?.width, req?.shape?.height], [3000000 / 12700, 2000000 / 12700]);
	assert.ok(!result.notes.some((n) => n.item === "Picture 13" && n.code === "picture_frame_shape"));

	assert.equal(clipsNamed(result, "Picture 14").length, 0, "an EMF cannot be drawn in a browser");

	const [video] = clipsNamed(result, "Clip 9");
	assert.equal(video!.clip.asset.type, "video");
	assert.equal(video!.clip.asset.src, "local://media1.mp4");

	const header = clipsNamed(result, "Table 10 r1c1");
	assert.deepEqual(header.map((c) => c.clip.asset.type).sort(), ["rich-text", "shape"]);
	assert.equal(header.find((c) => c.clip.asset.type === "shape")!.clip.width, 400, "spans both 100 pt columns");
	assert.equal(clipsNamed(result, "Table 10 r1c2").length, 0, "merged cell draws nothing");
	assert.equal(clipsNamed(result, "Table 10 r2c2")[0]?.clip.asset.text, "B");

	assert.ok(result.notes.some((n) => n.code === "chart_left_out"));
});

test("background at the back; layers keep the slide's order", async () => {
	const { result } = await build();
	const bg = result.scenes[0]!.items.find((i) => i.kind === "background");
	assert.ok(bg);
	const tracks = (result.edit.timeline as { tracks: { clips: Clip[] }[] }).tracks;
	const last = tracks[tracks.length - 1]!.clips;
	assert.ok(last.some((c) => c.id === bg.clipId), "the background is the last (rearmost) track");
	assert.equal((result.edit.timeline as Clip).background, "#eeeeee");

	const title = clipsNamed(result, "Title 1")[0]!.track;
	const picture = clipsNamed(result, "Picture 13")[0]!.track;
	assert.ok(picture < title, "Picture 13 sits above the title on the slide, so in front of it");
});

test("the editor opens it: every clip editable, text placed and styled", async () => {
	const { result } = await build();
	const project = await quiet(() => shotstackToOpenReel(result.edit as unknown as ShotstackEdit));
	const st = project._shotstack!;
	const title = clipsNamed(result, "Title 1")[0]!.clip.id;
	const t = st.textClipData![title];
	assert.ok(t, "title is a text clip");
	assert.equal(t.text, "Quarterly results");
	assert.equal(t.fontFamily, "Montserrat");
	assert.equal(t.fontSize, 88);
	assert.equal(String(t.fontWeight), "700");
	assert.equal(t.textAlign, "center");
	assert.equal(t.absolutePosition, true);
	assert.equal(t.position.x, 0.5, "centred on the box's centre");
	assert.equal(t.maxWidth, 1627);

	const inner = clipsNamed(result, "Group 5 / Inner box")[0]!.clip.id;
	assert.equal(st.shapeClipData![inner]?.shapeType, "circle");
	const freeform = clipsNamed(result, "Freeform 6")[0]!.clip.id;
	assert.ok(st.svgClipData![freeform], "freeform is an SVG clip");

	const ids = new Set(clips(result).map((c) => c.clip.id));
	const landed = new Set(project.timeline.tracks.flatMap((tr) => tr.clips.map((c) => c.id)));
	for (const id of ids) {
		assert.ok(landed.has(id) || st.textClipData![id] || st.shapeClipData![id] || st.svgClipData![id], `clip ${id} opened`);
	}
});

test("narrated notes: a slide with notes gets its speech and grows to it, the rest stays silent", async () => {
	const asked: { number: number; notes: string }[] = [];
	const { result } = await quiet(() =>
		build({
			includeHidden: true,
			narrate: async (slide) => {
				asked.push(slide);
				return { src: "local://speech", seconds: 9.25 };
			},
		}),
	);
	// Only the slide with notes is spoken.
	assert.deepEqual(asked.map((a) => a.number), [2]);
	assert.match(asked[0]!.notes, /Say the numbers\./);
	const [first, second] = result.scenes;
	assert.equal(first!.length, 5, "a slide without notes keeps its length");
	assert.equal(first!.narrationSeconds, undefined);
	assert.equal(second!.length, 9.25 + NARRATION_TAIL_SECONDS, "the scene grows to the speech");
	assert.equal(second!.start, 5);
	assert.equal(second!.narrationSeconds, 9.25);

	const narration = clipsNamed(result, "Narration");
	assert.equal(narration.length, 1);
	assert.equal(narration[0]!.clip.asset.type, "audio");
	assert.equal(narration[0]!.clip.start, 5);
	assert.equal(narration[0]!.clip.length, 9.25);
	// Every other clip of the slide runs the whole scene.
	const title = clips(result).find((c) => c.clip.id === second!.items.find((i) => i.kind === "text")!.clipId)!;
	assert.equal(title.clip.length, 9.25 + NARRATION_TAIL_SECONDS);
	// Sound lanes sit after every picture lane.
	const tracks = (result.edit.timeline as { tracks: { clips: Clip[] }[] }).tracks;
	assert.equal(tracks[tracks.length - 1]!.clips.some((c) => c.id === narration[0]!.clip.id), true);

	// A speech shorter than the slide leaves the slide's length alone; no speech, no clip.
	const short = await quiet(() => build({ narrate: async () => ({ src: "local://s", seconds: 2 }) }));
	assert.equal(short.result.scenes[0]!.length, 4, "slide 2's own 4 s auto-advance");
	const none = await quiet(() => build({ narrate: async () => null }));
	assert.equal(clipsNamed(none.result, "Narration").length, 0);
});
