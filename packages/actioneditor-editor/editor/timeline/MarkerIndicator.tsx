import React from "react";
import { Flag, Pencil, X } from "lucide-react";
import { useTranslations } from "use-intl";
import type { Marker } from "@actioneditor/core";
import { announceEdit } from "./announce";
import { lastInputWasKeyboard } from "./clip-focus";
import { isClipNavKey, navTarget, spokenTime } from "./clip-nav";

/**
 * A marker's label is a button named "Marker Intro at 0:14". The markers are
 * one Tab stop; Left, Right, Home and End move between them in time order,
 * Enter puts the playhead on the marker, F2 renames it and Delete removes it.
 * Tab from a marker reaches its Rename and Remove buttons. As with clips, the
 * marker keeps those keys only when the focus came from the keyboard. Rename
 * and Remove are 24px targets (WCAG 2.5.8); their margin keeps the label's
 * height as it was.
 */

/**
 * Black or white, whichever reads better on the marker's colour. White on the
 * default blue was 3.7:1 at this size; the better of the two is never under 4.5:1.
 */
export function markerTextColor(color: string | undefined): string {
  const hex = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color ?? "")?.[1];
  if (!hex) return "#fff";
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = Number.parseInt(full.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Contrast with black is (L + 0.05) / 0.05, with white 1.05 / (L + 0.05).
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? "#000" : "#fff";
}

const markerButton = (root: ParentNode | null | undefined, id: string | null) =>
  root && id
    ? root.querySelector<HTMLElement>(`[data-marker="${CSS.escape(id)}"] [data-marker-button]`)
    : null;

/** The marker a key goes to from `id`, or the one that takes over when `id` is removed. */
function otherMarker(root: ParentNode, id: string, key: string): string | null {
  const clips = [...root.querySelectorAll<HTMLElement>("[data-marker]")].map((el) => ({
    id: el.dataset.marker ?? "",
    startTime: Number(el.dataset.markerTime) || 0,
    duration: 0,
  }));
  const row = [{ id: "markers", clips }];
  if (key === "remove") return navTarget(row, id, "ArrowRight") ?? navTarget(row, id, "ArrowLeft");
  return isClipNavKey(key) ? navTarget(row, id, key) : null;
}

interface MarkerIndicatorProps {
  marker: Marker;
  pixelsPerSecond: number;
  onSeek?: (time: number) => void;
  onRemove?: (markerId: string) => void;
  onUpdate?: (markerId: string, updates: Partial<Marker>) => void;
  /** This marker is the markers' one Tab stop. */
  isTabStop?: boolean;
  /** The marker took the focus, so it is the Tab stop from now on. */
  onFocusMarker?: (markerId: string) => void;
}

export const MarkerIndicator: React.FC<MarkerIndicatorProps> = ({
  marker,
  pixelsPerSecond,
  onSeek,
  onRemove,
  onUpdate,
  isTabStop,
  onFocusMarker,
}) => {
  const t = useTranslations("timeline.markers");
  const ta = useTranslations("timeline.a11y");
  const tp = useTranslations("timeline.markersPanel");
  // The focus is on the marker or one of its buttons, and came by keyboard.
  const [keyboardFocused, setKeyboardFocused] = React.useState(false);
  const [isHovered, setIsHovered] = React.useState(false);
  // The remove button showed on hover only, which a finger does not have. A
  // tap by a finger or pen shows it until the next press somewhere else.
  const [revealed, setRevealed] = React.useState(false);
  const [isEditing, setIsEditing] = React.useState(false);
  const [editedLabel, setEditedLabel] = React.useState(marker.label);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const pressTypeRef = React.useRef<string>("mouse");

  // The marker sits inside the scrolled lanes, so its place is its time alone.
  // Taking the scroll off too moved it left twice as fast as the clips.
  const x = marker.time * pixelsPerSecond;
  const active = isHovered || revealed || keyboardFocused;

  const tracksRoot = () => rootRef.current?.closest("[data-timeline-tracks]") ?? null;
  const focusOwnButton = () =>
    requestAnimationFrame(() => markerButton(tracksRoot(), marker.id)?.focus());

  /** Remove the marker, say so, and hand the focus to its neighbour. */
  const removeByKeyboard = () => {
    if (!onRemove) return;
    const root = tracksRoot();
    const next = root ? otherMarker(root, marker.id, "remove") : null;
    onRemove(marker.id);
    announceEdit(ta("markerRemoved", { name: marker.label }));
    requestAnimationFrame(() => markerButton(root, next)?.focus());
  };

  React.useEffect(() => {
    if (!revealed) return;
    const hide = (e: PointerEvent) => {
      const root = rootRef.current;
      if (root && e.target instanceof Node && root.contains(e.target)) return;
      setRevealed(false);
    };
    window.addEventListener("pointerdown", hide, true);
    return () => window.removeEventListener("pointerdown", hide, true);
  }, [revealed]);

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (pressTypeRef.current !== "mouse") setRevealed(true);
    if (onSeek) {
      onSeek(marker.time);
    }
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsEditing(true);
  };

  const handleRemove = (e: React.MouseEvent) => {
    e.stopPropagation();
    // `detail` is 0 for a click made with Enter or Space.
    if (e.detail === 0) {
      removeByKeyboard();
      return;
    }
    if (onRemove) {
      onRemove(marker.id);
    }
  };

  const handleButtonKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!keyboardFocused || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const root = tracksRoot();
    if (isClipNavKey(e.key)) {
      if (e.key === "ArrowUp" || e.key === "ArrowDown") return;
      e.preventDefault();
      e.stopPropagation();
      markerButton(root, root ? otherMarker(root, marker.id, e.key) : null)?.focus();
    } else if (e.key === "Enter") {
      // The click that follows seeks.
      announceEdit(ta("playheadAt", { time: spokenTime(marker.time) }));
    } else if (e.key === "F2") {
      e.preventDefault();
      e.stopPropagation();
      // No `onUpdate`: a read-only timeline.
      if (onUpdate) setIsEditing(true);
    } else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      removeByKeyboard();
    }
  };

  const handleLabelChange = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      if (onUpdate && editedLabel.trim()) {
        onUpdate(marker.id, { label: editedLabel.trim() });
      }
      setIsEditing(false);
      focusOwnButton();
    } else if (e.key === "Escape") {
      setEditedLabel(marker.label);
      setIsEditing(false);
      focusOwnButton();
    }
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: mouse hover/click on the marker's line; the keyboard uses the marker's own button (Enter seeks, F2 renames, Delete removes)
    <div
      ref={rootRef}
      data-marker={marker.id}
      data-marker-time={marker.time}
      onFocus={() => {
        onFocusMarker?.(marker.id);
        setKeyboardFocused(lastInputWasKeyboard());
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setKeyboardFocused(false);
      }}
      className="absolute top-0 bottom-0 flex flex-col items-center cursor-pointer z-20"
      style={{ left: `${x}px` }}
      // Hover is a mouse's. A finger's press sent mouseenter too, which showed
      // the button for as long as nothing else was touched.
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") setIsHovered(true);
      }}
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") setIsHovered(false);
      }}
      onPointerDown={(e) => {
        pressTypeRef.current = e.pointerType;
      }}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
    >
      <div
        className="w-0.5 h-full transition-opacity"
        style={{
          backgroundColor: marker.color,
          opacity: active ? 1 : 0.6,
        }}
      />

      <div
        className="absolute top-1 flex items-center gap-1 px-1.5 py-0.5 rounded text-9px font-medium whitespace-nowrap transition-all shadow-lg"
        style={{
          backgroundColor: marker.color,
          color: markerTextColor(marker.color),
          transform: active ? "scale(1.05)" : "scale(1)",
        }}
      >
        {isEditing && <Flag size={10} />}
        {isEditing ? (
          <input
            type="text"
            value={editedLabel}
            onChange={(e) => setEditedLabel(e.target.value)}
            onKeyDown={handleLabelChange}
            onBlur={() => {
              setEditedLabel(marker.label);
              setIsEditing(false);
            }}
            className="bg-transparent border-none outline-none text-inherit w-20 px-1"
            autoFocus
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <button
            type="button"
            data-marker-button
            data-clip-keys={keyboardFocused ? "marker" : undefined}
            tabIndex={isTabStop ? 0 : -1}
            aria-label={ta("marker", { name: marker.label, time: spokenTime(marker.time) })}
            aria-keyshortcuts="F2 Delete"
            // The padding makes the target 24px tall; the margin takes it back out of the layout.
            className="flex items-center gap-1 rounded-sm py-1.5 -my-1.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text-primary"
            onKeyDown={handleButtonKeyDown}
            // Space stays Play/Pause, as on a clip: it does not press the marker.
            onKeyUp={(e) => {
              if (e.key === " ") e.preventDefault();
            }}
          >
            <Flag size={10} />
            <span>{marker.label}</span>
          </button>
        )}
        {keyboardFocused && !isEditing && onUpdate && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setIsEditing(true);
            }}
            className="ml-0.5 -my-1.5 inline-flex size-6 shrink-0 items-center justify-center hover:bg-gray-a5 rounded transition-colors focus-visible:outline-2 focus-visible:outline-text-primary"
            title={tp("edit")}
            aria-label={tp("edit")}
          >
            <Pencil size={10} />
          </button>
        )}
        {active && onRemove && (
          <button
            type="button"
            onClick={handleRemove}
            className="ml-0.5 -my-1.5 inline-flex size-6 shrink-0 items-center justify-center hover:bg-gray-a5 rounded transition-colors focus-visible:outline-2 focus-visible:outline-text-primary"
            title={t("removeMarker")}
            aria-label={t("removeMarker")}
          >
            <X size={10} />
          </button>
        )}
      </div>
    </div>
  );
};
