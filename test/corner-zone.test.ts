/**
 * A logo authored for a corner lands in that corner.
 *
 * The composer wrote the brand logo at `topRight` and image-to-template its logo
 * at `bottomLeft`. The reader matches `left` and `right` in lowercase only, so
 * both loaded at the centre of their row. They are placed by zone now, which
 * needs no knowledge of the logo's size.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cornerZone } from "../lib/editor/corner-zone";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";

const log = console.log;
console.log = () => {};

const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-9, `${what}: ${a} vs ${b}`);
// Zones are rounded to four decimals, so pixel sizes agree to under a pixel.
const nearPx = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1, `${what}: ${a} vs ${b}`);

// The box is square in pixels, inset from the two edges it names.
{
	const portrait = { width: 1080, height: 1920 };
	const tr = cornerZone("topRight", portrait, 0.12, 0.06);
	nearPx(tr.w * portrait.width, tr.h * portrait.height, "square in pixels");
	near(tr.w, 0.12, "a side of the shorter edge");
	near(tr.x + tr.w, 1 - 0.06, "flush with the right inset");
	near(tr.y, 0.06, "and the top inset");

	const bl = cornerZone("bottomLeft", { width: 1920, height: 1080 }, 0.18, 0.06);
	near(bl.x, 0.06, "left inset");
	near(bl.y + bl.h, 1 - 0.06, "bottom inset");
	near(bl.h, 0.18, "a side of the shorter edge, landscape");
	nearPx(bl.w * 1920, bl.h * 1080, "square in pixels, landscape");
	assert.ok(bl.x >= 0 && bl.y >= 0 && bl.x + bl.w <= 1 && bl.y + bl.h <= 1, "inside the canvas");
}

// Through the converter: the zone becomes the clip's fit box with no offset of
// its own, and survives a save.
{
	const zone = cornerZone("topRight", { width: 1080, height: 1920 }, 0.12, 0.06);
	const edit: any = {
		output: { fps: 30, format: "mp4", size: { width: 1080, height: 1920 } },
		merge: [],
		timeline: {
			background: "#000000",
			tracks: [
				{
					clips: [
						{
							start: 0,
							length: 5,
							position: "center",
							fit: "contain",
							scale: 1,
							openreelZone: zone,
							asset: { type: "image", src: "https://ex.test/logo.png" },
						},
					],
				},
			],
		},
	};
	const project: any = shotstackToOpenReel(edit, { projectName: "t", projectId: "t" });
	const clip = project.timeline.tracks.flatMap((t: any) => t.clips)[0];
	assert.deepEqual(clip.transform.fitBox, zone, "the zone is the fit box");
	near(clip.transform.position.x, 0, "no offset from the box");
	near(clip.transform.position.y, 0, "either way");
	assert.equal(clip.transform.fitMode, "contain");

	const out: any = JSON.parse(JSON.stringify(openReelToShotstack(project)));
	const saved = out.timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.asset?.type === "image");
	assert.deepEqual(saved.openreelZone, zone, "the zone is saved");
	assert.equal(saved.position ?? "center", "center");
	assert.ok(!saved.offset || (saved.offset.x === 0 && saved.offset.y === 0), "and the clip has not moved");
}

// A fit box set in the editor (no zone on the loaded clip) is saved and comes
// back; one taken off in the editor does not come back from the loaded clip.
{
	const edit = (zone?: { x: number; y: number; w: number; h: number }): any => ({
		output: { fps: 30, format: "mp4", size: { width: 1920, height: 1080 } },
		merge: [],
		timeline: {
			background: "#000000",
			tracks: [
				{
					clips: [
						{
							start: 0,
							length: 5,
							fit: "cover",
							...(zone ? { openreelZone: zone } : {}),
							asset: { type: "image", src: "https://ex.test/picture.png" },
						},
					],
				},
			],
		},
	});
	const picture = (p: any) => p.timeline.tracks.flatMap((t: any) => t.clips)[0];
	const savedPicture = (p: any) =>
		JSON.parse(JSON.stringify(openReelToShotstack(p))).timeline.tracks.flatMap((t: any) => t.clips).find((c: any) => c.asset?.type === "image");

	const project: any = shotstackToOpenReel(edit(), { projectName: "t", projectId: "t" });
	assert.equal(picture(project).transform.fitBox, undefined);
	const box = { x: 0.1, y: 0.1, w: 0.3, h: 0.5 };
	picture(project).transform.fitBox = box;
	const saved = savedPicture(project);
	assert.deepEqual(saved.openreelZone, box, "a box set in the editor is saved");
	const again: any = shotstackToOpenReel(
		{ ...edit(), timeline: { background: "#000000", tracks: [{ clips: [saved] }] } },
		{ projectName: "t", projectId: "t" },
	);
	assert.deepEqual(picture(again).transform.fitBox, box, "and comes back on reopen");

	const zoned: any = shotstackToOpenReel(edit(box), { projectName: "t", projectId: "t" });
	delete picture(zoned).transform.fitBox;
	assert.equal(savedPicture(zoned).openreelZone, undefined, "a box taken off is not saved again");
}

// Both authoring sites place by zone and no longer write an anchor the reader
// cannot read.
{
	const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
	const compose = read("lib/template/components/compose.ts");
	const imageToTemplate = read("lib/image/to-template/build-edit.ts");
	assert.match(compose, /cornerZone\("topRight"/, "the brand stamp");
	assert.match(imageToTemplate, /cornerZone\("bottomLeft"/, "the image-to-template logo");
	assert.ok(!/position: "topRight"/.test(compose), "no corner anchor on the stamp");
	assert.ok(!/"bottomLeft",\n/.test(imageToTemplate), "no corner anchor on the logo");
}

console.log = log;
console.log("corner-zone.test.ts: all assertions passed");
