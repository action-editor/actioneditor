import type { Action } from "../types/actions";

export interface HistoryEntry {
  readonly action: Action;
  readonly inverseAction: Action | null;
  readonly timestamp: number;
  readonly description: string;
  readonly groupId?: string;
}

export interface ActionGroup {
  id: string;
  description: string;
  actions: HistoryEntry[];
  timestamp: number;
}

export interface HistorySnapshot {
  id: string;
  name: string;
  /**
   * When the snapshot was taken. Restoring one means "put the project back to how
   * it looked at this moment", which is decided by timestamp rather than by
   * `stackIndex` because the editor records edits on two stacks and a position in
   * this one alone does not describe a point in time.
   */
  timestamp: number;
  /** Position in this stack when taken; used to prune unreachable snapshots. */
  stackIndex: number;
}

const ACTION_DESCRIPTIONS: Record<
  string,
  (params: Record<string, unknown>) => string
> = {
  "clip/add": () => "Add clip",
  "clip/remove": () => "Delete clip",
  "clip/move": () => "Move clip",
  "clip/trim": () => "Trim clip",
  "clip/split": () => "Split clip",
  "clip/rippleDelete": () => "Ripple delete",
  "clip/setTrackContents": () => "Ripple delete range",
  "clip/duplicate": () => "Duplicate clip",
  "track/add": (params) => `Add ${params.trackType} track`,
  "track/remove": () => "Remove track",
  "track/rename": (params) => `Rename track to "${params.name}"`,
  "track/setVolume": () => "Adjust track volume",
  "track/setPan": () => "Adjust track pan",
  "effect/add": (params) => `Add ${params.effectType} effect`,
  "effect/remove": () => "Remove effect",
  "effect/restore": () => "Restore effect",
  "effect/update": () => "Update effect",
  "effect/setEnabled": (params) =>
    params.enabled ? "Enable effect" : "Disable effect",
  "effect/reorder": () => "Reorder effects",
  "transform/update": () => "Transform clip",
  "keyframe/add": (params) => `Add ${params.property} keyframe`,
  "keyframe/remove": () => "Remove keyframe",
  "keyframe/setAll": (params) =>
    Array.isArray(params.keyframes) && params.keyframes.length === 0
      ? "Clear animation"
      : "Edit animation",
  "transition/add": (params) => `Add ${params.transitionType} transition`,
  "transition/remove": () => "Remove transition",
  "audio/setVolume": () => "Adjust volume",
  "audio/setFade": () => "Adjust fade",
  "subtitle/add": () => "Add subtitle",
  "subtitle/remove": () => "Remove subtitle",
  "project/rename": () => "Rename project",
  "project/updateSettings": () => "Update settings",
  "media/import": () => "Import media",
  "media/delete": () => "Delete media",
};

function getActionDescription(action: Action): string {
  const descFn = ACTION_DESCRIPTIONS[action.type];
  if (descFn) {
    return descFn(action.params as Record<string, unknown>);
  }
  const parts = action.type.split("/");
  return `${parts[0]}: ${parts[1] || "action"}`;
}

/** Marks group ids formed by the rapid-edit window rather than by beginGroup. */
const AUTO_GROUP_PREFIX = "auto-";

let newestTime = 0;

/**
 * The time of an undo step. The editor keeps its steps on two stacks and goes back
 * by time, so every step is later than the one before it, also within the same
 * millisecond: with equal times, a clip that was slowed down and then cut in one go
 * was put back slow.
 */
export function historyTime(): number {
  newestTime = Math.max(Date.now(), newestTime + 0.001);
  return newestTime;
}

/**
 * Steps of a saved project keep the time of the computer that made them. Where its
 * clock was ahead of this one's, a new step would be the older one, and undo would
 * take back a saved step first. From here on every step is later than `time`.
 */
export function historyTimeAfter(time: number): void {
  if (time > newestTime) newestTime = time;
}

export class ActionHistory {
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private maxHistorySize: number;
  private currentGroupId: string | null = null;
  /** Open groups, outermost first; see {@link ActionHistory.beginGroup}. */
  private groupStack: string[] = [];
  private groupSeq = 0;
  private snapshots: HistorySnapshot[] = [];
  private groupDescriptions: Map<string, string> = new Map();
  private listeners: Set<() => void> = new Set();
  private pushListeners: Set<() => void> = new Set();
  /** Runs as the outermost group closes; see {@link ActionHistory.onGroupClose}. */
  private groupCloseListeners: Set<() => void> = new Set();
  private lastActionTime: number = 0;
  private autoGroupWindow: number = 100;

  constructor(maxHistorySize: number = 1000) {
    this.maxHistorySize = maxHistorySize;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Listen for newly recorded actions only.
   *
   * {@link subscribe} also fires on undo and redo, so it cannot tell "the user
   * edited something" from "the user is walking the history". Callers that keep a
   * second history stack in step with this one need that distinction.
   */
  subscribeToPush(listener: () => void): () => void {
    this.pushListeners.add(listener);
    return () => this.pushListeners.delete(listener);
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener());
  }

  push(action: Action, inverseAction: Action | null = null): void {
    const now = Date.now();
    const timeSinceLastAction = now - this.lastActionTime;
    this.lastActionTime = now;

    const shouldAutoGroup =
      timeSinceLastAction < this.autoGroupWindow &&
      this.undoStack.length > 0 &&
      this.undoStack[this.undoStack.length - 1].action.type === action.type;

    let groupId = this.currentGroupId;
    if (shouldAutoGroup && !groupId) {
      const lastEntry = this.undoStack[this.undoStack.length - 1];
      if (lastEntry.groupId?.startsWith(AUTO_GROUP_PREFIX)) {
        // Join the run already in progress. Minting a fresh id on every push
        // instead chained the entries into overlapping pairs — the third push
        // stamped itself with a new id and left the second on the old one — so
        // dropping N files took N-1 undos to reverse instead of one.
        groupId = lastEntry.groupId;
      } else if (!lastEntry.groupId) {
        groupId = `${AUTO_GROUP_PREFIX}${now}`;
        this.undoStack[this.undoStack.length - 1] = { ...lastEntry, groupId };
      }
      // An entry carrying a non-auto id belongs to an explicit group that has
      // since been closed; a later rapid edit must not reopen it.
    }

    const entry: HistoryEntry = {
      action,
      inverseAction,
      timestamp: historyTime(),
      description: getActionDescription(action),
      groupId: groupId || undefined,
    };

    this.undoStack.push(entry);
    this.redoStack = [];

    this.snapshots = this.snapshots.filter(
      (s) => s.stackIndex <= this.undoStack.length,
    );

    if (this.undoStack.length > this.maxHistorySize) {
      this.undoStack.shift();
      this.snapshots = this.snapshots
        .map((s) => ({ ...s, stackIndex: s.stackIndex - 1 }))
        .filter((s) => s.stackIndex >= 0);
    }

    this.notify();
    this.pushListeners.forEach((listener) => listener());
  }

  /**
   * Discard the redo stack without touching the undo stack.
   *
   * For keeping a second, parallel history stack in step: an edit recorded there
   * invalidates the redo future here just as much as one recorded here does.
   */
  clearRedo(): void {
    if (this.redoStack.length === 0) return;
    this.redoStack = [];
    this.notify();
  }

  /**
   * Start a group: every action pushed until {@link endGroup} undoes and redoes as
   * one step.
   *
   * The description used to be accepted and dropped, so a group of twenty
   * keyframe writes showed up in the history as twenty rows labelled from the
   * first action, with no sign of what the user actually did.
   *
   * `into`: a group that has ended, which this one goes on with. "Replace the
   * music" was two steps, and after one undo both songs played.
   */
  beginGroup(description?: string, into?: string): string {
    // Groups nest, and a nested one collapses into the outermost.
    //
    // Batch operations are built out of other batch operations — adding a
    // voiceover clears the existing captions, an AI turn cuts silence — and with a
    // single `currentGroupId` the inner `endGroup` closed the outer group too,
    // splitting one gesture into pieces at whatever point the inner batch ended.
    // The outermost group is the user's actual gesture, so it wins, including its
    // description.
    // The counter keeps two groups opened in the same millisecond apart.
    const id = this.groupStack[0] ?? into ?? `group-${Date.now()}-${++this.groupSeq}`;
    if (description && !this.groupDescriptions.has(id)) {
      this.groupDescriptions.set(id, description);
    }
    this.groupStack.push(id);
    this.currentGroupId = id;
    return id;
  }

  /**
   * The label a group was opened with, if any. Auto-formed groups (rapid identical
   * actions) have none, and fall back to the action's own description.
   */
  getGroupDescription(groupId: string): string | undefined {
    return this.groupDescriptions.get(groupId);
  }

  /**
   * The group a push would land in right now, or null outside any group. Edits
   * recorded on the editor's other stack read it so they can join the gesture.
   */
  getCurrentGroupId(): string | null {
    return this.currentGroupId;
  }

  endGroup(): void {
    // Edits recorded elsewhere with a debounce (the editor's clip snapshots
    // land 600 ms after the mutation) would otherwise commit after the group
    // has closed and sit on their stack ungrouped, so one undo of a graphic
    // insert removed the last shape and left the rest. The listeners flush
    // them while the group is still open, so they join it.
    if (this.groupStack.length === 1) {
      for (const listener of this.groupCloseListeners) listener();
    }
    this.groupStack.pop();
    this.currentGroupId = this.groupStack[this.groupStack.length - 1] ?? null;
    this.notify();
  }

  /**
   * What comes next is a step of its own, however soon it comes. Quick actions of
   * one kind are taken for one gesture, such as dropping several files; the calls
   * of an AI's tools come as quickly, and each of them is a gesture.
   */
  startNewStep(): void {
    this.lastActionTime = 0;
  }

  /**
   * Called just before the outermost open group closes, with the group still
   * current, so pending edits can be committed into it.
   */
  onGroupClose(listener: () => void): () => void {
    this.groupCloseListeners.add(listener);
    return () => this.groupCloseListeners.delete(listener);
  }

  setAutoGroupWindow(ms: number): void {
    this.autoGroupWindow = ms;
  }

  getAutoGroupWindow(): number {
    return this.autoGroupWindow;
  }

  undo(): Action | null {
    const entry = this.undoStack.pop();
    if (entry) {
      this.redoStack.push(entry);
      this.notify();
      return entry.inverseAction;
    }
    return null;
  }

  /**
   * The newest entry and the rest of its group, newest first.
   *
   * The editor records the other half of a group on a stack of its own. `after` is
   * the time of that stack's next entry in the same group: what is older waits for
   * it. Undone all at once, an added effect came back with the clip's speed, whose
   * snapshot was taken after it.
   */
  undoGroup(after = Number.NEGATIVE_INFINITY): Action[] {
    if (this.undoStack.length === 0) return [];

    const lastEntry = this.undoStack[this.undoStack.length - 1];
    const groupId = lastEntry.groupId;

    if (!groupId) {
      const action = this.undo();
      return action ? [action] : [];
    }

    const inverseActions: Action[] = [];
    do {
      const action = this.undo();
      if (action) inverseActions.push(action);
    } while (
      this.peekUndo()?.groupId === groupId &&
      (this.peekUndo()?.timestamp ?? 0) > after
    );
    return inverseActions;
  }

  redo(): Action | null {
    const entry = this.redoStack.pop();
    if (entry) {
      this.undoStack.push(entry);
      this.notify();
      return entry.action;
    }
    return null;
  }

  /** {@link undoGroup} the other way: what is newer than `before` waits for the other stack. */
  redoGroup(before = Number.POSITIVE_INFINITY): Action[] {
    if (this.redoStack.length === 0) return [];

    const nextEntry = this.redoStack[this.redoStack.length - 1];
    const groupId = nextEntry.groupId;

    if (!groupId) {
      const action = this.redo();
      return action ? [action] : [];
    }

    const actions: Action[] = [];
    do {
      const action = this.redo();
      if (action) actions.push(action);
    } while (
      this.peekRedo()?.groupId === groupId &&
      (this.peekRedo()?.timestamp ?? 0) <= before
    );
    return actions;
  }

  createSnapshot(name: string): HistorySnapshot {
    const snapshot: HistorySnapshot = {
      id: `snapshot-${Date.now()}`,
      name,
      timestamp: historyTime(),
      stackIndex: this.undoStack.length,
    };
    this.snapshots.push(snapshot);
    this.notify();
    return snapshot;
  }

  getSnapshots(): HistorySnapshot[] {
    return [...this.snapshots];
  }

  getSnapshot(id: string): HistorySnapshot | null {
    return this.snapshots.find((s) => s.id === id) ?? null;
  }

  deleteSnapshot(id: string): boolean {
    const index = this.snapshots.findIndex((s) => s.id === id);
    if (index !== -1) {
      this.snapshots.splice(index, 1);
      this.notify();
      return true;
    }
    return false;
  }

  getDisplayHistory(): Array<{ entry: HistoryEntry; isCurrent: boolean }> {
    return this.collapseGroups(this.undoStack).map(({ entry, index }) => ({
      entry,
      isCurrent: index === this.undoStack.length - 1,
    }));
  }

  /** {@link getDisplayHistory} for the redo side: edits undone but not yet lost. */
  getDisplayRedoHistory(): HistoryEntry[] {
    return this.collapseGroups(this.redoStack).map(({ entry }) => entry);
  }

  /**
   * One row per group rather than per action, oldest first, labelled with the
   * group's own description when it has one.
   *
   * A group's row is timestamped with its newest member. A group undoes and redoes
   * as one step, so its position in a merged history is the whole span, and the
   * newest member is where that span ends — which is also what {@link peekUndo}
   * reports, so the row and the undo position agree.
   */
  private collapseGroups(
    stack: readonly HistoryEntry[],
  ): Array<{ entry: HistoryEntry; index: number }> {
    const result: Array<{ entry: HistoryEntry; index: number }> = [];
    const seen = new Set<string>();
    const newestInGroup = new Map<string, number>();
    for (const entry of stack) {
      if (!entry.groupId) continue;
      const known = newestInGroup.get(entry.groupId);
      if (known === undefined || entry.timestamp > known) {
        newestInGroup.set(entry.groupId, entry.timestamp);
      }
    }

    for (let i = stack.length - 1; i >= 0; i--) {
      const entry = stack[i];
      if (!entry.groupId) {
        result.push({ entry, index: i });
        continue;
      }
      if (seen.has(entry.groupId)) continue;
      seen.add(entry.groupId);
      const label = this.groupDescriptions.get(entry.groupId);
      const timestamp = newestInGroup.get(entry.groupId) ?? entry.timestamp;
      result.push({
        entry:
          label || timestamp !== entry.timestamp
            ? { ...entry, description: label ?? entry.description, timestamp }
            : entry,
        index: i,
      });
    }
    return result.reverse();
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  getHistory(): Action[] {
    return this.undoStack.map((entry) => entry.action);
  }

  getHistoryEntries(): HistoryEntry[] {
    return [...this.undoStack];
  }

  getRedoEntries(): HistoryEntry[] {
    return [...this.redoStack];
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.snapshots = [];
    this.groupDescriptions.clear();
    this.groupStack = [];
    this.currentGroupId = null;
    this.notify();
  }

  getUndoStackSize(): number {
    return this.undoStack.length;
  }

  getRedoStackSize(): number {
    return this.redoStack.length;
  }

  peekUndo(): HistoryEntry | null {
    return this.undoStack.length > 0
      ? this.undoStack[this.undoStack.length - 1]
      : null;
  }

  peekRedo(): HistoryEntry | null {
    return this.redoStack.length > 0
      ? this.redoStack[this.redoStack.length - 1]
      : null;
  }

  getMaxHistorySize(): number {
    return this.maxHistorySize;
  }

  setMaxHistorySize(size: number): void {
    this.maxHistorySize = size;
    // Trim if necessary
    while (this.undoStack.length > this.maxHistorySize) {
      this.undoStack.shift();
      this.snapshots = this.snapshots
        .map((s) => ({ ...s, stackIndex: s.stackIndex - 1 }))
        .filter((s) => s.stackIndex >= 0);
    }
  }
}
