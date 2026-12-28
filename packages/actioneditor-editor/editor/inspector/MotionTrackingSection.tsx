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
import { useProjectStore } from "../../stores/project-store";
import { formatTimecode } from "../timeline/utils";
import { pinClip, releaseClip } from "../motion/apply-motion";
import { followersFor } from "../motion/pin-to-track";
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

/** Choose a clip and pin it to the tracked object. */
const PinToObject: React.FC<{ trackId: string }> = ({ trackId }) => {
  const t = useTranslations("inspectorSections.motionTrackingSection");
  const tKind = useTranslations("editorPanelsA.keyframeEditorPanel.clipKinds");
  const uid = useId();
  // Text and graphics live in the engines; every edit of one touches the project.
  useProjectStore((s) => s.project.modifiedAt);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [draft, setDraft] = useState({ offset: { x: 0, y: 0 }, applyScale: true, applyRotation: true });
  const [apart, setApart] = useState(false);

  const followers = followersFor(trackId);
  const pinned = followers.filter((f) => f.pin?.trackId === trackId);
  const follower = followers.find((f) => f.id === chosenId) ?? pinned[0];
  const pin = follower && pinned.includes(follower) ? follower.pin : undefined;
  const settings = pin ?? draft;

  const apply = async (next: typeof draft) => {
    if (!follower) return;
    try {
      await pinClip(follower.id, trackId, next);
      setApart(false);
    } catch {
      setApart(true);
    }
  };
  const change = (part: Partial<typeof draft>) => {
    const next = {
      offset: settings.offset,
      applyScale: settings.applyScale,
      applyRotation: settings.applyRotation,
      ...part,
    };
    setDraft(next);
    if (pin) void apply(next);
  };

  if (followers.length === 0) {
    return <p className="text-10px text-text-muted">{t("noFollowers")}</p>;
  }
  return (
    <>
      <div className="space-y-1">
        <label htmlFor={`${uid}-clip`} className="text-10px font-medium text-text-secondary">
          {t("followingClip")}
        </label>
        <select
          id={`${uid}-clip`}
          value={follower?.id ?? ""}
          onChange={(e) => {
            setChosenId(e.target.value);
            setApart(false);
          }}
          className="w-full text-11px px-2 py-1 rounded-lg border border-border bg-background text-text-primary"
        >
          {!follower && <option value="">{t("chooseClip")}</option>}
          {followers.map((f) => (
            <option key={f.id} value={f.id}>
              {`${tKind(f.kind)} · ${f.name.slice(0, 40) || formatTimecode(f.startTime)}`}
            </option>
          ))}
        </select>
      </div>

      <div className="space-y-2">
        <span className="text-10px font-medium text-text-secondary flex items-center gap-2">
          <Move size={12} />
          {t("positionOffset")}
        </span>
        <div className="grid grid-cols-2 gap-2">
          {(["x", "y"] as const).map((axis) => (
            <div key={axis} className="space-y-0.5">
              <label htmlFor={`${uid}-offset-${axis}`} className="text-9px text-text-muted">
                {t(axis === "x" ? "xOffset" : "yOffset")}
              </label>
              <input
                id={`${uid}-offset-${axis}`}
                type="number"
                value={settings.offset[axis]}
                onChange={(e) => change({ offset: { ...settings.offset, [axis]: Number(e.target.value) } })}
                className="w-full px-2 py-1.5 text-10px bg-background-secondary border border-border rounded focus:border-primary focus:outline-none"
              />
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <Label className="text-10px font-medium text-text-secondary">
          {t("transformOptions")}
        </Label>
        <div className="grid grid-cols-2 gap-2">
          <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg">
            <Checkbox
              id={`${uid}-scale`}
              checked={settings.applyScale}
              onCheckedChange={(checked) => change({ applyScale: checked === true })}
            />
            <Label htmlFor={`${uid}-scale`} className="flex items-center gap-1 cursor-pointer">
              <Maximize2 size={10} className="text-text-muted" />
              <span className="text-10px text-text-secondary">{t("scale")}</span>
            </Label>
          </div>
          <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg">
            <Checkbox
              id={`${uid}-rotation`}
              checked={settings.applyRotation}
              onCheckedChange={(checked) => change({ applyRotation: checked === true })}
            />
            <Label htmlFor={`${uid}-rotation`} className="flex items-center gap-1 cursor-pointer">
              <RotateCcw size={10} className="text-text-muted" />
              <span className="text-10px text-text-secondary">{t("rotation")}</span>
            </Label>
          </div>
        </div>
      </div>

      <button
        type="button"
        onClick={() => void apply(settings)}
        disabled={!follower}
        className="w-full py-2.5 bg-primary/20 border border-primary/30 rounded-lg text-11px font-medium text-primary hover:bg-primary/30 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {t("applyToClip")}
      </button>
      {apart && (
        <p role="alert" className="flex items-center gap-2 text-10px text-red-11">
          <AlertTriangle size={12} />
          {t("neverTogether")}
        </p>
      )}
      {follower && pin && (
        <div className="space-y-2">
          <div className="p-2 bg-primary/10 border border-primary/20 rounded-lg">
            <span className="flex items-center gap-2 text-10px text-primary">
              <Check size={12} />
              {t("applied")}
            </span>
            <p className="text-9px text-text-muted">{t("applyAgain")}</p>
          </div>
          <button
            type="button"
            onClick={() => void releaseClip(follower.id)}
            className="w-full py-2 bg-red-9/10 border border-red-8/30 rounded-lg text-10px text-red-11 hover:bg-red-10/20 transition-colors"
          >
            {t("remove")}
          </button>
        </div>
      )}
    </>
  );
};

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
  const [smoothing, setSmoothing] = useState(0);
  /** The track whose settings are open, to track again with others. A new run makes a new track, which closes them. */
  const [changingTrack, setChangingTrack] = useState<string | null>(null);

  const bridge = getMotionTrackingBridge();

  useEffect(() => bridge.subscribe(setState), [bridge]);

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

  // This clip's own latest path: the bridge's state is of whichever clip was tracked last.
  const track = bridge.getTrackingDataForClip(clipId).at(-1);
  const changing = track !== undefined && changingTrack === track.trackId;
  const averageConfidence = track?.confidence.length
    ? track.confidence.reduce((sum, c) => sum + c, 0) / track.confidence.length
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

      {track && !state.isTracking && (
        <div className="space-y-3">
          <div className="flex items-center gap-2 p-2 bg-green-9/10 border border-green-8/30 rounded-lg">
            <Check size={14} className="text-green-11" />
            <div className="flex-1">
              <span className="text-10px font-medium text-green-11">
                {t("complete")}
              </span>
              <p className="text-9px text-green-11/70">
                {t("keyframesCaptured", { count: track.keyframes.length })}
                {averageConfidence !== null &&
                  ` • ${t("avgConfidence", { percent: Math.round(averageConfidence * 100) })}`}
                {track.lostFrames.length > 0 &&
                  ` • ${t("framesLost", { count: track.lostFrames.length })}`}
              </p>
            </div>
          </div>

          <PinToObject key={track.trackId} trackId={track.trackId} />

          <button
            type="button"
            aria-expanded={changing}
            onClick={() => {
              if (!changing) {
                setRegion(track.region);
                setAlgorithm(track.algorithm ?? "optical-flow");
              }
              setChangingTrack(changing ? null : track.trackId);
            }}
            className="w-full flex items-center justify-center gap-2 py-1.5 text-9px text-text-muted hover:text-text-secondary transition-colors"
          >
            <RefreshCw size={10} />
            {t("retrack")}
          </button>
        </div>
      )}

      {!state.isTracking && (!track || changing) && (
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

      <div className="pt-2 border-t border-border">
        <p className="text-9px text-text-muted text-center">
          {t("footer")}
        </p>
      </div>
    </div>
  );
};

export default MotionTrackingSection;
