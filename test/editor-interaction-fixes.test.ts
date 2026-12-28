/**
 * Editor interaction faults from two test passes, each pinned here.
 *
 * 1. EXPORT's menu capped its rows at 400 px, so at a laptop height "Image…"
 *    scrolled out of sight under the size line.
 * 2. The Keyframe Editor looked for the selected clip on the tracks only, so a
 *    selected title read "Select a clip with keyframes to edit"; the
 *    Inspector's Keyframes section wrote a title's keyframes where nothing
 *    stored them.
 * 3. The phone menu hid Pipeline, Review Queue and Schedule without a pipeline,
 *    the panel refused to open, and a pipeline saved on this device opened an
 *    empty Review Queue.
 * 4. Wheel, trackpad and finger scrolling over the track-name column did
 *    nothing.
 * 5. Clips followed mouse events only, so a finger could not move one.
 * 6. A selected clip's sections started below the Inspector's fold, so a click
 *    aimed at "Turn into AI voiceover" landed on the timeline under it.
 * 7. A Media Library search with no match showed the empty library's import
 *    box and said nothing about the search.
 * 8. In a small preview the selection handles, the move badge and the aspect
 *    lock covered the title they selected, and none of them followed a finger.
 * 9. The phone menu's Keyframe Editor row opened nothing.
 * 10. The compact layout's Schedule drawer told a guest "Select a pipeline to
 *    see its schedule." with nothing to press, and a pipeline's "To review"
 *    showed a guest nothing.
 * 11. Captions on the timeline, the track height handle, the time ruler and
 *    the timeline's own height handle followed mouse events only.
 * 12. A small box in the preview had corner handles only, so one side could
 *    not be stretched on its own.
 * 13. The export dialog's Publish opened the Review Queue on a phone only; at
 *    640px and wider it did nothing you could see.
 * 14. The phone's Review Queue and Schedule asked to pick a pipeline even when
 *    the open template belonged to one.
 * 15. Crop handles, motion path points, curve points and colour wheels
 *    followed mouse events only.
 * 16. A timeline marker's remove button showed on hover only.
 * 17. A track could be moved by mouse only (HTML5 drag and drop).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Keyframe } from "@actioneditor/core";
import {
	findKeyframeClip,
	keyframesUnavailableReason,
	writeClipKeyframes,
} from "../packages/actioneditor-editor/editor/clip-keyframes";
import {
	pipelinePanelBlock,
	resolvedPanelBlock,
	resolvePanelPipeline,
} from "../packages/actioneditor-editor/editor/mobile-pipeline-panels";
import {
	filterMediaLibrary,
	MEDIA_SEARCH_PLACEHOLDER,
	mediaLibraryEmptyState,
} from "../packages/actioneditor-editor/editor/inspector/media-library-search";
import { revealSelectionScrollTop } from "../packages/actioneditor-editor/editor/inspector/reveal-selection";
import {
	EDGE_MIN_PX,
	EDGE_MIN_TOUCH_PX,
	type HandleRect,
	LOCK_BUTTON_HEIGHT_PX,
	rectsOverlap,
	selectionOverlayLayout,
	TOUCH_REACH_PX,
} from "../packages/actioneditor-editor/editor/preview/selection-overlay-layout";
import {
	clipTouchAction,
	passedDragThreshold,
	pressCanDrag,
} from "../packages/actioneditor-editor/editor/timeline/clip-pointer";
import {
	type ClientPoint,
	forwardScrollToLanes,
	LONG_PRESS_MS,
	scrollBoxBy,
	TOUCH_PAN_SLOP_PX,
	WHEEL_LINE_PX,
	wheelScrollDelta,
} from "../packages/actioneditor-editor/editor/timeline/forward-scroll";
import { holdToBoxSelect } from "../packages/actioneditor-editor/editor/timeline/lane-touch-box";
import {
	slotIndexAt,
	trackHeaderHoldTarget,
} from "../packages/actioneditor-editor/editor/timeline/track-touch-reorder";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const EDITOR = "packages/actioneditor-editor/editor";

test("1. the export menu's rows use the room below the button, and the size line never covers one", () => {
	const toolbar = read(`${EDITOR}/Toolbar.tsx`);
	const start = toolbar.lastIndexOf("<DropdownMenuContent", toolbar.indexOf("data-export-menu"));
	const end = toolbar.indexOf("</DropdownMenuContent>", start);
	assert.ok(start >= 0 && end > start, "the export menu is where it was");
	const menu = toolbar.slice(start, end);
	assert.match(menu, /collisionPadding=\{8\}/, "kept clear of the window's edge");
	assert.doesNotMatch(toolbar, /max-h-\[400px\]/, "the fixed cap that hid Image… is gone");
	assert.match(menu, /flex flex-col overflow-hidden/, "heading, rows and size line stack in one column");
	assert.match(menu, /min-h-0 overflow-y-auto overscroll-contain" data-export-menu-rows/, "only the rows scroll");
	assert.match(menu, /"shrink-0 bg-background-tertiary/, "the size line keeps its height below the rows");
	assert.match(menu, /"Image…"|exportKindOptions\.map/, "the three kinds are still listed");
	// The base class keeps the menu inside the window: Radix's available height.
	const base = read("packages/actioneditor-ui/src/components/dropdown-menu.tsx");
	assert.match(base, /max-h-\[var\(--radix-dropdown-menu-content-available-height\)\]/);
});

const kf = (id: string, property = "opacity"): Keyframe =>
	({ id, time: 0, property, value: 1, easing: "linear" }) as Keyframe;

test("2. the Keyframe Editor finds a title in the TitleEngine and writes it there", () => {
	const title = { startTime: 1, duration: 3, keyframes: [kf("a")] };
	const emoji = { startTime: 0, duration: 2, keyframes: [], type: "emoji" };
	const sources = {
		getMediaClip: () => undefined,
		getTextClip: (id: string) => (id === "t1" ? title : undefined),
		getStickerClip: (id: string) => (id === "e1" ? emoji : undefined),
		getLottieClip: (id: string) =>
			id === "l1" ? { startTime: 0, duration: 1, keyframes: [] } : undefined,
		getSceneClip: (id: string) =>
			id === "s1" ? { startTime: 0, duration: 1, keyframes: [] } : undefined,
	};
	const found = findKeyframeClip("t1", sources);
	assert.equal(found?.kind, "text");
	assert.equal(found?.duration, 3);
	assert.deepEqual(found?.keyframes.map((k) => k.id), ["a"]);
	assert.equal(keyframesUnavailableReason("text"), null, "titles take keyframes");
	assert.equal(findKeyframeClip("e1", sources)?.kind, "emoji");
	assert.equal(findKeyframeClip("nope", sources), null);

	// A kind that does not take keyframes here says so, naming the kind.
	const lottie = findKeyframeClip("l1", sources);
	assert.match(keyframesUnavailableReason(lottie?.kind ?? "media") ?? "", /Lottie/);
	assert.match(keyframesUnavailableReason("scene3d") ?? "", /3D scene/);
	assert.match(keyframesUnavailableReason("object3d") ?? "", /3D object/);

	// Each kind is written with the action for where it lives.
	const calls: string[] = [];
	const writers = {
		updateClipKeyframes: () => {
			calls.push("media");
			return true;
		},
		updateTextClipKeyframes: () => {
			calls.push("text");
			return {};
		},
		updateGraphicClipKeyframes: () => {
			calls.push("graphic");
			return true;
		},
	};
	assert.equal(writeClipKeyframes({ id: "t1", kind: "text" }, [], writers), true);
	assert.equal(writeClipKeyframes({ id: "e1", kind: "emoji" }, [], writers), true);
	assert.equal(writeClipKeyframes({ id: "m1", kind: "media" }, [], writers), true);
	assert.equal(writeClipKeyframes({ id: "l1", kind: "lottie" }, [], writers), false);
	assert.deepEqual(calls, ["text", "graphic", "media"]);
	const missingTitle = { ...writers, updateTextClipKeyframes: () => null };
	assert.equal(writeClipKeyframes({ id: "t1", kind: "text" }, [], missingTitle), false);

	const editor = read(`${EDITOR}/EditorInterface.tsx`);
	assert.match(editor, /findEditorKeyframeClip\(clipId\)/);
	assert.match(
		editor,
		/\}, \[selectedItems, project\]\);/,
		"keyed on the selection itself: a stable getter kept the old clip",
	);
	assert.doesNotMatch(editor, /updateClipKeyframes\(/, "every write goes through writeEditorClipKeyframes");
	const panel = read(`${EDITOR}/KeyframeEditorPanel.tsx`);
	assert.doesNotMatch(panel, /Select a clip with keyframes to edit/);
	assert.match(panel, /unavailableReason \?\? t\("selectClip"\)/);
	assert.match(read("lib/i18n/messages/en/editorPanelsA.json"), /"selectClip": "Select a clip on the timeline to edit its keyframes\."/);
	const section = read(`${EDITOR}/inspector/KeyframesSection.tsx`);
	assert.match(section, /writeEditorClipKeyframes\(target, next\)/);
	assert.doesNotMatch(section, /const \{ getClip, updateClipKeyframes, project \} = useProjectStore\(\)/);
});

test("3. the phone's Pipeline and Review Queue always open, and say what is missing", () => {
	const base = { activePipelineId: null, guest: false };
	for (const panel of ["pipeline", "review"] as const) {
		assert.equal(pipelinePanelBlock({ ...base, panel }), "pick", `${panel} with no pipeline`);
	}
	assert.equal(
		pipelinePanelBlock({ ...base, panel: "pipeline", activeLivestreamId: "live_1" }),
		null,
		"a selected livestream opens in the Pipeline panel",
	);
	const guest = { panel: "review" as const, activePipelineId: "lpipe_abc", guest: true };
	assert.equal(pipelinePanelBlock(guest), "signup");
	assert.equal(pipelinePanelBlock({ ...guest, panel: "pipeline" }), null, "a guest's pipeline settings open");
	assert.equal(
		pipelinePanelBlock({ panel: "review", activePipelineId: "lpipe_abc", guest: false }),
		"device-only",
	);
	assert.equal(
		pipelinePanelBlock({ panel: "review", activePipelineId: "pc_123", guest: false }),
		null,
	);

	const toolbar = read(`${EDITOR}/Toolbar.tsx`);
	assert.doesNotMatch(toolbar, /needsPipeline/, "the rows are no longer hidden");
	assert.match(toolbar, /data-mobile-panel-row=\{id\}/);
	assert.match(toolbar, /phonePanelRows\("panels"\)\.map\(/, "the rows come from the panel registry, unfiltered by a pipeline");
	const editor = read(`${EDITOR}/EditorInterface.tsx`);
	assert.match(
		editor,
		/const openMobilePanel = useCallback\(\(p: MobileOpenablePanel\) => \{\n\t\tsetMobilePanel\(p\);\n\t\}, \[\]\);/,
		"no early return: Publish selects a pipeline and opens Review in one tick",
	);
	assert.match(editor, /<MobilePipelinePanelGate/);
	const gate = read(`${EDITOR}/MobilePipelinePanelGate.tsx`);
	const gateCopy = read("lib/i18n/messages/en/editorPanelsB.json");
	assert.match(gate, /t\("newPipeline"\)/);
	assert.match(gateCopy, /"newPipeline": "New pipeline"/);
	assert.match(gate, /guestSignInHref\(\)/);
	assert.match(gate, /t\("openPipelineSettings"\)/);
	assert.match(gateCopy, /"openPipelineSettings": "Open pipeline settings"/);
});

test("4. scrolling over the track names moves the lanes", () => {
	const page = { width: 800, height: 300 };
	assert.deepEqual(wheelScrollDelta({ deltaX: 0, deltaY: 40, deltaMode: 0, shiftKey: false }, page), { left: 0, top: 40 });
	assert.deepEqual(wheelScrollDelta({ deltaX: 0, deltaY: 3, deltaMode: 1, shiftKey: false }, page), { left: 0, top: 3 * WHEEL_LINE_PX });
	assert.deepEqual(wheelScrollDelta({ deltaX: 0, deltaY: 1, deltaMode: 2, shiftKey: false }, page), { left: 0, top: 300 });
	assert.deepEqual(
		wheelScrollDelta({ deltaX: 0, deltaY: 30, deltaMode: 0, shiftKey: true }, page),
		{ left: 30, top: 0 },
		"Shift and the wheel scroll sideways",
	);
	assert.deepEqual(wheelScrollDelta({ deltaX: 25, deltaY: 4, deltaMode: 0, shiftKey: false }, page), { left: 25, top: 4 });

	// A box that clamps like the DOM: at an edge it reports no movement.
	const clamped = (max: number) => {
		let top = 0;
		return {
			scrollLeft: 0,
			get scrollTop() {
				return top;
			},
			set scrollTop(v: number) {
				top = Math.max(0, Math.min(max, v));
			},
		};
	};
	const lanes = clamped(100);
	assert.equal(scrollBoxBy(lanes, 0, 60), true);
	assert.equal(lanes.scrollTop, 60);
	assert.equal(scrollBoxBy(lanes, 0, 60), true);
	assert.equal(lanes.scrollTop, 100);
	assert.equal(scrollBoxBy(lanes, 0, 60), false, "at the end the page may scroll instead");

	const timeline = read(`${EDITOR}/Timeline.tsx`);
	assert.match(
		timeline,
		/forwardScrollToLanes\(\s*node,\s*\(\) => tracksRef\.current,\s*trackReorderHold\(node, \{/,
	);
	assert.match(timeline, /ref=\{headerColumnRef\}\n\s*data-timeline-track-names/);
	const forward = read(`${EDITOR}/timeline/forward-scroll.ts`);
	assert.match(forward, /addEventListener\("wheel", onWheel, \{ passive: false \}\)/);
	assert.match(forward, /column\.style\.touchAction = "none"/);
});

test("5. a finger drags a selected clip; a swipe on an unselected one scrolls", () => {
	const mouse = { button: 0, pointerType: "mouse" };
	const finger = { button: 0, pointerType: "touch" };
	assert.equal(pressCanDrag(mouse, { selected: false }), true, "a mouse drags any clip, as before");
	assert.equal(pressCanDrag({ ...mouse, button: 2 }, { selected: true }), false);
	assert.equal(pressCanDrag(finger, { selected: false }), false, "the browser scrolls; a tap selects");
	assert.equal(pressCanDrag(finger, { selected: true }), true);
	assert.equal(pressCanDrag(finger, { selected: true, locked: true }), false);
	assert.equal(clipTouchAction(true), "none");
	assert.equal(clipTouchAction(false), "auto");
	assert.equal(passedDragThreshold({ x: 0, y: 0 }, { x: 6, y: 0 }, "mouse"), true);
	assert.equal(passedDragThreshold({ x: 0, y: 0 }, { x: 6, y: 0 }, "touch"), false, "a finger jitters more");
	assert.equal(passedDragThreshold({ x: 0, y: 0 }, { x: 6, y: 6 }, "touch"), true);

	for (const file of [
		"ClipComponent.tsx",
		"TextClipComponent.tsx",
		"ShapeClipComponent.tsx",
		"Scene3DClipComponent.tsx",
	]) {
		const src = read(`${EDITOR}/timeline/${file}`);
		assert.doesNotMatch(src, /"mousemove"|"mouseup"/, `${file} follows pointer events`);
		assert.match(src, /"pointercancel"/, `${file} ends a press the browser takes away`);
		assert.match(src, /onPointerDown=/, file);
		assert.match(src, /touchAction: clipTouchAction\(/, file);
		// The press's mouse event must still stop at the clip, or the lanes
		// start a box selection under it.
		assert.match(src, /onMouseDown=/, file);
	}
	const timeline = read(`${EDITOR}/Timeline.tsx`);
	const follow = timeline.slice(timeline.indexOf("const followTrimDrag"), timeline.indexOf("const followEngineTrimDrag"));
	assert.match(follow, /"pointerup"/, "a trim by finger is recorded on its drop too");
	assert.doesNotMatch(follow, /"mouseup"/);
});

test("6. selecting a clip scrolls the Inspector, and only it, to the clip's sections", () => {
	// Block below the fold: scroll so it sits near the top.
	assert.equal(
		revealSelectionScrollTop({ blockTop: 900, scrollTop: 0, clientHeight: 500, scrollHeight: 2000 }),
		888,
	);
	// Already in sight, or scrolled past: stay put.
	assert.equal(revealSelectionScrollTop({ blockTop: 200, scrollTop: 0, clientHeight: 500, scrollHeight: 2000 }), null);
	assert.equal(revealSelectionScrollTop({ blockTop: 200, scrollTop: 600, clientHeight: 500, scrollHeight: 2000 }), null);
	// Only its top edge showing counts as out of sight.
	assert.equal(
		revealSelectionScrollTop({ blockTop: 470, scrollTop: 0, clientHeight: 500, scrollHeight: 2000 }),
		458,
	);
	// Never past the end of the panel's content.
	assert.equal(
		revealSelectionScrollTop({ blockTop: 1900, scrollTop: 0, clientHeight: 500, scrollHeight: 2000 }),
		1500,
	);

	const inspector = read(`${EDITOR}/InspectorPanel.tsx`);
	assert.match(inspector, /ref=\{scrollRootRef\}\n\s*data-tour="inspector"/);
	assert.match(inspector, /ref=\{selectionStartRef\}/);
	assert.match(inspector, /if \(target !== null\) root\.scrollTop = target;/, "at once, so a click right after lands");
	const effect = inspector.slice(inspector.indexOf("const scrollRootRef"), inspector.indexOf("const aiScene = useAiSceneForClip"));
	assert.doesNotMatch(effect, /scrollIntoView/, "scrollIntoView would move the page and the editor too");
});

test("7. a Media Library search with no match says so, names the search and what the box covers", () => {
	const items = [
		{ name: "Intro.mp4" },
		{ name: "voice.wav", isPlaceholder: true },
		{ name: "Logo.png" },
	];
	assert.deepEqual(filterMediaLibrary(items, { query: "  INTRO ", onlyMissing: false }).map((i) => i.name), ["Intro.mp4"]);
	assert.deepEqual(filterMediaLibrary(items, { query: "", onlyMissing: true }).map((i) => i.name), ["voice.wav"]);
	assert.equal(filterMediaLibrary(items, { query: "title", onlyMissing: false }).length, 0);

	const state = (shownCount: number, query: string, libraryCount = 3, onlyMissing = false) =>
		mediaLibraryEmptyState({ libraryCount, shownCount, query, onlyMissing });
	assert.equal(state(0, "title"), "no-match");
	assert.equal(state(0, "title", 0), "no-match", "even an empty library answers the search");
	assert.equal(state(0, ""), "empty-library");
	assert.equal(state(0, "", 0), "empty-library");
	assert.equal(state(0, "", 3, true), "no-missing");
	assert.equal(state(2, "o"), null);

	assert.match(MEDIA_SEARCH_PLACEHOLDER, /files/);
	const assets = read(`${EDITOR}/inspector/ProjectAssetsSections.tsx`);
	assert.doesNotMatch(assets, /placeholder="Search media"/);
	assert.match(assets, /t\("noMatch", \{ query: trimmedSearch \}\)/);
	assert.match(read("lib/i18n/messages/en/inspector.json"), /"noMatch": "No files match \\"\{query\}\\"\."/);
	assert.match(assets, /mediaEmptyState === "empty-library" \?/, "the import box only for an empty library");
	assert.doesNotMatch(assets, /\{filteredItems\.length === 0 \? \(\n\s*<button/);
});

test("8. a small box in the preview keeps its handles off what it selects", () => {
	// "New title" at 76px on a 1080x1920 frame shown 150px wide: about 57 by 13.
	const title = { y: 120, width: 57, height: 13 };
	const small = selectionOverlayLayout({ box: title, frameHeight: 267, handlePx: 16 });
	assert.equal(small.compact, true);
	assert.equal(small.cornerOffset, -16, "the corner handles sit wholly outside the box");
	assert.deepEqual(
		small.handles.map((h) => h.handle),
		["nw", "ne", "sw", "se", "n", "s"],
		"bars above and below stretch its height; its 13px sides are too short for one",
	);
	assert.equal(small.showEdgeHandles, true);
	assert.equal(small.showMoveBadge, false, "the box itself is the move target");
	assert.ok(
		small.lockTop !== null && small.lockTop + LOCK_BUTTON_HEIGHT_PX <= small.cornerOffset,
		"the lock sits above the corner handles",
	);
	// Near the top of the frame the lock goes below the box and its handles.
	const nearTop = selectionOverlayLayout({ box: { ...title, y: 10 }, frameHeight: 267, handlePx: 16 });
	assert.ok(nearTop.lockTop !== null && nearTop.lockTop >= title.height + 16);
	// With room for neither, it is left off rather than drawn on the box.
	assert.equal(
		selectionOverlayLayout({ box: { y: 10, width: 40, height: 240 }, frameHeight: 267, handlePx: 16 }).lockTop,
		null,
	);

	// A large box is drawn as before: handles on its corners and edges, the
	// badge in the middle, the lock 32px above.
	const large = selectionOverlayLayout({
		box: { y: 100, width: 300, height: 200 },
		frameHeight: 600,
		handlePx: 16,
		tabPx: 24,
	});
	const { handles: largeHandles, ...largeRest } = large;
	assert.deepEqual(largeRest, {
		compact: false,
		cornerOffset: -8,
		showEdgeHandles: true,
		showMoveBadge: true,
		lockTop: -32,
	});
	// Where SelectionOverlay drew them before: corners centred on the corners
	// (left/top -8, right/bottom -8), 24 by 16 tabs centred on each edge.
	assert.deepEqual(
		Object.fromEntries(
			largeHandles.map((h) => [h.handle, [h.mark.left, h.mark.top, h.mark.width, h.mark.height]]),
		),
		{
			nw: [-8, -8, 16, 16],
			ne: [292, -8, 16, 16],
			sw: [-8, 192, 16, 16],
			se: [292, 192, 16, 16],
			n: [138, -8, 24, 16],
			s: [138, 192, 24, 16],
			w: [-8, 88, 16, 24],
			e: [292, 88, 16, 24],
		},
	);
	for (const h of largeHandles) {
		assert.deepEqual(h.hit, h.mark, `${h.handle}: a mouse presses what is drawn`);
		assert.equal(h.shape, "square");
	}
	// In between, the edge handles stay and the badge, which would cover a
	// third of the box, goes.
	const mid = selectionOverlayLayout({ box: { y: 100, width: 80, height: 70 }, frameHeight: 600, handlePx: 20 });
	assert.equal(mid.showEdgeHandles, true);
	assert.equal(mid.showMoveBadge, false);
	assert.equal(mid.cornerOffset, -10);

	// Whatever the box, the lock never lands on it, on a handle, or past the
	// frame, under a mouse or a finger.
	for (const coarse of [false, true]) {
		for (const y of [0, 20, 60, 200]) {
			for (const height of [4, 13, 40, 63, 64, 120, 300]) {
				for (const width of [10, 57, 64, 200]) {
					const { lockTop, handles } = selectionOverlayLayout({
						box: { y, width, height },
						frameHeight: 400,
						handlePx: 16,
						coarse,
					});
					if (lockTop === null) continue;
					const where = `${width}x${height} at ${y}${coarse ? " (finger)" : ""}`;
					assert.ok(lockTop + LOCK_BUTTON_HEIGHT_PX <= 0 || lockTop >= height, where);
					assert.ok(y + lockTop >= 0 && y + lockTop + LOCK_BUTTON_HEIGHT_PX <= 400, where);
					for (const { hit, handle } of handles) {
						assert.ok(
							lockTop + LOCK_BUTTON_HEIGHT_PX <= hit.top || lockTop >= hit.top + hit.height,
							`${where}: the lock is clear of ${handle}`,
						);
					}
				}
			}
		}
	}

	// Pictures and videos, titles, then shapes, SVGs, stickers and 3D scenes
	// all draw the one overlay.
	const preview = readSource(`${EDITOR}/Preview.tsx`);
	assert.equal((preview.match(/<SelectionOverlay\s/g) ?? []).length, 3);
	for (const tone of ["media", "text", "shape"]) assert.match(preview, new RegExp(`tone="${tone}"`));
	assert.equal(
		(preview.match(/onTap=\{handleCanvasClick\}/g) ?? []).length,
		3,
		"a tap on the box selects what is drawn there, as a click on the canvas did",
	);
	assert.doesNotMatch(preview, /"mousemove"|"mouseup"/, "the preview's drags, captions too, follow pointer events");
	assert.match(preview, /onPointerMove=\{interactionMode !== "none" \? handleMouseMove : undefined\}/);
	assert.match(preview, /window\.addEventListener\("pointercancel", handleGlobalPointerUp\)/);
	assert.match(preview, /onPointerDown=\{handleCaptionPointerDown\}/);
	const overlay = read(`${EDITOR}/preview/SelectionOverlay.tsx`);
	assert.doesNotMatch(overlay, /-top-8/, "the lock's place comes from the layout");
	assert.match(overlay, /whitespace-nowrap/, "the lock's label no longer wraps down over a narrow box");
	assert.match(overlay, /pointer-events-auto cursor-move touch-none select-none/, "the box moves the clip");
	assert.match(overlay, /passedDragThreshold\(press, now, press\.pointerType\)/, "a tap does not nudge it");
	assert.equal(
		(overlay.match(/pointer-events-auto touch-none/g) ?? []).length,
		2,
		"the badge and every resize handle take a finger",
	);
	assert.match(overlay, /\{layout\.handles\.map\(\(\{ handle, hit, mark, shape \}\) => \(/, "the layout places every handle");
	assert.match(overlay, /const coarse = useCoarsePointer\(\);/);
});

test("9. the phone menu's Keyframe Editor opens in the phone layout, with the side panel's content", () => {
	const toolbar = read(`${EDITOR}/Toolbar.tsx`);
	// The row and the sheet come from the panel registry (test/phone-panels.test.ts):
	// the row opens the panel's sheet, the side panel's toggle opened nothing on a phone.
	assert.match(toolbar, /\.\.\.phonePanelRows\("settings"\),/);
	assert.match(toolbar, /onClick: \(\) => onOpenMobilePanel\?\.\(panel\.id\),/);
	assert.match(read(`${EDITOR}/builtin-parts.ts`), /\{ id: "keyframes",[^\n]*phone: \{ order: 50, menu: "settings", tour: "keyframe-editor-btn" \}/);
	const editor = read(`${EDITOR}/EditorInterface.tsx`);
	assert.match(editor, /\{panelTitle\(mobileSheet, true\)\}/);
	assert.match(editor, /\{mobileSheet\.render\?\.\(phonePanelContext\)\}/, "the phone draws the panel");
	assert.match(read("lib/i18n/messages/en/toolbar.json"), /"keyframes": "Keyframe Editor"/);
	const at = editor.indexOf("const phonePanelContext: SidePanelContext = {");
	assert.ok(at >= 0);
	const phone = editor.slice(at, editor.indexOf("\n\t};\n", at));
	assert.match(phone, /\.\.\.sidePanelContext\.keyframes\.props,\n\s*fill: true,/, "the side panel's clip, handlers and messages");
	assert.match(editor, /unavailableReason: keyframeEditorTarget\.reason,/, "the side panel's messages for a clip without keyframes");
	assert.match(phone, /onShowInspector: \(\) => setMobilePanel\("inspector"\),/);
	assert.match(
		editor,
		/setMobilePanel\(\(cur\) => \(cur === "keyframes" \? cur : "inspector"\)\)/,
		"picking a clip keeps the Keyframe Editor open on it",
	);
	const panel = read(`${EDITOR}/KeyframeEditorPanel.tsx`);
	assert.match(panel, /openInspectorSection\("keyframes"\);\n\s*onShowInspector\?\.\(\);/);
	assert.match(panel, /const graphWidth = fill\n/, "the graph fits a phone");
	assert.doesNotMatch(panel, /onMouse|"mouseup"/, "the graph follows pointer events");
	assert.match(panel, /cursor-crosshair touch-none/);
	assert.match(panel, /"pointercancel"/);
});

test("10. a pipeline's To review says what is missing, and no Schedule panel is left in the layout", () => {
	assert.equal(pipelinePanelBlock({ panel: "review", activePipelineId: null, guest: true }), "pick");
	assert.equal(pipelinePanelBlock({ panel: "review", activePipelineId: "lpipe_1", guest: true }), "signup");
	const store = read("packages/actioneditor-editor/stores/ui-store.ts");
	assert.doesNotMatch(store, /\|\s*"schedule"/, "no schedule panel id");
	assert.match(store, /delete persistedPanels\.schedule;/, "a saved layout loses its schedule entry");
	assert.equal(
		pipelinePanelBlock({ panel: "review", activePipelineId: "lpipe_1", guest: false }),
		"device-only",
	);

	// The Schedule panel is retired: the
	// bottom bar's Upcoming and Publish → Past posts replace it at every width.
	const editor = read(`${EDITOR}/EditorInterface.tsx`);
	assert.doesNotMatch(editor, /SchedulePanel|compactScheduleOpen/);
	assert.equal(existsSync(join(ROOT, `${EDITOR}/SchedulePanel.tsx`)), false);
	const gate = read(`${EDITOR}/MobilePipelinePanelGate.tsx`);
	assert.match(gate, /export function PipelineAccountNote\(/);
	const drawer = read(`${EDITOR}/PipelineDetailDrawer.tsx`);
	// A guest's or device-only pipeline's To review lists the videos made on this device, with the account note.
	assert.match(drawer, /<LocalPostsPanel pipelineId=\{pipelineId\} guest=\{reviewNote === "signup"\} \/>/);
	assert.match(
		drawer,
		/className=\{reviewNote \? "hidden" : "contents"\}/,
		"the queue stays mounted under the note: it fills the AI copy section",
	);
});

test("11. a finger moves and trims captions, resizes a track and the timeline, and scrubs the ruler", () => {
	for (const file of [
		"timeline/CaptionsLane.tsx",
		"timeline/TrackLane.tsx",
		"timeline/TimeRuler.tsx",
		"EditorInterface.tsx",
	]) {
		const src = read(`${EDITOR}/${file}`);
		assert.doesNotMatch(src, /"mousemove"|"mouseup"/, `${file} follows pointer events`);
		assert.match(src, /"pointercancel"/, `${file} ends a press the browser takes away`);
		assert.match(src, /onPointerDown=/, file);
		assert.match(src, /onMouseDown=/, `${file}: the press's mouse event still stops there`);
	}
	const captions = read(`${EDITOR}/timeline/CaptionsLane.tsx`);
	assert.match(captions, /touchAction: clipTouchAction\(isSelected\)/, "a swipe on an unselected caption scrolls");
	assert.match(captions, /pressCanDrag\(e, \{ selected: isSelected \}\)/);
	assert.match(read(`${EDITOR}/timeline/TimeRuler.tsx`), /select-none touch-none/, "the ruler scrubs, it does not scroll");
	assert.match(read(`${EDITOR}/timeline/TrackLane.tsx`), /touch-none cursor-row-resize/);
	assert.match(read(`${EDITOR}/EditorInterface.tsx`), /cursor-row-resize touch-none/);
});

test("12. a small box's sides stretch one at a time, from handles outside it", () => {
	const names = (width: number, height: number, coarse = false) =>
		selectionOverlayLayout({ box: { y: 200, width, height }, frameHeight: 800, handlePx: 16, tabPx: 24, coarse })
			.handles.map((h) => h.handle)
			.join(" ");
	assert.equal(names(57, 13), "nw ne sw se n s", "a short title stretches its height from above or below");
	assert.equal(names(57, 13, true), "nw ne sw se n s");
	assert.equal(names(13, 57), "nw ne sw se w e");
	assert.equal(names(20, 20), "nw ne sw se n s w e", "16px between the corners holds a bar for a mouse");
	assert.equal(names(20, 20, true), "nw ne sw se", "but is too short for a finger: corners only");
	assert.equal(names(14, 14), "nw ne sw se");
	assert.equal(names(300, 200), "nw ne sw se n s w e");

	// What a mouse presses on a small box: the 6px bar drawn in the middle of
	// the band the corners sit in, and that band between the corners.
	const title = selectionOverlayLayout({ box: { y: 200, width: 57, height: 13 }, frameHeight: 800, handlePx: 16, tabPx: 24 });
	const north = title.handles.find((h) => h.handle === "n");
	assert.deepEqual(north?.hit, { left: 2, top: -16, width: 53, height: 16 });
	assert.deepEqual(north?.mark, { left: 16.5, top: -11, width: 24, height: 6 });
	assert.equal(north?.shape, "bar");

	// The part of a rectangle that lies on the box, if any.
	const onBox = (r: HandleRect, width: number, height: number) => {
		const left = Math.max(r.left, 0);
		const top = Math.max(r.top, 0);
		const right = Math.min(r.left + r.width, width);
		const bottom = Math.min(r.top + r.height, height);
		return right > left && bottom > top ? { left, top, right, bottom } : null;
	};
	const contains = (outer: HandleRect, inner: HandleRect) =>
		inner.left >= outer.left &&
		inner.top >= outer.top &&
		inner.left + inner.width <= outer.left + outer.width &&
		inner.top + inner.height <= outer.top + outer.height;

	const sides = [4, 10, 13, 14, 16, 20, 27, 28, 40, 57, 63, 64, 90, 300];
	for (const coarse of [false, true]) {
		const reach = coarse ? TOUCH_REACH_PX : 0;
		const edgeMin = coarse ? EDGE_MIN_TOUCH_PX : EDGE_MIN_PX;
		for (const { handlePx, tabPx } of [
			{ handlePx: 16, tabPx: 24 },
			{ handlePx: 20, tabPx: 32 },
		]) {
			for (const width of sides) {
				for (const height of sides) {
					const layout = selectionOverlayLayout({
						box: { y: 200, width, height },
						frameHeight: 800,
						handlePx,
						tabPx,
						coarse,
					});
					const where = `${width}x${height}, ${handlePx}px handles${coarse ? ", finger" : ""}`;
					const box = { left: 0, top: 0, width, height };
					assert.deepEqual(
						layout.handles.slice(0, 4).map((h) => h.handle),
						["nw", "ne", "sw", "se"],
						`${where}: every box keeps its four corners`,
					);
					layout.handles.forEach((a, i) => {
						const what = `${where}: ${a.handle}`;
						assert.ok(contains(a.hit, a.mark), `${what} is drawn inside where it takes a press`);
						for (const b of layout.handles.slice(i + 1)) {
							assert.ok(!rectsOverlap(a.hit, b.hit), `${what} and ${b.handle} do not overlap`);
						}
						if (layout.compact) {
							assert.ok(!rectsOverlap(a.hit, box), `${what} stays off the box`);
						} else {
							// A larger box's handles reach onto it exactly as far as before.
							assert.deepEqual(onBox(a.hit, width, height), onBox(a.mark, width, height), `${what} only grows outward`);
						}
						if (a.handle.length === 2) {
							assert.equal(a.hit.width, handlePx + reach, `${what} width`);
							assert.equal(a.hit.height, handlePx + reach, `${what} height`);
						} else {
							const across = a.handle === "n" || a.handle === "s";
							const depth = across ? a.hit.height : a.hit.width;
							const length = across ? a.hit.width : a.hit.height;
							assert.ok(depth >= handlePx + reach, `${what} is ${depth}px deep`);
							assert.ok(length >= (layout.compact ? edgeMin : tabPx), `${what} is ${length}px long`);
						}
					});
				}
			}
		}
	}
});

test("13. Publish from the export opens the review queue at every width", () => {
	const editor = read(`${EDITOR}/EditorInterface.tsx`);
	assert.match(editor, /onOpenPublish=\{openPublish\}/);
	const start = editor.indexOf("const openPublish = useCallback(");
	assert.ok(start >= 0);
	const publish = editor.slice(start, editor.indexOf("[isMobile, openMobilePanel, selectPipeline]", start));
	assert.match(publish, /selectPipeline\(pipelineId\);/, "selects the pipeline the clip went to, and opens its drawer");
	assert.match(publish, /setReviewReloadToken\(\(t\) => t \+ 1\);/);
	assert.match(publish, /if \(isMobile\) \{\n\s*openMobilePanel\("review"\);\n\s*return;\n\s*\}/, "a phone opens its Review panel as before");
	assert.match(publish, /setMobileInspectorOpen\(false\);/, "the mid-width drawer makes way");
	assert.match(publish, /setPublishRequestKey\(Date\.now\(\)\);/);
	assert.match(editor, /if \(publishRequestKey\) setPublishRequestKey\(0\);/, "a drawer opened later starts where it was left");
	assert.equal(
		(editor.match(/requestedTab=\{publishRequestKey \? "publish" : null\}\n\s*requestedTabKey=\{publishRequestKey\}/g) ?? []).length,
		1,
		"the drawer beside the preview (inline at desktop width, floating at mid width)",
	);
	const drawer = read(`${EDITOR}/PipelineDetailDrawer.tsx`);
	assert.match(drawer, /if \(requestedTab\) setActiveTab\(requestedTab\);\n\s*if \(requestedTab === "publish"\) setPublishPanel\("review"\);/);
	assert.match(
		drawer,
		/<ReviewQueueRail\n\s*variant="embedded"\n\s*preferSelected\n/,
		"To review lists this pipeline's queue, not the open template's",
	);
});

test("14. the phone's Review Queue and Schedule open on the open template's pipeline", () => {
	const pick = (selectedPipelineId: string | null, templatePipelineId: string | null | undefined, preferSelected: boolean) =>
		resolvePanelPipeline({ selectedPipelineId, templatePipelineId, preferSelected });
	// The phone and the mid-width drawer: the pick, else the template's.
	assert.deepEqual(pick(null, "pc_tpl", true), { pipelineId: "pc_tpl", resolving: false });
	assert.deepEqual(pick("pc_sel", "pc_tpl", true), { pipelineId: "pc_sel", resolving: false });
	assert.deepEqual(pick("pc_sel", undefined, true), { pipelineId: "pc_sel", resolving: false });
	assert.deepEqual(pick(null, undefined, true), { pipelineId: null, resolving: true }, "still looking");
	assert.deepEqual(pick(null, null, true), { pipelineId: null, resolving: false }, "in no pipeline");
	// The desktop Schedule rail: the template's, else the pick.
	assert.deepEqual(pick("pc_sel", "pc_tpl", false), { pipelineId: "pc_tpl", resolving: false });
	assert.deepEqual(pick("pc_sel", undefined, false), { pipelineId: "pc_sel", resolving: false });
	assert.deepEqual(pick("pc_sel", null, false), { pipelineId: "pc_sel", resolving: false });

	const block = (scope: { pipelineId: string | null; resolving: boolean }, guest = false) =>
		resolvedPanelBlock({ panel: "review", scope, guest });
	assert.equal(block({ pipelineId: null, resolving: true }), null, "no pick list while the lookup runs");
	assert.equal(block({ pipelineId: null, resolving: false }), "pick");
	assert.equal(block({ pipelineId: "pc_tpl", resolving: false }), null, "the template's pipeline opens");
	assert.equal(block({ pipelineId: "lpipe_1", resolving: false }), "device-only");
	assert.equal(block({ pipelineId: "lpipe_1", resolving: false }, true), "signup");

	const editor = read(`${EDITOR}/EditorInterface.tsx`);
	assert.match(editor, /const panelScope = useEditorPipelineScope\(activePipelineId, \{\n\s*preferSelected: true,\n\s*\}\);/);
	const gate = editor.slice(editor.indexOf("const mobilePipelineGate ="), editor.indexOf("return (", editor.indexOf("const mobilePipelineGate =")));
	assert.match(gate, /mobilePanel === "review"\n\s*\? resolvedPanelBlock\(\{\n\s*panel: mobilePanel,\n\s*scope: panelScope,/);
	assert.match(editor, /mobilePanel === "review" &&\n\s*panelPipelineId &&\n\s*!mobilePipelineGate && \(/);
	assert.match(editor, /pipelineId=\{panelPipelineId\}/);
	const scope = read(`${EDITOR}/useEditorPipelineScope.ts`);
	assert.match(scope, /resolvePanelPipeline\(\{/, "ReviewQueueRail resolves through it too");
	assert.match(scope, /useEditorTemplateId\(\)/, "an in-place template switch looks up the new template");
	assert.doesNotMatch(scope, /useMemo\(getEditorRouteIds, \[\]\)/);
});

test("15. a finger crops, moves motion path points, bends curves and turns colour wheels", () => {
	for (const file of [
		"preview/CropModeView.tsx",
		"preview/MotionPathHandles.tsx",
		"inspector/CurvesEditor.tsx",
		"inspector/ColorWheelsControl.tsx",
	]) {
		const src = read(`${EDITOR}/${file}`);
		assert.doesNotMatch(src, /"mousemove"|"mouseup"/, `${file} follows pointer events`);
		assert.match(src, /"pointercancel"/, `${file} ends a press the browser takes away`);
		assert.match(src, /onPointerDown=/, file);
		assert.match(src, /e\.button !== 0 \|\| !e\.isPrimary/, `${file}: the main button, the first finger`);
		assert.match(src, /pointerId/, `${file}: a second finger is ignored`);
	}
	const crop = read(`${EDITOR}/preview/CropModeView.tsx`);
	assert.equal((crop.match(/pointer-events-auto touch-none/g) ?? []).length, 5, "four edges and the corners");
	assert.match(crop, /cursor-move touch-none"/);
	assert.equal((crop.match(/onMouseDown=\{stopMouseDown\}/g) ?? []).length, 6, "the box and every handle still stop the mouse press");
	assert.match(crop, /hidden pointer-coarse:block/, "handles take a press further out under a finger");

	const overlay = read(`${EDITOR}/preview/MotionPathOverlay.tsx`);
	assert.match(overlay, /className="absolute inset-0 pointer-events-none touch-none"/, "Chrome reads touch-action from the svg for its shapes");
	const path = read(`${EDITOR}/preview/MotionPathHandles.tsx`);
	assert.doesNotMatch(path, /onMouseEnter|onMouseLeave/, "a finger's press does not leave a point lit");
	assert.match(path, /if \(e\.pointerType === "mouse"\) onPointHover\(index\);/);
	assert.match(
		path,
		/if \(touchPressRef\.current \|\| pointerType === "touch" \|\| pointerType === "pen"\) \{\n\s*return;\n\s*\}/,
		"a long press to drag a point does not remove it",
	);

	const curves = read(`${EDITOR}/inspector/CurvesEditor.tsx`);
	assert.match(curves, /className="cursor-crosshair touch-none"/);
	assert.match(curves, /if \(pointPressRef\.current\) \{\n\s*pointPressRef\.current = false;\n\s*return;\n\s*\}/, "a press on a point adds no point");
	assert.match(curves, /onPointerDownCapture=\{\(\) => \{\n\s*pointPressRef\.current = false;/);

	const wheels = read(`${EDITOR}/inspector/ColorWheelsControl.tsx`);
	assert.match(wheels, /cursor-crosshair touch-none/);
	assert.doesNotMatch(wheels, /onMouseDown=/);
});

test("16. a tap on a timeline marker shows its remove button", () => {
	const marker = read(`${EDITOR}/timeline/MarkerIndicator.tsx`);
	assert.doesNotMatch(marker, /onMouseEnter|onMouseLeave/, "a finger's press sent mouseenter");
	assert.match(marker, /onPointerEnter=\{\(e\) => \{\n\s*if \(e\.pointerType === "mouse"\) setIsHovered\(true\);/);
	assert.match(marker, /if \(pressTypeRef\.current !== "mouse"\) setRevealed\(true\);/);
	// Also while the keyboard has the focus on it.
	assert.match(marker, /const active = isHovered \|\| revealed \|\| keyboardFocused;/);
	assert.match(marker, /\{active && onRemove && \(/);
	assert.match(marker, /window\.addEventListener\("pointerdown", hide, true\);/, "a press anywhere else hides it");
	// 24px for every pointer (WCAG 2.5.8), which is bigger than the 22px a finger got before.
	assert.match(marker, /onClick=\{handleRemove\}\n\s*className="[^"]*\bsize-6\b/, "24px under a finger and a mouse");
});

test("17. a finger holds a track's name to move the track; a swipe still scrolls", (t: TestContext) => {
	assert.equal(slotIndexAt([], 10), -1);
	const slots = [
		{ top: 0, bottom: 60 },
		{ top: 60, bottom: 140 },
		{ top: 140, bottom: 200 },
	];
	assert.equal(slotIndexAt(slots, -20), 0, "above the first track: the first");
	assert.equal(slotIndexAt(slots, 59), 0);
	assert.equal(slotIndexAt(slots, 60), 1);
	assert.equal(slotIndexAt(slots, 199), 2);
	assert.equal(slotIndexAt(slots, 900), 2, "below the last: the last");

	// A header's name or icon is held; its buttons and rename field take taps,
	// and a header being renamed (the mouse cannot drag it then) is not held.
	const header = { dataset: { trackHeader: "track_1" }, draggable: true };
	const inHeader = (insideButton: boolean, h: object = header) => ({
		closest: (selector: string) =>
			selector === "[data-track-header]" ? h : insideButton && selector.includes("button") ? {} : null,
	});
	assert.equal(trackHeaderHoldTarget(inHeader(false) as unknown as EventTarget), header);
	assert.equal(trackHeaderHoldTarget(inHeader(true) as unknown as EventTarget), null);
	assert.equal(
		trackHeaderHoldTarget(inHeader(false, { ...header, draggable: false }) as unknown as EventTarget),
		null,
	);
	assert.equal(trackHeaderHoldTarget(null), null);

	// The names column, driven as Chrome drives it.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const listeners = new Map<string, Set<(e: unknown) => void>>();
	const column = {
		style: { touchAction: "" },
		addEventListener: (type: string, fn: (e: unknown) => void) => {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type)?.add(fn);
		},
		removeEventListener: (type: string, fn: (e: unknown) => void) => listeners.get(type)?.delete(fn),
	};
	const lanes = { scrollLeft: 0, scrollTop: 0, clientWidth: 600, clientHeight: 300 };
	const HELD = { held: true } as unknown as EventTarget;
	const lifted: string[] = [];
	const calls: string[] = [];
	const cleanup = forwardScrollToLanes(
		column as unknown as HTMLElement,
		() => lanes as unknown as HTMLElement,
		{
			holdTarget: (target) => (target === HELD ? (header as unknown as HTMLElement) : null),
			onLift: (el, at: ClientPoint) => lifted.push(`${(el as unknown as typeof header).dataset.trackHeader}@${at.y}`),
			onLiftMove: (at) => calls.push(`move ${at.y}`),
			onLiftEnd: (at, moved) => calls.push(`end ${at.y} ${moved ? "moved" : "still"}`),
			onLiftCancel: () => calls.push("cancel"),
		},
	);
	assert.equal(column.style.touchAction, "none");
	let clickStopped = false;
	const fire = (type: string, init: Record<string, unknown> = {}) => {
		const e = {
			type,
			pointerType: "touch",
			isPrimary: true,
			pointerId: 7,
			clientX: 50,
			clientY: 100,
			target: HELD,
			preventDefault: () => {},
			stopPropagation: () => {
				clickStopped = true;
			},
			...init,
		};
		for (const fn of listeners.get(type) ?? []) fn(e);
	};

	// Held still: picked up at LONG_PRESS_MS, not before.
	fire("pointerdown");
	t.mock.timers.tick(LONG_PRESS_MS - 1);
	assert.deepEqual(lifted, []);
	fire("pointermove", { clientY: 100 + TOUCH_PAN_SLOP_PX - 2 });
	t.mock.timers.tick(1);
	assert.deepEqual(lifted, ["track_1@100"], "a jitter under the slop keeps the hold");
	// Then the finger moves the track, and the lanes do not scroll.
	fire("pointermove", { clientY: 160 });
	fire("pointerup", { clientY: 170 });
	assert.deepEqual(calls, ["move 160", "end 170 moved"], "the jitter came before the pick-up");
	assert.equal(lanes.scrollTop, 0);
	fire("click");
	assert.equal(clickStopped, true, "the click after a drop is swallowed");
	t.mock.timers.tick(1);

	// Held and let go without moving: a long press (the header's menu).
	lifted.length = 0;
	calls.length = 0;
	fire("pointerdown");
	t.mock.timers.tick(LONG_PRESS_MS);
	fire("pointerup");
	assert.deepEqual(calls, ["end 100 still"]);
	t.mock.timers.tick(1);

	// A swipe before the hold time pans the lanes and picks nothing up.
	lifted.length = 0;
	calls.length = 0;
	fire("pointerdown");
	t.mock.timers.tick(100);
	fire("pointermove", { clientY: 60 });
	t.mock.timers.tick(LONG_PRESS_MS);
	fire("pointerup", { clientY: 60 });
	assert.deepEqual(lifted, []);
	assert.equal(lanes.scrollTop, 40, "the content follows the finger");
	t.mock.timers.tick(1);

	// The browser takes the pointer away: the track goes back.
	fire("pointerdown");
	t.mock.timers.tick(LONG_PRESS_MS);
	fire("pointercancel");
	assert.deepEqual(calls, ["cancel"]);
	t.mock.timers.tick(1);

	// Buttons, a mouse and a second finger never pick anything up.
	lifted.length = 0;
	fire("pointerdown", { target: {} });
	t.mock.timers.tick(LONG_PRESS_MS * 2);
	fire("pointerup");
	fire("pointerdown", { pointerType: "mouse" });
	t.mock.timers.tick(LONG_PRESS_MS * 2);
	fire("pointerup", { pointerType: "mouse" });
	fire("pointerdown", { isPrimary: false, pointerId: 8 });
	t.mock.timers.tick(LONG_PRESS_MS * 2);
	assert.deepEqual(lifted, []);

	cleanup();
	assert.equal(column.style.touchAction, "");

	const timeline = read(`${EDITOR}/Timeline.tsx`);
	assert.match(timeline, /data-track-slot=\{track\.id\}/);
	assert.match(timeline, /void store\.reorderTrack\(trackId, targetIndex\)/, "as a drop on that header");
	assert.match(timeline, /pointer-coarse:opacity-100/, "the Layers list's Move up and Move down show under a finger");
	const trackHeader = read(`${EDITOR}/timeline/TrackHeader.tsx`);
	assert.match(trackHeader, /onPointerDown=\{handlePointerDown\}\n\s*onContextMenu=\{handleContextMenu\}/);
	assert.match(trackHeader, /if \(touchPressRef\.current !== null && e\.nativeEvent\.isTrusted\) \{\n\s*e\.preventDefault\(\);/);
	assert.match(trackHeader, /draggable=\{!isRenaming\}/, "the mouse keeps HTML5 drag and drop");
});

test("18. a finger held on an empty lane draws the selection box; a swipe still scrolls", (t: TestContext) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const listeners = new Map<string, Set<(e: unknown) => void>>();
	const lanes = {
		addEventListener: (type: string, fn: (e: unknown) => void) => {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type)?.add(fn);
		},
		removeEventListener: (type: string, fn: (e: unknown) => void) => listeners.get(type)?.delete(fn),
	};
	const fire = (type: string, e: object) => {
		for (const fn of listeners.get(type) ?? []) fn(e);
	};
	const calls: string[] = [];
	let onClip = false;
	const stop = holdToBoxSelect(lanes as unknown as HTMLElement, {
		canStart: () => !onClip,
		onStart: (p) => calls.push(`start ${p.x},${p.y}`),
		onMove: (p) => calls.push(`move ${p.x},${p.y}`),
		onEnd: () => calls.push("end"),
	});
	const touch = (x: number, y: number) => ({ identifier: 1, clientX: x, clientY: y });
	const ev = (x: number, y: number, extra: object = {}) => {
		let prevented = false;
		const e = {
			touches: [touch(x, y)],
			changedTouches: [touch(x, y)],
			target: null,
			cancelable: true,
			preventDefault: () => {
				prevented = true;
			},
			...extra,
		};
		return { e, prevented: () => prevented };
	};

	// A swipe: moved before the hold time, so the browser scrolls and no box starts.
	fire("touchstart", ev(100, 100).e);
	const swipe = ev(100, 140);
	fire("touchmove", swipe.e);
	assert.equal(swipe.prevented(), false, "the scroll is the browser's");
	t.mock.timers.tick(LONG_PRESS_MS + 10);
	fire("touchend", { ...ev(100, 140).e, touches: [] });
	assert.deepEqual(calls, []);

	// A hold, then a drag: the box starts where the finger is and nothing scrolls.
	fire("touchstart", ev(50, 60).e);
	t.mock.timers.tick(LONG_PRESS_MS);
	assert.deepEqual(calls, ["start 50,60"]);
	const drag = ev(120, 90);
	fire("touchmove", drag.e);
	assert.equal(drag.prevented(), true, "a held finger does not scroll the lanes");
	fire("touchend", { ...ev(120, 90).e, touches: [] });
	assert.deepEqual(calls, ["start 50,60", "move 120,90", "end"]);

	// A hold on a clip is the clip's, and a second finger ends a hold.
	calls.length = 0;
	onClip = true;
	fire("touchstart", ev(10, 10).e);
	t.mock.timers.tick(LONG_PRESS_MS);
	assert.deepEqual(calls, []);
	onClip = false;
	fire("touchstart", ev(10, 10).e);
	fire("touchstart", { ...ev(10, 10).e, touches: [touch(10, 10), { identifier: 2, clientX: 80, clientY: 80 }] });
	t.mock.timers.tick(LONG_PRESS_MS);
	assert.deepEqual(calls, [], "two fingers are a pinch");

	stop();
	assert.equal([...listeners.values()].reduce((n, set) => n + set.size, 0), 0, "the cleanup removes every listener");

	const timeline = read(`${EDITOR}/Timeline.tsx`);
	assert.match(timeline, /return holdToBoxSelect\(lanes, \{/);
	assert.match(timeline, /left: Math\.min\(selectionBox\.startX, selectionBox\.currentX\),/, "drawn in the scrolled content's coordinates");
});

test("19. a marker keeps its time when the lanes scroll, a touched motion path point can be removed, and the dimmed page answers Not now", () => {
	const marker = read(`${EDITOR}/timeline/MarkerIndicator.tsx`);
	assert.match(marker, /const x = marker\.time \* pixelsPerSecond;/);
	assert.doesNotMatch(marker, /scrollX/, "it sits inside the scrolled lanes");

	const handles = read(`${EDITOR}/preview/MotionPathHandles.tsx`);
	assert.match(handles, /setTouchPicked\(e\.pointerType !== "mouse"\);/);
	assert.match(handles, /isSelected && touchPicked && !disabled && !dragState && points\.length > 2/);
	assert.match(handles, /aria-label=\{t\("removePoint"\)\}/);
	assert.match(read("lib/i18n/messages/en/editorDialogs.json"), /"removePoint": "Remove point"/);

	const consent = read("packages/actioneditor-editor/components/browser-ai/ModelDownloadConsent.tsx");
	assert.match(consent, /if \(e\.target === e\.currentTarget\) answerDownloadAsk\(ask\.id, false\);/);
});

test("20. the canvas path editor is drawn at the preview's size, and opens for titles and graphics", async () => {
	const { motionPathToScreen, motionPathFromScreen } = await import("../packages/actioneditor-editor/bridges/motion-path-bridge");
	const canvas = { width: 1080, height: 1920 };
	const display = { width: 180, height: 320 };
	// A media point is in pixels from the centre: the centre is the middle of the preview.
	assert.deepEqual(motionPathToScreen({ x: 0, y: 0 }, "pixels", canvas, display), { x: 90, y: 160 });
	assert.deepEqual(motionPathToScreen({ x: -270, y: 480 }, "pixels", canvas, display), { x: 45, y: 240 });
	// A title's point is a fraction of the canvas.
	assert.deepEqual(motionPathToScreen({ x: 0.25, y: 0.75 }, "fraction", canvas, display), { x: 45, y: 240 });
	// And back, so a dragged point lands where the finger is.
	assert.deepEqual(motionPathFromScreen({ x: 45, y: 240 }, "pixels", canvas, display), { x: -270, y: 480 });
	assert.deepEqual(motionPathFromScreen({ x: 45, y: 240 }, "fraction", canvas, display), { x: 0.25, y: 0.75 });
	// At 100% nothing changes for media.
	assert.deepEqual(motionPathToScreen({ x: 100, y: -50 }, "pixels", canvas, canvas), { x: 640, y: 910 });

	const overlay = read(`${EDITOR}/preview/MotionPathOverlay.tsx`);
	assert.doesNotMatch(overlay, /canvasWidth \/ 2 \+ point\.x/, "no project pixels on screen");
	assert.match(overlay, /width=\{displayWidth\}/);
	const preview = readSource(`${EDITOR}/Preview.tsx`);
	assert.match(preview, /return motionPathClipFor\(motionPathClipId\);/, "titles and graphics too, not only timeline clips");
	assert.match(preview, /space=\{motionPathClip\.space\}/);
	assert.match(preview, /displayWidth=\{canvasDisplayRect\.actualWidth\}/);
});

test("21. a title's or a graphic's selection box follows it along a path", () => {
	const preview = readSource(`${EDITOR}/Preview.tsx`);
	assert.match(
		preview,
		/const transform = getAnimatedTransform\(\n\s*selectedTextClip\.transform as ClipTransform,\n\s*selectedTextClip\.keyframes,/,
		"the box is where the title is drawn at the playhead, not where it rests",
	);
	assert.match(preview, /\}, \[selectedTextClip, settings\.width, settings\.height, canvasSize, playheadPosition\]\);/);
	assert.match(preview, /getAnimatedTransform\(\n\s*selectedShapeClip\.transform as ClipTransform,\n\s*selectedShapeClip\.keyframes,/);
	assert.match(preview, /\[activeShapeClip, selectedShapeClip, selectedSceneClip, settings\.width, settings\.height, canvasSize, playheadPosition\]/);
});

test("22. dragging a title or graphic that is on a path moves the whole path", async () => {
	const { shiftMotionPathPoints } = await import("../packages/actioneditor-editor/bridges/motion-path-bridge");
	const from = [
		{ x: 0.2, y: 0.3, time: 0, controlPoints: { cp1: { x: 0.1, y: 0.3 }, cp2: { x: 0.3, y: 0.3 } } },
		{ x: 0.8, y: 0.3, time: 1 },
	];
	const moved = shiftMotionPathPoints(from, 0.1, -0.2);
	const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
	near(moved[0].x, 0.3);
	near(moved[0].y, 0.1);
	near(moved[0].controlPoints?.cp1.x ?? Number.NaN, 0.2);
	near(moved[0].controlPoints?.cp2.y ?? Number.NaN, 0.1);
	near(moved[1].x, 0.9);
	assert.equal(moved[1].time, 1, "times are kept");
	assert.equal(moved[1].controlPoints, undefined);
	assert.equal(from[0].x, 0.2, "the points the drag began with are not changed");

});

test("23. a move or resize of a clip with keyframes is written into the keyframes", async () => {
	const { planCanvasEdit, changeKeyframes } = await import("../packages/actioneditor-editor/bridges/motion-path-bridge");
	const kf = (id: string, property: string, time: number, value: number) => ({ id, property, time, value, easing: "linear" }) as unknown as Keyframe;
	const near = (a: number | undefined, b: number) => assert.ok(a !== undefined && Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
	const resting = { position: { x: 0.5, y: 0.25 }, scale: { x: 1, y: 1 } };
	const from = { x: 0.2, y: 0.3, scaleX: 2, scaleY: 1 };

	// On a path: the points move, and nothing is left for the resting position.
	const pathPoints = [
		{ x: 0.2, y: 0.3, time: 0 },
		{ x: 0.8, y: 0.3, time: 1 },
	];
	const onPath = planCanvasEdit(
		{ pathPoints, keyframes: [kf("a", "position.x", 0, 0.2), kf("b", "position.y", 0, 0.3)] },
		from,
		{ position: { x: 0.3, y: 0.1 } },
		resting,
	);
	near(onPath.path?.[1].x, 0.9);
	near(onPath.path?.[1].y, 0.1);
	assert.equal(onPath.rest, null);
	assert.equal(onPath.change.size, 0);

	// One position keyframe, on x alone: x goes to the keyframe, y to the resting position.
	const began = [kf("a", "position.x", 1, 0.2), kf("s1", "scale.x", 0, 2), kf("s2", "scale.x", 2, 4), kf("o", "opacity", 0, 1)];
	const single = planCanvasEdit({ pathPoints: null, keyframes: began }, from, { position: { x: 0.35, y: 0.6 } }, resting);
	assert.equal(single.path, null);
	assert.deepEqual(single.rest, { position: { x: 0.5, y: 0.6 } }, "the keyframed axis keeps its resting value");
	near(changeKeyframes(began, began, single.change)[0].value as number, 0.35);

	// A resize: every scale keyframe by the drag's ratio, the other axis to the resting scale.
	const resize = planCanvasEdit({ pathPoints: null, keyframes: began }, from, { scale: { x: 3, y: 1.5 } }, resting);
	assert.deepEqual(resize.rest, { scale: { x: 1, y: 1.5 } });
	// Worked out from the values the drag began with, so a second write does not compound.
	const once = changeKeyframes(began, began, resize.change);
	const twice = changeKeyframes(once, began, resize.change);
	near(twice[1].value as number, 3);
	near(twice[2].value as number, 6);
	assert.equal(twice[3].value, 1, "other properties are left alone");

	const preview = readSource(`${EDITOR}/Preview.tsx`);
	assert.equal(preview.match(/const started = canvasEditStart\(/g)?.length, 6, "every move and resize starts from what is drawn");
	assert.equal(preview.match(/const rest = restingPartOf\(/g)?.length, 4, "every store write of a drag goes through the keyframes first");
	assert.match(preview, /const clipTransform = getAnimatedTransform\(/, "a media clip's box is where it is drawn");
});

test("24. a move or resize of a keyframed clip is one undo step", async () => {
	// A media clip's keyframe write records a history entry per pointer move, so
	// one undo took back a fraction of the drag. The drag is one group now.
	const { ActionHistory } = await import("../packages/actioneditor-core/src/actions/action-history");
	const history = new ActionHistory();
	const write = (n: number) =>
		history.push({ type: "keyframe/setAll", id: `a${n}`, timestamp: Date.now(), params: { n } } as never, null);
	history.beginGroup("Move or resize");
	for (let i = 0; i < 5; i++) write(i);
	history.endGroup();
	assert.equal(history.canUndo(), true);
	history.undoGroup();
	assert.equal(history.canUndo(), false, "the whole drag came back in one undo");

	const preview = readSource(`${EDITOR}/Preview.tsx`);
	assert.match(preview, /if \(edit && !dragHistoryGroupRef\.current\) \{\s*useProjectStore\.getState\(\)\.actionHistory\.beginGroup\("Move or resize"\)/, "a keyframed drag opens a group");
	const mouseUp = preview.slice(preview.indexOf("const handleMouseUp"));
	assert.match(mouseUp.slice(0, 2500), /endDragHistoryGroup\(\);/, "the release closes it");
	assert.match(preview, /useEffect\(\(\) => endDragHistoryGroup, \[endDragHistoryGroup\]\)/, "and so does leaving the preview mid-drag");
});

test("25. a video or image clip's selection box is the size of the picture drawn", async () => {
	const { drawnMediaBox } = await import("../packages/actioneditor-core/src/video/fit-box");
	const canvas = { width: 1080, height: 1920 };
	const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} vs ${b}`);
	const at = (x: number, y: number, s = 1) => ({ position: { x, y }, scale: { x: s, y: s } });

	// A wide picture contained on a tall canvas: full width, a strip of the height.
	const wide = drawnMediaBox(at(0, 0), { width: 1920, height: 1080 }, canvas);
	near(wide.width, 1080);
	near(wide.height, 607.5);
	near(wide.cx, 540);
	near(wide.cy, 960);
	// Scaled and moved: the size at scale 1 is what a resize divides a drag by.
	const half = drawnMediaBox(at(100, -200, 0.5), { width: 1920, height: 1080 }, canvas);
	near(half.width, 540);
	near(half.height, 303.75);
	near(half.cx, 640);
	near(half.cy, 760);
	near(half.baseW, 1080);
	near(half.baseH, 607.5);
	// Footage that covers fills the height and runs past the sides.
	const cover = drawnMediaBox(at(0, 0), { width: 1920, height: 1080 }, canvas, "cover");
	near(cover.height, 1920);
	near(cover.width, 1920 * (1920 / 1080));
	// A crop is contained by the aspect of what is left.
	const cropped = drawnMediaBox(
		{ ...at(0, 0), crop: { x: 0.25, y: 0, width: 0.5, height: 1 } },
		{ width: 1920, height: 1080 },
		canvas,
	);
	near(cropped.width, 1080);
	near(cropped.height, 1080 / (960 / 1080));
	// A picture in a fit box shows no more than the box.
	const boxed = drawnMediaBox(
		{ ...at(0, 0, 2), fitBox: { x: 0.25, y: 0.25, w: 0.5, h: 0.25 }, fitMode: "cover" },
		{ width: 1000, height: 1000 },
		canvas,
	);
	near(boxed.width, 540);
	near(boxed.height, 480);
	near(boxed.cx, 540);
	near(boxed.cy, 720);
	// One with round corners keeps the shape of its frame while it is smaller, as when it pops in.
	const round = (s: number) =>
		drawnMediaBox(
			{ ...at(0, 0, s), fitBox: { x: 0.25, y: 0.25, w: 0.5, h: 0.25 }, fitMode: "cover", borderRadius: 240 },
			{ width: 1000, height: 1000 },
			canvas,
		);
	near(round(0.5).width, 270);
	near(round(0.5).height, 240);
	near(round(2).width, 540);
	near(round(2).height, 480);
	// A cropped picture in a fit box: the part the crop keeps is what is fitted.
	// The middle half of a 1920x1080 picture (960x1080) contained in a
	// 540x480 box is 480 high and 426.67 wide, in the middle of the box.
	const cropBoxed = drawnMediaBox(
		{
			...at(0, 0),
			fitBox: { x: 0.25, y: 0.25, w: 0.5, h: 0.25 },
			fitMode: "contain",
			crop: { x: 0.25, y: 0, width: 0.5, height: 1 },
		},
		{ width: 1920, height: 1080 },
		canvas,
	);
	near(cropBoxed.height, 480);
	near(cropBoxed.width, 480 * (960 / 1080));
	near(cropBoxed.cx, 540);
	near(cropBoxed.cy, 720);
	const { croppedSourceRect, mediaCanvasBox } = await import("../packages/actioneditor-core/src/video/fit-box");
	assert.deepEqual(croppedSourceRect({ x: 0.25, y: 0, width: 0.5, height: 1 }, { width: 1920, height: 1080 }), {
		sx: 480,
		sy: 0,
		sw: 960,
		sh: 1080,
	});
	assert.deepEqual(croppedSourceRect(null, { width: 1920, height: 1080 }), { sx: 0, sy: 0, sw: 1920, sh: 1080 });
	const cropBox = mediaCanvasBox({
		transform: {
			...at(0, 0),
			fitBox: { x: 0.25, y: 0.25, w: 0.5, h: 0.25 },
			fitMode: "contain",
			crop: { x: 0.25, y: 0, width: 0.5, height: 1 },
		},
		source: { width: 1920, height: 1080 },
		canvas,
	});
	assert.deepEqual(cropBox, { x: 326.7, y: 480, width: 426.7, height: 480 });
	assert.deepEqual(
		mediaCanvasBox({
			transform: { ...at(0, 0, 0.5), fitBox: { x: 0.25, y: 0.25, w: 0.5, h: 0.25 }, fitMode: "cover", borderRadius: 240 },
			source: { width: 1000, height: 1000 },
			canvas,
		}),
		{ x: 405, y: 600, width: 270, height: 240 },
		"a round one, half as large",
	);
	assert.deepEqual(
		mediaCanvasBox({
			transform: { ...at(0, 0), crop: { x: 0.25, y: 0, width: 0.5, height: 1 } },
			source: { width: 1920, height: 1080 },
			canvas,
		}),
		{ x: 0, y: 352.5, width: 1080, height: 1215 },
		"a crop with no box is contained in the canvas",
	);
	// Both renderers draw the kept part into the box, with one function.
	{
		const { readFileSync } = await import("node:fs");
		const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
		const preview = read("packages/actioneditor-editor/editor/preview/canvas-renderers.ts");
		const engine = read("packages/actioneditor-core/src/video/video-engine.ts");
		assert.ok(!/t\.fitBox && !t\.crop/.test(preview), "the preview no longer drops the box for a crop");
		assert.match(preview, /drawMediaFrame\(ctx, frame, \{/);
		assert.match(engine, /drawMediaFrame\(ctx, frame, \{/);
	}
	// A row's engine-held clips go with the row.
	{
		const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
		const remove = store.slice(store.indexOf("    removeTrack: async"), store.indexOf("    renameTrack: "));
		assert.match(remove, /const onRow = engineClipsOnTrack\(trackId\);/);
		assert.match(remove, /history\.beginGroup\("Remove track"\);/);
		for (const kind of ["deleteTextClip", "deleteShapeClip", "deleteSVGClip", "deleteStickerClip", "deleteLottieClip", "deleteSceneClip", "deleteObject3DClip"]) {
			assert.ok(remove.includes(`get().${kind}(gone.id)`), kind);
		}
	}
	// No size known: the canvas, as before.
	const unknown = drawnMediaBox(at(0, 0), null, canvas);
	near(unknown.width, 1080);
	near(unknown.height, 1920);

	const preview = readSource(`${EDITOR}/Preview.tsx`);
	assert.match(preview, /const drawn = drawnMediaBox\(/, "the box is placed from the drawn picture");
	assert.match(preview, /const scaleDeltaX = deltaX \/ displayScale \/ \(clipBounds\.baseWidth \/ 2\);/, "a resize follows the picture's own size");
});

test("26. a click in the preview lands on a title or graphic only where it is drawn", async () => {
	const { GRAPHIC_BASE_PX, estimateTextSize, graphicHitBox, isFrameSizedGraphic, pointInHitBox, textHitBox } = await import(
		"../packages/actioneditor-editor/editor/preview/hit-boxes"
	);
	const canvas = { width: 1920, height: 1080 };
	// A sticker at scale 1 is 200 px, not the canvas: it was hit anywhere.
	const sticker = graphicHitBox({ position: { x: 0.3, y: 0.3 }, scale: { x: 1, y: 1 } }, canvas);
	assert.equal(sticker.width, GRAPHIC_BASE_PX / 1920);
	assert.equal(sticker.height, GRAPHIC_BASE_PX / 1080);
	assert.ok(pointInHitBox(sticker, 0.3, 0.3));
	assert.ok(pointInHitBox(sticker, 0.3 + 99 / 1920, 0.3 - 99 / 1080), "inside its 200 px");
	assert.ok(!pointInHitBox(sticker, 0.3 + 110 / 1920, 0.3), "just beside it");
	assert.ok(!pointInHitBox(sticker, 0.7, 0.8), "the far corner of the canvas");
	// Scaled and flipped: the size follows the scale's magnitude.
	const big = graphicHitBox({ position: { x: 0.5, y: 0.5 }, scale: { x: -3, y: 2 } }, canvas);
	assert.equal(big.width, 600 / 1920);
	assert.equal(big.height, 400 / 1080);
	// Too small to aim at: a floor of 3% of the shorter edge.
	const dot = graphicHitBox({ position: { x: 0.5, y: 0.5 }, scale: { x: 0.01, y: 0.01 } }, canvas);
	assert.equal(dot.width, (0.03 * 1080) / 1920);
	assert.equal(dot.height, 0.03);
	// A Lottie or clip-kind clip (a countdown) is drawn as a share of the frame:
	// at half scale it spans half the canvas, not 100 px.
	assert.ok(isFrameSizedGraphic({ type: "plugin" }) && isFrameSizedGraphic({ type: "lottie" }));
	assert.ok(!isFrameSizedGraphic({ type: "sticker" }) && !isFrameSizedGraphic(null));
	const countdown = graphicHitBox({ position: { x: 0.5, y: 0.5 }, scale: { x: 0.5, y: 0.5 } }, canvas, true);
	assert.deepEqual([countdown.width, countdown.height], [0.5, 0.5]);
	assert.ok(pointInHitBox(countdown, 0.7, 0.7), "its corner area takes the click");
	// A title is as wide as its longest line and as tall as its lines.
	const style = { fontSize: 50, lineHeight: 1.2 };
	assert.deepEqual(estimateTextSize("Hello\nwide line", style), { width: 50 * 9 * 0.6, height: 2 * 50 * 1.2 });
	const title = textHitBox("Hello", style, { position: { x: 0.5, y: 0.1 }, scale: { x: 2, y: 2 } }, canvas);
	assert.equal(title.width, (50 * 5 * 0.6 * 2) / 1920);
	assert.ok(pointInHitBox(title, 0.5, 0.1));
	assert.ok(!pointInHitBox(title, 0.5, 0.5), "a title at the top does not take a click in the middle");

	const preview = readSource("packages/actioneditor-editor/editor/Preview.tsx");
	assert.match(preview, /const box = textHitBox\(/);
	assert.match(preview, /const box = graphicHitBox\(/);
	assert.match(preview, /estimateTextSize\(text, style\)/, "the selection box uses the same estimate");
	assert.match(preview, /frameSized = Boolean\(selectedSceneClip\) \|\| isFrameSizedGraphic\(selectedShapeClip\)/);
	assert.match(preview, /frameSized \? canvasWidth : GRAPHIC_BASE_PX/);
	assert.match(preview, /isFrameSizedGraphic\(sc\),/, "the click test sizes them the same way");
	// Resizing moves a handle by half of what scale 1 spans, and the lock keeps the box's shape.
	assert.match(preview, /deltaX \/ displayScale \/ \(baseWidth \/ 2\)/);
	assert.match(preview, /newScaleY = newScaleX \* yPerX/);
});

test("27. a click on a 3D object in the preview selects it", async () => {
	const { viewportPoint, viewportRect } = await import("../packages/actioneditor-core/src/scene3d/viewport-layout");
	const t = (over: Record<string, unknown> = {}) =>
		({ position: { x: 0.5, y: 0.5 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1, ...over }) as never;
	// Full canvas: the point is its own fraction.
	const full = viewportRect(t(), 1920, 1080);
	assert.deepEqual(viewportPoint(full, 480, 810), { u: 0.25, v: 0.75 });
	// A quarter-size picture in the lower right: its centre is (0.5, 0.5), outside is null.
	const pip = viewportRect(t({ position: { x: 0.75, y: 0.75 }, scale: { x: 0.5, y: 0.5 } }), 1920, 1080);
	assert.deepEqual(viewportPoint(pip, 1440, 810), { u: 0.5, v: 0.5 });
	assert.deepEqual(viewportPoint(pip, 960, 540), { u: 0, v: 0 });
	assert.equal(viewportPoint(pip, 900, 810), null);
	// Turned 90°: the point right of centre on screen is the picture's top edge side.
	const turned = viewportRect(t({ scale: { x: 0.5, y: 0.5 }, rotation: 90 }), 1000, 1000);
	const p = viewportPoint(turned, 700, 500);
	assert.ok(p && Math.abs(p.u - 0.5) < 1e-9 && Math.abs(p.v - 0.1) < 1e-9, JSON.stringify(p));

	const { readFileSync } = await import("node:fs");
	const read = (f: string) => readFileSync(new URL(`../packages/actioneditor-editor/editor/${f}`, import.meta.url), "utf8");
	const renderer = read("preview/scene3d-renderer.ts");
	assert.match(renderer, /pick\(sceneId: string, u: number, v: number, objectIds: readonly string\[\]\): string \| null/);
	assert.match(renderer, /setFromCamera\(new THREE\.Vector2\(u \* 2 - 1, 1 - v \* 2\), entry\.camera\)/);
	assert.match(renderer, /export function peekScene3DRenderer\(\)/, "a click never creates the WebGL context");
	const helper = read("preview/scene3d-preview.ts");
	assert.match(helper, /sceneEngine\.getActiveObjectsForScene\(timeline as Timeline, scene\.id, time\)/, "hidden rows and clips off the playhead are left out");
	const preview = readSource(`${EDITOR}/Preview.tsx`);
	assert.match(preview, /if \(hit\) selectItem\(\{ type: "clip", id: hit\.id, trackId: hit\.trackId \}\);\s*else selectBeneath\(\);/);
	assert.match(preview, /\.catch\(\(\) => selectBeneath\(\)\)/);
});
