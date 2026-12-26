import React, { useState, useCallback, useEffect, useId } from "react";
import {
  Smartphone,
  Monitor,
  Square,
  Loader2,
  Play,
  CheckCircle,
} from "lucide-react";
import { Slider } from "@actioneditor/ui";
import {
  getAutoReframeEngine,
  initializeAutoReframeEngine,
  type ReframeSettings,
  type AspectRatioPreset,
  type PlatformPreset,
  type ReframeResult,
  ASPECT_RATIO_PRESETS,
  PLATFORM_PRESETS,
  DEFAULT_REFRAME_SETTINGS,
} from "@actioneditor/core";
import { useTranslations } from "use-intl";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";

interface AutoReframeSectionProps {
  clipId: string;
  onReframeComplete?: (result: ReframeResult) => void;
}

const PLATFORM_ICONS: Record<PlatformPreset, React.ReactNode> = {
  youtube: <Monitor size={14} />,
  tiktok: <Smartphone size={14} />,
  "instagram-reels": <Smartphone size={14} />,
  "instagram-feed": <Square size={14} />,
  "instagram-stories": <Smartphone size={14} />,
  "youtube-shorts": <Smartphone size={14} />,
  facebook: <Monitor size={14} />,
  twitter: <Monitor size={14} />,
  linkedin: <Monitor size={14} />,
};

export const AutoReframeSection: React.FC<AutoReframeSectionProps> = ({
  clipId,
  onReframeComplete,
}) => {
  const t = useTranslations("inspectorSections.autoReframeSection");
  const uid = useId();
  const updateProjectDimensions = useProjectStore(
    (state) => state.updateSettings,
  );
  const [reframeSettings, setReframeSettings] = useState<ReframeSettings>(
    DEFAULT_REFRAME_SETTINGS,
  );
  const [isInitializing, setIsInitializing] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isInitialized, setIsInitialized] = useState(false);
  const [isApplied, setIsApplied] = useState(false);
  const [progress, setProgress] = useState(0);
  const [progressMessage, setProgressMessage] = useState("");
  const [selectedPlatform, setSelectedPlatform] =
    useState<PlatformPreset | null>("tiktok");

  useEffect(() => {
    const engine = getAutoReframeEngine();
    if (engine) {
      setIsInitialized(engine.isInitialized());
    }
  }, [clipId]);

  const handleInitialize = useCallback(async () => {
    setIsInitializing(true);
    try {
      const engine = initializeAutoReframeEngine();
      await engine.initialize((prog, msg) => {
        setProgress(prog);
        setProgressMessage(msg);
      });
      setIsInitialized(true);
    } catch (error) {
      console.error("Failed to initialize auto-reframe:", error);
    } finally {
      setIsInitializing(false);
    }
  }, []);

  const updateLocalSettings = useCallback(
    (updates: Partial<ReframeSettings>) => {
      setReframeSettings((prev) => ({ ...prev, ...updates }));
    },
    [],
  );

  const handleSelectPlatform = useCallback(
    (platform: PlatformPreset) => {
      setSelectedPlatform(platform);
      const config = PLATFORM_PRESETS[platform];
      const aspectRatio = Object.entries(ASPECT_RATIO_PRESETS).find(
        ([, v]) => Math.abs(v.ratio - config.ratio) < 0.01,
      );
      if (aspectRatio) {
        updateLocalSettings({
          targetAspectRatio: aspectRatio[0] as AspectRatioPreset,
        });
      }
    },
    [updateLocalSettings],
  );

  const handleSelectAspectRatio = useCallback(
    (ratio: AspectRatioPreset) => {
      setSelectedPlatform(null);
      updateLocalSettings({ targetAspectRatio: ratio });
    },
    [updateLocalSettings],
  );

  const handleAnalyze = useCallback(async () => {
    setIsProcessing(true);
    setProgress(0);
    setProgressMessage(t("initializing"));

    try {
      if (!isInitialized) {
        setProgressMessage(t("loadingEngine"));
        setProgress(10);
        await handleInitialize();
      }

      const engine = getAutoReframeEngine();
      if (!engine) {
        throw new Error(t("errors.engineUnavailable"));
      }

      // Get the clip's media source URL
      const store = useProjectStore.getState();
      const clip = store.project?.timeline.tracks
        .flatMap((t) => t.clips)
        .find((c) => c.id === clipId);

      if (!clip) throw new Error(t("errors.clipNotFound"));

      const mediaItem = store.getMediaItem(clip.mediaId);
      // The file before its address: one kept in the browser is addressed
      // `local://`, which a video element cannot load.
      const videoUrl = mediaItem?.blob
        ? URL.createObjectURL(mediaItem.blob)
        : mediaItem?.originalUrl;

      if (!videoUrl) {
        // Fallback: just resize dimensions (original behavior)
        const targetConfig = ASPECT_RATIO_PRESETS[reframeSettings.targetAspectRatio];
        await updateProjectDimensions({ width: targetConfig.width, height: targetConfig.height });
        setProgress(100);
        setProgressMessage(t("resizedNoSource"));
        setIsApplied(true);
        return;
      }

      setProgressMessage(t("loadingVideo"));
      setProgress(15);

      // Create a hidden video element for frame extraction
      const videoEl = document.createElement("video");
      videoEl.crossOrigin = "anonymous";
      videoEl.preload = "auto";
      videoEl.muted = true;
      videoEl.src = videoUrl;

      await new Promise<void>((resolve, reject) => {
        videoEl.onloadeddata = () => resolve();
        videoEl.onerror = () => reject(new Error(t("errors.loadVideoFailed")));
        setTimeout(() => resolve(), 10000);
      });

      setProgressMessage(t("analyzingFrames"));
      setProgress(20);

      // Run real per-frame analysis
      const result = await engine.analyzeClipFromVideo(
        videoEl,
        reframeSettings,
        (prog, msg) => {
          setProgress(20 + Math.round(prog * 0.65));
          setProgressMessage(msg);
        },
        {
          sampleInterval: 5,
          startTime: 0,
          endTime: videoEl.duration,
        },
      );

      // Clean up
      if (mediaItem?.blob && videoUrl.startsWith("blob:")) {
        URL.revokeObjectURL(videoUrl);
      }
      videoEl.src = "";
      videoEl.remove();

      if (!result.success) {
        throw new Error(result.message || t("errors.analysisFailed"));
      }

      setProgressMessage(t("applyingKeyframes"));
      setProgress(90);

      // Apply the reframe result to the clip
      const { applyReframeToClip } = await import("@/lib/editor/automation");
      await applyReframeToClip({
        clipId,
        reframeResult: result,
        sourceWidth: mediaItem?.metadata.width || videoEl.videoWidth || 1920,
        sourceHeight: mediaItem?.metadata.height || videoEl.videoHeight || 1080,
        targetRatio: reframeSettings.targetAspectRatio,
      });

      setProgress(100);
      setProgressMessage(t("complete"));
      setIsApplied(true);

      onReframeComplete?.(result);

      const platformName = selectedPlatform
        ? PLATFORM_PRESETS[selectedPlatform].name
        : reframeSettings.targetAspectRatio;
      const kfCount = result.keyframes.length;
      toast.success(
        t("toast.appliedTitle"),
        t("toast.appliedBody", {
          count: kfCount,
          target: platformName,
          width: result.outputWidth,
          height: result.outputHeight,
        }),
      );
    } catch (error) {
      console.error("Auto-reframe failed:", error);
      toast.error(
        t("toast.failedTitle"),
        error instanceof Error ? error.message : t("errors.unknown"),
      );
      setIsApplied(false);
    } finally {
      setIsProcessing(false);
    }
  }, [
    clipId,
    isInitialized,
    handleInitialize,
    reframeSettings,
    selectedPlatform,
    onReframeComplete,
    updateProjectDimensions,
    t,
  ]);

  return (
    <div className="space-y-3">
      <div className="space-y-3">
        <div>
          <span className="text-10px text-text-secondary block mb-2">
            {t("platformPresets")}
          </span>
          <div className="grid grid-cols-3 gap-1">
            {(Object.keys(PLATFORM_PRESETS) as PlatformPreset[]).map(
              (platform) => (
                <button
                  key={platform}
                  onClick={() => handleSelectPlatform(platform)}
                  className={`flex items-center gap-1 p-2 rounded text-9px transition-colors ${
                    selectedPlatform === platform
                      ? "bg-primary/20 border border-primary text-text-primary"
                      : "bg-background-secondary hover:bg-background-primary border border-transparent text-text-secondary"
                  }`}
                >
                  {PLATFORM_ICONS[platform]}
                  <span className="truncate">
                    {PLATFORM_PRESETS[platform].name}
                  </span>
                </button>
              ),
            )}
          </div>
        </div>

        <div>
          <span className="text-10px text-text-secondary block mb-2">
            {t("aspectRatio")}
          </span>
          <div className="grid grid-cols-3 gap-1">
            {(Object.keys(ASPECT_RATIO_PRESETS) as AspectRatioPreset[])
              .filter((r) => r !== "custom")
              .map((ratio) => (
                <button
                  key={ratio}
                  onClick={() => handleSelectAspectRatio(ratio)}
                  className={`p-2 rounded text-9px transition-colors ${
                    reframeSettings.targetAspectRatio === ratio &&
                    !selectedPlatform
                      ? "bg-primary/20 border border-primary text-text-primary"
                      : "bg-background-secondary hover:bg-background-primary border border-transparent text-text-secondary"
                  }`}
                >
                  {ratio}
                </button>
              ))}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <span id={`${uid}-speed`} className="text-10px text-text-secondary">
              {t("trackingSpeed")}
            </span>
            <span className="text-10px text-text-muted font-mono">
              {Math.round(reframeSettings.trackingSpeed * 100)}%
            </span>
          </div>
          <Slider
            aria-labelledby={`${uid}-speed`}
            min={0}
            max={100}
            step={1}
            value={[reframeSettings.trackingSpeed * 100]}
            onValueChange={(value) =>
              updateLocalSettings({
                trackingSpeed: value[0] / 100,
              })
            }
          />
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <span id={`${uid}-smoothing`} className="text-10px text-text-secondary">{t("smoothing")}</span>
            <span className="text-10px text-text-muted font-mono">
              {Math.round(reframeSettings.smoothing * 100)}%
            </span>
          </div>
          <Slider
            aria-labelledby={`${uid}-smoothing`}
            min={0}
            max={100}
            step={1}
            value={[reframeSettings.smoothing * 100]}
            onValueChange={(value) =>
              updateLocalSettings({ smoothing: value[0] / 100 })
            }
          />
        </div>

        <div>
          <div className="flex items-center justify-between mb-1">
            <span id={`${uid}-bias`} className="text-10px text-text-secondary">
              {t("centerBias")}
            </span>
            <span className="text-10px text-text-muted font-mono">
              {Math.round(reframeSettings.centerBias * 100)}%
            </span>
          </div>
          <Slider
            aria-labelledby={`${uid}-bias`}
            min={0}
            max={100}
            step={1}
            value={[reframeSettings.centerBias * 100]}
            onValueChange={(value) =>
              updateLocalSettings({
                centerBias: value[0] / 100,
              })
            }
          />
        </div>

        <div className="flex items-center justify-between">
          <span id={`${uid}-follow`} className="text-10px text-text-secondary">
            {t("followSubject")}
          </span>
          <button
            type="button"
            aria-labelledby={`${uid}-follow`}
            aria-pressed={reframeSettings.followSubject}
            onClick={() =>
              updateLocalSettings({
                followSubject: !reframeSettings.followSubject,
              })
            }
            className={`w-8 h-4 rounded-full transition-colors ${
              reframeSettings.followSubject
                ? "bg-primary"
                : "bg-background-secondary"
            }`}
          >
            <div
              className={`w-3 h-3 rounded-full bg-gray-1 transition-transform ${
                reframeSettings.followSubject
                  ? "translate-x-4"
                  : "translate-x-0.5"
              }`}
            />
          </button>
        </div>

        {isProcessing && (
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-9px text-text-muted">
                {progressMessage}
              </span>
              <span className="text-9px text-text-muted">{progress}%</span>
            </div>
            <div className="h-1 bg-background-secondary rounded-full overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-300"
                style={{ width: `${progress}%` }}
              />
            </div>
          </div>
        )}

        <button
          onClick={handleAnalyze}
          disabled={isInitializing || isProcessing}
          className="w-full py-2 rounded text-11px font-medium transition-colors flex items-center justify-center gap-2 bg-primary hover:bg-primary-hover disabled:bg-primary/50 text-primary-foreground"
        >
          {isInitializing || isProcessing ? (
            <>
              <Loader2 size={14} className="animate-spin" />
              {isInitializing ? t("initializing") : t("analyzing")}
            </>
          ) : isApplied ? (
            <>
              <CheckCircle size={14} />
              {t("appliedReanalyze")}
            </>
          ) : (
            <>
              <Play size={14} />
              {t("analyzeAndReframe")}
            </>
          )}
        </button>

        <div className="text-9px text-text-muted text-center">
          {t("output", {
            width: ASPECT_RATIO_PRESETS[reframeSettings.targetAspectRatio].width,
            height: ASPECT_RATIO_PRESETS[reframeSettings.targetAspectRatio].height,
          })}
        </div>
      </div>
    </div>
  );
};

export default AutoReframeSection;
