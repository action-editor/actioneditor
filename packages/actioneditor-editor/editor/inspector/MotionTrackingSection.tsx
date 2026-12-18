import React, { useState, useEffect, useCallback, useId } from "react";
import {
  Target,
  X,
  Check,
  AlertTriangle,
  Move,
  RotateCcw,
  Maximize2,
  ChevronDown,
  ChevronRight,
  Settings2,
  RefreshCw,
} from "lucide-react";
import { Slider, Checkbox, Label } from "@actioneditor/ui";
import { useTranslations } from "use-intl";
import {
  getMotionTrackingBridge,
  type MotionTrackingState,
} from "../../bridges/motion-tracking-bridge";
import type { Rectangle, TrackingAlgorithm } from "@actioneditor/core";

interface MotionTrackingSectionProps {
  clipId: string;
}

/** Name and description come from inspectorSections.motionTrackingSection.algorithms.<key>. */
const ALGORITHMS: {
  id: TrackingAlgorithm;
  key: "opticalFlow" | "face";
}[] = [
  { id: "optical-flow", key: "opticalFlow" },
  { id: "face", key: "face" },
];

/** Analysing a long clip is slow, so the default run is bounded. */
const DEFAULT_MAX_SECONDS = 10;

export const MotionTrackingSection: React.FC<MotionTrackingSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspectorSections.motionTrackingSection");
  const uid = useId();
  const [state, setState] = useState<MotionTrackingState>({
    isTracking: false,
    progress: 0,
    currentJob: null,
    trackingData: null,
    lostFrames: [],
    error: null,
  });

  const [region, setRegion] = useState<Rectangle>({
    x: 100,
    y: 100,
    width: 200,
    height: 200,
  });

  const [algorithm, setAlgorithm] = useState<TrackingAlgorithm>("optical-flow");
  const [confidenceThreshold, setConfidenceThreshold] = useState(70);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0);
  const [applyScale, setApplyScale] = useState(true);
  const [applyRotation, setApplyRotation] = useState(true);
  const [smoothing, setSmoothing] = useState(0);
  const [isApplied, setIsApplied] = useState(false);

  const bridge = getMotionTrackingBridge();

  useEffect(() => {
    const unsubscribe = bridge.subscribe(setState);
    const existingData = bridge.getTrackingDataForClip(clipId);
    if (existingData.length > 0) {
      setState((prev) => ({
        ...prev,
        trackingData: existingData[existingData.length - 1],
      }));
    }
    return unsubscribe;
  }, [bridge, clipId]);

  const handleStartTracking = useCallback(async () => {
    try {
      // The clip supplies the frame rate and length; the old hardcoded 30fps /
      // 150 frames tracked the wrong span on anything else.
      await bridge.trackClip(clipId, region, {
        algorithm,
        confidenceThreshold: confidenceThreshold / 100,
        smoothing,
        maxSeconds: DEFAULT_MAX_SECONDS,
      });
    } catch (error) {
      // The bridge has already put the message on state for the error panel.
      console.error("Failed to start tracking:", error);
    }
  }, [bridge, clipId, region, algorithm, confidenceThreshold, smoothing]);

  const handleCancelTracking = useCallback(() => {
    if (state.currentJob) {
      bridge.cancelTracking(state.currentJob.id);
    }
  }, [bridge, state.currentJob]);

  const handleApplyTracking = useCallback(() => {
    const success = bridge.applyTrackingToClip(clipId, {
      x: offsetX,
      y: offsetY,
    });
    if (success) {
      bridge.setApplyScale(clipId, applyScale);
      bridge.setApplyRotation(clipId, applyRotation);
      setIsApplied(true);
    }
  }, [bridge, clipId, offsetX, offsetY, applyScale, applyRotation]);

  const handleRemoveTracking = useCallback(() => {
    bridge.removeAttachment(clipId);
    setIsApplied(false);
  }, [bridge, clipId]);

  const handleOffsetChange = useCallback(
    (axis: "x" | "y", value: number) => {
      if (axis === "x") {
        setOffsetX(value);
      } else {
        setOffsetY(value);
      }
      if (isApplied) {
        bridge.setTrackingOffset(clipId, {
          x: axis === "x" ? value : offsetX,
          y: axis === "y" ? value : offsetY,
        });
      }
    },
    [bridge, clipId, isApplied, offsetX, offsetY],
  );

  const hasTrackingData =
    state.trackingData !== null || bridge.hasTrackingData(clipId);

  const confidences = state.trackingData?.confidence;
  const averageConfidence =
    confidences && confidences.length > 0
      ? confidences.reduce((sum, c) => sum + c, 0) / confidences.length
      : null;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 p-2 bg-primary/10 rounded-lg border border-primary/30">
        <Target size={16} className="text-primary" />
        <div className="flex-1">
          <span className="text-11px font-medium text-text-primary">
            {t("title")}
          </span>
          <p className="text-9px text-text-muted">
            {t("subtitle")}
          </p>
        </div>
      </div>

      {!state.isTracking && !hasTrackingData && (
        <>
          <div className="space-y-2">
            <span className="text-10px font-medium text-text-secondary">
              {t("trackingRegion")}
            </span>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-0.5">
                <label htmlFor={`${uid}-x`} className="text-9px text-text-muted">{t("xPosition")}</label>
                <input
                  id={`${uid}-x`}
                  type="number"
                  value={region.x}
                  onChange={(e) =>
                    setRegion({ ...region, x: Number(e.target.value) })
                  }
                  className="w-full px-2 py-1.5 text-10px bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
              <div className="space-y-0.5">
                <label htmlFor={`${uid}-y`} className="text-9px text-text-muted">{t("yPosition")}</label>
                <input
                  id={`${uid}-y`}
                  type="number"
                  value={region.y}
                  onChange={(e) =>
                    setRegion({ ...region, y: Number(e.target.value) })
                  }
                  className="w-full px-2 py-1.5 text-10px bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
              <div className="space-y-0.5">
                <label htmlFor={`${uid}-w`} className="text-9px text-text-muted">{t("width")}</label>
                <input
                  id={`${uid}-w`}
                  type="number"
                  value={region.width}
                  onChange={(e) =>
                    setRegion({ ...region, width: Number(e.target.value) })
                  }
                  className="w-full px-2 py-1.5 text-10px bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
              <div className="space-y-0.5">
                <label htmlFor={`${uid}-h`} className="text-9px text-text-muted">{t("height")}</label>
                <input
                  id={`${uid}-h`}
                  type="number"
                  value={region.height}
                  onChange={(e) =>
                    setRegion({ ...region, height: Number(e.target.value) })
                  }
                  className="w-full px-2 py-1.5 text-10px bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
            </div>
            <p className="text-9px text-text-muted text-center">
              {t("regionHint")}
            </p>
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
            <Settings2 size={12} />
            {t("advancedOptions")}
          </button>

          {showAdvanced && (
            <div className="space-y-3 p-2 bg-background-tertiary rounded-lg">
              <div className="space-y-1.5">
                <span className="text-10px font-medium text-text-secondary">
                  {t("algorithm")}
                </span>
                <div className="space-y-1">
                  {ALGORITHMS.map((algo) => (
                    <button
                      key={algo.id}
                      onClick={() => setAlgorithm(algo.id)}
                      className={`w-full flex items-center gap-2 p-2 rounded-lg text-left transition-colors ${
                        algorithm === algo.id
                          ? "bg-primary/20 border border-primary"
                          : "bg-background-secondary border border-transparent hover:border-border"
                      }`}
                    >
                      <div
                        className={`w-3 h-3 rounded-full border-2 flex items-center justify-center ${
                          algorithm === algo.id
                            ? "border-primary"
                            : "border-border"
                        }`}
                      >
                        {algorithm === algo.id && (
                          <div className="w-1.5 h-1.5 bg-primary rounded-full" />
                        )}
                      </div>
                      <div className="flex-1">
                        <span className="text-10px font-medium text-text-primary">
                          {t(`algorithms.${algo.key}.name` as never)}
                        </span>
                        <p className="text-8px text-text-muted">
                          {t(`algorithms.${algo.key}.description` as never)}
                        </p>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span id={`${uid}-confidence`} className="text-10px text-text-secondary">
                    {t("confidenceThreshold")}
                  </span>
                  <span className="text-10px font-mono text-text-primary">
                    {confidenceThreshold}%
                  </span>
                </div>
                <Slider
                  aria-labelledby={`${uid}-confidence`}
                  min={30}
                  max={95}
                  step={5}
                  value={[confidenceThreshold]}
                  onValueChange={(value) => setConfidenceThreshold(value[0])}
                />
                <p className="text-8px text-text-muted">
                  {t("confidenceHint")}
                </p>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span id={`${uid}-smoothing`} className="text-10px text-text-secondary">
                    {t("pathSmoothing")}
                  </span>
                  <span className="text-10px font-mono text-text-primary">
                    {smoothing}
                  </span>
                </div>
                <Slider
                  aria-labelledby={`${uid}-smoothing`}
                  min={0}
                  max={10}
                  step={1}
                  value={[smoothing]}
                  onValueChange={(value) => setSmoothing(value[0])}
                />
                <p className="text-8px text-text-muted">
                  {t("pathSmoothingHint")}
                </p>
              </div>
            </div>
          )}

          <button
            onClick={handleStartTracking}
            className="w-full py-2.5 bg-primary hover:bg-primary-hover rounded-lg text-11px font-medium text-primary-foreground flex items-center justify-center gap-2 transition-colors"
          >
            <Target size={14} />
            {t("startTracking")}
          </button>
        </>
      )}

      {state.isTracking && (
        <div className="space-y-3 p-3 bg-background-tertiary rounded-lg">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <div className="w-2 h-2 bg-primary rounded-full animate-pulse" />
              <span className="text-11px font-medium text-primary">
                {t("inProgress")}
              </span>
            </div>
            <button
              onClick={handleCancelTracking}
              className="p-1.5 text-text-muted hover:text-red-11 hover:bg-red-10/10 rounded transition-colors"
              title={t("cancelTracking")}
              aria-label={t("cancelTracking")}
            >
              <X size={14} />
            </button>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-10px">
              <span className="text-text-muted">{t("analyzingFrames")}</span>
              <span className="font-mono text-text-primary">
                {Math.round(state.progress)}%
              </span>
            </div>
            <div className="w-full h-2 bg-background-secondary rounded-full overflow-hidden">
              <div
                className="h-full bg-primary transition-all duration-200"
                style={{ width: `${state.progress}%` }}
              />
            </div>
          </div>

          {state.lostFrames.length > 0 && (
            <div className="flex items-center gap-2 p-2 bg-amber-9/10 border border-amber-8/20 rounded text-10px text-amber-11">
              <AlertTriangle size={12} />
              {t("lostFrames", { count: state.lostFrames.length })}
            </div>
          )}
        </div>
      )}

      {state.error && (
        <div className="p-3 bg-red-9/10 border border-red-8/30 rounded-lg text-10px text-red-11">
          <div className="flex items-center gap-2 font-medium mb-1">
            <AlertTriangle size={12} />
            {t("failed")}
          </div>
          <p className="text-9px text-red-11/80">{state.error}</p>
        </div>
      )}

      {hasTrackingData && !state.isTracking && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 p-2 bg-green-9/10 border border-green-8/30 rounded-lg">
            <Check size={14} className="text-green-11" />
            <div className="flex-1">
              <span className="text-10px font-medium text-green-11">
                {t("complete")}
              </span>
              {state.trackingData && (
                <p className="text-9px text-green-11/70">
                  {t("keyframesCaptured", {
                    count: state.trackingData.keyframes.length,
                  })}
                  {averageConfidence !== null &&
                    ` • ${t("avgConfidence", { percent: Math.round(averageConfidence * 100) })}`}
                  {state.trackingData.lostFrames.length > 0 &&
                    ` • ${t("framesLost", { count: state.trackingData.lostFrames.length })}`}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <span className="text-10px font-medium text-text-secondary flex items-center gap-2">
              <Move size={12} />
              {t("positionOffset")}
            </span>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-0.5">
                <label htmlFor={`${uid}-offset-x`} className="text-9px text-text-muted">{t("xOffset")}</label>
                <input
                  id={`${uid}-offset-x`}
                  type="number"
                  value={offsetX}
                  onChange={(e) =>
                    handleOffsetChange("x", Number(e.target.value))
                  }
                  className="w-full px-2 py-1.5 text-10px bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
              <div className="space-y-0.5">
                <label htmlFor={`${uid}-offset-y`} className="text-9px text-text-muted">{t("yOffset")}</label>
                <input
                  id={`${uid}-offset-y`}
                  type="number"
                  value={offsetY}
                  onChange={(e) =>
                    handleOffsetChange("y", Number(e.target.value))
                  }
                  className="w-full px-2 py-1.5 text-10px bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
                />
              </div>
            </div>
          </div>

          <div className="space-y-2">
            <Label className="text-10px font-medium text-text-secondary">
              {t("transformOptions")}
            </Label>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg">
                <Checkbox
                  id="apply-scale"
                  checked={applyScale}
                  onCheckedChange={(checked) => {
                    const value = checked === true;
                    setApplyScale(value);
                    if (isApplied) {
                      bridge.setApplyScale(clipId, value);
                    }
                  }}
                />
                <Label
                  htmlFor="apply-scale"
                  className="flex items-center gap-1 cursor-pointer"
                >
                  <Maximize2 size={10} className="text-text-muted" />
                  <span className="text-10px text-text-secondary">{t("scale")}</span>
                </Label>
              </div>
              <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg">
                <Checkbox
                  id="apply-rotation"
                  checked={applyRotation}
                  onCheckedChange={(checked) => {
                    const value = checked === true;
                    setApplyRotation(value);
                    if (isApplied) {
                      bridge.setApplyRotation(clipId, value);
                    }
                  }}
                />
                <Label
                  htmlFor="apply-rotation"
                  className="flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw size={10} className="text-text-muted" />
                  <span className="text-10px text-text-secondary">
                    {t("rotation")}
                  </span>
                </Label>
              </div>
            </div>
          </div>

          {!isApplied ? (
            <button
              onClick={handleApplyTracking}
              className="w-full py-2.5 bg-primary/20 border border-primary/30 rounded-lg text-11px font-medium text-primary hover:bg-primary/30 transition-colors"
            >
              {t("applyToClip")}
            </button>
          ) : (
            <div className="space-y-2">
              <div className="flex items-center gap-2 p-2 bg-primary/10 border border-primary/20 rounded-lg">
                <Check size={12} className="text-primary" />
                <span className="text-10px text-primary">
                  {t("applied")}
                </span>
              </div>
              <button
                onClick={handleRemoveTracking}
                className="w-full py-2 bg-red-9/10 border border-red-8/30 rounded-lg text-10px text-red-11 hover:bg-red-10/20 transition-colors"
              >
                {t("remove")}
              </button>
            </div>
          )}

          <button
            onClick={handleStartTracking}
            className="w-full flex items-center justify-center gap-2 py-1.5 text-9px text-text-muted hover:text-text-secondary transition-colors"
          >
            <RefreshCw size={10} />
            {t("retrack")}
          </button>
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

export default MotionTrackingSection;
