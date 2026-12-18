import React, { useRef, useState, useEffect } from "react";
import { Shapes, FileCode, Smile, Sparkles } from "lucide-react";
import { useTranslations } from "use-intl";
import { getClipKind, type ShapeClip, type SVGClip, type StickerClip, type LottieClip, type PluginClip } from "@actioneditor/core";
import { pluginClipKindName } from "../../services/plugins/clip-kind-names";
import { useClipKindText } from "../../plugins/clip-kind-text";
import { ContextMenu, ContextMenuTrigger } from "@actioneditor/ui";
import { useClipKeyboard } from "./use-clip-keyboard";
import { GraphicsClipContextMenu } from "./GraphicsClipContextMenu";
import { calculateSnap } from "./utils";
import { clipTouchAction, pressCanDrag } from "./clip-pointer";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";

type GraphicClipUnion = ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip;

interface ShapeClipComponentProps {
  shapeClip: GraphicClipUnion;
  pixelsPerSecond: number;
  isSelected: boolean;
  onSelect: (clipId: string, addToSelection: boolean) => void;
  onTrim: (clipId: string, edge: "left" | "right", newTime: number) => void;
  onMoveClip: (clipId: string, newStartTime: number) => void;
}

/**
 * Clip label colours, spelled out so Tailwind sees them. The pale -200 shade
 * alone read at ~1.3:1 on the tinted clip in the light theme.
 */
const SHAPE_LABEL_TEXT: Record<string, string> = {
  green: "text-green-12",
  pink: "text-pink-12",
  amber: "text-amber-12",
  purple: "text-purple-12",
};

export const ShapeClipComponent: React.FC<ShapeClipComponentProps> = ({
  shapeClip,
  pixelsPerSecond,
  isSelected,
  onSelect,
  onTrim,
  onMoveClip,
}) => {
  const t = useTranslations("timeline.clip");
  const kindText = useClipKindText();
  const clipRef = useRef<HTMLDivElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragOffset, setDragOffset] = useState(0);
  const [isTrimming, setIsTrimming] = useState<"left" | "right" | null>(null);
  const { snapSettings } = useUIStore();
  const { playheadPosition } = useTimelineStore();
  const trimStartRef = useRef<{
    mouseX: number;
    startTime: number;
    duration: number;
  }>({
    mouseX: 0,
    startTime: shapeClip.startTime,
    duration: shapeClip.duration,
  });

  const left = shapeClip.startTime * pixelsPerSecond;
  const width = shapeClip.duration * pixelsPerSecond;

  // Pointer events, so a finger drags a graphic as a mouse does
  // (timeline/clip-pointer.ts): a finger on a graphic that is not selected is
  // left to the browser, so a swipe scrolls and a tap selects it.
  const pointerIdRef = useRef(-1);
  const handlePointerDown = (e: React.PointerEvent) => {
    if (isTrimming) return;
    if (!pressCanDrag(e, { selected: isSelected })) return;
    e.stopPropagation();

    const rect = clipRef.current?.getBoundingClientRect();
    if (!rect) return;

    const offsetX = e.clientX - rect.left;
    pointerIdRef.current = e.pointerId;
    setDragOffset(offsetX);
    setIsDragging(true);
  };

  // The mouse event a press also sends must not reach the lanes, where it
  // would start a box selection.
  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.stopPropagation();
  };

  const handleClick = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if (isTrimming || isDragging) return;
    e.stopPropagation();
    onSelect(shapeClip.id, e.shiftKey || e.metaKey);
  };

  const handleTrimStart = (e: React.PointerEvent, edge: "left" | "right") => {
    if (!pressCanDrag(e, { selected: isSelected })) return;
    e.stopPropagation();
    e.preventDefault();
    pointerIdRef.current = e.pointerId;
    setIsTrimming(edge);
    trimStartRef.current = {
      mouseX: e.clientX,
      startTime: shapeClip.startTime,
      duration: shapeClip.duration,
    };
    document.body.style.cursor = "ew-resize";
    document.body.style.userSelect = "none";
  };

  useEffect(() => {
    if (!isDragging) return;

    const dragPointerId = pointerIdRef.current;
    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerId !== dragPointerId) return;
      const timelineElement = clipRef.current?.parentElement;
      if (!timelineElement) return;

      const rect = timelineElement.getBoundingClientRect();
      const x = e.clientX - rect.left - dragOffset;
      const rawTime = Math.max(0, x / pixelsPerSecond);
      const allTracks = useProjectStore.getState().project.timeline.tracks;
      const dragSnapSettings = { ...snapSettings, snapToPlayhead: false };
      const snapResult = calculateSnap(
        rawTime,
        shapeClip.id,
        allTracks,
        playheadPosition,
        dragSnapSettings,
        pixelsPerSecond,
        shapeClip.duration,
      );
      onMoveClip(shapeClip.id, snapResult.time);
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
  }, [isDragging, dragOffset, pixelsPerSecond, shapeClip.id, shapeClip.duration, onMoveClip, snapSettings, playheadPosition]);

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
        onTrim(shapeClip.id, "left", clampedStartTime);
      } else {
        const newEndTime =
          trimStartRef.current.startTime +
          trimStartRef.current.duration +
          deltaTime;
        const minEndTime = trimStartRef.current.startTime + 0.1;
        const clampedEndTime = Math.max(newEndTime, minEndTime);
        onTrim(shapeClip.id, "right", clampedEndTime);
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
  }, [isTrimming, shapeClip.id, pixelsPerSecond, onTrim]);

  const isShape = shapeClip.type === "shape";
  const isSticker = shapeClip.type === "sticker" || shapeClip.type === "emoji";
  const isLottie = shapeClip.type === "lottie";
  const isPlugin = shapeClip.type === "plugin";
  // A clip kind's own name; one whose kind is not installed says so, and is
  // announced as locked.
  const pluginKind = isPlugin ? (shapeClip as PluginClip).kind : null;
  const pluginMissing = pluginKind !== null && !getClipKind(pluginKind);
  const pluginOff = pluginMissing && pluginKind ? pluginClipKindName(pluginKind) : null;
  const pluginLabel = pluginKind
    ? pluginOff
      ? t("missingKindPluginOff", { kind: pluginOff.label, plugin: pluginOff.plugin })
      : pluginMissing
        ? t("missingKind", { kind: pluginKind })
        : kindText.label(pluginKind)
    : null;
  const shapeLabel = pluginLabel ?? (
    isShape && "shapeType" in shapeClip
      ? t.has(`shapeTypes.${shapeClip.shapeType}` as never)
        ? t(`shapeTypes.${shapeClip.shapeType}` as never)
        : shapeClip.shapeType.charAt(0).toUpperCase() +
          shapeClip.shapeType.slice(1)
      : isSticker
        ? shapeClip.type === "emoji"
          ? t("emoji")
          : t("sticker")
        : isLottie
          ? "Lottie"
          : "SVG"
  );
  const { clipProps, focusClass, handleProps, handleClass } = useClipKeyboard({
    clipId: shapeClip.id,
    trackId: shapeClip.trackId,
    startTime: shapeClip.startTime,
    duration: shapeClip.duration,
    kind: "graphic",
    name: shapeLabel,
    isSelected,
    onSelect,
    onMove: (time) => onMoveClip(shapeClip.id, time),
    onTrim: (edge, time) => onTrim(shapeClip.id, edge, time),
  });
  const IconComponent = isShape
    ? Shapes
    : isSticker
      ? Smile
      : isLottie || isPlugin
        ? Sparkles
        : FileCode;
  const colorClass = isShape
    ? "green"
    : isSticker
      ? "pink"
      : isLottie
        ? "amber"
        : isPlugin
          ? "amber"
          : "purple";

  const isInteracting = isDragging || isTrimming;
  const clipType = isShape
    ? "shape"
    : isSticker
      ? shapeClip.type === "emoji"
        ? "emoji"
        : "sticker"
      : isLottie
        ? "lottie"
        : isPlugin
          ? "plugin"
          : "svg";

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
          data-timeline-clip={shapeClip.id}
          className={`absolute top-1 bottom-1 rounded-lg overflow-hidden cursor-grab group ${focusClass} ${
            isDragging ? "cursor-grabbing opacity-75" : ""
          } ${
            isSelected
              ? `ring-2 ring-${colorClass}-400 border-${colorClass}-400 z-10`
              : `border-${colorClass}-500/30 hover:border-${colorClass}-500/60 hover:brightness-110`
          } bg-${colorClass}-500/20 border`}
          style={{
            transform: `translateX(${left}px)`,
            width: `${Math.max(width, 40)}px`,
            willChange: isInteracting ? 'transform, width' : 'auto',
            transition: isInteracting ? 'none' : 'opacity 150ms, box-shadow 150ms',
            touchAction: clipTouchAction(isSelected),
            // Hatched: its kind is not installed, so it can move but not change.
            ...(pluginMissing
              ? {
                  backgroundImage:
                    "repeating-linear-gradient(135deg, rgba(128,128,128,0.28) 0 6px, transparent 6px 12px)",
                }
              : {}),
          }}
        >
          <div
            {...handleProps("left")}
            className={`absolute left-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-${colorClass}-400/50 z-20 opacity-0 group-hover:opacity-100 transition-opacity ${handleClass}`}
            onPointerDown={(e) => handleTrimStart(e, "left")}
            title={t("dragTrimStart")}
          />
          <div
            {...handleProps("right")}
            className={`absolute right-0 top-0 bottom-0 w-2 cursor-ew-resize hover:bg-${colorClass}-400/50 z-20 opacity-0 group-hover:opacity-100 transition-opacity ${handleClass}`}
            onPointerDown={(e) => handleTrimStart(e, "right")}
            title={t("dragTrimEnd")}
          />
          <div className="w-full h-full flex items-center gap-1 px-3">
            <IconComponent
              size={12}
              className={`text-${colorClass}-400 flex-shrink-0`}
            />
            <span
              className={`text-10px font-medium ${SHAPE_LABEL_TEXT[colorClass]} truncate`}
            >
              {shapeLabel}
            </span>
          </div>
          {isSelected && (
            <>
              <div className="absolute inset-0 border-2 border-green-8 rounded-lg pointer-events-none" />
              <div
                className="absolute left-0 top-1/2 -translate-y-1/2 w-1.5 h-6 bg-green-9 rounded-r cursor-ew-resize"
                onPointerDown={(e) => handleTrimStart(e, "left")}
              />
              <div
                className="absolute right-0 top-1/2 -translate-y-1/2 w-1.5 h-6 bg-green-9 rounded-l cursor-ew-resize"
                onPointerDown={(e) => handleTrimStart(e, "right")}
              />
            </>
          )}
        </div>
      </ContextMenuTrigger>
      <GraphicsClipContextMenu clip={shapeClip} clipType={clipType} />
    </ContextMenu>
  );
};
