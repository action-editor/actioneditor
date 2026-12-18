import { libraryTextText } from "@/lib/i18n/page-text";
import { useEffect, useCallback, useState } from "react";
import {
  keyboardShortcuts,
  type ShortcutHandler,
} from "../services/keyboard-shortcuts";
import { commitPendingClipHistory, useProjectStore } from "../stores/project-store";
import { useUIStore } from "../stores/ui-store";
import { useTimelineStore } from "../stores/timeline-store";
import { toast } from "../stores/notification-store";
import { rippleDeleteClipsAllTracks, rippleRefusalText } from "../services/ripple-range";
import { deleteEngineClip } from "../services/engine-clip-delete";
import { useTranslations } from "use-intl";
import { announceEdit } from "../editor/timeline/announce";
import { spokenTime } from "../editor/timeline/clip-nav";
import { historyStepName, nextHistoryStep } from "../editor/timeline/undo-label";
import { DEFAULT_MARKER_COLOR } from "../editor/theme-swatches";

export function useKeyboardShortcuts() {
  const [showShortcutsOverlay, setShowShortcutsOverlay] = useState(false);

  const {
    undo,
    redo,
    splitClip,
    removeClip,
    rippleDeleteClip,
    copyClips,
    pasteClips,
    duplicateClip,
    getClip,
    project,
    addMarker,
  } = useProjectStore();

  const {
    getSelectedClipIds,
    clearSelection,
    toggleSnap,
    toggleCanvasSnap,
    select,
  } = useUIStore();
  const {
    togglePlayback,
    seekRelative,
    seekTo,
    playheadPosition,
    zoomIn,
    zoomOut,
    zoomToFit,
  } = useTimelineStore();

  const handlePlayPause = useCallback(() => {
    togglePlayback();
  }, [togglePlayback]);

  const handleFrameBack = useCallback(() => {
    seekRelative(-1 / 30);
  }, [seekRelative]);

  const handleFrameForward = useCallback(() => {
    seekRelative(1 / 30);
  }, [seekRelative]);

  const handleSecondBack = useCallback(() => {
    seekRelative(-1);
  }, [seekRelative]);

  const handleSecondForward = useCallback(() => {
    seekRelative(1);
  }, [seekRelative]);

  const handleJump5Back = useCallback(() => {
    seekRelative(-5);
  }, [seekRelative]);

  const handleJump5Forward = useCallback(() => {
    seekRelative(5);
  }, [seekRelative]);

  const handleGoToStart = useCallback(() => {
    seekTo(0);
  }, [seekTo]);

  const handleGoToEnd = useCallback(() => {
    let maxEnd = 0;
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    seekTo(maxEnd);
  }, [seekTo, project.timeline.tracks]);

  const handlePrevClip = useCallback(() => {
    const currentTime = playheadPosition;
    let prevEdge = 0;

    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const endTime = clip.startTime + clip.duration;
        if (clip.startTime < currentTime - 0.001 && clip.startTime > prevEdge) {
          prevEdge = clip.startTime;
        }
        if (endTime < currentTime - 0.001 && endTime > prevEdge) {
          prevEdge = endTime;
        }
      }
    }

    seekTo(prevEdge);
  }, [seekTo, project.timeline.tracks, playheadPosition]);

  const handleNextClip = useCallback(() => {
    const currentTime = playheadPosition;
    let nextEdge = Infinity;

    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const endTime = clip.startTime + clip.duration;
        if (clip.startTime > currentTime + 0.001 && clip.startTime < nextEdge) {
          nextEdge = clip.startTime;
        }
        if (endTime > currentTime + 0.001 && endTime < nextEdge) {
          nextEdge = endTime;
        }
      }
    }

    if (nextEdge !== Infinity) {
      seekTo(nextEdge);
    }
  }, [seekTo, project.timeline.tracks, playheadPosition]);

  // What a screen reader hears after an edit made from the keyboard.
  const ta = useTranslations("timeline.a11y");

  // The step an undo or redo is about to take back, named as the History
  // panel names it; read before it runs, since it moves afterwards. A property
  // edit still settling is committed first, as undo itself would.
  const nextStepName = useCallback(
    (direction: "undo" | "redo"): string | null => {
      commitPendingClipHistory();
      const step = nextHistoryStep(useProjectStore.getState().getHistoryTimeline(), direction);
      return step ? historyStepName(step) : null;
    },
    [],
  );

  const handleUndo = useCallback(() => {
    const what = nextStepName("undo");
    void undo().then((result) => {
      if (!result?.success) announceEdit(ta("nothingToUndo"));
      else announceEdit(what ? ta("undoneWhat", { what }) : ta("undone"));
    });
  }, [undo, ta, nextStepName]);

  const handleRedo = useCallback(() => {
    const what = nextStepName("redo");
    void redo().then((result) => {
      if (!result?.success) announceEdit(ta("nothingToRedo"));
      else announceEdit(what ? ta("redoneWhat", { what }) : ta("redone"));
    });
  }, [redo, ta, nextStepName]);

  const handleCopy = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length > 0) {
      copyClips(selectedIds);
    }
  }, [getSelectedClipIds, copyClips]);

  const handleCut = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length > 0) {
      copyClips(selectedIds);
      selectedIds.forEach((id) => removeClip(id));
    }
  }, [getSelectedClipIds, copyClips, removeClip]);

  const handlePaste = useCallback(() => {
    const currentTime = playheadPosition;
    const firstTrack = project.timeline.tracks[0];
    if (firstTrack) {
      pasteClips(firstTrack.id, currentTime);
    }
  }, [pasteClips, playheadPosition, project.timeline.tracks]);

  const handleDuplicate = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      duplicateClip(selectedIds[0]);
    }
  }, [getSelectedClipIds, duplicateClip]);

  const handleDelete = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    // A title, SVG or shape is not on a track's clip list, so removeClip
    // cannot find it; its own delete removes it and its saved record.
    selectedIds.forEach((id) => {
      if (!deleteEngineClip(id)) removeClip(id);
    });
    clearSelection();
    if (selectedIds.length > 0) announceEdit(ta("deleted", { count: selectedIds.length }));
  }, [getSelectedClipIds, removeClip, clearSelection, ta]);

  const handleRippleDelete = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    selectedIds.forEach((id) => rippleDeleteClip(id));
    clearSelection();
    if (selectedIds.length > 0) announceEdit(ta("deleted", { count: selectedIds.length }));
  }, [getSelectedClipIds, rippleDeleteClip, clearSelection, ta]);

  const handleRippleDeleteAllTracks = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 0) return;
    void rippleDeleteClipsAllTracks(selectedIds).then((result) => {
      if (result && !result.success) {
        toast.error(libraryTextText("keyboard.rippleDeleteFailed"), rippleRefusalText(result));
      }
    });
  }, [getSelectedClipIds]);

  const handleSplit = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      const currentTime = playheadPosition;
      const clip = getClip(selectedIds[0]);
      if (
        clip &&
        currentTime > clip.startTime &&
        currentTime < clip.startTime + clip.duration
      ) {
        void Promise.resolve(splitClip(selectedIds[0], currentTime)).then((result) => {
          if (result?.success) announceEdit(ta("split", { time: spokenTime(currentTime) }));
        });
      }
    }
  }, [getSelectedClipIds, playheadPosition, getClip, splitClip, ta]);

  const handleTrimStart = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      const currentTime = playheadPosition;
      useProjectStore
        .getState()
        .trimToPlayhead(selectedIds[0], currentTime, true);
    }
  }, [getSelectedClipIds, playheadPosition]);

  const handleTrimEnd = useCallback(() => {
    const selectedIds = getSelectedClipIds();
    if (selectedIds.length === 1) {
      const currentTime = playheadPosition;
      useProjectStore
        .getState()
        .trimToPlayhead(selectedIds[0], currentTime, false);
    }
  }, [getSelectedClipIds, playheadPosition]);

  const handleSelectAll = useCallback(() => {
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        select({ id: clip.id, type: "clip" });
      }
    }
  }, [select, project.timeline.tracks]);

  const handleDeselect = useCallback(() => {
    clearSelection();
  }, [clearSelection]);

  const handleToggleSnap = useCallback(() => {
    toggleSnap();
  }, [toggleSnap]);

  const handleToggleCanvasSnap = useCallback(() => {
    toggleCanvasSnap();
  }, [toggleCanvasSnap]);

  const handleZoomIn = useCallback(() => {
    zoomIn();
  }, [zoomIn]);

  const handleZoomOut = useCallback(() => {
    zoomOut();
  }, [zoomOut]);

  const handleFitTimeline = useCallback(() => {
    let maxEnd = 0;
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        const end = clip.startTime + clip.duration;
        if (end > maxEnd) maxEnd = end;
      }
    }
    zoomToFit(maxEnd || 60);
  }, [zoomToFit, project.timeline.tracks]);

  const handleShowShortcuts = useCallback(() => {
    setShowShortcutsOverlay(true);
  }, []);

  const handleSave = useCallback(() => {}, []);

  const handleExport = useCallback(() => {}, []);

  const handleAddText = useCallback(() => {}, []);

  const handleAddMarker = useCallback(() => {
    const currentTime = playheadPosition;
    const markerCount = project.timeline.markers.length;
    addMarker(currentTime, `Marker ${markerCount + 1}`, DEFAULT_MARKER_COLOR);
  }, [playheadPosition, project.timeline.markers.length, addMarker]);

  useEffect(() => {
    const handlers: Array<[string, ShortcutHandler]> = [
      ["playback.playPause", handlePlayPause],
      ["playback.frameBack", handleFrameBack],
      ["playback.frameForward", handleFrameForward],
      ["playback.secondBack", handleSecondBack],
      ["playback.secondForward", handleSecondForward],
      ["playback.jump5Back", handleJump5Back],
      ["playback.jump5Forward", handleJump5Forward],
      ["playback.goToStart", handleGoToStart],
      ["playback.goToEnd", handleGoToEnd],
      ["playback.prevClip", handlePrevClip],
      ["playback.nextClip", handleNextClip],
      ["editing.undo", handleUndo],
      ["editing.redo", handleRedo],
      ["editing.cut", handleCut],
      ["editing.copy", handleCopy],
      ["editing.paste", handlePaste],
      ["editing.duplicate", handleDuplicate],
      ["editing.delete", handleDelete],
      ["editing.rippleDelete", handleRippleDelete],
      ["editing.rippleDeleteAllTracks", handleRippleDeleteAllTracks],
      ["editing.split", handleSplit],
      ["editing.trimStart", handleTrimStart],
      ["editing.trimEnd", handleTrimEnd],
      ["selection.selectAll", handleSelectAll],
      ["selection.deselect", handleDeselect],
      ["timeline.toggleSnap", handleToggleSnap],
      ["canvas.toggleGridSnap", handleToggleCanvasSnap],
      ["timeline.zoomIn", handleZoomIn],
      ["timeline.zoomOut", handleZoomOut],
      ["timeline.fitTimeline", handleFitTimeline],
      ["view.showShortcuts", handleShowShortcuts],
      ["file.save", handleSave],
      ["file.export", handleExport],
      ["tools.addText", handleAddText],
      ["tools.addMarker", handleAddMarker],
    ];

    const unsubscribes = handlers.map(([action, handler]) =>
      keyboardShortcuts.registerHandler(action, handler),
    );

    keyboardShortcuts.startListening();

    return () => {
      unsubscribes.forEach((unsub) => unsub());
      keyboardShortcuts.stopListening();
    };
  }, [
    handlePlayPause,
    handleFrameBack,
    handleFrameForward,
    handleSecondBack,
    handleSecondForward,
    handleJump5Back,
    handleJump5Forward,
    handleGoToStart,
    handleGoToEnd,
    handlePrevClip,
    handleNextClip,
    handleUndo,
    handleRedo,
    handleCut,
    handleCopy,
    handlePaste,
    handleDuplicate,
    handleDelete,
    handleRippleDelete,
    handleRippleDeleteAllTracks,
    handleSplit,
    handleTrimStart,
    handleTrimEnd,
    handleSelectAll,
    handleDeselect,
    handleToggleSnap,
    handleToggleCanvasSnap,
    handleZoomIn,
    handleZoomOut,
    handleFitTimeline,
    handleShowShortcuts,
    handleSave,
    handleExport,
    handleAddText,
    handleAddMarker,
  ]);

  return {
    showShortcutsOverlay,
    setShowShortcutsOverlay,
  };
}
