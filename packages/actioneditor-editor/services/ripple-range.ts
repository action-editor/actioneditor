/**
 * Ripple delete across every track, as the editor and the MCP both run it.
 *
 * The store action (`rippleDeleteRange`) changes the project. This wraps it with
 * the two things that live in other stores: the playhead follows the footage it
 * was on (or lands on the cut when it was inside the removed stretch), and the
 * selection is cleared, since the clips it named may be gone or cut.
 */

import { sceneEngine } from "@actioneditor/core";
import { libraryTextText } from "@/lib/i18n/page-text";
import { useEngineStore } from "../stores/engine-store";
import { type RippleRangeResult, useProjectStore } from "../stores/project-store";
import { useTimelineStore } from "../stores/timeline-store";
import { useUIStore } from "../stores/ui-store";

export async function rippleDeleteRangeAndFollow(
  start: number,
  end: number,
  options?: { trackIds?: string[] },
): Promise<RippleRangeResult> {
  const result = await useProjectStore
    .getState()
    .rippleDeleteRange(start, end, options);
  if (!result.success) return result;

  const timeline = useTimelineStore.getState();
  const playhead = timeline.playheadPosition;
  if (playhead > result.start) {
    timeline.setPlayheadPosition(
      playhead >= result.end
        ? Math.round((playhead - result.delta) * 1e6) / 1e6
        : result.start,
    );
  }
  useUIStore.getState().clearSelection();
  return result;
}

/** Where a clip of any kind sits on the timeline, or null when no clip has that id. */
export function clipTimeSpan(clipId: string): { start: number; end: number } | null {
  const s = useProjectStore.getState();
  let clip: { startTime: number; duration: number } | undefined =
    s.project.timeline.tracks.flatMap((t) => t.clips).find((c) => c.id === clipId) ??
    s.getTextClip(clipId) ??
    s.getShapeClip(clipId) ??
    s.getSVGClip(clipId) ??
    s.getStickerClip(clipId);
  if (!clip) {
    try {
      clip =
        useEngineStore.getState().getGraphicsEngine()?.getLottieClip(clipId) ??
        useEngineStore.getState().getGraphicsEngine()?.getPluginClip(clipId) ??
        sceneEngine.getSceneClip(clipId) ??
        sceneEngine.getObjectClip(clipId);
    } catch {
      // Engines not up: no such clip to take the time of.
    }
  }
  if (!clip) return null;
  return { start: clip.startTime, end: clip.startTime + clip.duration };
}

/**
 * Remove the time each of these clips covers from every track, as one undo
 * step. Spans are merged where they touch and taken earliest first, each moved
 * left by what the ones before it removed. Earliest first is what keeps a
 * refusal whole: a locked track that is in the way of a later span is in the
 * way of the earliest too, so a refusal comes before anything is cut.
 */
export async function rippleDeleteClipsAllTracks(
  clipIds: readonly string[],
): Promise<RippleRangeResult | null> {
  const spans = clipIds
    .map(clipTimeSpan)
    .filter((s): s is { start: number; end: number } => s !== null && s.end > s.start)
    .sort((a, b) => a.start - b.start);
  if (spans.length === 0) return null;
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }

  const history = useProjectStore.getState().actionHistory;
  history.beginGroup(
    merged.length === 1 ? "Ripple delete all tracks" : `Ripple delete ${merged.length} ranges`,
  );
  let last: RippleRangeResult | null = null;
  let removed = 0;
  try {
    for (const span of merged) {
      last = await rippleDeleteRangeAndFollow(span.start - removed, span.end - removed);
      if (!last.success) break;
      removed += last.delta;
    }
  } finally {
    history.endGroup();
  }
  return last;
}

/**
 * A refused ripple delete's reason for a toast, in the page's language. The
 * store's `error` stays English (the MCP returns it, and its advice names the
 * `trackIds` argument); a locked track is the refusal a person meets, and the
 * others are shown as they came.
 */
export function rippleRefusalText(result: { error: string; lockedTracks?: string[] }): string {
  const locked = result.lockedTracks ?? [];
  if (locked.length === 0) return result.error;
  return libraryTextText("keyboard.lockedTracks", {
    count: locked.length,
    names: locked.map((n) => `"${n}"`).join(", "),
  });
}
