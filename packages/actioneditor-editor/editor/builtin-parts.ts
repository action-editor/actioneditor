/**
 * PLUGGABLE SEAM: built-in parts of the editor (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The built-in parts of the editor a plugin may hide: side panels, rail
 * sections and Settings tabs. One list, read by the layout
 * (EditorInterface.tsx, PipelineSidebar.tsx, settings/SettingsDialog.tsx,
 * Toolbar.tsx), the panel registry (./panel-registry.ts), the docs and the
 * Plugins settings.
 *
 * A part is named `<family>.<id>`, the names services/plugins/builtins.ts
 * holds: `panel.inspector`, `rail.pipelines`, `settings.storage`.
 *
 * Pure: no React, no store. The hooks are in ./use-builtin-parts.ts.
 *
 * What plugs in: nothing is added from outside. The parts are built-in code;
 * an editor plugin only takes them away, by id, through plugin.json
 * (`contributes.hides`, `contributes.panel.replaces`, the `ui.builtins`
 * permission: lib/desktop/plugin-manifest.ts). The broker writes the hidden
 * set (services/plugins/broker.ts, `syncHiddenBuiltins`); the layout reads it
 * through the gates below.
 *
 * To add a part (built-in code only):
 * - a side panel: a row in BUILTIN_SIDE_PANELS, then its entry in DRAWN in
 *   ./builtin-panels.tsx (a `render`, or null when EditorInterface draws it;
 *   that file does not compile until the entry exists). A host-drawn panel
 *   (`hostDrawn: true`) must also be gated where EditorInterface draws it,
 *   with `isBuiltinPanelHidden`. A panel with a toolbar toggle gates the
 *   toggle the same way (Toolbar.tsx). Its `phone` hint, where the default
 *   does not suit the phone layout (PanelPhoneHint below); the icon of its
 *   phone row is in PHONE_ICONS, ./builtin-panels.tsx.
 * - a Settings tab: an id in SETTINGS_TAB_IDS (and in `SettingsTab`,
 *   stores/settings-store.ts) and its descriptor at the same place in TABS,
 *   settings/SettingsDialog.tsx, which does not compile until the two lists
 *   name the same tabs in the same order.
 * - a rail section: lib/rail/sections.ts, whose header has the steps.
 * An id is a letter, then letters, digits and "-", 32 at most
 * (PLUGIN_BUILTIN_PART in plugin-manifest.ts); a manifest cannot name any
 * other shape.
 *
 * Keep in step: the table of part ids in docs/PLUGINS.md ("Hiding and
 * replacing built-in parts"), written by hand and checked by no test; and
 * PLUGIN_UNHIDEABLE_PARTS in lib/desktop/plugin-manifest.ts with
 * UNHIDEABLE_PARTS here.
 *
 * Do not: test the hidden set with `hidden.has("panel.x")` in a component.
 * Go through `isPartHidden` / `isPanelHidden` / `isBuiltinPanelHidden`, which
 * keep the Plugins tab and the plugin's own panel in and apply `hiddenWith`.
 * Do not rename an id: plugins name parts by it, and a renamed part is one
 * they silently stop hiding.
 *
 * Not pluggable yet: no plugin or site adds a side panel, a rail section or
 * a Settings tab (a plugin has its one panel, `panel.plugin`).
 *
 * The phone's one-panel layout reads the same list: a row's `phone` says
 * where the panel goes there (PanelPhoneHint; ./panel-registry.ts works the
 * list out).
 *
 * Tests: test/panel-registry.test.ts (the lists, the gates, and that the
 * layout files read through them), test/plugin-builtins.test.ts (what a
 * manifest may name and when it counts), test/rail-sections.test.ts.
 */
import { RAIL_SECTION_PARTS, type RailSectionId } from "@/lib/rail/sections";
import type { SettingsTab } from "../stores/settings-store";

/** Where a side panel sits. `phone` panels exist only in the one-panel phone layout. */
export type SidePanelPlacement = "left" | "right" | "bottom" | "phone";

/**
 * Where a panel goes in the phone's one-panel layout:
 * - `sheet`: one of the panels shown one at a time over the preview, opened
 *   from the phone menu (or its quick button).
 * - `overlay`: covers the editor for as long as its `visibleWhen` says.
 * - `self`: drawn as it is while its `visibleWhen` says; it places itself.
 * - `none`: the phone draws nothing for it here.
 */
export type PhoneDock = "sheet" | "overlay" | "self" | "none";

/** A panel's place in the phone layout. Every field has a default (./panel-registry.ts, `phoneDock` and `phoneOrder`). */
export interface PanelPhoneHint {
	/** Absent: `sheet` for a left or right panel with a `render`, `none` otherwise (a bottom panel is drawn above the timeline on every layout). */
	dock?: PhoneDock;
	/** Lower comes first among the phone's panels. Absent: after the ones that say, by `order`. */
	order?: number;
	/** A sheet's row in the phone menu: its group, or false for no row. Absent: `panels`. */
	menu?: "panels" | "settings" | false;
	/** A sheet with a button of its own in the phone's bar above the preview. */
	quick?: boolean;
	/** A short name for the row and the sheet's heading, where the title is too long. */
	label?: string;
	/** The tour anchor (`data-tour`) of its row. */
	tour?: string;
}

export interface BuiltinSidePanel {
	id: string;
	/** English name, for docs and for a list drawn where the message is missing. */
	title: string;
	/** The name's key in lib/i18n/messages (`<file>.<path>`), when it has one. */
	titleKey?: string;
	placement: SidePanelPlacement;
	/** Lower comes first within a placement. */
	order: number;
	/**
	 * Other parts whose hiding hides this panel too: a rail section's panel has
	 * nothing to show once its section is gone.
	 */
	hiddenWith?: readonly string[];
	/**
	 * Drawn by EditorInterface itself, not by a `render` in the registry: its
	 * JSX reads too much of the shell's own state to move. It is still gated by
	 * `panel.<id>`.
	 */
	hostDrawn: boolean;
	/** Its place in the phone layout. */
	phone?: PanelPhoneHint;
}

/**
 * Every built-in side panel. `hostDrawn: false` ones are drawn from the
 * registry (./builtin-panels.tsx gives each its `render`).
 * Host-drawn today: `livestream`, `pipeline` and the phone's `review`.
 * On a phone the livestream's drawer is shown in the `pipeline` sheet.
 * A new row: the header's "To add a part".
 */
export const BUILTIN_SIDE_PANELS = [
	// Left, between the rail and the preview.
	{ id: "training", title: "Training", titleKey: "toolbar.pipelineSidebar.sections.training", placement: "left", order: 10, hiddenWith: ["rail.training"], hostDrawn: false, phone: { dock: "overlay" } },
	{ id: "community", title: "Community", titleKey: "toolbar.pipelineSidebar.sections.community", placement: "left", order: 20, hiddenWith: ["rail.community"], hostDrawn: false, phone: { dock: "overlay" } },
	{ id: "livestream", title: "Livestream", titleKey: "toolbar.pipelineSidebar.sections.livestream", placement: "left", order: 30, hiddenWith: ["rail.livestream"], hostDrawn: true },
	{ id: "pipeline", title: "Pipeline", titleKey: "toolbar.rail.mobilePanels.pipeline", placement: "left", order: 40, hiddenWith: ["rail.pipelines"], hostDrawn: true, phone: { dock: "sheet", order: 30 } },
	// Right of the preview.
	{ id: "inspector", title: "Inspector", titleKey: "toolbar.rail.mobilePanels.inspector", placement: "right", order: 10, hostDrawn: false, phone: { order: 10, quick: true } },
	{ id: "keyframes", title: "Keyframe Editor", titleKey: "toolbar.rail.mobilePanels.keyframes", placement: "right", order: 20, hostDrawn: false, phone: { order: 50, menu: "settings", tour: "keyframe-editor-btn" } },
	{ id: "history", title: "History", titleKey: "toolbar.rail.mobilePanels.history", placement: "right", order: 30, hostDrawn: false, phone: { order: 20 } },
	// Between the preview and the timeline.
	{ id: "audioMixer", title: "Audio Mixer", placement: "bottom", order: 10, hostDrawn: false },
	// The phone's Review Queue (wider layouts show it inside the pipeline panel).
	{ id: "review", title: "Review Queue", titleKey: "toolbar.rail.mobilePanels.review", placement: "phone", order: 10, hiddenWith: ["rail.pipelines"], hostDrawn: true, phone: { dock: "sheet", order: 40 } },
] as const satisfies readonly BuiltinSidePanel[];

export type BuiltinSidePanelId = (typeof BUILTIN_SIDE_PANELS)[number]["id"];

export const BUILTIN_SIDE_PANEL_IDS: readonly BuiltinSidePanelId[] = BUILTIN_SIDE_PANELS.map((p) => p.id);

/**
 * The Settings tabs, in the order the dialog lists them
 * (settings/SettingsDialog.tsx gives each its label, icon and `render`).
 */
export const SETTINGS_TAB_IDS = [
	"general",
	"storage",
	"connections",
	"plan",
	"earnings",
	"my-page",
	"ai-models",
	"api-keys",
	"ai-apps",
	"gpu-machine",
	"local-ai",
	"preset-packs",
	"plugins",
] as const satisfies readonly SettingsTab[];

export type SettingsTabId = (typeof SETTINGS_TAB_IDS)[number];

export type BuiltinPartFamily = "panel" | "rail" | "settings";

export function builtinPart(family: BuiltinPartFamily, id: string): string {
	return `${family}.${id}`;
}

/**
 * Parts no plugin can hide. The Plugins tab is where a plugin is switched
 * off: a plugin that could hide it could not be got rid of from inside the
 * editor. `panel.plugin` is the frame a plugin's own page is shown in
 * (PluginPanel.tsx), with the close button a person shuts it by; it is not a
 * built-in part, and one plugin may not take another's away.
 * {@link isPartHidden} refuses these whatever the hidden set says.
 * The manifest validator refuses `settings.plugins` by its own copy of this
 * list (PLUGIN_UNHIDEABLE_PARTS, lib/desktop/plugin-manifest.ts); a manifest
 * that names `panel.plugin` is accepted there and stopped here.
 */
export const UNHIDEABLE_PARTS: ReadonlySet<string> = new Set([builtinPart("settings", "plugins"), builtinPart("panel", "plugin")]);

/** Every built-in part id, by family. For docs and the Plugins settings. */
export const BUILTIN_PARTS: Readonly<Record<BuiltinPartFamily, readonly string[]>> = {
	panel: BUILTIN_SIDE_PANEL_IDS.map((id) => builtinPart("panel", id)),
	rail: RAIL_SECTION_PARTS,
	settings: SETTINGS_TAB_IDS.map((id) => builtinPart("settings", id)),
};

/** Every built-in part id, in one list. */
export const BUILTIN_PART_IDS: readonly string[] = [...BUILTIN_PARTS.panel, ...BUILTIN_PARTS.rail, ...BUILTIN_PARTS.settings];

/** The ones a plugin may hide: all but {@link UNHIDEABLE_PARTS}. */
export const HIDEABLE_BUILTIN_PART_IDS: readonly string[] = BUILTIN_PART_IDS.filter((part) => !UNHIDEABLE_PARTS.has(part));

/** Whether `part` is hidden: in the set, and allowed to be. The one gate every layout reads through. */
export function isPartHidden(part: string, hidden: ReadonlySet<string>): boolean {
	return hidden.has(part) && !UNHIDEABLE_PARTS.has(part);
}

/** Whether a side panel is hidden: by its own part, or by one it goes with (its rail section). */
export function isPanelHidden(panel: { id: string; hiddenWith?: readonly string[] }, hidden: ReadonlySet<string>): boolean {
	if (hidden.size === 0) return false;
	if (isPartHidden(builtinPart("panel", panel.id), hidden)) return true;
	return (panel.hiddenWith ?? []).some((part) => isPartHidden(part, hidden));
}

const BUILTIN_PANEL_BY_ID: ReadonlyMap<string, BuiltinSidePanel> = new Map(BUILTIN_SIDE_PANELS.map((p) => [p.id, p]));

/** {@link isPanelHidden} for a built-in panel, by id. */
export function isBuiltinPanelHidden(id: BuiltinSidePanelId, hidden: ReadonlySet<string>): boolean {
	const panel = BUILTIN_PANEL_BY_ID.get(id);
	return panel ? isPanelHidden(panel, hidden) : false;
}

/** The ids of `family` that are not hidden, in their given order. */
export function visibleParts<T extends string>(family: BuiltinPartFamily, ids: readonly T[], hidden: ReadonlySet<string>): T[] {
	if (hidden.size === 0) return [...ids];
	return ids.filter((id) => !isPartHidden(builtinPart(family, id), hidden));
}

/** The rail sections left once the hidden ones are taken out. */
export function visibleRailSections(sections: readonly RailSectionId[], hidden: ReadonlySet<string>): RailSectionId[] {
	return visibleParts("rail", sections, hidden);
}

/** The Settings tabs to list. Never empty: Plugins cannot be hidden. */
export function visibleSettingsTabs(hidden: ReadonlySet<string>): SettingsTabId[] {
	return visibleParts("settings", SETTINGS_TAB_IDS, hidden);
}

/**
 * The one to show: `selected` when it is among `visible`, else the first
 * visible, else null. What a layout falls back on when the open tab, panel or
 * section has just been hidden.
 */
export function selectedOrFirst<T extends string>(selected: string | null | undefined, visible: readonly T[]): T | null {
	const found = visible.find((id) => id === selected);
	return found ?? visible[0] ?? null;
}

/** The Settings tab to draw for the stored one: itself when listed, else the first listed. */
export function resolveSettingsTab(selected: string | null | undefined, hidden: ReadonlySet<string>): SettingsTabId {
	// Plugins is always listed, so there is always a first.
	return selectedOrFirst(selected, visibleSettingsTabs(hidden)) ?? "plugins";
}
