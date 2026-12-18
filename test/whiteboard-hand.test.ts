/**
 * Whiteboard hand is a property of a draw-animated SVG: Generate stamps
 * metadata, reconstruct restores it, and style ids from the Generate/inspector
 * grid always resolve to a real overlay file.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { PIPELINE_SETTING_ALLOWLIST } from "../lib/ai-director/pipeline-settings-schema";
import { applyWhiteboardToEdit } from "../lib/bulk-generate/whiteboard-apply";
import {
	DEFAULT_BULK_WHITEBOARD,
	type BulkWhiteboardSettings,
} from "../lib/bulk-generate/types";
import type { ShotstackEdit } from "../lib/bulk-generate/combine";
import {
	OPENREEL_EXT_MERGE_KEY,
	parseExtensions,
} from "../lib/editor/extensions";
import { applySvgAnimationExt } from "../lib/editor/svg-animation-apply";
import { GraphicsEngine } from "../packages/actioneditor-core/src/graphics/graphics-engine";
import { DEFAULT_GRAPHIC_TRANSFORM } from "../packages/actioneditor-core/src/graphics/types";
import {
	resolveHandOverlaySpec,
	whiteboardHandOpacity,
	whiteboardHandDrawRect,
	WHITEBOARD_HAND_SKINS,
	WHITEBOARD_OVERLAY_TOOLS,
} from "../packages/actioneditor-core/src/graphics/whiteboard-hand";

function svgEdit(clipCount: number): ShotstackEdit {
	return {
		timeline: {
			tracks: [
				{
					clips: Array.from({ length: clipCount }, () => ({
						asset: { type: "svg", html: "<svg></svg>" },
						start: 0,
						length: 4,
					})),
				},
			],
		},
		merge: [],
	};
}

function readSvgAnims(edit: ShotstackEdit) {
	const entry = (edit.merge ?? []).find((m) => m.find === OPENREEL_EXT_MERGE_KEY);
	assert.ok(entry, "expected __OPENREEL_EXT__ merge entry");
	const ext = parseExtensions(entry.replace);
	assert.ok(ext?.svgAnimations, "expected svgAnimations");
	return ext.svgAnimations;
}

test("applyWhiteboardToEdit is a no-op when disabled", () => {
	const edit = svgEdit(1);
	applyWhiteboardToEdit(edit, { ...DEFAULT_BULK_WHITEBOARD, enabled: false });
	assert.equal((edit.merge ?? []).length, 0);
});

test("applyWhiteboardToEdit is a no-op when there are no SVG clips", () => {
	const edit: ShotstackEdit = {
		timeline: {
			tracks: [{ clips: [{ asset: { type: "image" }, start: 0, length: 2 }] }],
		},
		merge: [],
	};
	applyWhiteboardToEdit(edit, { ...DEFAULT_BULK_WHITEBOARD, enabled: true });
	assert.equal((edit.merge ?? []).length, 0);
});

test("applyWhiteboardToEdit writes draw + hand metadata onto SVG clips", () => {
	const settings: BulkWhiteboardSettings = {
		...DEFAULT_BULK_WHITEBOARD,
		enabled: true,
		handOverlayEnabled: true,
		handStyle: "realistic-hand-light",
		drawSeconds: 6,
		applyAll: true,
	};
	const edit = svgEdit(2);
	applyWhiteboardToEdit(edit, settings);
	const anims = readSvgAnims(edit);
	const ids = Object.keys(anims);
	assert.equal(ids.length, 2);
	for (const id of ids) {
		assert.equal(anims[id].entryAnimation?.type, "draw");
		assert.equal(anims[id].entryAnimation?.duration, 6);
		assert.deepEqual(anims[id].hand, {
			enabled: true,
			style: "realistic-hand-light",
		});
	}
});

test("applyWhiteboardToEdit applyAll=false stamps only the first SVG", () => {
	const edit = svgEdit(3);
	applyWhiteboardToEdit(edit, {
		...DEFAULT_BULK_WHITEBOARD,
		enabled: true,
		applyAll: false,
		handOverlayEnabled: false,
	});
	const anims = readSvgAnims(edit);
	assert.equal(Object.keys(anims).length, 1);
	const only = Object.values(anims)[0];
	assert.equal(only.entryAnimation?.type, "draw");
	assert.equal(only.hand, undefined);
});

test("applySvgAnimationExt restores draw + hand onto a clip", () => {
	const clip: {
		entryAnimation?: { type: string; duration: number; easing: string };
		hand?: { enabled: boolean; style: string };
	} = {};
	applySvgAnimationExt(clip, {
		entryAnimation: { type: "draw", duration: 4, easing: "linear" },
		hand: { enabled: true, style: "marker" },
	});
	assert.equal(clip.entryAnimation?.type, "draw");
	assert.deepEqual(clip.hand, { enabled: true, style: "marker" });
});

test("resolveHandOverlaySpec maps every Generate/inspector style id", () => {
	assert.equal(resolveHandOverlaySpec("none"), null);
	assert.equal(resolveHandOverlaySpec(undefined), null);
	assert.equal(resolveHandOverlaySpec("not-a-hand"), null);

	const marker = resolveHandOverlaySpec("marker");
	assert.ok(marker);
	assert.equal(marker.file, "/whiteboard-hands/marker.svg");

	for (const skin of WHITEBOARD_HAND_SKINS) {
		const spec = resolveHandOverlaySpec(skin.id);
		assert.ok(spec, `expected ${skin.id} to resolve`);
		assert.equal(spec.file, "/whiteboard-hands/hand.svg");
	}
	for (const tool of WHITEBOARD_OVERLAY_TOOLS) {
		const id = tool === "hand" ? "realistic-hand" : tool;
		assert.ok(resolveHandOverlaySpec(id), `expected ${id} to resolve`);
	}
});

test("whiteboardHandOpacity fades over the last 15% of the draw", () => {
	assert.equal(whiteboardHandOpacity(0), 1);
	assert.equal(whiteboardHandOpacity(0.5), 1);
	assert.equal(whiteboardHandOpacity(0.85), 1);
	assert.ok(Math.abs(whiteboardHandOpacity(0.925) - 0.5) < 1e-6);
	assert.equal(whiteboardHandOpacity(1), 0);
});

test("whiteboardHandDrawRect parks the tip on the frontier", () => {
	const rect = whiteboardHandDrawRect(
		{ x: 50, y: 50 },
		{ minX: 0, minY: 0, width: 100, height: 100 },
		{ x: 0.2, y: 0.17 },
	);
	assert.equal(rect.size, 40);
	assert.equal(rect.x, 0 - 0.2 * 40);
	assert.equal(rect.y, 0 - 0.17 * 40);
});

test("GraphicsEngine.round-trips SVGClip.hand through updateSVGClip", () => {
	const engine = new GraphicsEngine();
	engine.restoreSVGClip({
		id: "svg-1",
		type: "svg",
		trackId: "g",
		startTime: 0,
		duration: 4,
		svgContent: "<svg></svg>",
		viewBox: { minX: 0, minY: 0, width: 100, height: 100 },
		preserveAspectRatio: "xMidYMid",
		transform: { ...DEFAULT_GRAPHIC_TRANSFORM },
		keyframes: [],
		entryAnimation: { type: "draw", duration: 4, easing: "linear" },
		hand: { enabled: true, style: "pen" },
	});
	assert.deepEqual(engine.getSVGClip("svg-1")?.hand, {
		enabled: true,
		style: "pen",
	});
	const cleared = engine.updateSVGClip("svg-1", { hand: null });
	assert.equal(cleared?.hand, undefined);
	const again = engine.updateSVGClip("svg-1", {
		hand: { enabled: true, style: "pencil" },
	});
	assert.deepEqual(again?.hand, { enabled: true, style: "pencil" });
});

test("whiteboard.* is not a changeable pipeline setting", () => {
	assert.equal(PIPELINE_SETTING_ALLOWLIST["whiteboard.enabled"], undefined);
	assert.equal(PIPELINE_SETTING_ALLOWLIST["whiteboard.applyAll"], undefined);
	assert.equal(PIPELINE_SETTING_ALLOWLIST["whiteboard.drawSeconds"], undefined);
	assert.equal(
		PIPELINE_SETTING_ALLOWLIST["whiteboard.handOverlayEnabled"],
		undefined,
	);
	assert.equal(PIPELINE_SETTING_ALLOWLIST["whiteboard.handStyle"], undefined);
});
