/**
 * A cross-clip transition used to be a thing you could build only from a console.
 * The panel existed but was mounted nowhere; the bridge that panel talked to kept
 * transitions in a private map that nothing saved and nothing exported; and the
 * export renderer did not know transitions existed at all.
 *
 * So there were three separate ways to lose one: never reach the UI, lose it on
 * reload, or watch it vanish from the rendered file. These tests pin all three
 * shut, plus the undo path, which is the fourth way a transition can silently
 * stop matching the project.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readSource } from "./helpers/read-source";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

const bridge = read("packages/actioneditor-editor/bridges/transition-bridge.ts");
const inspector = read(
	"packages/actioneditor-editor/editor/inspector/TransitionInspector.tsx",
);
const panel = read("packages/actioneditor-editor/editor/InspectorPanel.tsx");
const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
const engine = read("packages/actioneditor-core/src/video/video-engine.ts");
const executor = read("packages/actioneditor-core/src/actions/action-executor.ts");
const inverses = read(
	"packages/actioneditor-core/src/actions/inverse-action-generator.ts",
);

test("the panel is reachable from the editor", () => {
	assert.match(
		panel,
		/<TransitionInspector/,
		"the inspector has to be rendered somewhere, or the feature is code-only",
	);
	assert.match(panel, /TransitionInspector,/, "and imported to be rendered");
});

test("it is offered only where there is a cut to put it on", () => {
	// Two clips are required; offering the panel on a lone clip would give the
	// user a Create button that cannot succeed.
	const memo = panel.slice(
		panel.indexOf("const transitionNeighbour"),
		panel.indexOf("const clipType"),
	);
	assert.ok(memo.length > 0, "the neighbour lookup should exist");
	assert.match(
		memo,
		/findAdjacentClipPairs/,
		"adjacency should come from the engine so the panel and renderer agree",
	);
	assert.match(
		panel,
		/\{transitionNeighbour && \(/,
		"the section should be conditional on there being a next clip",
	);
});

test("creating one writes to the project, not just the render map", () => {
	const create = inspector.slice(
		inspector.indexOf("const handleCreate"),
		inspector.indexOf("const handleRemove"),
	);
	assert.match(
		create,
		/applyTransition\(/,
		"creation should go through the store-backed helper",
	);
	assert.doesNotMatch(
		create,
		/bridge\.createTransition\(/,
		"bridge.createTransition only fills the preview's map: nothing saves it",
	);

	const apply = bridge.slice(
		bridge.indexOf("export async function applyTransition("),
		bridge.indexOf("export async function applyTransitionUpdate("),
	);
	assert.match(apply, /executeAction/, "it has to be an undoable action");
	assert.match(apply, /"transition\/add"/);
	assert.match(
		apply,
		/transitionParams/,
		"a wipe without its direction is not the transition that was asked for",
	);
	assert.match(
		apply,
		/syncFromTracks/,
		"the preview's map has to be refreshed from the project afterwards",
	);
});

test("changing and removing one are edits too", () => {
	for (const [handler, next, helper] of [
		[
			"const handleTypeChange",
			"const handleDurationChange",
			"applyTransitionUpdate",
		],
		[
			"const handleDurationChange",
			"const handleParamChange",
			"applyTransitionUpdate",
		],
		["const handleParamChange", "const handleCreate", "applyTransitionUpdate"],
		["const handleRemove", "const renderTypeParams", "applyTransitionRemoval"],
	] as const) {
		const body = inspector.slice(
			inspector.indexOf(handler),
			inspector.indexOf(next),
		);
		assert.ok(body.length > 0, `${handler} should exist`);
		assert.match(
			body,
			new RegExp(helper.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
			`${handler} should persist through ${helper}`,
		);
	}
	assert.doesNotMatch(
		inspector.slice(
			inspector.indexOf("const handleRemove"),
			inspector.indexOf("const renderTypeParams"),
		),
		/bridge\.removeTransition\(/,
		"removing from the map alone leaves the transition in the saved project",
	);
});

test("a reopened project still has its transitions on screen", () => {
	const editor = read("packages/actioneditor-editor/editor/EditorInterface.tsx");
	const init = editor.slice(
		editor.indexOf("initializeTransitionBridge(width, height)"),
		editor.indexOf("setBridgesReady(true)"),
	);
	assert.match(
		init,
		/syncFromTracks/,
		"the bridge's map starts empty, so it has to be seeded from the project",
	);

	const sync = bridge.slice(
		bridge.indexOf("syncFromTracks(tracks"),
		bridge.indexOf("clearTransitionsForTrack"),
	);
	assert.match(
		sync,
		/this\.trackTransitions\.clear\(\)/,
		"a stale entry left behind is a transition the project no longer has",
	);
	assert.match(sync, /track\.transitions/);
});

test("undo and redo move the preview with the project", () => {
	assert.match(
		store,
		/function syncTransitionBridgeFromProject/,
		"there should be one place that re-derives the render map",
	);
	const undo = store.slice(
		store.indexOf("const result = await actionExecutor.undo(project)"),
	);
	assert.match(
		undo.slice(0, 400),
		/syncTransitionBridgeFromProject\(\)/,
		"undo has to resync, or the canvas keeps blending a removed transition",
	);
	const redo = store.slice(
		store.indexOf("const result = await actionExecutor.redo(project)"),
	);
	assert.match(redo.slice(0, 400), /syncTransitionBridgeFromProject\(\)/);
});

test("the exported file shows the blend, not the hard cut", () => {
	assert.match(
		engine,
		/private findActiveTransition\(/,
		"export has to notice it is inside a transition",
	);
	const render = engine.slice(
		engine.indexOf("private async renderTransitionFrame("),
	);
	const renderBody = render.slice(0, render.indexOf("\n  }\n"));
	assert.match(
		renderBody,
		/decodeTransitionFrame\(clipA[\s\S]*decodeTransitionFrame\(clipB/,
		"a blend needs both sides decoded at the same instant",
	);
	assert.match(
		renderBody,
		/renderTransition\(/,
		"and it should use the same engine the preview blends with",
	);
	const loop = engine.slice(
		engine.indexOf("const pair = this.findActiveTransition"),
	);
	assert.match(
		loop.slice(0, 600),
		/renderTransitionFrame\(/,
		"the frame loop has to actually call it",
	);
});

test("each side of an exported blend keeps its own look", () => {
	// A blurred, darkened end card dipped in sharp, burned-in captions and all,
	// because the blend used raw decodes while the preview used processed ones.
	const render = engine.slice(engine.indexOf("private async renderTransitionFrame("));
	const body = render.slice(0, render.indexOf("\n  }\n"));
	assert.match(body, /placeTransitionSide\(\s*clipA,[\s\S]*placeTransitionSide\(\s*clipB,/);
	assert.match(body, /renderTransition\(\s*outgoingLook,\s*incomingLook,/);
	const side = engine.slice(engine.indexOf("private async placeTransitionSide("));
	const sideBody = side.slice(0, side.indexOf("\n  }\n"));
	assert.match(sideBody, /this\.processClipBitmap\(clip,/, "each side gets its look");
	const draw = engine.slice(engine.indexOf("const pair = this.findActiveTransition"));
	assert.match(draw.slice(0, 10000), /this\.processClipBitmap\(\s*clip,/, "the normal draw shares the same step");
	const helper = engine.slice(engine.indexOf("private async processClipBitmap("));
	const helperBody = helper.slice(0, helper.indexOf("return processedBitmap;"));
	assert.ok(
		helperBody.indexOf("applyBackgroundRemoval") < helperBody.indexOf("applyEffects(") &&
			helperBody.indexOf("applyEffects(") < helperBody.indexOf("applyColorGrading"),
		"background removal, effects, then grading — the preview's order",
	);
});

test("each side of a blend sits where the clip does, at its own fit and transform", () => {
	// Two contained vertical clips dissolved full-frame: both sides went to the
	// transition engine as bare decodes, and it stretches its inputs over the
	// whole canvas. Each side is now drawn on a canvas-sized layer first, by the
	// same draw normal playback uses.
	const side = engine.slice(engine.indexOf("private async placeTransitionSide("));
	const sideBody = side.slice(0, side.indexOf("\n  }\n"));
	assert.match(sideBody, /new OffscreenCanvas\(width, height\)/);
	assert.match(sideBody, /this\.drawClipFrame\(/, "the export's normal clip draw");
	assert.match(sideBody, /createClipRenderInfo\(clip, clamped\)\.transform/, "keyframed transform");
	const draw = engine.slice(engine.indexOf("const pair = this.findActiveTransition"));
	assert.match(draw.slice(0, 10000), /this\.drawClipFrame\(ctx,/, "normal playback draws through the same helper");

	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	const previewSide = preview.slice(preview.indexOf("const placeTransitionSide = useCallback("));
	assert.match(
		previewSide.slice(0, 4000),
		/drawMaskedFrame\(/,
		"the preview places each side with its normal clip draw",
	);
	const blend = preview.slice(preview.indexOf("const transitionInfo = getTransitionAtTime("));
	assert.match(
		blend.slice(0, 3000),
		/placeTransitionSide\([\s\S]*placeTransitionSide\([\s\S]*renderTransitionFrame\(/,
		"both sides are placed before they are blended",
	);
});

test("an agent can reach it too, and is told the blend types", () => {
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	const tool = readSource("lib/mcp/tools/editor.ts");
	const setTransition = ops.slice(
		ops.indexOf("export async function editorSetTransition"),
	);
	assert.match(
		setTransition.slice(0, 3000),
		/applyTransition\(/,
		"the tool should use the same store-backed helper the panel does",
	);
	assert.match(
		setTransition.slice(0, 3000),
		/nextClipId/,
		"cross-clip needs a second clip to blend into",
	);

	const schema = tool.slice(
		tool.indexOf('name: "editor_set_transition"'),
		tool.indexOf('name: "editor_set_keyframes"'),
	);
	assert.match(
		schema,
		/nextClipId/,
		"a parameter the schema does not mention cannot be discovered",
	);
	for (const type of ["crossfade", "dipToBlack", "wipe", "push"]) {
		assert.ok(
			schema.includes(`"${type}"`),
			`${type} should be listed so the caller does not have to guess`,
		);
	}
});

test("an update can be undone back to the type it had", () => {
	const add = executor.slice(
		executor.indexOf('case "transition/add"'),
		executor.indexOf('case "transition/remove"'),
	);
	assert.match(
		add,
		/params\.transitionParams \?\? \{\}/,
		"type-specific params belong on the stored transition",
	);

	const inverse = inverses.slice(inverses.indexOf('"transition/update"'));
	assert.match(
		inverse.slice(0, 800),
		/transitionType: transition\.type/,
		"the type is part of what an update changes, so undo has to restore it",
	);
});

test("setting a transition on a cut that has one changes it rather than adding a second", () => {
	// editor_set_transition crossfade over an existing zoom reported success and
	// still rendered the zoom: add appended, and export and save read the first.
	const apply = bridge.slice(bridge.indexOf("export async function applyTransition("));
	const body = apply.slice(0, apply.indexOf('type: "transition/add"'));
	assert.match(body, /t\.clipAId === clipA\.id && t\.clipBId === clipB\.id/);
	assert.match(body, /applyTransitionUpdate\(existing\.id,/);
});
