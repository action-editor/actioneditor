/**
 * A tour card never sits on the element it explains (packages/actioneditor-editor/tour/popover-placement.ts).
 * The old placement assumed a 200 px card, so a taller one covered the Add
 * Track button its "top" step pointed at.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveStep } from "@/packages/actioneditor-editor/tour/resolve-step";
import { placePopover, type PlacementRect } from "@/packages/actioneditor-editor/tour/popover-placement";

const viewport = { width: 1280, height: 900 };

function rect(left: number, top: number, width: number, height: number): PlacementRect {
	return { left, top, width, height, right: left + width, bottom: top + height };
}

function overlaps(t: PlacementRect, x: number, y: number, card: { width: number; height: number }): boolean {
	return x < t.right && x + card.width > t.left && y < t.bottom && y + card.height > t.top;
}

function onScreen(x: number, y: number, card: { width: number; height: number }): boolean {
	return x >= 0 && y >= 0 && x + card.width <= viewport.width && y + card.height <= viewport.height;
}

// The preferred side is used when the whole card fits there.
{
	const target = rect(600, 600, 120, 30);
	const card = { width: 340, height: 260 };
	const p = placePopover(target, card, "top", viewport);
	assert.equal(p.side, "top");
	assert.equal(p.arrow, "bottom");
	assert.ok(!overlaps(target, p.x, p.y, card));
	assert.ok(onScreen(p.x, p.y, card));
}

// A tall card over a button near the top: "top" has no room, so it goes below, not on the button.
{
	const target = rect(200, 120, 120, 28);
	const card = { width: 340, height: 300 };
	const p = placePopover(target, card, "top", viewport);
	assert.equal(p.side, "bottom");
	assert.ok(!overlaps(target, p.x, p.y, card));
	assert.ok(onScreen(p.x, p.y, card));
}

// "right" of something at the right edge flips to the left.
{
	const target = rect(1100, 300, 150, 300);
	const card = { width: 340, height: 280 };
	const p = placePopover(target, card, "right", viewport);
	assert.equal(p.side, "left");
	assert.ok(!overlaps(target, p.x, p.y, card));
}

// Neither the preferred side nor its opposite fits: one of the other two is used.
{
	const target = rect(40, 100, 1200, 120); // a full-width strip near the top
	const card = { width: 340, height: 300 };
	const p = placePopover(target, card, "left", viewport);
	assert.equal(p.side, "bottom");
	assert.ok(!overlaps(target, p.x, p.y, card));
}

// The arrow points at the target's centre and stays off the rounded corners.
{
	const card = { width: 340, height: 200 };
	// Near the left edge the card is held on screen, so the arrow moves to the target's centre (50 - 12).
	const near = placePopover(rect(20, 500, 60, 30), card, "top", viewport);
	assert.equal(near.side, "top");
	assert.equal(near.arrowOffset, 38);
	// At the very edge it stops short of the corner.
	const edge = placePopover(rect(0, 500, 16, 30), card, "top", viewport);
	assert.equal(edge.arrowOffset, 20);
	const mid = rect(600, 500, 80, 30);
	const q = placePopover(mid, card, "top", viewport);
	assert.equal(Math.round(q.x + q.arrowOffset), 640);
}

// No side has room (a wide section of the export window): the card is shortened
// to the room below, its text scrolls, and it covers none of the section.
{
	const view = { width: 1422, height: 840 };
	const target = rect(289, 150, 858, 277);
	const card = { width: 420, height: 525 };
	const p = placePopover(target, card, "left", view);
	assert.equal(p.side, "bottom");
	assert.ok(p.maxHeight && p.maxHeight >= 230 && p.maxHeight < 525);
	assert.ok(!overlaps(target, p.x, p.y, { width: card.width, height: p.maxHeight }));
	assert.ok(p.y + p.maxHeight <= view.height);
}

// Mid-size windows (820 x 700), measured in the Exporting and AI Models tours: the
// card is shortened rather than sit on the preview (1% of it) or the panel (20%).
for (const [target, card, preferred] of [
	[rect(48, 96, 772, 348), { width: 340, height: 238 }, "bottom"], // the preview, 18 px short of room below
	[rect(99, 268, 622, 355), { width: 340, height: 425 }, "top"], // the AI Models panel
] as const) {
	const view = { width: 820, height: 700 };
	const p = placePopover(target, card, preferred, view);
	const size = { width: card.width, height: p.maxHeight ?? card.height };
	assert.ok(p.maxHeight && p.maxHeight < card.height, "the card is shortened");
	assert.ok(!overlaps(target, p.x, p.y, size), "the card is off its target");
	assert.ok(p.x >= 0 && p.y >= 0 && p.x + size.width <= view.width && p.y + size.height <= view.height);
	assert.ok(p.arrow, "it points at the target");
}

// A card far too tall for any room beside a wide target: it docks, and the highlight
// stops where the card starts, instead of the card covering part of it.
{
	const view = { width: 1280, height: 700 };
	const target = rect(300, 130, 700, 440);
	const card = { width: 340, height: 600 };
	const p = placePopover(target, card, "bottom", view);
	const shown = p.target;
	assert.ok(shown, "the highlight is cut");
	const size = { width: card.width, height: p.maxHeight ?? card.height };
	assert.ok(!overlaps(shown, p.x, p.y, size));
	assert.ok((shown.width * shown.height) / (target.width * target.height) > 0.6, "most stays highlighted");
}

// On a phone the card is shortened to the free room instead of sitting on the target.
{
	const view = { width: 410, height: 798 };
	const target = rect(60, 360, 337, 187);
	const p = placePopover(target, { width: 386, height: 480 }, "right", view);
	assert.equal(p.side, "top");
	assert.ok(p.maxHeight && p.maxHeight >= 230 && p.maxHeight < 480);
	assert.ok(p.y >= 0 && p.y + p.maxHeight <= target.top);
}

// The target fills the screen: the card docks at an edge and the highlight stops
// where the card starts, so nothing highlighted is under the card.
for (const [view, target, card, preferred] of [
	[{ width: 412, height: 800 }, rect(0, 0, 412, 800), { width: 386, height: 520 }, "right"],
	[{ width: 412, height: 800 }, rect(0, 40, 412, 700), { width: 386, height: 260 }, "top"],
	[{ width: 375, height: 600 }, rect(0, 0, 375, 600), { width: 351, height: 480 }, "bottom"],
	[{ width: 820, height: 700 }, rect(10, 10, 800, 680), { width: 340, height: 420 }, "left"],
] as const) {
	const p = placePopover(target, card, preferred, view);
	const shown = p.target;
	assert.ok(shown, "the highlight is cut to what the card leaves");
	const size = { width: card.width, height: p.maxHeight ?? card.height };
	assert.ok(!overlaps(shown, p.x, p.y, size), "the card is off the highlight");
	assert.ok(p.x >= 0 && p.y >= 0 && p.x + size.width <= view.width && p.y + size.height <= view.height);
	assert.ok(size.height >= 230, "the card keeps room for its text and buttons");
	assert.ok((shown.width * shown.height) / (target.width * target.height) > 0.3, "a good part stays highlighted");
	assert.ok(shown.left >= target.left && shown.top >= target.top && shown.right <= target.right && shown.bottom <= target.bottom);
}

// A target the card fits beside is highlighted whole.
assert.equal(placePopover(rect(600, 600, 120, 30), { width: 340, height: 260 }, "top", viewport).target, undefined);

// Back returns to steps already shown even when the panel they live in has closed since.
{
	let panelOpen = true;
	const inPanel = { skipIf: () => !panelOpen };
	const steps = [{}, inPanel, inPanel, {}];
	assert.equal(resolveStep(steps, 1, 1, new Set([0])), 1);
	panelOpen = false;
	assert.equal(resolveStep(steps, 2, -1, new Set([0, 1, 2, 3])), 2);
	// Never shown, and not there now: still skipped, both ways.
	assert.equal(resolveStep(steps, 1, 1, new Set([0])), 3);
	assert.equal(resolveStep(steps, 2, -1, new Set([0, 3])), 0);
	assert.equal(resolveStep([inPanel], 0, 1, new Set()), 1);
	assert.equal(resolveStep([inPanel], 0, -1, new Set()), -1);
}

// The Claude artifact skips the steps marked artifactSkip, and only there.
{
	const steps = [{}, { artifactSkip: true }, {}];
	assert.equal(resolveStep(steps, 1, 1, new Set([0])), 1);
	assert.equal(resolveStep(steps, 1, 1, new Set([0]), true), 2);
	assert.equal(resolveStep(steps, 1, -1, new Set([0]), true), 0);
}

// The Claude artifact leaves out the tours about what it hides.
{
	const dir = "packages/actioneditor-editor/tour/tour-hub-steps";
	for (const f of ["api-keys", "devices", "website-sources", "integrations", "ai-models", "generate-image"]) {
		assert.match(readFileSync(`${dir}/${f}-steps.ts`, "utf8"), /artifactHidden: true/, f);
	}
	assert.match(readFileSync("packages/actioneditor-editor/tour/TourRegistry.ts", "utf8"), /inArtifact && t\.config\.artifactHidden/);
}

console.log("tour-popover-placement: ok");
