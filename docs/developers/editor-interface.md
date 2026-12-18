# Editor interface

The editor's layout is drawn from three lists: its side panels, the sections of its rail, and the tabs of its Settings dialog. All three are built-in code. A plugin cannot add to any of them. What a plugin can do is show its one panel, hide built-in parts, and put its panel in the place of a built-in one.

## Side panels

- **Seam:** side panels of the editor
- **Defining file:** `packages/actioneditor-editor/editor/panel-registry.ts`
- **What plugs in:** A side panel: its id, its name, where it sits and how it is drawn
- **Who can add one today:** Built-in code only. `packages/actioneditor-editor/editor/builtin-panels.tsx` is the one caller of `registerSidePanel`: the built-in panels, and `plugin`, the one frame every editor plugin's own page is shown in

The editor's shell asks this registry for the panels of a placement and draws them in order. A panel whose `render` is null is "host-drawn": the shell still draws it itself, and it is in the registry so the set of panel ids is one list and is gated the same way.

### Functions and types

```ts
export type SidePanelPlacement = "left" | "right" | "bottom" | "phone";

export interface SidePanelDescriptor {
	id: string;
	title: string;
	titleKey?: string;
	placement: SidePanelPlacement;
	order: number;
	render: ((ctx: SidePanelContext) => ReactNode) | null;
	visibleWhen?: (ctx: SidePanelContext) => boolean;
	hiddenWith?: readonly string[];
	phone?: SidePanelPhoneHint;
}

/** Where the panel goes in the phone's one-panel layout. Every field has a default. */
export interface SidePanelPhoneHint {
	dock?: "sheet" | "overlay" | "self" | "none";
	order?: number;
	menu?: "panels" | "settings" | false;
	quick?: boolean;
	label?: string;
	tour?: string;
	icon?: ComponentType<{ size?: number; className?: string }>;
}

export function registerSidePanel(panel: SidePanelDescriptor, options: { replace?: boolean } = {}): () => void
export function unregisterSidePanel(id: string): boolean
export function getSidePanel(id: string): SidePanelDescriptor | undefined
export function listSidePanels(placement?: SidePanelPlacement): readonly SidePanelDescriptor[]
export function subscribeSidePanels(cb: () => void): () => void

export function phoneDock(panel): PhoneDock
export function phoneSheets(hidden: ReadonlySet<string>): SidePanelDescriptor[]
export function phoneMenuRows(group: "panels" | "settings", hidden: ReadonlySet<string>): SidePanelDescriptor[]
export function phoneQuickPanels(hidden: ReadonlySet<string>): SidePanelDescriptor[]
export function phoneOverlays(dock: "overlay" | "self", hidden: ReadonlySet<string>, ctx: SidePanelContext): SidePanelDescriptor[]
export function resolvePhoneSheet(chosen: string | null | undefined, hidden: ReadonlySet<string>): SidePanelDescriptor | null
```

`shownSidePanels` answers which panels of a placement show now, given the hidden parts. What a `render` needs from the shell is a field of `SidePanelContext`, filled in `packages/actioneditor-editor/editor/EditorInterface.tsx`.

### On a phone

The phone layout (under 640px) shows the rail and one panel at a time. It draws from the same registry, so a panel registered, hidden or replaced is added, hidden or replaced there too. A descriptor's `phone` hint says where the panel goes:

| `dock` | What the phone does with it |
|---|---|
| `sheet` | One of the panels shown one at a time over the preview, under a heading with a back button. It has a row in the phone menu (`menu`: under Panels, with the settings, or `false` for none) and, with `quick`, a button in the bar above the preview. The shell opens it; `visibleWhen` is not asked. |
| `overlay` | Covers the editor for as long as `visibleWhen` says (Training, Community). |
| `self` | Drawn as it is while `visibleWhen` says; it places itself (the plugin's own panel). |
| `none` | Nothing here. A bottom panel is still drawn above the timeline, as on every layout. |

With no hint, a left or right panel that has a `render` is a sheet with a row under Panels, after the built-in ones, with a default icon; any other panel is `none`. `order` sorts the phone's list (panels without one come after, by their own `order`), `label` is a short name for the row and the heading, `icon` the row's icon, `tour` its tour anchor.

A `render` is handed the same `SidePanelContext` with `isMobile` set: a sheet should fill its box, and `ctx.phone.open(id)` / `ctx.phone.close()` open another sheet or go back to the preview. A host-drawn sheet (`pipeline`, `review`) is listed, gated and titled from the registry; its body is still JSX in the shell. The livestream's drawer has no sheet of its own: the phone shows it in the `pipeline` sheet.

A built-in's hint is on its row in `BUILTIN_SIDE_PANELS` (the icon is in `PHONE_ICONS`, `packages/actioneditor-editor/editor/builtin-panels.tsx`). `packages/actioneditor-editor/editor/Toolbar.tsx` draws the menu rows from `phoneMenuRows`; do not write a row or a panel for one id there or in the shell.

### Add a panel

1. Add a row to `BUILTIN_SIDE_PANELS` in `packages/actioneditor-editor/editor/builtin-parts.ts`.
2. Add its entry to `DRAWN` in `packages/actioneditor-editor/editor/builtin-panels.tsx`: a `render`, or null when the shell draws it. That file does not compile until the entry exists.
3. A host-drawn panel must also be gated where the shell draws it, with `isBuiltinPanelHidden`. A panel with a toolbar toggle gates the toggle the same way.

Keep in step: the id list in the built-in parts file, and the table of part ids in `docs/PLUGINS.md`.

Do not write a panel's JSX into the shell with an `if (open)` of its own: register it and let `shownSidePanels` decide. Do not register two panels under one id.

### Not pluggable yet

- No plugin, site or pack registers a panel of its own. A plugin has its one panel, `panel.plugin`.
- The host-drawn panels (`livestream`, `pipeline`, `review`) are still JSX in the shell.
- A host-drawn panel's body is JSX in the shell on a phone too.

### Tests

`test/panel-registry.test.ts`, `test/phone-panels.test.ts` (the phone's list).

## Built-in parts a plugin can hide

- **Seam:** built-in parts of the editor
- **Defining file:** `packages/actioneditor-editor/editor/builtin-parts.ts`
- **What plugs in:** Nothing is added from outside. The parts are built-in code; an editor plugin only takes them away, by id
- **Who can use it today:** An editor plugin, through `contributes.hides`, `contributes.panel.replaces` and the `ui.builtins` permission

A part is named `<family>.<id>`: `panel.inspector`, `rail.pipelines`, `settings.storage`. This file is the one list of them, read by the layout, the panel registry, the docs and the Plugins settings.

### The parts

| Family | Ids |
|---|---|
| `panel.` | `training`, `community`, `livestream`, `pipeline`, `inspector`, `keyframes`, `history`, `audioMixer`, `review` |
| `rail.` | `training`, `community`, `pipelines`, `livestream` |
| `settings.` | `general`, `storage`, `connections`, `plan`, `earnings`, `my-page`, `ai-models`, `api-keys`, `gpu-machine`, `local-ai`, `preset-packs` |

`settings.plugins` and `panel.plugin` exist and can never be hidden (`UNHIDEABLE_PARTS`). Hiding a rail section also hides the panel that goes with it (`hiddenWith` on the panel's row).

### Functions and types

```ts
export type BuiltinPartFamily = "panel" | "rail" | "settings";
export function builtinPart(family: BuiltinPartFamily, id: string): string

export const BUILTIN_PART_IDS: readonly string[]
export const HIDEABLE_BUILTIN_PART_IDS: readonly string[]

export function isPartHidden(part: string, hidden: ReadonlySet<string>): boolean
export function isPanelHidden(panel: { id: string; hiddenWith?: readonly string[] }, hidden: ReadonlySet<string>): boolean
export function isBuiltinPanelHidden(id: BuiltinSidePanelId, hidden: ReadonlySet<string>): boolean
export function visibleRailSections(sections: readonly RailSectionId[], hidden: ReadonlySet<string>): RailSectionId[]
export function visibleSettingsTabs(hidden: ReadonlySet<string>): SettingsTabId[]
```

### How hiding works

- A manifest names parts in `contributes.hides` (16 at most) and may name one `panel.` part in `contributes.panel.replaces`. Both need the `ui.builtins` permission, whose line in the prompt is a warning.
- The broker writes the hidden set (`syncHiddenBuiltins` in `packages/actioneditor-editor/services/plugins/broker.ts`); the layout reads it through the gates above.
- `hides` leaves the parts out for as long as the plugin is switched on and holds the grant. Switching it off, removing it or revoking that one permission puts them back at once.
- `panel.replaces` leaves one built-in panel out only while the plugin's own panel is open.

### Id rules

An id is a letter, then letters, digits and `-`, 32 at most (`PLUGIN_BUILTIN_PART` in `lib/desktop/plugin-manifest.ts`). A manifest cannot name any other shape. Do not rename an id: plugins name parts by it, and a renamed part is one they silently stop hiding.

### Add a part

Built-in code only.

- **A side panel**: the steps under "Add a panel" above.
- **A Settings tab**: an id in `SETTINGS_TAB_IDS` (and in `SettingsTab`, `packages/actioneditor-editor/stores/settings-store.ts`) and its descriptor at the same place in `TABS` in `packages/actioneditor-editor/editor/settings/SettingsDialog.tsx`, which does not compile until the two lists name the same tabs in the same order.
- **A rail section**: see below.

Keep in step: the table of part ids in `docs/PLUGINS.md` ("Hiding and replacing built-in parts"), which is written by hand and checked by no test; and `PLUGIN_UNHIDEABLE_PARTS` in `lib/desktop/plugin-manifest.ts` with `UNHIDEABLE_PARTS` here.

Do not test the hidden set with `hidden.has("panel.x")` in a component. Go through `isPartHidden`, `isPanelHidden` or `isBuiltinPanelHidden`, which keep the Plugins tab and the plugin's own panel in and apply `hiddenWith`.

### Not pluggable yet

No plugin or site adds a side panel, a rail section or a Settings tab.

### Tests

`test/panel-registry.test.ts` (the lists, the gates, and that the layout files read through them), `test/plugin-builtins.test.ts` (what a manifest may name and when it counts), `test/rail-sections.test.ts`.

## Rail sections

- **Seam:** rail sections
- **Defining file:** `lib/rail/sections.ts`
- **What plugs in:** A section of the editor's rail: Training, Community, Pipelines, Livestream. One is open at a time
- **Who can add one today:** Built-in code only. A site's owner chooses which are on and their order (the `railSections` setting); an editor plugin can hide one. Neither adds one

### Functions and types

```ts
export const RAIL_SECTION_IDS = ["training", "community", "pipelines", "livestream"] as const;
export type RailSectionId = (typeof RAIL_SECTION_IDS)[number];

export function railSectionPart(id: RailSectionId): `rail.${RailSectionId}`
export function isRailSectionId(v: unknown): v is RailSectionId
export function parseRailSections(raw: unknown): RailSectionId[] | null | undefined
export function requestRailSection(section: RailSectionId, immediate = true): void
```

`shownRailSections` gives the site's choice, built sections only; `openRailSection` decides which one is open. The owner's choice is the `railSections` site setting (`lib/site/settings.ts`), published as `rail.sections` in the site's manifest.

### Add a section

1. Add its id to `RAIL_SECTION_IDS` and, once the rail can draw it, to `BUILT_RAIL_SECTIONS`; add its tour anchors to `RAIL_SECTION_ANCHORS`.
2. In `packages/actioneditor-editor/editor/PipelineSidebar.tsx`: `SECTION_ICONS` and `SECTION_MIN_HEIGHT` (neither compiles without the new id) and the section's body in `bodies` (a missing body compiles, so check it).
3. `RAIL_SECTION_LABELS` in `app/(workspace)/workspace/settings/site/site-client.tsx` (does not compile without it).
4. Its name under `toolbar.pipelineSidebar.sections` in every locale.
5. A side panel that goes with it gets `hiddenWith: ["rail.<id>"]` on its row in the built-in parts file.
6. The `rail.` row of the part-id table in `docs/PLUGINS.md`.

Do not filter sections by id in the rail.

### Not pluggable yet

No plugin, site or pack adds a section, and a section's body is JSX in the sidebar, not a descriptor.

### Tests

`test/rail-sections.test.ts`, `test/panel-registry.test.ts`.
