import React, { useRef, useState, useEffect } from "react";
import { Type } from "lucide-react";
import { useTranslations } from "use-intl";
import type { TextClip } from "@actioneditor/core";
import { ContextMenu, ContextMenuTrigger } from "@actioneditor/ui";
import { useClipKeyboard } from "./use-clip-keyboard";
import { GraphicsClipContextMenu } from "./GraphicsClipContextMenu";
import { MergeFieldChip } from "../MergeFieldChip";
import { calculateSnap } from "./utils";
import { clipTouchAction, pressCanDrag } from "./clip-pointer";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";

interface TextClipComponentProps {
  textClip: TextClip;
  pixelsPerSecond: number;
  isSelected: boolean;
  onSelect: (clipId: string, addToSelection: boolean) => void;
  onTrim: (clipId: string, edge: "left" | "right", newTime: number) => void;
  onMoveClip?: (clipId: string, newStartTime: number) => void;
}

export const TextClipComponent: React.FC<TextClipComponentProps> = ({
  textClip,
  pixelsPerSecond,
  isSelected,
  onSelect,
  onTrim,
  onMoveClip,
}) => {
  const t = useTranslations("timeline.clip");
  const clipRef = useRef<HTMLDivElement>(null);
  const [isTrimming, setIsTrimming] = useState<"left" | "right" | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragOffset, setDragOffset] = useState(0);
  const { snapSettings } = useUIStore();
  const { playheadPosition } = useTimelineStore();
  const trimStartRef = useRef<{
    mouseX: number;
    startTime: number;
    duration: number;
  }>({
    mouseX: 0,
    startTime: textClip.startTime,
    duration: textClip.duration,
  });

  const left = textClip.startTime * pixelsPerSecond;
  const width = textClip.duration * pixelsPerSecond;

  const { clipProps, focusClass, handleProps, handleClass } = useClipKeyboard({
    clipId: textClip.id,
    trackId: textClip.trackId,
    startTime: textClip.startTime,
    duration: textClip.duration,
    kind: "text",
    // The title's own words, cut short: a long title would be read in full on every arrow press.
    name: (textClip.text || "Text").replace(/\s+/g, " ").trim().slice(0, 60),
    isSelected,
    onSelect,
    onMove: onMoveClip ? (time) => onMoveClip(textClip.id, time) : undefined,
    onTrim: (edge, time) => onTrim(textClip.id, edge, time),
  });

  const handleClick = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (isTrimming || isDragging) return;
    e.stopPropagation();
    onSelect(textClip.id, e.shiftKey || e.metaKey);
  };

  // Pointer events, so a finger drags a title as a mouse does
  // (timeline/clip-pointer.ts): a finger on a title that is not selected is
  // left to the browser, so a swipe scrolls and a tap selects it.
  const pointerIdRef = useRef(-1);
  const handlePointerDown = (e: React.PointerEvent) => {
    if (isTrimming) return;
    if (!pressCanDrag(e, { selected: isSelected })) return;
    e.stopPropagation();

    const rect = clipRef.current?.parentElement?.getBoundingClientRect();
    if (!rect) return;

    const clickX = e.clientX - rect.left;
    const clipStartX = textClip.startTime * pixelsPerSecond;
    pointerIdRef.current = e.pointerId;
    setDragOffset(clickX - clipStartX);
    setIsDragging(true);

    onSelect(textClip.id, e.shiftKey || e.metaKey);
  };

  // The mouse event a press also sends must not reach the lanes, where it
  // would start a box selection.
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
  };

  useEffect(() => {
    if (!isDragging || !onMoveClip) return;

    const dragPointerId = pointerIdRef.current;
    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerId !== dragPointerId) return;
      const rect = clipRef.current?.parentElement?.getBoundingClientRect();
      if (!rect) return;

      const x = e.clientX - rect.left - dragOffset;
      const rawTime = Math.max(0, x / pixelsPerSecond);
      const allTracks = useProjectStore.getState().project.timeline.tracks;
      const dragSnapSettings = { ...snapSettings, snapToPlayhead: false };
      const snapResult = calculateSnap(
        rawTime,
        textClip.id,
        allTracks,
        playheadPosition,
        dragSnapSettings,
        pixelsPerSecond,
        textClip.duration,
      );
      onMoveClip(textClip.id, snapResult.time);
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId !== dragPointerId) return;
      setIsDragging(false);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isDragging, textClip.id, textClip.duration, pixelsPerSecond, dragOffset, onMoveClip, snapSettings, playheadPosition]);

  const handleTrimStart = (e: React.PointerEvent, edge: "left" | "right") => {
    if (!pressCanDrag(e, { selected: isSelected })) return;
    e.stopPropagation();
    e.preventDefault();
    pointerIdRef.current = e.pointerId;
    setIsTrimming(edge);
    trimStartRef.current = {
      mouseX: e.clientX,
      startTime: textClip.startTime,
      duration: textClip.duration,
    };
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";
  };

  useEffect(() => {
    if (!isTrimming) return;

    const trimPointerId = pointerIdRef.current;
    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerId !== trimPointerId) return;
      const deltaX = e.clientX - trimStartRef.current.mouseX;
      const deltaTime = deltaX / pixelsPerSecond;

      if (isTrimming === "left") {
        const newStartTime = Math.max(
          0,
          trimStartRef.current.startTime + deltaTime,
        );
        const maxStartTime =
          trimStartRef.current.startTime + trimStartRef.current.duration - 0.1;
        const clampedStartTime = Math.min(newStartTime, maxStartTime);
        onTrim(textClip.id, "left", clampedStartTime);
      } else {
        const newEndTime =
          trimStartRef.current.startTime +
          trimStartRef.current.duration +
          deltaTime;
        const minEndTime = trimStartRef.current.startTime + 0.1;
        const clampedEndTime = Math.max(newEndTime, minEndTime);
        onTrim(textClip.id, "right", clampedEndTime);
      }
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId !== trimPointerId) return;
      setIsTrimming(null);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);

    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isTrimming, textClip.id, pixelsPerSecond, onTrim]);

  const isInteracting = isDragging || isTrimming;

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: pointer select/drag of a timeline clip; its role, Tab stop and keys (arrows, Enter selects, Alt+arrows move, Shift+F10 menu) come from useClipKeyboard via clipProps */}
        <div
          {...clipProps}
          ref={clipRef}
          onClick={handleClick}
          onPointerDown={handlePointerDown}
          onMouseDown={handleMouseDown}
          data-timeline-clip={textClip.id}
          className={`absolute top-1 bottom-1 rounded-lg overflow-hidden cursor-grab group ${focusClass} ${
            isDragging ? "cursor-grabbing opacity-75" : ""
          } ${
            isSelected
              ? "ring-2 ring-amber-8 border-amber-8 z-10"
              : "border-amber-8/30 hover:border-amber-8/60 hover:brightness-110"
          } bg-amber-9/20 border`}
          style={{
            transform: `translateX(${left}px)`,
            width: `${Math.max(width, 40)}px`,
            willChange: isInteracting ? 'transform, width' : 'auto',
            transition: isInteracting ? 'none' : 'opacity 150ms, box-shadow 150ms',
            touchAction: clipTouchAction(isSelected),
          }}
        >
          <div
            {...handleProps("left")}
            className={`absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-amber-10/50 z-20 opacity-0 group-hover:opacity-100 transition-opacity ${handleClass}`}
            onPointerDown={(e) => handleTrimStart(e, "left")}
            title={t("dragTrimStart")}
          />
          <div
            {...handleProps("right")}
            className={`absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-amber-10/50 z-20 opacity-0 group-hover:opacity-100 transition-opacity ${handleClass}`}
            onPointerDown={(e) => handleTrimStart(e, "right")}
            title={t("dragTrimEnd")}
          />
          <div className="w-full h-full flex items-center gap-1 px-3">
            <Type size={12} className="text-amber-11 flex-shrink-0" />
            {/*
              The block shows the copy the author typed even when bound, because
              that copy is the fallback. The pill is what says a row can replace it.
            */}
            {textClip.mergeKey && (
              <MergeFieldChip
                mergeKey={textClip.mergeKey}
                onClick={() => onSelect(textClip.id, false)}
                className="flex-shrink-0"
              />
            )}
            <span className="text-10px font-medium text-amber-12 truncate">
              {textClip.text || "Text"}
            </span>
          </div>
          {isSelected && (
            <>
              <div className="absolute inset-0 border-2 border-amber-8 rounded-lg pointer-events-none" />
              <div
                className="absolute left-0 top-1/2 -translate-y-1/2 w-1.5 h-6 bg-amber-9 rounded-r cursor-ew-resize"
                onPointerDown={(e) => handleTrimStart(e, "left")}
              />
              <div
                className="absolute right-0 top-1/2 -translate-y-1/2 w-1.5 h-6 bg-amber-9 rounded-l cursor-ew-resize"
                onPointerDown={(e) => handleTrimStart(e, "right")}
              />
            </>
          )}
        </div>
      </ContextMenuTrigger>
      <GraphicsClipContextMenu clip={textClip} clipType="text" />
    </ContextMenu>
  );
};
