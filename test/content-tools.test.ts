/**
 * Shapes, captions, markers, project settings — and the three things that were
 * quietly broken underneath them.
 *
 * 1. PiP presets were written in fractions of the canvas and stored into
 *    `transform.position`, which a media clip measures in PIXELS from the centre.
 *    "Top Left" therefore moved the clip by a third of one pixel: all eleven
 *    presets scaled correctly and rendered in the same place. `resolvePipPreset`
 *    is now the only way to get a preset's transform, and it needs the canvas.
 *
 * 2. Shape clips live in the GraphicsEngine, and the template writer finds them
 *    only through `_shotstack.shapeClipData`. Both sync paths skip a clip with no
 *    entry, and only an IMPORT created entries — so a shape drawn in the editor
 *    was dropped from every save. The round trip has to be the identity, which is
 *    what the size arithmetic here pins.
 *
 * 3. Markers and bulk caption edits went onto no undo stack at all, so Ctrl+Z
 *    after adding a marker reverted the edit before it.
 *
 * The presets are pure and tested directly. The rest reaches the project store, so
 * those are wiring assertions over the source.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
	PIP_PRESETS,
	PIP_PRESET_IDS,
	getPipPreset,
	matchPipPreset,
	resolvePipPreset,
} from "../packages/actioneditor-core/src/video/pip-presets";
import {
	shapeBaseSize,
	shapeSidebandEntry,
} from "../packages/actioneditor-editor/stores/graphics-sideband";
import { editorTools } from "../lib/mcp/tools/editor";
import { mediaItemHasSound } from "../packages/actioneditor-editor/editor/library-file-kind";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const tool = (name: string) => {
	const t = editorTools.find((x) => x.name === name);
	assert.ok(t, `${name} must be declared`);
	return t!;
};
const props = (name: string) =>
	(tool(name).inputSchema as { properties: Record<string, unknown> }).properties;
const enumOf = (name: string, field: string) =>
	((props(name)[field] as { enum?: string[] })?.enum ?? []) as string[];

// ── PiP presets resolve to pixels ───────────────────────────────────────────

const CANVAS = { width: 1080, height: 1920 };

{
	// A corner preset has to land in that corner, in pixels. The bug was that
	// these numbers came out as fractions, i.e. within a pixel of the centre.
	const topLeft = resolvePipPreset(getPipPreset("top-left")!, CANVAS);
	assert.ok(
		topLeft.position.x < -100,
		`top-left must be well left of centre in pixels, got ${topLeft.position.x}`,
	);
	assert.ok(
		topLeft.position.y < -100,
		`top-left must be well above centre in pixels, got ${topLeft.position.y}`,
	);

	const bottomRight = resolvePipPreset(getPipPreset("bottom-right")!, CANVAS);
	assert.equal(bottomRight.position.x, -topLeft.position.x);
	assert.equal(bottomRight.position.y, -topLeft.position.y);

	// Every corner must be distinguishable — the symptom of the old bug was four
	// corners resolving to the same place.
	const corners = PIP_PRESETS.filter((p) => p.kind === "corner").map((p) =>
		resolvePipPreset(p, CANVAS),
	);
	const seen = new Set(corners.map((c) => `${c.position.x},${c.position.y}`));
	assert.equal(seen.size, 4, "the four corner presets must resolve to four places");

	// A split fills half the canvas and sits in the centre of that half.
	const left = resolvePipPreset(getPipPreset("split-left")!, CANVAS);
	assert.equal(left.scale.x, 0.5);
	assert.equal(left.scale.y, 1);
	assert.equal(left.position.x, -0.25 * CANVAS.width);
	assert.equal(left.position.y, 0);

	// Fullscreen is the identity.
	const full = resolvePipPreset(getPipPreset("fullscreen")!, CANVAS);
	assert.deepEqual(full, { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 } });

	// Position scales with the canvas; a preset is not a fixed pixel offset.
	const wide = resolvePipPreset(getPipPreset("top-left")!, {
		width: 3840,
		height: 2160,
	});
	assert.ok(
		Math.abs(wide.position.x) > Math.abs(topLeft.position.x),
		"a wider canvas must push the corner further out",
	);

	// Round trip: resolve then match.
	for (const preset of PIP_PRESETS) {
		const resolved = resolvePipPreset(preset, CANVAS);
		const matched = matchPipPreset(resolved, CANVAS);
		assert.ok(matched, `${preset.id} must match itself after resolving`);
		// center-small/medium and the corners share a position but differ in scale,
		// so an exact id match is the real assertion here.
		assert.equal(matched!.id, preset.id, `${preset.id} matched ${matched!.id}`);
	}

	// A transform nowhere near a preset matches nothing.
	assert.equal(
		matchPipPreset(
			{ position: { x: 137, y: -412 }, scale: { x: 0.83, y: 0.61 } },
			CANVAS,
		),
		null,
	);

	// The tool's list of built-ins and the module cannot drift apart. The
	// schema is "one of these names, or a registered owner/name id".
	const pipSchema = props("editor_set_props").pipPreset as {
		anyOf?: Array<{ enum?: string[]; pattern?: string }>;
	};
	assert.deepEqual(
		[...(pipSchema.anyOf?.find((b) => b.enum)?.enum ?? [])].sort(),
		[...PIP_PRESET_IDS].sort(),
		"editor_set_props pipPreset must list exactly the built-in presets in core",
	);
	assert.ok(
		pipSchema.anyOf?.some((b) => b.pattern && new RegExp(b.pattern).test("acme/lower-third")),
		"and take a registered layout's id",
	);
}

// ── the PiP panel no longer writes fractions into a pixel field ─────────────

{
	const panel = read("packages/actioneditor-editor/editor/inspector/PiPSection.tsx");
	assert.ok(
		panel.includes("resolvePipPreset("),
		"the panel must resolve presets against the canvas, not write raw fractions",
	);
	assert.ok(
		!/const PIP_PRESETS\s*[:=]/.test(panel),
		"the panel must use the shared presets, not redeclare its own",
	);
	// The advanced sliders were -1..1 over a pixel field, i.e. a two-pixel range.
	assert.ok(
		/position\.x \/ canvas\.width/.test(panel),
		"the X position slider must show a canvas fraction",
	);
	assert.ok(
		/fraction \* extent/.test(panel),
		"the position slider must convert its fraction to pixels on write",
	);
}

// ── a created shape can be saved ───────────────────────────────────────────

{
	const clip = {
		id: "shape-1",
		trackId: "track-graphics",
		startTime: 2,
		duration: 5,
		type: "shape" as const,
		shapeType: "star" as const,
		style: {
			fill: { type: "solid" as const, color: "#ff0055", opacity: 1 },
			stroke: { color: "#111111", width: 3, opacity: 1 },
			cornerRadius: 8,
		},
		transform: {
			position: { x: 0.25, y: 0.75 },
			scale: { x: 2, y: 3 },
			rotation: 15,
			anchor: { x: 0.5, y: 0.5 },
			opacity: 0.9,
		},
		keyframes: [],
	};

	const entry = shapeSidebandEntry(clip, CANVAS);

	// `openReelToShotstack` returns early without originalAsset, which is exactly
	// how shapes went missing.
	const asset = entry.originalAsset as Record<string, unknown>;
	assert.ok(asset, "the entry must carry an originalAsset or the writer skips it");
	assert.equal(asset.type, "shape");
	assert.equal(asset.shape, "star");
	assert.deepEqual(asset.fill, { color: "#ff0055", opacity: 1 });
	assert.deepEqual(asset.stroke, { color: "#111111", width: 3 });

	// Size round trip. The importer reconstructs
	//   scale = data.scale * (width / baseSize)
	// so with scale 1 the stored width must be scale * baseSize to come back the
	// same size.
	const base = shapeBaseSize(CANVAS.width, CANVAS.height);
	assert.equal(base, Math.min(CANVAS.width, CANVAS.height) * 0.15);
	assert.equal(entry.scale, 1, "scale must be 1 so width alone carries the size");
	const reconstructedScaleX =
		((entry.scale as number) || 1) * ((entry.width as number) / base);
	const reconstructedScaleY =
		((entry.scale as number) || 1) * ((entry.height as number) / base);
	assert.ok(
		Math.abs(reconstructedScaleX - 2) < 0.01,
		`x scale round-tripped to ${reconstructedScaleX}, expected 2`,
	);
	assert.ok(
		Math.abs(reconstructedScaleY - 3) < 0.01,
		`y scale round-tripped to ${reconstructedScaleY}, expected 3`,
	);

	// Position round trip: the importer adds 0.5 back for a centre anchor.
	const pos = entry.position as { x: number; y: number };
	assert.equal(entry.positionAnchor, "center");
	assert.ok(Math.abs(pos.x + 0.5 - 0.25) < 1e-9);
	assert.ok(Math.abs(pos.y + 0.5 - 0.75) < 1e-9);

	// Styling and timing survive.
	assert.equal(entry.fillColor, "#ff0055");
	assert.equal(entry.cornerRadius, 8);
	assert.equal(entry.opacity, 0.9);
	assert.equal(entry.rotation, 15);
	assert.equal(entry.startTime, 2);
	assert.equal(entry.duration, 5);
	assert.equal(entry.trackId, "track-graphics");

	// A shape with no stroke must not claim one.
	const bare = shapeSidebandEntry(
		{
			...clip,
			style: { fill: { type: "solid", color: "#fff", opacity: 1 }, stroke: { color: "#000", width: 0, opacity: 0 } },
		},
		CANVAS,
	);
	assert.equal(
		(bare.originalAsset as Record<string, unknown>).stroke,
		undefined,
		"a zero-width stroke must not be written as a stroke",
	);
}

{
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	// Creation and restyle are the two points that must reach the side-band: one so
	// the shape exists in the save at all, the other because nothing else carries
	// its colours.
	// lastIndexOf, because each of these names appears first in the store's
	// interface declaration and only later in the implementation.
	const createBody = store.slice(
		store.lastIndexOf("createShapeClip: ("),
		store.lastIndexOf("updateShapeStyle: ("),
	);
	assert.ok(
		createBody.includes("withShapeSideband("),
		"createShapeClip must record the shape in the side-band or it is dropped on save",
	);
	const restyleBody = store.slice(
		store.lastIndexOf("updateShapeStyle: ("),
		store.lastIndexOf("updateShapeTransform: ("),
	);
	assert.ok(
		restyleBody.includes("withShapeSideband("),
		"updateShapeStyle must re-sync the side-band or the export keeps the old colour",
	);
}

// ── markers and bulk caption edits are undoable ────────────────────────────

{
	const types = read("packages/actioneditor-editor/stores/project/types.ts");
	for (const t of ['"markers"', '"subtitles"']) {
		assert.ok(
			types.includes(t),
			`ClipHistoryEntryType must include ${t} for list-level undo`,
		);
	}
	assert.ok(
		types.includes("TIMELINE_LIST_ID"),
		"list entries need a sentinel clipId that cannot collide with a real clip",
	);

	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		store.includes("function pushTimelineListEntry("),
		"a helper must record list-level edits",
	);
	// The restore side has to exist too, or undo pops the entry and does nothing.
	assert.ok(
		/clipType === "markers" \|\| clipType === "subtitles"/.test(store),
		"restoreClipFromSnapshot must handle the list entry types",
	);

	// Each mutator records. Marker edits and bulk caption edits were the gap.
	for (const fn of ["addMarker", "removeMarker", "updateMarker"]) {
		const start = store.lastIndexOf(`${fn}: (`);
		assert.ok(start > 0, `${fn} not found`);
		const body = store.slice(start, start + 900);
		assert.ok(
			body.includes('pushTimelineListEntry("markers"'),
			`${fn} must record an undo entry`,
		);
		assert.ok(
			body.includes("modifiedAt"),
			`${fn} must mark the project dirty or the change never autosaves`,
		);
	}
	for (const fn of ["importSRT: async", "applySubtitleStylePreset: async", "addSubtitle: async"]) {
		const start = store.lastIndexOf(fn);
		assert.ok(start > 0, `${fn} not found`);
		const body = store.slice(start, start + 2200);
		assert.ok(
			body.includes('pushTimelineListEntry("subtitles"'),
			`${fn.split(":")[0]} replaces the cue list and must be one undo step`,
		);
	}
}

// ── the four new tools are declared and handled ────────────────────────────

{
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");

	for (const [name, fn] of [
		["editor_add_shape", "editorAddShape"],
		["editor_captions_io", "editorCaptionsIo"],
		["editor_add_marker", "editorAddMarker"],
		["editor_set_project", "editorSetProject"],
	] as const) {
		tool(name);
		assert.ok(
			relay.includes(`${name}: ${fn}`),
			`${name} must be registered in the relay`,
		);
		assert.ok(
			ops.includes(`export async function ${fn}(`),
			`${fn} must be implemented`,
		);
	}

	// editor_add_shape covers every shape the renderer can draw, so the tool and
	// the engine can't disagree about what exists.
	const renderer = read("packages/actioneditor-core/src/graphics/graphics-engine.ts");
	for (const shape of enumOf("editor_add_shape", "shape")) {
		assert.ok(
			renderer.includes(`case "${shape}":`),
			`editor_add_shape offers "${shape}" but renderShape cannot draw it`,
		);
	}

	// Emoji take the SVG path deliberately: sticker clips have no persistence in
	// either converter direction, so a native sticker vanishes on save.
	const shapeBody = ops.slice(
		ops.indexOf("export async function editorAddShape("),
		ops.indexOf("function shapeStyleFromArgs("),
	);
	assert.ok(
		shapeBody.includes("stickerAsSvg("),
		"an emoji must be added as a vector so it survives a save",
	);
	assert.ok(
		shapeBody.includes('syncGraphicsSideband(store, clip.id, "shape")'),
		"the tool must carry the shape's geometry into the side-band",
	);

	// Deleting media leaves clips pointing at nothing, so the tool has to say so
	// rather than quietly breaking the timeline.
	const projectBody = ops.slice(
		ops.indexOf("export async function editorSetProject("),
		ops.indexOf("function clipsUsingMedia("),
	);
	assert.ok(
		projectBody.includes("clipsUsingMedia(store, mediaId)"),
		"deleteMedia must check which clips reference the item",
	);
	assert.ok(
		projectBody.includes("args.force !== true"),
		"deleteMedia must refuse to orphan clips unless forced",
	);
	assert.ok(
		/replaceMediaAsset\(mediaId, file, undefined, \{ originalUrl: url \}\)/.test(projectBody),
		"replaceMedia must keep the media id and carry the new URL: a save writes each clip's src from it, and without it the template kept the old file",
	);
	assert.ok(
		projectBody.includes("previousUrl,") && /\n\t\t\t\turl,\n/.test(projectBody),
		"replaceMedia answers with the URL before and after",
	);
	{
		// Web: both Replace buttons upload first, through one helper.
		const inspector = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
		const assets = read("packages/actioneditor-editor/editor/inspector/ProjectAssetsSections.tsx");
		const helper = read("packages/actioneditor-editor/services/replace-media-file.ts");
		assert.ok(inspector.includes("replaceMediaWithFile(selectedClip.mediaId, file)"));
		assert.ok(assets.includes("replaceMediaWithFile(itemId, file)"));
		assert.ok(!/replaceMediaAsset\([^,)]+, file\)/.test(inspector + assets), "no bare replace without a URL");
		assert.ok(
			helper.indexOf("uploadAndPersistRecording(") < helper.indexOf(".replaceMediaAsset(") &&
				helper.includes("{ originalUrl: url }"),
			"the upload is awaited before the replace, and its URL goes on the item",
		);
		// Guests and local saves: the stored blob follows the replace.
		const storeSrc = readSource("packages/actioneditor-editor/stores/project-store.ts");
		const replaceBody = storeSrc.slice(
			storeSrc.indexOf("replaceMediaAsset: async ("),
			storeSrc.indexOf("renameMedia: async ("),
		);
		assert.ok(
			replaceBody.includes("saveMediaBlob(project.id, mediaId, file"),
			"a replaced file is stored under its media id, or a reload brings the old one back",
		);
	}
	assert.ok(
		projectBody.includes("addMergeEntry("),
		"bindMergeField must register the key in the template's merge list too",
	);

	// A caption export is the answer to 'give me the transcript', so it must be
	// reachable without an id.
	assert.deepEqual(
		enumOf("editor_captions_io", "op").includes("export"),
		true,
	);
	const captionOps = enumOf("editor_captions_io", "op");
	for (const op of ["import", "export", "list", "update", "updateGroup", "remove", "stylePreset"]) {
		assert.ok(captionOps.includes(op), `editor_captions_io must offer "${op}"`);
	}

	// Marker ops, including the read that makes the beat pass legible.
	const markerOps = enumOf("editor_add_marker", "op");
	for (const op of ["add", "update", "remove", "list"]) {
		assert.ok(markerOps.includes(op), `editor_add_marker must offer "${op}"`);
	}

	// Resizing the canvas rescales the layout; the description has to warn.
	const desc = tool("editor_set_project").description;
	assert.ok(
		/rescal/i.test(desc),
		"editor_set_project must warn that a resize rescales text and graphics",
	);
}

// ── editor_edit_clip and motion paths reach the clips the engines own ───────

{
	// A text/shape/svg/sticker clip is not on `timeline.tracks`, so the tools that
	// looked there answered "No clip <id>" and then listed only the media ids —
	// which reads as "your text clip does not exist" rather than "this tool
	// cannot see it". Motion path failed the same way on a star it could animate
	// perfectly well: the keyframe writer handles graphics, the timing lookup
	// ahead of it only knew text, SVG and media.
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");

	const timing = ops.slice(
		ops.indexOf("function findClipTiming("),
		ops.indexOf("/** A text/shape/svg/sticker clip by id"),
	);
	assert.ok(
		timing.includes("findEngineClip(store, clipId)"),
		"findClipTiming must cover every engine-owned kind, shapes and stickers included",
	);
	const engineLookup = ops.slice(
		ops.indexOf("function findEngineClip("),
		ops.indexOf("// ── lifecycle"),
	);
	for (const getter of [
		"getTextClip",
		"getShapeClip",
		"getSVGClip",
		"getStickerClip",
	]) {
		assert.ok(
			engineLookup.includes(`s.${getter}(clipId)`),
			`findEngineClip must look in ${getter}`,
		);
	}

	const resolve = ops.slice(
		ops.indexOf("async function requireClipTrack("),
		ops.indexOf("/** `id (kind)` for every clip"),
	);
	assert.ok(
		resolve.includes("findEngineClip(store, clipId)"),
		"requireClipTrack must resolve engine-owned clips, not just media",
	);
	assert.ok(
		resolve.includes("listEngineClipIds(store)"),
		"and name them in the error, or the list misleads about what exists",
	);

	// The ops that genuinely apply, and refusals by name for the ones that don't.
	const editBody = ops.slice(
		ops.indexOf("async function editEngineClip("),
		ops.indexOf("/** Retime an engine-owned clip"),
	);
	for (const op of ["delete", "duplicate", "move"]) {
		assert.ok(
			editBody.includes(`op === "${op}"`),
			`editor_edit_clip must handle "${op}" on an engine-owned clip`,
		);
	}
	assert.ok(
		editBody.includes("requireEngineClipOp(kind, op)") &&
			/function requireEngineClipOp\([\s\S]*?ENGINE_CLIP_REFUSALS\[op\]/.test(ops),
		"a media-only op must be refused with the reason it does not apply",
	);
	assert.ok(
		editBody.includes("writeEngineSideband(store, kind, clipId, null)"),
		"a deleted graphic must lose its side-band entry, or the save resurrects it",
	);
	// Timing is the half the save does not reconstruct for graphics.
	assert.ok(
		/applyEngineClipTiming[\s\S]*?writeEngineSideband\(store, kind, clipId, timing\)/.test(
			ops,
		),
		"a moved or trimmed graphic must carry its new timing into the side-band",
	);
	// Duplicating goes through the same creators editor_add_* uses, so the copy is
	// undoable and persisted like a fresh clip.
	const dupBody = ops.slice(
		ops.indexOf("async function duplicateEngineClip("),
		ops.indexOf("/** The `_shotstack` map that carries"),
	);
	for (const creator of [
		"createTextClip(",
		"createShapeClip(",
		"importSVG(",
		"createStickerClip(",
	]) {
		assert.ok(
			dupBody.includes(creator),
			`duplicate must build the copy with ${creator}`,
		);
	}
	assert.ok(
		dupBody.includes("shapeSidebandEntry(restored"),
		"a duplicated shape needs its own side-band entry at the source's size",
	);

	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	const retime = store.slice(
		store.lastIndexOf("updateEngineClipTiming: ("),
		store.lastIndexOf("// Text animation actions"),
	);
	assert.ok(
		retime.includes("beginPropertySnapshot(clipId)"),
		"retiming an engine-owned clip must be a single undoable step",
	);
	for (const update of [
		"updateTextClip(clipId, timing)",
		"updateShapeClip(clipId, timing)",
		"updateSVGClip(clipId, timing)",
		"updateStickerClip(clipId, timing)",
	]) {
		assert.ok(retime.includes(update), `updateEngineClipTiming needs ${update}`);
	}

	// An image has no source time: trim on one sets its timeline in and out, as
	// the editor's handles do, and never reaches the sharpened-slice rebuild.
	{
		const trimBody = ops.slice(
			ops.indexOf('case "trim": {'),
			ops.indexOf('case "trimToPlayhead": {'),
		);
		const imageAt = trimBody.indexOf('?.type === "image"');
		assert.ok(imageAt > 0, "trim has an image branch");
		assert.ok(
			imageAt < trimBody.indexOf("planClipExtendTrim("),
			"the image branch comes before the extend plan",
		);
		assert.ok(trimBody.includes("trimClip(clipId, 0, end - startTime)"));
		assert.ok(trimBody.includes('beginGroup("Trim image")'), "one undo step");
		assert.match(
			tool("editor_edit_clip").description,
			/for those and for images, trim's inPoint\/outPoint/,
		);
		assert.match(
			tool("editor_add_media").description,
			/audio-only \.mp4 is kind:"audio"/,
		);
	}

	// The schema has to say so, or an agent never tries.
	assert.match(
		tool("editor_edit_clip").description,
		/text, shape, svg and sticker clips accept delete, duplicate, move and trim/i,
		"editor_edit_clip must advertise which ops reach a graphic",
	);
	assert.match(
		String(
			(props("editor_edit_clip").clipId as { description?: string })
				?.description,
		),
		/text\/shape\/svg\/sticker/,
		"clipId must say it accepts more than a media id",
	);
}

// ── an image-only project has footage ───────────────────────────────────────
//
// `kind: "image"` lands on an image track, so a finished slideshow reported
// hasFootage: false plus a warning telling the agent footage was missing and not
// to save. The check is "is there visual media on the timeline", not "is there
// video".

{
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const state = ops.slice(
		ops.indexOf("export async function editorState()"),
		ops.indexOf("/**\n * Full, Inspector-level detail for one clip"),
	);
	assert.ok(
		/imageClipCount = tracks[\s\S]*?t\.type === "image"/.test(state),
		"editorState must count media clips on image tracks",
	);
	assert.ok(
		state.includes("visualClipCount = videoClipCount + imageClipCount"),
		"and treat video + image together as the timeline's visual content",
	);
	assert.ok(
		state.includes("hasFootage: visualClipCount > 0"),
		"hasFootage must follow the visual count, not the video count",
	);
	assert.ok(
		/if \(visualClipCount === 0\)/.test(state),
		"the missing-footage warning must only fire when there is no visual media at all",
	);
	assert.ok(
		state.includes("imageClipCount,"),
		"and the count has to be reported, so the caller can check the right one",
	);
	assert.match(
		tool("editor_state").description,
		/imageClipCount>=1 for an image\/slideshow build/,
		"editor_state must tell an agent that an image build is a valid one",
	);
	assert.ok(
		/countClipsOnTracksOfType\(store, "image"\)/.test(ops),
		"editor_add_media must report the count that an image add moves",
	);
}

// An audio-only .mp4 is a video by name and MIME type. What it holds is known
// only after import, so that is where editor_add_media decides: before a clip
// is made, with the same has-sound test the web editor can use.
{
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const a = ops.indexOf("const mediaId = await importAndGetMediaId(store, file);");
	const b = ops.indexOf("const clipId = await addClipAndGet(store, trackId, mediaId, start);");
	assert.ok(a > 0 && b > a, "editor_add_media imports, then places");
	const between = ops.slice(a, b);
	assert.ok(
		/kind === "audio" && !mediaItemHasSound\(imported\)/.test(between),
		"a file with no sound is refused for an audio track before a clip exists",
	);
	assert.ok(
		/kind === "video" && imported\?\.type === "audio"/.test(between),
		"a file with sound and no picture is refused as a video, and told to use audio",
	);
	assert.ok(
		(between.match(/deleteMedia\(mediaId\)/g) ?? []).length >= 2,
		"the refused import does not stay in the library",
	);
	assert.equal(mediaItemHasSound({ type: "audio" }), true);
	assert.equal(mediaItemHasSound({ type: "video", metadata: { channels: 2 } }), true);
	assert.equal(mediaItemHasSound({ type: "video", metadata: { channels: 0 } }), false);
	assert.equal(mediaItemHasSound({ type: "video" }), false);
	assert.equal(mediaItemHasSound(null), false);
}

console.log("content-tools: all assertions passed");
