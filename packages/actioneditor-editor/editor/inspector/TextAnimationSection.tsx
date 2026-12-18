import React, { useCallback, useSyncExternalStore } from "react";
import { Type, Clock, Play } from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";
import {
  getTextAnimation,
  isBuiltInTextAnimation,
  listTextAnimations,
  onTextAnimationsChanged,
  type TextAnimationDefinition,
  type TextAnimationId,
  type TextAnimationParams,
} from "@actioneditor/core";
import {
  effectiveUnitAndStagger,
  genericTextAnimationSettings,
  isRegisteredTextAnimation,
  pickedDurations,
  staggerMin,
  TEXT_ANIMATION_STAGGER_MAX,
  TEXT_ANIMATION_STAGGER_STEP,
  TEXT_ANIMATION_UNITS,
  type TextAnimationSettingsPatch,
  type TextAnimationUnit,
  withTextAnimationSettings,
} from "./text-animation-settings";
import {
  LabeledSlider,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@actioneditor/ui";

/**
 * The menu: every registered animation that is not hidden, built-ins first
 * in their fixed order, then the ones plugins registered. A built-in's label
 * comes from inspectorSections.textAnimationSection.presets, a plugin's from
 * its registration.
 */
const menuAnimations = (): TextAnimationDefinition[] =>
  listTextAnimations().filter((def) => !def.hidden);

/** "slide-left" → "slideLeft", the message key for a preset or easing id. */
const messageKey = (id: string): string =>
  id.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

const Slider = LabeledSlider;

const PresetSelector: React.FC<{
  value: TextAnimationId;
  onChange: (preset: TextAnimationId) => void;
}> = ({ value, onChange }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  // The registry's list is the same array until an animation is added or removed.
  const registered = useSyncExternalStore(
    onTextAnimationsChanged,
    listTextAnimations,
    listTextAnimations,
  );
  const options = React.useMemo(() => menuAnimations(), [registered]);
  const current = registered.find((def) => def.id === value);
  // A clip can name an animation the menu does not offer (hidden, or from a
  // plugin that is not here): it is listed so the menu shows what is set.
  const listed = options.some((def) => def.id === value);
  const label = (def: TextAnimationDefinition): string =>
    isBuiltInTextAnimation(def.id) &&
    t.has(`presets.${messageKey(def.id)}.label` as never)
      ? t(`presets.${messageKey(def.id)}.label` as never)
      : def.label;
  const description = isBuiltInTextAnimation(value)
    ? t.has(`presets.${messageKey(value)}.description` as never)
      ? t(`presets.${messageKey(value)}.description` as never)
      : null
    : (current?.description ?? null);
  return (
  <div className="space-y-2">
    <span className="text-10px text-text-secondary">{t("animationPreset")}</span>
    <Select value={value} onValueChange={(v) => onChange(v)}>
      <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary">
        <SelectValue />
      </SelectTrigger>
      <SelectContent className="bg-background-secondary border-border max-h-60">
        {options.map((def) => (
          <SelectItem key={def.id} value={def.id}>
            {label(def)}
          </SelectItem>
        ))}
        {!listed && (
          <SelectItem key={value} value={value}>
            {current ? label(current) : value}
          </SelectItem>
        )}
      </SelectContent>
    </Select>
    <p className="text-9px text-text-muted">{description}</p>
  </div>
  );
};

const EasingSelector: React.FC<{
  value: string;
  onChange: (easing: string) => void;
}> = ({ value, onChange }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const easingOptions = ["linear", "ease-in", "ease-out", "ease-in-out"];

  return (
    <div className="space-y-1">
      <span className="text-10px text-text-secondary">{t("easing")}</span>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary text-10px">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="bg-background-secondary border-border">
          {easingOptions.map((option) => (
            <SelectItem key={option} value={option}>
              {t(`easings.${messageKey(option)}` as never)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
};

interface TextAnimationSectionProps {
  clipId: string;
}

export const TextAnimationSection: React.FC<TextAnimationSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const getTextClip = useProjectStore((state) => state.getTextClip);
  // The store's signature still names the built-ins only; it passes the id
  // straight to the engine, which takes a registered animation's id too.
  const applyTextAnimationPreset = useProjectStore(
    (state) => state.applyTextAnimationPreset,
  ) as (
    clipId: string,
    preset: TextAnimationId,
    inDuration?: number,
    outDuration?: number,
    params?: Partial<TextAnimationParams>,
  ) => unknown;
  const updateTextAnimation = useProjectStore(
    (state) => state.updateTextAnimation,
  );
  useProjectStore((state) => state.project);
  // A registered animation taken out (its plugin switched off) redraws this.
  useSyncExternalStore(onTextAnimationsChanged, listTextAnimations, listTextAnimations);

  const textClip = getTextClip(clipId);

  const currentPreset: TextAnimationId =
    textClip?.animation?.preset || "none";
  const inDuration = textClip?.animation?.inDuration ?? 0.5;
  const outDuration = textClip?.animation?.outDuration ?? 0.5;
  const easing = textClip?.animation?.params?.easing ?? "ease-out";
  const clipDuration = textClip?.duration ?? 10;
  // Slider max should be the clip duration so typewriter etc. can span
  // the full clip. Ensure at least 1s minimum for edge cases.
  const maxDuration = Math.max(1, Math.round(clipDuration * 10) / 10);

  // A registered animation (not a built-in) has no block below: it gets the
  // generic controls its definition names (./text-animation-settings.ts), and
  // its clip values are edited in place so its unit and stagger are kept.
  const currentDefinition = getTextAnimation(currentPreset);
  const registered = isRegisteredTextAnimation(currentDefinition);
  const genericSettings = genericTextAnimationSettings(currentDefinition);
  const { unit: currentUnit, stagger: currentStagger } = effectiveUnitAndStagger(
    textClip?.animation,
    currentDefinition,
  );
  const currentAnimation = textClip?.animation;
  /** Change a registered animation's settings; false when the animation is a built-in. */
  const patchRegistered = useCallback(
    (patch: TextAnimationSettingsPatch): boolean => {
      if (!registered || !currentAnimation) return false;
      updateTextAnimation(clipId, withTextAnimationSettings(currentAnimation, patch));
      return true;
    },
    [registered, currentAnimation, updateTextAnimation, clipId],
  );

  const handlePresetChange = useCallback(
    (preset: TextAnimationId) => {
      // A registered animation says how long it runs when first picked.
      const picked = pickedDurations(getTextAnimation(preset), clipDuration);
      if (picked) {
        applyTextAnimationPreset(clipId, preset, picked.inDuration, picked.outDuration);
        return;
      }
      // For typewriter & word-by-word, default the in-duration to
      // most of the clip so characters/words have time to appear.
      const isRevealPreset = preset === "typewriter" || preset === "word-by-word";
      const defaultIn = isRevealPreset
        ? Math.round(clipDuration * 0.8 * 10) / 10
        : inDuration;
      const defaultOut = isRevealPreset ? 0 : outDuration;
      applyTextAnimationPreset(clipId, preset, defaultIn, defaultOut);
    },
    [clipId, applyTextAnimationPreset, inDuration, outDuration, clipDuration],
  );

  const handleInDurationChange = useCallback(
    (newInDuration: number) => {
      if (patchRegistered({ inDuration: newInDuration })) return;
      applyTextAnimationPreset(
        clipId,
        currentPreset,
        newInDuration,
        outDuration,
      );
    },
    [clipId, applyTextAnimationPreset, currentPreset, outDuration, patchRegistered],
  );

  const handleOutDurationChange = useCallback(
    (newOutDuration: number) => {
      if (patchRegistered({ outDuration: newOutDuration })) return;
      applyTextAnimationPreset(
        clipId,
        currentPreset,
        inDuration,
        newOutDuration,
      );
    },
    [clipId, applyTextAnimationPreset, currentPreset, inDuration, patchRegistered],
  );

  const handleEasingChange = useCallback(
    (newEasing: string) => {
      if (patchRegistered({ easing: newEasing as TextAnimationParams["easing"] })) return;
      applyTextAnimationPreset(clipId, currentPreset, inDuration, outDuration, {
        easing: newEasing as TextAnimationParams["easing"],
      });
    },
    [clipId, applyTextAnimationPreset, currentPreset, inDuration, outDuration, patchRegistered],
  );

  if (!textClip) {
    return (
      <div className="p-4 text-center">
        <Type size={24} className="mx-auto mb-2 text-text-muted" />
        <p className="text-10px text-text-muted">{t("noTextClip")}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <PresetSelector value={currentPreset} onChange={handlePresetChange} />

      {currentPreset !== "none" && (
        <>
          <div className="space-y-3 p-3 bg-background-tertiary rounded-lg">
            <div className="flex items-center gap-2 mb-2">
              <Clock size={12} className="text-text-muted" />
              <span className="text-10px text-text-secondary font-medium">
                {t("timing")}
              </span>
            </div>

            <Slider
              label={t("inDuration")}
              value={inDuration}
              onChange={handleInDurationChange}
              min={0}
              max={maxDuration}
              step={0.1}
              unit="s"
            />

            <Slider
              label={t("outDuration")}
              value={outDuration}
              onChange={handleOutDurationChange}
              min={0}
              max={maxDuration}
              step={0.1}
              unit="s"
            />
          </div>

          {/* A registered animation: the generic controls its definition names. */}
          {(genericSettings.includes("unit") || genericSettings.includes("stagger")) && (
            <div
              className="space-y-3 p-3 bg-background-tertiary rounded-lg"
              data-text-animation-generic={currentPreset}
            >
              <span className="text-10px text-text-secondary font-medium">
                {t("generic.heading")}
              </span>
              {genericSettings.includes("unit") && (
                <div className="space-y-1">
                  <span className="text-10px text-text-secondary">{t("generic.unit")}</span>
                  <Select
                    value={currentUnit}
                    onValueChange={(v) => patchRegistered({ unit: v as TextAnimationUnit })}
                  >
                    <SelectTrigger className="w-full bg-background-tertiary border-border text-text-primary text-10px">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="bg-background-secondary border-border">
                      {TEXT_ANIMATION_UNITS.map((unit) => (
                        <SelectItem key={unit} value={unit}>
                          {t(`generic.units.${unit}`)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {genericSettings.includes("stagger") && (
                // In milliseconds: the slider shows one decimal, and a stagger is hundredths of a second.
                <Slider
                  label={t("generic.stagger")}
                  value={Math.round(currentStagger * 1000)}
                  onChange={(v) => patchRegistered({ stagger: v / 1000 })}
                  min={staggerMin(currentDefinition) * 1000}
                  max={TEXT_ANIMATION_STAGGER_MAX * 1000}
                  step={TEXT_ANIMATION_STAGGER_STEP * 1000}
                  unit="ms"
                />
              )}
            </div>
          )}

          {/* A built-in reads the clip's easing; a registered one only when it says so. */}
          {(!registered || genericSettings.includes("easing")) && (
            <div className="p-3 bg-background-tertiary rounded-lg">
              <EasingSelector value={easing} onChange={handleEasingChange} />
            </div>
          )}

          <div className="p-3 bg-background-secondary rounded-lg border border-border">
            <div className="flex items-center gap-2 mb-2">
              <Play size={12} className="text-text-muted" />
              <span className="text-10px text-text-secondary font-medium">
                {t("preview")}
              </span>
            </div>
            <p className="text-9px text-text-muted">
              {t("previewNote", {
                seconds: (inDuration + outDuration).toFixed(1),
              })}
            </p>
          </div>
        </>
      )}

      {/* Not on the seam yet: one settings block per built-in, keep in step
          with TextAnimationPreset in core's text/types.ts. A registered
          animation has no block here: it has the generic controls above. */}
      {currentPreset === "fade" && (
        <FadeParams clipId={clipId} animation={textClip.animation} />
      )}

      {(currentPreset === "slide-left" ||
        currentPreset === "slide-right" ||
        currentPreset === "slide-up" ||
        currentPreset === "slide-down") && (
        <SlideParams clipId={clipId} animation={textClip.animation} />
      )}

      {currentPreset === "scale" && (
        <ScaleParams clipId={clipId} animation={textClip.animation} />
      )}

      {currentPreset === "bounce" && (
        <BounceParams clipId={clipId} animation={textClip.animation} />
      )}

      {currentPreset === "rotate" && (
        <RotateParams clipId={clipId} animation={textClip.animation} />
      )}

      {currentPreset === "wave" && (
        <WaveParams clipId={clipId} animation={textClip.animation} />
      )}

      {currentPreset === "shake" && (
        <ShakeParams clipId={clipId} animation={textClip.animation} />
      )}

      {currentPreset === "pop" && (
        <PopParams clipId={clipId} animation={textClip.animation} />
      )}

      {currentPreset === "glitch" && (
        <GlitchParams clipId={clipId} animation={textClip.animation} />
      )}
    </div>
  );
};

const FadeParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const startOpacity = animation?.params?.fadeOpacity?.start ?? 0;
  const endOpacity = animation?.params?.fadeOpacity?.end ?? 1;

  const handleChange = (start: number, end: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "fade",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { fadeOpacity: { start, end } },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("fadeSettings")}
      </span>
      <Slider
        label={t("startOpacity")}
        value={startOpacity}
        onChange={(v) => handleChange(v, endOpacity)}
        min={0}
        max={1}
        step={0.1}
        unit=""
      />
      <Slider
        label={t("endOpacity")}
        value={endOpacity}
        onChange={(v) => handleChange(startOpacity, v)}
        min={0}
        max={1}
        step={0.1}
        unit=""
      />
    </div>
  );
};

const SlideParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams; preset?: TextAnimationId };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const slideDistance = animation?.params?.slideDistance ?? 0.2;

  const handleChange = (distance: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      textClip.animation.preset,
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { slideDistance: distance },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("slideSettings")}
      </span>
      <Slider
        label={t("distance")}
        value={slideDistance}
        onChange={handleChange}
        min={0.05}
        max={1}
        step={0.05}
        unit=""
      />
    </div>
  );
};

const ScaleParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const scaleFrom = animation?.params?.scaleFrom ?? 0;
  const scaleTo = animation?.params?.scaleTo ?? 1;

  const handleChange = (from: number, to: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "scale",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { scaleFrom: from, scaleTo: to },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("scaleSettings")}
      </span>
      <Slider
        label={t("scaleFrom")}
        value={scaleFrom}
        onChange={(v) => handleChange(v, scaleTo)}
        min={0}
        max={2}
        step={0.1}
        unit="x"
      />
      <Slider
        label={t("scaleTo")}
        value={scaleTo}
        onChange={(v) => handleChange(scaleFrom, v)}
        min={0}
        max={2}
        step={0.1}
        unit="x"
      />
    </div>
  );
};

const BounceParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const bounceHeight = animation?.params?.bounceHeight ?? 0.1;
  const bounceCount = animation?.params?.bounceCount ?? 3;

  const handleChange = (height: number, count: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "bounce",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { bounceHeight: height, bounceCount: count },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("bounceSettings")}
      </span>
      <Slider
        label={t("height")}
        value={bounceHeight}
        onChange={(v) => handleChange(v, bounceCount)}
        min={0.01}
        max={0.5}
        step={0.01}
        unit=""
      />
      <Slider
        label={t("bounces")}
        value={bounceCount}
        onChange={(v) => handleChange(bounceHeight, Math.round(v))}
        min={1}
        max={10}
        step={1}
        unit=""
      />
    </div>
  );
};

const RotateParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const rotateAngle = animation?.params?.rotateAngle ?? 360;

  const handleChange = (angle: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "rotate",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { rotateAngle: angle },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("rotateSettings")}
      </span>
      <Slider
        label={t("angle")}
        value={rotateAngle}
        onChange={handleChange}
        min={-720}
        max={720}
        step={15}
        unit="°"
      />
    </div>
  );
};

const WaveParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const waveAmplitude = animation?.params?.waveAmplitude ?? 0.02;
  const waveFrequency = animation?.params?.waveFrequency ?? 2;

  const handleChange = (amplitude: number, frequency: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "wave",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { waveAmplitude: amplitude, waveFrequency: frequency },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("waveSettings")}
      </span>
      <Slider
        label={t("amplitude")}
        value={waveAmplitude}
        onChange={(v) => handleChange(v, waveFrequency)}
        min={0.005}
        max={0.1}
        step={0.005}
        unit=""
      />
      <Slider
        label={t("frequency")}
        value={waveFrequency}
        onChange={(v) => handleChange(waveAmplitude, v)}
        min={0.5}
        max={5}
        step={0.5}
        unit=""
      />
    </div>
  );
};

const ShakeParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const shakeIntensity = animation?.params?.shakeIntensity ?? 0.01;
  const shakeSpeed = animation?.params?.shakeSpeed ?? 20;

  const handleChange = (intensity: number, speed: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "shake",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { shakeIntensity: intensity, shakeSpeed: speed },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("shakeSettings")}
      </span>
      <Slider
        label={t("intensity")}
        value={shakeIntensity}
        onChange={(v) => handleChange(v, shakeSpeed)}
        min={0.001}
        max={0.05}
        step={0.001}
        unit=""
      />
      <Slider
        label={t("speed")}
        value={shakeSpeed}
        onChange={(v) => handleChange(shakeIntensity, v)}
        min={5}
        max={50}
        step={5}
        unit=""
      />
    </div>
  );
};

const PopParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const popOvershoot = animation?.params?.popOvershoot ?? 1.2;

  const handleChange = (overshoot: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "pop",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { popOvershoot: overshoot },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("popSettings")}
      </span>
      <Slider
        label={t("overshoot")}
        value={popOvershoot}
        onChange={handleChange}
        min={1}
        max={2}
        step={0.05}
        unit="x"
      />
    </div>
  );
};

const GlitchParams: React.FC<{
  clipId: string;
  animation?: { params?: TextAnimationParams };
}> = ({ clipId, animation }) => {
  const t = useTranslations("inspectorSections.textAnimationSection");
  const { applyTextAnimationPreset, getTextClip } = useProjectStore();
  const textClip = getTextClip(clipId);

  const glitchIntensity = animation?.params?.glitchIntensity ?? 0.02;
  const glitchSpeed = animation?.params?.glitchSpeed ?? 10;

  const handleChange = (intensity: number, speed: number) => {
    if (!textClip?.animation) return;
    applyTextAnimationPreset(
      clipId,
      "glitch",
      textClip.animation.inDuration,
      textClip.animation.outDuration,
      { glitchIntensity: intensity, glitchSpeed: speed },
    );
  };

  return (
    <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
      <span className="text-10px text-text-secondary font-medium">
        {t("glitchSettings")}
      </span>
      <Slider
        label={t("intensity")}
        value={glitchIntensity}
        onChange={(v) => handleChange(v, glitchSpeed)}
        min={0.005}
        max={0.1}
        step={0.005}
        unit=""
      />
      <Slider
        label={t("speed")}
        value={glitchSpeed}
        onChange={(v) => handleChange(glitchIntensity, v)}
        min={1}
        max={30}
        step={1}
        unit=""
      />
    </div>
  );
};

export default TextAnimationSection;
