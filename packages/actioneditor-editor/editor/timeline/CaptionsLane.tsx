import type { Subtitle, Track } from "@actioneditor/core";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@actioneditor/ui";
import { Captions, Trash2, X } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";
import { mergeProps } from "react-aria";
import { announceEdit } from "./announce";
import { captionMovedTo } from "./caption-move";
import { ClipMoveMenuItems } from "./ClipMoveMenu";
import { clipTouchAction, dragThreshold, pressCanDrag } from "./clip-pointer";
import { useClipKeyboard } from "./use-clip-keyboard";
import { useTimelineReadOnly } from "./read-only";
import { TrackAddButton } from "./TrackAddButton";
import { TrackCaptionButton } from "./TrackCaptionButton";

/**
 * How far a mouse moves a caption sideways before it is a drag. A caption only
 * moves in time, so only the sideways distance counts; a finger uses the
 * timeline's touch threshold (clip-pointer.ts).
 */
const CAPTION_MOUSE_DRAG_PX = 4;

interface CaptionsLaneProps {
  subtitles: Subtitle[];
	/** The captions track this lane draws, when there is one. Drives the `+`. */
	track?: Track;
  /** When set, only show subtitles whose trackId matches (or have no trackId on the first captions track). */
  trackId?: string;
  /** Whether this is the first (or only) captions track — receives untagged subtitles. */
  isFirstCaptionsTrack?: boolean;
  pixelsPerSecond: number;
  trackHeight: number;
  scrollX: number;
  /**
   * The timeline's own select, which knows every kind of clip. With the
   * keyboard timeline on, an arrow from a caption can land on any clip, and
   * the selection follows it.
   */
  onSelectClip?: (clipId: string, addToSelection: boolean) => void;
}

/**
 * CaptionsLane - A dedicated timeline lane for subtitle/caption clips.
 *
 * Renders each subtitle as a visual block on the timeline, with:
 * - Click-to-select that opens the Inspector for caption editing
 * - Drag-to-trim on left/right edges
 * - Drag-to-reorder by dragging the body to reposition in time
 * - Visual distinction between basic subtitles and rich captions
 * - Word-level timing markers for karaoke-style animations
 * - Delete button on selected subtitles
 */
export const CaptionsLane: React.FC<CaptionsLaneProps> = ({
  subtitles: allSubtitles,
	track,
  trackId,
  isFirstCaptionsTrack = true,
  pixelsPerSecond,
  trackHeight,
  scrollX,
  onSelectClip,
}) => {
	const t = useTranslations("timeline.captionsLane");
	const ta = useTranslations("timeline.a11y");
	const playheadPosition = useTimelineStore((s) => s.playheadPosition);
  // Filter subtitles for this specific track:
  // - Subtitles with a matching trackId belong here
  // - Subtitles with no trackId go to the first (default) captions track
  const subtitles = useMemo(() => {
    if (!trackId) return allSubtitles; // No track filtering (legacy)
    return allSubtitles.filter((sub) => {
      if (sub.trackId) return sub.trackId === trackId;
      return isFirstCaptionsTrack; // Untagged → first track only
    });
  }, [allSubtitles, trackId, isFirstCaptionsTrack]);

  const selectedItems = useUIStore((state) => state.selectedItems);
  const select = useUIStore((state) => state.select);
  const updateSubtitle = useProjectStore((state) => state.updateSubtitle);
  const removeSubtitle = useProjectStore((state) => state.removeSubtitle);

  const selectedSubtitleId = useMemo(() => {
    const subtitleSelection = selectedItems.find(
      (item) => item.type === "subtitle",
    );
    return subtitleSelection?.id || null;
  }, [selectedItems]);

  const handleSelectSubtitle = useCallback(
    (subtitleId: string, e: React.MouseEvent) => {
      e.stopPropagation();
      select({ type: "subtitle", id: subtitleId }, e.shiftKey);
    },
    [select],
  );

  const handleDeleteSubtitle = useCallback(
    (subtitleId: string, e: React.MouseEvent) => {
      e.stopPropagation();
      removeSubtitle(subtitleId);
    },
    [removeSubtitle],
  );

	const addButton = track ? (
		<div className="opacity-0 group-hover/captions-lane:opacity-100 focus-within:opacity-100 transition-opacity">
			<TrackAddButton
				track={track}
				time={playheadPosition}
				variant="playhead"
				left={playheadPosition * pixelsPerSecond}
			/>
		</div>
	) : null;

  const blocks = subtitles.map((subtitle) => (
    <SubtitleBlock
      key={subtitle.id}
      subtitle={subtitle}
      laneId={trackId ?? "captions"}
      pixelsPerSecond={pixelsPerSecond}
      trackHeight={trackHeight}
      isSelected={selectedSubtitleId === subtitle.id}
      onSelect={handleSelectSubtitle}
      onSelectClip={onSelectClip}
      onDelete={handleDeleteSubtitle}
      onRemove={removeSubtitle}
      onUpdateSubtitle={updateSubtitle}
    />
  ));

  if (subtitles.length === 0) {
    return (
      <div
				className="relative border-b border-border/50 group/captions-lane"
        style={{ height: trackHeight }}
      >
        <div className="absolute inset-0 bg-gradient-to-b from-amber-2/20 to-amber-2/5" />
				{addButton}
        <div className="absolute inset-0 flex items-center justify-center gap-3">
          <Captions size={14} className="text-amber-11/60" />
          <span className="text-10px text-amber-11/60 font-medium">
            {t("noCaptionsYet")}
          </span>
          {/*
            No captions track yet is not a different question, so it is no
            longer a different button: the panel's source picker already offers
            the whole timeline and each audible track, and it creates the
            captions track when there isn't one.
          */}
          <TrackCaptionButton track={track} variant="lane" />
        </div>
      </div>
    );
  }

  return (
    <div
      className="relative border-b border-border/50 group/captions-lane"
      style={{ height: trackHeight }}
    >
      {/* Track background */}
      <div className="absolute inset-0 bg-gradient-to-b from-amber-2/20 to-amber-2/5" />

			{addButton}

      {/* Subtitle clips sit in the lane's one grid row, as a track's clips do
          (TrackLane), and join the same arrows, Tab stop and trim sliders. */}
      <div
        role="grid"
        aria-label={ta("trackGrid", { name: track?.name || ta("kinds.caption") })}
        className="absolute inset-0 pointer-events-none"
      >
        {/* biome-ignore lint/a11y/useFocusableInteractive: in a grid the cells take the focus, one at a time. */}
        <div role="row" className="absolute inset-0 pointer-events-none">
          {blocks}
        </div>
      </div>
    </div>
  );
};

// ─── Subtitle Block ─────────────────────────────────────────────────────────

interface SubtitleBlockProps {
  subtitle: Subtitle;
  /** The lane's track id, which the arrows group clips by. */
  laneId: string;
  onSelectClip?: (clipId: string, addToSelection: boolean) => void;
  onRemove: (id: string) => void;
  pixelsPerSecond: number;
  trackHeight: number;
  isSelected: boolean;
  onSelect: (id: string, e: React.MouseEvent) => void;
  onDelete: (id: string, e: React.MouseEvent) => void;
  onUpdateSubtitle: (id: string, updates: Partial<Subtitle>) => void;
}

const SubtitleBlock: React.FC<SubtitleBlockProps> = ({
  subtitle,
  laneId,
  onSelectClip,
  onRemove,
  pixelsPerSecond,
  trackHeight,
  isSelected,
  onSelect,
  onDelete,
  onUpdateSubtitle,
}) => {
  const t = useTranslations("timeline.captionsLane");
  const ta = useTranslations("timeline.a11y");
  const readOnly = useTimelineReadOnly((s) => s.readOnly);
  const select = useUIStore((state) => state.select);
  const name = subtitle.text.replace(/\s+/g, " ").trim().slice(0, 60) || ta("kinds.caption");
  // The same moves a drag and a trim make, from the keyboard.
  const { clipProps, focusClass, handleProps, handleClass } = useClipKeyboard({
    clipId: subtitle.id,
    trackId: laneId,
    startTime: subtitle.startTime,
    duration: subtitle.endTime - subtitle.startTime,
    kind: "caption",
    name,
    isSelected,
    onSelect: (clipId, addToSelection) =>
      onSelectClip
        ? onSelectClip(clipId, addToSelection)
        : select({ type: "subtitle", id: clipId }, addToSelection),
    onMove: (time) => onUpdateSubtitle(subtitle.id, captionMovedTo(subtitle, time)),
    onTrim: (edge, time) =>
      onUpdateSubtitle(subtitle.id, edge === "left" ? { startTime: time } : { endTime: time }),
  });
  // Delete on a caption reached by keyboard removes it: the shortcut's Delete
  // acts on selected clips, which a caption is not.
  const keyboardProps = mergeProps(clipProps, {
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget || !e.currentTarget.dataset.clipKeys) return;
      if ((e.key !== "Delete" && e.key !== "Backspace") || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (readOnly) {
        announceEdit(ta("readOnly"));
        return;
      }
      onRemove(subtitle.id);
      announceEdit(ta("captionDeleted", { name }));
    },
  });
  const [trimEdge, setTrimEdge] = useState<"left" | "right" | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragOffsetPx, setDragOffsetPx] = useState(0);

  const trimStartRef = useRef<{
    edge: "left" | "right";
    startX: number;
    originalStart: number;
    originalEnd: number;
  } | null>(null);

  const dragStartRef = useRef<{
    startX: number;
    originalStart: number;
    originalEnd: number;
  } | null>(null);

  const isRichCaption = !!subtitle.captionStyle;

  const left = subtitle.startTime * pixelsPerSecond;
  const width = Math.max(
    4,
    (subtitle.endTime - subtitle.startTime) * pixelsPerSecond,
  );

  // The lane followed mouse events only, so a finger could select a caption
  // but never move or trim it. Presses are pointer events now, with the
  // timeline clips' touch rule (clip-pointer.ts): a finger drags or trims a
  // selected caption; on one that is not selected a swipe scrolls the
  // timeline and a tap selects it. A mouse drags and trims any caption.

  // ── Trim handles ──
  const handleTrimStart = useCallback(
    (e: React.PointerEvent, edge: "left" | "right") => {
      if (!pressCanDrag(e, { selected: isSelected })) return;
      const pointerId = e.pointerId;

      trimStartRef.current = {
        edge,
        startX: e.clientX,
        originalStart: subtitle.startTime,
        originalEnd: subtitle.endTime,
      };
      setTrimEdge(edge);

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId || !trimStartRef.current) return;

        const deltaPx = moveEvent.clientX - trimStartRef.current.startX;
        const deltaTime = deltaPx / pixelsPerSecond;

        if (trimStartRef.current.edge === "left") {
          const newStart = Math.max(
            0,
            Math.min(
              trimStartRef.current.originalEnd - 0.1,
              trimStartRef.current.originalStart + deltaTime,
            ),
          );
          onUpdateSubtitle(subtitle.id, { startTime: newStart });
        } else {
          const newEnd = Math.max(
            trimStartRef.current.originalStart + 0.1,
            trimStartRef.current.originalEnd + deltaTime,
          );
          onUpdateSubtitle(subtitle.id, { endTime: newEnd });
        }
      };

      // The trim keeps the times it has already written, as with the mouse.
      const handlePointerEnd = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== pointerId) return;
        trimStartRef.current = null;
        setTrimEdge(null);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerEnd);
        window.removeEventListener("pointercancel", handlePointerEnd);
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerEnd);
      window.addEventListener("pointercancel", handlePointerEnd);
    },
    [subtitle, pixelsPerSecond, onUpdateSubtitle, isSelected],
  );

  // ── Drag-to-reorder ──
  const handleDragStart = useCallback(
    (e: React.PointerEvent) => {
      // Only start drag on the body, not on trim handles (a trim press set
      // its ref on the way here).
      if (trimEdge || trimStartRef.current) return;
      if (!pressCanDrag(e, { selected: isSelected })) return;

      const pointerId = e.pointerId;
      const threshold =
        e.pointerType === "touch"
          ? dragThreshold(e.pointerType)
          : CAPTION_MOUSE_DRAG_PX;
      const startX = e.clientX;
      dragStartRef.current = {
        startX,
        originalStart: subtitle.startTime,
        originalEnd: subtitle.endTime,
      };

      // We need a small threshold before we consider it a drag vs. a click
      let hasMoved = false;

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId || !dragStartRef.current) return;

        const deltaPx = moveEvent.clientX - dragStartRef.current.startX;
        if (!hasMoved && Math.abs(deltaPx) < threshold) return;

        hasMoved = true;
        setIsDragging(true);
        setDragOffsetPx(deltaPx);
      };

      // A press the browser takes away (pointercancel) puts the caption back.
      const handlePointerEnd = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerEnd);
        window.removeEventListener("pointercancel", handlePointerEnd);

        if (upEvent.type === "pointerup" && hasMoved && dragStartRef.current) {
          const deltaPx = upEvent.clientX - dragStartRef.current.startX;
          const deltaTime = deltaPx / pixelsPerSecond;
          // The word timings move with it (caption-move.ts).
          onUpdateSubtitle(
            subtitle.id,
            captionMovedTo(subtitle, dragStartRef.current.originalStart + deltaTime),
          );
        }

        dragStartRef.current = null;
        setIsDragging(false);
        setDragOffsetPx(0);
      };

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerEnd);
      window.addEventListener("pointercancel", handlePointerEnd);
    },
    [subtitle, pixelsPerSecond, onUpdateSubtitle, trimEdge, isSelected],
  );

  // The mouse event a press also sends (a tap sends one too) stays here, as
  // the mouse press did: it must not start a box selection in the lanes.
  const stopMouseDown = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
  }, []);
  const stopTrimMouseDown = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
  }, []);

  // Word markers
  const wordMarkers = useMemo(() => {
    if (!subtitle.words || subtitle.words.length < 2) return null;
    return subtitle.words.map((word, i) => {
      const wordLeft =
        (word.startTime - subtitle.startTime) * pixelsPerSecond;
      const wordWidth =
        (word.endTime - word.startTime) * pixelsPerSecond;
      return (
        <div
          key={i}
          className="absolute top-0 bottom-0 border-l border-gray-a6"
          style={{ left: `${wordLeft}px`, width: `${wordWidth}px` }}
          title={word.text}
        />
      );
    });
  }, [subtitle.words, subtitle.startTime, pixelsPerSecond]);

  const displayLeft = isDragging ? left + dragOffsetPx : left;

  const block = (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: pointer select/drag of a caption; its role, Tab stop and keys (Enter selects, Alt+arrows move, Delete, Shift+F10 menu) come from useClipKeyboard via keyboardProps
    <div
      {...keyboardProps}
      data-timeline-clip={subtitle.id}
      className={`absolute top-1 bottom-1 rounded-md cursor-pointer transition-all clip-component ${focusClass}
        ${
          isSelected
            ? "ring-2 ring-primary ring-offset-1 ring-offset-background z-10"
            : "hover:brightness-110"
        }
        ${trimEdge ? "pointer-events-auto" : ""}
        ${isDragging ? "opacity-80 z-20 shadow-lg" : ""}
        ${
          // Styled captions are solid amber; plain ones a neutral grey. Both follow the theme.
          isRichCaption ? "bg-amber-9 text-black" : "bg-gray-a5 text-gray-12"
        }
      `}
      style={{
        left: `${displayLeft}px`,
        width: `${width}px`,
        // A selected caption belongs to the finger; any other lets it scroll.
        touchAction: clipTouchAction(isSelected),
      }}
      onClick={(e) => onSelect(subtitle.id, e)}
      onPointerDown={handleDragStart}
      onMouseDown={stopMouseDown}
    >
      {/* Left trim handle (wider under a finger; a mouse keeps 6px) */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer trim; with the keyboard timeline this is a role=slider from useClipKeyboard's handleProps (arrows trim) */}
      <div
        {...handleProps("left")}
        className={`absolute left-0 top-0 bottom-0 w-1.5 pointer-coarse:w-3 cursor-col-resize z-20 hover:bg-gray-a6 rounded-l-md transition-colors ${handleClass}`}
        onPointerDown={(e) => handleTrimStart(e, "left")}
        onMouseDown={stopTrimMouseDown}
      />

      {/* Right trim handle */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer trim; with the keyboard timeline this is a role=slider from useClipKeyboard's handleProps (arrows trim) */}
      <div
        {...handleProps("right")}
        className={`absolute right-0 top-0 bottom-0 w-1.5 pointer-coarse:w-3 cursor-col-resize z-20 hover:bg-gray-a6 rounded-r-md transition-colors ${handleClass}`}
        onPointerDown={(e) => handleTrimStart(e, "right")}
        onMouseDown={stopTrimMouseDown}
      />

      {/* Delete button (only when selected) */}
      {isSelected && (
        <button
          className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-red-9 text-white flex items-center justify-center z-30 hover:bg-red-10 transition-colors shadow-sm"
          onClick={(e) => onDelete(subtitle.id, e)}
          title={t("removeCaption")}
          aria-label={t("removeCaption")}
        >
          <X size={8} />
        </button>
      )}

      {/* Content */}
      <div className="absolute inset-0 px-2 flex items-center gap-1 overflow-hidden">
        {isRichCaption && (
          <Captions size={10} className="shrink-0" />
        )}
        <span
          className="text-9px font-medium truncate leading-none select-none"
        >
          {subtitle.text}
        </span>
      </div>

      {/* Word timing markers (for karaoke) */}
      {wordMarkers}

      {/* Rich caption indicator bar */}
      {isRichCaption && (
        <div className="absolute bottom-0 left-1 right-1 h-0.5 bg-gray-a6 rounded-full" />
      )}

      {/* Drag indicator */}
      {isDragging && (
        <div className="absolute inset-0 border-2 border-gray-a8 border-dashed rounded-md pointer-events-none" />
      )}
    </div>
  );

  // A caption has a menu, so it can be moved without a drag (WCAG 2.5.7):
  // Shift+F10 or a right click, then Move to time…. A read-only timeline has
  // none.
  if (readOnly) return block;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{block}</ContextMenuTrigger>
      <ContextMenuContent className="min-w-ui-200">
        <ClipMoveMenuItems
          clipId={subtitle.id}
          name={name}
          startTime={subtitle.startTime}
          separator="after"
        />
        <ContextMenuItem
          className="text-red-11"
          onClick={() => {
            onRemove(subtitle.id);
            announceEdit(ta("captionDeleted", { name }));
          }}
        >
          <Trash2 className="mr-2 h-4 w-4" />
          {t("removeCaption")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
};

export default CaptionsLane;
