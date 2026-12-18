/**
 * The editor's side-panel registry and the built-in parts a plugin may hide
 * (packages/actioneditor-editor/editor/panel-registry.ts, builtin-parts.ts).
 *
 *   pnpm exec tsx test/panel-registry.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RAIL_SECTION_IDS, RAIL_SECTION_PARTS, openRailSection, railSectionPart } from "../lib/rail/sections";
import {
	BUILTIN_PART_IDS,
	BUILTIN_PARTS,
	BUILTIN_SIDE_PANEL_IDS,
	BUILTIN_SIDE_PANELS,
	HIDEABLE_BUILTIN_PART_IDS,
	SETTINGS_TAB_IDS,
	UNHIDEABLE_PARTS,
	isBuiltinPanelHidden,
	isPanelHidden,
	isPartHidden,
	resolveSettingsTab,
	selectedOrFirst,
	visibleRailSections,
	visibleSettingsTabs,
} from "../packages/actioneditor-editor/editor/builtin-parts";
import {
	type SidePanelContext,
	type SidePanelDescriptor,
	getSidePanel,
	listSidePanels,
	registerSidePanel,
	resetSidePanelsForTest,
	shownSidePanels,
	subscribeSidePanels,
	unregisterSidePanel,
} from "../packages/actioneditor-editor/editor/panel-registry";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const EDITOR = "packages/actioneditor-editor/editor";

const panel = (id: string, over: Partial<SidePanelDescriptor> = {}): SidePanelDescriptor => ({
	id,
	title: id,
	placement: "right",
	order: 10,
	render: () => id,
	...over,
});
const ctx = {} as SidePanelContext;
const none: ReadonlySet<string> = new Set();
const ids = (list: readonly { id: string }[]) => list.map((p) => p.id);

test("panels list by order, then by registration, and by placement", () => {
	resetSidePanelsForTest();
	registerSidePanel(panel("c", { order: 30 }));
	registerSidePanel(panel("a", { order: 10 }));
	registerSidePanel(panel("b", { order: 10 }));
	registerSidePanel(panel("left", { order: 5, placement: "left" }));
	assert.deepEqual(ids(listSidePanels()), ["left", "a", "b", "c"]);
	assert.deepEqual(ids(listSidePanels("right")), ["a", "b", "c"]);
	assert.deepEqual(ids(listSidePanels("left")), ["left"]);
	assert.deepEqual(ids(listSidePanels("bottom")), []);
	assert.equal(getSidePanel("b")?.id, "b");
});

test("the list is the same array until the registry changes", () => {
	resetSidePanelsForTest();
	registerSidePanel(panel("a"));
	const all = listSidePanels();
	const right = listSidePanels("right");
	assert.equal(listSidePanels(), all);
	assert.equal(listSidePanels("right"), right, "useSyncExternalStore needs a stable snapshot");
	registerSidePanel(panel("b"));
	assert.notEqual(listSidePanels(), all);
	assert.notEqual(listSidePanels("right"), right);
});

test("a second panel under one id is refused; replace keeps its place", () => {
	resetSidePanelsForTest();
	registerSidePanel(panel("a"));
	registerSidePanel(panel("b"));
	assert.throws(() => registerSidePanel(panel("a")), /already registered/);
	assert.throws(() => registerSidePanel(panel("")), /needs an id/);
	assert.deepEqual(ids(listSidePanels()), ["a", "b"]);
	registerSidePanel(panel("a", { title: "again" }), { replace: true });
	assert.deepEqual(ids(listSidePanels()), ["a", "b"], "same order among equals");
	assert.equal(getSidePanel("a")?.title, "again");
});

test("unregister takes a panel out, and an old handle does not take out its replacement", () => {
	resetSidePanelsForTest();
	const off = registerSidePanel(panel("a"));
	assert.equal(unregisterSidePanel("nope"), false);
	registerSidePanel(panel("a", { title: "second" }), { replace: true });
	off();
	assert.equal(getSidePanel("a")?.title, "second");
	assert.equal(unregisterSidePanel("a"), true);
	assert.equal(getSidePanel("a"), undefined);
	assert.deepEqual(ids(listSidePanels()), []);
	const off2 = registerSidePanel(panel("b"));
	off2();
	assert.deepEqual(ids(listSidePanels()), []);
});

test("subscribers hear every change, and one that throws does not stop the rest", () => {
	resetSidePanelsForTest();
	let heard = 0;
	const offBad = subscribeSidePanels(() => {
		throw new Error("boom");
	});
	const off = subscribeSidePanels(() => {
		heard += 1;
	});
	registerSidePanel(panel("a"));
	unregisterSidePanel("a");
	unregisterSidePanel("a");
	assert.equal(heard, 2, "a no-op is not a change");
	off();
	offBad();
	registerSidePanel(panel("b"));
	assert.equal(heard, 2);
});

test("the shell draws panels that have a render, are wanted and are not hidden", () => {
	resetSidePanelsForTest();
	registerSidePanel(panel("shown"));
	registerSidePanel(panel("host", { render: null }));
	registerSidePanel(panel("closed", { visibleWhen: () => false }));
	registerSidePanel(panel("section", { hiddenWith: ["rail.training"] }));
	assert.deepEqual(ids(shownSidePanels("right", none, ctx)), ["shown", "section"]);
	assert.deepEqual(ids(shownSidePanels("right", new Set(["panel.shown"]), ctx)), ["section"]);
	assert.deepEqual(ids(shownSidePanels("right", new Set(["rail.training"]), ctx)), ["shown"], "a section takes its panel with it");
	assert.equal(isPanelHidden({ id: "plugin" }, new Set(["panel.plugin"])), false, "a plugin's own panel cannot be hidden by another");
});

test("the built-in part ids are one list", () => {
	assert.deepEqual(BUILTIN_PARTS.rail, RAIL_SECTION_IDS.map((id) => `rail.${id}`));
	assert.deepEqual(RAIL_SECTION_PARTS, BUILTIN_PARTS.rail);
	assert.equal(railSectionPart("pipelines"), "rail.pipelines");
	assert.deepEqual(BUILTIN_PARTS.settings, SETTINGS_TAB_IDS.map((id) => `settings.${id}`));
	assert.deepEqual(BUILTIN_PARTS.panel, BUILTIN_SIDE_PANEL_IDS.map((id) => `panel.${id}`));
	assert.equal(new Set(BUILTIN_PART_IDS).size, BUILTIN_PART_IDS.length, "no id twice");
	for (const id of ["inspector", "keyframes", "history", "audioMixer", "training", "community", "pipeline", "livestream", "review"]) {
		assert.ok(BUILTIN_PART_IDS.includes(`panel.${id}`), id);
	}
	assert.ok(!HIDEABLE_BUILTIN_PART_IDS.includes("settings.plugins"));
	assert.equal(HIDEABLE_BUILTIN_PART_IDS.length, BUILTIN_PART_IDS.length - 1);
	// Each rail section's panel goes with its section.
	assert.equal(isBuiltinPanelHidden("pipeline", new Set(["rail.pipelines"])), true);
	assert.equal(isBuiltinPanelHidden("review", new Set(["rail.pipelines"])), true);
	assert.equal(isBuiltinPanelHidden("livestream", new Set(["rail.livestream"])), true);
	assert.equal(isBuiltinPanelHidden("training", new Set(["rail.community"])), false);
	assert.equal(isBuiltinPanelHidden("inspector", new Set(["panel.inspector"])), true);
	assert.equal(isBuiltinPanelHidden("inspector", none), false);
});

test("the Settings dialog draws the tabs the list names, in its order", () => {
	const dialog = read(`${EDITOR}/settings/SettingsDialog.tsx`);
	const drawn = [...dialog.matchAll(/\{\s*id: "([a-z-]+)", label: "/g)].map((m) => m[1]);
	assert.deepEqual(drawn, [...SETTINGS_TAB_IDS]);
	assert.equal([...dialog.matchAll(/\brender: \((\{ guest \})?\) =>/g)].length, SETTINGS_TAB_IDS.length, "every tab has its body as a render");
	assert.match(dialog, /isPartHidden\(builtinPart\("settings", tab\.id\), hiddenParts\)/, "the list goes through the gate");
});

test("the Plugins tab cannot be hidden", () => {
	assert.ok(UNHIDEABLE_PARTS.has("settings.plugins"));
	const everything = new Set(BUILTIN_PART_IDS);
	assert.equal(isPartHidden("settings.plugins", everything), false);
	assert.equal(isPartHidden("settings.general", everything), true);
	assert.deepEqual(visibleSettingsTabs(everything), ["plugins"], "never an empty dialog");
	assert.deepEqual(visibleSettingsTabs(none), [...SETTINGS_TAB_IDS]);
	assert.deepEqual(
		visibleSettingsTabs(new Set(["settings.plan", "settings.plugins"])),
		SETTINGS_TAB_IDS.filter((id) => id !== "plan"),
	);
});

test("a hidden selection falls back to the first one left", () => {
	assert.equal(resolveSettingsTab("storage", none), "storage");
	assert.equal(resolveSettingsTab("storage", new Set(["settings.storage"])), "general");
	assert.equal(resolveSettingsTab("general", new Set(["settings.general", "settings.storage"])), "connections");
	assert.equal(resolveSettingsTab("general", new Set(BUILTIN_PART_IDS)), "plugins");
	assert.equal(resolveSettingsTab("plugins", new Set(["settings.plugins"])), "plugins");
	assert.equal(resolveSettingsTab("experience", none), "general", "a retired tab");
	assert.equal(resolveSettingsTab(null, none), "general");

	assert.equal(selectedOrFirst("b", ["a", "b"]), "b");
	assert.equal(selectedOrFirst("gone", ["a", "b"]), "a");
	assert.equal(selectedOrFirst("gone", []), null);

	// The rail: the open section is worked out from the sections left.
	const all = [...RAIL_SECTION_IDS];
	assert.deepEqual(visibleRailSections(all, none), all);
	const left = visibleRailSections(all, new Set(["rail.pipelines"]));
	assert.deepEqual(left, ["training", "community", "livestream"]);
	assert.equal(openRailSection("pipelines", left), "training");
	assert.equal(openRailSection("livestream", left), "livestream");
	assert.equal(openRailSection("pipelines", visibleRailSections(all, new Set(BUILTIN_PARTS.rail))), null);
});

test("the layout reads the hidden parts through the gates", () => {
	const shell = read(`${EDITOR}/EditorInterface.tsx`);
	assert.match(shell, /import "\.\/builtin-panels";/, "the built-ins are registered");
	for (const placement of ["left", "right", "bottom"]) {
		assert.ok(shell.includes(`{drawSidePanels("${placement}")}`), `${placement} panels come from the registry`);
	}
	assert.match(shell, /const mobilePanel: MobilePanelId = mobilePanelHidden \? "preview" : chosenMobilePanel;/, "a phone's hidden panel gives way to the preview");
	// Every registry-drawn panel has a render; the host-drawn ones are null there and gated in the shell.
	const builtins = read(`${EDITOR}/builtin-panels.tsx`);
	for (const p of BUILTIN_SIDE_PANELS) {
		if (p.hostDrawn) assert.match(builtins, new RegExp(`\\b${p.id}: null,`), p.id);
		else assert.match(builtins, new RegExp(`\\b${p.id}: \\{`), p.id);
	}
	for (const id of ["pipeline", "livestream"]) assert.ok(shell.includes(`isBuiltinPanelHidden("${id}", hiddenParts)`), id);
	const rail = read(`${EDITOR}/PipelineSidebar.tsx`);
	assert.match(rail, /visibleRailSections\(site, hidden\)/);
});
