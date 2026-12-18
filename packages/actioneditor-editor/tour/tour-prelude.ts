import { requestRailSection } from "@/lib/rail/sections";
import { EXPORT_DIALOG_EVENT } from "../editor/export-request";
import { useProjectStore } from "../stores/project-store";
import { useUIStore } from "../stores/ui-store";

/** Click a `data-tour` anchor if it is present. */
export function clickAnchor(anchor: string) {
  (document.querySelector(`[data-tour='${anchor}']`) as HTMLElement | null)?.click();
}

/** True when no pipeline detail drawer is open. */
export function drawerMissing(): boolean {
  return !document.querySelector("[data-tour='pipeline-drawer']");
}

/**
 * True when this page has no pipelines to show at all. Steps that open the
 * drawer themselves skip on this, not on {@link drawerMissing}: `skipIf` is
 * read before `onEnter`, so they would never be shown.
 */
export function noPipelines(): boolean {
  return drawerMissing() && !document.querySelector("[data-tour='pipeline-sidebar']");
}

/** True for someone using the editor without an account: no keys, sets, objects or posting. */
export function isGuest(): boolean {
  return useUIStore.getState().sessionMode === "guest";
}

/** Unfold the rail's Pipelines section: a folded one shows only its name. */
export function openPipelinesSection() {
  requestRailSection("pipelines");
}

/** The wait a step started; the next step's wait replaces it. */
let waiting: ReturnType<typeof setTimeout> | undefined;

/** Run `act` once `selector` is on the page, looking for up to two seconds. */
function whenPresent(selector: string, act: (el: HTMLElement) => void) {
  clearTimeout(waiting);
  let tries = 0;
  const look = () => {
    const el = document.querySelector(selector) as HTMLElement | null;
    if (el) act(el);
    else if (++tries < 40) waiting = setTimeout(look, 50);
  };
  waiting = setTimeout(look, 0);
}

/**
 * Open a pipeline workspace (first badge, or Create) then optionally a drawer tab.
 * Badge click-again deselects — only click a badge when the drawer is closed.
 */
export function ensurePipelineOpen(tab?: string) {
  // The Pipelines section may be folded; its squares are only in the page when open.
  openPipelinesSection();
  if (drawerMissing()) {
    const badge = document.querySelector(
      "[data-tour='pipeline-badge']",
    ) as HTMLElement | null;
    if (badge) badge.click();
    // Still loading is not "none": making one here would add a stray pipeline.
    else if (document.querySelector("#rail-section-pipelines .animate-spin")) {
      whenPresent("[data-tour='pipeline-badge']", () => ensurePipelineOpen(tab));
      return;
    } else clickAnchor("new-pipeline-btn");
  }
  if (tab) whenPresent(`[data-tour='pipeline-tab-${tab}']`, (el) => el.click());
}

/** Open the Publish tab with one of its folding parts open; only the open part is in the page. */
export function ensurePublishPanel(panel: "settings" | "ai" | "review") {
  ensurePipelineOpen("publish");
  whenPresent(`[data-tour='publish-panel-${panel}']`, (el) => {
    clickAnchor("pipeline-tab-publish");
    if (el.getAttribute("aria-expanded") !== "true") el.click();
  });
}

/**
 * Select something on the timeline so the Inspector shows the sections a step
 * points at. Keeps the person's own selection; with an empty timeline nothing
 * is selected and the step points at the whole Inspector.
 */
export function ensureClipSelected(prefer: "any" | "text" | "caption" = "any") {
  const ui = useUIStore.getState();
  // Not setPanelVisible: a narrow window keeps the Inspector in a drawer only this opens.
  ui.focusInspector();
  const selected = ui.selectedItems.map((s) => s.type);
  const { project, getAllTextClips } = useProjectStore.getState();
  if (prefer === "caption") {
    const caption = project.timeline.subtitles[0];
    if (caption && !selected.includes("subtitle")) ui.select({ type: "subtitle", id: caption.id });
    return;
  }
  const text = getAllTextClips()[0];
  if (prefer === "text" && text) {
    if (!selected.includes("text-clip")) ui.select({ type: "text-clip", id: text.id, trackId: text.trackId });
    return;
  }
  if (selected.some((type) => type === "clip" || type === "text-clip" || type === "shape-clip")) return;
  for (const track of project.timeline.tracks) {
    const clip = track.clips[0];
    if (clip) {
      ui.select({ type: "clip", id: clip.id, trackId: track.id });
      return;
    }
  }
  if (text) ui.select({ type: "text-clip", id: text.id, trackId: text.trackId });
}

/** Open or close a menu made with a Radix trigger: it answers a pointer press, not `click()`. */
function setMenuOpen(trigger: string, open: boolean) {
  const el = document.querySelector(`[data-tour='${trigger}']`);
  if (!el || (el.getAttribute("data-state") === "open") === open) return;
  el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
}

/** Open the Add Track menu, so its rows can be pointed at. */
export function openAddTrackMenu() {
  setMenuOpen("add-track", true);
}

/** Close the Add Track menu. */
export function closeAddTrackMenu() {
  setMenuOpen("add-track", false);
}

/** Open the export window on its Video tab. */
export function openExportWindow() {
  window.dispatchEvent(new CustomEvent(EXPORT_DIALOG_EVENT, { detail: { open: true } }));
}

/** Close the export window. */
export function closeExportWindow() {
  window.dispatchEvent(new CustomEvent(EXPORT_DIALOG_EVENT, { detail: { open: false } }));
}

const TOOLBAR_PANEL_CLOSES = [
  "api-keys-close",
  "social-close",
  "campaigns-close",
  "generate-hub-close",
  "generate-image-close",
  "generate-video-close",
  "voices-close",
] as const;

function panelVisible(tour: string): boolean {
  const el = document.querySelector(`[data-tour='${tour}']`) as HTMLElement | null;
  if (!el) return false;
  return el.getClientRects().length > 0;
}

/** Close any toolbar dialog the welcome tour may have opened. */
export function closeToolbarPanels() {
  for (const id of TOOLBAR_PANEL_CLOSES) clickAnchor(id);
}

/**
 * Open a toolbar panel. Clicks the desktop button, or the hamburger then the
 * matching menu row. Closes a different toolbar dialog first so they don't stack.
 */
export function ensureToolbarPanelOpen(toolbarTour: string, panelTour: string) {
  if (document.querySelector(`[data-tour='${panelTour}']`)) return;
  closeToolbarPanels();
  if (document.querySelector(`[data-tour='${toolbarTour}']`)) {
    clickAnchor(toolbarTour);
    return;
  }
  clickAnchor("toolbar-menu");
  requestAnimationFrame(() => clickAnchor(toolbarTour));
}

/** Open API Keys & MCP Access on a tab: the window reopens on the last one used. */
function ensureAccessTab(tab: "keys" | "devices", panelTour: string) {
  if (panelVisible(panelTour)) return;
  closeToolbarPanels();
  if (!document.querySelector("[data-tour='toolbar-api-keys']")) {
    clickAnchor("toolbar-menu");
  }
  clickAnchor("toolbar-api-keys");
  whenPresent(`[data-tour='access-tab-${tab}']`, (el) => el.click());
}

/** Open API Keys & MCP Access on its keys tab. */
export function ensureApiKeysOpen() {
  ensureAccessTab("keys", "api-keys-panel");
}

/** Open Generate, then the tab whose panel should be on screen. */
export function ensureGenerateTab(
  tab: "image" | "video" | "voice",
  panelTour: string,
) {
  if (panelVisible(panelTour)) return;
  closeToolbarPanels();
  if (!document.querySelector("[data-tour='toolbar-generate']")) {
    clickAnchor("toolbar-menu");
  }
  clickAnchor("toolbar-generate");
  requestAnimationFrame(() => clickAnchor(`generate-tab-${tab}`));
}

/** Open Monetization, then one of its tabs. */
export function ensureMonetizationTab(tab: "clipping" | "affiliate" | "products", panelTour: string) {
  if (panelVisible(panelTour)) return;
  closeToolbarPanels();
  if (!document.querySelector("[data-tour='toolbar-campaigns']")) {
    clickAnchor("toolbar-menu");
  }
  clickAnchor("toolbar-campaigns");
  requestAnimationFrame(() => clickAnchor(`monetization-tab-${tab}`));
}

/** Open API Keys & MCP Access, then the Devices tab. */
export function ensureDevicesTab() {
  ensureAccessTab("devices", "devices-panel");
}

/** The eye button of a video or audio file on the Sources tab: the files that can be transcribed. */
export const SPEECH_FILE_PREVIEW =
  "[data-tour='source-file-preview-btn'][data-preview-kind='video'], [data-tour='source-file-preview-btn'][data-preview-kind='audio']";

/** Open the preview of the first video or audio file on the pipeline's Sources tab, if no preview is open. */
export function ensureSourcePreviewOpen() {
  if (sourcePreviewOpen()) return;
  const openFirst = () => {
    if (sourcePreviewOpen()) return true;
    const eye = document.querySelector(SPEECH_FILE_PREVIEW) as HTMLElement | null;
    eye?.click();
    return !!eye;
  };
  if (openFirst()) return;
  ensurePipelineOpen("sources");
  // The tab renders after the click; give it a moment before looking for a file.
  setTimeout(openFirst, 150);
}

/**
 * Open the preview on its words or on what the video shows. Side by side in a
 * wide window; in a narrow one they take turns, so the step's half is opened.
 */
export function ensurePreviewPane(pane: "transcript" | "vision") {
  const show = () => whenPresent(`[data-tour='preview-pane-${pane}']`, (el) => el.click());
  if (sourcePreviewOpen()) {
    show();
    return;
  }
  ensureSourcePreviewOpen();
  // Not at once: there is one wait at a time, and opening the Sources tab is using it.
  setTimeout(() => {
    if (sourcePreviewOpen()) show();
  }, 600);
}

/** Whether a source file preview is open. */
export function sourcePreviewOpen(): boolean {
  return !!document.querySelector("[data-tour='source-file-preview']");
}

/** Whether the pipeline has a video or audio file to preview, or one is already open. */
export function hasSpeechFile(): boolean {
  return sourcePreviewOpen() || !!document.querySelector(SPEECH_FILE_PREVIEW);
}

/** Close the source file preview, if one is open. */
export function closeSourcePreview() {
  clickAnchor("source-file-preview-close");
}

/** Close the pipeline panel, if one is open. */
export function closePipelineDrawer() {
  clickAnchor("pipeline-drawer-close");
}
