import React, { useState, useCallback, useMemo, useEffect, useId } from "react";
import { useTranslations } from "use-intl";
import {
  Volume2,
  VolumeX,
  Mic,
  Music,
  ChevronDown,
  ChevronRight,
  Check,
  RefreshCw,
  Loader2,
  AlertCircle,
} from "lucide-react";
import { Slider } from "@actioneditor/ui";
import { useProjectStore } from "../../stores/project-store";
import {
  applyDucking,
  removeDucking,
  readDuckingEffect,
  type ApplyDuckingResult,
} from "../../bridges/ducking-bridge";
import type { Track } from "@actioneditor/core";

interface AudioDuckingSectionProps {
  clipId: string;
}

interface DuckingSettings {
  enabled: boolean;
  sourceTrackId: string | null;
  threshold: number;
  reduction: number;
  attack: number;
  release: number;
  holdTime: number;
}

const DEFAULT_SETTINGS: DuckingSettings = {
  enabled: false,
  sourceTrackId: null,
  threshold: -30,
  reduction: 0.7,
  attack: 0.1,
  release: 0.3,
  holdTime: 0.2,
};

const PRESET_CONFIGS: {
  id: string;
  name: string;
  settings: Partial<DuckingSettings>;
}[] = [
  {
    id: "subtle",
    name: "Subtle",
    settings: { threshold: -35, reduction: 0.4, attack: 0.15, release: 0.5 },
  },
  {
    id: "moderate",
    name: "Moderate",
    settings: { threshold: -30, reduction: 0.6, attack: 0.1, release: 0.3 },
  },
  {
    id: "aggressive",
    name: "Aggressive",
    settings: { threshold: -25, reduction: 0.8, attack: 0.05, release: 0.2 },
  },
  {
    id: "podcast",
    name: "Podcast",
    settings: {
      threshold: -28,
      reduction: 0.75,
      attack: 0.08,
      release: 0.4,
      holdTime: 0.3,
    },
  },
];

/** ducking-bridge's fixed English lines → keys under audioDuckingSection.bridge. */
const BRIDGE_LINES: Record<string, string> = {
  "Writing volume envelope…": "writingEnvelope",
  "Trigger track not found": "triggerTrackNotFound",
  "Clip to duck not found": "clipNotFound",
  "No audio above the detection threshold on the trigger track. Try a lower threshold.": "nothingAboveThreshold",
};

export const AudioDuckingSection: React.FC<AudioDuckingSectionProps> = ({
  clipId,
}) => {
  const project = useProjectStore((state) => state.project);
  const t = useTranslations("inspectorEffects.audioDuckingSection");
  const uid = useId();
  const [settings, setSettings] = useState<DuckingSettings>(DEFAULT_SETTINGS);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [isApplied, setIsApplied] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ApplyDuckingResult | null>(null);

  // ducking-bridge writes its progress and errors in English (the MCP's
  // editor_set_audio reports them too), so they are translated here.
  const bridgeLine = useCallback(
    (line: string): string => {
      const of = /^Analyzing clip (\d+) of (\d+)…$/.exec(line);
      if (of) return t("bridge.analyzingClip", { n: Number(of[1]), total: Number(of[2]) });
      const key = BRIDGE_LINES[line];
      return key ? t(`bridge.${key}` as never) : line;
    },
    [t],
  );

  // Reopen with whatever was last applied to this clip, so the panel reflects
  // the saved envelope instead of resetting to defaults on every selection.
  useEffect(() => {
    const saved = readDuckingEffect(clipId);
    if (saved) {
      setSettings({
        ...saved.settings,
        enabled: true,
        sourceTrackId: saved.sourceTrackId,
      });
      setIsApplied(true);
    } else {
      setSettings(DEFAULT_SETTINGS);
      setIsApplied(false);
    }
    setError(null);
    setResult(null);
  }, [clipId]);

  const audioTracks = useMemo(() => {
    return project.timeline.tracks.filter(
      (track): track is Track => track.type === "audio",
    );
  }, [project.timeline.tracks]);

  const currentTrack = useMemo(() => {
    for (const track of project.timeline.tracks) {
      for (const clip of track.clips) {
        if (clip.id === clipId) {
          return track;
        }
      }
    }
    return null;
  }, [project.timeline.tracks, clipId]);

  const availableSourceTracks = useMemo(() => {
    return audioTracks.filter((track) => track.id !== currentTrack?.id);
  }, [audioTracks, currentTrack]);

  const updateSetting = useCallback(
    <K extends keyof DuckingSettings>(key: K, value: DuckingSettings[K]) => {
      setSettings((prev) => ({ ...prev, [key]: value }));
      if (isApplied) {
        setIsApplied(false);
      }
    },
    [isApplied],
  );

  const applyPreset = useCallback((presetId: string) => {
    const preset = PRESET_CONFIGS.find((p) => p.id === presetId);
    if (preset) {
      setSettings((prev) => ({ ...prev, ...preset.settings }));
    }
  }, []);

  const handleApplyDucking = useCallback(async () => {
    if (!settings.sourceTrackId || isAnalyzing) return;

    setIsAnalyzing(true);
    setError(null);
    setResult(null);
    try {
      const applied = await applyDucking({
        clipId,
        sourceTrackId: settings.sourceTrackId,
        settings,
        onProgress: (line) => setProgress(bridgeLine(line)),
      });
      setResult(applied);
      setIsApplied(true);
    } catch (err) {
      setError(err instanceof Error ? bridgeLine(err.message) : t("applyFailed"));
      setIsApplied(false);
    } finally {
      setIsAnalyzing(false);
      setProgress(null);
    }
  }, [clipId, settings, isAnalyzing, t, bridgeLine]);

  const handleRemoveDucking = useCallback(() => {
    removeDucking(clipId);
    setSettings(DEFAULT_SETTINGS);
    setIsApplied(false);
    setResult(null);
    setError(null);
  }, [clipId]);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-primary/10 rounded-lg border border-primary/30">
        <VolumeX size={16} className="text-primary" />
        <div className="flex-1">
          <span className="text-11px font-medium text-text-primary">
            {t("title")}
          </span>
          <p className="text-9px text-text-muted">
            {t("subtitle")}
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between p-2 bg-background-tertiary rounded-lg">
        <div className="flex items-center gap-2">
          <div
            className={`w-2 h-2 rounded-full ${
              settings.enabled ? "bg-green-9" : "bg-gray-8"
            }`}
          />
          <span className="text-10px font-medium text-text-primary">
            {settings.enabled ? t("enabled") : t("disabled")}
          </span>
        </div>
        <button
          onClick={() => updateSetting("enabled", !settings.enabled)}
          className={`relative w-10 h-5 rounded-full transition-colors ${
            settings.enabled ? "bg-primary" : "bg-background-secondary"
          }`}
        >
          <div
            className={`absolute top-0.5 w-4 h-4 bg-gray-1 rounded-full transition-transform ${
              settings.enabled ? "translate-x-5" : "translate-x-0.5"
            }`}
          />
        </button>
      </div>

      {settings.enabled && (
        <>
          <div className="space-y-2">
            <span className="text-10px font-medium text-text-secondary flex items-center gap-2">
              <Mic size={12} />
              {t("triggerSource")}
            </span>
            {availableSourceTracks.length > 0 ? (
              <div className="space-y-1">
                {availableSourceTracks.map((track) => (
                  <button
                    key={track.id}
                    onClick={() => updateSetting("sourceTrackId", track.id)}
                    className={`w-full flex items-center gap-2 p-2 rounded-lg text-left transition-colors ${
                      settings.sourceTrackId === track.id
                        ? "bg-primary/20 border border-primary"
                        : "bg-background-tertiary border border-transparent hover:border-border"
                    }`}
                  >
                    <Volume2 size={12} className="text-text-muted" />
                    <span className="flex-1 text-10px text-text-primary">
                      {track.name || t("audioTrackFallback", { id: track.id.slice(-4) })}
                    </span>
                    {settings.sourceTrackId === track.id && (
                      <Check size={12} className="text-primary" />
                    )}
                  </button>
                ))}
              </div>
            ) : (
              <div className="p-3 bg-background-tertiary rounded-lg text-center">
                <Mic
                  size={16}
                  className="mx-auto mb-1 text-text-muted opacity-50"
                />
                <p className="text-10px text-text-muted">
                  {t("noTriggerTrack")}
                </p>
              </div>
            )}
          </div>

          {settings.sourceTrackId && (
            <>
              <div className="space-y-2">
                <span className="text-10px font-medium text-text-secondary flex items-center gap-2">
                  <Music size={12} />
                  {t("presets")}
                </span>
                <div className="grid grid-cols-2 gap-1">
                  {PRESET_CONFIGS.map((preset) => (
                    <button
                      key={preset.id}
                      onClick={() => applyPreset(preset.id)}
                      className="p-2 text-9px text-text-secondary bg-background-tertiary rounded-lg hover:bg-primary/10 hover:text-primary transition-colors"
                    >
                      {t(`presetNames.${preset.id}` as never)}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span id={`${uid}-threshold`} className="text-10px text-text-secondary">
                      {t("threshold")}
                    </span>
                    <span className="text-10px font-mono text-text-primary">
                      {t("decibels", { value: settings.threshold })}
                    </span>
                  </div>
                  <Slider
                    aria-labelledby={`${uid}-threshold`}
                    min={-50}
                    max={-10}
                    step={1}
                    value={[settings.threshold]}
                    onValueChange={(value) =>
                      updateSetting("threshold", value[0])
                    }
                  />
                  <p className="text-8px text-text-muted">
                    {t("thresholdHint")}
                  </p>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span id={`${uid}-reduction`} className="text-10px text-text-secondary">
                      {t("reduction")}
                    </span>
                    <span className="text-10px font-mono text-text-primary">
                      {Math.round(settings.reduction * 100)}%
                    </span>
                  </div>
                  <Slider
                    aria-labelledby={`${uid}-reduction`}
                    min={0}
                    max={100}
                    step={5}
                    value={[settings.reduction * 100]}
                    onValueChange={(value) =>
                      updateSetting("reduction", value[0] / 100)
                    }
                  />
                  <p className="text-8px text-text-muted">
                    {t("reductionHint")}
                  </p>
                </div>
              </div>

              <button
                onClick={() => setShowAdvanced(!showAdvanced)}
                className="w-full flex items-center gap-2 py-1.5 text-10px text-text-secondary hover:text-text-primary transition-colors"
              >
                {showAdvanced ? (
                  <ChevronDown size={12} />
                ) : (
                  <ChevronRight size={12} />
                )}
                {t("timing")}
              </button>

              {showAdvanced && (
                <div className="space-y-3 p-2 bg-background-tertiary rounded-lg">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span id={`${uid}-attack`} className="text-10px text-text-secondary">
                        {t("attack")}
                      </span>
                      <span className="text-10px font-mono text-text-primary">
                        {settings.attack.toFixed(2)}s
                      </span>
                    </div>
                    <Slider
                      aria-labelledby={`${uid}-attack`}
                      min={0.01}
                      max={0.5}
                      step={0.01}
                      value={[settings.attack]}
                      onValueChange={(value) =>
                        updateSetting("attack", value[0])
                      }
                    />
                    <p className="text-8px text-text-muted">
                      {t("attackHint")}
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span id={`${uid}-release`} className="text-10px text-text-secondary">
                        {t("release")}
                      </span>
                      <span className="text-10px font-mono text-text-primary">
                        {settings.release.toFixed(2)}s
                      </span>
                    </div>
                    <Slider
                      aria-labelledby={`${uid}-release`}
                      min={0.1}
                      max={1}
                      step={0.05}
                      value={[settings.release]}
                      onValueChange={(value) =>
                        updateSetting("release", value[0])
                      }
                    />
                    <p className="text-8px text-text-muted">
                      {t("releaseHint")}
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span id={`${uid}-hold`} className="text-10px text-text-secondary">
                        {t("holdTime")}
                      </span>
                      <span className="text-10px font-mono text-text-primary">
                        {settings.holdTime.toFixed(2)}s
                      </span>
                    </div>
                    <Slider
                      aria-labelledby={`${uid}-hold`}
                      min={0}
                      max={0.5}
                      step={0.05}
                      value={[settings.holdTime]}
                      onValueChange={(value) =>
                        updateSetting("holdTime", value[0])
                      }
                    />
                    <p className="text-8px text-text-muted">
                      {t("holdTimeHint")}
                    </p>
                  </div>
                </div>
              )}

              {error && (
                <div className="flex items-start gap-2 p-2 bg-red-9/10 border border-red-8/20 rounded-lg">
                  <AlertCircle
                    size={12}
                    className="text-red-11 mt-0.5 shrink-0"
                  />
                  <span className="text-10px text-red-11">{error}</span>
                </div>
              )}

              {!isApplied ? (
                <button
                  onClick={handleApplyDucking}
                  disabled={isAnalyzing}
                  className="w-full py-2.5 bg-primary hover:bg-primary-hover disabled:opacity-60 disabled:cursor-not-allowed rounded-lg text-11px font-medium text-primary-foreground flex items-center justify-center gap-2 transition-colors"
                >
                  {isAnalyzing ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      {progress ?? t("analyzing")}
                    </>
                  ) : (
                    <>
                      <VolumeX size={14} />
                      {t("apply")}
                    </>
                  )}
                </button>
              ) : (
                <div className="space-y-2">
                  <div className="flex items-start gap-2 p-2 bg-green-9/10 border border-green-8/20 rounded-lg">
                    <Check size={12} className="text-green-11 mt-0.5 shrink-0" />
                    <div>
                      <span className="text-10px text-green-11">
                        {t("applied")}
                      </span>
                      {result && (
                        <p className="text-9px text-green-11/70">
                          {t("resultSummary", {
                            count: result.regionCount,
                            seconds: result.duckedSeconds.toFixed(1),
                          })}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={handleApplyDucking}
                      disabled={isAnalyzing}
                      className="flex items-center justify-center gap-1 py-2 bg-background-tertiary rounded-lg text-10px text-text-secondary hover:text-text-primary disabled:opacity-60 transition-colors"
                    >
                      {isAnalyzing ? (
                        <Loader2 size={10} className="animate-spin" />
                      ) : (
                        <RefreshCw size={10} />
                      )}
                      {t("update")}
                    </button>
                    <button
                      onClick={handleRemoveDucking}
                      disabled={isAnalyzing}
                      className="py-2 bg-red-9/10 border border-red-8/20 rounded-lg text-10px text-red-11 hover:bg-red-10/20 disabled:opacity-60 transition-colors"
                    >
                      {t("remove")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}

      <div className="pt-2 border-t border-border">
        <p className="text-9px text-text-muted text-center">
          {t("footer")}
        </p>
      </div>
    </div>
  );
};

export default AudioDuckingSection;
