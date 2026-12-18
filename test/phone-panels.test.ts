/**
 * The phone's one-panel layout draws its panels from the side-panel registry
 * (packages/actioneditor-editor/editor/panel-registry.ts): the sheets, their
 * rows in the phone menu, the quick buttons and the overlays.
 *
 *   pnpm exec tsx test/phone-panels.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BUILTIN_PART_IDS, BUILTIN_SIDE_PANELS } from "../packages/actioneditor-editor/editor/builtin-parts";
import {
	type SidePanelContext,
	type SidePanelDescriptor,
	listPhonePanels,
	phoneDock,
	phoneMenuRows,
	phoneOrder,
	phoneOverlays,
	phoneQuickPanels,
	phoneSheets,
	registerSidePanel,
	resetSidePanelsForTest,
	resolvePhoneSheet,
	unregisterSidePanel,
} from "../packages/actioneditor-editor/editor/panel-registry";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const EDITOR = "packages/actioneditor-editor/editor";
const ctx = {} as SidePanelContext;
const none: ReadonlySet<string> = new Set();
const ids = (list: readonly { id: string }[]) => list.map((p) => p.id);

const panel = (id: string, over: Partial<SidePanelDescriptor> = {}): SidePanelDescriptor => ({
	id,
	title: id,
	placement: "right",
	order: 10,
	render: () => id,
	...over,
});

/** The built-ins as ./builtin-panels.tsx registers them (a host-drawn one has no render), and the plugin's frame. */
function registerBuiltins(): void {
	resetSidePanelsForTest();
	for (const p of BUILTIN_SIDE_PANELS) {
		registerSidePanel({
			id: p.id,
			title: p.title,
			placement: p.placement,
			order: p.order,
			hiddenWith: "hiddenWith" in p ? p.hiddenWith : undefined,
			phone: "phone" in p ? p.phone : undefined,
			render: p.hostDrawn ? null : () => p.id,
		});
	}
	registerSidePanel(panel("plugin", { order: 1000, phone: { dock: "self" } }));
}

test("with no plugin the phone shows the panels it always showed, in the same order", () => {
	registerBuiltins();
	assert.deepEqual(ids(phoneSheets(none)), ["inspector", "history", "pipeline", "review", "keyframes"]);
	assert.deepEqual(ids(phoneMenuRows("panels", none)), ["inspector", "history", "pipeline", "review"]);
	assert.deepEqual(ids(phoneMenuRows("settings", none)), ["keyframes"]);
	assert.deepEqual(ids(phoneQuickPanels(none)), ["inspector"]);
	assert.deepEqual(ids(phoneOverlays("overlay", none, ctx)), ["training", "community"]);
	assert.deepEqual(ids(phoneOverlays("self", none, ctx)), ["plugin"]);
	// Drawn elsewhere on a phone: the mixer above the timeline, the livestream's drawer in the pipeline sheet.
	for (const id of ["audioMixer", "livestream"]) {
		const p = listPhonePanels().find((x) => x.id === id);
		assert.ok(p, id);
		assert.equal(phoneDock(p), "none", id);
	}
});

test("a hidden part is hidden on the phone too, and what cannot be hidden stays", () => {
	registerBuiltins();
	const hidden = new Set(["panel.history", "panel.inspector"]);
	assert.deepEqual(ids(phoneSheets(hidden)), ["pipeline", "review", "keyframes"]);
	assert.deepEqual(ids(phoneMenuRows("panels", hidden)), ["pipeline", "review"]);
	assert.deepEqual(ids(phoneQuickPanels(hidden)), [], "the Inspector's button goes with it");
	assert.deepEqual(ids(phoneMenuRows("settings", new Set(["panel.keyframes"]))), []);
	// A rail section takes its panels with it.
	assert.deepEqual(ids(phoneSheets(new Set(["rail.pipelines"]))), ["inspector", "history", "keyframes"]);
	assert.deepEqual(ids(phoneOverlays("overlay", new Set(["rail.training"]), ctx)), ["community"]);
	assert.deepEqual(ids(phoneOverlays("overlay", new Set(["panel.community"]), ctx)), ["training"]);
	// Everything hidden: the plugin's own panel is still drawn.
	const everything = new Set([...BUILTIN_PART_IDS, "panel.plugin"]);
	assert.deepEqual(ids(phoneSheets(everything)), []);
	assert.deepEqual(ids(phoneOverlays("self", everything, ctx)), ["plugin"]);
});

test("a hidden, replaced or removed sheet gives way to the preview", () => {
	registerBuiltins();
	assert.equal(resolvePhoneSheet("history", none)?.id, "history");
	assert.equal(resolvePhoneSheet("preview", none), null);
	assert.equal(resolvePhoneSheet(null, none), null);
	// `contributes.panel.replaces` hides the built-in while the plugin's panel is open.
	assert.equal(resolvePhoneSheet("history", new Set(["panel.history"])), null);
	assert.equal(resolvePhoneSheet("review", new Set(["rail.pipelines"])), null);
	assert.equal(resolvePhoneSheet("training", none), null, "an overlay is not a sheet");
	assert.equal(resolvePhoneSheet("nope", none), null);
	registerSidePanel(panel("extra"));
	assert.equal(resolvePhoneSheet("extra", none)?.id, "extra");
	unregisterSidePanel("extra");
	assert.equal(resolvePhoneSheet("extra", none), null);
});

test("a panel registered with no phone hint is a sheet with a row under Panels, after the built-ins", () => {
	registerBuiltins();
	registerSidePanel(panel("notes", { placement: "left", order: 5 }));
	registerSidePanel(panel("stats", { order: 1 }));
	const notes = listPhonePanels().find((p) => p.id === "notes");
	assert.ok(notes);
	assert.equal(phoneDock(notes), "sheet");
	assert.equal(phoneOrder(notes), 1005);
	assert.deepEqual(ids(phoneMenuRows("panels", none)), ["inspector", "history", "pipeline", "review", "stats", "notes"]);
	assert.deepEqual(ids(phoneMenuRows("panels", new Set(["panel.notes"]))), ["inspector", "history", "pipeline", "review", "stats"]);
	assert.equal(resolvePhoneSheet("notes", none)?.id, "notes");
});

test("the hint places a panel: its dock, order, group, row and quick button", () => {
	resetSidePanelsForTest();
	registerSidePanel(panel("b", { phone: { order: 20 } }));
	registerSidePanel(panel("a", { phone: { order: 10, quick: true, label: "A" } }));
	registerSidePanel(panel("tied", { phone: { order: 20 } }));
	registerSidePanel(panel("quiet", { phone: { menu: false } }));
	registerSidePanel(panel("set", { phone: { menu: "settings", tour: "set-btn" } }));
	registerSidePanel(panel("off", { phone: { dock: "none" } }));
	registerSidePanel(panel("host", { render: null }));
	registerSidePanel(panel("hostSheet", { render: null, phone: { dock: "sheet" } }));
	registerSidePanel(panel("bottom", { placement: "bottom" }));
	registerSidePanel(panel("cover", { phone: { dock: "overlay" }, visibleWhen: () => true }));
	registerSidePanel(panel("closed", { phone: { dock: "overlay" }, visibleWhen: () => false }));
	assert.deepEqual(ids(phoneSheets(none)), ["a", "b", "tied", "quiet", "set", "hostSheet"]);
	assert.deepEqual(ids(phoneMenuRows("panels", none)), ["a", "b", "tied", "hostSheet"]);
	assert.deepEqual(ids(phoneMenuRows("settings", none)), ["set"]);
	assert.deepEqual(ids(phoneQuickPanels(none)), ["a"]);
	assert.equal(resolvePhoneSheet("quiet", none)?.id, "quiet", "a sheet with no row still opens when asked");
	assert.equal(resolvePhoneSheet("off", none), null);
	assert.equal(resolvePhoneSheet("host", none), null, "a host-drawn panel is no sheet unless it says so");
	assert.equal(resolvePhoneSheet("bottom", none), null, "a bottom panel is drawn above the timeline on every layout");
	assert.deepEqual(ids(phoneOverlays("overlay", none, ctx)), ["cover"]);
	assert.deepEqual(ids(phoneOverlays("self", none, ctx)), []);
});

test("the phone list is the same array until the registry changes", () => {
	resetSidePanelsForTest();
	registerSidePanel(panel("a"));
	const list = listPhonePanels();
	assert.equal(listPhonePanels(), list);
	registerSidePanel(panel("b"));
	assert.notEqual(listPhonePanels(), list);
});

test("the phone layout and its menu draw from the registry, with no panel named", () => {
	const shell = read(`${EDITOR}/EditorInterface.tsx`);
	assert.match(shell, /resolvePhoneSheet\(chosenMobilePanel, hiddenParts\) === null/);
	assert.match(shell, /\{mobileSheet\.render\?\.\(phonePanelContext\)\}/);
	assert.match(shell, /phoneOverlays\("overlay", hiddenParts, phonePanelContext\)\.map\(/);
	assert.match(shell, /phoneOverlays\("self", hiddenParts, phonePanelContext\)\.map\(/);
	assert.match(shell, /phoneQuickPanels\(hiddenParts\)\.map\(/);
	// The registry-drawn panels are no longer written into the phone branch.
	for (const name of ["InspectorPanel\n", "HistoryPanel", "KeyframeEditorPanel", "TrainingPanel", "CommunityPanel", "PluginPanel"]) {
		assert.ok(!shell.includes(`<${name}`), name);
	}
	for (const id of ["inspector", "history", "keyframes"]) assert.ok(!shell.includes(`mobilePanel === "${id}"`), id);

	const toolbar = read(`${EDITOR}/Toolbar.tsx`);
	assert.match(toolbar, /phoneMenuRows\(group, hiddenParts\)\.map\(/);
	assert.match(toolbar, /phonePanelRows\("panels"\)\.map\(/);
	assert.match(toolbar, /\.\.\.phonePanelRows\("settings"\),/);
	assert.doesNotMatch(toolbar, /onOpenMobilePanel\?*\.?\("/, "no row opens a panel by a written-out id");

	// Each built-in sheet has an icon for its row.
	const builtins = read(`${EDITOR}/builtin-panels.tsx`);
	const icons = builtins.slice(builtins.indexOf("const PHONE_ICONS"), builtins.indexOf("};", builtins.indexOf("const PHONE_ICONS")));
	registerBuiltins();
	for (const p of phoneSheets(none)) assert.match(icons, new RegExp(`\\b${p.id}: `), p.id);
});
