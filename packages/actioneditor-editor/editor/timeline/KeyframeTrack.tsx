/**
 * The lane's half of an expanded track's keyframe rows: one row per property,
 * every clip's keyframes for it at their timeline times, with the easing drawn
 * between neighbouring keyframes of the same clip. The names (and the value at
 * the playhead) are in the header column, `KeyframeRowLabels`, row for row.
 *
 * The rows sit in the lane's flow under its clip area, so the track grows by
 * exactly `rows.length * KEYFRAME_ROW_HEIGHT` and the tracks below move down.
 */

import type React from "react";
import { useRef, useState } from "react";
import { useTranslations } from "use-intl";
import type { Keyframe } from "@actioneditor/core";
import { announceEdit, announceEditSoon } from "./announce";
import { type ClipNavKey, navTarget, spokenTime } from "./clip-nav";
import { KeyframeMarker } from "./KeyframeMarker";
import { EasingCurve } from "./EasingCurve";
import { keyframeAnchorKey } from "./KeyframePopover";
import {
  KEYFRAME_ROW_HEIGHT,
  type KeyframeRow,
  keyframeKey,
  movedKeyframeTime,
} from "./keyframe-rows";

interface KeyframeTrackProps {
  rows: readonly KeyframeRow<Keyframe>[];
  pixelsPerSecond: number;
  onKeyframeSelect: (
    clipId: string,
    keyframeId: string,
    addToSelection: boolean,
  ) => void;
  onKeyframeMove: (clipId: string, keyframeId: string, newTime: number) => void;
  onKeyframeDelete: (clipId: string, keyframeId: string) => void;
  /** A plain click or tap: select the clip, seek, open the popover. */
  onKeyframeOpen?: (
    clipId: string,
    keyframeId: string,
    pointerType: string,
  ) => void;
  /** `keyframeKey(clipId, keyframeId)` of the selected markers. */
  selectedKeyframeKeys: readonly string[];
  /** Media dropped on the rows lands on the track, as on its clip area. */
  onDragOver?: (e: React.DragEvent) => void;
  onDragLeave?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
}

export const KeyframeTrack: React.FC<KeyframeTrackProps> = ({
  rows,
  pixelsPerSecond,
  onKeyframeSelect,
  onKeyframeMove,
  onKeyframeDelete,
  onKeyframeOpen,
  selectedKeyframeKeys,
  onDragOver,
  onDragLeave,
  onDrop,
}) => {
  const ta = useTranslations("timeline.a11y");
  const tk = useTranslations("inspector.keyframeProperties");
  const rootRef = useRef<HTMLDivElement>(null);
  // The rows are one Tab stop: the last keyframe focused, else the first.
  const [rover, setRover] = useState<string | null>(null);
  const anchorKeys = rows.flatMap((row) =>
    row.marks.map((mark) => keyframeAnchorKey(mark.clipId, mark.keyframe.id)),
  );
  const tabStop = rover && anchorKeys.includes(rover) ? rover : anchorKeys[0];

  const markerElement = (anchorKey: string | null) => {
    if (!anchorKey) return null;
    for (const el of rootRef.current?.querySelectorAll<HTMLElement>("[data-keyframe-key]") ?? []) {
      if (el.dataset.keyframeKey === anchorKey) return el;
    }
    return null;
  };
  /** Where a key takes the focus from a keyframe: the rows are the tracks. */
  const target = (anchorKey: string, key: ClipNavKey) =>
    navTarget(
      rows.map((row) => ({
        id: row.property,
        clips: row.marks.map((mark) => ({
          id: keyframeAnchorKey(mark.clipId, mark.keyframe.id),
          startTime: mark.time,
          duration: 0,
        })),
      })),
      anchorKey,
      key,
    );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: continues the lane's media drop target; the keyboard adds media with Add to timeline (or Enter) on a library file
    <div
      ref={rootRef}
      data-keyframe-rows
      className="bg-background-tertiary/30"
      style={{ height: rows.length * KEYFRAME_ROW_HEIGHT }}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {rows.map((row) => (
        <div
          key={row.property}
          data-keyframe-row={row.property}
          className="relative border-b border-border/20"
          style={{ height: KEYFRAME_ROW_HEIGHT }}
        >
          {/* Each keyframed clip's extent, so a marker reads as its clip's. */}
          {row.spans.map((span) => (
            <div
              key={span.clipId}
              className="absolute top-1 bottom-1 rounded-sm bg-white/[0.03] pointer-events-none"
              style={{
                left: span.start * pixelsPerSecond,
                width: Math.max(0, (span.end - span.start) * pixelsPerSecond),
              }}
            />
          ))}
          {row.curves.map((curve, i) => (
            <EasingCurve
              key={`${curve.clipId}-${i}`}
              startX={curve.from * pixelsPerSecond}
              endX={curve.to * pixelsPerSecond}
              easing={curve.easing}
              color={row.color}
              height={KEYFRAME_ROW_HEIGHT}
            />
          ))}
          {row.marks.map((mark) => {
            const { clipId, keyframe } = mark;
            const anchorKey = keyframeAnchorKey(clipId, keyframe.id);
            return (
              <KeyframeMarker
                key={keyframeKey(clipId, keyframe.id)}
                keyframe={keyframe}
                anchorKey={anchorKey}
                label={ta("keyframe", {
                  property: tk.has(`labels.${row.property}` as never)
                    ? tk(`labels.${row.property}` as never)
                    : row.label,
                  time: spokenTime(mark.time),
                })}
                time={mark.time}
                isTabStop={anchorKey === tabStop}
                onFocusMarker={() => setRover(anchorKey)}
                onNavigate={(key) => markerElement(target(anchorKey, key))?.focus()}
                onNudge={(seconds) => {
                  onKeyframeMove(
                    clipId,
                    keyframe.id,
                    movedKeyframeTime(keyframe.time, seconds, mark.clipDuration),
                  );
                  // Read where it ended up, once the key rests.
                  announceEditSoon(() => {
                    const at = markerElement(anchorKey)?.dataset.keyframeTime;
                    return at === undefined
                      ? null
                      : ta("keyframeMoved", { time: spokenTime(Number(at)) });
                  });
                }}
                onDeleteByKey={() => {
                  const next =
                    target(anchorKey, "ArrowRight") ??
                    target(anchorKey, "ArrowLeft") ??
                    target(anchorKey, "ArrowDown") ??
                    target(anchorKey, "ArrowUp");
                  // With no keyframe left the rows go away: the clip takes the focus.
                  const clip = rootRef.current
                    ?.closest("[data-timeline-tracks]")
                    ?.querySelector<HTMLElement>(`[data-timeline-clip="${CSS.escape(clipId)}"]`);
                  onKeyframeDelete(clipId, keyframe.id);
                  announceEdit(ta("keyframeDeleted"));
                  requestAnimationFrame(() => (markerElement(next) ?? clip)?.focus());
                }}
                xPosition={mark.time * pixelsPerSecond}
                color={row.color}
                isSelected={selectedKeyframeKeys.includes(
                  keyframeKey(clipId, keyframe.id),
                )}
                onSelect={(addToSelection) =>
                  onKeyframeSelect(clipId, keyframe.id, addToSelection)
                }
                onMove={(deltaPixels) =>
                  onKeyframeMove(
                    clipId,
                    keyframe.id,
                    movedKeyframeTime(
                      keyframe.time,
                      deltaPixels / pixelsPerSecond,
                      mark.clipDuration,
                    ),
                  )
                }
                onDelete={() => onKeyframeDelete(clipId, keyframe.id)}
                onOpen={(pointerType) =>
                  onKeyframeOpen?.(clipId, keyframe.id, pointerType)
                }
              />
            );
          })}
        </div>
      ))}
    </div>
  );
};

export default KeyframeTrack;
