import React, { useState, useCallback, useMemo, useEffect } from "react";
import { useTranslations } from "use-intl";
import {
  Layers,
  FolderOpen,
  Plus,
  Copy,
  Trash2,
  Edit3,
  Maximize2,
  ChevronRight,
  Check,
  X,
} from "lucide-react";
import { useEngineStore } from "../../stores/engine-store";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useUIStore } from "../../stores/ui-store";
import type { CompoundClip } from "@actioneditor/core";

interface NestedSequenceSectionProps {
  clipId: string;
}

export const NestedSequenceSection: React.FC<NestedSequenceSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspectorSections.nestedSequenceSection");
  const getNestedSequenceEngine = useEngineStore(
    (state) => state.getNestedSequenceEngine,
  );
  const project = useProjectStore((state) => state.project);
  const selectedClipIds = useUIStore((state) => state.getSelectedClipIds());

  const playheadPosition = useTimelineStore((state) => state.playheadPosition);

  const [expandedCompound, setExpandedCompound] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [placementError, setPlacementError] = useState<string | null>(null);
  const [nestedSequenceEngine, setNestedSequenceEngine] =
    useState<import("@actioneditor/core").NestedSequenceEngine | null>(null);

  useEffect(() => {
    let cancelled = false;
    const loadEngine = async () => {
      const engine = await getNestedSequenceEngine();
      if (!cancelled) {
        setNestedSequenceEngine(engine);
      }
    };
    loadEngine();
    return () => {
      cancelled = true;
    };
  }, [getNestedSequenceEngine]);

  // The engine isn't reactive, so these recompute off `project.modifiedAt`,
  // which every mutation below bumps.
  const allCompoundClips = useMemo(() => {
    return nestedSequenceEngine?.getAllCompoundClips() || [];
  }, [nestedSequenceEngine, project.modifiedAt]);

  const currentInstance = useMemo(() => {
    if (!nestedSequenceEngine) return null;
    return nestedSequenceEngine.getInstance(clipId);
  }, [nestedSequenceEngine, clipId, project.modifiedAt]);

  const currentCompound = useMemo(() => {
    if (!nestedSequenceEngine || !currentInstance) return null;
    return nestedSequenceEngine.getCompoundClip(currentInstance.compoundClipId);
  }, [nestedSequenceEngine, currentInstance]);

  const selectedClips = useMemo(() => {
    const clips: Array<{
      id: string;
      trackId: string;
      startTime: number;
      duration: number;
    }> = [];
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        if (selectedClipIds.includes(clip.id)) {
          clips.push({
            id: clip.id,
            trackId: track.id,
            startTime: clip.startTime,
            duration: clip.duration,
          });
        }
      }
    }
    return clips;
  }, [project.timeline.tracks, selectedClipIds]);

  const handleCreateCompound = useCallback(() => {
    if (!nestedSequenceEngine || selectedClips.length < 2) return;

    const fullClips = [];
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        if (selectedClipIds.includes(clip.id)) {
          fullClips.push(clip);
        }
      }
    }

    if (fullClips.length < 2) return;

    const compound = nestedSequenceEngine.createCompoundClip(
      fullClips,
      project.timeline.tracks,
    );

    useProjectStore.setState((state) => ({
      project: { ...state.project, modifiedAt: Date.now() },
    }));

    setExpandedCompound(compound.id);
  }, [
    nestedSequenceEngine,
    selectedClips,
    selectedClipIds,
    project.timeline.tracks,
  ]);

  /**
   * Place a compound clip on the timeline as real clips.
   *
   * Nothing in the preview or export renderer understands compound instances,
   * so an instance on its own would show nothing. Materializing into ordinary
   * clips means it renders everywhere by construction, while the instance
   * record keeps the grouping so it can be ungrouped again.
   */
  const handlePlaceOnTimeline = useCallback(
    (compoundId: string) => {
      if (!nestedSequenceEngine) return;

      const compound = nestedSequenceEngine.getCompoundClip(compoundId);
      if (!compound) return;

      const targetTrack =
        compound.content.tracks[0]?.id ?? project.timeline.tracks[0]?.id;
      if (!targetTrack) {
        setPlacementError(t("errorNoTrack"));
        return;
      }

      const instance = nestedSequenceEngine.createInstance(
        compoundId,
        targetTrack,
        playheadPosition,
      );
      if (!instance) {
        setPlacementError(t("errorPlace"));
        return;
      }

      const result = nestedSequenceEngine.materializeInstance(instance.id);
      if (!result || !useProjectStore.getState().insertClips(result.clips)) {
        nestedSequenceEngine.deleteInstance(instance.id);
        setPlacementError(t("errorInsert"));
        return;
      }
      setPlacementError(null);
    },
    [nestedSequenceEngine, project.timeline.tracks, playheadPosition, t],
  );

  const handleFlatten = useCallback(() => {
    if (!nestedSequenceEngine || !clipId) return;

    const result = nestedSequenceEngine.flattenInstance(clipId);
    if (!result) return;

    // Clips a materialized instance already put on the timeline stay put;
    // flatten only drops the grouping. An instance that was never materialized
    // still needs its contents inserted.
    const store = useProjectStore.getState();
    const alreadyPresent = result.clips.some((clip) => store.getClip(clip.id));
    if (!alreadyPresent) {
      store.insertClips(result.clips);
    } else {
      useProjectStore.setState((state) => ({
        project: { ...state.project, modifiedAt: Date.now() },
      }));
    }
  }, [nestedSequenceEngine, clipId]);

  const handleDuplicate = useCallback(
    (compoundId: string) => {
      if (!nestedSequenceEngine) return;

      nestedSequenceEngine.duplicateCompoundClip(compoundId);
      useProjectStore.setState((state) => ({
        project: { ...state.project, modifiedAt: Date.now() },
      }));
    },
    [nestedSequenceEngine],
  );

  const handleDelete = useCallback(
    (compoundId: string) => {
      if (!nestedSequenceEngine) return;

      const success = nestedSequenceEngine.deleteCompoundClip(compoundId);
      if (success) {
        useProjectStore.setState((state) => ({
          project: { ...state.project, modifiedAt: Date.now() },
        }));
        if (expandedCompound === compoundId) {
          setExpandedCompound(null);
        }
      }
    },
    [nestedSequenceEngine, expandedCompound],
  );

  const handleStartRename = useCallback((compound: CompoundClip) => {
    setRenamingId(compound.id);
    setRenameValue(compound.name);
  }, []);

  const handleConfirmRename = useCallback(() => {
    if (!nestedSequenceEngine || !renamingId) return;

    nestedSequenceEngine.renameCompoundClip(renamingId, renameValue.trim());
    useProjectStore.setState((state) => ({
      project: { ...state.project, modifiedAt: Date.now() },
    }));
    setRenamingId(null);
    setRenameValue("");
  }, [nestedSequenceEngine, renamingId, renameValue]);

  const handleCancelRename = useCallback(() => {
    setRenamingId(null);
    setRenameValue("");
  }, []);

  const formatDuration = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-gradient-to-r bg-primary/10 rounded-lg border border-primary/30">
        <Layers size={16} className="text-primary" />
        <div className="flex-1">
          <span className="text-11px font-medium text-text-primary">
            {t("title")}
          </span>
          <p className="text-9px text-text-muted">
            {t("subtitle")}
          </p>
        </div>
      </div>

      {currentCompound && (
        <div className="p-3 bg-primary/10 border border-primary/20 rounded-lg space-y-2">
          <div className="flex items-center gap-2">
            <FolderOpen size={14} className="text-primary" />
            <span className="text-11px font-medium text-text-primary">
              {currentCompound.name}
            </span>
          </div>
          <div className="flex gap-2 text-9px text-text-muted">
            <span>{t("clipCount", { count: currentCompound.content.clips.length })}</span>
            <span>•</span>
            <span>{formatDuration(currentCompound.content.duration)}</span>
          </div>
          <div className="flex gap-2 pt-1">
            <button
              onClick={handleFlatten}
              className="flex-1 flex items-center justify-center gap-1 py-1.5 bg-background-tertiary rounded text-10px text-text-secondary hover:text-text-primary transition-colors"
            >
              <Maximize2 size={10} />
              {t("flatten")}
            </button>
            <button
              onClick={() => handleDuplicate(currentCompound.id)}
              className="flex-1 flex items-center justify-center gap-1 py-1.5 bg-background-tertiary rounded text-10px text-text-secondary hover:text-text-primary transition-colors"
            >
              <Copy size={10} />
              {t("duplicate")}
            </button>
          </div>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-10px font-medium text-text-secondary">
            {t("create")}
          </span>
          <span className="text-9px text-text-muted">
            {t("selectedCount", { count: selectedClips.length })}
          </span>
        </div>
        <button
          onClick={handleCreateCompound}
          disabled={selectedClips.length < 2}
          className={`w-full py-2.5 rounded-lg text-11px font-medium flex items-center justify-center gap-2 transition-colors ${
            selectedClips.length >= 2
              ? "bg-primary/20 border border-primary/30 text-primary hover:bg-primary/20"
              : "bg-background-tertiary text-text-muted cursor-not-allowed"
          }`}
        >
          <Plus size={14} />
          {t("create")}
        </button>
        {selectedClips.length < 2 && (
          <p className="text-9px text-text-muted text-center">
            {t("selectHint")}
          </p>
        )}
      </div>

      {placementError && (
        <p className="text-9px text-red-11 text-center">{placementError}</p>
      )}

      {allCompoundClips.length > 0 && (
        <div className="space-y-2">
          <span className="text-10px font-medium text-text-secondary">
            {t("library")}
          </span>
          <div className="space-y-1.5">
            {allCompoundClips.map((compound) => {
              const instanceCount =
                nestedSequenceEngine?.getInstanceCount(compound.id) || 0;
              const isExpanded = expandedCompound === compound.id;
              const isRenaming = renamingId === compound.id;

              return (
                <div
                  key={compound.id}
                  className="bg-background-tertiary rounded-lg overflow-hidden"
                >
                  {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: mouse shortcut for the whole header; the chevron button inside is the keyboard path */}
                  <div
                    className="flex items-center gap-2 p-2 cursor-pointer hover:bg-background-secondary transition-colors"
                    onClick={() =>
                      setExpandedCompound(isExpanded ? null : compound.id)
                    }
                  >
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      aria-label={compound.name}
                      onClick={(e) => {
                        e.stopPropagation();
                        setExpandedCompound(isExpanded ? null : compound.id);
                      }}
                      className="flex items-center"
                    >
                      <ChevronRight
                        size={12}
                        className={`text-text-muted transition-transform ${
                          isExpanded ? "rotate-90" : ""
                        }`}
                      />
                    </button>
                    <div
                      className="w-3 h-3 rounded"
                      style={{ backgroundColor: compound.color }}
                    />
                    {isRenaming ? (
                      <input
                        type="text"
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleConfirmRename();
                          if (e.key === "Escape") handleCancelRename();
                        }}
                        className="flex-1 bg-background-secondary px-1.5 py-0.5 rounded text-10px text-text-primary outline-none border border-primary"
                        autoFocus
                      />
                    ) : (
                      <span className="flex-1 text-10px text-text-primary truncate">
                        {compound.name}
                      </span>
                    )}
                    <span className="text-9px text-text-muted">
                      {t("instanceCount", { count: instanceCount })}
                    </span>
                  </div>

                  {isExpanded && (
                    <div className="px-2 pb-2 space-y-2">
                      <div className="flex gap-2 text-9px text-text-muted pl-5">
                        <span>{t("clipCount", { count: compound.content.clips.length })}</span>
                        <span>•</span>
                        <span>{formatDuration(compound.content.duration)}</span>
                        <span>•</span>
                        <span>{t("trackCount", { count: compound.content.tracks.length })}</span>
                      </div>

                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handlePlaceOnTimeline(compound.id);
                        }}
                        className="ml-5 w-[calc(100%-1.25rem)] py-1.5 bg-primary/20 border border-primary/30 rounded text-10px text-primary hover:bg-primary/30 flex items-center justify-center gap-1.5 transition-colors"
                        title={t("placeTitle")}
                      >
                        <Plus size={10} />
                        {t("place")}
                      </button>

                      <div className="flex gap-1 pl-5">
                        {isRenaming ? (
                          <>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleConfirmRename();
                              }}
                              title={t("confirmRename")}
                              aria-label={t("confirmRename")}
                              className="p-1.5 bg-green-9/20 rounded text-green-11 hover:bg-green-10/30 transition-colors"
                            >
                              <Check size={10} />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleCancelRename();
                              }}
                              title={t("cancelRename")}
                              aria-label={t("cancelRename")}
                              className="p-1.5 bg-red-9/20 rounded text-red-11 hover:bg-red-10/30 transition-colors"
                            >
                              <X size={10} />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleStartRename(compound);
                              }}
                              className="p-1.5 bg-background-secondary rounded text-text-muted hover:text-text-primary transition-colors"
                              title={t("rename")}
                            >
                              <Edit3 size={10} />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDuplicate(compound.id);
                              }}
                              className="p-1.5 bg-background-secondary rounded text-text-muted hover:text-text-primary transition-colors"
                              title={t("duplicate")}
                            >
                              <Copy size={10} />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDelete(compound.id);
                              }}
                              disabled={instanceCount > 0}
                              className={`p-1.5 rounded transition-colors ${
                                instanceCount > 0
                                  ? "bg-background-secondary text-text-muted cursor-not-allowed opacity-50"
                                  : "bg-red-9/20 text-red-11 hover:bg-red-10/30"
                              }`}
                              title={
                                instanceCount > 0
                                  ? t("cannotDelete")
                                  : t("delete")
                              }
                            >
                              <Trash2 size={10} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="pt-2 border-t border-border">
        <p className="text-9px text-text-muted text-center">
          {t("footer")}
        </p>
      </div>
    </div>
  );
};

export default NestedSequenceSection;
