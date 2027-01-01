import React, { useState, useEffect, useCallback, useMemo } from "react";
import { useTranslations } from "use-intl";
import { translateKnownEnglish } from "@/lib/i18n/page-text";
import {
  History,
  Undo2,
  Redo2,
  Bookmark,
  BookmarkPlus,
  Trash2,
  RotateCcw,
  ChevronDown,
  ChevronRight,
  Type,
  Shapes,
  FileCode,
  Smile,
  Subtitles,
  Scissors,
  Gauge,
  Flag,
  Sparkles,
  Eraser,
  Layers,
  Boxes,
  Crosshair,
} from "lucide-react";
import { Input, ScrollArea } from "@actioneditor/ui";
import { useProjectStore } from "../../stores/project-store";
import type { HistoryTimelineEntry } from "../../stores/history-order";
import type { HistorySnapshot } from "@actioneditor/core";

export const HistoryPanel: React.FC = () => {
  const t = useTranslations("inspectorSections.historyPanel");
  const {
    actionHistory,
    undo,
    redo,
    canUndo,
    canRedo,
    clipUndoStack,
    clipRedoStack,
    historyVersion,
    getHistoryTimeline,
    jumpToHistoryIndex,
    restoreHistorySnapshot,
  } = useProjectStore();
  const [timeline, setTimeline] = useState<HistoryTimelineEntry[]>([]);
  const [snapshots, setSnapshots] = useState<HistorySnapshot[]>([]);
  const [showSnapshots, setShowSnapshots] = useState(false);
  const [newSnapshotName, setNewSnapshotName] = useState("");
  const [isCreatingSnapshot, setIsCreatingSnapshot] = useState(false);
  const [jumping, setJumping] = useState(false);
  const [originMenuIndex, setOriginMenuIndex] = useState<number | null>(null);
  /** The steps that are several changes. */
  const grouped = useMemo(() => {
    const [once, more] = [new Set<string>(), new Set<string>()];
    for (const { groupId } of timeline) if (groupId) (once.has(groupId) ? more : once).add(groupId);
    return more;
  }, [timeline]);

  useEffect(() => {
    const refresh = () => {
      setSnapshots(actionHistory.getSnapshots());
      setTimeline(getHistoryTimeline());
    };

    refresh();
    return actionHistory.subscribe(refresh);
  }, [actionHistory, clipUndoStack, clipRedoStack, historyVersion, getHistoryTimeline]);

  const handleUndo = useCallback(async () => {
    if (canUndo()) await undo();
  }, [undo, canUndo]);

  const handleRedo = useCallback(async () => {
    if (canRedo()) await redo();
  }, [redo, canRedo]);

  // Rows are a destination, not a label: clicking one walks undo or redo until the
  // project is back to how it looked at that edit. Guarded because each step awaits
  // the action executor, and a second click mid-walk would interleave two walks.
  const handleLineage = useCallback(async (entry: HistoryTimelineEntry) => {
    const { openParentTemplate, confirmUnforkRow, undoLineageMergeApply, redoLineageMergeApply } =
      await import("../lineage-history");
    if (entry.kind === "fork-origin") {
      setOriginMenuIndex((cur) => (cur === entry.index ? null : entry.index));
      return;
    }
    if (entry.kind === "merge-apply" && entry.mergeKey) {
      const result = entry.applied
        ? undoLineageMergeApply(entry.mergeKey)
        : redoLineageMergeApply(entry.mergeKey);
      if (!result.ok && result.error) {
        console.warn("[History] merge-apply:", result.error);
      }
      setTimeline(getHistoryTimeline());
    }
  }, [getHistoryTimeline]);

  const handleJump = useCallback(
    async (entry: HistoryTimelineEntry) => {
      if (entry.source === "lineage") {
        await handleLineage(entry);
        return;
      }
      if (jumping || entry.isCurrent) return;
      setJumping(true);
      try {
        await jumpToHistoryIndex(entry.index);
      } finally {
        setJumping(false);
      }
    },
    [jumpToHistoryIndex, jumping, handleLineage],
  );

  const handleRestoreSnapshot = useCallback(
    async (id: string) => {
      if (jumping) return;
      setJumping(true);
      try {
        await restoreHistorySnapshot(id);
      } finally {
        setJumping(false);
      }
    },
    [restoreHistorySnapshot, jumping],
  );

  const handleCreateSnapshot = useCallback(() => {
    if (newSnapshotName.trim()) {
      actionHistory.createSnapshot(newSnapshotName.trim());
      setNewSnapshotName("");
      setIsCreatingSnapshot(false);
    }
  }, [actionHistory, newSnapshotName]);

  const handleDeleteSnapshot = useCallback(
    (id: string) => {
      actionHistory.deleteSnapshot(id);
    },
    [actionHistory],
  );

  const formatTime = (timestamp: number): string => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  };

  const undoCount = actionHistory.getUndoStackSize() + clipUndoStack.length;
  const redoCount = actionHistory.getRedoStackSize() + clipRedoStack.length;

  const getKindIcon = (entry: HistoryTimelineEntry) => {
    if (entry.source !== "clip") return null;
    switch (entry.kind) {
      case "text": return Type;
      case "shape": return Shapes;
      case "svg": return FileCode;
      case "sticker": return Smile;
      case "lottie":
      case "motion": return Sparkles;
      case "subtitle":
      case "subtitles": return Subtitles;
      case "mask": return Scissors;
      case "speed": return Gauge;
      case "markers": return Flag;
      case "engine:particles": return Sparkles;
      case "engine:backgroundRemoval": return Eraser;
      case "engine:adjustmentLayers": return Layers;
      case "engine:nestedSequences": return Boxes;
      case "engine:motionTracking": return Crosshair;
      case "engine:photoProjects": return Layers;
      case "engine:sceneClips":
      case "engine:object3dClips": return Boxes;
      default: return History;
    }
  };

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center justify-between p-3 border-b border-border">
        <div className="flex items-center gap-2">
          <History size={14} className="text-primary" />
          <span className="text-2 font-medium text-text-primary">{t("title")}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={handleUndo}
            disabled={!canUndo() || jumping}
            className="p-1.5 rounded hover:bg-background-tertiary disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            title={t("undo", { count: undoCount })}
          >
            <Undo2 size={14} />
          </button>
          <button
            onClick={handleRedo}
            disabled={!canRedo() || jumping}
            className="p-1.5 rounded hover:bg-background-tertiary disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            title={t("redo", { count: redoCount })}
          >
            <Redo2 size={14} />
          </button>
        </div>
      </div>

      <div className="border-b border-border">
        <button
          onClick={() => setShowSnapshots(!showSnapshots)}
          className="w-full flex items-center gap-2 p-2 hover:bg-background-tertiary transition-colors"
        >
          {showSnapshots ? (
            <ChevronDown size={12} />
          ) : (
            <ChevronRight size={12} />
          )}
          <Bookmark size={12} className="text-yellow-11" />
          <span className="text-1 text-text-secondary">
            {t("snapshots", { count: snapshots.length })}
          </span>
        </button>

        {showSnapshots && (
          <div className="px-2 pb-2">
            {snapshots.length === 0 && !isCreatingSnapshot && (
              <p className="text-10px text-text-muted py-2 text-center">
                {t("noSnapshots")}
              </p>
            )}

            {snapshots.map((snapshot) => (
              <div
                key={snapshot.id}
                className="flex items-center justify-between p-2 rounded hover:bg-background-tertiary group"
              >
                <div className="flex items-center gap-2">
                  <Bookmark size={10} className="text-yellow-11" />
                  <div>
                    <p className="text-1 text-text-primary">{snapshot.name}</p>
                    <p className="text-10px text-text-muted">
                      {formatTime(snapshot.timestamp)}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-all">
                  <button
                    onClick={() => handleRestoreSnapshot(snapshot.id)}
                    disabled={jumping}
                    className="p-1 rounded hover:bg-primary/20 text-text-muted hover:text-primary disabled:opacity-30"
                    title={t("restoreSnapshot")}
                  >
                    <RotateCcw size={10} />
                  </button>
                  <button
                    onClick={() => handleDeleteSnapshot(snapshot.id)}
                    className="p-1 rounded hover:bg-red-10/20 text-text-muted hover:text-red-11"
                    title={t("deleteSnapshot")}
                  >
                    <Trash2 size={10} />
                  </button>
                </div>
              </div>
            ))}

            {isCreatingSnapshot ? (
              <div className="flex items-center gap-2 p-2">
                <Input
                  type="text"
                  value={newSnapshotName}
                  onChange={(e) => setNewSnapshotName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleCreateSnapshot();
                    if (e.key === "Escape") setIsCreatingSnapshot(false);
                  }}
                  placeholder={t("snapshotName")}
                  className="flex-1 h-7 text-1 bg-background-tertiary border-border text-text-primary"
                  autoFocus
                />
                <button
                  onClick={handleCreateSnapshot}
                  className="px-2 py-1 bg-primary text-primary-foreground rounded text-1 hover:bg-primary/80 transition-colors"
                >
                  {t("save")}
                </button>
              </div>
            ) : (
              <button
                onClick={() => setIsCreatingSnapshot(true)}
                className="w-full flex items-center justify-center gap-1 p-2 rounded border border-dashed border-border hover:border-primary hover:text-primary transition-colors"
              >
                <BookmarkPlus size={12} />
                <span className="text-10px">{t("createSnapshot")}</span>
              </button>
            )}
          </div>
        )}
      </div>

      <ScrollArea className="flex-1">
        {timeline.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-text-muted">
            <History size={24} className="mb-2 opacity-30" />
            <p className="text-1">{t("noActions")}</p>
          </div>
        ) : (
          <div className="p-2 space-y-0.5">
            {timeline.some((e) => e.source === "lineage") && (
              <p className="px-1 py-1 text-9px font-semibold uppercase tracking-wider text-text-muted">
                {t("howMade")}
              </p>
            )}
            {timeline.filter((e) => e.source === "lineage").map((item) => {
              return (
                <div key={`lineage-${item.index}`}>
                  <button
                    type="button"
                    onClick={() => handleLineage(item)}
                    title={
                      item.kind === "fork-origin"
                        ? t("openOrUnfork")
                        : item.applied
                          ? t("restoreFallback")
                          : t("reapply")
                    }
                    className={`w-full flex items-center gap-2 p-2 rounded text-left hover:bg-background-tertiary ${
                      item.applied ? "" : "opacity-50"
                    }`}
                  >
                    <History size={12} className="text-amber-11 shrink-0" />
                    <span className="text-11px leading-snug">{item.description}</span>
                  </button>
                  {item.kind === "fork-origin" && originMenuIndex === item.index && (
                    <div className="flex gap-1 px-2 pb-2">
                      <button
                        type="button"
                        className="px-2 py-1 rounded text-10px bg-background-tertiary hover:bg-primary/20"
                        onClick={() => {
                          void import("../lineage-history").then((m) => m.openParentTemplate());
                          setOriginMenuIndex(null);
                        }}
                      >
                        {t("openParent")}
                      </button>
                      <button
                        type="button"
                        className="px-2 py-1 rounded text-10px bg-background-tertiary hover:bg-primary/20"
                        onClick={() => {
                          void import("../lineage-history").then(async (m) => {
                            await m.confirmUnforkRow();
                            setOriginMenuIndex(null);
                            setTimeline(getHistoryTimeline());
                          });
                        }}
                      >
                        {t("unfork")}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
            {timeline.some((e) => e.source === "lineage") &&
              timeline.some((e) => e.source !== "lineage") && (
                <p className="px-1 pt-2 pb-1 text-9px font-semibold uppercase tracking-wider text-text-muted">
                  {t("recentEdits")}
                </p>
              )}
            {timeline.filter((e) => e.source !== "lineage").map((item) => {
              const KindIcon = getKindIcon(item);
              return (
                <button
                  key={`${item.source}-${item.index}`}
                  onClick={() => handleJump(item)}
                  disabled={jumping}
                  title={
                    item.isCurrent
                      ? t("currentState")
                      : item.applied
                        ? t("undoToHere")
                        : t("redoToHere")
                  }
                  className={`w-full flex items-center gap-2 p-2 rounded text-left transition-colors disabled:cursor-wait ${
                    item.isCurrent
                      ? "bg-primary/20 border border-primary/30"
                      : "hover:bg-background-tertiary"
                  } ${item.applied ? "" : "opacity-50"}`}
                >
                  {KindIcon ? (
                    <KindIcon size={12} className={item.isCurrent ? "text-primary" : "text-text-muted"} />
                  ) : (
                    <div
                      className={`w-1.5 h-1.5 rounded-full ${
                        item.isCurrent ? "bg-primary" : "bg-text-muted"
                      }`}
                    />
                  )}
                  <div className="flex-1 min-w-0">
                    <p
                      className={`text-1 truncate ${
                        item.isCurrent
                          ? "text-text-primary"
                          : "text-text-secondary"
                      }`}
                    >
                      {item.groupLabel ??
                        (item.source === "clip"
                          ? // describeClipHistoryEntry stays English (the MCP's editor_history reads it).
                            translateKnownEnglish("libraryText", "historyLabels", item.description)
                          : item.description)}
                    </p>
                    <p className="text-10px text-text-muted">
                      {formatTime(item.timestamp)}
                    </p>
                  </div>
                  {item.groupId && grouped.has(item.groupId) && (
                    <span className="px-1 py-0.5 bg-background-tertiary rounded text-8px text-text-muted">
                      {t("grouped")}
                    </span>
                  )}
                  {item.source === "clip" && (
                    <span className="px-1 py-0.5 bg-amber-9/20 rounded text-8px text-amber-11">
                      {t("clip")}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </ScrollArea>

      <div className="p-2 border-t border-border bg-background-tertiary">
        <div className="flex items-center justify-between text-10px text-text-muted">
          <span>{t("actions", { count: undoCount })}</span>
          <span>{t("redoable", { count: redoCount })}</span>
        </div>
      </div>
    </div>
  );
};

export default HistoryPanel;
