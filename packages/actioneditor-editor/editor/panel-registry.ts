/**
 * PLUGGABLE SEAM: side panels of the editor (index: docs/PLUGGABLE-SEAMS.md)
 *
 * The editor's side panels, as a list the shell draws from.
 *
 * EditorInterface used to name each side panel in its JSX. It now asks this
 * registry for the panels of a placement and draws them in order, so a panel
 * is one descriptor: its id, its name, where it sits and how it is drawn. The
 * built-in ones are registered by ./builtin-panels.tsx from the list in
 * ./builtin-parts.ts; a plugin hides one by its part id `panel.<id>`
 * (services/plugins/builtins.ts).
 *
 * A panel whose `render` is null is "host-drawn": EditorInterface still draws
 * it itself, because its JSX reads too much of the shell's own state. It is in
 * the registry so the set of panel ids is one list, and it is gated the same.
 *
 * Pure: no React at run time (types only), so it loads in a unit test.
 *
 * What plugs in: built-in code only. ./builtin-panels.tsx is the one caller
 * of `registerSidePanel` today: the built-in panels, and `plugin`, the one
 * frame every editor plugin's own page is shown in. No plugin, site or pack
 * registers a panel of its own.
 *
 * To add a panel: a built-in one starts as a row in BUILTIN_SIDE_PANELS
 * (./builtin-parts.ts, whose header has the steps); its `render` goes in
 * ./builtin-panels.tsx. A placement is "left", "right" or "bottom" ("phone"
 * panels are host-drawn). What a `render` needs from the shell is a field of
 * SidePanelContext, filled in EditorInterface.tsx (`sidePanelContext`); a
 * panel may keep its open state and width in stores/ui-store.ts under its
 * own id (`PanelId` is open).
 *
 * The phone's one-panel layout draws from the same list. A descriptor's
 * `phone` hint says where the panel goes there (PanelPhoneHint in
 * ./builtin-parts.ts: a sheet, an overlay, itself, or nothing) and gives its
 * menu row an order, a group, an icon and a short name; with no hint a left
 * or right panel that has a `render` is a sheet with a row under Panels.
 * `phoneSheets`, `phoneMenuRows`, `phoneQuickPanels`, `phoneOverlays` and
 * `resolvePhoneSheet` are what EditorInterface.tsx and Toolbar.tsx ask; a
 * `render` is handed the same context with `isMobile` set and the phone's
 * own handlers (`ctx.phone` opens another sheet or goes back).
 *
 * Keep in step: the id list in ./builtin-parts.ts and the table of part ids
 * in docs/PLUGINS.md.
 *
 * Do not: write a panel's JSX into EditorInterface.tsx with an
 * `if (open) <Panel/>` of its own; register it and let `shownSidePanels`
 * decide. Do not register two panels under one id.
 *
 * Not pluggable yet: host-drawn panels (`render: null`: `livestream`,
 * `pipeline`, `review`) are still JSX in EditorInterface.tsx, on a phone
 * too.
 *
 * Tests: test/panel-registry.test.ts.
 */
import type { ComponentProps, ComponentType, ReactNode } from "react";
import { isPanelHidden, type PanelPhoneHint, type PhoneDock, type SidePanelPlacement } from "./builtin-parts";
import type { KeyframeEditorPanel } from "./KeyframeEditorPanel";

export type { PanelPhoneHint, PhoneDock, SidePanelPlacement } from "./builtin-parts";
// The id lists, for a reader who came here from services/plugins/builtins.ts.
export { BUILTIN_PART_IDS, BUILTIN_SIDE_PANEL_IDS, BUILTIN_SIDE_PANELS, HIDEABLE_BUILTIN_PART_IDS } from "./builtin-parts";

/**
 * What the shell hands a panel's `render` and `visibleWhen`: the layout, and
 * for each built-in panel the state and handlers EditorInterface owns.
 */
export interface SidePanelContext {
	/** The phone's one-panel layout: a sheet's `render` fills the sheet, and the handlers below are the phone's. */
	isMobile: boolean;
	/** The phone's sheets: open one by its panel id, or go back to the preview. Does nothing on a wider layout. */
	phone: { open: (id: string) => void; close: () => void };
	/** The compact layout: narrower panels, and the Inspector in a drawer. */
	isCompact: boolean;
	/** A lesson, a thread or a sales page fills the main area: the editing panels fold away. */
	mainAreaCovered: boolean;
	training: { open: boolean };
	community: { open: boolean };
	inspector: { visible: boolean; widthClass: string; onClose: () => void };
	keyframes: { open: boolean; props: ComponentProps<typeof KeyframeEditorPanel> };
	history: { open: boolean; title: string; onClose: () => void };
	audioMixer: { visible: boolean; onClose: () => void };
}

export interface SidePanelDescriptor {
	/** Unique. Its part id is `panel.<id>`. */
	id: string;
	/** English name: for docs, and where `titleKey` has no message. */
	title: string;
	/** The name's key in lib/i18n/messages (`<file>.<path>`), when it has one. */
	titleKey?: string;
	placement: SidePanelPlacement;
	/** Lower comes first within a placement; equal orders keep the order they were registered in. */
	order: number;
	/** Draws the panel. Null: host-drawn (EditorInterface draws it itself). */
	render: ((ctx: SidePanelContext) => ReactNode) | null;
	/** Whether to draw it now. Absent: always. */
	visibleWhen?: (ctx: SidePanelContext) => boolean;
	/** Other parts whose hiding hides this panel too (its rail section). */
	hiddenWith?: readonly string[];
	/** Its place in the phone layout. Absent: the defaults of {@link phoneDock} and {@link phoneOrder}. */
	phone?: SidePanelPhoneHint;
}

/** {@link PanelPhoneHint}, and the icon of the panel's row and quick button (a lucide icon, or any component taking `size` and `className`). */
export interface SidePanelPhoneHint extends PanelPhoneHint {
	icon?: ComponentType<{ size?: number; className?: string }>;
}

interface Entry {
	panel: SidePanelDescriptor;
	/** Registration order, the tie-break for equal `order`. */
	seq: number;
}

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
let nextSeq = 0;
/** The sorted list, rebuilt on change: the same array until then, so it can be handed to `useSyncExternalStore`. */
let snapshot: readonly SidePanelDescriptor[] = [];
const byPlacement = new Map<SidePanelPlacement, readonly SidePanelDescriptor[]>();
/** The panels in the phone's order, rebuilt on change. */
let phoneSnapshot: readonly SidePanelDescriptor[] | null = null;

function changed(): void {
	snapshot = [...entries.values()].sort((a, b) => a.panel.order - b.panel.order || a.seq - b.seq).map((e) => e.panel);
	byPlacement.clear();
	phoneSnapshot = null;
	for (const listener of [...listeners]) {
		try {
			listener();
		} catch {
			/* one listener's fault is not the others' */
		}
	}
}

/**
 * Add a panel. An id already registered is refused (throws) unless
 * `replace` is set: two panels answering to one part id would make hiding
 * one hide both. `replace` keeps the first registration's place among equal
 * orders; the built-ins use it so a hot reload can register them again.
 * Returns the call that takes it out again.
 */
export function registerSidePanel(panel: SidePanelDescriptor, options: { replace?: boolean } = {}): () => void {
	if (!panel.id || typeof panel.id !== "string") throw new Error("A side panel needs an id.");
	const existing = entries.get(panel.id);
	if (existing && !options.replace) throw new Error(`A side panel with the id "${panel.id}" is already registered.`);
	const entry: Entry = { panel, seq: existing ? existing.seq : nextSeq++ };
	entries.set(panel.id, entry);
	changed();
	return () => {
		// Only this registration: a later one under the same id stays.
		if (entries.get(panel.id) === entry) unregisterSidePanel(panel.id);
	};
}

/** Take a panel out. False when there was none. */
export function unregisterSidePanel(id: string): boolean {
	if (!entries.delete(id)) return false;
	changed();
	return true;
}

export function getSidePanel(id: string): SidePanelDescriptor | undefined {
	return entries.get(id)?.panel;
}

/** The panels, by `order`; of one placement when given. The same array until the registry changes. */
export function listSidePanels(placement?: SidePanelPlacement): readonly SidePanelDescriptor[] {
	if (!placement) return snapshot;
	let list = byPlacement.get(placement);
	if (!list) {
		list = snapshot.filter((p) => p.placement === placement);
		byPlacement.set(placement, list);
	}
	return list;
}

export function subscribeSidePanels(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

/**
 * The panels of `placement` the shell draws from the registry now: not
 * host-drawn, not hidden by a plugin, and wanted by their `visibleWhen`.
 */
export function shownSidePanels(
	placement: SidePanelPlacement,
	hidden: ReadonlySet<string>,
	ctx: SidePanelContext,
): (SidePanelDescriptor & { render: NonNullable<SidePanelDescriptor["render"]> })[] {
	const out: (SidePanelDescriptor & { render: NonNullable<SidePanelDescriptor["render"]> })[] = [];
	for (const panel of listSidePanels(placement)) {
		const { render } = panel;
		if (!render || isPanelHidden(panel, hidden)) continue;
		if (panel.visibleWhen && !panel.visibleWhen(ctx)) continue;
		out.push({ ...panel, render });
	}
	return out;
}

/**
 * Where a panel goes on a phone: what its hint says, else a sheet for a left
 * or right panel with a `render`, else nothing (a host-drawn panel has no
 * body to put in a sheet unless the shell gives it one, and a bottom panel
 * is drawn above the timeline on every layout).
 */
export function phoneDock(panel: Pick<SidePanelDescriptor, "placement" | "render" | "phone">): PhoneDock {
	if (panel.phone?.dock) return panel.phone.dock;
	return panel.render && (panel.placement === "left" || panel.placement === "right") ? "sheet" : "none";
}

/** Panels with no phone order come after the ones that have one. */
const PHONE_ORDER_UNSET = 1000;

export function phoneOrder(panel: Pick<SidePanelDescriptor, "order" | "phone">): number {
	return panel.phone?.order ?? PHONE_ORDER_UNSET + panel.order;
}

/** Every panel in the phone's order (equal orders keep the registry's). The same array until the registry changes. */
export function listPhonePanels(): readonly SidePanelDescriptor[] {
	if (!phoneSnapshot) {
		phoneSnapshot = snapshot.map((panel, index) => ({ panel, index })).sort((a, b) => phoneOrder(a.panel) - phoneOrder(b.panel) || a.index - b.index).map((e) => e.panel);
	}
	return phoneSnapshot;
}

/** The phone's sheets that are not hidden, in order: the panels it shows one at a time over the preview. */
export function phoneSheets(hidden: ReadonlySet<string>): SidePanelDescriptor[] {
	return listPhonePanels().filter((panel) => phoneDock(panel) === "sheet" && !isPanelHidden(panel, hidden));
}

/** The sheets with a row in `group` of the phone menu. */
export function phoneMenuRows(group: "panels" | "settings", hidden: ReadonlySet<string>): SidePanelDescriptor[] {
	return phoneSheets(hidden).filter((panel) => (panel.phone?.menu ?? "panels") === group);
}

/** The sheets with a button of their own in the phone's bar. */
export function phoneQuickPanels(hidden: ReadonlySet<string>): SidePanelDescriptor[] {
	return phoneSheets(hidden).filter((panel) => panel.phone?.quick === true);
}

/**
 * The panels of `dock` ("overlay" or "self") the phone draws now: with a
 * `render`, not hidden, and wanted by their `visibleWhen`.
 */
export function phoneOverlays(
	dock: "overlay" | "self",
	hidden: ReadonlySet<string>,
	ctx: SidePanelContext,
): (SidePanelDescriptor & { render: NonNullable<SidePanelDescriptor["render"]> })[] {
	const out: (SidePanelDescriptor & { render: NonNullable<SidePanelDescriptor["render"]> })[] = [];
	for (const panel of listPhonePanels()) {
		const { render } = panel;
		if (!render || phoneDock(panel) !== dock || isPanelHidden(panel, hidden)) continue;
		if (panel.visibleWhen && !panel.visibleWhen(ctx)) continue;
		out.push({ ...panel, render });
	}
	return out;
}

/** The phone's base layer, with no sheet over it. */
export const PHONE_PREVIEW = "preview";

/**
 * The sheet the phone shows for the one chosen: itself while it is a sheet
 * and not hidden, else null (the preview). A sheet hidden, replaced or taken
 * out of the registry while open gives way to the preview.
 */
export function resolvePhoneSheet(chosen: string | null | undefined, hidden: ReadonlySet<string>): SidePanelDescriptor | null {
	if (!chosen || chosen === PHONE_PREVIEW) return null;
	return phoneSheets(hidden).find((panel) => panel.id === chosen) ?? null;
}

/** For tests: empty the registry. */
export function resetSidePanelsForTest(): void {
	entries.clear();
	nextSeq = 0;
	changed();
}
