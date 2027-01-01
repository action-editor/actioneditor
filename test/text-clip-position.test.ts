/**
 * Opening and saving a template leaves its text where it was.
 *
 * Loading moved left- and right-aligned text from the centre of its box to the
 * aligned edge, and saving did not move it back, so each cycle walked the clip
 * half a box sideways with no edit. Measured in production: x -0.278, -0.667,
 * -1.056 for an 840-wide clip on a 1080 canvas, and as far as -11.17.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { textClipLiveToSaved, textClipSavedToLive } from "../lib/editor/text-clip-position";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";

const log = console.log;
console.log = () => {}; // The converter logs every clip.

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
const CANVAS = 1080;

const textClip = (id: string, position: string, offset: { x: number; y: number }, horizontal: string, width = 840) => ({
	id,
	start: 0,
	length: 5,
	position,
	offset,
	asset: {
		type: "text",
		text: id,
		width,
		font: { family: "Inter", size: 60, color: "#ffffff", weight: "700" },
		align: { horizontal, vertical: "center" },
	},
});

const template = (clips: unknown[]): any => ({
	output: { fps: 30, format: "mp4", size: { width: CANVAS, height: 1920 } },
	merge: [],
	timeline: { background: "#000000", tracks: clips.map((clip) => ({ clips: [clip] })) },
});

/** One open and save, through the real converter; `move` stands in for a drag. */
function cycle(edit: unknown, move?: (live: { x: number; y: number }) => void): any {
	const project: any = shotstackToOpenReel(edit as never, { projectName: "t", projectId: "t" });
	const data = project._shotstack.textClipData as Record<string, any>;
	for (const clip of Object.values(data)) {
		const box = { textAlign: clip.textAlign, maxWidth: clip.maxWidth, canvasWidth: CANVAS };
		const live = textClipSavedToLive(clip.position, box);
		move?.(live);
		clip.position = textClipLiveToSaved(live, box);
	}
	return JSON.parse(JSON.stringify(openReelToShotstack(project)));
}

const clipsOf = (edit: any) =>
	Object.fromEntries(
		edit.timeline.tracks.flatMap((t: any) => t.clips).map((c: any) => [c.asset.text, c]),
	) as Record<string, any>;

// The two directions undo each other, and the shift is the one that was measured.
{
	const box = { textAlign: "left", maxWidth: 840, canvasWidth: CANVAS };
	const live = textClipSavedToLive({ x: -0.278, y: -0.25 }, box);
	near(live.x, -0.278 + 0.5 - 840 / 2160, "left text is held at its box's left edge");
	near(live.y, 0.25, "y has no shift");
	const back = textClipLiveToSaved(live, box);
	near(back.x, -0.278, "x comes back");
	near(back.y, -0.25, "y comes back");

	near(textClipSavedToLive({ x: 0, y: 0 }, { ...box, textAlign: "right" }).x, 0.5 + 840 / 2160, "right text holds its right edge");
	near(textClipSavedToLive({ x: 0, y: 0 }, { ...box, textAlign: "center" }).x, 0.5, "centred text has no shift");
	near(textClipSavedToLive({ x: 0, y: 0 }, { ...box, maxWidth: undefined }).x, 0.5, "no box, no shift");
	near(textClipSavedToLive(undefined, box).y, 0.5, "a clip with no position sits in the middle");
}

// Five cycles through the real converter change nothing, for each alignment and anchor.
{
	const first = template([
		textClip("left", "left", { x: 0.222, y: -0.25 }, "left"),
		textClip("cornerLeft", "bottomLeft", { x: 0.222, y: 0.14 }, "left"),
		textClip("right", "right", { x: -0.15, y: 0.1 }, "right"),
		textClip("centre", "center", { x: 0.1, y: 0.1 }, "center"),
		textClip("narrow", "left", { x: 0.1, y: 0 }, "left", 200),
	]);
	const start = clipsOf(cycle(first));
	let edit = first;
	for (let i = 0; i < 5; i++) edit = cycle(edit);
	const end = clipsOf(edit);
	for (const [id, before] of Object.entries(start)) {
		assert.equal(end[id].position, before.position, `${id} keeps its anchor`);
		near(end[id].offset?.x ?? 0, before.offset?.x ?? 0, `${id} stays put across`);
		near(end[id].offset?.y ?? 0, before.offset?.y ?? 0, `${id} stays put down`);
	}
	near(end.left.offset.x, 0.222, "the authored offset survives");
	assert.equal(end.cornerLeft.position, "bottom", "a corner anchor is written as its row");
	near(end.cornerLeft.offset.x, -0.5 + 0.222, "at the corner it named");
}

// A corner anchor reads as its row and its column at once, and is written back
// as the row plus an offset that reads the same.
{
	const first = template([
		textClip("tr", "topRight", { x: -0.1, y: -0.1 }, "right"),
		textClip("bl", "BottomLeft", { x: 0.05, y: 0.05 }, "left"),
	]);
	const once = clipsOf(cycle(first));
	assert.equal(once.tr.position, "top");
	near(once.tr.offset.x, 0.5 - 0.1, "the right column plus the offset");
	near(once.tr.offset.y, -0.1, "the row offset as written");
	assert.equal(once.bl.position, "bottom");
	near(once.bl.offset.x, -0.5 + 0.05, "any casing");
	const thrice = clipsOf(cycle(cycle(cycle(first))));
	near(thrice.tr.offset.x, once.tr.offset.x, "and stays");
	near(thrice.bl.offset.x, once.bl.offset.x, "both of them");
}

// Far out on the top and bottom rows, where a written `bottomLeft` used to read
// back with no horizontal anchor and jump half a canvas.
{
	const first = template([
		textClip("farLeft", "bottom", { x: -0.4, y: 0.14 }, "left"),
		textClip("farRight", "top", { x: 0.4, y: -0.14 }, "right"),
	]);
	let edit = first;
	for (let i = 0; i < 3; i++) edit = cycle(edit);
	const end = clipsOf(edit);
	assert.equal(end.farLeft.position, "bottom");
	near(end.farLeft.offset.x, -0.4, "the far-left clip stays");
	assert.equal(end.farRight.position, "top");
	near(end.farRight.offset.x, 0.4, "the far-right clip stays");
}

// A real move still lands, and only once.
{
	const first = template([textClip("left", "left", { x: 0.222, y: -0.25 }, "left")]);
	const canvasX = (clip: any) =>
		(clip.position.includes("left") ? -0.5 : clip.position.includes("right") ? 0.5 : 0) + (clip.offset?.x ?? 0);
	const before = canvasX(clipsOf(cycle(first)).left);
	const moved = cycle(first, (live) => {
		live.x += 0.1;
	});
	near(canvasX(clipsOf(moved).left), before + 0.1, "a drag moves the clip by the drag");
	near(canvasX(clipsOf(cycle(cycle(moved))).left), before + 0.1, "and it stays there");
}

// Both loads build their titles with the one function that uses the pair, and
// both saves go through the one record builder that uses it. Loading and saving
// each had two copies; the saving ones missed the shift, which is how this went
// unseen, and the two loads later drifted apart the same way.
{
	const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
	const host = read("app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx");
	const headless = read("lib/editor/reconstruct-template-graphics.ts");
	const automation = read("lib/editor/automation.ts");
	const loader = read("lib/editor/engine-clips-from-sideband.ts");

	const sideband = read("lib/editor/sideband/text-clip.ts");

	assert.match(loader, /textClipSavedToLive\(textPos,/, "the shared load");
	assert.match(host, /reconstructTemplateGraphics\(orProject as never,/, "the editor's load");
	assert.match(host, /buildProjectEdit\(/, "the editor's save");
	assert.match(read("lib/editor/project-edit.ts"), /textClipSidebandRecord\(/, "what the editor's save writes");
	assert.match(headless, /engineClipsFromSideband\(orProject,/, "the headless load");
	assert.match(automation, /textClipSidebandRecord\(/, "the automation save");
	assert.match(sideband, /textClipLiveToSaved\(tc\.transform\.position,/, "the record builder's save");
	for (const [name, source] of [
		["host", host],
		["headless", headless],
		["automation", automation],
		["sideband", sideband],
		["loader", loader],
	] as const) {
		assert.ok(!source.includes("/ (2 * cw)"), `${name}: no private copy of the shift`);
		assert.ok(!source.includes("tc.transform.position.x - 0.5"), `${name}: no private copy of the save`);
	}
}

console.log = log;
console.log("text-clip-position.test.ts: all assertions passed");
