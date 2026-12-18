import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import {
  ArrowRight,
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  X,
  Check,
} from "lucide-react";
import {
  applyTransition,
  applyTransitionRemoval,
  applyTransitionUpdate,
  getTransitionBridge,
  transitionTypeInfo,
  type TransitionTypeInfo,
} from "../../bridges/transition-bridge";
import type { Transition, Clip } from "@actioneditor/core";
import {
  getTransition,
  isBuiltInTransition,
  listTransitions,
  onTransitionsChanged,
  type TransitionId,
} from "@actioneditor/core";
import { toast } from "../../stores/notification-store";
import { LabeledSlider, Switch } from "@actioneditor/ui";

const TransitionSlider = LabeledSlider;

/** The picker's list: every registered transition, kept current as plugins come and go. */
function useTransitionTypes(): TransitionTypeInfo[] {
  const [descriptors, setDescriptors] = useState(listTransitions);
  useEffect(() => {
    // One may have been registered between the first render and this effect.
    setDescriptors(listTransitions());
    return onTransitionsChanged(() => setDescriptors(listTransitions()));
  }, []);
  return useMemo(() => descriptors.map(transitionTypeInfo), [descriptors]);
}

/**
 * Direction Selector Component
 */
const DirectionSelector: React.FC<{
  value: string;
  onChange: (direction: string) => void;
  options?: string[];
}> = ({ value, onChange, options = ["left", "right", "up", "down"] }) => {
  const t = useTranslations("inspectorSections.transitionInspector");
  const directionIcons: Record<string, React.ReactNode> = {
    left: <ArrowLeft size={14} />,
    right: <ArrowRight size={14} />,
    up: <ArrowUp size={14} />,
    down: <ArrowDown size={14} />,
  };

  return (
    <div className="space-y-1">
      <span className="text-10px text-text-secondary">{t("direction")}</span>
      <div className="grid grid-cols-4 gap-1">
        {options.map((dir) => (
          <button
            key={dir}
            onClick={() => onChange(dir)}
            className={`p-2 rounded-lg border transition-colors flex items-center justify-center ${
              value === dir
                ? "bg-primary/20 border-primary text-primary"
                : "bg-background-tertiary border-border text-text-secondary hover:text-text-primary"
            }`}
            title={
              t.has(`directions.${dir}` as never)
                ? t(`directions.${dir}` as never)
                : dir.charAt(0).toUpperCase() + dir.slice(1)
            }
          >
            {directionIcons[dir] || dir}
          </button>
        ))}
      </div>
    </div>
  );
};

const Toggle: React.FC<{
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
}> = ({ label, value, onChange }) => (
  <div className="flex items-center justify-between">
    <span className="text-10px text-text-secondary">{label}</span>
    <Switch checked={value} onCheckedChange={onChange} />
  </div>
);

/**
 * Transition Preview Animation Component
 */
const TransitionPreview: React.FC<{
  type: TransitionId;
  isPlaying: boolean;
}> = ({ type, isPlaying }) => {
  const [progress, setProgress] = React.useState(0);

  React.useEffect(() => {
    if (!isPlaying) {
      setProgress(0);
      return;
    }

    const duration = 1000;
    const startTime = Date.now();
    let animationFrame: number;

    const animate = () => {
      const elapsed = Date.now() - startTime;
      const p = Math.min(elapsed / duration, 1);
      setProgress(p);

      if (p < 1) {
        animationFrame = requestAnimationFrame(animate);
      } else {
        setTimeout(() => setProgress(0), 200);
      }
    };

    animationFrame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(animationFrame);
  }, [isPlaying]);

  // Not on the seam yet: the card's CSS stand-in for each built-in, keep in
  // step with BUILT_IN_TRANSITIONS in core's video/transition-builtins.ts.
  // A registered transition has no case here and takes the default.
  const getTransitionStyle = (): {
    clipA: React.CSSProperties;
    clipB: React.CSSProperties;
  } => {
    const p = progress;
    switch (type) {
      case "crossfade":
        return {
          clipA: { opacity: 1 - p },
          clipB: { opacity: p },
        };
      case "wipe":
        return {
          clipA: { clipPath: `inset(0 ${p * 100}% 0 0)` },
          clipB: { clipPath: `inset(0 0 0 ${(1 - p) * 100}%)` },
        };
      case "slide":
        return {
          clipA: { transform: `translateX(${-p * 100}%)` },
          clipB: { transform: `translateX(${(1 - p) * 100}%)` },
        };
      case "push":
        return {
          clipA: { transform: `translateX(${-p * 100}%)` },
          clipB: { transform: `translateX(${(1 - p) * 100}%)` },
        };
      case "zoom":
        return {
          clipA: { transform: `scale(${1 + p * 2})`, opacity: 1 - p },
          clipB: { transform: `scale(${2 - p})`, opacity: p },
        };
      case "dipToBlack":
        return {
          clipA: { opacity: p < 0.5 ? 1 - p * 2 : 0 },
          clipB: { opacity: p > 0.5 ? (p - 0.5) * 2 : 0 },
        };
      case "dipToWhite":
        return {
          clipA: { opacity: p < 0.5 ? 1 - p * 2 : 0 },
          clipB: { opacity: p > 0.5 ? (p - 0.5) * 2 : 0 },
        };
      default:
        // A registered transition draws on a canvas; the card stands in for
        // it with a crossfade.
        return {
          clipA: { opacity: 1 - p },
          clipB: { opacity: p },
        };
    }
  };

  const styles = getTransitionStyle();
  const dipColor = type === "dipToWhite" ? "bg-white" : "bg-black";

  return (
    <div className="relative w-full h-8 rounded overflow-hidden bg-background-secondary mb-2">
      <div
        className="absolute inset-0 bg-primary/20"
        style={{ ...styles.clipA, transition: "none" }}
      />
      <div
        className="absolute inset-0 bg-green-9/30"
        style={{ ...styles.clipB, transition: "none" }}
      />
      {(type === "dipToBlack" || type === "dipToWhite") && (
        <div
          className={`absolute inset-0 ${dipColor}`}
          style={{
            opacity: progress < 0.5 ? progress * 2 : (1 - progress) * 2,
            transition: "none",
          }}
        />
      )}
    </div>
  );
};

/**
 * Transition Type Card Component with Preview
 */
const TransitionTypeCard: React.FC<{
  typeInfo: TransitionTypeInfo;
  isSelected: boolean;
  onSelect: () => void;
}> = ({ typeInfo, isSelected, onSelect }) => {
  const t = useTranslations("inspectorSections.transitionInspector");
  // Names and descriptions come from the transition bridge; translate by type.
  const name = t.has(`types.${typeInfo.type}.name` as never)
    ? t(`types.${typeInfo.type}.name` as never)
    : typeInfo.name;
  const description = t.has(`types.${typeInfo.type}.description` as never)
    ? t(`types.${typeInfo.type}.description` as never)
    : typeInfo.description;
  const [isHovered, setIsHovered] = React.useState(false);

  return (
    <button
      onClick={onSelect}
      onMouseEnter={() => setIsHovered(true)}
      onMouseLeave={() => setIsHovered(false)}
      className={`p-3 rounded-lg border transition-all text-left ${
        isSelected
          ? "bg-primary/20 border-primary"
          : "bg-background-tertiary border-border hover:border-text-secondary"
      }`}
    >
      <TransitionPreview
        type={typeInfo.type}
        isPlaying={isHovered || isSelected}
      />
      <div className="flex items-center justify-between mb-1">
        <span
          className={`text-10px font-medium ${
            isSelected ? "text-primary" : "text-text-primary"
          }`}
        >
          {name}
        </span>
        {isSelected && <Check size={12} className="text-primary" />}
      </div>
      <p className="text-9px text-text-muted">{description}</p>
    </button>
  );
};

/**
 * TransitionInspector Props
 */
interface TransitionInspectorProps {
  clipA: Clip;
  clipB: Clip;
  transition?: Transition;
  onTransitionCreate?: (transition: Transition) => void;
  onTransitionUpdate?: (
    transitionId: string,
    updates: Partial<Transition>,
  ) => void;
  onTransitionRemove?: (transitionId: string) => void;
}

/**
 * TransitionInspector Component
 *
 * - 12.1: Display available transition types
 * - 12.2: Apply transition with specified duration
 * - 12.3: Update blend timing when duration is adjusted
 */
export const TransitionInspector: React.FC<TransitionInspectorProps> = ({
  clipA,
  clipB,
  transition,
  onTransitionCreate,
  onTransitionUpdate,
  onTransitionRemove,
}) => {
  const t = useTranslations("inspectorSections.transitionInspector");
  const bridge = getTransitionBridge();
  const transitionTypes = useTransitionTypes();

  // Local state for creating new transitions
  const [selectedType, setSelectedType] = useState<TransitionId>(
    transition?.type || "crossfade",
  );
  const [duration, setDuration] = useState<number>(transition?.duration || 1.0);
  const [params, setParams] = useState<Record<string, unknown>>(
    transition?.params || bridge.getDefaultParams(selectedType),
  );

  // Validate transition
  const validation = useMemo(() => {
    if (!bridge.isInitialized()) {
      bridge.initialize();
    }
    return bridge.validateTransition(clipA, clipB, duration);
  }, [clipA, clipB, duration]);

  // Handle type change
  const handleTypeChange = useCallback(
    (type: TransitionId) => {
      setSelectedType(type);
      const defaultParams = bridge.getDefaultParams(type);
      setParams(defaultParams);
      // A registered transition says how long it likes to run; the built-ins
      // keep whatever the slider holds, as before.
      if (!transition && !isBuiltInTransition(type)) {
        const preferred = getTransition(type)?.defaultDuration;
        if (preferred) {
          setDuration(
            validation.maxDuration
              ? Math.min(preferred, validation.maxDuration)
              : preferred,
          );
        }
      }

      if (transition) {
        void applyTransitionUpdate(transition.id, {
          type,
          params: defaultParams,
        });
        onTransitionUpdate?.(transition.id, {
          type,
          params: defaultParams,
        });
      }
    },
    [transition, onTransitionUpdate, validation.maxDuration],
  );

  // Handle duration change
  const handleDurationChange = useCallback(
    (newDuration: number) => {
      const clampedDuration = validation.maxDuration
        ? Math.min(newDuration, validation.maxDuration)
        : newDuration;
      setDuration(clampedDuration);

      if (transition) {
        void applyTransitionUpdate(transition.id, {
          duration: clampedDuration,
        });
        onTransitionUpdate?.(transition.id, { duration: clampedDuration });
      }
    },
    [transition, validation.maxDuration, onTransitionUpdate],
  );

  // Handle param change
  const handleParamChange = useCallback(
    (key: string, value: unknown) => {
      const newParams = { ...params, [key]: value };
      setParams(newParams);

      if (transition) {
        void applyTransitionUpdate(transition.id, { params: newParams });
        onTransitionUpdate?.(transition.id, { params: newParams });
      }
    },
    [params, transition, onTransitionUpdate],
  );

  // Handle create transition
  const handleCreate = useCallback(async () => {
    // Through the store, not the bridge's own map: that map is only what the
    // preview renders from, so a transition created there was gone on reload and
    // absent from every export.
    const result = await applyTransition(
      clipA,
      clipB,
      selectedType,
      duration,
      params,
    );

    if (result.success && result.transitionId) {
      const newTransition = bridge.getTransition(result.transitionId);
      if (newTransition) onTransitionCreate?.(newTransition);
      const typeName = t.has(`types.${selectedType}.name` as never)
        ? t(`types.${selectedType}.name` as never)
        : (getTransition(selectedType)?.label ?? selectedType);
      toast.success(
        t("appliedTitle"),
        t("appliedBody", { type: typeName, duration }),
      );
    } else {
      toast.error(
        t("failedTitle"),
        result.error || t("failedBody"),
      );
    }
  }, [clipA, clipB, selectedType, duration, params, onTransitionCreate, t]);

  // Handle remove transition
  const handleRemove = useCallback(async () => {
    if (!transition) return;
    const result = await applyTransitionRemoval(transition.id);
    if (!result.success) {
      toast.error(t("removeFailed"), result.error ?? "");
      return;
    }
    onTransitionRemove?.(transition.id);
    toast.success(t("removed"));
  }, [transition, onTransitionRemove, t]);

  // Render type-specific parameters
  // Not on the seam yet: the built-ins' settings, keep in step with
  // BUILT_IN_TRANSITIONS in core's video/transition-builtins.ts. A registered
  // transition's settings come from its descriptor's `params` (the default
  // below): give a new one `params`, not a case here.
  const renderTypeParams = () => {
    switch (selectedType) {
      case "wipe":
        return (
          <>
            <DirectionSelector
              value={(params.direction as string) || "left"}
              onChange={(dir) => handleParamChange("direction", dir)}
              options={["left", "right", "up", "down"]}
            />
            <TransitionSlider
              label={t("softness")}
              value={((params.softness as number) || 0) * 100}
              onChange={(v) => handleParamChange("softness", v / 100)}
              min={0}
              max={100}
              unit="%"
            />
          </>
        );

      case "slide":
        return (
          <>
            <DirectionSelector
              value={(params.direction as string) || "left"}
              onChange={(dir) => handleParamChange("direction", dir)}
            />
            <Toggle
              label={t("pushOut")}
              value={(params.pushOut as boolean) || false}
              onChange={(v) => handleParamChange("pushOut", v)}
            />
          </>
        );

      case "push":
        return (
          <DirectionSelector
            value={(params.direction as string) || "left"}
            onChange={(dir) => handleParamChange("direction", dir)}
          />
        );

      case "zoom":
        return (
          <TransitionSlider
            label={t("scale")}
            value={(params.scale as number) || 2}
            onChange={(v) => handleParamChange("scale", v)}
            min={1.1}
            max={4}
            step={0.1}
            unit="x"
          />
        );

      case "dipToBlack":
      case "dipToWhite":
        return (
          <TransitionSlider
            label={t("holdDuration")}
            value={(params.holdDuration as number) || 0.1}
            onChange={(v) => handleParamChange("holdDuration", v)}
            min={0}
            max={1}
            step={0.05}
            unit="s"
          />
        );

      case "crossfade":
        return null;

      default:
        return renderRegisteredParams();
    }
  };

  // Settings of a registered (not built-in) transition, from its descriptor:
  // code's `params`, or the `params` a plugin's spec declares. A setting the
  // stored transition has no value for shows the descriptor's default, which
  // is what the frame is drawn with.
  const renderRegisteredParams = () => {
    const descriptor = getTransition(selectedType);
    const fields = descriptor?.params ?? [];
    if (fields.length === 0) return null;
    const defaults = descriptor?.defaults?.() ?? {};
    return (
      <>
        {fields.map((field) => {
          const value = params[field.key] ?? defaults[field.key];
          switch (field.type) {
            case "number":
              return (
                <TransitionSlider
                  key={field.key}
                  label={field.label}
                  value={
                    typeof value === "number"
                      ? Math.min(
                          field.max ?? value,
                          Math.max(field.min ?? value, value),
                        )
                      : (field.min ?? 0)
                  }
                  onChange={(v) => handleParamChange(field.key, v)}
                  min={field.min ?? 0}
                  max={field.max ?? 1}
                  step={field.step ?? 0.01}
                  unit={field.unit}
                />
              );
            case "boolean":
              return (
                <Toggle
                  key={field.key}
                  label={field.label}
                  value={value === true}
                  onChange={(v) => handleParamChange(field.key, v)}
                />
              );
            case "choice":
              return (
                <label key={field.key} className="block space-y-1">
                  <span className="text-10px text-text-secondary">
                    {field.label}
                  </span>
                  <select
                    value={typeof value === "string" ? value : ""}
                    onChange={(e) =>
                      handleParamChange(field.key, e.target.value)
                    }
                    className="w-full p-2 rounded-lg border border-border bg-background-tertiary text-10px text-text-primary"
                  >
                    {field.options.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </label>
              );
            case "color":
            case "text":
              return (
                <label key={field.key} className="block space-y-1">
                  <span className="text-10px text-text-secondary">
                    {field.label}
                  </span>
                  <input
                    type={field.type === "color" ? "color" : "text"}
                    value={typeof value === "string" ? value : ""}
                    maxLength={
                      field.type === "text" ? field.maxLength : undefined
                    }
                    onChange={(e) =>
                      handleParamChange(field.key, e.target.value)
                    }
                    className="w-full rounded-lg border border-border bg-background-tertiary text-10px text-text-primary"
                  />
                </label>
              );
          }
        })}
      </>
    );
  };

  const selectedTypeInfo = transitionTypes.find((t) => t.type === selectedType);

  return (
    <div className="space-y-4">
      {/* Clip Info */}
      <div className="flex items-center gap-2 p-2 bg-background-tertiary rounded-lg border border-border">
        <div className="flex-1 text-center">
          <p className="text-9px text-text-muted">{t("from")}</p>
          <p className="text-10px text-text-primary truncate">
            {clipA.id.substring(0, 12)}...
          </p>
        </div>
        <ArrowRight size={14} className="text-text-muted" />
        <div className="flex-1 text-center">
          <p className="text-9px text-text-muted">{t("to")}</p>
          <p className="text-10px text-text-primary truncate">
            {clipB.id.substring(0, 12)}...
          </p>
        </div>
      </div>

      {/* Validation Warning */}
      {validation.warning && (
        <div className="p-2 bg-yellow-9/10 border border-yellow-8/30 rounded-lg">
          <p className="text-10px text-yellow-11">{validation.warning}</p>
        </div>
      )}

      {/* Transition Type Selector */}
      <div className="space-y-2">
        <span className="text-10px text-text-secondary font-medium">
          {t("type")}
        </span>
        <div className="grid grid-cols-2 gap-2">
          {transitionTypes.map((typeInfo) => (
            <TransitionTypeCard
              key={typeInfo.type}
              typeInfo={typeInfo}
              isSelected={selectedType === typeInfo.type}
              onSelect={() => handleTypeChange(typeInfo.type)}
            />
          ))}
        </div>
      </div>

      {/* Duration Slider */}
      <TransitionSlider
        label={t("duration")}
        value={duration}
        onChange={handleDurationChange}
        min={0.1}
        max={validation.maxDuration || 5}
        step={0.1}
        unit="s"
      />

      {/* Type-specific Parameters */}
      {selectedTypeInfo?.hasCustomParams && (
        <div className="space-y-3 pt-2 border-t border-border">
          <span className="text-10px text-text-secondary font-medium">
            {t("parameters")}
          </span>
          {renderTypeParams()}
        </div>
      )}

      {/* Action Buttons */}
      <div className="flex gap-2 pt-2">
        {transition ? (
          <button
            onClick={handleRemove}
            className="flex-1 py-2 bg-red-9/10 border border-red-8/30 rounded-lg text-10px text-red-11 hover:bg-red-10/20 transition-colors flex items-center justify-center gap-1"
          >
            <X size={12} />
            {t("remove")}
          </button>
        ) : (
          <button
            onClick={handleCreate}
            disabled={!validation.valid}
            className={`flex-1 py-2 rounded-lg text-10px transition-colors flex items-center justify-center gap-1 ${
              validation.valid
                ? "bg-primary/10 border border-primary/30 text-primary hover:bg-primary/20"
                : "bg-background-tertiary border border-border text-text-muted cursor-not-allowed"
            }`}
          >
            <Check size={12} />
            {t("apply")}
          </button>
        )}
      </div>

      {/* Error Message */}
      {!validation.valid && validation.error && (
        <p className="text-10px text-red-11 text-center">
          {validation.error}
        </p>
      )}
    </div>
  );
};

export default TransitionInspector;
