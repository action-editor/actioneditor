import React, { useCallback, useState, useEffect } from "react";
import { useTranslations } from "use-intl";
import { Music, Zap, Play, Loader2, RefreshCw, Scissors } from "lucide-react";
import { useProjectStore } from "../../stores/project-store";
import {
  getBeatSyncBridge,
  type BeatSyncState,
} from "../../bridges/beat-sync-bridge";
import { toast } from "../../stores/notification-store";

interface BeatSyncSectionProps {
  clipId: string;
}

export const BeatSyncSection: React.FC<BeatSyncSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspectorSections.beatSyncSection");
  const { getClip, getMediaItem, project } = useProjectStore();
  const [beatState, setBeatState] = useState<BeatSyncState>(() =>
    getBeatSyncBridge().getState(),
  );
  const [manualBpm, setManualBpm] = useState<number>(120);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [beatsPerCut, setBeatsPerCut] = useState(4);
  const [cutTargetTrackId, setCutTargetTrackId] = useState<string | null>(null);
  const [isCutting, setIsCutting] = useState(false);

  const clip = getClip(clipId);
  const mediaItem = clip ? getMediaItem(clip.mediaId) : undefined;

  const videoTracks = project.timeline.tracks.filter(
    (track) => track.type === "video" && track.clips.length > 0,
  );

  useEffect(() => {
    const bridge = getBeatSyncBridge();
    const unsubscribe = bridge.subscribe(setBeatState);
    return unsubscribe;
  }, []);

  const handleAnalyzeBeats = useCallback(async () => {
    if (!mediaItem?.blob) return;

    const bridge = getBeatSyncBridge();
    try {
      await bridge.analyzeAudioFromBlob(mediaItem.blob, clipId);
    } catch (error) {
      console.error("Beat analysis failed:", error);
    }
  }, [mediaItem, clipId]);

  const handleGenerateManualBeats = useCallback(() => {
    if (!clip) return;

    // Offset by the clip's start: markers carry absolute timeline times, and a grid
    // laid from 0 for a clip that starts later is offset by exactly that much.
    const bridge = getBeatSyncBridge();
    bridge.generateManualBeatMarkers(manualBpm, clip.duration, clip.startTime);
  }, [clip, manualBpm]);

  const handleClearBeats = useCallback(() => {
    const bridge = getBeatSyncBridge();
    bridge.clearBeatMarkers();
  }, []);

  const handleAutoCutOnBeats = useCallback(async () => {
    if (!clip || beatState.beatMarkers.length === 0 || isCutting) return;

    // The video track, not this audio clip's track: the point of cutting on beats
    // is to change shot in time with the music, and cutting the music itself is
    // never what's wanted.
    const targetTrack = cutTargetTrackId ?? videoTracks[0]?.id;
    if (!targetTrack) return;

    setIsCutting(true);
    try {
      const { splitCount } = await getBeatSyncBridge().splitTrackOnBeats(
        targetTrack,
        beatsPerCut,
      );
      toast.success(
        splitCount > 0
          ? t("cutDone", { count: splitCount })
          : t("noCuts"),
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : t("cutFailed"),
      );
    } finally {
      setIsCutting(false);
    }
  }, [
    clip,
    beatState.beatMarkers,
    cutTargetTrackId,
    videoTracks,
    beatsPerCut,
    isCutting,
    t,
  ]);

  if (!clip) {
    return (
      <div className="text-center py-4">
        <Music size={24} className="mx-auto text-text-muted mb-2" />
        <p className="text-10px text-text-muted">{t("noClip")}</p>
      </div>
    );
  }

  const hasAudio = mediaItem?.type === "audio" || mediaItem?.type === "video";

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Music size={14} className="text-primary" />
        <span className="text-1 font-medium text-text-primary">{t("title")}</span>
      </div>

      {hasAudio ? (
        <>
          {beatState.isAnalyzing ? (
            <div className="p-3 bg-background-tertiary rounded-lg">
              <div className="flex items-center gap-2 mb-2">
                <Loader2 size={14} className="animate-spin text-primary" />
                <span className="text-10px text-text-primary">
                  {t("analyzing")}
                </span>
              </div>
              <div className="h-1.5 bg-background-secondary rounded-full overflow-hidden">
                <div
                  className="h-full bg-primary transition-all duration-300"
                  style={{ width: `${beatState.progress}%` }}
                />
              </div>
            </div>
          ) : (
            <button
              onClick={handleAnalyzeBeats}
              className="w-full py-2.5 bg-primary/10 hover:bg-primary/20 border border-primary/30 rounded-lg text-11px font-medium text-primary transition-all flex items-center justify-center gap-2"
            >
              <Zap size={14} />
              {t("detect")}
            </button>
          )}

          {beatState.error && (
            <p className="text-10px text-red-11 bg-red-9/10 p-2 rounded">
              {beatState.error}
            </p>
          )}

          {beatState.beatAnalysis && (
            <div className="p-3 bg-green-9/10 border border-green-8/30 rounded-lg">
              <div className="flex items-center justify-between mb-2">
                <span className="text-10px text-text-secondary">
                  {t("detectedBpm")}
                </span>
                <span className="text-2 font-bold text-green-11">
                  {beatState.beatAnalysis.bpm}
                </span>
              </div>
              <div className="flex items-center justify-between mb-2">
                <span className="text-10px text-text-secondary">
                  {t("confidence")}
                </span>
                <span className="text-10px text-text-primary">
                  {Math.round(beatState.beatAnalysis.confidence * 100)}%
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-10px text-text-secondary">
                  {t("beatMarkers")}
                </span>
                <span className="text-10px text-text-primary">
                  {beatState.beatMarkers.length}
                </span>
              </div>
            </div>
          )}

          {beatState.beatMarkers.length > 0 && (
            <div className="space-y-2">
              {videoTracks.length > 0 && (
                <div className="p-3 bg-background-tertiary rounded-lg space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-10px text-text-secondary">
                      {t("cutTrack")}
                    </span>
                    <select
                      value={cutTargetTrackId ?? videoTracks[0].id}
                      onChange={(e) => setCutTargetTrackId(e.target.value)}
                      className="px-2 py-1 bg-background-secondary border border-border rounded text-10px text-text-primary focus:outline-none focus:border-primary"
                    >
                      {videoTracks.map((track) => (
                        <option key={track.id} value={track.id}>
                          {track.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="text-10px text-text-secondary">
                      {t("every")}
                    </span>
                    <div className="grid grid-cols-4 gap-1">
                      {[1, 2, 4, 8].map((n) => (
                        <button
                          key={n}
                          onClick={() => setBeatsPerCut(n)}
                          className={`px-2 py-1 rounded text-9px transition-colors ${
                            beatsPerCut === n
                              ? "bg-primary text-primary-foreground"
                              : "bg-background-secondary border border-border text-text-secondary hover:text-text-primary"
                          }`}
                        >
                          {t("beats", { count: n })}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <button
                onClick={handleAutoCutOnBeats}
                disabled={isCutting || videoTracks.length === 0}
                className="w-full py-2 bg-background-tertiary hover:bg-background-secondary border border-border rounded-lg text-10px text-text-primary transition-all flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isCutting ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Scissors size={12} />
                )}
                {videoTracks.length === 0
                  ? t("noVideoTrack")
                  : t("cutOnEvery", { count: beatsPerCut })}
              </button>

              <button
                onClick={handleClearBeats}
                className="w-full py-2 bg-background-tertiary hover:bg-red-10/10 border border-border hover:border-red-8/30 rounded-lg text-10px text-text-secondary hover:text-red-11 transition-all flex items-center justify-center gap-2"
              >
                <RefreshCw size={12} />
                {t("clear")}
              </button>
            </div>
          )}

          <button
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="w-full py-1.5 text-10px text-text-muted hover:text-text-secondary transition-colors"
          >
            {showAdvanced ? t("hideManual") : t("showManual")}
          </button>

          {showAdvanced && (
            <div className="p-3 bg-background-tertiary rounded-lg space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-10px text-text-secondary">
                  {t("manualBpm")}
                </span>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    value={manualBpm}
                    onChange={(e) =>
                      setManualBpm(parseInt(e.target.value) || 120)
                    }
                    min={60}
                    max={200}
                    className="w-16 px-2 py-1 bg-background-secondary border border-border rounded text-10px text-text-primary text-center focus:outline-none focus:border-primary"
                  />
                  <span className="text-10px text-text-muted">BPM</span>
                </div>
              </div>

              <div className="grid grid-cols-4 gap-1">
                {[80, 100, 120, 140].map((bpm) => (
                  <button
                    key={bpm}
                    onClick={() => setManualBpm(bpm)}
                    className={`py-1.5 rounded text-9px transition-colors ${
                      manualBpm === bpm
                        ? "bg-primary text-primary-foreground"
                        : "bg-background-secondary border border-border text-text-secondary hover:text-text-primary"
                    }`}
                  >
                    {bpm}
                  </button>
                ))}
              </div>

              <button
                onClick={handleGenerateManualBeats}
                className="w-full py-2 bg-background-secondary hover:bg-background-tertiary border border-border rounded-lg text-10px text-text-primary transition-all flex items-center justify-center gap-2"
              >
                <Play size={12} />
                {t("generateGrid", { bpm: manualBpm })}
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="p-3 bg-background-tertiary rounded-lg">
          <p className="text-10px text-text-muted text-center">
            {t("selectHint")}
          </p>
        </div>
      )}

      <div className="pt-2 border-t border-border">
        <p className="text-9px text-text-muted">
          {t("footer")}
        </p>
      </div>
    </div>
  );
};

export default BeatSyncSection;
