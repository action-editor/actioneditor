/**
 * Footage keeps its look through a save and an open when nobody set its fit.
 *
 * The renderer draws footage on a video track with no fit contained, whole and
 * centred (normalizeCanvasFit), and a save wrote no fit for it. The converter
 * read a missing fit as "cover", ShotStack's crop, so a vertical clip dropped
 * into a wide project showed as a column with bars and came back filling the
 * frame. Footage has honoured its fit since ec5f60ebb (2026-11-06 17:05);
 * before that it always contained, so the flip dates from then.
 *
 * Now a save writes the fit footage was drawn with, and a missing fit on
 * footage the editor's save wrote is read as unset, so a row saved before this
 * opens as it drew. That save is known by its row marker (since 2026-11-19) or
 * by the clip id it has stamped since 2026-11-06 10:01 with no timing or merge
 * marker beside it, since the composer and the bulk generator stamp ids only
 * with those. A template written anywhere else, and those writers' clips, keep
 * ShotStack's crop. Stills and pictures placed in a box drew the same either
 * way and still do.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { openReelToShotstack, type ShotstackEdit, shotstackToOpenReel } from "../lib/template/converter";
import { mediaCanvasBox } from "../packages/actioneditor-core/src/video/fit-box";

// biome-ignore lint/suspicious/noExplicitAny: converter projects are read deep in the checks.
type Json = Record<string, any>;

const CANVAS = { width: 1920, height: 1080 };
/** A phone clip in a wide project: contain and cover differ most. */
const VERTICAL = { width: 1080, height: 1920 };
const SRC = "https://cdn.test/harbor-vertical.mp4";
const STILL = "https://cdn.test/poster.png";

const realLog = console.log;
function quiet<T>(fn: () => T): T {
	console.log = () => {};
	try {
		return fn();
	} finally {
		console.log = realLog;
	}
}

const open = (edit: ShotstackEdit): Json => quiet(() => shotstackToOpenReel(edit, { projectId: "fit-test" })) as Json;
const save = (project: Json): ShotstackEdit => quiet(() => openReelToShotstack(project as never));

const editOf = (clip: Json): ShotstackEdit =>
	({
		timeline: { tracks: [{ clips: [clip] }] },
		output: { size: CANVAS },
	}) as unknown as ShotstackEdit;

/** The first clip on the timeline, its row and its file. */
function firstClip(project: Json) {
	const track = project.timeline.tracks.find((t: Json) => t.clips.length > 0);
	const clip = track.clips[0];
	const item = project.mediaLibrary.items.find((m: Json) => m.id === clip.mediaId);
	return { track, clip, item };
}

/** Where the picture lands, as the preview and the export draw it. */
function drawn(project: Json, source = VERTICAL) {
	const { track, clip, item } = firstClip(project);
	return mediaCanvasBox({
		transform: clip.transform,
		source,
		canvas: CANVAS,
		trackType: track.type,
		mediaType: item?.type,
	});
}

/**
 * Footage as the editor adds it (a drop, Add to timeline): no fit and no saved
 * clip record behind it. `keepRecord` keeps the record, for a clip whose box
 * rides on it.
 */
function addedInEditor(asset: Json, extra: Json = {}, keepRecord = false): Json {
	const project = open(editOf({ asset, start: 0, length: 5, fit: "contain", ...extra }));
	const { clip } = firstClip(project);
	delete clip.transform.fitMode;
	if (!keepRecord) delete project._shotstack?.rawClipData?.[clip.id];
	return project;
}

const contained = { x: 656.3, y: 0, width: 607.5, height: 1080 };

test("footage added with no fit opens as it drew: whole and centred", () => {
	const session = addedInEditor({ type: "video", src: SRC });
	assert.deepEqual(drawn(session), contained, "the editor draws it contained");
	const edit = save(session);
	const savedClip = edit.timeline.tracks[0].clips[0] as Json;
	assert.equal(savedClip.fit, "contain", "the save writes the fit it was drawn with");
	const reopened = open(edit);
	assert.deepEqual(drawn(reopened), contained, "and it opens as it drew, not filling the frame");
	assert.deepEqual(drawn(open(save(reopened))), contained, "and again after a second save");
});

test("a row saved before this, with the editor's clip id and no fit, opens as it drew before that save", () => {
	const older = editOf({ id: "clip-older-1", asset: { type: "video", src: SRC }, start: 0, length: 5 });
	assert.deepEqual(drawn(open(older)), contained);
	assert.equal(firstClip(open(older)).clip.transform.fitMode, undefined, "the fit stays unset, as it was");
	const resaved = save(open(older));
	assert.equal((resaved.timeline.tracks[0].clips[0] as Json).fit, "contain", "a save of it writes what it draws");
});

test("a template written elsewhere keeps ShotStack's crop for a missing fit", () => {
	const plain = editOf({ asset: { type: "video", src: SRC }, start: 0, length: 5 });
	const project = open(plain);
	assert.equal(firstClip(project).clip.transform.fitMode, "cover");
	const box = drawn(project);
	assert.equal(box?.width, 1920, "it fills the frame's width");
	assert.ok((box?.height ?? 0) > 1080, "and overflows its height, as ShotStack renders crop");
	assert.equal((save(project).timeline.tracks[0].clips[0] as Json).fit, "cover");
});

test("footage the editor saved with a row marker opens as it drew, a merge binding or not", () => {
	const saved = (extra: Json) =>
		editOf({
			id: "clip-since-1119",
			asset: { type: "video", src: SRC },
			start: 0,
			length: 5,
			openreelTrack: { id: "row-1", name: "Video 1" },
			...extra,
		});
	assert.deepEqual(drawn(open(saved({}))), contained);
	assert.deepEqual(drawn(open(saved({ openreelMerge: { key: "CLIP_SRC" } }))), contained, "bound to a merge field");
});

test("a clip the composer or the bulk generator gave an id keeps ShotStack's crop", async () => {
	const { compiledToEdit } = await import("../lib/template/components/build-edit");
	const { ensureFootageSlot } = await import("../lib/bulk-generate/run-merge");
	const covers = (edit: ShotstackEdit, what: string) => {
		const project = open(edit);
		const { clip } = firstClip(project);
		assert.equal(clip.transform.fitMode, "cover", `${what}: the fit reads as before`);
		const box = drawn(project);
		assert.ok((box?.height ?? 0) >= 1080 && (box?.width ?? 0) >= 1920, `${what}: and it fills the frame`);
	};

	// The composer: an id beside a merge marker, its fit on the asset.
	const composed = compiledToEdit(
		[
			{
				kind: "footage_only",
				duration: 5,
				background: "#000000",
				mergeKeys: ["CLIP_SRC"],
				clips: [
					{
						id: "md-1",
						trackHint: "video",
						slotKey: "CLIP_SRC",
						mergeKey: "CLIP_SRC",
						start: 0,
						duration: 5,
						zone: { x: 0, y: 0, w: 1, h: 1 },
						kind: "video",
						src: SRC,
					},
				],
			},
		],
		"16:9",
	) as unknown as ShotstackEdit;
	const composedClip = composed.timeline.tracks.flatMap((t) => t.clips).find((c) => (c as Json).asset?.type === "video") as Json;
	assert.ok(composedClip?.id && composedClip.openreelMerge && composedClip.fit === undefined, "the composer stamps an id and no clip fit");
	covers({ ...composed, timeline: { ...composed.timeline, tracks: [{ clips: [composedClip] }] } } as ShotstackEdit, "composer");

	// The bulk generator binds a template's only footage: an id and markers on a clip written elsewhere.
	const external = editOf({ asset: { type: "video", src: SRC }, start: 0, length: 5 });
	ensureFootageSlot(external as never);
	const bound = external.timeline.tracks[0].clips[0] as Json;
	assert.equal(bound.id, "footage", "the slot stamps an id on it");
	covers(external, "bulk footage slot on a clip from elsewhere");

	// And the slot it adds when there is none: its fit on the asset.
	const empty = { timeline: { tracks: [] }, output: { size: CANVAS } } as unknown as ShotstackEdit;
	ensureFootageSlot(empty as never);
	const added = empty.timeline.tracks.flatMap((t) => t.clips)[0] as Json;
	assert.equal(added.asset.fit, "cover");
	covers({ ...empty, timeline: { tracks: [{ clips: [{ ...added, asset: { ...added.asset, src: SRC } }] }] } } as ShotstackEdit, "bulk footage slot");
});

test("a picture's fit reads as before", () => {
	const project = open(editOf({ id: "pic-1", asset: { type: "image", src: STILL }, start: 0, length: 5 }));
	assert.equal(firstClip(project).clip.transform.fitMode, "cover");
});

test("a fit set in the editor round-trips", () => {
	for (const fit of ["contain", "cover", "stretch", "none"] as const) {
		const session = addedInEditor({ type: "video", src: SRC });
		firstClip(session).clip.transform.fitMode = fit;
		const before = drawn(session);
		const reopened = open(save(session));
		assert.equal(firstClip(reopened).clip.transform.fitMode, fit, fit);
		assert.deepEqual(drawn(reopened), before, `${fit} draws the same after the open`);
	}
});

test("a picture placed in a box with no fit still covers its box", () => {
	const zone = { x: 0.1, y: 0.1, w: 0.4, h: 0.5 };
	const session = addedInEditor({ type: "video", src: SRC }, { openreelZone: zone }, true);
	assert.deepEqual(firstClip(session).clip.transform.fitBox, zone);
	const before = drawn(session);
	const coverInBox = mediaCanvasBox({
		transform: { ...firstClip(session).clip.transform, fitMode: "cover" },
		source: VERTICAL,
		canvas: CANVAS,
		trackType: "video",
		mediaType: "video",
	});
	assert.deepEqual(before, coverInBox, "an unset fit covers the box");
	const edit = save(session);
	assert.equal((edit.timeline.tracks[0].clips[0] as Json).fit, undefined, "nothing is written for it");
	assert.deepEqual(drawn(open(edit)), before, "and it opens covering the box");
	const older = editOf({ id: "clip-older-2", asset: { type: "video", src: SRC }, start: 0, length: 5, openreelZone: zone });
	assert.deepEqual(drawn(open(older)), before, "a row saved before this too");
});

test("a still draws contained whatever its saved fit, and its save is unchanged", () => {
	const session = addedInEditor({ type: "image", src: STILL });
	const before = drawn(session, VERTICAL);
	assert.deepEqual(before, contained);
	const edit = save(session);
	assert.equal((edit.timeline.tracks[0].clips[0] as Json).fit, undefined, "a still's save writes no fit, as before");
	assert.deepEqual(drawn(open(edit), VERTICAL), before);
	const plain = editOf({ asset: { type: "image", src: STILL }, start: 0, length: 5 });
	assert.deepEqual(drawn(open(plain), VERTICAL), before, "a still from elsewhere, read as cover, still contains");
});
