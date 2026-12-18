import {
	type Clip,
	readClipSpeed,
	sceneEngine,
	type Track,
	type TrackTypeId,
} from "@actioneditor/core";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
	IconButton,
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@actioneditor/ui";
import { useTranslations } from "use-intl";
import {
	ChevronDown,
	ChevronDown as ChevronDownIcon,
	ChevronsDown,
	ChevronUp,
  Layers,
	Magnet,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Plus,
	Redo2,
  Rows2,
	Rows3,
	Scissors,
	Trash2,
	LayoutTemplate,
	Undo2,
} from "lucide-react";
import React, {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { findSceneForClip } from "@/lib/ai-scene/group";
import { getPlaybackBridge } from "../bridges/playback-bridge";
import {
	moveAiSceneBy,
	removeAiSceneHop,
	syncHopDurationFromTimeline,
} from "../services/ai-scene-actions";
import { useEngineStore } from "../stores/engine-store";
import {
	type ExtendTrimPlanned,
	planClipExtendTrim,
	runClipExtendTrim,
} from "../services/extend-trim";
import { importLocalFile, watchStrayFileDrops } from "../services/local-media-persist";
import { SOURCE_FILE_DRAG_TYPE } from "../services/source-timeline-add";
import { dropSourceFile } from "./SourceAddToTimelineButton";
import { forwardScrollToLanes } from "./timeline/forward-scroll";
import { holdToBoxSelect } from "./timeline/lane-touch-box";
import { trackReorderHold } from "./timeline/track-touch-reorder";
import { droppedClipLength, placeMediaOnLane } from "./timeline/media-drop";
import { focusClip, useClipRover } from "./timeline/clip-focus";
import { addCaptionFile, addModelAt, dropPanel, isCaptionFile } from "./timeline/timeline-drops";
import { TRIM_END_EVENT } from "./timeline/clip-nav";
import { TracksRegion } from "./timeline/TracksRegion";
import { PlayheadSlider } from "./timeline/PlayheadSlider";
import { MoveToTimeDialog, registerClipMover } from "./timeline/ClipMoveMenu";
import { setTimelineReadOnly } from "./timeline/read-only";
import { captionMovedTo } from "./timeline/caption-move";
import { shortcutLabel } from "../services/keyboard-shortcuts";
import {
	readEngineClipTiming,
	recordEngineHandleTrim,
	recordHandleTrim,
	writeEngineClipTiming,
} from "../services/trim-history";
import { toast, useNotificationStore } from "../stores/notification-store";
import { useProjectStore } from "../stores/project-store";
import { useTimelineStore } from "../stores/timeline-store";
import { useUIStore } from "../stores/ui-store";
import { useCondenseLevel } from "../hooks/useCondenseLevel";
import { getLayoutMode } from "../hooks/useResponsiveLayout";
import { useAiRecipes } from "./ai-scene-ext";
import { openInspectorSection } from "./inspector/open-section";
import { TemplateComponentsModal } from "./TemplateComponentsModal";
import { KeyframePopover, keyframeAnchorKey } from "./timeline/KeyframePopover";
import {
	keyframeKey,
	keyframeRowsCount,
	layoutTrackRows,
	trackClipAreasBetween,
	trackKeyframeRows,
	withKeyframeTime,
	withoutKeyframe,
} from "./timeline/keyframe-rows";
import {
  ADD_TRACK_MENU,
  BeatMarkerOverlay,
  CaptionsLane,
  formatTimecode,
  getTrackInfo,
	MarkerIndicator,
	Playhead,
  type Scene3DTimelineClip,
	TimeRuler,
	TRACK_TYPE_UI,
	TrackHeader,
	TrackLane,
} from "./timeline/index";

/** `134` → `2:14`. Toast copy, so it reads like a duration, not a timecode. */
function formatSeconds(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export interface TimelineProps {
  /**
   * Toggles the timeline between its current height and the tallest height the
   * editor allows. Owned by the parent because the parent owns the height.
   */
  onToggleMaximize?: () => void;
  isMaximized?: boolean;
  /** Parent-owned dock: expanded shows tracks; collapsed is the toolbar strip. */
  dock?: "expanded" | "collapsed" | "hidden";
  onCollapse?: () => void;
  onExpand?: () => void;
  onHide?: () => void;
  /** Playback and scrubbing stay on. Clip moves, trims, and toolbar edits no-op. */
  readOnly?: boolean;
}

export const Timeline: React.FC<TimelineProps> = ({
  onToggleMaximize,
  isMaximized = false,
  dock = "expanded",
  onCollapse,
  onExpand,
  onHide,
  readOnly = false,
}) => {
  const t = useTranslations("timeline.toolbar");
  const ta = useTranslations("timeline.a11y");
  const containerRef = useRef<HTMLDivElement>(null);
  const tracksRef = useRef<HTMLDivElement>(null);
  // A track picked up by a finger (timeline/track-touch-reorder.ts), and the
  // track it is over. The mouse moves tracks with HTML5 drag and drop.
  const [touchReorder, setTouchReorder] = useState<{
    trackId: string;
    overId: string;
  } | null>(null);

  // The track-name column scrolls nothing itself (it follows the lanes with a
  // transform), so wheel, trackpad and finger scrolling over it go to the
  // lanes (timeline/forward-scroll.ts). A finger held still on a track's name
  // picks the track up to move it instead. The cleanup runs when it unmounts.
  const headerColumnRef = useCallback(
    (node: HTMLDivElement | null) =>
      node
        ? forwardScrollToLanes(
            node,
            () => tracksRef.current,
            trackReorderHold(node, {
              onPick: (trackId) => {
                setDraggedTrackId(trackId);
                setTouchReorder({ trackId, overId: trackId });
              },
              onOver: (overId) =>
                setTouchReorder((cur) =>
                  cur && cur.overId !== overId ? { ...cur, overId } : cur,
                ),
              onDrop: (trackId, overId) => {
                // As a drop on that header: the track takes its place.
                const store = useProjectStore.getState();
                const targetIndex = store.project.timeline.tracks.findIndex(
                  (t) => t.id === overId,
                );
                if (targetIndex !== -1) void store.reorderTrack(trackId, targetIndex);
              },
              onEnd: () => {
                setDraggedTrackId(null);
                setTouchReorder(null);
              },
            }),
          )
        : undefined,
    [],
  );

  const {
    project,
    undo,
    redo,
    canUndo,
    canRedo,
    splitClip,
    removeClip,
    addTrack,
    addScene3DTrack,
    addObject3DTrack,
    reorderTrack,
    deleteShapeClip,
    deleteSVGClip,
    deleteTextClip,
    removeMarker,
    updateMarker,
    updateClipKeyframes,
  } = useProjectStore();
  const tracks = project.timeline.tracks;
  const subtitles = project.timeline.subtitles || [];
	const { aiScenes } = useAiRecipes();

  const [draggedTrackId, setDraggedTrackId] = React.useState<string | null>(
    null,
  );

  const {
    playheadPosition,
    playbackState,
    pixelsPerSecond,
    scrollX,
    scrollY,
    viewportWidth,
    setScrollX,
    setScrollY,
    setViewportDimensions,
    zoomIn,
    zoomOut,
    trackHeight,
    trackHeights,
    expandedTracks,
    setTrackExpanded,
    setTrackHeight,
    setTrackHeightById,
    getTrackHeight,
  } = useTimelineStore();

  // One clip is the timeline's Tab stop; keep it on a clip that exists.
  useClipRover(tracksRef, playheadPosition);

  const [showLayersPanel, setShowLayersPanel] = useState(false);
  // The toolbar condenses by its own width instead of scrolling: 1 drops the
  // button labels and separators, 2 the px/s readout, 3 moves track size and
  // zoom into "…", 4 hides the timecode, 5 moves undo/redo and snap there too.
  // Maximize and collapse/expand/hide never move.
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const toolbarLevel = useCondenseLevel(toolbarRef, 5);
  const toolbarLabels = toolbarLevel < 1;
  const [showTemplateComponents, setShowTemplateComponents] = useState(false);

  const { select, selectMultiple, clearSelection, getSelectedClipIds, snapSettings, toggleSnap } =
    useUIStore();
  const selectedClipIds = getSelectedClipIds();

  const { getTitleEngine, getGraphicsEngine } = useEngineStore();
  const titleEngine = getTitleEngine();
  const allTextClips = useMemo(() => {
    return titleEngine?.getAllTextClips() ?? [];
  }, [titleEngine, project.modifiedAt]);

  const getTextClipsForTrack = useCallback(
    (trackId: string) => {
      return allTextClips.filter((tc) => tc.trackId === trackId);
    },
    [allTextClips],
  );

  const graphicsEngine = getGraphicsEngine();
  const allShapeClips = useMemo(() => {
    const shapes = graphicsEngine?.getAllShapeClips() ?? [];
    const svgs = graphicsEngine?.getAllSVGClips() ?? [];
    const stickers = graphicsEngine?.getAllStickerClips() ?? [];
    const lotties = graphicsEngine?.getAllLottieClips() ?? [];
    const plugins = graphicsEngine?.getAllPluginClips() ?? [];
    return [...shapes, ...svgs, ...stickers, ...lotties, ...plugins];
  }, [graphicsEngine, project.modifiedAt]);

  const getShapeClipsForTrack = useCallback(
    (trackId: string) => {
      return allShapeClips.filter((sc) => sc.trackId === trackId);
    },
    [allShapeClips],
  );

  // Scene and object clips are keyed by trackId inside SceneEngine, so they are
  // re-read whenever the project is touched rather than tracked in React state.
  const getScene3DClipsForTrack = useCallback(
    (track: Track): Scene3DTimelineClip[] => {
      if (track.type === "scene3d") {
        return sceneEngine
          .getSceneClipsForTrack(track.id)
          .map((clip) => ({ kind: "scene" as const, clip }));
      }
      if (track.type === "object3d") {
        return sceneEngine
          .getObjectClipsForTrack(track.id)
          .map((clip) => ({ kind: "object" as const, clip }));
      }
      return [];
    },
    // biome-ignore lint/correctness/useExhaustiveDependencies: SceneEngine is a
    // singleton; modifiedAt is the signal that its contents changed.
    [project.modifiedAt],
  );
  const [isBoxSelecting, setIsBoxSelecting] = React.useState(false);
  const [selectionBox, setSelectionBox] = React.useState<{
    startX: number;
    startY: number;
    currentX: number;
    currentY: number;
  } | null>(null);

  // Keeps the keyboard off a read-only timeline's edits (timeline/read-only.ts).
  useEffect(() => {
    setTimelineReadOnly(readOnly);
    return () => setTimelineReadOnly(false);
  }, [readOnly]);

  // The markers are one Tab stop: the last one focused, else the earliest.
  const [markerRover, setMarkerRover] = useState<string | null>(null);
  const markerTabStop = useMemo(() => {
    const markers = project.timeline.markers;
    if (markers.some((m) => m.id === markerRover)) return markerRover;
    return markers.reduce<(typeof markers)[number] | null>((a, m) => (!a || m.time < a.time ? m : a), null)?.id ?? null;
  }, [project.timeline.markers, markerRover]);

  /** The end of the last clip. */
  const contentEnd = useMemo(() => {
    let maxEnd = 0;
    for (const track of tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    return maxEnd;
  }, [tracks]);
  const timelineDuration = Math.max(contentEnd, 60); // Minimum 60 seconds

  /**
   * A seek from the playhead's slider (timeline/PlayheadSlider.tsx): the
   * playhead moves and is scrolled into view, since the person cannot see to
   * scroll to it.
   */
  const seekByKey = useCallback(
    (time: number) => {
      useTimelineStore.getState().seekTo(time);
      const el = tracksRef.current;
      if (!el) return;
      const x = time * pixelsPerSecond;
      if (x < el.scrollLeft || x > el.scrollLeft + el.clientWidth - 40) {
        el.scrollLeft = Math.max(0, x - el.clientWidth / 2);
      }
    },
    [pixelsPerSecond],
  );

  // Each track's keyframe rows: one per property keyframed on any of its clips.
  const keyframeRowsByTrack = useMemo(
    () => new Map(tracks.map((track) => [track.id, trackKeyframeRows(track)])),
    [tracks],
  );

  /**
   * Where each track sits in both columns. A track's row is its clip area
   * (`getTrackHeight`, what the resize handle sizes) plus its keyframe rows
   * while expanded; everything that maps a y to a track counts rows. The store
   * values are dependencies: `getTrackHeight` itself never changes.
   */
  const trackLayout = useMemo(
    () =>
      layoutTrackRows(
        tracks.map((track) => ({
          id: track.id,
          clipHeight: trackHeights[track.id] ?? trackHeight,
          expanded: expandedTracks.has(track.id),
          rowCount: keyframeRowsByTrack.get(track.id)?.length ?? 0,
        })),
      ),
    [tracks, trackHeights, trackHeight, expandedTracks, keyframeRowsByTrack],
  );

  const totalTracksHeight = trackLayout.total;

  // Full row heights: a clip dragged over a track's keyframe rows is over that
  // track (ClipComponent walks this map from the top).
  const trackHeightsMap = useMemo(
    () => new Map(trackLayout.rows.map((row) => [row.trackId, row.height])),
    [trackLayout],
  );

  // A track whose last keyframe went while it was expanded has no chevron to
  // collapse it with; drop the flag so new keyframes do not reopen it.
  useEffect(() => {
    for (const trackId of expandedTracks) {
      if (!keyframeRowsByTrack.get(trackId)?.length) {
        setTrackExpanded(trackId, false);
      }
    }
  }, [expandedTracks, keyframeRowsByTrack, setTrackExpanded]);

  const handleTrackDragStart = useCallback(
    (e: React.DragEvent, trackId: string) => {
      e.dataTransfer.setData("trackId", trackId);
      e.dataTransfer.effectAllowed = "move";
      setDraggedTrackId(trackId);
    },
    [],
  );

  const handleTrackDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
  }, []);

  const handleTrackDrop = useCallback(
    async (e: React.DragEvent, targetTrackId: string) => {
      e.preventDefault();
      const sourceTrackId = e.dataTransfer.getData("trackId");
      setDraggedTrackId(null);

      if (sourceTrackId && sourceTrackId !== targetTrackId) {
        const targetIndex = tracks.findIndex((t) => t.id === targetTrackId);
        if (targetIndex !== -1) {
          await reorderTrack(sourceTrackId, targetIndex);
        }
      }
    },
    [tracks, reorderTrack],
  );

  // A file dropped outside the lanes opened in the tab and left the editor.
  // The preview takes it onto a new track at the playhead; anywhere else
  // refuses it (services/local-media-persist.ts).
  useEffect(
    () => watchStrayFileDrops(() => useTimelineStore.getState().playheadPosition),
    [],
  );

  useEffect(() => {
    if (!containerRef.current) return;

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setViewportDimensions(
          entry.contentRect.width,
          entry.contentRect.height,
        );
      }
    });

    observer.observe(containerRef.current);
    return () => observer.disconnect();
  }, [setViewportDimensions]);

  useEffect(() => {
    if (playbackState !== "playing") return;

    const playheadPixels = playheadPosition * pixelsPerSecond;
    const visibleEnd = scrollX + viewportWidth - 150;

    if (playheadPixels > visibleEnd && tracksRef.current) {
      const newScrollX = playheadPixels - viewportWidth + 200;
      tracksRef.current.scrollLeft = Math.max(0, newScrollX);
    }
  }, [playheadPosition, playbackState, pixelsPerSecond, scrollX, viewportWidth]);

  // Something was inserted off-screen — most often a `+` at the playhead that
  // had to snap past existing footage. Without this the lane looks unchanged
  // and the click reads as a no-op.
  const revealRequest = useTimelineStore((s) => s.revealRequest);
  useEffect(() => {
    if (revealRequest.nonce === 0) return;
    const el = tracksRef.current;
    if (!el) return;
    const x = revealRequest.time * pixelsPerSecond;
    const margin = 80;
    const left = el.scrollLeft;
    const right = left + el.clientWidth;
    if (x >= left + margin && x <= right - margin) return;
    el.scrollTo({
      left: Math.max(0, x - el.clientWidth / 3),
      behavior: "smooth",
    });
  }, [revealRequest, pixelsPerSecond]);

  const handleSelectClip = useCallback(
    (clipId: string, addToSelection: boolean) => {
      // A caption, reached by an arrow from a clip or from another caption.
      if (subtitles.some((sub) => sub.id === clipId)) {
        select({ type: "subtitle", id: clipId }, addToSelection);
        return;
      }
      const isTextClip = allTextClips.some((tc) => tc.id === clipId);
      if (isTextClip) {
        const textClip = allTextClips.find((tc) => tc.id === clipId);
        select(
          { type: "text-clip", id: clipId, trackId: textClip?.trackId },
          addToSelection,
        );
        return;
      }
      const isShapeClip = allShapeClips.some((sc) => sc.id === clipId);
      if (isShapeClip) {
        const shapeClip = allShapeClips.find((sc) => sc.id === clipId);
        select(
          { type: "shape-clip", id: clipId, trackId: shapeClip?.trackId },
          addToSelection,
        );
        return;
      }

      // Scenes select as "shape-clip" so the Preview's move/resize handles
      // drive the viewport rectangle. Objects have no 2D box to drag — they
      // are placed in metres from the inspector — so they select as plain items.
      const sceneClip = sceneEngine.getSceneClip(clipId);
      if (sceneClip) {
        select(
          { type: "shape-clip", id: clipId, trackId: sceneClip.trackId },
          addToSelection,
        );
        return;
      }
      const objectClip = sceneEngine.getObjectClip(clipId);
      if (objectClip) {
        select(
          { type: "clip", id: clipId, trackId: objectClip.trackId },
          addToSelection,
        );
        return;
      }

      let trackId: string | undefined;
      for (const track of tracks) {
        if (track.clips.some((c) => c.id === clipId)) {
          trackId = track.id;
          break;
        }
      }
      select({ type: "clip", id: clipId, trackId }, addToSelection);
    },
    [tracks, select, allTextClips, allShapeClips, subtitles],
  );

	/**
	 * Add the backdrop track and select its clip so the Inspector's Background
	 * section opens on the swatches. Asking for a second one just selects the
	 * first — a project has one backdrop.
	 */
	const handleAddBackgroundTrack = useCallback(async () => {
		const { addBackgroundTrack, findBackgroundTrack } = await import(
			"../services/background-track-ops"
		);
		const trackId = await addBackgroundTrack();
		if (!trackId) return;
		const track = findBackgroundTrack(useProjectStore.getState().project);
		const clipId = track?.clips[0]?.id;
		if (clipId) select({ type: "clip", id: clipId, trackId }, false);
	}, [select]);

	/**
	 * Add Track menu items that do more than add an empty row: a 3D row is made
	 * with its scene, and the backdrop is one per project. Every other type in
	 * ADD_TRACK_MENU adds an empty row, at the front if its rows stack.
	 *
	 * Not on the seam yet: these three are named here by id, keep in step with
	 * TRACK_TYPES in packages/actioneditor-core/src/types/track-types.ts.
	 */
	const bespokeAddTrack: Partial<Record<TrackTypeId, () => void>> = {
		scene3d: () => addScene3DTrack(0),
		object3d: () => addObject3DTrack(),
		background: handleAddBackgroundTrack,
	};
	/** "Template component…" closes the group the presenter item is in. */
	const templateComponentMenuGroup = ADD_TRACK_MENU.findIndex((group) =>
		group.some((def) => def.id === "presenter"),
	);

  // Markers are told apart by clip and id: the fades write the same ids on
  // every clip (`kf-entry-opacity-0`), so an id alone can name two keyframes.
  const [selectedKeyframeKeys, setSelectedKeyframeKeys] = useState<string[]>(
    [],
  );
  const [keyframePopover, setKeyframePopover] = useState<{
    clipId: string;
    keyframeId: string;
    autoFocus: boolean;
    /** Opened with Enter: closing it gives the focus back to its marker. */
    byKeyboard?: boolean;
  } | null>(null);

  const findTrackClip = useCallback(
    (clipId: string) => {
      for (const track of tracks) {
        const clip = track.clips.find((c) => c.id === clipId);
        if (clip) return { track, clip };
      }
      return null;
    },
    [tracks],
  );

  const handleKeyframeSelect = useCallback(
    (clipId: string, keyframeId: string, addToSelection: boolean) => {
      const key = keyframeKey(clipId, keyframeId);
      if (addToSelection) {
        setSelectedKeyframeKeys((prev) =>
          prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
        );
      } else {
        setSelectedKeyframeKeys([key]);
      }
    },
    [],
  );

  const handleKeyframeMove = useCallback(
    (clipId: string, keyframeId: string, newTime: number) => {
      const found = findTrackClip(clipId);
      if (!found) return;
      updateClipKeyframes(
        clipId,
        withKeyframeTime(found.clip.keyframes ?? [], keyframeId, Math.max(0, newTime)),
      );
    },
    [findTrackClip, updateClipKeyframes],
  );

  const handleKeyframeDelete = useCallback(
    (clipId: string, keyframeId: string) => {
      const found = findTrackClip(clipId);
      if (!found) return;
      updateClipKeyframes(
        clipId,
        withoutKeyframe(found.clip.keyframes ?? [], keyframeId),
      );
      const key = keyframeKey(clipId, keyframeId);
      setSelectedKeyframeKeys((prev) => prev.filter((k) => k !== key));
      setKeyframePopover((open) =>
        open && open.clipId === clipId && open.keyframeId === keyframeId
          ? null
          : open,
      );
    },
    [findTrackClip, updateClipKeyframes],
  );

  /**
   * A marker clicked or tapped without a drag: select its clip, put the
   * playhead on the keyframe, open the Inspector's Keyframes section at its
   * property, and open the popover by the marker. The compact layout's
   * Inspector is a drawer over the timeline, so there the clip is selected
   * without it and the popover is the editor.
   */
  const handleKeyframeOpen = useCallback(
    (clipId: string, keyframeId: string, pointerType: string) => {
      const found = findTrackClip(clipId);
      const keyframe = found?.clip.keyframes?.find((kf) => kf.id === keyframeId);
      if (!found || !keyframe) return;
      const drawerCoversTimeline =
        getLayoutMode(window.innerWidth) === "compact";
      select({ type: "clip", id: clipId, trackId: found.track.id }, false, {
        focusInspector: !drawerCoversTimeline,
      });
      const timeline = useTimelineStore.getState();
      timeline.seekTo(found.clip.startTime + keyframe.time);
      timeline.focusKeyframe(clipId, keyframe.property, keyframeId);
      if (!drawerCoversTimeline) openInspectorSection("keyframes");
      setKeyframePopover({
        clipId,
        keyframeId,
        // A mouse click or Enter focuses the value; a tap leaves the keyboard down.
        autoFocus: pointerType === "mouse" || pointerType === "keyboard",
        byKeyboard: pointerType === "keyboard",
      });
    },
    [findTrackClip, select],
  );

  const popoverTarget = useMemo(() => {
    if (!keyframePopover) return null;
    const clip = findTrackClip(keyframePopover.clipId)?.clip;
    const keyframe = clip?.keyframes?.find(
      (kf) => kf.id === keyframePopover.keyframeId,
    );
    return clip && keyframe ? { clip, keyframe } : null;
  }, [keyframePopover, findTrackClip]);

  useEffect(() => {
    if (keyframePopover && !popoverTarget) setKeyframePopover(null);
  }, [keyframePopover, popoverTarget]);

  const handleSplit = useCallback(async () => {
    if (selectedClipIds.length === 1) {
      await splitClip(selectedClipIds[0], playheadPosition);
    }
  }, [selectedClipIds, playheadPosition, splitClip]);

  const handleDelete = useCallback(async () => {
    if (selectedClipIds.length === 0) return;

    for (const id of selectedClipIds) {
      const textClip = allTextClips.find((tc) => tc.id === id);
      if (textClip) {
        deleteTextClip(id);
        continue;
      }

      const graphicClip = allShapeClips.find((gc) => gc.id === id);
      if (graphicClip) {
        if (graphicClip.type === "svg") {
          deleteSVGClip(id);
        } else {
          deleteShapeClip(id);
        }
				continue;
			}

			// Deleting a hop also drops it from its scene's recipe and pulls the
			// remaining hops forward, so the run stays gapless.
			const owner = findSceneForClip(aiScenes, id);
			if (owner) {
				await removeAiSceneHop(owner.sceneId, id);
        continue;
      }

      removeClip(id);
    }
    clearSelection();
  }, [
    selectedClipIds,
    removeClip,
    clearSelection,
    allTextClips,
    allShapeClips,
    deleteTextClip,
    deleteShapeClip,
    deleteSVGClip,
		aiScenes,
  ]);

  const handleBackgroundClick = useCallback(() => {
    clearSelection();
  }, [clearSelection]);

  // The box in the lanes' own coordinates (scrolled content, not the screen),
  // also kept in a ref so a finger's release reads the last move.
  const selectionBoxRef = useRef<typeof selectionBox>(null);
  const lanePoint = useCallback((clientX: number, clientY: number) => {
    const el = tracksRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return {
      x: clientX - rect.left + el.scrollLeft,
      y: clientY - rect.top + el.scrollTop,
    };
  }, []);
  const beginBoxSelection = useCallback(
    (clientX: number, clientY: number) => {
      const p = lanePoint(clientX, clientY);
      if (!p) return;
      const box = { startX: p.x, startY: p.y, currentX: p.x, currentY: p.y };
      selectionBoxRef.current = box;
      setIsBoxSelecting(true);
      setSelectionBox(box);
    },
    [lanePoint],
  );
  const moveBoxSelection = useCallback(
    (clientX: number, clientY: number) => {
      const p = lanePoint(clientX, clientY);
      const cur = selectionBoxRef.current;
      if (!p || !cur) return;
      const box = { ...cur, currentX: p.x, currentY: p.y };
      selectionBoxRef.current = box;
      setSelectionBox(box);
    },
    [lanePoint],
  );

  const handleBoxSelectionStart = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest(".clip-component")) return;
      beginBoxSelection(e.clientX, e.clientY);
    },
    [beginBoxSelection],
  );

  const handleBoxSelectionMove = useCallback(
    (e: React.MouseEvent) => {
      if (!isBoxSelecting) return;
      moveBoxSelection(e.clientX, e.clientY);
    },
    [isBoxSelecting, moveBoxSelection],
  );

  const handleBoxSelectionEnd = useCallback(() => {
    const selectionBox = selectionBoxRef.current;
    selectionBoxRef.current = null;
    if (!selectionBox) {
      setIsBoxSelecting(false);
      setSelectionBox(null);
      return;
    }

    // Convert pixel coordinates to timeline time using current zoom level
    const minX = Math.min(selectionBox.startX, selectionBox.currentX);
    const maxX = Math.max(selectionBox.startX, selectionBox.currentX);
    const minTime = minX / pixelsPerSecond;
    const maxTime = maxX / pixelsPerSecond;

    const selectedItems: { type: "clip"; id: string; trackId: string }[] = [];

    // The tracks whose clip area the box crosses; an expanded track's keyframe
    // rows hold no clips, but they push the tracks below them down.
    const crossed = new Set(
      trackClipAreasBetween(
        trackLayout.rows,
        selectionBox.startY,
        selectionBox.currentY,
      ).map((row) => row.trackId),
    );
    for (const track of tracks) {
      if (crossed.has(track.id)) {
        for (const clip of track.clips) {
          const clipStart = clip.startTime;
          const clipEnd = clip.startTime + clip.duration;

          // Check if selection box time range overlaps clip time range
          const clipOverlaps = minTime < clipEnd && maxTime > clipStart;

          if (clipOverlaps) {
            selectedItems.push({
              type: "clip",
              id: clip.id,
              trackId: track.id,
            });
          }
        }
      }
    }

    if (selectedItems.length > 0) {
      selectMultiple(selectedItems);
    }

    setIsBoxSelecting(false);
    setSelectionBox(null);
  }, [pixelsPerSecond, tracks, trackLayout, selectMultiple]);

  useEffect(() => {
    if (!isBoxSelecting) return;

    const handleMouseUp = () => handleBoxSelectionEnd();
    document.addEventListener("mouseup", handleMouseUp);
    return () => document.removeEventListener("mouseup", handleMouseUp);
  }, [isBoxSelecting, handleBoxSelectionEnd]);

  // A finger's drag on the lanes scrolls them, so a finger draws the box after
  // holding still on an empty spot (timeline/lane-touch-box.ts).
  const boxEndRef = useRef(handleBoxSelectionEnd);
  boxEndRef.current = handleBoxSelectionEnd;
  useEffect(() => {
    const lanes = tracksRef.current;
    if (!lanes) return;
    return holdToBoxSelect(lanes, {
      canStart: (target) =>
        target instanceof Element &&
        !target.closest(
          ".clip-component, button, input, [data-marker], [data-keyframe]",
        ),
      onStart: (p) => beginBoxSelection(p.x, p.y),
      onMove: (p) => moveBoxSelection(p.x, p.y),
      onEnd: () => boxEndRef.current(),
    });
  }, [beginBoxSelection, moveBoxSelection]);

  const handleDropMedia = useCallback(
    async (trackId: string, mediaId: string, startTime: number) => {
      const { addClipToNewTrack } = useProjectStore.getState();
      if (trackId) {
        // A lane takes what it can hold; anything else goes to a row that
        // can, and says where (timeline/media-drop.ts).
        const placed = await placeMediaOnLane(trackId, mediaId, startTime);
        if (placed.ok && placed.movedBecause) {
          toast.info(
            placed.trackName ? t("addedTo", { track: placed.trackName }) : t("addedToAnotherRow"),
            `${placed.movedBecause}.`,
          );
        } else if (!placed.ok) {
          toast.error(t("couldNotAddClip"), placed.error || t("clipCouldNotBeAdded"));
        }
      } else if (!(await addModelAt(mediaId, startTime))) {
        // A 3D model goes into the 3D scene; anything else on a new row.
        await addClipToNewTrack(mediaId, startTime);
      }
    },
    [t],
  );

  const { moveClip } = useProjectStore();
  const handleMoveClip = useCallback(
    async (clipId: string, newStartTime: number, targetTrackId?: string) => {
			// An AI Scene hop is not independently draggable: the run has to stay
			// gapless, so dragging any hop slides the whole scene by the same delta.
			const owner = findSceneForClip(aiScenes, clipId);
			if (owner) {
				const hop = tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
				if (hop) {
					moveAiSceneBy(owner.sceneId, newStartTime - hop.startTime);
					return;
				}
			}

      const graphicClip = allShapeClips.find((sc) => sc.id === clipId);
      if (graphicClip && graphicsEngine) {
        if (graphicClip.type === "sticker" || graphicClip.type === "emoji") {
          graphicsEngine.updateStickerClip(clipId, { startTime: newStartTime });
        } else if (graphicClip.type === "svg") {
          graphicsEngine.updateSVGClip(clipId, { startTime: newStartTime });
        } else if (graphicClip.type === "plugin") {
          graphicsEngine.updatePluginClip(clipId, { startTime: newStartTime });
        } else if (graphicClip.type === "lottie") {
          graphicsEngine.updateLottieClip(clipId, { startTime: newStartTime });
        } else {
          graphicsEngine.updateShapeClip(clipId, { startTime: newStartTime });
        }
        useProjectStore.setState((state) => ({
          project: { ...state.project, modifiedAt: Date.now() },
        }));
      } else {
        await moveClip(clipId, newStartTime, targetTrackId);
      }
    },
		[moveClip, allShapeClips, graphicsEngine, aiScenes, tracks],
  );

  const [snapIndicatorTime, setSnapIndicatorTime] = React.useState<
    number | null
  >(null);

  const handleSnapIndicator = useCallback((time: number | null) => {
    setSnapIndicatorTime(time);
  }, []);

  /**
   * The clip a trim handle is being dragged on. Each mouse move redraws the
   * clip and records nothing; the drop records the whole drag as one undo step
   * (services/trim-history.ts).
   */
  const trimDragRef = useRef<string | null>(null);

  /**
   * Note a drag's first move: `finish` runs once, after the drop. The clips
   * follow pointer events (a finger sends no mouseup after a drag), so the
   * drop is a pointerup, or a pointercancel when the press is taken away.
   */
  const followTrimDrag = useCallback((clipId: string, finish: () => void) => {
    trimDragRef.current = clipId;
    const onDrop = () => {
      window.removeEventListener("pointerup", onDrop);
      window.removeEventListener("pointercancel", onDrop);
      window.removeEventListener(TRIM_END_EVENT, onDrop);
      trimDragRef.current = null;
      // After the clip's own pointerup handler, which ends its trim. Run
      // during the same event, the recording re-rendered the clip first, and
      // the re-render swapped that handler out before it was called, so the
      // handle went on following the pointer after the button was up.
      window.setTimeout(finish, 0);
    };
    window.addEventListener("pointerup", onDrop);
    window.addEventListener("pointercancel", onDrop);
    // A trim by keyboard ends when the key comes up (use-clip-keyboard.ts).
    window.addEventListener(TRIM_END_EVENT, onDrop);
  }, []);

  /** On a drag's first move over a title, shape, SVG or sticker clip. */
  const followEngineTrimDrag = useCallback(
    (clipId: string) => {
      if (trimDragRef.current === clipId) return;
      const before = readEngineClipTiming(clipId);
      if (!before) return;
      followTrimDrag(clipId, () => {
        recordEngineHandleTrim(useProjectStore, clipId, before);
      });
    },
    [followTrimDrag],
  );

  const handleTrimTextClip = useCallback(
    (clipId: string, edge: "left" | "right", newTime: number) => {
      if (!titleEngine) return;

      const textClip = allTextClips.find((tc) => tc.id === clipId);
      if (!textClip) return;
      followEngineTrimDrag(clipId);

      const oldDuration = textClip.duration;
      const newDuration =
        edge === "left"
          ? Math.max(0.1, textClip.startTime + textClip.duration - newTime)
          : Math.max(0.1, newTime - textClip.startTime);

      const adjustedKeyframes = textClip.keyframes.map((kf) => {
        if (kf.id.startsWith("kf-exit-")) {
          const relativeTime = kf.time - oldDuration;
          return { ...kf, time: newDuration + relativeTime };
        }
        return kf;
      });

      writeEngineClipTiming(clipId, {
        ...(edge === "left" ? { startTime: newTime } : {}),
        duration: newDuration,
        keyframes: adjustedKeyframes,
      });

      useProjectStore.setState((state) => ({
        project: { ...state.project, modifiedAt: Date.now() },
      }));
    },
    [titleEngine, allTextClips, followEngineTrimDrag],
  );

  const handleMoveTextClip = useCallback(
    (clipId: string, newStartTime: number) => {
      if (!titleEngine) return;

      const textClip = allTextClips.find((tc) => tc.id === clipId);
      if (!textClip) return;

      titleEngine.updateTextClip(clipId, {
        startTime: Math.max(0, newStartTime),
      });

      useProjectStore.setState((state) => ({
        project: { ...state.project, modifiedAt: Date.now() },
      }));
    },
    [titleEngine, allTextClips],
  );
  // Move to time… and Move to track in a clip's menu (timeline/ClipMoveMenu.tsx):
  // the move each kind of clip gets from a drag.
  useEffect(
    () =>
      registerClipMover((clipId, startTime, trackId) => {
        const caption = subtitles.find((sub) => sub.id === clipId);
        if (caption) {
          return useProjectStore.getState().updateSubtitle(clipId, captionMovedTo(caption, startTime));
        }
        return allTextClips.some((tc) => tc.id === clipId)
          ? handleMoveTextClip(clipId, startTime)
          : handleMoveClip(clipId, startTime, trackId);
      }),
    [allTextClips, handleMoveTextClip, handleMoveClip, subtitles],
  );

  const handleTrimShapeClip = useCallback(
    (clipId: string, edge: "left" | "right", newTime: number) => {
      if (!graphicsEngine) return;

      const graphicClip = allShapeClips.find((sc) => sc.id === clipId);
      if (!graphicClip) return;
      followEngineTrimDrag(clipId);

      const oldDuration = graphicClip.duration;
      const newDuration =
        edge === "left"
          ? Math.max(
              0.1,
              graphicClip.startTime + graphicClip.duration - newTime,
            )
          : Math.max(0.1, newTime - graphicClip.startTime);

      const updates =
        edge === "left"
          ? {
              startTime: newTime,
              duration: newDuration,
            }
          : {
              duration: newDuration,
            };

      const adjustedKeyframes = graphicClip.keyframes.map((kf) => {
        if (kf.id.startsWith("kf-exit-")) {
          const relativeTime = kf.time - oldDuration;
          return { ...kf, time: newDuration + relativeTime };
        }
        return kf;
      });

      // The exit keyframes go into the engine with the timing: the store's
      // updateClipKeyframes looks on the timeline, where these clips are not,
      // so a shape's fade-out used to stay where it was.
      writeEngineClipTiming(clipId, { ...updates, keyframes: adjustedKeyframes });

      useProjectStore.setState((state) => ({
        project: { ...state.project, modifiedAt: Date.now() },
      }));
    },
    [graphicsEngine, allShapeClips, followEngineTrimDrag],
  );

  /**
   * The clip we last offered a rebuild for, so a drag raises one toast. Cleared
   * on the drop; a timer used to clear it, and a long drag past the end raised
   * the offer again every four seconds.
   */
  const extendOfferRef = useRef<string | null>(null);

  const runExtendTrim = useCallback(async (planned: ExtendTrimPlanned) => {
    const pending = useNotificationStore.getState().addNotification({
      type: "info",
      title: t("rebuilding", { name: planned.parentName }),
      message: t("rebuildingMessage", { duration: formatSeconds(planned.extendedSec) }),
      duration: 0,
    });
    try {
      const result = await runClipExtendTrim(planned);
      if (result.ok) {
        toast.success(
          t("widerClipReady"),
          t("widerClipReadyMessage", {
            duration: formatSeconds(result.durationSec ?? planned.extendedSec),
            name: planned.parentName,
          }),
        );
      } else {
        toast.error(t("couldNotRebuild"), result.reason);
      }
    } catch (e) {
      toast.error(
        t("couldNotRebuild"),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      useNotificationStore.getState().removeNotification(pending);
    }
  }, [t]);

  /**
   * Cap a dragged length at the source a clip actually holds, and — when the
   * shortfall is because the clip sits on a prepared upscale — offer to rebuild
   * a wider window from the long parent. Returns null when nothing is capped.
   *
   * Only prepared clips get the offer. A clip on an ordinary file that runs out
   * of footage has no longer source to go back to, so there is nothing to say.
   */
  const capToPreparedWindow = useCallback(
    (clip: Clip, wanted: number) => {
      const media = useProjectStore.getState().getMediaItem(clip.mediaId);
      if (!media?.sourceLineage) return null;
      // A still has no source duration to run out of — it holds for as long as
      // the timeline asks. Capping it against `duration` (0 for an image) would
      // collapse every sharpened still to the 0.1s floor.
      const sourceDuration = media.metadata?.duration || 0;
      if (media.type === "image" || sourceDuration <= 0) return null;

      // `wanted` is timeline seconds and the source is source seconds, so a
      // half-speed clip gets twice the timeline length out of the same footage.
      const { speed } = readClipSpeed(clip);
      const available = Math.max(
        0.1,
        (sourceDuration - Math.max(0, clip.inPoint ?? 0)) / (speed || 1),
      );
      if (wanted <= available + 0.05) return null;

      if (extendOfferRef.current !== clip.id) {
        extendOfferRef.current = clip.id;
        const inPoint = Math.max(0, clip.inPoint ?? 0);
        const planned = planClipExtendTrim(
          clip.id,
          inPoint,
          inPoint + wanted * (speed || 1),
        );
        if (planned) {
          toast.warning(
            t("endOfSharpenedClip"),
            t("endOfSharpenedClipMessage", {
              available: formatSeconds(planned.availableSec),
              name: planned.parentName,
              extended: formatSeconds(planned.extendedSec),
            }),
            {
              label: t("rebuildWider"),
              onClick: () => {
                void runExtendTrim(planned);
              },
            },
            { key: `extend-offer:${clip.id}` },
          );
        }
      }
      return available;
    },
    [runExtendTrim, t],
  );

  const handleTrimClip = useCallback(
    (clipId: string, edge: "left" | "right", newTime: number) => {
      const clip = tracks.flatMap((t) => t.clips).find((c) => c.id === clipId);
      if (!clip) return;

      const oldDuration = clip.duration;
      let newDuration =
        edge === "left"
          ? Math.max(0.1, clip.startTime + clip.duration - newTime)
          : Math.max(0.1, newTime - clip.startTime);

			// Trimming a hop ripples the rest of its scene rather than opening a gap,
			// and the recipe's duration follows so the Inspector field agrees with the
			// handle the user just dragged.
			const owner = findSceneForClip(aiScenes, clipId);
			if (owner) {
				syncHopDurationFromTimeline(owner.sceneId, clipId, newDuration);
				return;
			}

      if (trimDragRef.current !== clipId) {
        const before = useProjectStore.getState().getClip(clipId);
        if (before) {
          followTrimDrag(clipId, () => {
            extendOfferRef.current = null;
            void recordHandleTrim(useProjectStore, before);
          });
        }
      }

      // A clip on a prepared upscale only holds the window that was cut from
      // its long parent. Stop at that edge rather than running the playhead
      // off the end of the file, and offer to cut a wider one — that is a GPU
      // job, so it waits for the user rather than firing on a drag.
      const capped = capToPreparedWindow(clip, newDuration);
      if (capped !== null) newDuration = capped;
      const cappedStartTime =
        edge === "left" ? clip.startTime + clip.duration - newDuration : newTime;

      const updates =
        edge === "left"
          ? {
              startTime: cappedStartTime,
              duration: newDuration,
            }
          : {
              duration: newDuration,
            };

      const adjustedKeyframes = clip.keyframes.map((kf) => {
        if (kf.id.startsWith("kf-exit-")) {
          const relativeTime = kf.time - oldDuration;
          return { ...kf, time: newDuration + relativeTime };
        }
        return kf;
      });

      useProjectStore.setState((state) => ({
        project: {
          ...state.project,
          timeline: {
            ...state.project.timeline,
            tracks: state.project.timeline.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((c) =>
                c.id === clipId
                  ? { ...c, ...updates, keyframes: adjustedKeyframes }
                  : c,
              ),
            })),
          },
          modifiedAt: Date.now(),
        },
      }));
    },
		[tracks, aiScenes, capToPreparedWindow, followTrimDrag],
  );

  const visualOrderTracks = useMemo(() => tracks, [tracks]);
  // The row a track picked up by a finger came from (-1: none picked up).
  const touchFromIndex = touchReorder
    ? visualOrderTracks.findIndex((t) => t.id === touchReorder.trackId)
    : -1;

  return (
    <div
      data-tour="timeline"
      className="h-full bg-background border-t border-border flex flex-col"
    >
      {/* Nothing in the toolbar shrinks or scrolls; it condenses a level (see
          toolbarLevel). Every menu and popover in it is portaled, so it can clip. */}
      <div
        ref={toolbarRef}
        data-condense={toolbarLevel}
        className={`h-12 border-b border-border flex items-center justify-between gap-2 px-2 sm:px-4 bg-background-secondary relative z-(--layer-float) overflow-hidden${readOnly ? " pointer-events-none" : ""}`}
      >
        <div className={`flex items-center shrink-0 ${toolbarLabels ? "gap-2" : "gap-1.5"}`}>
          {toolbarLevel < 5 && (
          <>
          <div className="flex bg-background-tertiary rounded-lg p-1 border border-border">
            <IconButton
              icon={Undo2}
              onClick={undo}
              disabled={!canUndo()}
              title={t("undoTitle")}
            />
            <IconButton
              icon={Redo2}
              onClick={redo}
              disabled={!canRedo()}
              title={t("redoTitle")}
            />
          </div>

          {toolbarLabels && <div className="w-px h-6 bg-border mx-1" />}
          </>
          )}

          <div className="flex bg-background-tertiary rounded-lg p-1 border border-border gap-1">
            <button
              onClick={handleSplit}
              disabled={selectedClipIds.length !== 1}
              title={t("splitTitle", { shortcut: shortcutLabel("editing.split") })}
              className={`flex items-center gap-1.5 px-2 py-1 rounded transition-colors ${
                selectedClipIds.length === 1
                  ? "bg-orange-9/20 text-orange-11 hover:bg-orange-10/30 border border-orange-8/30"
                  : "text-text-muted opacity-50 cursor-not-allowed"
              }`}
            >
              <Scissors size={14} />
              {toolbarLabels && <span className="text-10px font-medium uppercase">{t("split")}</span>}
            </button>
            <IconButton
              icon={Trash2}
              onClick={handleDelete}
              disabled={selectedClipIds.length === 0}
              title={t("deleteClipTitle", { shortcut: shortcutLabel("editing.delete") })}
              className="hover:text-red-11"
            />
          </div>

          {toolbarLabels && <div className="w-px h-6 bg-border mx-1" />}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                data-tour="add-track"
                className={`flex items-center gap-1.5 py-1.5 rounded-lg bg-primary/10 text-(--brand-text) hover:bg-primary/20 border border-primary/20 transition-colors whitespace-nowrap ${
                  toolbarLabels ? "px-3" : "px-2"
                }`}
                title={t("addNewTrack")}
                aria-label={t("addTrack")}
              >
                <Plus size={14} />
                {toolbarLabels && <span className="text-11px font-semibold">{t("addTrack")}</span>}
                <ChevronDownIcon size={12} className="ml-0.5 opacity-60" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start" sideOffset={8} className="w-48">
              {/* Index 0 is the front, the top row. A new picture, text or
                  graphics row goes there, so what is put on it is not hidden
                  behind the footage; appended, it sat behind everything. Audio
                  and captions rows do not stack and still go to the bottom. */}
              {ADD_TRACK_MENU.map((group, groupIndex) => (
                <React.Fragment key={group[0].id}>
                  {groupIndex > 0 && <DropdownMenuSeparator />}
                  {group.map((def) => {
                    const { icon: MenuIcon, iconClass } = TRACK_TYPE_UI[def.id].menu;
                    return (
                      <DropdownMenuItem
                        key={def.id}
                        data-tour={`add-track-${def.id}`}
                        onClick={
                          bespokeAddTrack[def.id] ??
                          (() => addTrack(def.id, def.stacks ? 0 : undefined))
                        }
                      >
                        <MenuIcon size={16} className={iconClass} />
                        <span>{t(def.labelKey)}</span>
                      </DropdownMenuItem>
                    );
                  })}
                  {/* Not a track type: it sits with the presenter row's group. */}
                  {groupIndex === templateComponentMenuGroup && (
                    <DropdownMenuItem
                      data-tour="add-track-template-component"
                      onClick={() => setShowTemplateComponents(true)}
                    >
                      <LayoutTemplate size={16} className="text-violet-11" />
                      <span>{t("templateComponent")}</span>
                    </DropdownMenuItem>
                  )}
                </React.Fragment>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {toolbarLabels && <div className="w-px h-6 bg-border mx-1" />}

          <Popover open={showLayersPanel} onOpenChange={setShowLayersPanel}>
            <PopoverTrigger asChild>
              <button
                data-tour="track-layers"
                className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
                  showLayersPanel
                    ? "bg-primary/20 text-primary"
                    : "hover:bg-background-elevated text-text-secondary hover:text-text-primary"
                }`}
                title={t("manageTrackLayers")}
                aria-label={t("trackLayers")}
              >
                <Layers size={14} />
                {toolbarLabels && (
                  <span className="text-10px font-medium tracking-wide uppercase">{t("layers")}</span>
                )}
              </button>
            </PopoverTrigger>
            <PopoverContent
              side="top"
              align="start"
              sideOffset={8}
              className="w-64 p-0 bg-background-secondary border-border"
            >
              <div className="flex items-center justify-between px-3 py-2.5 border-b border-border bg-background-tertiary">
                <span className="text-1 font-semibold text-text-primary">
                  {t("trackLayersHeading")}
                </span>
              </div>
              <div className="p-2 max-h-60 overflow-y-auto">
                {tracks.length === 0 ? (
                  <p className="text-1 text-text-muted text-center py-6">
                    {t("noTracksYet")}
                  </p>
                ) : (
                  <div className="space-y-0.5">
                    {tracks.map((track, index) => {
                      const info = getTrackInfo(track, index);
                      return (
                        <div
                          key={track.id}
                          className="flex items-center gap-2.5 px-2 py-2 rounded-md hover:bg-background-tertiary group transition-colors cursor-default"
                        >
                          <div
                            className={`w-7 h-7 rounded-md flex items-center justify-center ${info.bgLight}`}
                          >
                            <info.icon size={14} className={info.textColor} />
                          </div>
                          <span className="text-11px font-medium text-text-primary flex-1 truncate">
                            {track.name || info.label}
                          </span>
                          {/* Shown on hover, and always under a finger, which
                              has no hover to show them. */}
                          <div className="flex gap-0.5 opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100 transition-opacity">
                            <button
                              onClick={() =>
                                index > 0 && reorderTrack(track.id, index - 1)
                              }
                              disabled={index === 0}
                              className="p-1.5 rounded-md hover:bg-background-elevated disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                              title={t("moveUp")}
                            >
                              <ChevronUp size={12} />
                            </button>
                            <button
                              onClick={() =>
                                index < tracks.length - 1 &&
                                reorderTrack(track.id, index + 1)
                              }
                              disabled={index === tracks.length - 1}
                              className="p-1.5 rounded-md hover:bg-background-elevated disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
                              title={t("moveDown")}
                            >
                              <ChevronDown size={12} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </PopoverContent>
          </Popover>

          {toolbarLabels && <div className="w-px h-6 bg-border mx-1" />}

          {toolbarLevel < 5 && (
          <button
            onClick={toggleSnap}
            aria-pressed={snapSettings.enabled}
            className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg transition-colors ${
              snapSettings.enabled
                ? "bg-yellow-9/20 text-yellow-12 border border-yellow-8/30"
                : "hover:bg-background-elevated text-text-muted hover:text-text-secondary"
            }`}
            title={snapSettings.enabled ? t("disableSnapping") : t("enableSnapping")}
          >
            <Magnet size={14} />
            {toolbarLabels && (
              <span className="text-10px font-medium tracking-wide uppercase">{t("snap")}</span>
            )}
          </button>
          )}
        </div>

        {toolbarLevel < 4 && (
        <div
          className={`shrink-0 font-mono text-(--brand-text) font-bold tracking-wider bg-background-tertiary py-1.5 rounded-lg border border-primary/20 shadow-[0_0_12px_color-mix(in_srgb,var(--brand)_15%,transparent)] ${
            toolbarLabels ? "text-2 px-4" : "text-1 px-2"
          }`}
        >
          {formatTimecode(playheadPosition)}
        </div>
        )}

        <div className="flex items-center gap-2 shrink-0">
          {toolbarLevel < 3 && (
          <>
          <div className="flex items-center bg-background-tertiary rounded-lg border border-border overflow-hidden">
            <button
              onClick={() => { setTrackHeight(80); useTimelineStore.setState({ trackHeights: {} }); }}
              className={`w-8 h-8 flex items-center justify-center transition-colors border-r border-border ${
                trackHeight >= 60
                  ? "text-primary bg-primary/10"
                  : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
              }`}
              title={t("largeTracks")}
            >
              <Rows3 size={14} />
            </button>
            <button
              onClick={() => { setTrackHeight(50); useTimelineStore.setState({ trackHeights: {} }); }}
              className={`w-8 h-8 flex items-center justify-center transition-colors ${
                trackHeight < 60
                  ? "text-primary bg-primary/10"
                  : "text-text-secondary hover:text-text-primary hover:bg-background-elevated"
              }`}
              title={t("smallTracks")}
            >
              <Rows2 size={14} />
            </button>
          </div>
          <div className="flex items-center bg-background-tertiary rounded-lg border border-border overflow-hidden">
            <button
              onClick={zoomOut}
              className="w-8 h-8 flex items-center justify-center text-text-secondary hover:text-text-primary hover:bg-background-elevated transition-colors border-r border-border"
              title={t("zoomOut")}
            >
              <span className="text-3 font-medium">−</span>
            </button>
            {toolbarLevel < 2 && (
            <span className="text-11px w-14 text-center font-mono text-text-secondary tabular-nums">
              {t("pixelsPerSecond", { value: Math.round(pixelsPerSecond) })}
            </span>
            )}
            <button
              onClick={zoomIn}
              className="w-8 h-8 flex items-center justify-center text-text-secondary hover:text-text-primary hover:bg-background-elevated transition-colors border-l border-border"
              title={t("zoomIn")}
            >
              <span className="text-3 font-medium">+</span>
            </button>
          </div>
          </>
          )}
          {toolbarLevel >= 3 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  className="w-8 h-8 flex items-center justify-center rounded-lg text-text-secondary hover:text-text-primary hover:bg-background-elevated transition-colors"
                  title={t("moreControls")}
                  aria-label={t("moreControls")}
                >
                  <MoreHorizontal size={16} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end" sideOffset={8} className="w-52">
                {toolbarLevel >= 5 && (
                  <>
                    <DropdownMenuItem disabled={!canUndo()} onSelect={(e) => { e.preventDefault(); undo(); }}>
                      <Undo2 size={14} />
                      <span>{t("undo")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={!canRedo()} onSelect={(e) => { e.preventDefault(); redo(); }}>
                      <Redo2 size={14} />
                      <span>{t("redo")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={(e) => { e.preventDefault(); toggleSnap(); }}>
                      <Magnet size={14} className={snapSettings.enabled ? "text-yellow-11" : ""} />
                      <span>{snapSettings.enabled ? t("disableSnapping") : t("enableSnapping")}</span>
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem onSelect={() => { setTrackHeight(80); useTimelineStore.setState({ trackHeights: {} }); }}>
                  <Rows3 size={14} className={trackHeight >= 60 ? "text-primary" : ""} />
                  <span>{t("largeTracks")}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => { setTrackHeight(50); useTimelineStore.setState({ trackHeights: {} }); }}>
                  <Rows2 size={14} className={trackHeight < 60 ? "text-primary" : ""} />
                  <span>{t("smallTracks")}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {/* Zoom keeps the menu open so it can be clicked repeatedly. */}
                <DropdownMenuItem onSelect={(e) => { e.preventDefault(); zoomOut(); }}>
                  <span className="w-3.5 text-center font-medium">−</span>
                  <span>{t("zoomOut")}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={(e) => { e.preventDefault(); zoomIn(); }}>
                  <span className="w-3.5 text-center font-medium">+</span>
                  <span>{t("zoomIn")}</span>
                  <span className="ml-auto font-mono text-10px text-text-muted tabular-nums">
                    {t("pixelsPerSecond", { value: Math.round(pixelsPerSecond) })}
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {dock === "expanded" && onToggleMaximize && (
            <IconButton
              icon={isMaximized ? Minimize2 : Maximize2}
              title={isMaximized ? t("restoreHeight") : t("maximize")}
              onClick={onToggleMaximize}
            />
          )}
          {dock === "collapsed" ? (
            <>
              {onExpand && (
                <IconButton
                  icon={ChevronUp}
                  title={t("expand")}
                  onClick={onExpand}
                />
              )}
              {onHide && (
                <IconButton
                  icon={ChevronsDown}
                  title={t("hide")}
                  onClick={onHide}
                />
              )}
            </>
          ) : (
            onCollapse && (
              <IconButton
                icon={ChevronDown}
                title={t("collapse")}
                onClick={onCollapse}
              />
            )
          )}
        </div>
      </div>

      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: click on empty timeline clears the selection; the keyboard does it with the selection.deselect shortcut (Escape) */}
      <div
        ref={containerRef}
        className="flex-1 flex flex-col overflow-hidden relative"
        onClick={handleBackgroundClick}
      >
        <div className="flex shrink-0">
          {/* Ruler gutter. Must match the track header column width below. */}
          <div className="w-36 h-8 bg-background-tertiary border-b border-r border-border shrink-0" />
          <PlayheadSlider
            label={ta("playhead")}
            position={playheadPosition}
            end={contentEnd}
            playing={playbackState === "playing"}
            onSeek={seekByKey}
          >
            <div
              style={{
                width: `${timelineDuration * pixelsPerSecond}px`,
                transform: `translateX(-${scrollX}px)`,
              }}
            >
              <TimeRuler
                duration={timelineDuration}
                pixelsPerSecond={pixelsPerSecond}
                scrollX={scrollX}
                viewportWidth={viewportWidth}
                onSeek={(time) => {
                  const bridge = getPlaybackBridge();
                  bridge.scrubTo(time);
                }}
                onScrubStart={() => {
                  const bridge = getPlaybackBridge();
                  bridge.startScrubbing();
                }}
                onScrubEnd={() => {
                  const bridge = getPlaybackBridge();
                  bridge.endScrubbing();
                }}
              />
            </div>
          </PlayheadSlider>
        </div>

        <div className="flex-1 flex overflow-hidden">
          <div
            ref={headerColumnRef}
            data-timeline-track-names
            className={`w-36 bg-background-secondary border-r border-border shrink-0 z-20 shadow-lg overflow-hidden${readOnly ? " pointer-events-none" : ""}`}
          >
            <div
              className="flex flex-col"
              style={{ transform: `translateY(-${scrollY}px)` }}
            >
              {visualOrderTracks.map((track, i) => {
                const keyframeRows = keyframeRowsByTrack.get(track.id) ?? [];
                const keyframeCount = keyframeRowsCount(keyframeRows);
                // Where a track picked up by a finger would land: above this
                // one when moving up, below it when moving down (the store
                // takes the track out, then puts it in at this row's index).
                const landing =
                  touchReorder &&
                  touchReorder.overId === track.id &&
                  touchReorder.trackId !== track.id
                    ? i < touchFromIndex
                      ? "top-0"
                      : "bottom-0"
                    : null;
                return (
                  <div
                    key={track.id}
                    data-track-slot={track.id}
                    className={`relative ${draggedTrackId === track.id ? "opacity-50" : ""}`}
                  >
                    {landing && (
                      <div
                        aria-hidden="true"
                        className={`pointer-events-none absolute inset-x-0 ${landing} z-10 h-0.5 bg-primary`}
                      />
                    )}
                    <TrackHeader
                      track={track}
                      index={i}
                      onDragStart={handleTrackDragStart}
                      onDragOver={handleTrackDragOver}
                      onDrop={handleTrackDrop}
                      keyframeCount={keyframeCount}
                      keyframeRows={keyframeRows}
                    />
                  </div>
                );
              })}
            </div>

            {/* Captions track headers are handled by TrackHeader like any other track */}
          </div>

          <TracksRegion
            ref={tracksRef}
            label={ta("region")}
            data-timeline-tracks
            className={`flex-1 bg-background relative overflow-auto custom-scrollbar${readOnly ? " pointer-events-none" : ""}`}
            onScroll={(e) => {
              setScrollX(e.currentTarget.scrollLeft);
              setScrollY(e.currentTarget.scrollTop);
            }}
            onMouseDown={handleBoxSelectionStart}
            onMouseMove={handleBoxSelectionMove}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
            }}
            onDrop={async (e) => {
              e.preventDefault();

              const rect = tracksRef.current?.getBoundingClientRect();
              if (!rect) return;
              const x = e.clientX - rect.left + (tracksRef.current?.scrollLeft ?? 0);
              const rawTime = Math.max(0, x / pixelsPerSecond);

              const allClips = project.timeline.tracks.flatMap(t => t.clips);
              let snappedTime = rawTime;
              if (snapSettings.enabled) {
                const threshold = snapSettings.snapThreshold / pixelsPerSecond;
                let bestDist = Infinity;
                for (const clip of allClips) {
                  const clipEnd = clip.startTime + clip.duration;
                  const distToEnd = Math.abs(rawTime - clipEnd);
                  const distToStart = Math.abs(rawTime - clip.startTime);
                  if (distToEnd < threshold && distToEnd < bestDist) {
                    bestDist = distToEnd;
                    snappedTime = clipEnd;
                  }
                  if (distToStart < threshold && distToStart < bestDist) {
                    bestDist = distToStart;
                    snappedTime = clip.startTime;
                  }
                }
                if (snapSettings.snapToPlayhead) {
                  const distToPlayhead = Math.abs(rawTime - playheadPosition);
                  if (distToPlayhead < threshold && distToPlayhead < bestDist) {
                    snappedTime = playheadPosition;
                  }
                }
              }

              // A row dragged from Sources onto the empty timeline: the add its
              // Add to timeline button makes, on a new row at the drop's time
              // (SourceAddToTimelineButton.tsx).
              const sourceRow = e.dataTransfer.getData(SOURCE_FILE_DRAG_TYPE);
              if (sourceRow) {
                dropSourceFile(sourceRow, { start: snappedTime });
                return;
              }

              // A panel's add button (the presenter's), at the drop's time.
              if (dropPanel(e.dataTransfer, snappedTime)) return;

              // External OS file drop (e.g. from Windows Explorer)
              if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                const { addClipToNewTrack } = useProjectStore.getState();
                // Several files go end to end from the drop: the first on a new
                // row, the rest after it on that row (or wherever a drop there
                // puts them), never all at once on rows of their own.
                let at = snappedTime;
                let rowId: string | null = null;
                for (const file of Array.from(e.dataTransfer.files)) {
                  try {
                    // A caption file adds its captions, later by the drop's time.
                    if (isCaptionFile(file)) {
                      await addCaptionFile(file, snappedTime);
                      continue;
                    }
                    // The track "+" Upload's import, which also starts the
                    // upload the saved template needs
                    // (services/local-media-persist.ts).
                    const newItem = await importLocalFile(file);
                    if (newItem) {
                      // A 3D model goes into the 3D scene; anything else on a new row.
                      if (await addModelAt(newItem.id, at)) continue;
                      if (rowId) {
                        const placed = await placeMediaOnLane(rowId, newItem.id, at);
                        if (!placed.ok) {
                          toast.error(t("couldNotAddClip"), placed.error || t("clipCouldNotBeAdded"));
                          continue;
                        }
                        rowId = placed.trackId ?? rowId;
                        at += droppedClipLength(newItem);
                        toast.success(t("addedTo", { track: placed.trackName ?? "" }), file.name);
                        continue;
                      }
                      await addClipToNewTrack(newItem.id, at);
                      const track = useProjectStore
                        .getState()
                        .project.timeline.tracks.find(t =>
                          t.clips.some(c => c.mediaId === newItem.id && c.startTime === at)
                        );
                      if (track) {
                        rowId = track.id;
                        at += droppedClipLength(newItem);
                        toast.success(t("addedTo", { track: track.name }), file.name);
                      }
                    }
                  } catch (err) {
                    console.error("[Timeline] External file drop failed:", err);
                  }
                }
                return;
              }

              // Internal drag from assets panel
              try {
                const rawData = e.dataTransfer.getData("application/json");
                if (!rawData) return;
                const data = JSON.parse(rawData);
                if (!data?.mediaId) return;
                handleDropMedia("", data.mediaId, snappedTime);
              } catch {
                // ignore
              }
            }}
          >
            {/* pb-20: scroll room below the last track, so the floating
                status pill, account and help buttons (bottom-right, 72px) can be
                scrolled clear of it. */}
            <div
              style={{ width: `${timelineDuration * pixelsPerSecond}px` }}
              className="min-w-full pb-20"
            >
              {visualOrderTracks.map((track, _vi, arr) =>
                track.type === "captions" ? (
                  <CaptionsLane
                    key={track.id}
                    subtitles={subtitles}
										track={track}
                    trackId={track.id}
                    isFirstCaptionsTrack={arr.findIndex((t) => t.type === "captions") === _vi}
                    pixelsPerSecond={pixelsPerSecond}
                    trackHeight={getTrackHeight(track.id)}
                    scrollX={scrollX}
                    onSelectClip={handleSelectClip}
                  />
                ) : (
                <TrackLane
                  key={track.id}
                  track={track}
                  allTracks={visualOrderTracks}
                  pixelsPerSecond={pixelsPerSecond}
                  selectedClipIds={selectedClipIds}
                  textClips={getTextClipsForTrack(track.id)}
                  shapeClips={getShapeClipsForTrack(track.id)}
                  scene3dClips={getScene3DClipsForTrack(track)}
                  trackHeights={trackHeightsMap}
                  timelineRef={tracksRef as React.RefObject<HTMLDivElement>}
                  onSelectClip={handleSelectClip}
                  onDropMedia={handleDropMedia}
                  onMoveClip={handleMoveClip}
                  onSnapIndicator={handleSnapIndicator}
                  onTrimClip={
                    track.type === "video" ||
                    track.type === "image" ||
                    track.type === "audio"
                      ? handleTrimClip
                      : undefined
                  }
                  onTrimTextClip={handleTrimTextClip}
                  onMoveTextClip={handleMoveTextClip}
                  onTrimShapeClip={handleTrimShapeClip}
                  scrollX={scrollX}
                  trackHeight={getTrackHeight(track.id)}
                  onResizeTrack={setTrackHeightById}
                  keyframeRows={keyframeRowsByTrack.get(track.id)}
                  onKeyframeSelect={handleKeyframeSelect}
                  onKeyframeMove={handleKeyframeMove}
                  onKeyframeDelete={handleKeyframeDelete}
                  onKeyframeOpen={handleKeyframeOpen}
                  selectedKeyframeKeys={selectedKeyframeKeys}
                />
              ))}

              {/* Fallback: if subtitles exist but no captions track, show standalone lane */}
              {subtitles.length > 0 &&
                !visualOrderTracks.some((t) => t.type === "captions") && (
                  <CaptionsLane
                    subtitles={subtitles}
                    pixelsPerSecond={pixelsPerSecond}
                    trackHeight={trackHeight}
                    scrollX={scrollX}
                    onSelectClip={handleSelectClip}
                  />
                )}

              <BeatMarkerOverlay
                pixelsPerSecond={pixelsPerSecond}
                scrollX={scrollX}
                viewportWidth={viewportWidth}
                totalHeight={totalTracksHeight}
              />

              {project.timeline.markers.map((marker) => (
                <MarkerIndicator
                  key={marker.id}
                  marker={marker}
                  isTabStop={marker.id === markerTabStop}
                  onFocusMarker={setMarkerRover}
                  pixelsPerSecond={pixelsPerSecond}
                  // The store's seek, as every other jump of the playhead uses.
                  // `scrubTo` moves it only while a scrub is under way.
                  onSeek={(time) => useTimelineStore.getState().seekTo(time)}
                  onRemove={readOnly ? undefined : removeMarker}
                  onUpdate={readOnly ? undefined : updateMarker}
                />
              ))}

              {snapIndicatorTime !== null && (
                <div
                  className="absolute top-0 bottom-0 w-px bg-yellow-9 z-30 pointer-events-none"
                  style={{ left: `${snapIndicatorTime * pixelsPerSecond}px` }}
                >
                  <div className="absolute -top-1 left-1/2 -translate-x-1/2 w-2 h-2 bg-yellow-9 rounded-full" />
                </div>
              )}

              {isBoxSelecting && selectionBox && (
                <div
                  className="absolute border-2 border-primary bg-primary/10 pointer-events-none z-40"
                  style={{
                    // Inside the scrolled content, so in its coordinates: taking
                    // the scroll off as well drew the box away from the pointer.
                    left: Math.min(selectionBox.startX, selectionBox.currentX),
                    top: Math.min(selectionBox.startY, selectionBox.currentY),
                    width: Math.abs(
                      selectionBox.currentX - selectionBox.startX,
                    ),
                    height: Math.abs(
                      selectionBox.currentY - selectionBox.startY,
                    ),
                  }}
                />
              )}
            </div>
          </TracksRegion>
        </div>

        {/* The header column (and the ruler gutter) is w-36: 144px. */}
        <Playhead
          position={playheadPosition}
          pixelsPerSecond={pixelsPerSecond}
          scrollX={scrollX}
          headerOffset={144}
        />
      </div>
      <MoveToTimeDialog />
      <TemplateComponentsModal
        open={showTemplateComponents}
        onClose={() => setShowTemplateComponents(false)}
      />
      {/* Outside the tracks container: its clicks clear the selection. */}
      {keyframePopover && popoverTarget && (
        <KeyframePopover
          key={keyframeKey(keyframePopover.clipId, keyframePopover.keyframeId)}
          clip={popoverTarget.clip}
          keyframe={popoverTarget.keyframe}
          autoFocus={keyframePopover.autoFocus}
          onChange={(keyframes) =>
            updateClipKeyframes(popoverTarget.clip.id, keyframes)
          }
          onDelete={() => {
            const { clipId, keyframeId, byKeyboard } = keyframePopover;
            handleKeyframeDelete(clipId, keyframeId);
            // The popover and its marker are gone: the clip takes the focus.
            if (byKeyboard) requestAnimationFrame(() => focusClip(tracksRef.current, clipId));
          }}
          onClose={() => {
            setKeyframePopover(null);
            if (!keyframePopover.byKeyboard) return;
            const anchor = keyframeAnchorKey(keyframePopover.clipId, keyframePopover.keyframeId);
            requestAnimationFrame(() => {
              for (const el of document.querySelectorAll<HTMLElement>("[data-keyframe-key]")) {
                if (el.dataset.keyframeKey === anchor) el.focus();
              }
            });
          }}
        />
      )}
    </div>
  );
};

export default Timeline;
