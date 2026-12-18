import type React from "react";
import { useCallback, useState, useRef } from "react";
import type { Keyframe } from "@actioneditor/core";
import { lastInputWasKeyboard } from "./clip-focus";
import { FRAME_SECONDS, isClipNavKey, type ClipNavKey } from "./clip-nav";
import { isTimelineReadOnly } from "./read-only";

/**
 * A keyframe is a button named "Opacity keyframe at 0:02". A track's keyframe
 * rows are one Tab stop; the arrows, Home and End move between keyframes and
 * rows, Enter opens the keyframe, Alt+Left/Right moves it by a frame (a
 * second with Shift) and Delete deletes it. As with clips, it keeps those
 * keys only when the focus came from the keyboard.
 */

interface KeyframeMarkerProps {
  keyframe: Keyframe;
  xPosition: number;
  color: string;
  isSelected: boolean;
  onSelect: (addToSelection: boolean) => void;
  onMove: (deltaPixels: number) => void;
  onDelete: () => void;
  /** A press released without dragging: open the keyframe. */
  onOpen?: (pointerType: string) => void;
  /** `data-keyframe-key`, which the popover finds its marker by. */
  anchorKey?: string;
  /** The keyframe's spoken name. */
  label?: string;
  /** Its time on the timeline, in seconds. */
  time?: number;
  /** This keyframe is its track's one Tab stop among keyframes. */
  isTabStop?: boolean;
  onFocusMarker?: () => void;
  /** An arrow, Home or End: move the focus to another keyframe. */
  onNavigate?: (key: ClipNavKey) => void;
  /** Alt+Left/Right: move the keyframe by this many seconds. */
  onNudge?: (seconds: number) => void;
  /** Delete or Backspace. */
  onDeleteByKey?: () => void;
}

/** How far a press has to travel before it is a drag rather than a click. */
const DRAG_THRESHOLD_PX = 3;

export const KeyframeMarker: React.FC<KeyframeMarkerProps> = ({
  keyframe,
  xPosition,
  color,
  isSelected,
  onSelect,
  onMove,
  onDelete,
  onOpen,
  anchorKey,
  label,
  time,
  isTabStop,
  onFocusMarker,
  onNavigate,
  onNudge,
  onDeleteByKey,
}) => {
  const [isDragging, setIsDragging] = useState(false);
  const [keyboardFocused, setKeyboardFocused] = useState(false);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!keyboardFocused || e.ctrlKey || e.metaKey) return;
    const side = e.key === "ArrowLeft" || e.key === "ArrowRight";
    // A read-only timeline: the keyframes are walked and read, not changed.
    if (isTimelineReadOnly() && (e.altKey || !isClipNavKey(e.key))) return;
    if (e.altKey) {
      if (!side) return;
      onNudge?.((e.shiftKey ? 1 : FRAME_SECONDS) * (e.key === "ArrowLeft" ? -1 : 1));
    } else if (e.shiftKey) {
      return;
    } else if (isClipNavKey(e.key)) {
      onNavigate?.(e.key);
    } else if (e.key === "Enter") {
      onSelect(false);
      onOpen?.("keyboard");
    } else if (e.key === "Delete" || e.key === "Backspace") {
      onDeleteByKey?.();
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const keyboardProps = {
    role: "button",
    tabIndex: isTabStop ? 0 : -1,
    "aria-label": label,
    "aria-keyshortcuts": "Alt+ArrowLeft Alt+ArrowRight Delete",
    "data-clip-keys": keyboardFocused ? "keyframe" : undefined,
    "data-keyframe-time": time,
    onKeyDown: handleKeyDown,
    onFocus: () => {
      onFocusMarker?.();
      setKeyboardFocused(lastInputWasKeyboard());
    },
    onBlur: () => setKeyboardFocused(false),
  };

  const markerRef = useRef<HTMLDivElement>(null);
  const pressRef = useRef<{
    pointerId: number;
    startX: number;
    lastX: number;
    moved: boolean;
  } | null>(null);
  const lastPointerType = useRef("mouse");

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      lastPointerType.current = e.pointerType;
      // A right click is the context menu's, below.
      if (e.pointerType === "mouse" && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();

      const addToSelection = e.shiftKey || e.metaKey || e.ctrlKey;
      onSelect(addToSelection);

      e.currentTarget.setPointerCapture(e.pointerId);
      pressRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        lastX: e.clientX,
        moved: false,
      };
    },
    [onSelect]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const press = pressRef.current;
      if (!press || press.pointerId !== e.pointerId) return;
      if (!press.moved) {
        // A click that wobbles a pixel is still a click: no drag, no move.
        if (Math.abs(e.clientX - press.startX) < DRAG_THRESHOLD_PX) return;
        press.moved = true;
        setIsDragging(true);
      }
      const deltaX = e.clientX - press.lastX;
      if (Math.abs(deltaX) > 2) {
        onMove(deltaX);
        press.lastX = e.clientX;
      }
    },
    [onMove]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const press = pressRef.current;
      if (!press || press.pointerId !== e.pointerId) return;
      pressRef.current = null;
      setIsDragging(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (!press.moved) onOpen?.(e.pointerType);
    },
    [onOpen]
  );

  const handlePointerCancel = useCallback(() => {
    pressRef.current = null;
    setIsDragging(false);
  }, []);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      // A long press on a phone fires this too; deleting on it would be a
      // surprise. The popover the tap opens has Delete.
      if (lastPointerType.current !== "mouse") return;
      onDelete();
    },
    [onDelete]
  );

  const handleDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
    },
    []
  );

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: pointer drag of a keyframe (click only stops propagation); with the keyboard timeline it is a role=button via keyboardProps (arrows move between keyframes, Alt+arrows move it, Enter opens the popover, Delete)
    <div
      ref={markerRef}
      data-keyframe-marker={keyframe.id}
      data-keyframe-key={anchorKey}
      data-selected={isSelected ? "true" : undefined}
      {...keyboardProps}
      className={`absolute top-1/2 -translate-y-1/2 cursor-pointer touch-none transition-transform hover:scale-110 ${
        isDragging ? "scale-125 z-50" : ""
      } ${
        keyboardFocused ? "outline-2 outline-offset-2 outline-text-primary z-40" : "outline-none"
      }`}
      style={{
        left: xPosition,
        transform: `translate(-50%, -50%) rotate(45deg) ${isDragging ? "scale(1.25)" : ""}`,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      // The timeline's marquee starts on mousedown and a click clears the
      // selection; a marker press is neither.
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={handleContextMenu}
      onDoubleClick={handleDoubleClick}
    >
      {/* A finger-sized target around the 10px diamond. */}
      <span className="absolute -inset-1.5" aria-hidden="true" />
      <div
        className={`w-2.5 h-2.5 rounded-sm transition-all ${
          isSelected ? "ring-2 ring-gray-12 ring-offset-1 ring-offset-background-secondary" : ""
        }`}
        style={{
          backgroundColor: color,
          boxShadow: isSelected ? `0 0 8px ${color}` : "none",
        }}
      />

      {isSelected && (
        <div className="absolute -bottom-4 left-1/2 -translate-x-1/2 rotate-[-45deg] whitespace-nowrap">
          <span className="text-8px text-text-muted bg-background-secondary/80 px-1 rounded">
            {keyframe.time.toFixed(2)}s
          </span>
        </div>
      )}
    </div>
  );
};

export default KeyframeMarker;
