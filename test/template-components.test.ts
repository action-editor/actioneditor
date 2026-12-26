/**
 * Template component library: zones, recipes, flatten, picker, converter stagger.
 * Covers template_component_list / get / compose / pick / insert contracts.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ActionHistory } from "../packages/actioneditor-core/src/actions/action-history";
import type { Action } from "../packages/actioneditor-core/src/types/actions";
import {
	assertZonesNonOverlapping,
	CAPTION_BAND_TOP,
	containedMediaRect,
	KIND_DEFS,
	nudgeTextZonesOffCaptionBand,
	zonesFor,
} from "../lib/template/components/catalog";
import { compiledToEdit, SCENE_TRANSITION_OVERLAP } from "../lib/template/components/build-edit";
import { isEagerlyFetchableMediaUrl } from "../lib/editor/media-url";
import { solidHtmlPlateColor } from "../lib/editor/html-clip-raster";
import {
	expandPlannedDeck,
	expandSlideshowScene,
	filterPlannedDeck,
	flattenScenes,
	heuristicDeckFromSource,
	layoutToKind,
} from "../lib/template/components/expand-slideshow";
import { brandTextRole } from "../lib/template/components/compose";
import { fitFontSize, LINE_HEIGHT } from "../lib/template/components/fit-text";
import { pickScenes } from "../lib/template/components/pick";
import {
	compileScene,
	compileScenes,
	sceneReservesCaptionBand,
} from "../lib/template/components/recipes";
import { speechStarts } from "../lib/template/components/speech-timing";
import { parseBulletLines } from "../lib/template/components/parse-slots";
import { COMPONENT_RATIOS } from "../lib/template/components/types";

const ROOT = join(process.cwd());
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

test("every atomic slot has a zone; zones do not overlap", () => {
	for (const kind of KIND_DEFS) {
		if (kind.role === "expander") continue;
		for (const ratio of COMPONENT_RATIOS) {
			const zones = zonesFor(kind.slug, ratio);
			for (const slot of kind.slots) {
				const zone =
					zones[slot.key] ??
					(slot.key === "CLIP_SRC" ? zones.MEDIA : undefined) ??
					(slot.key === "MEDIA" ? zones.CLIP_SRC : undefined);
				assert.ok(zone, `${kind.slug} ${ratio} missing zone for ${slot.key}`);
			}
			const issues = assertZonesNonOverlapping(zones);
			assert.deepEqual(issues, [], `${kind.slug} ${ratio}: ${issues.join(", ")}`);
		}
	}
});

test("text may sit in the caption band unless captions will be drawn", () => {
	const open = zonesFor("title_body", "9:16");
	assert.ok(open.BODY.y + open.BODY.h > CAPTION_BAND_TOP);
	const reserved = zonesFor("title_body", "9:16", undefined, {
		reserveCaptionBand: true,
	});
	assert.ok(reserved.BODY.y + reserved.BODY.h <= CAPTION_BAND_TOP + 1e-6);
	assert.equal(reserved.TITLE.y, open.TITLE.y);

	const footageOpen = zonesFor("footage", "9:16");
	assert.ok(footageOpen.TITLE.y + footageOpen.TITLE.h > CAPTION_BAND_TOP);
	const footageSafe = nudgeTextZonesOffCaptionBand(footageOpen);
	assert.ok(footageSafe.TITLE.y + footageSafe.TITLE.h <= CAPTION_BAND_TOP + 1e-6);
	assert.deepEqual(footageSafe.CLIP_SRC, footageOpen.CLIP_SRC);

	assert.equal(
		sceneReservesCaptionBand({ kind: "cta", values: { CTA: "Go" } }, {
			karaokeCaptions: true,
		}),
		false,
	);
	assert.equal(
		sceneReservesCaptionBand({ kind: "cta", values: { CTA: "Go" } }, {
			karaokeCaptions: true,
			narrateSlides: true,
		}),
		true,
	);
	assert.equal(
		sceneReservesCaptionBand({ kind: "footage", values: {} }, { karaokeCaptions: true }),
		true,
	);
	assert.equal(
		sceneReservesCaptionBand({ kind: "title_body", values: { BODY: "Hi" } }, {}),
		false,
	);

	const ctaOpen = compileScene(
		{ kind: "cta", values: { CTA: "Follow for more" } },
		"9:16",
		{ karaokeCaptions: true },
	);
	const ctaClip = ctaOpen.clips.find((c) => c.slotKey === "CTA");
	assert.ok(ctaClip && ctaClip.zone.y + ctaClip.zone.h > CAPTION_BAND_TOP);

	const spoken = compileScene(
		{ kind: "title_body", values: { TITLE: "Hi", BODY: "A long body that fills the slide." } },
		"9:16",
		{ karaokeCaptions: true, narrateSlides: true },
	);
	const body = spoken.clips.find((c) => c.slotKey === "BODY");
	assert.ok(body && body.zone.y + body.zone.h <= CAPTION_BAND_TOP + 1e-6);
});

test("portrait splits stack; landscape sits side-by-side", () => {
	const portrait = zonesFor("split_media_start", "9:16");
	assert.ok(portrait.MEDIA.y + portrait.MEDIA.h <= portrait.TITLE.y + 0.02);
	const landscape = zonesFor("split_media_start", "16:9");
	assert.ok(landscape.MEDIA.x + landscape.MEDIA.w <= landscape.TITLE.x + 0.02);
	assert.ok(Math.abs(landscape.MEDIA.y - landscape.TITLE.y) < 0.05);
});

test("sequence_lines accumulate: 4 text tracks at 0/2/4/6 running to scene end", () => {
	const compiled = compileScene(
		{
			kind: "title_bullets",
			values: { TITLE: "Key points", BODY: "One\nTwo\nThree\nFour" },
		},
		"9:16",
	);
	const body = compiled.clips.filter((c) => c.slotKey === "BODY");
	assert.equal(body.length, 4);
	assert.ok(body.every((c) => !c.shareTrack), "accumulate uses separate tracks");
	assert.deepEqual(
		body.map((c) => c.start),
		[0, 2, 4, 6],
	);
	for (const clip of body) {
		assert.ok(
			Math.abs(clip.start + clip.duration - compiled.duration) < 0.05,
			`line starting ${clip.start} should run to ${compiled.duration}`,
		);
	}
	assert.ok(compiled.duration >= 8, "4 bullets × 2s must extend past the 5s default");
	const title = compiled.clips.filter((c) => c.slotKey === "TITLE");
	assert.equal(title.length, 1);
	assert.equal(title[0].start, 0);
	assert.equal(title[0].duration, compiled.duration);
	const bg = compiled.clips.find((c) => c.kind === "background");
	assert.ok(bg);
	assert.equal(bg.zone.w, 1);
	assert.equal(bg.zone.h, 1);
	assert.equal(bg.start, 0);
});

test("sequence_lines replace: 4 BODY lines share one track", () => {
	const compiled = compileScene(
		{
			kind: "title_bullets",
			values: { TITLE: "Key points", BODY: "One\nTwo\nThree\nFour" },
			motion: {
				BODY: { recipe: "sequence_lines", stack: "replace", secondsPerItem: 2 },
			},
		},
		"9:16",
	);
	const body = compiled.clips.filter((c) => c.slotKey === "BODY");
	assert.equal(body.length, 4);
	const lane = body[0].shareTrack;
	assert.ok(lane);
	assert.ok(body.every((c) => c.shareTrack === lane));
	for (let i = 0; i < body.length - 1; i++) {
		assert.ok(
			body[i].start + body[i].duration <= body[i + 1].start + 0.01,
			"replace clips are sequential",
		);
	}
});

test("alternate_lr cycles slide-left / slide-right", () => {
	const compiled = compileScene(
		{
			kind: "title_bullets",
			values: { TITLE: "T", BODY: "A\nB\nC\nD" },
			motion: { BODY: { recipe: "alternate_lr", secondsPerItem: 2 } },
		},
		"9:16",
	);
	const body = compiled.clips.filter((c) => c.slotKey === "BODY");
	assert.equal(body[0].enter, "slide-left");
	assert.equal(body[1].enter, "slide-right");
	assert.equal(body[2].enter, "slide-left");
	assert.equal(body[3].enter, "slide-right");
});

test("with_speech: longer bullets start later than short ones", () => {
	const short = "Hi";
	const long = "This is a much longer bullet with many more spoken words than the first";
	const compiled = compileScene(
		{
			kind: "title_bullets",
			values: { TITLE: "T", BODY: `${short}\n${long}` },
			motion: { BODY: { recipe: "with_speech" } },
		},
		"9:16",
	);
	const body = compiled.clips.filter((c) => c.slotKey === "BODY");
	assert.equal(body[0].start, 0);
	assert.ok(body[1].start > body[0].start);
	assert.notEqual(body[1].start, 2);
	const estimated = speechStarts([short, long]);
	assert.equal(body[1].start, estimated.starts[1]);
});

test("media_sequence + crossfade: 5 clips on one track at 0/3/6/…", () => {
	const urls = ["a.jpg", "b.jpg", "c.jpg", "d.jpg", "e.jpg"];
	const compiled = compileScene(
		{ kind: "media_sequence", values: { MEDIA: urls } },
		"9:16",
	);
	const media = compiled.clips.filter((c) => c.kind === "media");
	assert.equal(media.length, 5);
	assert.deepEqual(
		media.map((c) => c.start),
		[0, 3, 6, 9, 12],
	);
	const lane = media[0].shareTrack;
	assert.ok(lane);
	assert.ok(media.every((c) => c.shareTrack === lane));
	assert.ok(media.slice(1).every((c) => c.crossfadeWithPrev === 0.6));
});

test("flatten two slideshows + footage skips inner title/cta", async () => {
	const scenes = await flattenScenes(
		[
			{ kind: "title", values: { TITLE: "Q3" } },
			{
				kind: "slideshow",
				values: { SOURCE: "First chapter. Point one. Point two. Point three." },
				expand: {
					slideCount: 3,
					includeTitleSlide: false,
					includeOutroSlide: false,
					heuristicOnly: true,
				},
			},
			{ kind: "footage", values: { CLIP_SRC: "https://ex.test/clip.mp4" } },
			{
				kind: "slideshow",
				values: { SOURCE: "Second chapter. Alpha. Beta." },
				expand: {
					slideCount: 2,
					includeTitleSlide: false,
					includeOutroSlide: false,
					heuristicOnly: true,
				},
			},
			{ kind: "cta", values: { TITLE: "Thanks", CTA: "Follow" } },
		],
		"9:16",
	);
	assert.equal(scenes[0].kind, "title");
	assert.equal(scenes[scenes.length - 1].kind, "cta");
	assert.equal(scenes.filter((s) => s.kind === "footage").length, 1);
	const inner = scenes.slice(1, -1).filter((s) => s.kind !== "footage");
	assert.equal(inner.length, 5);
	assert.ok(inner.every((s) => s.kind !== "title" && s.kind !== "cta"));
	const compiled = compileScenes(scenes, "9:16");
	assert.ok(compiled.mergeKeys.some((k) => k.startsWith("S1_")));
	assert.ok(compiled.mergeKeys.some((k) => k.startsWith("S2_")));
});

test("contain 16:9 on 9:16 and 9:16 on 16:9 reserve title/caption bars", () => {
	const letter = containedMediaRect("9:16", "16:9", 0.5);
	assert.ok(letter.h < 1);
	assert.equal(letter.w, 1);
	const portrait = zonesFor("fitted_media_title_captions", "9:16", "16:9");
	assert.ok(portrait.CLIP_SRC.h < 1);
	assert.ok(portrait.TITLE.y + portrait.TITLE.h <= portrait.CLIP_SRC.y + 0.02);
	assert.ok(portrait.CAPTIONS.y >= portrait.CLIP_SRC.y + portrait.CLIP_SRC.h - 0.02);
	assert.deepEqual(assertZonesNonOverlapping(portrait), []);

	const pillar = containedMediaRect("16:9", "9:16", 0.5);
	assert.ok(pillar.w < 1);
	const landscape = zonesFor("fitted_media_title_captions", "16:9", "9:16");
	assert.ok(landscape.TITLE.x + landscape.TITLE.w <= landscape.CLIP_SRC.x + 0.02);
	assert.ok(
		landscape.CAPTIONS.x >= landscape.CLIP_SRC.x + landscape.CLIP_SRC.w - 0.02,
	);
	const fit = fitFontSize(
		"A long headline that should wrap to two or three lines in the bar",
		portrait.TITLE,
		1920,
		{ maxLines: 3 },
	);
	assert.ok(fit.lineCount <= 3);
	assert.ok(fit.fontSize >= 18);
});

test("picker: images, bullets, PDF, mismatched footage", () => {
	assert.equal(
		pickScenes({ imageCount: 5, wantTitle: false, wantOutro: false }).scenes[0]
			.kind,
		"media_sequence",
	);
	const bullets = pickScenes({
		textBlocks: ["- one\n- two\n- three\n- four"],
		wantTitle: false,
		wantOutro: false,
	});
	assert.equal(bullets.scenes[0].kind, "title_bullets");
	assert.equal(bullets.scenes[0].motion?.BODY?.recipe, "sequence_lines");
	assert.equal(
		pickScenes({ hasPdf: true, textBlocks: ["long ".repeat(80)] }).scenes.some(
			(s) => s.kind === "slideshow",
		),
		true,
	);
	const fitted = pickScenes({
		hasFootage: true,
		footageRatio: "16:9",
		canvasRatio: "9:16",
		wantTitle: false,
		wantOutro: false,
	});
	assert.equal(fitted.scenes[0].kind, "fitted_media_title_captions");
});

test("multi-ratio compile keeps independent zone geometry", () => {
	const scene = {
		kind: "split_media_start" as const,
		values: { TITLE: "T", BODY: "B", MEDIA: "https://ex.test/a.jpg" },
	};
	const a = compileScene(scene, "9:16");
	const b = compileScene(scene, "16:9");
	const aMedia = a.clips.find((c) => c.slotKey === "MEDIA");
	const bMedia = b.clips.find((c) => c.slotKey === "MEDIA");
	assert.ok(aMedia && bMedia);
	assert.notDeepEqual(aMedia.zone, bMedia.zone);
});

test("stagger_lines writes unit+stagger through compose edit and converter", () => {
	const compiled = compileScene(
		{
			kind: "title_body",
			values: { TITLE: "Line one\nLine two\nLine three", BODY: "Paragraph" },
			motion: { TITLE: { recipe: "stagger_lines" } },
		},
		"9:16",
	);
	const title = compiled.clips.find((c) => c.slotKey === "TITLE");
	assert.equal(title?.unit, "line");
	assert.equal(title?.stagger, 0.25);
	const edit = compiledToEdit([compiled], "9:16", "stagger");
	const tracks = (edit.timeline as { tracks: Array<{ clips: Array<{ asset?: { animation?: { unit?: string; stagger?: number } } }> }> }).tracks;
	const anim = tracks
		.flatMap((t) => t.clips)
		.map((c) => c.asset?.animation)
		.find((a) => a?.unit === "line");
	assert.ok(anim);
	assert.equal(anim.stagger, 0.25);

	const converter = read("lib/template/converter.ts");
	assert.match(converter, /stTextAnim\.unit/);
	assert.match(converter, /stTextAnim\.stagger/);
	assert.match(converter, /textAnim\.unit/);
	assert.match(converter, /textAnim\.stagger/);
});

test("insert helper: setAutoGroupWindow(0) yields N history entries", () => {
	const history = new ActionHistory();
	history.setAutoGroupWindow(0);
	const compiled = compileScene(
		{
			kind: "title_bullets",
			values: { TITLE: "T", BODY: "A\nB\nC" },
		},
		"9:16",
	);
	const pieces = compiled.clips.filter((c) => c.kind === "text" || c.kind === "background");
	assert.ok(pieces.length >= 5);
	for (let i = 0; i < pieces.length; i++) {
		const action: Action = {
			type: "clip/add",
			id: `clip-${i}`,
			timestamp: Date.now(),
			params: { slot: pieces[i].slotKey },
		};
		history.push(action);
	}
	assert.equal(
		history.getUndoStackSize(),
		pieces.length,
		"template_component_insert must not auto-group a burst of addClip",
	);
	history.setAutoGroupWindow(100);
	assert.equal(history.getAutoGroupWindow(), 100);
});

test("expandSlideshowScene prefers plannedSlides over heuristic chunks", async () => {
	const atomic = await expandSlideshowScene(
		{
			kind: "slideshow",
			values: { SOURCE: "Ignore this source text when planned slides exist." },
			expand: {
				heuristicOnly: true,
				plannedSlides: [
					{
						kind: "content",
						heading: "Planned heading",
						body: "Planned body",
						narration: "Planned body",
						layout: "centered",
					},
				],
			},
		},
		0,
		[],
		"9:16",
	);
	assert.equal(atomic.length, 1);
	assert.equal(atomic[0]?.values.TITLE, "Planned heading");
	assert.equal(atomic[0]?.values.BODY, "Planned body");
});

test("layout map and chrome filter", () => {
	assert.equal(layoutToKind("outro", "outro"), "cta");
	assert.equal(layoutToKind("centered"), "title_body");
	assert.equal(layoutToKind("image-top-text-bottom"), "split_media_start");
	const planned = heuristicDeckFromSource("Alpha. Beta. Gamma. Delta.", { slideCount: 3 });
	planned.unshift({
		kind: "title",
		heading: "Hi",
		body: "",
		narration: "",
		layout: "title",
	});
	planned.push({
		kind: "outro",
		heading: "Bye",
		body: "",
		narration: "",
		layout: "outro",
	});
	const filtered = filterPlannedDeck(planned, { prevRole: "title", nextRole: "outro" }, {});
	assert.ok(filtered.every((s) => s.kind !== "title" && s.kind !== "outro"));
	const expanded = expandPlannedDeck(planned, {}, { includeTitleSlide: true, includeOutroSlide: true });
	assert.equal(expanded[0].kind, "title");
	assert.equal(expanded[expanded.length - 1].kind, "cta");
});

test("parse bullets and markdown lists", () => {
	assert.deepEqual(parseBulletLines("- one\n- two\n3. three"), ["one", "two", "three"]);
	assert.equal(parseBulletLines(Array.from({ length: 12 }, (_, i) => `item ${i}`)).length, 8);
});

test("sceneTransition crossfade overlaps scenes and stamps fade in/out", () => {
	const a = compileScene({ kind: "title", values: { TITLE: "One" }, duration: 4 }, "9:16");
	const b = compileScene({ kind: "cta", values: { TITLE: "Two", CTA: "Go" }, duration: 4 }, "9:16");
	const cut = compiledToEdit([a, b], "9:16", "cut", { sceneTransition: "cut" });
	const xfade = compiledToEdit([a, b], "9:16", "xf", { sceneTransition: "crossfade" });
	const clipsOf = (edit: Record<string, unknown>) =>
		((edit.timeline as { tracks: Array<{ clips: Array<{ start: number; length: number; transition?: { in?: string; out?: string } }> }> }).tracks).flatMap(
			(t) => t.clips,
		);
	const cutClips = clipsOf(cut);
	const xClips = clipsOf(xfade);
	const cutMax = Math.max(...cutClips.map((c) => c.start + c.length));
	const xMax = Math.max(...xClips.map((c) => c.start + c.length));
	assert.ok(
		xMax <= cutMax - SCENE_TRANSITION_OVERLAP.crossfade + 0.05,
		"crossfade shortens the timeline by the overlap",
	);
	assert.ok(
		xClips.some((c) => c.transition?.out === "fade"),
		"outgoing scene media fades out",
	);
	assert.ok(
		xClips.some((c) => c.transition?.in === "fade"),
		"incoming scene media fades in",
	);
	const dip = compiledToEdit([a, b], "9:16", "dip", { sceneTransition: "dipToBlack" });
	const dipClips = clipsOf(dip);
	assert.ok(dipClips.some((c) => c.transition?.in === "fade"));
	assert.ok(dipClips.some((c) => c.transition?.out === "fade"));
	// A dip to black must NOT overlap. The outgoing scene fades out to the empty
	// canvas and only then does the incoming one fade in, so the timeline keeps
	// its full cut length. This used to overlap by 0.6 — a crossfade under
	// another name, which never showed any black.
	const dipMax = Math.max(...dipClips.map((c) => c.start + c.length));
	assert.equal(
		dipMax,
		cutMax,
		"a dip to black keeps the full length; only a crossfade shortens it",
	);
	assert.ok(
		dipMax > xMax,
		"and so runs longer than the crossfade, which does overlap",
	);
});

test("insert helper fetches media urls and falls back to a plate", () => {
	const src = read("packages/actioneditor-editor/editor/insert-template-component.ts");
	assert.match(src, /importUrlAsMedia/);
	assert.match(src, /insertMediaPiece/);
	assert.match(src, /importMedia/);
	assert.match(src, /createShapeClip/);
	assert.doesNotMatch(
		src,
		/if \(piece\.kind === "media" \|\| piece\.kind === "video"\) \{\s*continue;/,
	);
});

test("compiled background is a timeline color, not an HTML plate", () => {
	const compiled = compileScene({ kind: "footage", values: {} }, "16:9");
	const edit = compiledToEdit([compiled], "16:9", "wide");
	assert.equal((edit.timeline as { background?: string }).background, "#000000");
	const json = JSON.stringify(edit);
	assert.doesNotMatch(json, /<div style=\\"background:/);
	assert.doesNotMatch(json, /"type":"html"/);
});

test("solid HTML plates are detected so the editor does not Image()-rasterize them", () => {
	assert.equal(
		solidHtmlPlateColor(
			'<div style="background:#000000;width:100%;height:100%"></div>',
			"",
			"transparent",
		),
		"#000000",
	);
	assert.equal(solidHtmlPlateColor("", "", "#111"), "#111");
	assert.equal(
		solidHtmlPlateColor('<div><img src="https://x.test/a.png"/></div>', "", "#000"),
		null,
	);
});

test("compiled footage with no src is a merge placeholder, not a CDN stub", () => {
	const compiled = compileScene({ kind: "footage", values: {} }, "16:9");
	const edit = compiledToEdit([compiled], "16:9", "wide");
	const clips = (
		edit.timeline as { tracks: Array<{ clips: Array<{ asset?: { src?: string } }> }> }
	).tracks.flatMap((t) => t.clips);
	const media = clips.filter(
		(c) => c.asset && ("src" in (c.asset ?? {}) || c.asset?.src),
	);
	assert.equal(
		media.filter((c) => (c.asset?.src ?? "").includes("placehold.co")).length,
		0,
	);
	const json = JSON.stringify(edit);
	assert.doesNotMatch(json, /placehold\.co/);
});

test("editor init does not re-run when the host engine warm-up settles", () => {
	const src = read("packages/actioneditor-editor/editor/EditorInterface.tsx");
	assert.match(src, /Do not depend on `initialized` \/ `initializing`/);
	assert.match(src, /if \(engineSettled\(useEngineStore\.getState\(\)\)\) finish\(\)/);
	assert.doesNotMatch(src, /}, \[initialize, initialized, initializing\]\);/);
});

test("eager media fetch skips tokens, relative paths, and placeholder hosts", () => {
	assert.equal(isEagerlyFetchableMediaUrl("{{ CLIP_SRC }}"), false);
	assert.equal(isEagerlyFetchableMediaUrl("https://placehold.co/1080x1080"), false);
	assert.equal(isEagerlyFetchableMediaUrl("/relative/poster.png"), false);
	assert.equal(
		isEagerlyFetchableMediaUrl("https://cdn.example.com/still.png"),
		true,
	);
});

test("generateVideoTemplate builds through the slideshow expander", () => {
	const src = read("lib/video-template/generate-video-template.ts");
	assert.match(src, /flattenScenes/);
	assert.match(src, /insertTemplateComponent/);
	assert.match(src, /kind: "slideshow"/);
	assert.match(src, /narrateCatalogDeck/);
});

test("insert stacks a component as compose does: text in front of media", () => {
	// Compose lists a scene's lanes front to back (track 0 is the front): the
	// words, then the pictures behind them.
	for (const kind of KIND_DEFS) {
		if (kind.role === "expander") continue;
		const values: Record<string, string> = {};
		for (const slot of kind.slots) {
			if (slot.type === "text" || slot.type === "captions") values[slot.key] = slot.key;
		}
		const edit = compiledToEdit([compileScene({ kind: kind.slug, values }, "9:16")], "9:16") as {
			timeline: { tracks: Array<{ clips: Array<{ asset?: { type?: string } }> }> };
		};
		const lanes = edit.timeline.tracks.map((t) => t.clips[0]?.asset?.type ?? "");
		const lastWords = Math.max(lanes.lastIndexOf("text"), lanes.lastIndexOf("caption"));
		const firstPicture = lanes.findIndex((type) => type === "image" || type === "video");
		if (lastWords >= 0 && firstPicture >= 0) {
			assert.ok(lastWords < firstPicture, `${kind.slug}: ${lanes.join(", ")}`);
		}
	}
	// Insert places pieces back to front (backdrop, media, text) and puts each new
	// row at index 0; appended, the headline ended up behind the media and behind
	// footage already in the project. test/track-paint-order.test.ts runs it.
	const src = read("packages/actioneditor-editor/editor/insert-template-component.ts");
	assert.match(src, /zOrder\(a\.kind\) - zOrder\(b\.kind\)/);
	assert.match(src, /addTrack\(type, atFront \? 0 : undefined\)/);
	assert.match(src, /const atFront = stacks\(type\);/);
});

test("optional empty BODY / SUBTITLE do not render the slot name", () => {
	const cta = compileScene(
		{ kind: "cta", values: { TITLE: "Visit the site", CTA: "Visit the site" } },
		"9:16",
	);
	assert.equal(
		cta.clips.some((c) => c.kind === "text" && /^(BODY|SUBTITLE)$/i.test(c.text ?? "")),
		false,
	);
	assert.equal(
		cta.clips.some((c) => c.slotKey === "BODY"),
		false,
	);
	const title = compileScene({ kind: "title", values: { TITLE: "Hook" } }, "9:16");
	assert.equal(
		title.clips.some((c) => c.slotKey === "SUBTITLE"),
		false,
	);
});

test("brand mark sits on cards, not on CLIP_SRC", async () => {
	const { logoWindowsAvoidingVideo } = await import(
		"../lib/template/components/compose"
	);
	assert.deepEqual(
		logoWindowsAvoidingVideo([
			{ start: 0, length: 5, asset: { type: "text" } },
			{ start: 5, length: 8, asset: { type: "video" } },
			{ start: 13, length: 5, asset: { type: "text" } },
		]),
		[
			{ start: 0, length: 5 },
			{ start: 13, length: 5 },
		],
	);
});

test("a new template group starts empty instead of copying the selected group", () => {
	const pipelines = read("lib/mcp/tools/pipelines.ts");
	assert.match(
		pipelines,
		/const prevGroup = isNew \? emptyTemplateGroup\(\{ id: groupId \}\) : findGroup\(prev, groupId\);/,
	);
});

test("brand roles read the tail of a per-scene merge key", () => {
	assert.equal(brandTextRole("S1_TITLE"), "heading");
	assert.equal(brandTextRole("S4_BODY_LINE_2"), "body");
	assert.equal(brandTextRole("S5_CTA"), "cta");
	assert.equal(brandTextRole("QUOTE"), "heading");
	assert.equal(brandTextRole("", "Comment below"), "cta");
	assert.equal(brandTextRole("", "A plain line"), "body");
});

test("a still with the Ken Burns recipe carries a push the converter animates", () => {
	const a = compileScene(
		{ kind: "full_bleed", values: { MEDIA: "https://x/a.jpg" }, motion: { MEDIA: { recipe: "ken_burns" } }, duration: 4 },
		"9:16",
	);
	const b = compileScene(
		{ kind: "full_bleed", values: { MEDIA: "https://x/b.jpg" }, motion: { MEDIA: { recipe: "ken_burns" } }, duration: 4 },
		"9:16",
	);
	const edit = compiledToEdit([a, b], "9:16", "kb", { sceneTransition: "cut" });
	const effects = (edit.timeline as { tracks: Array<{ clips: Array<{ effect?: string }> }> }).tracks
		.flatMap((t) => t.clips)
		.map((c) => c.effect)
		.filter(Boolean);
	assert.deepEqual(effects, ["kenBurnsIn", "kenBurnsOut"]);
});

test("text fitting keeps a wrapped block inside the zone's height", () => {
	// A bullet row 7% of a 1920 canvas tall: a long line that wraps to two
	// lines must shrink until both lines fit, not stop at the line count.
	const row = { x: 0.1, y: 0.5, w: 0.8, h: 0.07, align: "left" as const };
	const fit = fitFontSize("Sync every finished clip with YouTube Shorts and TikTok", row, 1920, { maxLines: 2 });
	assert.ok(fit.lineCount <= 2);
	assert.ok(fit.lineCount * fit.fontSize * LINE_HEIGHT <= row.h * 1920 + 1e-6, "block fits the row");
	const roomy = fitFontSize("Short", { ...row, h: 0.3 }, 1920, { maxLines: 2 });
	assert.ok(roomy.fontSize > fit.fontSize);
});

test("a word is no wider than its box, whatever its letters", () => {
	// Each word's width as Inter 900 draws it, in multiples of the font size (measured in Chromium).
	const drawn = { Flowers: 3.99, WOW: 2.85, MMMM: 3.82, Keyword: 4.49, Downtown: 5.39, "42%": 2.39, "$1,000,000": 6.03, programming: 6.81 };
	const zone = { x: 0.1, y: 0.3, w: 0.8, h: 0.36 };
	for (const [word, ems] of Object.entries(drawn)) {
		const { fontSize, lineCount } = fitFontSize(word, zone, 1920, { maxLines: 1 });
		assert.ok(fontSize * ems <= 864, `${word} is ${Math.round(fontSize * ems)} px wide in a box of 864`);
		assert.ok(fontSize * ems >= 864 * 0.75 || fontSize === Math.round(1920 * 0.36 * 0.55), `${word} is not needlessly small: ${fontSize}`);
		assert.equal(lineCount, 1);
	}
	const { fontSize } = fitFontSize("花が咲く季節になりました", zone, 1920, { maxLines: 1 });
	assert.ok(fontSize * 12 <= 864, "twelve square letters on one line");
});

test("lines a text is written in count as lines", () => {
	const zone = { x: 0.1, y: 0.3, w: 0.8, h: 0.2 };
	const four = fitFontSize("One\nTwo\nThree\nFour", zone, 1920, { maxLines: 3 });
	assert.equal(four.lineCount, 4);
	assert.ok(four.fontSize > 18, "more written lines than asked for is not a reason to go to the smallest size");
	assert.ok(4 * four.fontSize * LINE_HEIGHT <= 0.2 * 1920);
});

test("a slide's text is sized for the canvas its video has", () => {
	for (const [ratio, width, height] of [["1:1", 1080, 1080], ["4:5", 1080, 1350], ["16:9", 1920, 1080], ["9:16", 1080, 1920]] as const) {
		const title = compileScene({ kind: "title", values: { TITLE: "Congratulations everyone" } }, ratio).clips.find((c) => c.slotKey === "TITLE");
		assert.ok(title?.fontSize, ratio);
		const { fontSize } = fitFontSize("Congratulations everyone", title.zone, height, { maxLines: 3, canvasWidth: width });
		assert.equal(title.fontSize, fontSize, ratio);
	}
});

test("the end card carries the brand tagline and website", async () => {
	const { fillEndCard } = await import("../lib/template/components/compose");
	const scenes: Array<{ kind: string; values: Record<string, string> }> = [
		{ kind: "title_bullets", values: { TITLE: "A", BODY: "b" } },
		{ kind: "cta", values: { TITLE: "Thanks", CTA: "Try Action Editor" } },
		{ kind: "cta", values: { TITLE: "Thanks", BODY: "Visit actioneditor.com today", CTA: "Go" } },
	];
	fillEndCard(scenes, { tagline: "Make the video", website: "https://actioneditor.com/" });
	assert.equal(scenes[0].values.BODY, "b");
	assert.equal(scenes[1].values.BODY, "Make the video\nactioneditor.com");
	assert.equal(scenes[2].values.BODY, "Visit actioneditor.com today");
	fillEndCard(scenes, null);
	assert.equal(scenes[1].values.BODY, "Make the video\nactioneditor.com");
});

// ── The edit the editor reads: lane order, zone placement, pinned text ──────

test("compiledToEdit lists text lanes in front, pictures behind, backdrops last", () => {
	const scene = compileScene(
		{
			kind: "split_media_start",
			values: {
				TITLE: "Unlock Idle Content Revenue",
				MEDIA: "https://example.com/pic.jpg",
				BODY: "- One\n- Two",
			},
			backdrop: { src: "https://example.com/back.jpg", dim: 0.6 },
		},
		"9:16",
	);
	const edit = compiledToEdit([scene], "9:16") as {
		timeline: { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
	};
	const kinds = edit.timeline.tracks.map((t) => {
		const clip = t.clips[0] as { asset: { type: string }; opacity?: number };
		return clip.opacity != null && clip.opacity < 1 ? "backdrop" : clip.asset.type;
	});
	const firstMedia = kinds.indexOf("image");
	const lastText = kinds.lastIndexOf("text");
	assert.ok(lastText < firstMedia, `text lanes come first: ${kinds.join(",")}`);
	assert.equal(kinds[kinds.length - 1], "backdrop", "the dimmed backdrop is the last lane");
});

test("compiledToEdit places a zone at the top with a positive offset and fits pictures by their zone", () => {
	const scene = compileScene(
		{
			kind: "split_media_end",
			values: {
				TITLE: "A title at the top",
				MEDIA: "https://example.com/pic.jpg",
			},
		},
		"9:16",
	);
	const edit = compiledToEdit([scene], "9:16") as {
		timeline: { tracks: Array<{ clips: Array<Record<string, unknown>> }> };
	};
	const clips = edit.timeline.tracks.flatMap((t) => t.clips);
	const title = clips.find((c) => (c.asset as { type: string }).type === "text") as {
		offset: { x: number; y: number };
		openreelLayout?: string;
		asset: { width: number };
	};
	// The title zone sits in the top of a portrait frame: ShotStack's positive
	// offset.y moves up, so the offset is positive, not mirrored to the bottom.
	assert.ok(title.offset.y > 0.2, `title offset.y ${title.offset.y} should be well above center`);
	assert.equal(title.openreelLayout, "zone", "composer-placed text is pinned against reflow");
	// The text box is the zone's width in canvas pixels (0.84 × 1080).
	assert.equal(title.asset.width, Math.round(0.84 * 1080));
	const picture = clips.find((c) => (c.asset as { type: string }).type === "image") as {
		scale: number;
		offset?: unknown;
		openreelZone: { x: number; y: number; w: number; h: number };
	};
	assert.equal(picture.scale, 1, "a zoned picture carries no scale of its own");
	assert.equal(picture.offset, undefined, "a zoned picture carries no offset of its own");
	assert.ok(picture.openreelZone.y >= 0.4, "the picture zone is the lower half of the frame");
	assert.ok(picture.openreelZone.w > 0.8);
});

test("the converter reads a picture's zone into fitBox and pins composer-placed text", async () => {
	const { shotstackToOpenReel } = await import("../lib/template/converter");
	const scene = compileScene(
		{
			kind: "split_media_end",
			values: { TITLE: "Pinned", MEDIA: "https://example.com/pic.jpg" },
		},
		"9:16",
	);
	const edit = compiledToEdit([scene], "9:16");
	const project = shotstackToOpenReel(edit as never, { projectName: "zone" }) as unknown as {
		timeline: { tracks: Array<{ type: string; clips: Array<{ transform: { fitBox?: unknown; fitMode?: string } }> }> };
		_shotstack?: { textClipData?: Record<string, { pinned?: boolean; maxWidth?: number }> };
	};
	const media = project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.transform?.fitBox);
	assert.ok(media, "the picture clip carries its zone as fitBox");
	assert.equal(media?.transform.fitMode, "cover");
	const pinned = Object.values(project._shotstack?.textClipData ?? {});
	assert.ok(pinned.length > 0 && pinned.every((t) => t.pinned === true), "text clips are pinned");
});

test("fitBoxPlacement covers or contains the box by the source aspect", async () => {
	const { fitBoxPlacement } = await import("../packages/actioneditor-core/src/video/fit-box");
	const canvas = { width: 1080, height: 1920 };
	const square = { width: 1024, height: 1024 };
	const full = fitBoxPlacement({ x: 0, y: 0, w: 1, h: 1 }, "cover", square, canvas);
	assert.equal(full.drawH, 1920, "cover scales a square up to the frame's height");
	assert.equal(full.drawW, 1920);
	const top = fitBoxPlacement({ x: 0.08, y: 0.08, w: 0.84, h: 0.4 }, "cover", square, canvas);
	assert.equal(Math.round(top.box.w), 907);
	assert.equal(Math.round(top.box.h), 768);
	assert.equal(Math.round(top.drawW), 907, "cover fills the wider side of the box");
	const inside = fitBoxPlacement({ x: 0.08, y: 0.08, w: 0.84, h: 0.4 }, "contain", square, canvas);
	assert.equal(Math.round(inside.drawH), 768, "contain fits the whole picture inside the box");
});
