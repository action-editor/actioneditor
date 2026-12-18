/**
 * PLUGGABLE SEAM: rail sections (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The editor rail's sections:
 * Training, Community, Pipelines, Livestream, one open at a time. Pure and
 * browser-safe: the rail (packages/actioneditor-editor/editor/PipelineSidebar.tsx),
 * the tours, the site settings and the site manifest all read this file.
 *
 * The site owner turns sections on or off and orders them (`railSections`
 * setting, lib/site/settings.ts); the rail shows those that are on and built.
 *
 * A desktop plugin may hide a section by its part id, {@link railSectionPart}
 * (`rail.pipelines`): the rail leaves it out, and {@link openRailSection}
 * then opens another, as it does for a section the site turned off.
 *
 * What plugs in: built-in code only adds a section. A site's owner chooses
 * which are on and their order (`railSections`, published as `rail.sections`
 * in the site manifest, lib/site/manifest.ts); an editor plugin can hide one
 * (`contributes.hides`, lib/desktop/plugin-manifest.ts). Neither adds one.
 *
 * To add a section: its id in RAIL_SECTION_IDS and, once the rail can draw
 * it, in BUILT_RAIL_SECTIONS; its `data-tour` anchors in RAIL_SECTION_ANCHORS.
 * Keep in step:
 * - packages/actioneditor-editor/editor/PipelineSidebar.tsx: SECTION_ICONS
 *   and SECTION_MIN_HEIGHT (neither compiles without the new id), and the
 *   section's body in `bodies` (a Partial: a missing body compiles);
 * - RAIL_SECTION_LABELS in app/(workspace)/workspace/settings/site/site-client.tsx
 *   (does not compile without it);
 * - its name under `toolbar.pipelineSidebar.sections` in
 *   lib/i18n/messages/<locale>/, every locale;
 * - a side panel that goes with it: `hiddenWith: ["rail.<id>"]` on its row
 *   in packages/actioneditor-editor/editor/builtin-parts.ts, so hiding the
 *   section hides the panel;
 * - the `rail.` row of the part-id table in docs/PLUGINS.md.
 *
 * Do not: filter sections by id in the rail. What shows is
 * `shownRailSections` (the site's choice, built ones only) less the hidden
 * parts (`visibleRailSections`, builtin-parts.ts), and what is open is
 * `openRailSection`.
 *
 * Not pluggable yet: no plugin, site or pack adds a section, and a section's
 * body is JSX in PipelineSidebar.tsx, not a descriptor here.
 *
 * Tests: test/rail-sections.test.ts, test/panel-registry.test.ts.
 */

export const RAIL_SECTION_IDS = ["training", "community", "pipelines", "livestream"] as const;
export type RailSectionId = (typeof RAIL_SECTION_IDS)[number];

/** A section's part id, the name a plugin hides it by (packages/actioneditor-editor/services/plugins/builtins.ts). */
export function railSectionPart(id: RailSectionId): `rail.${RailSectionId}` {
	return `rail.${id}`;
}

/** Every section's part id, in the default order. */
export const RAIL_SECTION_PARTS: readonly `rail.${RailSectionId}`[] = RAIL_SECTION_IDS.map(railSectionPart);

/** The order a site shows when its owner has not chosen one. */
export const DEFAULT_RAIL_SECTIONS: readonly RailSectionId[] = RAIL_SECTION_IDS;

/**
 * Sections the app can draw today: all four since Community (stage 3). A
 * section added later stays out of the rail until it is listed here, whatever
 * the setting says.
 */
export const BUILT_RAIL_SECTIONS: ReadonlySet<RailSectionId> = new Set<RailSectionId>(["training", "community", "pipelines", "livestream"]);

/** The section open when nothing was remembered. */
export const DEFAULT_OPEN_RAIL_SECTION: RailSectionId = "pipelines";

export function isRailSectionId(v: unknown): v is RailSectionId {
	return typeof v === "string" && (RAIL_SECTION_IDS as readonly string[]).includes(v);
}

/**
 * The `railSections` setting from its stored value: the sections that are on,
 * in order. Unknown ids and repeats are dropped. Null means the default
 * (every section, default order); anything that is not a list is refused
 * (undefined) so a bad row cannot hide the rail.
 */
export function parseRailSections(raw: unknown): RailSectionId[] | null | undefined {
	if (raw === null) return null;
	if (!Array.isArray(raw)) return undefined;
	const out: RailSectionId[] = [];
	for (const v of raw) if (isRailSectionId(v) && !out.includes(v)) out.push(v);
	return out;
}

/** What the rail shows: the setting's sections (or the default), built ones only. */
export function shownRailSections(
	setting: readonly RailSectionId[] | null | undefined,
	built: ReadonlySet<RailSectionId> = BUILT_RAIL_SECTIONS,
): RailSectionId[] {
	return (setting ?? DEFAULT_RAIL_SECTIONS).filter((id) => built.has(id));
}

/**
 * Which section is open: the remembered one when it is shown, else the
 * default when shown, else the first shown. Null when the rail has none.
 */
export function openRailSection(
	remembered: string | null | undefined,
	shown: readonly RailSectionId[],
): RailSectionId | null {
	if (isRailSectionId(remembered) && shown.includes(remembered)) return remembered;
	if (shown.includes(DEFAULT_OPEN_RAIL_SECTION)) return DEFAULT_OPEN_RAIL_SECTION;
	return shown[0] ?? null;
}

/** localStorage key of the open section, per device. */
export const RAIL_OPEN_SECTION_KEY = "ae:rail:open-section";

/**
 * Window event that opens a section: `detail.section` is its id. Tours and
 * helpers that click inside the rail send it first, since a folded section's
 * squares are not in the page.
 */
export const RAIL_OPEN_SECTION_EVENT = "ae:rail-open-section";

/**
 * The `data-tour` anchors inside each section. A tour step whose target names
 * one opens that section ({@link railSectionForTarget}).
 */
export const RAIL_SECTION_ANCHORS: Readonly<Record<RailSectionId, readonly string[]>> = {
	training: ["training-course", "training-tours"],
	community: ["community-board", "community-admin"],
	pipelines: ["pipeline-badge", "new-pipeline-btn", "import-pipeline-btn", "import-pipeline-input"],
	livestream: ["livestream-badge", "new-livestream-btn"],
};

/** The section holding a tour target such as `[data-tour='pipeline-badge']`, if any. */
export function railSectionForTarget(selector: string | null | undefined): RailSectionId | null {
	if (!selector) return null;
	for (const id of RAIL_SECTION_IDS) {
		for (const anchor of RAIL_SECTION_ANCHORS[id]) {
			if (selector.includes(`'${anchor}'`) || selector.includes(`"${anchor}"`)) return id;
		}
	}
	return null;
}

/**
 * Ask the rail to open `section`. `immediate` (the default) applies it before
 * this returns, so the caller can click inside the section next; pass false
 * from inside React (an effect or a render), where a synchronous update is not
 * allowed, and the section opens on the next render.
 */
export function requestRailSection(section: RailSectionId, immediate = true): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent(RAIL_OPEN_SECTION_EVENT, { detail: { section, immediate } }));
}
