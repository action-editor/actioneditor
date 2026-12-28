/**
 * One stacking rule: index 0 is the front (the timeline's top row), higher
 * indexes sit behind it, and a background track is behind everything whatever
 * its index.
 *
 * Export had that rule. The editor's preview sorted without the background
 * part, so a backdrop that was not the last row covered the rows below it on
 * screen and sat behind them in the exported file; its two fast playback paths
 * drew by kind (images, footage, text) instead of by row. And editor_add_track
 * said "new tracks insert at the top (index 0)" while appending at the back, so
 * a photo added on a new track was hidden behind the slides. A component insert
 * appended its tracks too, which put its headline behind its own picture.
 *
 * The web editor did the same: the Add Track menu, a file dropped on the
 * timeline, a duplicate, a Lottie, a sticker and an AI scene all appended their
 * new row, behind the footage. Neither fast playback path drew a presenter row,
 * and a paused frame inside a transition drew only the two clips and the text.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	compareTrackPaintOrder,
	contentRowInsertIndex,
	isPictureTrackType,
} from "../packages/actioneditor-core/src/types/timeline";
import { gpuCompositePlacesFrame } from "../packages/actioneditor-editor/editor/preview/playback-frames";
import {
	gpuCompositeKeepsRowOrder,
	nativePlaybackKeepsRowOrder,
} from "../packages/actioneditor-editor/editor/preview/playback-order";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/** Indexes in the order they are drawn: first is the back, last the front. */
function paint(types: string[]): number[] {
	return types
		.map((type, index) => ({ type, index }))
		.sort(compareTrackPaintOrder)
		.map((t) => t.index);
}

test("index 0 is drawn last, and a background first wherever it sits", () => {
	assert.deepEqual(paint(["image", "video", "text"]), [2, 1, 0]);
	assert.deepEqual(paint(["background", "video", "image"]), [0, 2, 1]);
	assert.deepEqual(paint(["video", "background", "image"]), [1, 2, 0]);
	assert.deepEqual(paint(["text", "image", "video", "background"]), [3, 2, 1, 0]);
});

test("export and every preview paint sort use the one comparator", () => {
	const engine = read("packages/actioneditor-core/src/video/video-engine.ts");
	assert.ok(engine.includes("compareTrackPaintOrder("));
	assert.doesNotMatch(engine, /originalIndex - [ab]\.originalIndex/, "the engine keeps no copy of the rule");
	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.ok(
		(preview.match(/compareTrackPaintOrder\(/g) ?? []).length >= 4,
		"paused/scrub, the fallback frame, multi-track playback and the overlay pass",
	);
	assert.doesNotMatch(
		preview,
		/originalIndex - [ab]\.originalIndex/,
		"no draw sort is left comparing bare indexes, which knows nothing of the background",
	);
	assert.ok(
		/track\.type === "background" \? tracks\.length : tracks\.indexOf\(track\)/.test(preview),
		"native playback's image pass draws a backdrop behind the other images",
	);
	assert.ok(preview.includes("nativePlaybackKeepsRowOrder(") && preview.includes("gpuCompositeKeepsRowOrder("));
});

const row = (type: string, id = type) => ({ id, type });
const all = () => true;

test("native playback is used only when drawing by kind equals drawing by row", () => {
	// Plain footage with overlays above it and a still below it: by-kind is right.
	assert.equal(nativePlaybackKeepsRowOrder([row("text"), row("graphics"), row("video"), row("image")], all), true);
	assert.equal(nativePlaybackKeepsRowOrder([row("video"), row("background")], all), true);
	// A logo on a row above the footage would be drawn under it.
	assert.equal(nativePlaybackKeepsRowOrder([row("image"), row("video")], all), false);
	// A sticker or title on a row below the footage would be drawn over it.
	assert.equal(nativePlaybackKeepsRowOrder([row("video"), row("graphics")], all), false);
	assert.equal(nativePlaybackKeepsRowOrder([row("video"), row("text")], all), false);
	// A backdrop above the footage is still behind it.
	assert.equal(nativePlaybackKeepsRowOrder([row("background"), row("video")], all), true);
	// Empty and hidden rows cannot be out of order.
	assert.equal(nativePlaybackKeepsRowOrder([row("image"), row("video")], (t) => t.type !== "image"), true);
	assert.equal(nativePlaybackKeepsRowOrder([{ ...row("image"), hidden: true }, row("video")], all), true);
	// Between two footage rows, either kind is wrong for one of them.
	assert.equal(nativePlaybackKeepsRowOrder([row("video", "v1"), row("image"), row("video", "v2")], all), false);
	assert.equal(nativePlaybackKeepsRowOrder([row("video", "v1"), row("text"), row("video", "v2")], all), false);
	// No footage: nothing to be out of order with.
	assert.equal(nativePlaybackKeepsRowOrder([row("image"), row("text")], all), true);
});

test("the GPU composite is used only when every image row is behind the layered rows", () => {
	const order = (types: string[]) =>
		types
			.map((type, originalIndex) => ({ track: row(type, `${type}-${originalIndex}`), originalIndex }))
			.sort((a, b) =>
				compareTrackPaintOrder(
					{ type: a.track.type, index: a.originalIndex },
					{ type: b.track.type, index: b.originalIndex },
				),
			);
	assert.equal(gpuCompositeKeepsRowOrder(order(["text", "video", "image"]), all), true);
	assert.equal(gpuCompositeKeepsRowOrder(order(["video", "background"]), all), true);
	assert.equal(gpuCompositeKeepsRowOrder(order(["background", "video"]), all), true, "a backdrop is first in paint order");
	assert.equal(gpuCompositeKeepsRowOrder(order(["image", "video"]), all), false);
	assert.equal(gpuCompositeKeepsRowOrder(order(["image", "text"]), all), false);
	assert.equal(
		gpuCompositeKeepsRowOrder(order(["image", "video"]), (t) => t.type !== "image"),
		true,
		"an image row with no frame this tick is not out of order",
	);
});

/** Run `fn` with console.warn/error quiet: the store's undo and media import log node's missing canvas. */
async function quietly<T>(fn: () => Promise<T>): Promise<T> {
	const { warn, error } = console;
	console.warn = () => {};
	console.error = () => {};
	try {
		return await fn();
	} finally {
		console.warn = warn;
		console.error = error;
	}
}

test("editor_add_track puts a new track in front unless told where", async () => {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { editorAddTrack } = await import("../packages/actioneditor-editor/services/mcp-editor-ops");
	const p = useProjectStore.getState().project;
	useProjectStore.setState({
		project: { ...p, timeline: { ...p.timeline, tracks: [], subtitles: [] } },
	} as never);
	const types = () => useProjectStore.getState().project.timeline.tracks.map((t) => t.type);
	const ids = () => useProjectStore.getState().project.timeline.tracks.map((t) => t.id);

	// In one millisecond: ids built from the time alone collided, and the second
	// add was dropped without a word (here it would throw "Could not locate").
	const realNow = Date.now;
	Date.now = () => 1_700_000_000_000;
	let video: { trackId: string };
	let image: { trackId: string };
	try {
		video = await editorAddTrack({ type: "video" });
		image = await editorAddTrack({ type: "image" });
	} finally {
		Date.now = realNow;
	}
	assert.notEqual(video.trackId, image.trackId);
	assert.deepEqual(types(), ["image", "video"], "the newest track is index 0, the front");

	// A redo brings back the ids it made, so later edits that name them still land.
	const added = ids();
	await quietly(() => useProjectStore.getState().undo());
	assert.ok(ids().length < added.length, "undo took the add back");
	await quietly(() => useProjectStore.getState().redo());
	assert.deepEqual(ids(), added, "and redo restored the same tracks with the same ids");

	const text = await editorAddTrack({ type: "text", position: 2 });
	assert.deepEqual(types(), ["image", "video", "text"]);
	assert.equal(ids()[2], text.trackId);

	const background = await editorAddTrack({ type: "background", position: 0 });
	assert.deepEqual(types(), ["image", "video", "text", "background"], "a backdrop is appended");
	const again = await editorAddTrack({ type: "background" });
	assert.equal(again.trackId, background.trackId, "and there is only one");

	const front = await editorAddTrack({ type: "graphics" });
	assert.equal(ids()[0], front.trackId);
	assert.equal(new Set(ids()).size, ids().length);
});

test("editor_add_track's description gives the default the code has", async () => {
	const { editorTools } = await import("../lib/mcp/tools/editor");
	const tool = editorTools.find((t) => t.name === "editor_add_track");
	assert.ok(tool);
	assert.match(tool.description, /Index 0 is the front/);
	assert.match(tool.description, /a new track goes to index 0 unless you pass `position`/);
	const position = (tool.inputSchema.properties as Record<string, { description?: string; default?: unknown }>)
		.position;
	assert.equal(position.default, 0);
	assert.match(position.description ?? "", /0 = front \(default\)/);

	// The authoring skill says the same, and no longer has the adjustment layer
	// grading only "beneath it": it grades the whole frame.
	const skill = read("docs/mcp/template-authoring.md");
	assert.match(skill, /`tracks\[\]\.index` 0 is\s+the front/);
	assert.match(skill, /`editor_add_track` does the same unless you pass `position`/);
	assert.match(skill, /A duplicate\s+\(`editor_edit_clip` `op: "duplicate"`\) gets a new track directly in front of its\s+original/);
	assert.match(skill, /a `background` track is drawn behind everything/);
	assert.doesNotMatch(skill, /grades every track beneath it/);
});

test("an inserted component stacks its text over its media, both over the footage, backdrop last", async () => {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { insertTemplateComponent } = await import("../packages/actioneditor-editor/editor/insert-template-component");
	const { compileScene } = await import("../lib/template/components/recipes");
	const { compiledToEdit } = await import("../lib/template/components/build-edit");

	// Compose's own edit for full_bleed: the headline lane is in front of the picture.
	const composed = compiledToEdit([compileScene({ kind: "full_bleed", values: { TITLE: "Headline" } }, "9:16")], "9:16") as {
		timeline: { tracks: Array<{ clips: Array<{ asset?: { type?: string } }> }> };
	};
	assert.deepEqual(
		composed.timeline.tracks.map((t) => t.clips[0]?.asset?.type),
		["text", "image"],
	);

	// The backdrop is rasterised on a canvas node lacks, then imported; stub the
	// canvas and refuse the import, which the insert already tolerates. Nothing
	// here should reach the network.
	const g = globalThis as { document?: unknown; fetch: typeof fetch };
	const hadDocument = "document" in g;
	const realFetch = g.fetch;
	const realImport = useProjectStore.getState().importMedia;
	const ctx: unknown = new Proxy(() => {}, { get: () => ctx, apply: () => ctx, set: () => true });
	g.document = {
		createElement: () => ({ width: 0, height: 0, getContext: () => ctx, toBlob: (cb: (b: Blob) => void) => cb(new Blob([])) }),
	};
	g.fetch = (async () => {
		throw new Error("no network in a unit test");
	}) as typeof fetch;
	useProjectStore.setState({ importMedia: async () => ({ success: false }) } as never);

	const setTracks = (tracks: unknown[]) => {
		const project = useProjectStore.getState().project;
		useProjectStore.setState({
			project: { ...project, timeline: { ...project.timeline, tracks, subtitles: [] } },
		} as never);
	};
	const types = () => useProjectStore.getState().project.timeline.tracks.map((t) => t.type);
	const ids = () => useProjectStore.getState().project.timeline.tracks.map((t) => t.id);
	const row = (id: string, type: string, clips: unknown[] = []) => ({
		id,
		type,
		name: id,
		clips,
		transitions: [],
		locked: false,
		hidden: false,
		muted: false,
		solo: false,
	});
	const footage = () =>
		row("footage", "video", [
			{ id: "f1", mediaId: "m1", trackId: "footage", startTime: 0, duration: 20, inPoint: 0, outPoint: 20 },
		]);
	try {
		// No MEDIA value, so the picture is a placeholder plate on a graphics track.
		setTracks([]);
		const fresh = await quietly(() => insertTemplateComponent({ kind: "full_bleed", atTime: 0 }));
		assert.equal(fresh.ok, true);
		assert.deepEqual(types(), ["text", "graphics", "background"], "headline in front of the picture");
		// The plate is where the picture goes and as large, as compose lays it out.
		const { useEngineStore } = await import("../packages/actioneditor-editor/stores/engine-store");
		const { shapeBaseSize } = await import("../packages/actioneditor-editor/stores/graphics-sideband");
		const { width, height } = useProjectStore.getState().project.settings;
		const ratio = width > height ? "16:9" : "9:16";
		const slot = compileScene({ kind: "full_bleed", values: { TITLE: "Headline" } }, ratio).clips.find((c) => c.kind === "media")!.zone;
		const [plate] = useEngineStore.getState().getGraphicsEngine()!.getAllShapeClips();
		const { position, scale } = plate.transform;
		const base = shapeBaseSize(width, height);
		assert.deepEqual(
			[position.x, position.y, (scale.x * base) / width, (scale.y * base) / height].map((v) => Math.round(v * 1000) / 1000),
			[slot.x + slot.w / 2, slot.y + slot.h / 2, slot.w, slot.h].map((v) => Math.round(v * 1000) / 1000),
		);

		// Every scene kind, as compose lists its lanes: words in front of pictures.
		const { KIND_DEFS } = await import("../lib/template/components/catalog");
		for (const kind of KIND_DEFS) {
			if (kind.role === "expander") continue;
			setTracks([]);
			await quietly(() => insertTemplateComponent({ kind: kind.slug, atTime: 0 }));
			const stacked = types().filter((type) => type !== "captions");
			const lastWords = stacked.lastIndexOf("text");
			const firstPicture = stacked.findIndex((type) => type === "graphics" || type === "image" || type === "video");
			if (lastWords >= 0 && firstPicture >= 0) {
				assert.ok(lastWords < firstPicture, `${kind.slug}: ${types().join(", ")}`);
			}
			assert.equal(stacked[stacked.length - 1], "background", `${kind.slug}: the backdrop is the bottom row`);
		}

		setTracks([footage()]);
		await quietly(() => insertTemplateComponent({ kind: "full_bleed", atTime: 0 }));
		assert.deepEqual(
			types(),
			["text", "graphics", "video", "background"],
			"inserted over footage, the component is in front of it",
		);

		// A free Text row under the footage (where the timeline menu adds one) is
		// not reused: the headline would land behind the footage and the picture.
		setTracks([footage(), row("text-under", "text")]);
		await quietly(() => insertTemplateComponent({ kind: "full_bleed", atTime: 0 }));
		assert.deepEqual(types(), ["text", "graphics", "video", "text", "background"]);
		assert.equal(ids()[3], "text-under", "the row under the footage is left alone");

		// Free rows in front of the footage are reused, each piece in front of the last.
		setTracks([row("text-top", "text"), row("graphics-mid", "graphics"), footage()]);
		await quietly(() => insertTemplateComponent({ kind: "full_bleed", atTime: 0 }));
		assert.deepEqual(ids().slice(0, 3), ["text-top", "graphics-mid", "footage"], "no new rows over the footage");
		assert.deepEqual(types(), ["text", "graphics", "video", "background"]);

		// The next component along the timeline (here well after the first ends)
		// reuses those rows, in the same order.
		setTracks([]);
		await quietly(() => insertTemplateComponent({ kind: "full_bleed", atTime: 0 }));
		const first = ids();
		await quietly(() => insertTemplateComponent({ kind: "full_bleed", atTime: 60 }));
		assert.deepEqual(ids(), first);
	} finally {
		useProjectStore.setState({ importMedia: realImport } as never);
		g.fetch = realFetch;
		if (!hadDocument) delete g.document;
	}
});

test("an inserted component's new tracks go to the front, backdrop and captions excepted", () => {
	const src = read("packages/actioneditor-editor/editor/insert-template-component.ts");
	assert.ok(
		/addTrack\(type, atFront \? 0 : undefined\)/.test(src),
		"new visual tracks go to index 0 as the pieces arrive back to front",
	);
	assert.ok(/const atFront = stacks\(type\);/.test(src));
	assert.ok(/type !== "background" && type !== "captions" && type !== "audio"/.test(src));
});

test("a row made for new content goes where the footage cannot hide it", () => {
	const at = (types: string[], type: string) => contentRowInsertIndex(types.map((t) => ({ type: t })), type);
	// A picture goes directly in front of the frontmost picture row, under the titles.
	assert.equal(at(["text", "video", "background"], "image"), 1);
	assert.equal(at(["text", "graphics", "video"], "video"), 2);
	assert.equal(at(["image", "video"], "video"), 0, "a still counts as footage");
	assert.equal(at(["text", "presenter"], "image"), 1);
	assert.equal(at(["scene3d", "text"], "scene3d"), 0);
	// With no picture row nothing can hide it: appended, behind the titles.
	assert.equal(at(["text", "background"], "video"), undefined);
	assert.equal(at([], "image"), undefined);
	// Text and graphics are overlays: the front, as the MCP add_* tools put them.
	assert.equal(at(["text", "video"], "graphics"), 0);
	assert.equal(at([], "text"), 0);
	// Audio, captions and the backdrop do not stack.
	for (const type of ["audio", "captions", "background"]) {
		assert.equal(at(["video"], type), undefined, type);
	}
	assert.deepEqual(
		["video", "image", "presenter", "scene3d", "text", "graphics", "background", "audio", "captions", "object3d"].filter(
			isPictureTrackType,
		),
		["video", "image", "presenter", "scene3d"],
	);
});

test("the Add Track menu puts a new picture, text or graphics row at the front", async () => {
	// The menu is drawn from the track-type table (test/track-types.test.ts):
	// a type whose rows stack is added at index 0, the others are appended.
	const { trackTypeDef } = await import("../packages/actioneditor-core/src/types/track-types");
	const timeline = read("packages/actioneditor-editor/editor/Timeline.tsx");
	assert.ok(timeline.includes("addTrack(def.id, def.stacks ? 0 : undefined)"));
	for (const type of ["video", "image", "text", "graphics", "presenter"]) {
		assert.equal(trackTypeDef(type)?.stacks, true, type);
	}
	for (const type of ["audio", "captions"]) {
		assert.equal(trackTypeDef(type)?.stacks, false, `${type} is still appended`);
	}
	assert.ok(timeline.includes("scene3d: () => addScene3DTrack(0)"), "a 3D scene is transparent but for its objects");
	assert.ok(timeline.includes("background: handleAddBackgroundTrack"), "the backdrop keeps its own path");
	assert.doesNotMatch(timeline, /addTrack\("(video|image|text|graphics|presenter)"\)/);
});

test("a dropped file, a duplicate, an AI scene and a 3D scene land where they can be seen", async () => {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const { createAiScene, resolveTrackForScene } = await import(
		"../packages/actioneditor-editor/services/ai-scene-actions"
	);
	const { sceneEngine } = await import("../packages/actioneditor-core/src/scene3d/scene-engine");
	const media = (id: string, type: string) => ({
		id,
		name: id,
		type,
		fileHandle: null,
		blob: null,
		metadata: { duration: 10, width: 1920, height: 1080, frameRate: 30, codec: "", sampleRate: 0, channels: 0, fileSize: 0 },
		thumbnailUrl: null,
		waveformData: null,
	});
	const clip = (id: string, trackId: string, mediaId: string) => ({
		id,
		mediaId,
		trackId,
		startTime: 0,
		duration: 10,
		inPoint: 0,
		outPoint: 10,
		effects: [],
		audioEffects: [],
		transform: { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 },
		volume: 1,
		keyframes: [],
	});
	const row = (id: string, type: string, clips: unknown[] = []) => ({
		id,
		type,
		name: id,
		clips,
		transitions: [],
		locked: false,
		hidden: false,
		muted: false,
		solo: false,
	});
	const set = (tracks: unknown[]) => {
		const p = useProjectStore.getState().project;
		useProjectStore.setState({
			project: {
				...p,
				mediaLibrary: { ...p.mediaLibrary, items: [media("vid", "video"), media("img", "image"), media("aud", "audio")] },
				timeline: { ...p.timeline, tracks, subtitles: [] },
			},
		} as never);
	};
	const tracks = () => useProjectStore.getState().project.timeline.tracks;
	const rows = () => tracks().map((t) => (["title", "footage", "bg", "spare", "slides", "old-scene"].includes(t.id) ? t.id : `new ${t.type}`));
	const footage = () => row("footage", "video", [clip("f1", "footage", "vid")]);

	// A picture dropped on the timeline: over the footage, under the title.
	set([row("title", "text"), footage(), row("bg", "background")]);
	assert.equal((await quietly(() => useProjectStore.getState().addClipToNewTrack("img", 2))).success, true);
	assert.deepEqual(rows(), ["title", "new image", "footage", "bg"]);
	assert.equal(tracks()[1].clips[0]?.mediaId, "img");
	// Dropped audio is still appended.
	await quietly(() => useProjectStore.getState().addClipToNewTrack("aud", 0));
	assert.deepEqual(rows(), ["title", "new image", "footage", "bg", "new audio"]);

	// A duplicate goes on a new row directly above its original, not on an
	// older empty row of the same type, and not at the back.
	set([row("spare", "video"), footage()]);
	assert.equal((await quietly(() => useProjectStore.getState().duplicateClip("f1"))).success, true);
	assert.deepEqual(rows(), ["spare", "new video", "footage"]);
	assert.equal(tracks()[1].clips.length, 1, "the copy is on the new row");
	assert.equal(tracks()[0].clips.length, 0, "the spare row is left empty");

	// An AI picture or scene: over the footage or slides already there; with
	// none, behind the titles.
	set([row("title", "text"), footage()]);
	await resolveTrackForScene(undefined, "image");
	assert.deepEqual(rows(), ["title", "new image", "footage"]);
	set([row("title", "text"), row("slides", "image", [clip("s1", "slides", "img")])]);
	await resolveTrackForScene(undefined, "video");
	assert.deepEqual(rows(), ["title", "new video", "slides"]);
	set([row("title", "text"), row("bg", "background")]);
	await resolveTrackForScene(undefined, "video");
	assert.deepEqual(rows(), ["title", "bg", "new video"]);

	// Not over a clip that is already there (the footage runs 0-10 s), nor on a
	// free row behind it, also when the busy row is asked for by name.
	set([row("title", "text"), footage(), row("spare", "video")]);
	const sceneAt = async (startTime: number, trackId?: string) => {
		const made = await quietly(() => createAiScene({ mode: "t2v", startTime, durationSec: 5, trackId }));
		return rows()[tracks().findIndex((t) => t.id === made.trackId)];
	};
	assert.equal(await sceneAt(8), "new video");
	assert.deepEqual(rows(), ["title", "new video", "footage", "spare"]);
	assert.equal(await sceneAt(20), "footage", "where there is room, the main row as before");
	assert.equal(await sceneAt(3, "footage"), "new video", "the row made for the last one has room there");
	assert.equal(rows().length, 4);

	// A 3D scene from the menu goes to the front, and its scene is on the new
	// row even when an older empty scene row is behind it.
	set([row("title", "text"), row("old-scene", "scene3d")]);
	const scene = await quietly(() => useProjectStore.getState().addScene3DTrack(0));
	assert.ok(scene);
	assert.deepEqual(rows(), ["new scene3d", "title", "old-scene"]);
	assert.equal(scene.trackId, tracks()[0].id);
	assert.equal(sceneEngine.getSceneClipsForTrack("old-scene").length, 0);
	// Without a position it is appended, as the slide builder expects.
	set([row("title", "text")]);
	await quietly(() => useProjectStore.getState().addScene3DTrack());
	assert.deepEqual(rows(), ["title", "new scene3d"]);
});

test("a new Lottie or sticker row goes to the front, and the sticker waits for its row", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		store.includes('contentRowInsertIndex(get().project.timeline.tracks, "graphics")'),
		"createLottieClip's new graphics row",
	);
	assert.ok(store.includes('contentRowInsertIndex(get().project.timeline.tracks, "scene3d")'), "a model's new scene");
	const sticker = read("packages/actioneditor-editor/editor/inspector/StickerPickerPanel.tsx");
	assert.match(sticker, /const result = await addTrack\(\s*"graphics",\s*contentRowInsertIndex\(project\.timeline\.tracks, "graphics"\),?\s*\);/);
	assert.match(sticker, /return useProjectStore\s*\.getState\(\)\s*\.project\.timeline\.tracks\.find/, "the row is read after the add");
	assert.doesNotMatch(sticker, /\n\s*addTrack\("graphics"\);/, "no add is left unawaited");
});

test("a presenter row with a baked overlay plays through the canvas path, never dropped", () => {
	const emptyOf = (type: string) => (t: { type: string }) => t.type !== type;
	// Native playback draws only video rows.
	assert.equal(nativePlaybackKeepsRowOrder([row("video"), row("presenter")], all), false);
	assert.equal(nativePlaybackKeepsRowOrder([row("presenter")], all), false);
	assert.equal(
		nativePlaybackKeepsRowOrder([row("video"), row("presenter")], emptyOf("presenter")),
		true,
		"a presenter drawn live has no baked overlay to drop",
	);
	assert.equal(nativePlaybackKeepsRowOrder([row("video"), { ...row("presenter"), hidden: true }], all), true);
	// The GPU composite has no presenter layer.
	const order = (types: string[]) =>
		types
			.map((type, originalIndex) => ({ track: row(type, `${type}-${originalIndex}`), originalIndex }))
			.sort((a, b) =>
				compareTrackPaintOrder({ type: a.track.type, index: a.originalIndex }, { type: b.track.type, index: b.originalIndex }),
			);
	assert.equal(gpuCompositeKeepsRowOrder(order(["text", "presenter", "video"]), all), false);
	assert.equal(gpuCompositeKeepsRowOrder(order(["text", "presenter", "video"]), emptyOf("presenter")), true);

	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.match(
		preview,
		/track\.type === "background" \|\|\s*track\.type === "presenter"\s*\?\s*validFrames\.some\(/,
		"the GPU gate counts a presenter row by its decoded frames",
	);
	assert.match(
		preview,
		/track\.type === "presenter"\s*\?\s*tracks\.some\([\s\S]{0,120}t\.clips\.some\(\(c\) => !livePresenterIds\?\.has\(c\.id\)\)/,
		"native playback counts a presenter row by clips without a live layer",
	);
	// The baked overlay is colour over matte: decoded at its own size and
	// unpacked, as the paused frame and the export do, not fitted into the canvas.
	assert.match(preview, /const packed = mediaItem\.alphaPacking === ALPHA_MATTE_PACKING;/);
	assert.match(preview, /const width = packed\s*\?\s*source\.width/);
	assert.match(preview, /\.\.\.\(packed \? \{\} : \{ width \}\)/);
	assert.match(preview, /if \(resources\.packed\) \{[\s\S]{0,200}unpackAlphaMatteFrame\(frameBitmap\)/);
});

test("the GPU composite only gets footage that fills the canvas as it is", () => {
	// It stretches each layer over the canvas and gives all of them the last one's transform.
	const still = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };
	const canvas = { width: 1080, height: 1920 };
	const places = (change: object = {}, frame = { width: 1080, height: 1920 }, fit: "contain" | "cover" | "none" = "contain") =>
		gpuCompositePlacesFrame(frame, canvas, { ...still, ...change }, fit);
	assert.equal(places(), true);
	assert.equal(places({}, { width: 540, height: 960 }), true);
	assert.equal(places({}, { width: 1080, height: 608 }), false, "bars above and below");
	assert.equal(places({}, { width: 540, height: 960 }, "none"), false, "drawn at its own size");
	for (const change of [
		{ position: { x: 0, y: 40 } },
		{ scale: { x: 1.2, y: 1.2 } },
		{ rotation: 5 },
		{ opacity: 0.5 },
		{ borderRadius: 24 },
		{ crop: { x: 0, y: 0, width: 0.5, height: 1 } },
		{ fitBox: { x: 0, y: 0, w: 0.5, h: 0.5 } },
		{ rotate3d: { x: 0, y: 20, z: 0 } },
	]) {
		assert.equal(places(change), false, JSON.stringify(change));
	}
	assert.match(readSource("packages/actioneditor-editor/editor/Preview.tsx"), /validVideoFrames\.every\([\s\S]{0,60}gpuCompositePlacesFrame\(/);
});

test("a paused frame inside a transition draws every row, the transition's as its blend", () => {
	const render = readSource("packages/actioneditor-editor/editor/preview/use-render-frame.ts");
	const start = render.indexOf("export function useRenderFrameDirectly(");
	assert.ok(start > 0);
	const paused = render.slice(start);
	const transition = paused.slice(paused.indexOf("if (transitionInfo) {"), paused.indexOf("if (!hasRenderedFrame) {"));
	assert.ok(transition.length > 0);
	assert.doesNotMatch(transition, /hasRenderedFrame = true|ctx\.drawImage|renderOverlayClipsInTrackOrder/, "the blend is not drawn on its own");
	assert.match(transition, /transitionBlend = frameToDraw;/);
	assert.doesNotMatch(paused, /renderOverlayClipsInTrackOrder\(/, "text and graphics are drawn in the row loop");
	// In the row loop, which sorts with the shared comparator, the transition's
	// row draws the blend in place of its clips.
	const loop = paused.slice(paused.indexOf("if (!hasRenderedFrame) {"));
	assert.ok(loop.indexOf("compareTrackPaintOrder(") < loop.indexOf("if (transitionBlend && track.id === transitionTrackId) {"));
	assert.match(
		loop,
		/if \(transitionBlend && track\.id === transitionTrackId\) \{\s*ctx\.drawImage\(transitionBlend, 0, 0, canvas\.width, canvas\.height\);\s*hasRenderedFrame = true;\s*continue;\s*\}/,
	);
	assert.match(loop, /transitionBlend\?\.close\(\);/);
});
