import React, { useRef, useCallback, useEffect, useState, useMemo } from "react";
import { useTranslations } from "use-intl";
import type {
  Keyframe,
  Track,
  TextClip,
  ShapeClip,
  SVGClip,
  StickerClip,
  LottieClip,
  PluginClip,
} from "@actioneditor/core";
import { ClipComponent } from "./ClipComponent";
import { TextClipComponent } from "./TextClipComponent";
import { ShapeClipComponent } from "./ShapeClipComponent";
import {
  Scene3DClipComponent,
  type Scene3DTimelineClip,
} from "./Scene3DClipComponent";
import { KeyframeTrack } from "./KeyframeTrack";
import type { KeyframeRow } from "./keyframe-rows";
import { TrackAddButton, useSceneUnderTime } from "./TrackAddButton";
import { calculateSnap } from "./utils";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";
import { toast } from "../../stores/notification-store";
import { importLocalFile } from "../../services/local-media-persist";
import { placedMessage, droppedClipLength, placeMediaOnLane } from "./media-drop";
import { addCaptionFile, dropPanel, isCaptionFile } from "./timeline-drops";
import { useAiRecipes } from "../ai-scene-ext";
import { groupSpan } from "@/lib/ai-scene/group";
import { insertGraphic } from "../motion/insert-graphic";
import { parseDropPayload } from "../motion/panel-model";
import { SOURCE_FILE_DRAG_TYPE } from "../../services/source-timeline-add";
import { dropSourceFile } from "../SourceAddToTimelineButton";

type GraphicClipUnion = ShapeClip | SVGClip | StickerClip | LottieClip | PluginClip;

const NO_KEYFRAME_ROWS: readonly KeyframeRow<Keyframe>[] = [];
const NO_KEYFRAME_KEYS: string[] = [];

interface TrackLaneProps {
  track: Track;
  allTracks: Track[];
  pixelsPerSecond: number;
  selectedClipIds: string[];
  textClips: TextClip[];
  shapeClips: GraphicClipUnion[];
  trackHeights: Map<string, number>;
  timelineRef: React.RefObject<HTMLDivElement>;
  onSelectClip: (clipId: string, addToSelection: boolean) => void;
  onDropMedia: (trackId: string, mediaId: string, startTime: number) => void;
  onMoveClip: (
    clipId: string,
    newStartTime: number,
    targetTrackId?: string,
  ) => void;
  onMoveTextClip: (clipId: string, newStartTime: number) => void;
  onSnapIndicator: (time: number | null) => void;
  onTrimClip?: (
    clipId: string,
    edge: "left" | "right",
    newTime: number,
  ) => void;
  onTrimTextClip: (
    clipId: string,
    edge: "left" | "right",
    newTime: number,
  ) => void;
  onTrimShapeClip: (
    clipId: string,
    edge: "left" | "right",
    newTime: number,
  ) => void;
  /** Scene/object clips for this lane; they live in SceneEngine, not track.clips. */
  scene3dClips?: Scene3DTimelineClip[];
  scrollX: number;
  /** The clip area's height; expanded keyframe rows add to it underneath. */
  trackHeight: number;
  onResizeTrack: (trackId: string, newHeight: number) => void;
  /** This track's keyframe rows (`trackKeyframeRows`), drawn when expanded. */
  keyframeRows?: readonly KeyframeRow<Keyframe>[];
  onKeyframeSelect?: (
    clipId: string,
    keyframeId: string,
    addToSelection: boolean,
  ) => void;
  onKeyframeMove?: (clipId: string, keyframeId: string, newTime: number) => void;
  onKeyframeDelete?: (clipId: string, keyframeId: string) => void;
  onKeyframeOpen?: (
    clipId: string,
    keyframeId: string,
    pointerType: string,
  ) => void;
  /** `keyframeKey(clipId, keyframeId)` of the selected markers. */
  selectedKeyframeKeys?: string[];
}

export const TrackLane: React.FC<TrackLaneProps> = ({
  track,
  allTracks,
  pixelsPerSecond,
  selectedClipIds,
  textClips,
  shapeClips,
  trackHeights,
  timelineRef,
  onSelectClip,
  onDropMedia,
  onMoveClip,
  onMoveTextClip,
  onSnapIndicator,
  onTrimClip,
  onTrimTextClip,
  onTrimShapeClip,
  scene3dClips,
  scrollX,
  trackHeight,
  onResizeTrack,
  keyframeRows = NO_KEYFRAME_ROWS,
  onKeyframeSelect,
  onKeyframeMove,
  onKeyframeDelete,
  onKeyframeOpen,
  selectedKeyframeKeys = NO_KEYFRAME_KEYS,
}) => {
  const t = useTranslations("timeline.lane");
  const tDialogs = useTranslations("editorDialogs.trackLane");
  const ta = useTranslations("timeline.a11y");
  const { isTrackExpanded, playheadPosition } = useTimelineStore();
  const isExpanded = isTrackExpanded(track.id);
  const { snapSettings } = useUIStore();
  const [isDragOver, setIsDragOver] = useState(false);
  const [isResizing, setIsResizing] = useState(false);
  const laneRef = useRef<HTMLDivElement>(null);
  const resizeStartY = useRef<number>(0);
  const resizeStartHeight = useRef<number>(0);
  // The press doing the resize; a second finger is ignored.
  const resizePointerId = useRef<number>(-1);

  const { aiScenes } = useAiRecipes();

  const trackClipIds = useMemo(
    () => track.clips.map((clip) => clip.id),
    [track.clips],
  );

  /**
   * AI Scene groups that live on this lane, with the span their hops cover.
   *
   * The bracket is drawn even for a one-hop scene: that is what tells the user
   * this MP4 is a scene they can grow and regenerate rather than plain footage.
   */
  const sceneGroups = useMemo(() => {
    const byId = new Map(track.clips.map((clip) => [clip.id, clip]));
    const groups: Array<{
      sceneId: string;
      start: number;
      end: number;
      selected: boolean;
    }> = [];
    for (const [sceneId, scene] of Object.entries(aiScenes)) {
      const hops = scene.clipIds
        .map((clipId) => byId.get(clipId))
        .filter((clip): clip is NonNullable<typeof clip> => Boolean(clip))
        .map((clip) => ({
          clipId: clip.id,
          startTime: clip.startTime,
          duration: clip.duration,
        }));
      const span = groupSpan(hops);
      if (span) {
        groups.push({
          sceneId,
          ...span,
          // Selecting one hop lights the whole run, since that is the unit the
          // Inspector is about to open.
          selected: hops.some((hop) => selectedClipIds.includes(hop.clipId)),
        });
      }
    }
    return groups;
  }, [aiScenes, track.clips, selectedClipIds]);

  const sceneAtPlayhead = useSceneUnderTime(trackClipIds, playheadPosition);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);

      // A row dragged from Sources: the add its Add to timeline button makes,
      // at the time under the pointer, placed on this row as a library tile
      // dropped here is (SourceAddToTimelineButton.tsx). Read only now: the
      // drag itself imported nothing.
      const sourceRow = e.dataTransfer.getData(SOURCE_FILE_DRAG_TYPE);
      if (sourceRow) {
        const rect = laneRef.current?.getBoundingClientRect();
        if (!rect) return;
        const x = e.clientX - rect.left + scrollX;
        const rawTime = Math.max(0, x / pixelsPerSecond);
        const snapResult = calculateSnap(
          rawTime,
          "",
          allTracks,
          playheadPosition,
          snapSettings,
          pixelsPerSecond,
        );
        dropSourceFile(sourceRow, { start: snapResult.time, lane: track.id });
        return;
      }

      // A panel's add button (the presenter's), at the time under the pointer.
      {
        const rect = laneRef.current?.getBoundingClientRect();
        const x = rect ? e.clientX - rect.left + scrollX : 0;
        const time = calculateSnap(Math.max(0, x / pixelsPerSecond), "", allTracks, playheadPosition, snapSettings, pixelsPerSecond).time;
        if (dropPanel(e.dataTransfer, time)) return;
      }

      // External OS file drop (e.g. from Windows Explorer)
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        const rect = laneRef.current?.getBoundingClientRect();
        if (!rect) return;
        const x = e.clientX - rect.left + scrollX;
        const rawTime = Math.max(0, x / pixelsPerSecond);
        const snapResult = calculateSnap(
          rawTime,
          "",
          allTracks,
          playheadPosition,
          snapSettings,
          pixelsPerSecond,
        );
        // Several files at once go end to end from the drop, in the order
        // given, rather than all at the drop's time on top of each other.
        let at = snapResult.time;
        for (const file of Array.from(e.dataTransfer.files)) {
          try {
            // A caption file adds its captions, later by the drop's time.
            if (isCaptionFile(file)) {
              await addCaptionFile(file, snapResult.time);
              continue;
            }
            // The track "+" Upload's import, which starts the upload the saved
            // template needs (services/local-media-persist.ts). Not refused for
            // want of sound on an audio lane: a file this lane cannot hold goes
            // to a row that can, and the toast says which and why (media-drop.ts).
            const newItem = await importLocalFile(file);
            if (newItem) {
              const placed = await placeMediaOnLane(track.id, newItem.id, at);
              if (placed.ok) {
                at += droppedClipLength(newItem);
                toast.success(t("addedTo", { track: placed.trackName ?? track.name }), placedMessage(file.name, placed));
              } else {
                toast.error(t("couldNotAddFile", { name: file.name }), placed.error || t("clipCouldNotBeAdded"));
              }
            }
          } catch (err) {
            console.error("[TrackLane] External file drop failed:", err);
          }
        }
        return;
      }

      // Internal drag from assets panel
      try {
        const rawData = e.dataTransfer.getData("application/json");
        if (!rawData) return;

        const payload = parseDropPayload(rawData);
        if (!payload) return;

        const rect = laneRef.current?.getBoundingClientRect();
        if (rect) {
          const x = e.clientX - rect.left + scrollX;
          const rawTime = Math.max(0, x / pixelsPerSecond);
          const snapResult = calculateSnap(
            rawTime,
            "",
            allTracks,
            playheadPosition,
            snapSettings,
            pixelsPerSecond,
          );
          if (payload.type === "graphic") {
            // A tile from the Motion graphics panel: the insert lays out its own track(s).
            void insertGraphic({
              kind: payload.kind,
              values: payload.values,
              atTime: snapResult.time,
            })
              .then((res) => {
                if (!res.ok) toast.error(t("motionGraphics"), res.error || t("couldNotInsertGraphic"));
              })
              .catch((err: unknown) => {
                toast.error(t("motionGraphics"), err instanceof Error ? err.message : String(err));
              });
            return;
          }
          onDropMedia(track.id, payload.mediaId, snapResult.time);
        }
      } catch {
        // Silently ignore parse errors
      }
    },
    [track.id, track.name, pixelsPerSecond, scrollX, onDropMedia, t],
  );

  // The resize handle followed mouse events only, so a finger on it scrolled
  // the timeline. It follows pointer events now, and is `touch-action: none`:
  // a finger dragging it resizes the track as the mouse does.
  const handleResizeStart = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary) return;
      resizePointerId.current = e.pointerId;
      setIsResizing(true);
      resizeStartY.current = e.clientY;
      resizeStartHeight.current = trackHeight;
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
    },
    [trackHeight],
  );

  // The mouse event a press also sends: as before, it starts no text
  // selection and no box selection in the lanes.
  const handleResizeMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  useEffect(() => {
    if (!isResizing) return;
    const pointerId = resizePointerId.current;

    const handlePointerMove = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      const deltaY = e.clientY - resizeStartY.current;
      const newHeight = resizeStartHeight.current + deltaY;
      onResizeTrack(track.id, newHeight);
    };

    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      setIsResizing(false);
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
  }, [isResizing, track.id, onResizeTrack]);

  // The track's clips as a one-row grid for screen readers.
  // The two wrappers fill the lane and
  // take no pointer events, so layout, drags and drops are as they were; the
  // lane's buttons and overlays stay outside, where a grid may not own them.
  const clipRow = (clips: React.ReactNode[]) =>
    clips.length > 0 ? (
      <div
        role="grid"
        aria-label={ta("trackGrid", { name: track.name })}
        className="absolute inset-0 pointer-events-none"
      >
        {/* biome-ignore lint/a11y/useFocusableInteractive: in a grid the cells take the focus, one at a time; a focusable row would add a Tab stop per track. */}
        <div role="row" className="absolute inset-0 pointer-events-none">
          {clips}
        </div>
      </div>
    ) : (
      clips
    );

  return (
    <div className="relative" data-track-row={track.id}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: media drop target; the keyboard adds media with Add to timeline (or Enter) on a library file, then Move to time / Move to track */}
      <div
        ref={laneRef}
        data-track-lane={track.id}
        style={{ height: trackHeight }}
        className={`border-b border-border/50 relative transition-colors group/lane ${
          isDragOver
            ? "bg-primary/10 border-primary/30"
            : "bg-background-secondary/20"
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {clipRow([
          ...track.clips
          .filter((clip) => !textClips.some((tc) => tc.id === clip.id))
          .filter((clip) => !shapeClips.some((sc) => sc.id === clip.id))
          .map((clip) => (
            <ClipComponent
              key={clip.id}
              clip={clip}
              track={track}
              allTracks={allTracks}
              pixelsPerSecond={pixelsPerSecond}
              isSelected={selectedClipIds.includes(clip.id)}
              trackHeights={trackHeights}
              timelineRef={timelineRef}
              onSelect={onSelectClip}
              onMoveClip={onMoveClip}
              onSnapIndicator={onSnapIndicator}
              onTrimClip={onTrimClip}
            />
          )),
          ...textClips.map((textClip) => (
          <TextClipComponent
            key={textClip.id}
            textClip={textClip}
            pixelsPerSecond={pixelsPerSecond}
            isSelected={selectedClipIds.includes(textClip.id)}
            onSelect={onSelectClip}
            onTrim={onTrimTextClip}
            onMoveClip={onMoveTextClip}
          />
          )),
          ...shapeClips.map((shapeClip) => (
          <ShapeClipComponent
            key={shapeClip.id}
            shapeClip={shapeClip}
            pixelsPerSecond={pixelsPerSecond}
            isSelected={selectedClipIds.includes(shapeClip.id)}
            onSelect={onSelectClip}
            onTrim={onTrimShapeClip}
            onMoveClip={onMoveClip}
          />
          )),
          ...(scene3dClips ?? []).map((entry) => (
          <Scene3DClipComponent
            key={entry.clip.id}
            entry={entry}
            pixelsPerSecond={pixelsPerSecond}
            isSelected={selectedClipIds.includes(entry.clip.id)}
            onSelect={onSelectClip}
            trackId={track.id}
          />
          )),
        ])}
        {/* AI Scene brackets: the hops inside one of these move as a unit. */}
        {sceneGroups.map((group) => (
          <div
            key={`scene-${group.sceneId}`}
            className={`absolute top-0.5 bottom-0.5 rounded-md border pointer-events-none z-0 transition-colors ${
              group.selected
                ? "border-fuchsia-8 bg-fuchsia-9/15"
                : "border-fuchsia-8/50 bg-fuchsia-9/5"
            }`}
            style={{
              left: `${group.start * pixelsPerSecond}px`,
              width: `${Math.max(4, (group.end - group.start) * pixelsPerSecond)}px`,
            }}
          >
            <span className="absolute -top-px left-1 text-8px font-semibold uppercase tracking-wider text-fuchsia-11/80 leading-none">
              {tDialogs("aiScene")}
            </span>
          </div>
        ))}

        {/*
          Both `+`s fade in with the lane. Always-on chips at every group edge
          would read as content on a busy timeline.
        */}
        <div className="opacity-0 group-hover/lane:opacity-100 focus-within:opacity-100 transition-opacity">
          {sceneGroups.map((group) => (
            <TrackAddButton
              key={`scene-plus-${group.sceneId}`}
              track={track}
              time={group.end}
              variant="group-end"
              sceneId={group.sceneId}
              left={group.end * pixelsPerSecond}
            />
          ))}
          <TrackAddButton
            track={track}
            time={playheadPosition}
            variant="playhead"
            sceneId={sceneAtPlayhead}
            left={playheadPosition * pixelsPerSecond}
          />
        </div>

        {isDragOver && (
          <div className="absolute inset-0 border-2 border-dashed border-primary/50 rounded pointer-events-none flex items-center justify-center">
            <span className="text-1 text-primary bg-background/80 px-2 py-1 rounded">
              {t("dropToAdd")}
            </span>
          </div>
        )}
      </div>
      {/*
        The clip area's bottom edge resizes the clip area, expanded or not.
        Under a finger it is 8px, still inside the lane; a mouse keeps 4px.
      */}
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: pointer drag to resize the track; the keyboard sets the height with Height in the track header's Options menu */}
      <div
        className={`absolute left-0 right-0 h-1 pointer-coarse:h-2 pointer-coarse:-translate-y-1 touch-none cursor-row-resize hover:bg-primary/50 transition-colors z-10 ${
          isResizing ? "bg-primary" : ""
        }`}
        style={{ top: trackHeight - 4 }}
        onPointerDown={handleResizeStart}
        onMouseDown={handleResizeMouseDown}
      />
      {isExpanded && keyframeRows.length > 0 && (
        <KeyframeTrack
          rows={keyframeRows}
          pixelsPerSecond={pixelsPerSecond}
          onKeyframeSelect={onKeyframeSelect ?? (() => {})}
          onKeyframeMove={onKeyframeMove ?? (() => {})}
          onKeyframeDelete={onKeyframeDelete ?? (() => {})}
          onKeyframeOpen={onKeyframeOpen}
          selectedKeyframeKeys={selectedKeyframeKeys}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        />
      )}
    </div>
  );
};
