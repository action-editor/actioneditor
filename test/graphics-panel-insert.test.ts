/**
 * The Motion graphics panel's model: the catalog groups with Mine and Team,
 * a click fills MEDIA from the highlighted library item and the rest from the form,
 * a press on the preview becomes a target box,
 * a tile's drag payload and the timeline's drop parser agree, and a guest's
 * kinds come from the browser rather than the account.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { GRAPHIC_KIND_DEFS, getGraphicKind } from "../lib/template/components/graphics-catalog";
import {
	containRect,
	dragPayload,
	formatTargetBox,
	formFieldsFor,
	groupKinds,
	loadUserKinds,
	PANEL_GROUPS,
	type PanelKind,
	parseDropPayload,
	parseTargetBox,
	parseUserKinds,
	targetFromDrag,
	type UserGraphicKind,
	valuesForClick,
} from "../packages/actioneditor-editor/editor/motion/panel-model";

function kind(slug: string): PanelKind {
	const def = getGraphicKind(slug);
	assert.ok(def, slug);
	return { slug: def.slug, name: def.name, description: def.description, group: def.group, slots: def.slots, builtin: true };
}

test("groupKinds puts every catalog kind in its group, in panel order, with Mine and Team last", () => {
	const mine: UserGraphicKind = { slug: "my_intro", name: "My intro", mine: true };
	const team: UserGraphicKind = { slug: "team_bumper", name: "Team bumper", mine: false };
	const groups = groupKinds(GRAPHIC_KIND_DEFS, [mine, team]);
	assert.deepEqual(
		groups.map((g) => g.id),
		PANEL_GROUPS.map((g) => g.id),
	);
	const total = groups.reduce((n, g) => n + g.kinds.length, 0);
	assert.equal(total, GRAPHIC_KIND_DEFS.length + 2);
	for (const g of groups) {
		for (const k of g.kinds) {
			if (g.id === "mine" || g.id === "team") assert.equal(k.builtin, false);
			else assert.equal(getGraphicKind(k.slug)?.group, g.id);
		}
	}
	assert.deepEqual(groups.find((g) => g.id === "mine")?.kinds.map((k) => k.slug), ["my_intro"]);
	assert.deepEqual(groups.find((g) => g.id === "team")?.kinds.map((k) => k.slug), ["team_bumper"]);
	// Empty groups are still present so the panel can show its hint.
	const bare = groupKinds(GRAPHIC_KIND_DEFS);
	assert.equal(bare.find((g) => g.id === "mine")?.kinds.length, 0);
});

test("groupKinds drops catalog kinds the list tool repeats without isBuiltin, so they are not shown again under Team", () => {
	// template_component_list { family: "graphic" } returns every catalog kind, then the user's.
	const listed = parseUserKinds({
		kinds: [
			...GRAPHIC_KIND_DEFS.map((d) => ({ slug: d.slug, name: d.name, description: d.description })),
			{ slug: "team_bumper", name: "Team bumper" },
		],
	});
	const groups = groupKinds(GRAPHIC_KIND_DEFS, listed);
	assert.deepEqual(groups.find((g) => g.id === "team")?.kinds.map((k) => k.slug), ["team_bumper"]);
	const total = groups.reduce((n, g) => n + g.kinds.length, 0);
	assert.equal(total, GRAPHIC_KIND_DEFS.length + 1);
});

test("valuesForClick fills MEDIA from the highlighted item and text from the form", () => {
	const res = valuesForClick(kind("callout_box"), {
		highlightedMediaUrl: null,
		answers: { TEXT: "  Ship it today  ", LABEL: "" },
	});
	assert.ok(res.ok);
	assert.deepEqual(res.values, { TEXT: "Ship it today" });

	const floating = valuesForClick(kind("floating_clip"), { highlightedMediaUrl: "https://cdn.example.com/a.mp4" });
	assert.ok(floating.ok);
	assert.deepEqual(floating.values, { MEDIA: "https://cdn.example.com/a.mp4" });

	const swap = valuesForClick(kind("media_swap"), { highlightedMediaUrl: "https://cdn.example.com/a.mp4" });
	assert.ok(swap.ok);
	assert.deepEqual(swap.values, { MEDIA: ["https://cdn.example.com/a.mp4"] }, "a multi slot takes a list");
});

test("valuesForClick stops on missing media or a required field, and says which", () => {
	const noMedia = valuesForClick(kind("floating_clip"), { highlightedMediaUrl: "" });
	assert.equal(noMedia.ok, false);
	assert.equal(!noMedia.ok && noMedia.reason, "no-media");
	assert.match(!noMedia.ok ? noMedia.message : "", /Media Library/);

	const empty = valuesForClick(kind("keyword_pop"), { answers: { TEXT: "   " } });
	assert.equal(empty.ok, false);
	assert.equal(!empty.ok && empty.reason, "missing");
	assert.equal(!empty.ok && empty.field, "TEXT");

	// An optional text slot left empty is skipped, not an error.
	const sticker = valuesForClick(kind("sticker"), { answers: {} });
	assert.ok(sticker.ok);
	assert.deepEqual(sticker.values, {});
});

test("answers are clipped to the slot's maxLength, per item on a multi slot", () => {
	const long = valuesForClick(kind("keyword_pop"), { answers: { TEXT: "x".repeat(100) } });
	assert.ok(long.ok);
	assert.equal((long.values.TEXT as string).length, 24);

	const steps = valuesForClick(kind("step_list"), { answers: { ITEMS: "Plan, Build,\nShip" } });
	assert.ok(steps.ok);
	assert.deepEqual(steps.values.ITEMS, ["Plan", "Build", "Ship"]);
});

test("every catalog kind's fields come from its slots, and a kind with none inserts on the click", () => {
	const withForm: string[] = [];
	for (const def of GRAPHIC_KIND_DEFS) {
		const fields = formFieldsFor(kind(def.slug));
		if (fields.length > 0) withForm.push(def.slug);
		for (const field of fields) {
			const slot = def.slots.find((s) => s.key === field.key);
			assert.ok(slot && slot.type !== "media", `${def.slug}.${field.key} is not a library slot`);
			assert.ok(field.label, `${def.slug}.${field.key} has a label`);
		}
	}
	assert.ok(withForm.includes("keyword_pop") && withForm.includes("highlight_box") && withForm.includes("tracked_clip"));
	assert.equal(formFieldsFor(kind("confetti")).length, 0);
	assert.equal(formFieldsFor(kind("floating_clip")).length, 0);
	assert.equal(formFieldsFor(kind("keyword_pop"))[0].control, "line");
	assert.equal(formFieldsFor(kind("step_list"))[0].control, "area");
	assert.deepEqual(formFieldsFor(kind("tracked_clip")).find((f) => f.key === "TARGET")?.choices, ["face", "hand"]);
	assert.deepEqual(formFieldsFor(kind("arrow_pointer"))[0].choices, ["face"]);
	assert.deepEqual(formFieldsFor(kind("highlight_box"))[0].choices, []);
});

test("a target is a named choice or a box in the frame", () => {
	assert.ok(valuesForClick(kind("arrow_pointer"), { answers: { TARGET: "Face" } }).ok);
	assert.ok(valuesForClick(kind("highlight_box"), { answers: { TARGET: "0.1,0.2,0.3,0.4" } }).ok);
	for (const bad of ["face", "somewhere", "1,2,3,4", "0.1,0.2,0,0.4"]) {
		const res = valuesForClick(kind("highlight_box"), { answers: { TARGET: bad } });
		assert.equal(res.ok, false, bad);
		assert.equal(!res.ok && res.reason, "invalid", bad);
	}
	assert.deepEqual(parseTargetBox("0.1 0.2 0.3 0.4"), { x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
	assert.equal(formatTargetBox({ x: 0.12345, y: 0, w: 0.5, h: 1 }), "0.123,0,0.5,1");
});

test("a press on the preview becomes a box in frame fractions", () => {
	// A 16:9 frame letterboxed in a 400×400 box.
	const frame = containRect(400, 400, 1920, 1080);
	assert.deepEqual(frame, { x: 0, y: 87.5, w: 400, h: 225 });

	const drag = targetFromDrag({ x: 100, y: 200 }, { x: 300, y: 100 }, frame);
	assert.equal(drag.x, 0.25);
	assert.equal(drag.w, 0.5);
	assert.ok(Math.abs(drag.y - (100 - 87.5) / 225) < 1e-9);
	assert.ok(Math.abs(drag.h - 100 / 225) < 1e-9);

	const backwards = targetFromDrag({ x: 300, y: 100 }, { x: 100, y: 200 }, frame);
	assert.deepEqual(backwards, drag, "any drag direction gives the same box");

	// A click is a box square on screen, centred on the spot.
	const click = targetFromDrag({ x: 200, y: 200 }, { x: 202, y: 201 }, frame);
	assert.ok(Math.abs(click.w * frame.w - click.h * frame.h) < 1e-9);
	assert.ok(Math.abs(click.x + click.w / 2 - 0.5) < 1e-9);

	// At the corner it stays in the frame, and outside the frame clamps.
	const corner = targetFromDrag({ x: 399, y: 310 }, { x: 399, y: 310 }, frame);
	assert.ok(corner.x + corner.w <= 1 + 1e-9 && corner.y + corner.h <= 1 + 1e-9);
	const outside = targetFromDrag({ x: 100, y: 0 }, { x: 300, y: 399 }, frame);
	assert.equal(outside.y, 0);
	assert.equal(outside.h, 1);
});

test("a highlight box's dim is drawn with the target cut out, at half strength", () => {
	const src = readFileSync(join(process.cwd(), "lib/template/components/graphics-recipes.ts"), "utf8");
	assert.match(src, /svgClip\(ctx, "DIM", dimWithHoleSvg\(/);
	assert.match(src, /fill-opacity="0\.5" fill-rule="evenodd"/);
});

test("the panel and the Motion section use no browser dialogs", () => {
	for (const file of [
		"packages/actioneditor-editor/editor/GraphicsLibraryPanel.tsx",
		"packages/actioneditor-editor/editor/motion/GraphicForm.tsx",
		"packages/actioneditor-editor/editor/inspector/MotionSection.tsx",
	]) {
		const src = readFileSync(join(process.cwd(), file), "utf8");
		assert.doesNotMatch(src, /window\.(prompt|confirm|alert)\(/, `${file}: a dialog blocks automated browser checks`);
	}
});

test("dragPayload and parseDropPayload round-trip, and a media drop still parses", () => {
	const payload = dragPayload(kind("lower_third"));
	assert.deepEqual(payload, { graphicKind: "lower_third" });
	assert.deepEqual(parseDropPayload(JSON.stringify(payload)), { type: "graphic", kind: "lower_third" });

	const withValues = dragPayload(kind("keyword_pop"), { TEXT: "Go" });
	assert.deepEqual(parseDropPayload(JSON.stringify(withValues)), {
		type: "graphic",
		kind: "keyword_pop",
		values: { TEXT: "Go" },
	});

	assert.deepEqual(parseDropPayload(JSON.stringify({ mediaId: "m1" })), { type: "media", mediaId: "m1" });
	assert.equal(parseDropPayload(JSON.stringify({ mediaId: "  " })), null);
	assert.equal(parseDropPayload("not json"), null);
	assert.equal(parseDropPayload(""), null);
	assert.equal(parseDropPayload(JSON.stringify({ other: 1 })), null);
});

test("parseUserKinds reads the list tolerantly: builtins and other families are dropped", () => {
	const kinds = parseUserKinds({
		kinds: [
			{ slug: "floating_clip", name: "Floating clip", family: "graphic", isBuiltin: true },
			{ slug: "mine_a", name: "Mine A", family: "graphic", mine: true },
			{ slug: "team_b", name: "Team B", family: "graphic", owner: "team" },
			{ slug: "slide_x", name: "Slide", family: "slide" },
			{ name: "no slug" },
		],
	});
	assert.deepEqual(
		kinds.map((k) => [k.slug, k.mine]),
		[
			["mine_a", true],
			["team_b", false],
		],
	);
	assert.deepEqual(parseUserKinds(null), []);
	assert.equal(parseUserKinds([{ slug: "bare" }])[0].name, "bare");
});

test("guest mode reads the browser's kinds; a signed-in user asks template_component_list", async () => {
	const guestKinds: UserGraphicKind[] = [{ slug: "g1", name: "Guest one", mine: true }];
	const calls: Array<[string, Record<string, unknown>]> = [];
	const callTool = async (tool: string, args: Record<string, unknown>) => {
		calls.push([tool, args]);
		return { ok: true, result: { kinds: [{ slug: "acct", name: "Account kind", family: "graphic", mine: true }] } };
	};

	const guest = await loadUserKinds({ guest: true, loadGuest: async () => guestKinds, callTool });
	assert.deepEqual(guest, guestKinds);
	assert.equal(calls.length, 0, "a guest never calls the server");

	const account = await loadUserKinds({ guest: false, loadGuest: async () => guestKinds, callTool });
	assert.deepEqual(calls, [["template_component_list", { family: "graphic" }]]);
	assert.deepEqual(account.map((k) => k.slug), ["acct"]);

	const failed = await loadUserKinds({
		guest: false,
		loadGuest: async () => guestKinds,
		callTool: async () => ({ ok: false }),
	});
	assert.deepEqual(failed, []);
});

test("a free track is one with nothing on it in any engine, not just in track.clips", () => {
	// Seen live: a keyword pop went onto the text track whose title ran the whole
	// video, because text clips live in the title engine and `track.clips` was
	// empty. The busy check reads the engines by trackId.
	const src = readFileSync(join(import.meta.dirname, "../packages/actioneditor-editor/editor/motion/editor-clips.ts"), "utf8");
	const busy = src.slice(src.indexOf("function trackBusyAt("), src.indexOf("export async function ensureTrack("));
	assert.match(busy, /getTitleEngine\(\)\?\.getAllTextClips\(\)\.some\(onTrack\)/);
	for (const kind of ["Shape", "SVG", "Sticker", "Lottie"]) {
		assert.match(busy, new RegExp(`getAll${kind}Clips\\(\\)\\.some\\(onTrack\\)`), `${kind} clips count`);
	}
	assert.match(busy, /c\.trackId === track\.id/);
});
