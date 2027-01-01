/**
 * Save and reopen, end to end: titles, SVGs and shapes (which live in the Title
 * and Graphics engines, not on the timeline), a masked video clip and a
 * transition between two images.
 *
 * A session is built in the real engines, saved the way both saves do it, sent
 * through JSON (what the row's JSONB does), and opened by both loads:
 *
 *   - save: the record builders over the engine clips (`textClipSidebandRecord`,
 *     `syncShapeClipsIntoSideband`, `syncSvgClipsIntoSideband`), the extension
 *     blob from the engines, then `openReelToShotstack`. `saveProject` in the
 *     editor host (Save and autosave) and `saveProjectAsTemplate`
 *     (editor_save_template, a park save, a pipeline save) both run exactly
 *     these; the source checks at the end hold them to it.
 *   - an agent's open, an idle wake, the "load newer version" banner and every
 *     render: `shotstackToOpenReel` then `reconstructTemplateGraphics`
 *     (lib/ai-director/load-template-into-store.ts);
 *   - a person opening the editor: `shotstackToOpenReel` then
 *     `engineClipsFromSideband`, as the host calls it.
 *
 * Before this, a title came back without its animation, letter spacing, stroke
 * or keyframes, text could come back below the frame (y 1.84, 2.35), and an SVG
 * came back moved or at its viewBox size; an SVG added in the editor was not
 * saved at all.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { engineClipsFromSideband, readTemplateExtensions } from "../lib/editor/engine-clips-from-sideband";
import { readExtensionsFromProject, syncExtensionsIntoProject } from "../lib/editor/ext-sync";
import { type MaskExt, OPENREEL_EXT_MERGE_KEY } from "../lib/editor/extensions";
import { reconstructTemplateGraphics } from "../lib/editor/reconstruct-template-graphics";
import { syncShapeClipsIntoSideband } from "../lib/editor/sideband/shape-clip";
import { syncSvgClipsIntoSideband } from "../lib/editor/sideband/svg-clip";
import { openReelToShotstack, type ShotstackEdit, shotstackToOpenReel } from "../lib/template/converter";
import { shotstackTextAnimation, textClipSidebandRecord } from "../lib/editor/sideband/text-clip";
import { GraphicsEngine } from "../packages/actioneditor-core/src/graphics/graphics-engine";
import { TitleEngine } from "../packages/actioneditor-core/src/text/title-engine";
import { withShapeSideband } from "../packages/actioneditor-editor/stores/graphics-sideband";
import { readSource } from "./helpers/read-source";

// biome-ignore lint/suspicious/noExplicitAny: test fixtures reach into loose project shapes.
type Json = Record<string, any>;

const W = 1080;
const H = 1920;
const SVG_WIDE = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60"><rect width="120" height="60" fill="#e33"/></svg>';
const SVG_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#3af"/></svg>';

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

/** Plain JSON: what a save can hold. Fields set to undefined drop out. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

interface Session {
	project: Json;
	title: TitleEngine;
	graphics: GraphicsEngine;
	masks: MaskExt[];
}

/** A loaded project handed to the engines, as `loadProject` does. */
function intoEngines(project: Json, masks: MaskExt[]): Session {
	const title = new TitleEngine();
	title.loadTextClips((project.textClips ?? []) as never);
	const graphics = new GraphicsEngine();
	graphics.loadSVGClips((project.svgClips ?? []) as never);
	graphics.loadShapeClips((project.shapeClips ?? []) as never);
	return { project, title, graphics, masks: [...masks] };
}

/** What both saves do, in their order, then the row's JSON. */
async function save(s: Session): Promise<ShotstackEdit> {
	const shot = (s.project._shotstack ??= {}) as Json;
	const textClipData = { ...(shot.textClipData ?? {}) };
	for (const tc of s.title.getAllTextClips()) {
		textClipData[tc.id] = textClipSidebandRecord(tc, textClipData[tc.id], s.project.settings);
	}
	const shapeClipData = { ...(shot.shapeClipData ?? {}) };
	syncShapeClipsIntoSideband(shapeClipData, s.graphics.getAllShapeClips(), s.project.settings);
	const svgClipData = { ...(shot.svgClipData ?? {}) };
	syncSvgClipsIntoSideband(svgClipData, s.graphics.getAllSVGClips(), s.project.settings);
	Object.assign(shot, { textClipData, shapeClipData, svgClipData });
	// The agent's save step itself; the editor's writes the same blob, and writes
	// it even when it is empty.
	syncExtensionsIntoProject(s.project as never, {
		titleEngine: s.title as never,
		graphicsEngine: s.graphics as never,
		maskEngine: { getAllMasks: () => s.masks } as never,
	});
	return plain(await quiet(() => openReelToShotstack(s.project as never)));
}

/** editor_open, an idle wake, a render. */
async function openAsAgent(edit: ShotstackEdit): Promise<Session> {
	const project = (await quiet(() =>
		reconstructTemplateGraphics(shotstackToOpenReel(plain(edit)) as never),
	)) as unknown as Json;
	return intoEngines(project, project.masks ?? []);
}

/** A person opening the editor: the host's load, without the page around it. */
async function openInEditor(edit: ShotstackEdit): Promise<Session> {
	const project = (await quiet(() => shotstackToOpenReel(plain(edit)))) as unknown as Json;
	const { svgClips, shapeClips, textClips } = await quiet(() =>
		engineClipsFromSideband(project as never, { fetchSvgText: async () => null }),
	);
	Object.assign(project, { svgClips, shapeClips, textClips });
	const ext = readTemplateExtensions(project as never);
	return intoEngines(project, ext?.masks ?? []);
}

/**
 * The editor's own store with a saved template opened into it, as the editor
 * and editor_open hand a loaded project to `loadProject`. `session()` is the
 * store's live state in the shape `save` takes.
 */
async function openInStore(edit: ShotstackEdit) {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { useEngineStore } = await import("../packages/actioneditor-editor/stores/engine-store");
	const project = (await quiet(() =>
		reconstructTemplateGraphics(shotstackToOpenReel(plain(edit)) as never),
	)) as unknown as Json;
	for (const key of ["textClips", "svgClips", "shapeClips"]) project[key] ??= [];
	const masks = (project.masks ?? []) as MaskExt[];
	await quiet(() => useProjectStore.getState().loadProject(project as never));
	const store = useProjectStore;
	return {
		store,
		session: (): Session => ({
			project: store.getState().project as unknown as Json,
			title: useEngineStore.getState().getTitleEngine() as unknown as TitleEngine,
			graphics: useEngineStore.getState().getGraphicsEngine() as unknown as GraphicsEngine,
			masks: [...masks],
		}),
		undo: () => quiet(() => store.getState().undo()),
		redo: () => quiet(() => store.getState().redo()),
	};
}

const clipsOf = (edit: ShotstackEdit) => edit.timeline.tracks.flatMap((t) => t.clips as unknown as Json[]);

/** The saved `__OPENREEL_EXT__` blob, parsed. */
function blobOf(edit: ShotstackEdit): Json | undefined {
	const entry = ((edit as unknown as Json).merge as Json[] | undefined)?.find((m) => m.find === OPENREEL_EXT_MERGE_KEY);
	return entry ? JSON.parse(entry.replace) : undefined;
}

/** A saved file with its blob parsed, so two saves compare by what they hold, not by key order. */
function comparable(edit: ShotstackEdit): Json {
	const out = plain(edit) as unknown as Json;
	out.merge = ((out.merge ?? []) as Json[]).map((m) =>
		m.find === OPENREEL_EXT_MERGE_KEY ? { find: m.find, replace: JSON.parse(m.replace) } : m,
	);
	return out;
}

/** A template as ShotStack authors and the old editor wrote them: no ids, no markers. */
function authoredEdit(): ShotstackEdit {
	return {
		timeline: {
			tracks: [
				{
					clips: [
						{
							asset: {
								type: "text",
								text: "Imported title",
								width: 800,
								font: { family: "Inter", size: 56, color: "#ffffff" },
								align: { horizontal: "center", vertical: "center" },
								animation: { preset: "typewriter", duration: 1.5 },
							},
							start: 0,
							length: 6,
							position: "top",
							offset: { x: 0, y: -0.12 },
							transform: { rotate: { angle: 8 } },
						},
					],
				},
				{
					clips: [
						// Against the left edge, as ShotStack places it: its own left side there.
						{
							asset: { type: "svg", src: SVG_WIDE },
							start: 0,
							length: 6,
							position: "left",
							offset: { x: 0.05, y: 0.1 },
							width: 324,
							height: 162,
						},
					],
				},
				{ clips: [{ asset: { type: "video", src: "https://example.com/a.mp4" }, start: 0, length: 6 }] },
				{
					clips: [
						{ asset: { type: "image", src: "https://example.com/a.png" }, start: 0, length: 3 },
						{ asset: { type: "image", src: "https://example.com/b.png" }, start: 3, length: 3 },
					],
				},
			],
		},
		output: { format: "mp4", size: { width: W, height: H } },
	} as unknown as ShotstackEdit;
}

const kf = (id: string, time: number, property: string, value: number, easing = "linear") => ({
	id,
	time,
	property,
	value,
	easing,
});

/**
 * The session: the authored template opened, then edited the way the editor
 * and the agent tools edit it. Returns the ids it made.
 */
async function editedSession() {
	const s = await openAsAgent(authoredEdit());
	const tracks = s.project.timeline.tracks as Json[];
	const textTrack = tracks.find((t) => t.type === "text");
	assert.ok(textTrack, "the authored title has a text track");
	const [importedTitle] = s.title.getAllTextClips();
	const [importedSvg] = s.graphics.getAllSVGClips();
	const graphicsTrackId = importedSvg.trackId;

	// A title made in the editor: letter spacing, stroke, shadow, an animation
	// preset, and opacity and position keyframes.
	const headline = s.title.createTextClip({
		trackId: textTrack.id,
		startTime: 0.5,
		duration: 4,
		text: "Spaced headline",
		style: {
			fontSize: 64,
			color: "#ffeeaa",
			letterSpacing: 6,
			strokeColor: "#000000",
			strokeWidth: 3,
			shadowColor: "rgba(0,0,0,0.5)",
			shadowBlur: 8,
			shadowOffsetX: 2,
			shadowOffsetY: 4,
			maxWidth: 700,
		},
		transform: { position: { x: 0.37, y: 0.42 } },
		animation: { preset: "fade", params: { fadeOpacity: { start: 0, end: 1 } }, inDuration: 0.6, outDuration: 0.4 },
	});
	s.title.updateTextClip(headline.id, {
		keyframes: [
			kf("o1", 0, "opacity", 0),
			kf("o2", 1, "opacity", 1, "ease-out"),
			kf("x1", 0, "position.x", 0.3),
			kf("x2", 2, "position.x", 0.37, "ease-in-out"),
		] as never,
	});

	// A left-aligned line with no box, near the left edge.
	const leftLine = s.title.createTextClip({
		trackId: textTrack.id,
		startTime: 1,
		duration: 3,
		text: "A left-aligned line",
		style: { textAlign: "left" },
		transform: { position: { x: 0.08, y: 0.86 } },
	});

	// Presets changed in the inspector (updateTextAnimation): the authored title's
	// typewriter becomes a fade, which a ShotStack text asset cannot play, and the
	// line gets a typewriter, which it can.
	s.title.updateTextClip(importedTitle.id, {
		animation: { preset: "fade", params: { fadeOpacity: { start: 0, end: 1 } }, inDuration: 0.8, outDuration: 0.3 },
	} as never);
	s.title.updateTextClip(leftLine.id, {
		animation: { preset: "typewriter", params: { easing: "linear" }, inDuration: 1.2, outDuration: 0 },
	} as never);

	// An SVG imported in the editor (SVGImporter): no side-band entry until a save
	// makes one. Moved, scaled, turned, faded, keyframed, with a draw-on entry.
	s.graphics.restoreSVGClip({
		id: "svg-from-editor",
		type: "svg",
		trackId: graphicsTrackId,
		startTime: 1,
		duration: 3,
		svgContent: SVG_ICON,
		viewBox: { minX: 0, minY: 0, width: 64, height: 64 },
		// Tinted in the SVG inspector, and fitted to its box's left edge.
		preserveAspectRatio: "xMinYMid",
		colorStyle: { colorMode: "tint", tintColor: "#ff8800", tintOpacity: 0.6 },
		entryAnimation: { type: "draw", duration: 2, easing: "linear" },
		exitAnimation: { type: "none", duration: 0.5, easing: "ease-in" },
		transform: {
			position: { x: 0.31, y: 0.67 },
			scale: { x: 2.7, y: 2.7 },
			rotation: 15,
			anchor: { x: 0.5, y: 0.5 },
			opacity: 0.85,
		},
		keyframes: [kf("s1", 0, "scale.x", 2), kf("s2", 1, "scale.x", 2.7, "ease-out")],
	} as never);

	// The imported, edge-anchored SVG dragged and enlarged.
	s.graphics.updateSVGClip(importedSvg.id, {
		transform: {
			...importedSvg.transform,
			position: { x: 0.62, y: 0.21 },
			scale: { x: importedSvg.transform.scale.x * 1.5, y: importedSvg.transform.scale.y * 1.5 },
		},
	} as never);

	// A shape drawn in the editor: the store writes its entry at creation.
	const shape = s.graphics.createShape(
		{
			shapeType: "rectangle",
			style: {
				fill: { type: "solid", color: "#22cc88", opacity: 1 },
				// Dashed in the shape inspector, and as wide on every side as a graphic's plate has it.
				stroke: { color: "#114433", width: 4, opacity: 1, dashArray: [8, 4], even: true },
				cornerRadius: 12,
			},
		} as never,
		graphicsTrackId,
		0,
		5,
	);
	s.project = withShapeSideband(s.project as never, shape) as unknown as Json;
	s.graphics.updateShapeClip(shape.id, {
		startTime: 0.75,
		transform: { position: { x: 0.7, y: 0.3 }, scale: { x: 2, y: 0.5 }, rotation: -10, opacity: 0.9 },
		keyframes: [kf("r1", 0, "rotation", -20), kf("r2", 1.5, "rotation", -10)] as never,
	});

	// A mask on the video clip.
	const video = tracks.find((t) => t.type === "video")?.clips[0];
	assert.ok(video, "the video clip");
	s.masks.push({
		id: "mask-1",
		clipId: video.id,
		type: "drawn",
		path: {
			points: [
				{ x: 0.1, y: 0.1 },
				{ x: 0.9, y: 0.15 },
				{ x: 0.85, y: 0.9 },
				{ x: 0.2, y: 0.8 },
			],
			closed: true,
		},
		feathering: 7,
		inverted: false,
		expansion: 0,
		opacity: 1,
		keyframes: [],
		revision: 1,
	} as MaskExt);

	// A crossfade between the two images.
	const images = tracks.find((t) => t.type === "image" && t.clips.length === 2);
	assert.ok(images, "the image track");
	images.transitions = [
		{
			id: "tr-1",
			clipAId: images.clips[0].id,
			clipBId: images.clips[1].id,
			type: "crossfade",
			duration: 1,
			params: {},
		},
	];

	return {
		s,
		ids: {
			importedTitle: importedTitle.id,
			headline: headline.id,
			leftLine: leftLine.id,
			importedSvg: importedSvg.id,
			editorSvg: "svg-from-editor",
			shape: shape.id,
			video: video.id as string,
			imageA: images.clips[0].id as string,
			imageB: images.clips[1].id as string,
		},
	};
}

const near = (a: number, b: number, what: string) =>
	assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);

/**
 * Deep equality, with numbers equal to 1e-9. A position goes through a few
 * additions on its way to the file and back (0.08 can come back as
 * 0.08000000000000002); the saved file itself is stable from the first save on,
 * which the stability test below checks exactly.
 */
function assertSame(actual: unknown, expected: unknown, what: string): void {
	const round = (v: unknown): unknown => {
		if (typeof v === "number") return Math.round(v * 1e9) / 1e9;
		if (Array.isArray(v)) return v.map(round);
		if (v && typeof v === "object") {
			return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, round(x)]));
		}
		return v;
	};
	assert.deepEqual(round(plain(actual)), round(plain(expected)), what);
}

/** What a save is meant to keep of a title: the whole clip. */
const titleProps = (c: Json) => plain(c);

/**
 * An SVG's: the whole clip, tint and fit included. An entry or exit of type
 * "none" comes back as no entry, which draws the same.
 */
function svgProps(c: Json) {
	const { entryAnimation, exitAnimation, ...rest } = plain(c);
	return {
		...rest,
		...(entryAnimation && entryAnimation.type !== "none" ? { entryAnimation } : {}),
		...(exitAnimation && exitAnimation.type !== "none" ? { exitAnimation } : {}),
	};
}

/** A shape's: the whole clip, its dashed stroke included. */
const shapeProps = (c: Json) => plain(c);

function transitionsOf(s: Session) {
	return (s.project.timeline.tracks as Json[]).flatMap((t) =>
		(t.transitions ?? []).map((x: Json) => ({
			clipAId: x.clipAId,
			clipBId: x.clipBId,
			type: x.type,
			duration: x.duration,
			params: x.params,
		})),
	);
}

test("every edited clip reopens as it was saved, in the editor and for an agent", async () => {
	const { s, ids } = await editedSession();
	const saved = await save(s);

	for (const open of [openAsAgent, openInEditor]) {
		const back = await open(saved);
		const where = open === openAsAgent ? "agent" : "editor";

		for (const id of [ids.importedTitle, ids.headline]) {
			assertSame(titleProps(back.title.getTextClip(id) as Json), titleProps(s.title.getTextClip(id) as Json), `${where}: title ${id}`);
		}
		const headline = back.title.getTextClip(ids.headline) as Json;
		assert.equal(headline.style.letterSpacing, 6, `${where}: letter spacing`);
		assert.equal(headline.animation?.preset, "fade", `${where}: animation`);
		assert.equal(headline.keyframes.length, 4, `${where}: keyframes`);
		assert.equal((back.title.getTextClip(ids.importedTitle) as Json).animation?.preset, "fade", `${where}: changed preset`);

		// The left-aligned line keeps its alignment and its left edge; it now has
		// the box the load would have made for it, which is what lets the file say so.
		const line = back.title.getTextClip(ids.leftLine) as Json;
		const lineBefore = s.title.getTextClip(ids.leftLine) as Json;
		assert.equal(line.style.textAlign, "left", `${where}: still left-aligned`);
		assertSame(line.transform, lineBefore.transform, `${where}: same place`);
		near(line.style.maxWidth, (1 - 0.08) * W, `${where}: wraps at the frame's right edge`);
		assertSame({ ...line.style, maxWidth: undefined }, { ...lineBefore.style, maxWidth: undefined }, `${where}: line style`);
		assertSame(line.animation, lineBefore.animation, `${where}: line animation`);

		for (const id of [ids.importedSvg, ids.editorSvg]) {
			assertSame(svgProps(back.graphics.getSVGClip(id) as Json), svgProps(s.graphics.getSVGClip(id) as Json), `${where}: SVG ${id}`);
		}
		const tinted = back.graphics.getSVGClip(ids.editorSvg) as Json;
		assert.deepEqual(tinted.colorStyle, { colorMode: "tint", tintColor: "#ff8800", tintOpacity: 0.6 }, `${where}: tint`);
		assert.equal(tinted.preserveAspectRatio, "xMinYMid", `${where}: fit`);
		assertSame(shapeProps(back.graphics.getShapeClip(ids.shape) as Json), shapeProps(s.graphics.getShapeClip(ids.shape) as Json), `${where}: shape`);
		assert.deepEqual((back.graphics.getShapeClip(ids.shape) as Json).style.stroke.dashArray, [8, 4], `${where}: dashes`);
		assert.equal((back.graphics.getShapeClip(ids.shape) as Json).style.stroke.even, true, `${where}: an even outline`);

		assert.deepEqual(back.masks, s.masks, `${where}: the mask`);
		const clipIds = (back.project.timeline.tracks as Json[]).flatMap((t) => t.clips.map((c: Json) => c.id));
		assert.ok(clipIds.includes(ids.video), `${where}: the masked clip keeps its id`);
		assert.deepEqual(transitionsOf(back), transitionsOf(s), `${where}: the crossfade`);
		assert.deepEqual(transitionsOf(back), [
			{ clipAId: ids.imageA, clipBId: ids.imageB, type: "crossfade", duration: 1, params: {} },
		]);
	}
});

test("the fill behind a clip reopens as it was chosen", async () => {
	const chosen: Json[] = [
		{ backgroundFill: "blur" },
		{ backgroundFill: "color", backgroundFillColor: "#20a060" },
		{ crop: { x: 0, y: 0, width: 1, height: 1 }, cropFillMode: "black" },
		{ crop: { x: 0.1, y: 0, width: 0.8, height: 1 }, cropFillMode: "blur" },
		{},
	];
	const clips = chosen.map((_, i) => ({ id: `clip-${i}`, asset: { type: "video", src: "https://cdn.test/a.mp4" }, start: i * 5, length: 5 }));
	const s = await openAsAgent({ timeline: { tracks: [{ clips }] }, output: { size: { width: W, height: H } } } as never);
	const fills = (of: Session) =>
		(of.project.timeline.tracks as Json[])
			.flatMap((t) => t.clips as Json[])
			.map(({ transform: { crop, cropFillMode, backgroundFill, backgroundFillColor } }) => plain({ crop, cropFillMode, backgroundFill, backgroundFillColor }));
	(s.project.timeline.tracks as Json[]).flatMap((t) => t.clips as Json[]).forEach((clip, i) => {
		clip.transform = { ...clip.transform, ...chosen[i] };
	});
	const back = await openAsAgent(await save(s));
	assert.deepEqual(fills(back), chosen);
	assert.deepEqual(fills(await openAsAgent(await save(back))), chosen, "and at the save after that");
});

test("both loads build the same clips", async () => {
	const { s } = await editedSession();
	const saved = await save(s);
	const agent = await openAsAgent(saved);
	const editor = await openInEditor(saved);
	assert.deepEqual(plain(editor.title.getAllTextClips()), plain(agent.title.getAllTextClips()));
	assert.deepEqual(plain(editor.graphics.getAllSVGClips()), plain(agent.graphics.getAllSVGClips()));
	assert.deepEqual(plain(editor.graphics.getAllShapeClips()), plain(agent.graphics.getAllShapeClips()));
	assert.deepEqual(editor.masks, agent.masks);
});

test("saving a reopened template changes nothing, from either load", async () => {
	const { s } = await editedSession();
	const first = await save(s);
	for (const open of [openAsAgent, openInEditor]) {
		const second = await save(await open(first));
		assert.deepEqual(second, first, open === openAsAgent ? "agent" : "editor");
		const third = await save(await open(second));
		assert.deepEqual(third, first);
	}
});

test("the saved file holds what the loads need", async () => {
	const { s, ids } = await editedSession();
	const saved = await save(s);
	const clips = saved.timeline.tracks.flatMap((t) => t.clips as unknown as Json[]);
	const byId = new Map(clips.map((c) => [c.id as string, c]));
	assert.equal(byId.size, clips.length, "every clip once, each with its own id");
	const count = (type: string) => clips.filter((c) => (c.asset as Json).type === type).length;
	assert.deepEqual(
		{ text: count("text"), svg: count("svg"), shape: count("shape"), video: count("video"), image: count("image") },
		{ text: 3, svg: 2, shape: 1, video: 1, image: 2 },
	);

	// The SVG made in the editor is in the file, at its size on screen.
	const editorSvg = byId.get(ids.editorSvg);
	assert.ok(editorSvg, "the editor's SVG is saved");
	near(editorSvg.width, 64 * 2.7, "drawn width");
	near(editorSvg.height, 64 * 2.7, "drawn height");
	assert.deepEqual(editorSvg.transform, { rotate: { angle: 15 } });

	// The authored SVG keeps its anchor; only its offset and size changed.
	const authored = byId.get(ids.importedSvg);
	assert.ok(authored);
	assert.equal(authored.position, "left");
	near(authored.width, 324 * 1.5, "enlarged width");
	near(authored.height, 162 * 1.5, "enlarged height");

	// Text positions are inside the frame (-0.5..0.5 from the centre).
	for (const clip of clips.filter((c) => (c.asset as Json).type === "text")) {
		const st = (s.project._shotstack.textClipData as Json)[clip.id as string];
		assert.ok(Math.abs(st.position.y) <= 0.5 && Math.abs(st.position.x) <= 0.5, `${clip.id} saved inside the frame`);
	}

	// A ShotStack render plays what OpenReel plays where a text asset can: the
	// line's typewriter, at its speed. The authored title, now a fade, keeps no
	// typewriter; ShotStack has no fade for a text asset, so it shows none.
	const assetOf = (id: string) => byId.get(id)?.asset as Json;
	assert.deepEqual(
		{ preset: assetOf(ids.leftLine).animation?.preset, duration: assetOf(ids.leftLine).animation?.duration },
		{ preset: "typewriter", duration: 1.2 },
	);
	assert.equal(assetOf(ids.importedTitle).animation, undefined, "no typewriter left on the faded title");
	assert.equal(assetOf(ids.headline).animation, undefined, "the editor's fade has no ShotStack preset");
});

test("a template saved before this change opens as it did", async () => {
	// Hand-built in the old writer's shape (git diff of lib/template/converter.ts):
	// no ids or markers; an SVG added by editor_add_svg at x 0.2, y 0.8 with
	// width/height the viewBox size (the old writer spread `originalClip`) and the
	// anchor `xyToPosition` picked; an edge-anchored authored SVG; a centred title
	// with no box; a left-aligned line saved without a box.
	const old = {
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "title", text: "Centred and widthless" }, start: 0, length: 5, position: "bottom", offset: { x: 0.1, y: 0.15 } },
						{
							asset: { type: "text", text: "Left, no box", font: { family: "Inter", size: 48, color: "#ffffff" }, align: { horizontal: "left", vertical: "center" } },
							start: 6,
							length: 5,
							position: "left",
							offset: { x: 0.08, y: -0.3 },
						},
					],
				},
				{
					clips: [
						{ asset: { type: "svg", src: SVG_WIDE }, start: 0, length: 5, position: "bottom", offset: { x: -0.3, y: 0.2 }, width: 120, height: 60 },
						{ asset: { type: "svg", src: SVG_WIDE }, start: 0, length: 5, position: "left", offset: { x: 0.05, y: 0.1 }, width: 324, height: 162, transform: { rotate: { angle: 12 } } },
					],
				},
			],
		},
		output: { format: "mp4", size: { width: W, height: H } },
	} as unknown as ShotstackEdit;

	for (const open of [openAsAgent, openInEditor]) {
		const where = open === openAsAgent ? "agent" : "editor";
		const s = await open(old);
		const [mcpSvg, edgeSvg] = s.graphics.getAllSVGClips() as Json[];
		// The editor_add_svg one: at its viewBox size, as before (its intended size
		// is not in the file), its bottom edge where `bottom` + offset puts it.
		assert.deepEqual(mcpSvg.transform.scale, { x: 1, y: 1 }, `${where}: viewBox size`);
		near(mcpSvg.transform.position.x, 0.2, `${where}: x`);
		near(mcpSvg.transform.position.y, 0.5 - 0.2 + 0.5 - 30 / H, `${where}: y`);
		// The authored one: its left side 0.05 in from the frame's.
		near(edgeSvg.transform.scale.x, 324 / 120, `${where}: drawn 324 wide`);
		near(edgeSvg.transform.position.x, 0.05 + 162 / W, `${where}: edge-flush x`);
		near(edgeSvg.transform.position.y, 0.4, `${where}: y`);
		// Rotation: the agent load always read it; the editor's read 0 until now.
		assert.equal(edgeSvg.transform.rotation, 12, `${where}: rotation`);

		const [centred, leftLine] = s.title.getAllTextClips() as Json[];
		assert.equal(centred.style.textAlign, "center");
		near(centred.transform.position.x, 0.6, `${where}: centred x`);
		near(centred.transform.position.y, 0.85, `${where}: centred y`);
		// A left-aligned line saved without a box reads centred on its x, as it did.
		assert.equal(leftLine.style.textAlign, "center", `${where}: as before`);
		near(leftLine.transform.position.x, 0.08, `${where}: on its x`);

		// Its first save leaves the widthless title widthless and the old SVG where
		// it was: same anchor, offset and size as the file had.
		const saved = await save(s);
		const clips = saved.timeline.tracks.flatMap((t) => t.clips as unknown as Json[]);
		const title = clips.find((c) => (c.asset as Json).text === "Centred and widthless") as Json;
		assert.equal((title.asset as Json).width, undefined, `${where}: no box written`);
		assert.equal(title.width, undefined);
		assert.equal(title.position, "bottom");
		near(title.offset.x, 0.1, `${where}: title offset x`);
		near(title.offset.y, 0.15, `${where}: title offset y`);
		const [svgA, svgB] = clips.filter((c) => (c.asset as Json).type === "svg");
		assert.equal(svgA.position, "bottom");
		near(svgA.offset.x, -0.3, `${where}: svg offset x`);
		near(svgA.offset.y, 0.2, `${where}: svg offset y`);
		assert.deepEqual([svgA.width, svgA.height], [120, 60]);
		assert.equal(svgB.position, "left");
		near(svgB.offset.x, 0.05, `${where}: edge svg offset x`);
		near(svgB.offset.y, 0.1, `${where}: edge svg offset y`);
		assert.deepEqual([svgB.width, svgB.height], [324, 162]);
		assert.deepEqual(svgB.transform, { rotate: { angle: 12 } });
	}
});

test("two titles typed by hand stay where they were saved; merge text is still kept apart", async () => {
	const overlapping = (text2: string): ShotstackEdit =>
		({
			timeline: {
				tracks: [
					{
						clips: [
							{ asset: { type: "title", text: "LINE ONE\nLINE TWO" }, start: 0, length: 5, position: "center" },
							{ asset: { type: "title", text: text2 }, start: 0, length: 5, position: "center", offset: { x: 0, y: -0.02 } },
						],
					},
				],
			},
			merge: [{ find: "HEADLINE", replace: "A MUCH LONGER\nHEADLINE\nTHAN PLANNED" }],
			output: { format: "mp4", size: { width: W, height: H } },
		}) as unknown as ShotstackEdit;

	for (const open of [openAsAgent, openInEditor]) {
		const typed = (await open(overlapping("SECOND BLOCK\nTWO LINES"))).title.getAllTextClips();
		assert.deepEqual(
			typed.map((c) => c.transform.position.y),
			[0.5, 0.52],
			"text the author placed opens where it was saved",
		);
		const bound = (await open(overlapping("{{ HEADLINE }}"))).title.getAllTextClips();
		assert.ok(bound[1].transform.position.y > 0.52, "a merge field that grew is pushed clear");
	}
});

test("a title, an SVG or a shape deleted in the editor is gone after a save and reopen", async () => {
	const { s, ids } = await editedSession();
	const app = await openInStore(await save(s));
	const { deleteEngineClip } = await import("../packages/actioneditor-editor/services/engine-clip-delete");

	// The clip menu and the timeline's delete button call the store's delete for
	// the kind; the Delete key and the director's slide removal go through
	// deleteEngineClip, which calls the same.
	assert.ok(app.store.getState().deleteTextClip(ids.headline));
	assert.ok(app.store.getState().deleteSVGClip(ids.editorSvg));
	assert.ok(deleteEngineClip(ids.shape));
	assert.equal(deleteEngineClip(ids.video), false, "a clip on a track is left to removeClip");

	// The records and the blob entries went with them.
	const shot = (app.store.getState().project as unknown as Json)._shotstack as Json;
	assert.equal(ids.headline in shot.textClipData, false);
	assert.equal(ids.editorSvg in shot.svgClipData, false);
	assert.equal(ids.shape in shot.shapeClipData, false);
	const blob = JSON.parse((shot.merge as Json[]).find((m) => m.find === OPENREEL_EXT_MERGE_KEY)?.replace) as Json;
	for (const bucket of ["clips", "textAnimations", "emphasisAnimations", "svgAnimations"]) {
		for (const id of [ids.headline, ids.editorSvg, ids.shape]) {
			assert.equal(id in (blob[bucket] ?? {}), false, `${bucket} still names ${id}`);
		}
	}

	const saved = await save(app.session());
	const savedIds = clipsOf(saved).map((c) => c.id);
	for (const id of [ids.headline, ids.editorSvg, ids.shape]) assert.ok(!savedIds.includes(id), `${id} is not saved`);
	for (const open of [openAsAgent, openInEditor]) {
		const where = open === openAsAgent ? "agent" : "editor";
		const back = await open(saved);
		assert.equal(back.title.getTextClip(ids.headline), undefined, `${where}: title`);
		assert.equal(back.graphics.getSVGClip(ids.editorSvg), undefined, `${where}: SVG`);
		assert.equal(back.graphics.getShapeClip(ids.shape), undefined, `${where}: shape`);
		assert.ok(back.title.getTextClip(ids.importedTitle) && back.title.getTextClip(ids.leftLine), `${where}: the other titles`);
		assert.ok(back.graphics.getSVGClip(ids.importedSvg), `${where}: the other SVG`);
	}
});

test("undo brings a deleted clip back as it was saved, and redo deletes it again", async () => {
	const { s, ids } = await editedSession();
	const app = await openInStore(await save(s));
	const before = await save(app.session());
	const reference = await openInEditor(before);

	app.store.getState().deleteTextClip(ids.headline);
	app.store.getState().deleteSVGClip(ids.editorSvg);
	app.store.getState().deleteShapeClip(ids.shape);
	for (let i = 0; i < 3; i++) assert.equal((await app.undo()).success, true, `undo ${i + 1}`);

	// The same file as before the deletes, clip order included.
	const after = await save(app.session());
	assert.deepEqual(comparable(after), comparable(before));
	for (const open of [openAsAgent, openInEditor]) {
		const where = open === openAsAgent ? "agent" : "editor";
		const back = await open(after);
		assertSame(titleProps(back.title.getTextClip(ids.headline) as Json), titleProps(reference.title.getTextClip(ids.headline) as Json), `${where}: title`);
		assertSame(svgProps(back.graphics.getSVGClip(ids.editorSvg) as Json), svgProps(reference.graphics.getSVGClip(ids.editorSvg) as Json), `${where}: SVG`);
		assertSame(shapeProps(back.graphics.getShapeClip(ids.shape) as Json), shapeProps(reference.graphics.getShapeClip(ids.shape) as Json), `${where}: shape`);
	}

	for (let i = 0; i < 3; i++) assert.equal((await app.redo()).success, true, `redo ${i + 1}`);
	const again = await save(app.session());
	const againIds = clipsOf(again).map((c) => c.id);
	for (const id of [ids.headline, ids.editorSvg, ids.shape]) assert.ok(!againIds.includes(id), `${id} deleted again`);
	const back = await openInEditor(again);
	assert.equal(back.title.getTextClip(ids.headline), undefined);
});

test("ripple delete, a track delete and undoing a create take the saved clip too", async () => {
	const twoTitles = {
		timeline: {
			tracks: [
				{
					clips: [
						{ asset: { type: "text", text: "First", font: { size: 48 } }, start: 0, length: 2 },
						{ asset: { type: "text", text: "Second", font: { size: 48 } }, start: 3, length: 2 },
					],
				},
				{ clips: [{ asset: { type: "svg", src: SVG_ICON }, start: 0, length: 5, width: 128, height: 128 }] },
			],
		},
		output: { format: "mp4", size: { width: W, height: H } },
	} as unknown as ShotstackEdit;
	const texts = (edit: ShotstackEdit) =>
		clipsOf(edit)
			.filter((c) => (c.asset as Json).type === "text")
			.map((c) => (c.asset as Json).text);

	// Ripple delete on every track (rippleDeleteRange): it deletes through the
	// store's deletes, so it needs nothing of its own.
	let app = await openInStore(await save(await openAsAgent(twoTitles)));
	const ripple = await quiet(() => app.store.getState().rippleDeleteRange(2.5, 5.5));
	assert.equal(ripple.success, true);
	assert.deepEqual(texts(await save(app.session())), ["First"]);
	await app.undo();
	assert.deepEqual(texts(await save(app.session())), ["First", "Second"]);

	// A text track deleted: its titles are not written, and undo writes them again.
	app = await openInStore(await save(await openAsAgent(twoTitles)));
	const textTrack = app.store.getState().project.timeline.tracks.find((t) => t.type === "text");
	assert.ok(textTrack);
	assert.equal((await quiet(() => app.store.getState().removeTrack(textTrack.id))).success, true);
	assert.deepEqual(texts(await save(app.session())), []);
	// The titles went with the row (they were left in the engine on a row that
	// no longer existed), and one undo brings back the row, once, with both.
	const titleCount = () => (app.session().title as unknown as { getAllTextClips(): unknown[] }).getAllTextClips().length;
	const textRows = () => app.store.getState().project.timeline.tracks.filter((t) => t.type === "text").length;
	assert.equal(titleCount(), 0, "no title is left behind in the engine");
	await app.undo();
	assert.deepEqual(texts(await save(app.session())), ["First", "Second"]);
	assert.equal(textRows(), 1, "the row is back once");
	assert.equal(titleCount(), 2);
	await app.redo();
	assert.deepEqual(texts(await save(app.session())), []);
	assert.equal(textRows(), 0);
	assert.equal(titleCount(), 0);
	await app.undo();
	assert.deepEqual(texts(await save(app.session())), ["First", "Second"]);
	assert.equal(textRows(), 1);

	// A shape drawn, then undone: its record (made when it was drawn) goes too;
	// redo brings it back.
	app = await openInStore(await save(await openAsAgent(twoTitles)));
	const graphicsTrack = app.store.getState().project.timeline.tracks.find((t) => t.type === "graphics");
	assert.ok(graphicsTrack);
	const drawn = app.store.getState().createShapeClip(graphicsTrack.id, 1, "rectangle", 2);
	assert.ok(drawn);
	const shapes = async () => clipsOf(await save(app.session())).filter((c) => (c.asset as Json).type === "shape").map((c) => c.id);
	assert.deepEqual(await shapes(), [drawn.id]);
	await app.undo();
	assert.deepEqual(await shapes(), []);
	await app.redo();
	assert.deepEqual(await shapes(), [drawn.id]);
});

test("a taken record goes back where it stood, on the track the clip came back on", async () => {
	const { putEngineClipSideband, takeEngineClipSideband } = await import("../packages/actioneditor-editor/stores/engine-clip-sideband");
	const blob = { v: 1, clips: { b: { letterSpacing: 4 }, c: { letterSpacing: 2 } }, textAnimations: { b: { preset: "fade" } } };
	const project = {
		_shotstack: {
			textClipData: { a: { trackId: "t1" }, b: { trackId: "t1" }, c: { trackId: "t1" } },
			merge: [{ find: "OTHER", replace: "x" }, { find: OPENREEL_EXT_MERGE_KEY, replace: JSON.stringify(blob) }],
		},
	};
	const { project: without, taken } = takeEngineClipSideband(project, "b");
	assert.deepEqual(Object.keys(without._shotstack.textClipData), ["a", "c"]);
	assert.deepEqual(JSON.parse(without._shotstack.merge[1].replace), { v: 1, clips: { c: { letterSpacing: 2 } }, textAnimations: {} });
	assert.deepEqual(project._shotstack.textClipData, { a: { trackId: "t1" }, b: { trackId: "t1" }, c: { trackId: "t1" } }, "the old project is untouched");

	const back = putEngineClipSideband(without, "b", taken);
	assert.deepEqual(Object.keys(back._shotstack.textClipData), ["a", "b", "c"]);
	assert.deepEqual(JSON.parse(back._shotstack.merge[1].replace), blob);
	const moved = putEngineClipSideband(without, "b", taken, { trackId: "t9" });
	assert.equal((moved._shotstack.textClipData as Json).b.trackId, "t9");
	assert.equal(takeEngineClipSideband(project, "nobody").taken, undefined);
});

test("an agent save that removes the only animation saves it removed; without the live engines the blob stays", async () => {
	const oneTitle = {
		timeline: { tracks: [{ clips: [{ asset: { type: "text", text: "Only title", font: { size: 48 } }, start: 0, length: 4 }] }] },
		output: { format: "mp4", size: { width: W, height: H } },
	} as unknown as ShotstackEdit;
	const s = await openAsAgent(oneTitle);
	const [title] = s.title.getAllTextClips();
	s.title.updateTextClip(title.id, { animation: { preset: "fade", params: {}, inDuration: 0.5, outDuration: 0.5 } } as never);
	const animated = await save(s);
	const reopened = await openAsAgent(animated);
	assert.equal(reopened.title.getTextClip(title.id)?.animation?.preset, "fade");

	reopened.title.updateTextClip(title.id, { animation: { preset: "none", params: {}, inDuration: 0, outDuration: 0 } } as never);
	const removed = await save(reopened);
	assert.deepEqual(blobOf(removed), { v: 1 }, "the blob is written, empty");
	for (const open of [openAsAgent, openInEditor]) {
		const animation = (await open(removed)).title.getTextClip(title.id)?.animation;
		assert.ok(!animation || animation.preset === "none", `${open === openAsAgent ? "agent" : "editor"}: no animation`);
	}

	// With no engine, or the Title engine alone, nothing knows better than the
	// blob, so an empty build leaves it as it was.
	const project = (await quiet(() => shotstackToOpenReel(plain(animated)))) as unknown as Json;
	const kept = JSON.stringify(readExtensionsFromProject(project as never));
	syncExtensionsIntoProject(project as never, {});
	syncExtensionsIntoProject(project as never, { titleEngine: new TitleEngine() as never });
	assert.equal(JSON.stringify(readExtensionsFromProject(project as never)), kept);
	assert.ok(kept.includes('"fade"'));
});

test("the ShotStack asset keeps an authored preset, takes one it can play and drops one it cannot", async () => {
	const s = await openAsAgent(authoredEdit());
	const [title] = s.title.getAllTextClips();
	const assetAnimation = async () => {
		const animation = (clipsOf(await save(s)).find((c) => c.id === title.id)?.asset as Json).animation;
		return animation && { preset: animation.preset, duration: animation.duration };
	};
	assert.deepEqual(await assetAnimation(), { preset: "typewriter", duration: 1.5 }, "as authored");
	s.title.updateTextClip(title.id, { animation: { preset: "fade", params: {}, inDuration: 0.8, outDuration: 0 } } as never);
	assert.equal(await assetAnimation(), undefined, "a text asset has no fade");
	s.title.updateTextClip(title.id, { animation: { preset: "typewriter", params: { easing: "linear" }, inDuration: 2, outDuration: 0 } } as never);
	assert.deepEqual(await assetAnimation(), { preset: "typewriter", duration: 2 }, "typewriter at its new speed");

	// A rich-text asset fades in under its own preset name; a title asset plays
	// nothing it was not authored with.
	const live = (preset: string) => ({ preset, params: {}, inDuration: 1, outDuration: 0 });
	assert.equal(shotstackTextAnimation(live("fadeIn"), { type: "rich-text" })?.preset, "fadeIn");
	assert.equal(shotstackTextAnimation(live("fade"), { type: "rich-text" }), undefined);
	assert.equal(shotstackTextAnimation(live("typewriter"), { type: "title" }), undefined);
	assert.equal(shotstackTextAnimation(live("blockbuster"), { type: "title", animation: { preset: "blockbuster" } })?.preset, "blockbuster");
	assert.equal(shotstackTextAnimation(live("none"), { type: "text", animation: { preset: "typewriter" } }), undefined);
});

test("a project started new is saved whole by the editor, with nothing of the template before it", async () => {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { useShotstackMetadataStore } = await import("../packages/actioneditor-editor/stores/shotstack-metadata-store");
	const metadata = () => useShotstackMetadataStore.getState();
	metadata().setMetadata({ background: "#ff0000", merge: [{ find: "NAME", replace: "of the template before" }] });
	await quiet(() => useProjectStore.getState().createNewProject("New"));
	// As the editor's save writes them (the next test): only into entries that are there. With none, a
	// project a guest's AI app started lost its crops, masks, text animations and undo steps in each save.
	metadata().updateMergeValue(OPENREEL_EXT_MERGE_KEY, "crops, masks and animations");
	metadata().updateMergeValue("EDIT_HISTORY", "undo steps");
	assert.deepEqual(metadata().getMetadata(), {
		merge: [
			{ find: OPENREEL_EXT_MERGE_KEY, replace: "crops, masks and animations" },
			{ find: "EDIT_HISTORY", replace: "undo steps" },
		],
	});
});

test("the editor and the agent saves run these same steps", () => {
	const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	const automation = read("lib/editor/automation.ts");
	const headless = read("lib/editor/reconstruct-template-graphics.ts");

	// The editor's load builds its clips with the shared function, from the
	// converter's project, and keeps no copy of its own.
	assert.match(host, /shotstackToOpenReel\(loadEdit as ShotstackEdit,/);
	assert.match(host, /await reconstructTemplateGraphics\(orProject as never, \{/);
	assert.doesNotMatch(host, /engineClipsFromSideband\(/, "the host keeps no copy of the reconstruction");
	assert.match(headless, /await engineClipsFromSideband\(orProject, \{ \.\.\.opts, ext \}\)/);
	for (const [name, src] of [
		["host", host],
		["headless", headless],
	] as const) {
		assert.ok(!/keyframes: \[\]/.test(src), `${name}: no keyframes: [] builder left`);
		assert.ok(!/letterSpacing: 0,/.test(src), `${name}: no letterSpacing: 0 builder left`);
		assert.ok(!/textClipSavedToLive\(/.test(src), `${name}: no private title builder`);
	}

	// The editor's save: titles, shapes and SVGs from the engines into the
	// records it saves, and this save's own blob and undo steps among its merge
	// fields (lib/editor/project-edit.ts, which the copy of unsaved changes uses too).
	const save = host.slice(host.indexOf("const saveProject = useCallback("));
	assert.match(save, /\} = buildProjectEdit\(savesLocally \? "device" : "row", opts\?\.forRow\);/);
	assert.doesNotMatch(host, /openReelToShotstack\(/, "the host keeps no copy of the builder");
	assert.match(
		save,
		/for \(const \[field, value\] of Object\.entries\(mergeValues\)\) \{\s*useShotstackMetadataStore\.getState\(\)\.updateMergeValue\(field, value\);/,
	);
	const builder = read("lib/editor/project-edit.ts");
	assert.match(builder, /textClipSidebandRecord\(/);
	assert.match(builder, /syncShapeClipsIntoSideband\(/);
	assert.match(builder, /syncSvgClipsIntoSideband\(\s*svgClipData,\s*graphicsEngine\.getAllSVGClips\(\)/);
	assert.match(builder, /textClipData,\s*shapeClipData,\s*svgClipData,/);
	assert.match(builder, /\[OPENREEL_EXT_MERGE_KEY\]: serializeExtensions\(extensions\)/);
	assert.match(builder, /merge: withMergeValues\([^\n]*, mergeValues\),/, "the saved merge holds this save's blob");

	// The agent's save: the same three, before the blob and the converter.
	const saveFn = automation.slice(automation.indexOf("async function writeProjectAsTemplate"));
	const order = [
		"syncTitleClipsIntoTemplate(project",
		"syncShapeClipsIntoTemplate(project",
		"syncSvgClipsIntoTemplate(project",
		"syncExtensionsIntoProject(project",
	].map((needle) => saveFn.indexOf(needle));
	assert.ok(order.every((i) => i > 0), `all four steps are there (${order})`);
	assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
	assert.match(automation, /textClipSidebandRecord\(tc, textClipData\[tc\.id\], project\.settings\)/);
	assert.match(automation, /syncSvgClipsIntoSideband\(next, clips, project\.settings\)/);

	// Every delete of a title, SVG or shape goes through the store's delete for
	// its kind, which takes the saved record (tested above): the MCP's
	// editor_edit_clip delete, the Delete key and the director's slide removal.
	const mcp = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.match(mcp, /kind === "text"\s*\?\s*s\(\)\.deleteTextClip\(clipId\)\s*:\s*kind === "shape"\s*\?\s*s\(\)\.deleteShapeClip\(clipId\)\s*:\s*kind === "svg"\s*\?\s*s\(\)\.deleteSVGClip\(clipId\)/);
	const keys = read("packages/actioneditor-editor/hooks/useKeyboardShortcuts.ts");
	const handleDelete = keys.slice(keys.indexOf("const handleDelete"), keys.indexOf("const handleRippleDelete"));
	assert.match(handleDelete, /if \(!deleteEngineClip\(id\)\) removeClip\(id\);/);
	assert.match(read("lib/ai-director/ops.ts"), /if \(!deleteEngineClip\(id\)\) await store\.removeClip\(id\);/);
});
