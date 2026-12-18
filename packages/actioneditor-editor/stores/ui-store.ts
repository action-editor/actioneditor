import { create } from "zustand";
import { persist, subscribeWithSelector } from "zustand/middleware";
import {
  type EditorSessionMode,
  type EditorSurface,
  setEditorSessionMode,
} from "@/lib/editor/session";
import { type EditorCapabilities, UNKNOWN_CAPABILITIES } from "@/lib/plan/upgrade-offers";

/** The panels this store has always kept a state for. */
export type KnownPanelId =
  | "inspector"
  | "effects"
  | "audioMixer"
  | "colorGrading"
  | "subtitles";

/**
 * A panel whose visibility and width this store keeps. Open: any panel in
 * the side-panel registry (editor/panel-registry.ts) may keep its state here
 * under its own id, not only the ones named above. A panel with no saved
 * state reads as undefined and starts from {@link DEFAULT_PANEL_STATE}.
 * A new panel needs no change here: do not add its id to KnownPanelId or
 * DEFAULT_PANELS unless it must start open or at another width.
 */
export type PanelId = KnownPanelId | (string & {});

/** Every known panel's state, and whatever other panels have saved theirs. */
export type PanelStates = Record<KnownPanelId, PanelState> & {
  readonly [id: string]: PanelState | undefined;
};

export type SelectionType =
  | "clip"
  | "track"
  | "effect"
  | "keyframe"
  | "marker"
  | "text-clip"
  | "shape-clip"
  | "subtitle";

export interface SelectionItem {
  type: SelectionType;
  id: string;
  trackId?: string;
}

export interface SnapSettings {
  enabled: boolean;
  snapToGrid: boolean;
  snapToClips: boolean;
  snapToPlayhead: boolean;
  snapToMarkers: boolean;
  gridSize: number;
  snapThreshold: number;
}

// Spatial grid snap for moving elements on the preview canvas. This is distinct
// from `SnapSettings` above, which snaps clip start-times on the timeline.
export interface CanvasSnapSettings {
  enabled: boolean;
  gridSize: number; // in project pixels
}

// Smart alignment guides: while dragging an element on the canvas, snap its
// center to the canvas center (vertical/horizontal) and to other elements'
// centers, drawing guide lines where alignment occurs.
export interface CanvasGuideSettings {
  enabled: boolean;
  threshold: number; // snap distance in screen pixels
}

export interface PanelState {
  visible: boolean;
  width?: number;
  height?: number;
  collapsed?: boolean;
}

export interface KeyboardShortcuts {
  playPause: string;
  undo: string;
  redo: string;
  delete: string;
  split: string;
  copy: string;
  paste: string;
  cut: string;
  selectAll: string;
  zoomIn: string;
  zoomOut: string;
  zoomFit: string;
}

export interface UIState {
  selectedItems: SelectionItem[];
  lastSelectedItem: SelectionItem | null;
  /**
   * Paid (or invited onto a paid owner's project). Server-authoritative —
   * set on editor mount. Not persisted.
   */
  entitled: boolean;
  entitledVia: "paid" | "project_member" | null;
  currentProductId: string | null;
  /** Paid — connect socials / planner. Not paid storage. */
  canConnectSocial: boolean;
  upgradeOpen: boolean;
  /** Paid features and whether gates enforce them. Server-authoritative, set on mount. */
  capabilities: EditorCapabilities;
  setCapabilities: (capabilities: EditorCapabilities) => void;
  /**
   * "guest" on actioneditor.com with nobody signed in: work stays on this
   * device and every server feature asks for a free account. Set on mount.
   */
  sessionMode: EditorSessionMode;
  setSessionMode: (mode: EditorSessionMode) => void;
  /** Which site the editor is on: decides sign-in links and whether Log out shows. */
  surface: EditorSurface;
  setSurface: (surface: EditorSurface) => void;
  setBilling: (billing: {
    entitled: boolean;
    entitledVia: "paid" | "project_member" | null;
    currentProductId: string | null;
    canConnectSocial?: boolean;
  }) => void;
  openUpgrade: () => void;
  closeUpgrade: () => void;
  snapSettings: SnapSettings;
  canvasSnap: CanvasSnapSettings;
  canvasGuides: CanvasGuideSettings;
  panels: PanelStates;
  shortcuts: KeyboardShortcuts;
  theme: "light" | "dark" | "system";
  showWaveforms: boolean;
  showThumbnails: boolean;
  showKeyframes: boolean;
  autoScroll: boolean;
  activeModal: string | null;
  modalData: Record<string, unknown> | null;
  contextMenu: {
    visible: boolean;
    x: number;
    y: number;
    items: ContextMenuItem[];
  } | null;
  isDragging: boolean;
  dragType: "clip" | "media" | "effect" | "keyframe" | null;
  dragData: Record<string, unknown> | null;
  cropMode: boolean;
  cropClipId: string | null;
  showWelcomeScreen: boolean;
  skipWelcomeScreen: boolean;
  motionPathMode: boolean;
  motionPathClipId: string | null;
  /** Freehand mask drawing is armed; the preview captures pointer strokes. */
  maskDrawMode: boolean;
  maskDrawClipId: string | null;
  /**
   * Id of the most recently drawn mask. The preview owns the gesture but the
   * inspector owns the list, so this hands the result across. It changes only on
   * a successful commit, which is what lets the inspector distinguish a finished
   * stroke from a cancelled one.
   */
  lastDrawnMaskId: string | null;
  keyframeEditorOpen: boolean;
  isHistoryOpen: boolean;
  /**
   * Bumped every time a selection should bring the Inspector forward.
   *
   * Desktop collapse is handled in the store, but the compact layout's Inspector
   * is a drawer owned by `EditorInterface`. A counter is what lets that drawer
   * react to "the user just selected something" without the store reaching into
   * component state.
   */
  inspectorFocusNonce: number;
  /**
   * Show the Inspector (the right rail's drawer listens to
   * `inspectorFocusNonce`).
   */
  focusInspector: () => void;
  /**
   * `focusInspector: false` selects without revealing the Inspector: a
   * keyframe marker on the compact layout, whose drawer would cover the
   * timeline and the marker's popover.
   */
  select: (
    item: SelectionItem,
    addToSelection?: boolean,
    options?: { focusInspector?: boolean },
  ) => void;
  selectMultiple: (items: SelectionItem[]) => void;
  deselect: (itemId: string) => void;
  clearSelection: () => void;
  isSelected: (itemId: string) => boolean;
  getSelectedClipIds: () => string[];
  getSelectedTrackIds: () => string[];
  setSnapEnabled: (enabled: boolean) => void;
  setSnapToGrid: (enabled: boolean) => void;
  setSnapToClips: (enabled: boolean) => void;
  setSnapToPlayhead: (enabled: boolean) => void;
  setSnapToMarkers: (enabled: boolean) => void;
  setGridSize: (size: number) => void;
  setSnapThreshold: (threshold: number) => void;
  toggleSnap: () => void;
  toggleCanvasSnap: () => void;
  setCanvasSnap: (settings: Partial<CanvasSnapSettings>) => void;
  toggleCanvasGuides: () => void;
  setCanvasGuides: (settings: Partial<CanvasGuideSettings>) => void;
  togglePanel: (panelId: PanelId) => void;
  setPanelVisible: (panelId: PanelId, visible: boolean) => void;
  setPanelWidth: (panelId: PanelId, width: number) => void;
  setPanelCollapsed: (panelId: PanelId, collapsed: boolean) => void;
  setShortcut: (action: keyof KeyboardShortcuts, shortcut: string) => void;
  resetShortcuts: () => void;
  setTheme: (theme: "light" | "dark" | "system") => void;
  setShowWaveforms: (show: boolean) => void;
  setShowThumbnails: (show: boolean) => void;
  setShowKeyframes: (show: boolean) => void;
  setAutoScroll: (enabled: boolean) => void;
  openModal: (modalId: string, data?: Record<string, unknown>) => void;
  closeModal: () => void;
  showContextMenu: (x: number, y: number, items: ContextMenuItem[]) => void;
  hideContextMenu: () => void;
  startDrag: (
    type: "clip" | "media" | "effect" | "keyframe",
    data: Record<string, unknown>,
  ) => void;
  endDrag: () => void;
  setCropMode: (enabled: boolean, clipId?: string) => void;
  setShowWelcomeScreen: (show: boolean) => void;
  setSkipWelcomeScreen: (skip: boolean) => void;
  setMotionPathMode: (enabled: boolean, clipId?: string) => void;
  setMaskDrawMode: (enabled: boolean, clipId?: string) => void;
  noteDrawnMask: (maskId: string) => void;
  setKeyframeEditorOpen: (open: boolean) => void;
  toggleKeyframeEditor: () => void;
  setHistoryOpen: (open: boolean) => void;
  toggleHistory: () => void;
  exportState: {
    isExporting: boolean;
    progress: number;
    phase: string;
  };
  setExportState: (state: {
    isExporting: boolean;
    progress: number;
    phase: string;
  }) => void;
}

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: string;
  shortcut?: string;
  disabled?: boolean;
  separator?: boolean;
  onClick?: () => void;
  children?: ContextMenuItem[];
}

const DEFAULT_SHORTCUTS: KeyboardShortcuts = {
  playPause: "Space",
  undo: "Meta+z",
  redo: "Meta+Shift+z",
  delete: "Backspace",
  split: "s",
  copy: "Meta+c",
  paste: "Meta+v",
  cut: "Meta+x",
  selectAll: "Meta+a",
  zoomIn: "=",
  zoomOut: "-",
  zoomFit: "Shift+z",
};

const DEFAULT_SNAP_SETTINGS: SnapSettings = {
  enabled: true,
  snapToGrid: true,
  snapToClips: true,
  snapToPlayhead: true,
  snapToMarkers: true,
  gridSize: 1, // 1 second
  snapThreshold: 40,
};

const DEFAULT_CANVAS_SNAP: CanvasSnapSettings = {
  enabled: false, // off by default so movement is free unless enabled
  gridSize: 10, // project pixels
};

const DEFAULT_CANVAS_GUIDES: CanvasGuideSettings = {
  enabled: true, // alignment suggestions are on by default
  threshold: 8, // screen pixels
};

/** What a panel with no saved state starts from: closed, 300px. */
export const DEFAULT_PANEL_STATE: PanelState = { visible: false, width: 300 };

/** A panel's state, or the default for one that never saved any. */
function panelState(panels: PanelStates, panelId: PanelId): PanelState {
  return panels[panelId] ?? DEFAULT_PANEL_STATE;
}

const DEFAULT_PANELS: Record<KnownPanelId, PanelState> = {
  inspector: { visible: true, width: 300 },
  effects: { visible: false, width: 300 },
  audioMixer: { visible: false, width: 300 },
  colorGrading: { visible: false, width: 400 },
  subtitles: { visible: false, width: 300 },
};

export const useUIStore = create<UIState>()(
  subscribeWithSelector(
    persist(
      (set, get) => ({
        selectedItems: [],
        lastSelectedItem: null,

        entitled: false,
        entitledVia: null,
        currentProductId: null,
        canConnectSocial: false,
        upgradeOpen: false,
        capabilities: UNKNOWN_CAPABILITIES,
        setCapabilities: (capabilities) => set({ capabilities }),
        sessionMode: "account",
        setSessionMode: (sessionMode) => {
          setEditorSessionMode(sessionMode);
          set({ sessionMode });
        },
        surface: "embedded",
        setSurface: (surface) => set({ surface }),
        setBilling: (billing) => set(billing),
        openUpgrade: () => set({ upgradeOpen: true }),
        closeUpgrade: () => set({ upgradeOpen: false }),

        snapSettings: DEFAULT_SNAP_SETTINGS,
        canvasSnap: DEFAULT_CANVAS_SNAP,
        canvasGuides: DEFAULT_CANVAS_GUIDES,

        panels: DEFAULT_PANELS,

        shortcuts: DEFAULT_SHORTCUTS,

        theme: "dark",
        showWaveforms: true,
        showThumbnails: true,
        showKeyframes: true,
        autoScroll: true,

        activeModal: null,
        modalData: null,

        contextMenu: null,

        isDragging: false,
        dragType: null,
        dragData: null,

        cropMode: false,
        cropClipId: null,

        motionPathMode: false,
        motionPathClipId: null,

        maskDrawMode: false,
        maskDrawClipId: null,
        lastDrawnMaskId: null,

        keyframeEditorOpen: false,

        isHistoryOpen: false,

        showWelcomeScreen: true,
        skipWelcomeScreen: false,

        exportState: {
          isExporting: false,
          progress: 0,
          phase: "",
        },

        setExportState: (state) => set({ exportState: state }),

        inspectorFocusNonce: 0,

        focusInspector: () => {
          set((state) => ({
            inspectorFocusNonce: state.inspectorFocusNonce + 1,
            panels: {
              ...state.panels,
              inspector: { ...state.panels.inspector, visible: true },
            },
          }));
        },

        select: (item: SelectionItem, addToSelection = false, options) => {
          const { selectedItems } = get();
          // Selecting something editable is the signal that the right rail
          // should be showing its properties.
          if (
            options?.focusInspector !== false &&
            (item.type === "clip" ||
              item.type === "text-clip" ||
              item.type === "shape-clip" ||
              item.type === "subtitle")
          ) {
            get().focusInspector();
          }
          if (addToSelection) {
            // Multi-select mode: only add item if not already selected to prevent duplicates
            const isAlreadySelected = selectedItems.some(
              (s) => s.id === item.id,
            );
            if (!isAlreadySelected) {
              set({
                selectedItems: [...selectedItems, item],
                lastSelectedItem: item, // Track most recent selection for extended selections
              });
            }
          } else {
            // Single-select mode: clear previous selection and select only this item
            set({
              selectedItems: [item],
              lastSelectedItem: item,
            });
          }
        },

        selectMultiple: (items: SelectionItem[]) => {
          set({
            selectedItems: items,
            lastSelectedItem: items.length > 0 ? items[items.length - 1] : null,
          });
        },

        deselect: (itemId: string) => {
          const { selectedItems, lastSelectedItem } = get();
          const newSelection = selectedItems.filter((s) => s.id !== itemId);
          set({
            selectedItems: newSelection,
            // If deselecting the lastSelectedItem, promote the newest remaining item
            // This prevents lastSelectedItem from pointing to a non-existent item
            lastSelectedItem:
              lastSelectedItem?.id === itemId
                ? newSelection.length > 0
                  ? newSelection[newSelection.length - 1] // Use last item in remaining selection
                  : null
                : lastSelectedItem,
          });
        },

        clearSelection: () => {
          set({
            selectedItems: [],
            lastSelectedItem: null,
          });
        },

        isSelected: (itemId: string) => {
          const { selectedItems } = get();
          return selectedItems.some((s) => s.id === itemId);
        },

        getSelectedClipIds: () => {
          const { selectedItems } = get();
          // Filter selections to include all clip-like types (video/audio/text/shape clips)
          // Excludes track, effect, keyframe, and marker selections
          return selectedItems
            .filter(
              (s) =>
                s.type === "clip" ||
                s.type === "text-clip" ||
                s.type === "shape-clip",
            )
            .map((s) => s.id);
        },

        getSelectedTrackIds: () => {
          const { selectedItems } = get();
          // Filter selections to only track types, excluding all clip and effect selections
          return selectedItems
            .filter((s) => s.type === "track")
            .map((s) => s.id);
        },

        setSnapEnabled: (enabled: boolean) => {
          set((state) => ({
            snapSettings: { ...state.snapSettings, enabled },
          }));
        },

        setSnapToGrid: (enabled: boolean) => {
          set((state) => ({
            snapSettings: { ...state.snapSettings, snapToGrid: enabled },
          }));
        },

        setSnapToClips: (enabled: boolean) => {
          set((state) => ({
            snapSettings: { ...state.snapSettings, snapToClips: enabled },
          }));
        },

        setSnapToPlayhead: (enabled: boolean) => {
          set((state) => ({
            snapSettings: { ...state.snapSettings, snapToPlayhead: enabled },
          }));
        },

        setSnapToMarkers: (enabled: boolean) => {
          set((state) => ({
            snapSettings: { ...state.snapSettings, snapToMarkers: enabled },
          }));
        },

        setGridSize: (size: number) => {
          set((state) => ({
            snapSettings: {
              ...state.snapSettings,
              gridSize: Math.max(0.01, size),
            },
          }));
        },

        setSnapThreshold: (threshold: number) => {
          set((state) => ({
            snapSettings: {
              ...state.snapSettings,
              snapThreshold: Math.max(1, threshold),
            },
          }));
        },

        toggleSnap: () => {
          set((state) => ({
            snapSettings: {
              ...state.snapSettings,
              enabled: !state.snapSettings.enabled,
            },
          }));
        },

        toggleCanvasSnap: () => {
          set((state) => ({
            canvasSnap: {
              ...state.canvasSnap,
              enabled: !state.canvasSnap.enabled,
            },
          }));
        },

        setCanvasSnap: (settings: Partial<CanvasSnapSettings>) => {
          set((state) => ({
            canvasSnap: { ...state.canvasSnap, ...settings },
          }));
        },

        toggleCanvasGuides: () => {
          set((state) => ({
            canvasGuides: {
              ...state.canvasGuides,
              enabled: !state.canvasGuides.enabled,
            },
          }));
        },

        setCanvasGuides: (settings: Partial<CanvasGuideSettings>) => {
          set((state) => ({
            canvasGuides: { ...state.canvasGuides, ...settings },
          }));
        },

        togglePanel: (panelId: PanelId) => {
          set((state) => ({
            // Use spread operator to create new panels object (immutability for Zustand reactivity)
            panels: {
              ...state.panels,
              [panelId]: {
                ...panelState(state.panels, panelId), // Shallow copy existing panel state
                visible: !panelState(state.panels, panelId).visible, // Toggle visibility
              },
            },
          }));
        },

        setPanelVisible: (panelId: PanelId, visible: boolean) => {
          set((state) => ({
            // Create new panels object to trigger subscribers
            panels: {
              ...state.panels,
              [panelId]: {
                ...panelState(state.panels, panelId),
                visible,
              },
            },
          }));
        },

        setPanelWidth: (panelId: PanelId, width: number) => {
          set((state) => ({
            panels: {
              ...state.panels,
              [panelId]: {
                ...panelState(state.panels, panelId),
                // Clamp width between min (200px) and max (800px) for usability
                width: Math.max(200, Math.min(800, width)),
              },
            },
          }));
        },

        setPanelCollapsed: (panelId: PanelId, collapsed: boolean) => {
          set((state) => ({
            panels: {
              ...state.panels,
              [panelId]: {
                ...panelState(state.panels, panelId),
                collapsed,
              },
            },
          }));
        },

        setShortcut: (action: keyof KeyboardShortcuts, shortcut: string) => {
          set((state) => ({
            shortcuts: {
              ...state.shortcuts,
              [action]: shortcut,
            },
          }));
        },

        resetShortcuts: () => {
          set({ shortcuts: DEFAULT_SHORTCUTS });
        },

        setTheme: (theme: "light" | "dark" | "system") => {
          set({ theme });
        },

        setShowWaveforms: (show: boolean) => {
          set({ showWaveforms: show });
        },

        setShowThumbnails: (show: boolean) => {
          set({ showThumbnails: show });
        },

        setShowKeyframes: (show: boolean) => {
          set({ showKeyframes: show });
        },

        setAutoScroll: (enabled: boolean) => {
          set({ autoScroll: enabled });
        },

        openModal: (modalId: string, data?: Record<string, unknown>) => {
          set({
            activeModal: modalId,
            modalData: data || null,
          });
        },

        closeModal: () => {
          set({
            activeModal: null,
            modalData: null,
          });
        },

        showContextMenu: (x: number, y: number, items: ContextMenuItem[]) => {
          set({
            contextMenu: { visible: true, x, y, items },
          });
        },

        hideContextMenu: () => {
          set({ contextMenu: null });
        },

        startDrag: (
          type: "clip" | "media" | "effect" | "keyframe",
          data: Record<string, unknown>,
        ) => {
          // Store drag metadata to enable drop target validation and visual feedback
          // dragType allows components to show appropriate drop zone indicators
          set({
            isDragging: true,
            dragType: type,
            dragData: data, // Arbitrary data passed from drag source to drop target
          });
        },

        endDrag: () => {
          // Clear all drag state to prevent stale data affecting subsequent interactions
          set({
            isDragging: false,
            dragType: null,
            dragData: null,
          });
        },

        setCropMode: (enabled: boolean, clipId?: string) => {
          set({
            cropMode: enabled,
            cropClipId: enabled ? clipId || null : null,
          });
        },

        setMotionPathMode: (enabled: boolean, clipId?: string) => {
          set({
            motionPathMode: enabled,
            motionPathClipId: enabled ? clipId || null : null,
          });
        },

        setMaskDrawMode: (enabled: boolean, clipId?: string) => {
          set({
            maskDrawMode: enabled,
            maskDrawClipId: enabled ? clipId || null : null,
          });
        },

        noteDrawnMask: (maskId: string) => {
          set({ lastDrawnMaskId: maskId });
        },

        setKeyframeEditorOpen: (open: boolean) => {
          set({ keyframeEditorOpen: open });
        },

        toggleKeyframeEditor: () => {
          set((state) => ({ keyframeEditorOpen: !state.keyframeEditorOpen }));
        },

        setHistoryOpen: (open: boolean) => {
          set({ isHistoryOpen: open });
        },

        toggleHistory: () => {
          set((state) => ({ isHistoryOpen: !state.isHistoryOpen }));
        },

        setShowWelcomeScreen: (show: boolean) => {
          set({ showWelcomeScreen: show });
        },

        setSkipWelcomeScreen: (skip: boolean) => {
          set({
            skipWelcomeScreen: skip,
            showWelcomeScreen: skip ? false : get().showWelcomeScreen,
          });
        },
      }),
      {
        name: "openreel-ui-preferences",
        version: 4,
        migrate: (persisted: unknown, version: number) => {
          const state = persisted as Record<string, unknown>;
          if (version === 0) {
            state.snapSettings = DEFAULT_SNAP_SETTINGS;
          }
          // A panel added since the layout was saved has no entry in it, and
          // every `...state.panels[id]` spread would then build a panel with
          // no `visible` flag: the defaults fill it in. v3 dropped the
          // left-rail `mediaLibrary` slot (Merge Fields); v4 drops `schedule`,
          // the right rail the bottom bar's Upcoming list replaced.
          const persistedPanels = {
            ...((state.panels as Record<string, unknown>) ?? {}),
          };
          delete persistedPanels.mediaLibrary;
          delete persistedPanels.schedule;
          state.panels = {
            ...DEFAULT_PANELS,
            ...persistedPanels,
          };
          return state;
        },
        partialize: (state) => ({
          snapSettings: state.snapSettings,
          canvasSnap: state.canvasSnap,
          canvasGuides: state.canvasGuides,
          panels: state.panels,
          shortcuts: state.shortcuts,
          theme: state.theme,
          showWaveforms: state.showWaveforms,
          showThumbnails: state.showThumbnails,
          showKeyframes: state.showKeyframes,
          autoScroll: state.autoScroll,
          skipWelcomeScreen: state.skipWelcomeScreen,
        }),
      },
    ),
  ),
);
