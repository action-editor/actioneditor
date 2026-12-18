import React, { useState, useRef, useEffect } from "react";
import { useTranslations } from "use-intl";
import { ArrowDown, ArrowUp, Eye, EyeOff, Volume2, Lock, MoreVertical, MoveVertical, Trash2, ChevronDown, ChevronRight, Pencil } from "lucide-react";
import type { Keyframe, Track } from "@actioneditor/core";
import { trackHasAudio } from "../../services/caption-generation";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { TrackAddButton, useSceneUnderTime } from "./TrackAddButton";
import { TrackCaptionButton } from "./TrackCaptionButton";
import { getTrackInfo } from "./utils";
import type { KeyframeRow } from "./keyframe-rows";
import { KeyframeRowLabels } from "./KeyframeRowLabels";
import { trackHeaderHoldTarget } from "./track-touch-reorder";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
} from "@actioneditor/ui";
import { announceEdit } from "./announce";
import { useTimelineReadOnly } from "./read-only";

// The header's menu also
// reorders the track (Move up, Move down) and sets its height, the two things
// only a drag did; and a button opens that menu, since a right click is not
// something a keyboard has here. Under a finger it takes no touch (it is
// unseen until focused, and would be a hidden target over the track's name);
// a keyboard attached to a phone or tablet still reaches and presses it.

/** The heights the menu offers; a drag of the lane's edge still gives any height. */
const TRACK_HEIGHTS = [
  ["heightSmall", 48],
  ["heightMedium", 80],
  ["heightLarge", 120],
  ["heightExtraLarge", 160],
] as const;

interface TrackHeaderProps {
  track: Track;
  index: number;
  onDragStart: (e: React.DragEvent, trackId: string) => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent, targetTrackId: string) => void;
  keyframeCount?: number;
  /**
   * The track's keyframe rows (`trackKeyframeRows`). Expanded, their names sit
   * under the header box, row for row with the lane's.
   */
  keyframeRows?: readonly KeyframeRow<Keyframe>[];
}

export const TrackHeader: React.FC<TrackHeaderProps> = ({
  track,
  index,
  onDragStart,
  onDragOver,
  onDrop,
  keyframeCount = 0,
  keyframeRows,
}) => {
  const t = useTranslations("timeline.trackHeader");
  const ta = useTranslations("timeline.a11y");
  const { lockTrack, hideTrack, muteTrack, removeTrack, renameTrack } = useProjectStore();
  const trackCount = useProjectStore((s) => s.project.timeline.tracks.length);
  const setTrackHeightById = useTimelineStore((s) => s.setTrackHeightById);
  const readOnly = useTimelineReadOnly((s) => s.readOnly);
  const headerRef = useRef<HTMLDivElement>(null);
  const name = track.name || getTrackInfo(track, index).label;

  /** Move the track one row, say so, and keep the focus on its menu button. */
  const moveTrack = async (direction: -1 | 1) => {
    const store = useProjectStore.getState();
    const at = store.project.timeline.tracks.findIndex((other) => other.id === track.id);
    const to = at + direction;
    if (at < 0 || to < 0 || to >= store.project.timeline.tracks.length) return;
    await store.reorderTrack(track.id, to);
    announceEdit(ta(direction < 0 ? "trackMovedUp" : "trackMovedDown", { name }));
    // The row was drawn again in its new place, which drops the focus.
    requestAnimationFrame(() =>
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLElement>(`[data-track-header="${CSS.escape(track.id)}"] [data-track-menu]`)
          ?.focus(),
      ),
    );
  };

  /** Open the header's menu from its button, where a right click would. */
  const openMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const at = e.currentTarget.getBoundingClientRect();
    headerRef.current?.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: at.left,
        clientY: at.bottom,
        button: 2,
      }),
    );
  };
  const mediaItems = useProjectStore((s) => s.project.mediaLibrary.items);
  const { isTrackExpanded, toggleTrackExpanded, getTrackHeight } = useTimelineStore();
  const playheadPosition = useTimelineStore((s) => s.playheadPosition);
  const isExpanded = isTrackExpanded(track.id);
  const sceneAtPlayhead = useSceneUnderTime(
    React.useMemo(() => track.clips.map((clip) => clip.id), [track.clips]),
    playheadPosition,
  );

  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(track.name);
  const inputRef = useRef<HTMLInputElement>(null);

  const trackInfo = getTrackInfo(track, index);
  const TrackIcon = trackInfo.icon;
  const isVisual =
    track.type === "video" ||
    track.type === "image" ||
    track.type === "text" ||
    track.type === "graphics" ||
    track.type === "captions" ||
    track.type === "presenter" ||
    track.type === "background";
  // A captions track gets the button as its settings; a media track gets it
  // once there is something on the lane worth transcribing.
  const canCaption =
    track.type === "captions" || trackHasAudio(track, mediaItems);

  const handleRemoveTrack = async () => {
    await removeTrack(track.id);
  };

  const startRename = () => {
    setRenameValue(track.name);
    setIsRenaming(true);
  };

  const commitRename = () => {
    renameTrack(track.id, renameValue || track.name);
    setIsRenaming(false);
  };

  const cancelRename = () => {
    setRenameValue(track.name);
    setIsRenaming(false);
  };

  useEffect(() => {
    if (isRenaming) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [isRenaming]);

  // A finger on the header's name or icon: the names column picks the track
  // up after a hold (track-touch-reorder.ts), and lets go of it into this
  // header's menu when it does not move. While that finger is down the
  // header's own long-press reactions stand down: the menu's 700 ms timer
  // (it skips a press whose default is prevented), the browser's long-press
  // menu event, and a native drag of the header.
  const touchPressRef = useRef<number | null>(null);
  // Forgets the press and its window listeners: on its release, on the next
  // press, or when the header goes away mid-press.
  const endTouchPressRef = useRef<(() => void) | null>(null);
  useEffect(() => () => endTouchPressRef.current?.(), []);
  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.pointerType !== "touch" || !e.isPrimary) return;
    if (!trackHeaderHoldTarget(e.target)) return;
    e.preventDefault();
    endTouchPressRef.current?.();
    const pointerId = e.pointerId;
    touchPressRef.current = pointerId;
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) endPress();
    };
    const endPress = () => {
      if (touchPressRef.current === pointerId) touchPressRef.current = null;
      if (endTouchPressRef.current === endPress) endTouchPressRef.current = null;
      window.removeEventListener("pointerup", onEnd, true);
      window.removeEventListener("pointercancel", onEnd, true);
    };
    endTouchPressRef.current = endPress;
    window.addEventListener("pointerup", onEnd, true);
    window.addEventListener("pointercancel", onEnd, true);
  };
  const handleContextMenu = (e: React.MouseEvent) => {
    // The browser's, while a finger holds the header. The one the column
    // sends after a hold comes once the finger is up, and is not trusted.
    if (touchPressRef.current !== null && e.nativeEvent.isTrusted) {
      e.preventDefault();
    }
  };

  return (
    <>
    <ContextMenu>
      <ContextMenuTrigger asChild>
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer and HTML5 drag to reorder tracks, and right-click menu; the keyboard reaches the same menu (Rename, Move up/down, Height) from the header's Options button */}
        <div
          ref={headerRef}
          data-track-header={track.id}
          draggable={!isRenaming}
          onPointerDown={handlePointerDown}
          onContextMenu={handleContextMenu}
          onDragStart={(e) => {
            // A finger moves the track by holding it (Timeline.tsx), not by
            // the browser's drag.
            if (touchPressRef.current !== null) {
              e.preventDefault();
              return;
            }
            onDragStart(e, track.id);
          }}
          onDragOver={onDragOver}
          onDrop={(e) => onDrop(e, track.id)}
          style={{ height: getTrackHeight(track.id) }}
          className={`border-b border-border flex flex-col justify-between py-2 px-3 relative group transition-colors cursor-grab active:cursor-grabbing ${
            track.hidden ? "opacity-50" : ""
          } ${
            track.locked ? "bg-background-secondary/50" : "bg-background-tertiary"
          }`}
        >
          {/* The 144px column fits icon, name and badge; the hover "+" floats over
              the end of the name instead of taking a slot it did not have. */}
          <div className="flex items-center gap-1.5 min-w-0">
            {keyframeCount > 0 && (
              <button
                onClick={(e) => { e.stopPropagation(); toggleTrackExpanded(track.id); }}
                className="shrink-0 p-0.5 rounded transition-colors hover:bg-background-elevated text-text-muted"
                title={isExpanded ? t("collapseKeyframes") : t("expandKeyframes")}
              >
                {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
            )}
            <div className={`w-5 h-5 rounded flex items-center justify-center shrink-0 ${trackInfo.bgLight}`}>
              <TrackIcon size={12} className={trackInfo.textColor} />
            </div>
            {isRenaming ? (
              <input
                ref={inputRef}
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitRename();
                  if (e.key === "Escape") cancelRename();
                  e.stopPropagation();
                }}
                onClick={(e) => e.stopPropagation()}
                className="text-11px font-semibold bg-background-elevated border border-primary/50 rounded px-1 w-ui-70 outline-none text-text-primary"
              />
            ) : (
              // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: double-click to rename; the keyboard renames with Rename in the header's Options menu
              <span
                className="min-w-0 text-11px font-semibold truncate text-text-primary"
                onDoubleClick={startRename}
              >
                {track.name || trackInfo.label}
              </span>
            )}
            {keyframeCount > 0 && (
              <span className="shrink-0 text-8px text-text-muted bg-background-elevated px-1 py-0.5 rounded">
                {keyframeCount}
              </span>
            )}
            {/*
              Same action as the lane's playhead +, reachable when the playhead
              has been scrolled out of view. The header is already tight, so it
              only appears on hover.
            */}
            <div className="absolute right-1.5 top-1.5 z-10 flex items-center justify-center w-5 h-5 rounded-full bg-background-tertiary opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
              <TrackAddButton
                track={track}
                time={playheadPosition}
                variant="header"
                sceneId={sceneAtPlayhead}
              />
            </div>
            {!readOnly && (
              <button
                type="button"
                data-track-menu
                onClick={openMenu}
                aria-haspopup="menu"
                aria-label={ta("trackOptions", { name })}
                title={ta("trackOptions", { name })}
                className="absolute right-7 top-1.5 z-10 flex items-center justify-center w-5 h-5 rounded-full bg-background-tertiary text-text-muted hover:text-text-primary opacity-0 group-hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-text-primary transition-opacity pointer-coarse:pointer-events-none"
              >
                <MoreVertical size={12} />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1 text-text-secondary">
            {isVisual && (
              <button
                onClick={(e) => { e.stopPropagation(); hideTrack(track.id, !track.hidden); }}
                className={`p-1 rounded transition-colors ${
                  track.hidden
                    ? "text-yellow-11 bg-yellow-9/10"
                    : "text-text-muted hover:bg-background-elevated hover:text-text-primary"
                }`}
                title={track.hidden ? t("showTrack") : t("hideTrack")}
              >
                {track.hidden ? <EyeOff size={12} /> : <Eye size={12} />}
              </button>
            )}
            {track.type !== "image" && track.type !== "text" && track.type !== "graphics" && track.type !== "captions" && track.type !== "background" && (
              <button
                onClick={(e) => { e.stopPropagation(); muteTrack(track.id, !track.muted); }}
                className={`p-1 rounded transition-colors ${
                  track.muted
                    ? "text-red-11 bg-red-9/10"
                    : "text-text-muted hover:bg-background-elevated hover:text-text-primary"
                }`}
                title={track.muted ? t("unmute") : t("mute")}
              >
                <Volume2 size={12} />
              </button>
            )}
            {canCaption && <TrackCaptionButton track={track} />}
            <button
              onClick={(e) => { e.stopPropagation(); lockTrack(track.id, !track.locked); }}
              className={`p-1 rounded transition-colors ${
                track.locked
                  ? "text-yellow-11 bg-yellow-9/10"
                  : "text-text-muted hover:bg-background-elevated hover:text-text-primary"
              }`}
              title={track.locked ? t("unlock") : t("lock")}
            >
              <Lock size={12} />
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); handleRemoveTrack(); }}
              className="p-1 rounded transition-colors hover:bg-red-10/20 text-red-11/50 hover:text-red-11"
              title={t("deleteTrack")}
            >
              <Trash2 size={12} />
            </button>
          </div>

          <div
            className={`absolute left-0 top-0 w-1 h-full ${trackInfo.color} opacity-60 group-hover:opacity-100 transition-opacity`}
          />
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-ui-160">
        <ContextMenuItem onClick={startRename}>
          <Pencil className="mr-2 h-4 w-4" />
          {t("renameTrackMenu")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={index === 0} onClick={() => moveTrack(-1)}>
          <ArrowUp className="mr-2 h-4 w-4" />
          {ta("moveTrackUp")}
        </ContextMenuItem>
        <ContextMenuItem disabled={index >= trackCount - 1} onClick={() => moveTrack(1)}>
          <ArrowDown className="mr-2 h-4 w-4" />
          {ta("moveTrackDown")}
        </ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <MoveVertical className="mr-2 h-4 w-4" />
            {ta("trackHeight")}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuRadioGroup
              value={String(getTrackHeight(track.id))}
              onValueChange={(value) => setTrackHeightById(track.id, Number(value))}
            >
              {TRACK_HEIGHTS.map(([key, height]) => (
                <ContextMenuRadioItem key={key} value={String(height)}>
                  {ta(key)}
                </ContextMenuRadioItem>
              ))}
            </ContextMenuRadioGroup>
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSeparator />
        <ContextMenuItem
          onClick={handleRemoveTrack}
          className="text-red-11 focus:text-red-11 hover:text-red-11"
        >
          <Trash2 className="mr-2 h-4 w-4" />
          {t("deleteTrackMenu")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
    {isExpanded && keyframeRows && keyframeRows.length > 0 && (
      <KeyframeRowLabels
        track={track}
        rows={keyframeRows}
        onDragOver={onDragOver}
        onDrop={(e) => onDrop(e, track.id)}
      />
    )}
    </>
  );
};
