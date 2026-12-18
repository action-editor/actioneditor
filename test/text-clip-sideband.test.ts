/**
 * Every save builds a text clip's side-band record the same way.
 *
 * A title added from the timeline had no record, and the export drops a record
 * with no original asset, so the editor's Save lost it while the pipeline save
 * kept it. The box width never went back into the file, so a resized box came
 * back at its old width, and the saved centre had been computed for the new one.
 */

import assert from "node:assert/strict";
import { reflowLoadedTextClips, textClipFromSideband } from "../lib/editor/engine-clips-from-sideband";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";
import { textClipSavedToLive } from "../lib/editor/text-clip-position";
import { fallbackTextBoxWidth, textClipSidebandRecord, type LiveTextClipLike } from "../lib/editor/sideband/text-clip";

const log = console.log;
console.log = () => {}; // The converter logs every clip.

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
const CANVAS = { width: 1080, height: 1920 };

const template = (clips: unknown[]): any => ({
	output: { fps: 30, format: "mp4", size: { ...CANVAS } },
	merge: [],
	timeline: { background: "#000000", tracks: clips.map((clip) => ({ clips: [clip] })) },
});

const textClip = (text: string, horizontal: string, width?: number) => ({
	start: 0,
	length: 5,
	position: "left",
	offset: { x: 0.222, y: 0 },
	asset: {
		type: "text",
		text,
		...(width ? { width } : {}),
		font: { family: "Inter", size: 60, color: "#ffffff" },
		align: { horizontal, vertical: "center" },
	},
});

const importEdit = (edit: unknown) =>
	shotstackToOpenReel(edit as never, { projectName: "t", projectId: "t" }) as any;

/** The live clip the editor builds from a record: the load half of the host. */
function liveFromRecord(id: string, record: Record<string, any>): LiveTextClipLike {
	const isAbsolute = record.absolutePosition === true;
	let textAlign: string = record.textAlign || "center";
	const mw = record.maxWidth as number | undefined;
	const { x, y } = isAbsolute
		? { x: record.position.x, y: record.position.y }
		: textClipSavedToLive(record.position, { textAlign, maxWidth: mw, canvasWidth: CANVAS.width });
	if (!mw && !isAbsolute) textAlign = "center";
	let maxWidth = mw;
	if (!maxWidth) {
		maxWidth = fallbackTextBoxWidth(x, textAlign, CANVAS.width);
		record.fallbackMaxWidth = maxWidth;
	}
	return {
		id,
		trackId: record.trackId,
		startTime: record.startTime,
		duration: record.duration,
		text: record.text,
		style: { ...record, textAlign, maxWidth },
		transform: { position: { x, y }, scale: { x: 1, y: 1 }, opacity: 1, rotation: 0 },
	};
}

const exported = (project: any) => JSON.parse(JSON.stringify(openReelToShotstack(project)));
const textClipsOf = (edit: any) =>
	edit.timeline.tracks.flatMap((t: any) => t.clips).filter((c: any) => c.asset?.type === "text");

// A title the editor made, with no record yet, is saved.
{
	const project = importEdit(template([textClip("imported", "left", 840)]));
	const trackId = Object.values<any>(project._shotstack.textClipData)[0].trackId;
	const fresh: LiveTextClipLike = {
		id: "new-title",
		trackId,
		startTime: 3,
		duration: 2,
		text: "New title",
		style: { fontFamily: "Inter", fontSize: 48, color: "#ffffff", textAlign: "left", maxWidth: 500 },
		transform: { position: { x: 0.2, y: 0.4 }, scale: { x: 1, y: 1 }, opacity: 1, rotation: 0 },
	};
	const record = textClipSidebandRecord(fresh, undefined, CANVAS);
	assert.equal((record.originalAsset as any).type, "text", "a text asset is made up for it");
	assert.equal((record.originalAsset as any).align.horizontal, "left");
	project._shotstack.textClipData["new-title"] = record;

	const out = exported(project);
	const saved = textClipsOf(out).find((c: any) => c.asset.text === "New title");
	assert.ok(saved, "the export carries the new title");
	assert.equal(saved.start, 3, "at its time");
	assert.equal(saved.length, 2);
	assert.equal(saved.asset.width, 500, "with its box");

	const back = importEdit(out);
	const again = Object.values<any>(back._shotstack.textClipData).find((r) => r.text === "New title");
	const live = textClipSavedToLive(again.position, { textAlign: again.textAlign, maxWidth: again.maxWidth, canvasWidth: CANVAS.width });
	near(live.x, 0.2, "and reopens where it was");
	near(live.y, 0.4, "down too");
}

// A resized box keeps its new width and its edge, across the save and the open.
{
	const project = importEdit(template([textClip("wide", "left", 840)]));
	const [id, record] = Object.entries<any>(project._shotstack.textClipData)[0];
	const live = liveFromRecord(id, record);
	const edgeBefore = live.transform.position.x;
	live.style.maxWidth = 400;
	project._shotstack.textClipData[id] = textClipSidebandRecord(live, record, CANVAS);

	const out = exported(project);
	const clip = textClipsOf(out)[0];
	assert.equal(clip.width ?? clip.asset.width, 400, "the file carries the new width");

	const back = importEdit(out);
	const [, reopened] = Object.entries<any>(back._shotstack.textClipData)[0];
	assert.equal(reopened.maxWidth, 400);
	near(textClipSavedToLive(reopened.position, { textAlign: "left", maxWidth: 400, canvasWidth: CANVAS.width }).x, edgeBefore, "the left edge did not move");
}

// A clip saved with no box stays without one while the load's box is untouched.
{
	const project = importEdit(template([textClip("free", "left")]));
	const [id, record] = Object.entries<any>(project._shotstack.textClipData)[0];
	assert.equal(record.maxWidth, undefined, "no box on the way in");
	const live = liveFromRecord(id, record);
	assert.equal(live.style.textAlign, "center", "a widthless clip reads centred");
	assert.ok(typeof record.fallbackMaxWidth === "number" && live.style.maxWidth === record.fallbackMaxWidth, "the load remembered the box it made up");

	project._shotstack.textClipData[id] = textClipSidebandRecord(live, record, CANVAS);
	const out = exported(project);
	const clip = textClipsOf(out)[0];
	assert.equal(clip.width, undefined, "no box on the way out either");
	assert.equal(clip.asset.width, undefined);
	near(clip.offset.x, 0.222, "and the clip has not moved");
	assert.equal(clip.position, "left");

	// Asking the same clip to read from its left edge needs a box to hold, so
	// the made-up one is written and the next open lands the text where this
	// save put it.
	const project2 = importEdit(template([textClip("free", "left")]));
	const [id2, record2] = Object.entries<any>(project2._shotstack.textClipData)[0];
	const live2 = liveFromRecord(id2, record2);
	live2.style.textAlign = "left";
	project2._shotstack.textClipData[id2] = textClipSidebandRecord(live2, record2, CANVAS);
	const out2 = exported(project2);
	const clip2 = textClipsOf(out2)[0];
	assert.equal(clip2.asset.width, live2.style.maxWidth, "the box is written once an edge has to hold");
	const back2 = importEdit(out2);
	const [, reopened2] = Object.entries<any>(back2._shotstack.textClipData)[0];
	near(
		textClipSavedToLive(reopened2.position, { textAlign: reopened2.textAlign, maxWidth: reopened2.maxWidth, canvasWidth: CANVAS.width }).x,
		live2.transform.position.x,
		"and the edge is where it was shown",
	);
}

// The loads' own builder, for the blocks below (lib/editor/engine-clips-from-sideband.ts).
const reopenedLive = (edit: unknown): Array<[string, Record<string, any>, any]> => {
	const p = importEdit(edit);
	return Object.entries<any>(p._shotstack.textClipData).map(([id, rec]) => [
		id,
		rec,
		textClipFromSideband(id, rec, CANVAS),
	]);
};

// A left-aligned line with no box keeps its alignment and its left edge. The
// load reads a widthless clip as centred on its position, so "left at 0.08"
// came back centred on 0.08 with half of it off the frame. It is saved with the
// box the load would make for it, from its edge to the right side.
{
	const project = importEdit(template([textClip("imported", "left", 840)]));
	const trackId = Object.values<any>(project._shotstack.textClipData)[0].trackId;
	const line: LiveTextClipLike = {
		id: "left-line",
		trackId,
		startTime: 0,
		duration: 4,
		text: "A left-aligned line",
		style: { fontFamily: "Inter", fontSize: 48, color: "#ffffff", textAlign: "left" },
		transform: { position: { x: 0.08, y: 0.86 }, scale: { x: 1, y: 1 }, opacity: 1, rotation: 0 },
	};
	const record = textClipSidebandRecord(line, undefined, CANVAS);
	assert.equal(record.maxWidth, fallbackTextBoxWidth(0.08, "left", CANVAS.width), "saved with the made-up box");
	project._shotstack.textClipData[line.id] = record;
	const [, , live] = reopenedLive(exported(project)).find(([id]) => id === "left-line") ?? [];
	assert.ok(live, "the line is in the reopened template");
	assert.equal(live.style.textAlign, "left", "still left-aligned");
	near(live.transform.position.x, 0.08, "its left edge where it was");
	near(live.transform.position.y, 0.86, "at the same height");

	// A centred clip with no box stays widthless, as before.
	const centred = textClipSidebandRecord({ ...line, id: "centred", style: { ...line.style, textAlign: "center" } }, undefined, CANVAS);
	assert.equal(centred.maxWidth, undefined);
}

// Keyframes are saved and read back; removing them all clears them, rather than
// leaving the last save's in the spread of the record.
{
	const project = importEdit(template([textClip("imported", "center", 840)]));
	const [id, rec] = Object.entries<any>(project._shotstack.textClipData)[0];
	const live = textClipFromSideband(id, rec, CANVAS) as unknown as LiveTextClipLike & { keyframes: unknown[] };
	const keyframes = [
		{ id: "k1", time: 0, property: "opacity", value: 0, easing: "linear" },
		{ id: "k2", time: 1, property: "opacity", value: 1, easing: "ease-out" },
	];
	project._shotstack.textClipData[id] = textClipSidebandRecord({ ...live, keyframes }, rec, CANVAS);
	const saved = exported(project);
	const [[, rec2, live2]] = reopenedLive(saved);
	assert.deepEqual(live2.keyframes, keyframes, "keyframes come back");

	const p2 = importEdit(saved);
	p2._shotstack.textClipData[id] = textClipSidebandRecord({ ...live2, keyframes: [] }, rec2, CANVAS);
	const [[, , live3]] = reopenedLive(exported(p2));
	assert.deepEqual(live3.keyframes, [], "and an emptied list stays empty");
}

// An animation the author removed stays removed. The import reads a ShotStack
// asset's preset into the record and the export writes the record's back, so a
// removed typewriter returned on the next open.
{
	const typed = {
		...textClip("typed", "center", 840),
		transform: { rotate: { angle: 8 } },
		asset: { ...textClip("typed", "center", 840).asset, animation: { preset: "typewriter", duration: 1.5 } },
	};
	const project = importEdit(template([typed]));
	const [id, rec] = Object.entries<any>(project._shotstack.textClipData)[0];
	const live = textClipFromSideband(id, rec, CANVAS) as any;
	assert.equal(live.animation?.preset, "typewriter", "the import reads it");
	assert.equal(live.transform.rotation, 8);

	// Kept: the asset keeps it.
	project._shotstack.textClipData[id] = textClipSidebandRecord(live, rec, CANVAS);
	assert.equal(textClipsOf(exported(project))[0].asset.animation.preset, "typewriter");

	// Removed (the inspector sets preset "none") and turned back to 0.
	const removed = { ...live, animation: { ...live.animation, preset: "none" }, transform: { ...live.transform, rotation: 0 } };
	project._shotstack.textClipData[id] = textClipSidebandRecord(removed, rec, CANVAS);
	const out = textClipsOf(exported(project))[0];
	assert.equal(out.asset.animation, undefined, "the removed animation is not written");
	assert.equal(out.transform, undefined, "a rotation back at 0 is not written either");
	const [[, , back]] = reopenedLive(template([out]));
	assert.equal(back.animation, undefined);
	assert.equal(back.transform.rotation, 0);
}

// A shape on the top row stays on the top row.
{
	const shape = {
		start: 0,
		length: 5,
		position: "top",
		offset: { x: 0.1, y: 0.1 },
		asset: { type: "shape", shape: "rectangle", fill: { color: "#ff0000" }, rectangle: { width: 200, height: 100 } },
	};
	const project = importEdit(template([shape]));
	const out = exported(project);
	const clip = out.timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.asset?.type === "shape");
	assert.equal(clip.position, "top", "the anchor is written as it was read");
	near(clip.offset.x, 0.1, "with its offset");
	near(clip.offset.y, 0.1, "both ways");
}

// A push from the load's reflow is not saved. ShotStack's gallery "Local News
// Intro": "ON THE GROUND IN" arrives while "My Media Company" is still up, a
// {{ CITY }} title shares that stretch, so the reflow pushed the company name
// down on open, and the editor's Save wrote it there.
{
	const record = (text: string, y: number, start: number, length: number, extra: Record<string, unknown> = {}) => ({
		text,
		startTime: start,
		duration: length,
		position: { x: 0, y },
		absolutePosition: false,
		scale: 1,
		opacity: 1,
		fontSize: 80,
		lineHeight: 1.2,
		textAlign: "center",
		maxWidth: 900,
		originalAsset: { type: "rich-text", text },
		originalClip: {},
		...extra,
	});
	const records: Record<string, any> = {
		ground: record("ON THE GROUND IN", 0.031, 8.34, 5.72),
		company: record("My Media Company", 0.079, 0.24, 9.76),
		city: record("{{ CITY }}", 0.2, 8.47, 5.78, { originalAsset: { type: "rich-text", text: "{{ CITY }}" } }),
	};
	const live: any[] = Object.entries(records).map(([id, data]) => ({ ...textClipFromSideband(id, data, CANVAS), trackId: "t" }));
	reflowLoadedTextClips(live, records, CANVAS.height, null);
	const company = live.find((c) => c.id === "company")!;
	assert.ok(company.transform.position.y > 0.579 + 1e-6, "the reflow does push it on screen");

	const saved = textClipSidebandRecord(company as LiveTextClipLike, records.company, CANVAS);
	near((saved.position as any).y, 0.079, "the save keeps the author's height");

	// Moved by hand after the open: that is where it goes.
	const moved = { ...company, transform: { ...company.transform, position: { ...company.transform.position, y: 0.7 } } };
	near((textClipSidebandRecord(moved as LiveTextClipLike, records.company, CANVAS).position as any).y, 0.2, "a move is saved");

	// A second save in the session, from the first save's record, still keeps it.
	near((textClipSidebandRecord(company as LiveTextClipLike, saved, CANVAS).position as any).y, 0.079, "and again");
}

console.log = log;
console.log("text-clip-sideband.test.ts: all assertions passed");
