import React, { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
  Key,
  Plus,
  Trash2,
  ChevronDown,
  Diamond,
  DiamondIcon,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { useEngineStore } from "../../stores/engine-store";
import {
  KeyframeEngine,
  EASING_CATEGORIES,
  type EasingName,
} from "@actioneditor/core";
import type { Keyframe, EasingType } from "@actioneditor/core";
import {
  findEditorKeyframeClip,
  writeEditorClipKeyframes,
} from "../clip-keyframes-store";
// Shared with the timeline's keyframe rows, so both show the same properties
// in the same units (opacity and scale in percent, as Transform shows them).
import {
  ANIMATABLE_PROPERTIES,
  type AnimatableProperty,
  KEYFRAME_TIME_EPSILON,
  clipBaseValue,
  displayStep,
  formatDisplayValueWithUnit,
  formatEasingLabel,
  fromDisplayValue,
  toDisplayValue,
} from "../keyframe-properties";

const keyframeEngine = new KeyframeEngine();

// Property and category names are shared with the timeline's keyframe rows.
type PropertiesT = ReturnType<typeof useTranslations<"inspector.keyframeProperties">>;

/** The property's name in the page's language; the English label when none is written. */
function propertyLabel(tk: PropertiesT, prop: AnimatableProperty): string {
  const key = `labels.${prop.id}`;
  return tk.has(key as never) ? tk(key as never) : prop.label;
}

function categoryLabel(tk: PropertiesT, category: string): string {
  const key = `categories.${category.toLowerCase()}`;
  return tk.has(key as never) ? tk(key as never) : category;
}

const PropertySelector: React.FC<{
  selectedProperty: string | null;
  onSelect: (propertyId: string) => void;
  existingProperties: string[];
  /** Id of the visible text that names this picker. */
  labelId?: string;
}> = ({ selectedProperty, onSelect, existingProperties, labelId }) => {
  const t = useTranslations("inspectorPanels.keyframes");
  const tk = useTranslations("inspector.keyframeProperties");
  const [isOpen, setIsOpen] = useState(false);
  const buttonId = useId();

  // The menu closes on Escape as well as on a click outside it.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen]);

  const categories = [...new Set(ANIMATABLE_PROPERTIES.map((p) => p.category))];

  const selectedDef = selectedProperty
    ? ANIMATABLE_PROPERTIES.find((p) => p.id === selectedProperty)
    : undefined;
  const selectedLabel = selectedProperty
    ? (selectedDef ? propertyLabel(tk, selectedDef) : selectedProperty)
    : t("selectProperty");

  return (
    <div className="relative">
      <button
        id={buttonId}
        aria-labelledby={labelId ? `${labelId} ${buttonId}` : undefined}
        aria-expanded={isOpen}
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center justify-between px-3 py-2 bg-background-tertiary border border-border rounded-lg text-10px text-text-primary hover:border-text-secondary transition-colors"
      >
        <span>{selectedLabel}</span>
        <ChevronDown
          size={12}
          className={`transition-transform ${isOpen ? "rotate-180" : ""}`}
        />
      </button>
      {isOpen && (
        <>
          {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents lint/a11y/noNoninteractiveElementInteractions: click-outside backdrop; Escape closes the menu (keydown listener above) */}
          <div
            className="fixed inset-0 z-10"
            onClick={() => setIsOpen(false)}
          />
          <div className="absolute top-full left-0 right-0 mt-1 bg-background-secondary border border-border rounded-lg shadow-lg z-20 max-h-64 overflow-y-auto">
            {categories.map((category) => (
              <div key={category}>
                <div className="px-3 py-1.5 text-9px font-medium text-text-muted uppercase tracking-wider bg-background-tertiary">
                  {categoryLabel(tk, category)}
                </div>
                {ANIMATABLE_PROPERTIES.filter(
                  (p) => p.category === category,
                ).map((prop) => {
                  const hasKeyframes = existingProperties.includes(prop.id);
                  return (
                    <button
                      key={prop.id}
                      onClick={() => {
                        onSelect(prop.id);
                        setIsOpen(false);
                      }}
                      className={`w-full px-3 py-2 text-left text-10px flex items-center justify-between hover:bg-background-tertiary transition-colors ${
                        selectedProperty === prop.id
                          ? "bg-primary/10 text-primary"
                          : "text-text-primary"
                      }`}
                    >
                      <span>{propertyLabel(tk, prop)}</span>
                      {hasKeyframes && (
                        <Diamond
                          size={10}
                          className="text-primary fill-primary"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
};

const EasingCurvePreview: React.FC<{ easing: string; size?: number }> = ({
  easing,
  size = 16,
}) => {
  const getPath = (easingType: string): string => {
    const easingPaths: Record<string, string> = {
      linear: "M0,16 L16,0",
      easeIn: "M0,16 Q8,16 16,0",
      easeOut: "M0,16 Q8,0 16,0",
      easeInOut: "M0,16 Q4,16 8,8 Q12,0 16,0",
      easeInQuad: "M0,16 C0,16 12,16 16,0",
      easeOutQuad: "M0,16 C4,0 16,0 16,0",
      easeInOutQuad: "M0,16 C0,16 6,16 8,8 C10,0 16,0 16,0",
      easeInCubic: "M0,16 C0,16 14,16 16,0",
      easeOutCubic: "M0,16 C2,0 16,0 16,0",
      easeInOutCubic: "M0,16 C0,16 5,16 8,8 C11,0 16,0 16,0",
      easeInElastic: "M0,16 Q2,18 4,16 Q6,14 8,16 Q12,8 16,0",
      easeOutElastic: "M0,16 Q4,8 8,0 Q10,2 12,0 Q14,-2 16,0",
      easeInBounce: "M0,16 L4,16 L6,14 L8,16 L12,8 L16,0",
      easeOutBounce: "M0,16 L4,8 L8,0 L10,2 L12,0 L14,2 L16,0",
    };
    return easingPaths[easingType] || easingPaths.linear;
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="text-primary"
    >
      <path
        d={getPath(easing)}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
};

const EasingSelector: React.FC<{
  value: EasingType;
  onChange: (easing: EasingName) => void;
}> = ({ value, onChange }) => {
  const t = useTranslations("inspectorPanels.keyframes");
  const [isOpen, setIsOpen] = useState(false);

  // The menu closes on Escape as well as on a click outside it.
  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [isOpen]);

  const currentLabel = formatEasingLabel(value);

  return (
    <div className="relative">
      <button
        onClick={() => setIsOpen(!isOpen)}
        className="flex items-center gap-1.5 px-2 py-1 bg-background-tertiary border border-border rounded text-9px text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors"
        title={t("easing", { label: currentLabel })}
      >
        <EasingCurvePreview easing={value} size={14} />
        <span>{currentLabel}</span>
        <ChevronDown size={10} />
      </button>
      {isOpen && (
        <>
          {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents lint/a11y/noNoninteractiveElementInteractions: click-outside backdrop; Escape closes the menu (keydown listener above) */}
          <div
            className="fixed inset-0 z-10"
            onClick={() => setIsOpen(false)}
          />
          <div className="absolute top-full right-0 mt-1 bg-background-secondary border border-border rounded-lg shadow-lg z-20 min-w-ui-160 max-h-64 overflow-y-auto">
            {EASING_CATEGORIES.map((category) => (
              <div key={category.name}>
                <div className="px-3 py-1 text-8px font-medium text-text-muted uppercase tracking-wider bg-background-tertiary sticky top-0">
                  {category.name}
                </div>
                {category.easings.map((easing) => (
                  <button
                    key={easing}
                    onClick={() => {
                      onChange(easing);
                      setIsOpen(false);
                    }}
                    className={`w-full px-3 py-1.5 text-left text-10px hover:bg-background-tertiary transition-colors flex items-center gap-2 ${
                      value === easing ? "text-primary" : "text-text-primary"
                    }`}
                  >
                    <EasingCurvePreview easing={easing} size={14} />
                    {formatEasingLabel(easing)}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
};

const KeyframeItem: React.FC<{
  keyframe: Keyframe;
  onUpdate: (updates: Partial<Omit<Keyframe, "id">>) => void;
  onDelete: () => void;
  onEasingChange: (easing: EasingName) => void;
  property: AnimatableProperty | undefined;
  /** The keyframe a timeline marker just pointed at. */
  highlighted?: boolean;
}> = ({ keyframe, onUpdate, onDelete, onEasingChange, property, highlighted }) => {
  const t = useTranslations("inspectorPanels.keyframes");
  const scale = toDisplayValue(property, 1);
  return (
    <div
      className={`flex items-center gap-2 p-2 bg-background-tertiary rounded-lg border ${
        highlighted ? "border-primary" : "border-border"
      }`}
      data-keyframe-item={keyframe.id}
    >
      <DiamondIcon
        size={12}
        className="text-primary fill-primary flex-shrink-0"
      />
      <div className="flex-1 min-w-0">
        <div className="flex items-center gap-2">
          <span className="text-10px text-text-secondary">
            {keyframe.time.toFixed(2)}s
          </span>
          <span className="text-10px text-text-muted">•</span>
          <input
            type="number"
            value={
              typeof keyframe.value === "number"
                ? Number(toDisplayValue(property, keyframe.value).toFixed(2))
                : 0
            }
            onChange={(e) =>
              onUpdate({
                value: fromDisplayValue(property, parseFloat(e.target.value) || 0),
              })
            }
            min={property?.min !== undefined ? property.min * scale : undefined}
            max={property?.max !== undefined ? property.max * scale : undefined}
            step={displayStep(property)}
            className="w-16 text-10px font-mono text-text-primary bg-background-secondary px-1.5 py-0.5 rounded border border-border outline-none focus:border-primary"
          />
          {property?.unit && (
            <span className="text-10px text-text-muted">{property.unit}</span>
          )}
        </div>
      </div>
      <EasingSelector value={keyframe.easing} onChange={onEasingChange} />
      <button
        onClick={onDelete}
        className="p-1 hover:bg-red-10/20 rounded transition-colors text-text-muted hover:text-red-11"
        title={t("deleteKeyframe")}
      >
        <Trash2 size={12} />
      </button>
    </div>
  );
};

interface KeyframesSectionProps {
  clipId: string;
}

/**
 * KeyframesSection Component
 *
 * - 20.1: Add keyframes at specific times with values
 * - 20.2: Select easing type for keyframe interpolation
 */
export const KeyframesSection: React.FC<KeyframesSectionProps> = ({
  clipId,
}) => {
  const t = useTranslations("inspectorPanels.keyframes");
  const animateLabelId = useId();
  const { getClip, project } = useProjectStore();
  // A text, shape, SVG or sticker clip lives in its engine, which
  // `updateClipKeyframes` cannot reach: a keyframe added to a title here was
  // never stored. This writes with the action for wherever the clip lives.
  const updateClipKeyframes = useCallback(
    (id: string, next: Keyframe[]) => {
      const target = findEditorKeyframeClip(id);
      if (target) writeEditorClipKeyframes(target, next);
    },
    [],
  );
  const playheadPosition = useTimelineStore((state) => state.playheadPosition);
  const getGraphicsEngine = useEngineStore((state) => state.getGraphicsEngine);
  const getTitleEngine = useEngineStore((state) => state.getTitleEngine);
  // A timeline keyframe marker opens this section at its property.
  const keyframeFocus = useTimelineStore((state) => state.keyframeFocus);

  const [selectedProperty, setSelectedProperty] = useState<string | null>(
    () => {
      const focus = useTimelineStore.getState().keyframeFocus;
      return focus && focus.clipId === clipId ? focus.property : null;
    },
  );
  useEffect(() => {
    if (keyframeFocus && keyframeFocus.clipId === clipId) {
      setSelectedProperty(keyframeFocus.property);
    }
  }, [keyframeFocus, clipId]);

  const clip = useMemo(() => {
    const timelineClip = getClip(clipId);
    if (timelineClip) return timelineClip;

    const graphicsEngine = getGraphicsEngine();
    const svgClip = graphicsEngine?.getSVGClip(clipId);
    if (svgClip) return svgClip;

    const shapeClip = graphicsEngine?.getShapeClip(clipId);
    if (shapeClip) return shapeClip;

    const stickerClip = graphicsEngine?.getStickerClip(clipId);
    if (stickerClip) return stickerClip;

    const titleEngine = getTitleEngine();
    const textClip = titleEngine?.getTextClip(clipId);
    if (textClip) return textClip;

    return undefined;
    // `project`, not `project.modifiedAt`: an undo puts back a new project
    // object with the same `modifiedAt`, and this would keep the undone clip.
  }, [clipId, getClip, getGraphicsEngine, getTitleEngine, project]);
  const keyframes = clip?.keyframes || [];
  // Keyframe times are clip-relative: the renderers read a clip at
  // `time - clip.startTime`, so the playhead is too, here.
  const localTime = playheadPosition - (clip?.startTime ?? 0);

  const propertiesWithKeyframes = useMemo(() => {
    return [...new Set(keyframes.map((kf) => kf.property))];
  }, [keyframes]);

  const propertyKeyframes = useMemo(() => {
    if (!selectedProperty) return [];
    return keyframeEngine.getKeyframesForProperty(keyframes, selectedProperty);
  }, [keyframes, selectedProperty]);

  const propertyDef = useMemo(() => {
    return ANIMATABLE_PROPERTIES.find((p) => p.id === selectedProperty);
  }, [selectedProperty]);

  const currentValue = useMemo(() => {
    if (!selectedProperty || propertyKeyframes.length === 0) {
      // What the clip shows without keyframes, as the renderer draws it.
      const base =
        clip && selectedProperty
          ? clipBaseValue(clip as Parameters<typeof clipBaseValue>[0], selectedProperty)
          : undefined;
      return base ?? propertyDef?.defaultValue ?? 0;
    }
    const result = keyframeEngine.getValueAtTime(
      propertyKeyframes,
      localTime,
    );
    return result.value;
  }, [selectedProperty, propertyKeyframes, localTime, propertyDef, clip]);

  const hasKeyframeAtPlayhead = useMemo(() => {
    if (!selectedProperty) return false;
    return propertyKeyframes.some(
      (kf) => Math.abs(kf.time - localTime) < KEYFRAME_TIME_EPSILON,
    );
  }, [selectedProperty, propertyKeyframes, localTime]);

  const handleAddKeyframe = useCallback(() => {
    if (!selectedProperty || !clip) return;

    const newKeyframe = keyframeEngine.addKeyframe(
      clipId,
      selectedProperty,
      localTime,
      currentValue,
      "linear",
    );

    const updatedKeyframes = [...keyframes, newKeyframe].sort(
      (a, b) => a.time - b.time,
    );
    updateClipKeyframes(clipId, updatedKeyframes);
  }, [
    clipId,
    clip,
    selectedProperty,
    localTime,
    currentValue,
    keyframes,
    updateClipKeyframes,
  ]);

  const handleUpdateKeyframe = useCallback(
    (keyframeId: string, updates: Partial<Omit<Keyframe, "id">>) => {
      const updatedKeyframes = keyframeEngine.updateKeyframe(
        keyframes,
        keyframeId,
        updates,
      );
      updateClipKeyframes(clipId, updatedKeyframes);
    },
    [clipId, keyframes, updateClipKeyframes],
  );

  const handleDeleteKeyframe = useCallback(
    (keyframeId: string) => {
      const updatedKeyframes = keyframeEngine.removeKeyframe(
        keyframes,
        keyframeId,
      );
      updateClipKeyframes(clipId, updatedKeyframes);
    },
    [clipId, keyframes, updateClipKeyframes],
  );

  const handleEasingChange = useCallback(
    (keyframeId: string, easing: EasingName) => {
      const updatedKeyframes = keyframeEngine.updateKeyframe(
        keyframes,
        keyframeId,
        { easing: easing as EasingType },
      );
      updateClipKeyframes(clipId, updatedKeyframes);
    },
    [clipId, keyframes, updateClipKeyframes],
  );

  if (!clip) {
    return (
      <div className="text-10px text-text-muted text-center py-4">
        {t("noClip")}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <span id={animateLabelId} className="text-10px text-text-secondary font-medium">
          {t("animateProperty")}
        </span>
        <PropertySelector
          labelId={animateLabelId}
          selectedProperty={selectedProperty}
          onSelect={setSelectedProperty}
          existingProperties={propertiesWithKeyframes}
        />
      </div>

      {selectedProperty && (
        <div className="flex items-center justify-between p-2 bg-background-tertiary rounded-lg border border-border">
          <span className="text-10px text-text-secondary">
            {t("valueAt", { time: playheadPosition.toFixed(2) })}
          </span>
          <span className="text-10px font-mono text-text-primary">
            {typeof currentValue === "number"
              ? formatDisplayValueWithUnit(propertyDef, currentValue)
              : String(currentValue)}
          </span>
        </div>
      )}

      {selectedProperty && (
        <button
          onClick={handleAddKeyframe}
          disabled={hasKeyframeAtPlayhead}
          className={`w-full py-2 rounded-lg text-10px flex items-center justify-center gap-2 transition-colors ${
            hasKeyframeAtPlayhead
              ? "bg-background-tertiary border border-border text-text-muted cursor-not-allowed"
              : "bg-primary/10 border border-primary/30 text-primary hover:bg-primary/20"
          }`}
        >
          {hasKeyframeAtPlayhead ? (
            <>
              <Key size={12} />
              {t("existsAt", { time: playheadPosition.toFixed(2) })}
            </>
          ) : (
            <>
              <Plus size={12} />
              {t("addAt", { time: playheadPosition.toFixed(2) })}
            </>
          )}
        </button>
      )}

      {selectedProperty && propertyKeyframes.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-10px text-text-secondary font-medium">
              {t("count", { count: propertyKeyframes.length })}
            </span>
          </div>
          <div className="space-y-1.5 max-h-48 overflow-y-auto">
            {propertyKeyframes.map((kf) => (
              <KeyframeItem
                key={kf.id}
                keyframe={kf}
                property={propertyDef}
                highlighted={
                  keyframeFocus?.clipId === clipId &&
                  keyframeFocus.keyframeId === kf.id
                }
                onUpdate={(updates) => handleUpdateKeyframe(kf.id, updates)}
                onDelete={() => handleDeleteKeyframe(kf.id)}
                onEasingChange={(easing) => handleEasingChange(kf.id, easing)}
              />
            ))}
          </div>
        </div>
      )}

      {!selectedProperty && (
        <div className="text-center py-4">
          <Key size={24} className="mx-auto text-text-muted mb-2" />
          <p className="text-10px text-text-muted">
            {t("selectHint")}
          </p>
        </div>
      )}

      {selectedProperty && propertyKeyframes.length === 0 && (
        <p className="text-10px text-text-muted text-center py-2">
          {t("empty")}
        </p>
      )}
    </div>
  );
};

export default KeyframesSection;
