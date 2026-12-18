import React, { useState, useEffect } from "react";
import { useTranslations } from "use-intl";
import { RotateCcw } from "lucide-react";
import type { Clip } from "@actioneditor/core";
import { getSpeedEngine } from "@actioneditor/core";
import { useProjectStore } from "../../stores/project-store";
import { Input, Switch, Label } from "@actioneditor/ui";

interface SpeedSectionProps {
  clip: Clip;
}

const SPEED_PRESETS = [
  { label: "0.25×", value: 0.25 },
  { label: "0.5×", value: 0.5 },
  { label: "0.75×", value: 0.75 },
  { label: "1×", value: 1 },
  { label: "1.25×", value: 1.25 },
  { label: "1.5×", value: 1.5 },
  { label: "2×", value: 2 },
  { label: "3×", value: 3 },
  { label: "5×", value: 5 },
];

export const SpeedSection: React.FC<SpeedSectionProps> = ({ clip }) => {
  const t = useTranslations("inspector.speedSection");
  const speedEngine = getSpeedEngine();
  const { project } = useProjectStore();

  const [currentSpeed, setCurrentSpeed] = useState(
    speedEngine.getClipSpeed(clip.id) || 1,
  );
  const [isReversed, setIsReversed] = useState(() => {
    const speedData = speedEngine.getClipSpeedData(clip.id);
    return speedData?.reverse || false;
  });

  const [customSpeed, setCustomSpeed] = useState<string>(
    currentSpeed.toString(),
  );
  const [affectAudio, setAffectAudio] = useState(true);

  useEffect(() => {
    setCustomSpeed(currentSpeed.toString());
  }, [currentSpeed]);

  const hasAudio = () => {
    const audioTrack = project.timeline.tracks.find(
      (track) =>
        track.type === "audio" &&
        track.clips.some((audioClip) => audioClip.mediaId === clip.mediaId),
    );
    return !!audioTrack;
  };

  // The store action writes the SpeedEngine and the clip's own speed/duration
  // together and records one undo entry for the pair. This panel used to write the
  // store state directly, which bypassed history: a retime couldn't be undone.
  const setSpeed = useProjectStore((s) => s.setClipSpeed);

  const handleSpeedPreset = (speed: number) => {
    setSpeed(clip.id, { speed, affectLinkedAudio: affectAudio });
    setCurrentSpeed(speed);
  };

  const handleCustomSpeed = () => {
    const speed = parseFloat(customSpeed);
    if (!isNaN(speed) && speed >= 0.1 && speed <= 100) {
      setSpeed(clip.id, { speed, affectLinkedAudio: affectAudio });
      setCurrentSpeed(speed);
    }
  };

  const handleToggleReverse = () => {
    const newReversed = !isReversed;
    setSpeed(clip.id, {
      reversed: newReversed,
      affectLinkedAudio: affectAudio,
    });
    setIsReversed(newReversed);
  };

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2">
        {SPEED_PRESETS.map((preset) => (
          <button
            key={preset.value}
            onClick={() => handleSpeedPreset(preset.value)}
            className={`px-3 py-2 text-1 font-medium rounded-lg transition-all ${
              currentSpeed === preset.value
                ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20"
                : "bg-background-tertiary hover:bg-background-elevated text-text-secondary hover:text-text-primary border border-border"
            }`}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <div className="space-y-2">
        <Label className="text-1 text-text-tertiary">{t("customSpeed")}</Label>
        <div className="flex gap-2">
          <Input
            type="number"
            min={0.1}
            max={100}
            step={0.1}
            value={customSpeed}
            onChange={(e) => setCustomSpeed(e.target.value)}
            onBlur={handleCustomSpeed}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                handleCustomSpeed();
              }
            }}
            className="flex-1 bg-background-tertiary border-border text-text-primary"
            placeholder="1.0"
          />
          <span className="flex items-center text-1 text-text-tertiary">
            ×
          </span>
        </div>
        <p className="text-1 text-text-tertiary">
          {t("range")}
        </p>
      </div>

      {hasAudio() && (
        <div className="flex items-center justify-between p-3 rounded-lg bg-background-tertiary border border-border">
          <Label htmlFor="affect-audio" className="text-1 text-text-secondary">
            {t("applyToAudio")}
          </Label>
          <Switch
            id="affect-audio"
            checked={affectAudio}
            onCheckedChange={setAffectAudio}
          />
        </div>
      )}

      <button
        onClick={handleToggleReverse}
        className={`w-full px-3 py-2.5 rounded-lg text-2 font-medium transition-all flex items-center justify-center gap-2 ${
          isReversed
            ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20"
            : "bg-background-tertiary hover:bg-background-elevated text-text-secondary hover:text-text-primary border border-border"
        }`}
      >
        <RotateCcw size={14} />
        {isReversed ? t("reversed") : t("reverseClip")}
      </button>

      {(currentSpeed !== 1 || isReversed) && (
        <div className="p-3 rounded-lg bg-background-tertiary border border-border">
          <div className="text-1 text-text-tertiary mb-1">
            {t("currentSettings")}
          </div>
          <div className="text-2 text-text-primary">
            {isReversed
              ? t("speedReversed", { speed: currentSpeed })
              : t("speed", { speed: currentSpeed })}
          </div>
        </div>
      )}
    </div>
  );
};
