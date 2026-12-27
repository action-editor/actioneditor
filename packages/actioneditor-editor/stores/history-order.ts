/**
 * history-order.ts — Which of the editor's two undo stacks holds the next edit.
 *
 * The editor records edits on two separate stacks. `clipUndoStack` holds edits to
 * things that live in an engine rather than on the timeline — titles, shapes,
 * SVGs, stickers, masks, speed ramps, and the marker and subtitle lists — while
 * `ActionHistory` holds timeline actions. Undo has to revert whichever of the two
 * holds the most recent edit, so both entry kinds carry an epoch-ms timestamp and
 * these predicates compare them.
 *
 * Draining one stack before the other, as the store used to, reverts edits out of
 * order: add a title, move a video clip, press Ctrl+Z, and the title disappeared
 * while the move stayed on screen.
 *
 * Kept apart from the store so this stays pure and directly testable — the store
 * itself only runs in a browser.
 */

/** The only field either stack's entries need to be ordered against each other. */
export interface Stamped {
  readonly timestamp: number;
}

/**
 * Whether undo should take the clip stack's top entry rather than the action
 * stack's. Pass the top of each stack, or null/undefined for an empty one.
 *
 * Ties go to the clip stack, and {@link shouldRedoClipEntry} mirrors that, so a
 * same-millisecond pair redoes in the reverse of the order it was undone in.
 */
export function shouldUndoClipEntry(
  clipTop: Stamped | null | undefined,
  actionTop: Stamped | null | undefined,
): boolean {
  if (!clipTop) return false;
  if (!actionTop) return true;
  return clipTop.timestamp >= actionTop.timestamp;
}

/**
 * Whether redo should take the clip stack's top entry. The mirror of
 * {@link shouldUndoClipEntry}: undo walks backwards from the newest edit, so redo
 * walks forwards from the oldest undone one.
 */
export function shouldRedoClipEntry(
  clipTop: Stamped | null | undefined,
  actionTop: Stamped | null | undefined,
): boolean {
  if (!clipTop) return false;
  if (!actionTop) return true;
  return clipTop.timestamp < actionTop.timestamp;
}

/**
 * Whether the next redo is the track half of a clip whose undo also took its
 * emptied track. Undo reverts that pair in one go, flagging the clip's entry, so
 * one redo has to put both back. The track's action is the older of the two and
 * goes first, which is why the stack choice alone stops after an empty track.
 */
export function redoPairsTrackWithClip(
  clipTop:
    | (Stamped & { action?: string; hadEmptyTrackUndo?: boolean; trackType?: string })
    | null
    | undefined,
  actionTop:
    | (Stamped & { action: { type: string; params?: unknown } })
    | null
    | undefined,
): boolean {
  if (!clipTop || !actionTop) return false;
  if (clipTop.action !== "create" || !clipTop.hadEmptyTrackUndo || !clipTop.trackType) return false;
  if (shouldRedoClipEntry(clipTop, actionTop) || actionTop.action.type !== "track/add") return false;
  return (actionTop.action.params as { trackType?: string } | undefined)?.trackType === clipTop.trackType;
}

/**
 * When the most recent still-applied edit happened, or null if there is nothing
 * left to undo. This is the edit the next undo reverts.
 */
export function newestAppliedTimestamp(
  clipTop: Stamped | null | undefined,
  actionTop: Stamped | null | undefined,
): number | null {
  if (!clipTop && !actionTop) return null;
  return Math.max(clipTop?.timestamp ?? -Infinity, actionTop?.timestamp ?? -Infinity);
}

/**
 * When the next redoable edit originally happened, or null if there is nothing to
 * redo. Redo walks forwards, so this is the *oldest* undone edit.
 */
export function nextRedoableTimestamp(
  clipTop: Stamped | null | undefined,
  actionTop: Stamped | null | undefined,
): number | null {
  if (!clipTop && !actionTop) return null;
  return Math.min(clipTop?.timestamp ?? Infinity, actionTop?.timestamp ?? Infinity);
}

/**
 * A human label for a clip history entry.
 *
 * Timeline actions get theirs from `ActionHistory`; clip entries had no equivalent
 * and were labelled inside the History panel, out of reach of anything else that
 * needs to describe an edit — the MCP's history listing, for one.
 */
export function describeClipHistoryEntry(
  type: string,
  action?: "create" | "delete" | "property-change",
): string {
  if (action === "property-change") {
    switch (type) {
      case "text":
        return "Edit text properties";
      case "shape":
        return "Edit shape properties";
      case "svg":
        return "Edit SVG transform";
      case "sticker":
        return "Edit sticker transform";
      case "lottie":
        return "Edit Lottie clip";
      case "plugin":
        return "Edit clip settings";
      case "timeline":
        return "Edit clip transform";
      case "subtitle":
        return "Edit caption style";
      case "mask":
        return "Edit mask";
      case "speed":
        return "Retime clip";
      case "motion":
        return "Edit motion";
      case "markers":
        return "Edit markers";
      case "subtitles":
        return "Edit captions";
      case "engine:particles":
        return "Edit particle effects";
      case "engine:sceneClips":
        return "Edit 3D scene";
      case "engine:object3dClips":
        return "Edit 3D object";
      case "engine:backgroundRemoval":
        return "Edit background removal";
      case "engine:adjustmentLayers":
        return "Edit adjustment layers";
      case "engine:nestedSequences":
        return "Edit compound clip";
      case "engine:motionTracking":
        return "Edit motion tracking";
      case "engine:photoProjects":
        return "Edit photo layers";
      default:
        return "Edit properties";
    }
  }
  const verb = action === "delete" ? "Delete" : "Create";
  switch (type) {
    case "text":
      return `${verb} text clip`;
    case "shape":
      return `${verb} shape`;
    case "svg":
      return action === "delete" ? "Delete SVG" : "Import SVG";
    case "sticker":
      return action === "delete" ? "Remove sticker" : "Add sticker";
    case "lottie":
      return action === "delete" ? "Remove Lottie" : "Add Lottie";
    case "plugin":
      return action === "delete" ? "Remove clip" : "Add clip";
    case "subtitle":
      return action === "delete" ? "Delete caption" : "Add caption";
    case "timeline":
      return `${verb} timeline clip`;
    default:
      return `${verb} clip`;
  }
}

/** One edit in the merged view of both stacks. */
export interface HistoryTimelineEntry {
  /** Position in the merged chronology. What "jump to here" takes. */
  index: number;
  timestamp: number;
  description: string;
  /** Which stack recorded it — engine-owned clip edit, or timeline action. */
  source: "clip" | "action" | "lineage";
  /** The clip entry type or the action type, for icons and filtering. */
  kind: string;
  /** Set when the edit belongs to a group that undoes and redoes as one step. */
  groupId?: string;
  /**
   * The label the group was opened with, when it had one. Groups formed
   * automatically from rapid identical actions have none and keep the action's own
   * description.
   */
  groupLabel?: string;
  parentTemplateId?: string;
  mergeKey?: string;
  mergeFrom?: string;
  mergeValue?: string;
  /** False for an edit that has been undone and is waiting to be redone. */
  applied: boolean;
  /**
   * The newest applied edit: the one the next undo reverts, and the marker for
   * "you are here".
   */
  isCurrent: boolean;
}

export interface HistoryTimelineInput {
  timestamp: number;
  description: string;
  kind: string;
  groupId?: string;
  groupLabel?: string;
}

/**
 * Merge both stacks into the single chronology the UI and the MCP report.
 *
 * Applied and undone edits are both included, in the order the user made them, so
 * "jump to index 3" means the same thing to a person reading the panel and to an
 * agent reading the tool output. Index order is the order undo walks, tie-break
 * included — see {@link shouldUndoClipEntry}.
 *
 * Every list must be oldest-first. A redo stack is naturally newest-first (it is
 * ordered by when each edit was undone), so callers reverse it; without that, a
 * same-millisecond pair is listed backwards and no timestamp comparison can tell.
 */
export function mergeHistoryTimeline(stacks: {
  clipApplied: readonly HistoryTimelineInput[];
  clipUndone: readonly HistoryTimelineInput[];
  actionApplied: readonly HistoryTimelineInput[];
  actionUndone: readonly HistoryTimelineInput[];
}): HistoryTimelineEntry[] {
  const rows = [
    ...stacks.actionApplied.map((e) => ({ ...e, source: "action" as const, applied: true })),
    ...stacks.actionUndone.map((e) => ({ ...e, source: "action" as const, applied: false })),
    ...stacks.clipApplied.map((e) => ({ ...e, source: "clip" as const, applied: true })),
    ...stacks.clipUndone.map((e) => ({ ...e, source: "clip" as const, applied: false })),
  ];

  // Stable, which the same-millisecond cases rely on: two edits from the SAME
  // stack keep the order they were handed over in, and each caller hands its
  // stacks over oldest-first. A create and the property edit that positioned the
  // new clip land in one millisecond, and returning 0 for them is only correct
  // because that input order is their true chronology.
  rows.sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    // Same millisecond, different stacks: undo takes the clip edit first, so the
    // clip edit is the later position. Ordering them the other way would make the
    // index order disagree with the order undo actually unwinds.
    if (a.source !== b.source) return a.source === "clip" ? 1 : -1;
    return 0;
  });

  let currentIndex = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].applied) currentIndex = i;
  }

  return rows.map((row, index) => ({
    ...row,
    index,
    isCurrent: index === currentIndex,
  }));
}

/**
 * How to get from where the history is now to the position where every edit up to
 * and including `targetTimestamp` is applied and everything after it is not.
 *
 * Returned as a target rather than a step count because each step has to go
 * through the store's undo/redo — they are the only things that know how to apply
 * an inverse action or restore an engine snapshot.
 */
export function directionToTimestamp(
  targetTimestamp: number,
  newestApplied: number | null,
  nextRedoable: number | null,
): "undo" | "redo" | "done" {
  if (newestApplied !== null && newestApplied > targetTimestamp) return "undo";
  if (nextRedoable !== null && nextRedoable <= targetTimestamp) return "redo";
  return "done";
}
