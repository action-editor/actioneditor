import React, { useCallback, useMemo } from "react";
import { Square } from "lucide-react";
import { useTranslations } from "use-intl";
import { useProjectStore } from "../../stores/project-store";
import type {
  FillStyle,
  ShapeStyle,
  ShapeType,
  StrokeStyle,
} from "@actioneditor/core";
import { LabeledSlider as Slider } from "@actioneditor/ui";
import { ShapeTypeGrid } from "../graphics/GraphicPickers";
import { DEFAULT_SHAPE_FILL, DEFAULT_SHAPE_STROKE } from "../theme-swatches";

const ColorPicker: React.FC<{
  label: string;
  value: string;
  onChange: (color: string) => void;
}> = ({ label, value, onChange }) => (
  <div className="flex items-center justify-between">
    <span className="text-10px text-text-secondary">{label}</span>
    <div className="flex items-center gap-2">
      <input
        type="color"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-6 h-6 rounded border border-border cursor-pointer"
      />
      <span className="text-10px font-mono text-text-muted uppercase">
        {value}
      </span>
    </div>
  </div>
);

const NumberInput: React.FC<{
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
}> = ({ label, value, onChange, min = 0, max = 1000, step = 1, unit = "" }) => (
  <div className="flex items-center justify-between">
    <span className="text-10px text-text-secondary">{label}</span>
    <div className="flex items-center gap-1">
      <input
        type="number"
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value) || 0)}
        min={min}
        max={max}
        step={step}
        className="w-16 px-2 py-1 text-10px font-mono text-text-primary bg-background-tertiary border border-border rounded text-right outline-none focus:border-primary"
      />
      {unit && <span className="text-10px text-text-muted">{unit}</span>}
    </div>
  </div>
);

const StrokeStyleSelector: React.FC<{
  value: number[] | undefined;
  onChange: (dashArray: number[] | undefined) => void;
}> = ({ value, onChange }) => {
  const t = useTranslations("inspectorPanels.shapeSection");
  const styles = [
    { value: undefined, label: t("solid"), preview: "────" },
    { value: [5, 5], label: t("dashed"), preview: "- - -" },
    { value: [2, 2], label: t("dotted"), preview: "• • •" },
  ];

  return (
    <div className="flex items-center justify-between">
      <span className="text-10px text-text-secondary">{t("style")}</span>
      <div className="flex gap-1">
        {styles.map((style, index) => (
          <button
            key={index}
            onClick={() => onChange(style.value)}
            className={`px-2 py-1 text-9px rounded transition-colors ${
              (style.value === undefined && value === undefined) ||
              (style.value && value && style.value[0] === value[0])
                ? "bg-primary text-primary-foreground"
                : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary"
            }`}
            title={style.label}
          >
            {style.preview}
          </button>
        ))}
      </div>
    </div>
  );
};

interface ShapeSectionProps {
  clipId: string;
}

export const ShapeSection: React.FC<ShapeSectionProps> = ({ clipId }) => {
  const t = useTranslations("inspectorPanels.shapeSection");
  const { convertGraphicClip, getShapeClip, updateShapeStyle, project } =
    useProjectStore();

  const shapeClip = useMemo(
    () => getShapeClip(clipId),
    [clipId, getShapeClip, project.modifiedAt],
  );

  const defaultFill: FillStyle = {
    type: "solid",
    color: DEFAULT_SHAPE_FILL,
    opacity: 1,
  };

  const defaultStroke: StrokeStyle = {
    color: DEFAULT_SHAPE_STROKE,
    width: 2,
    opacity: 1,
  };

  const defaultStyle: ShapeStyle = {
    fill: defaultFill,
    stroke: defaultStroke,
  };

  const style = shapeClip?.style || defaultStyle;
  const shapeType = shapeClip?.shapeType || "rectangle";

  const handleStyleChange = useCallback(
    (changes: Partial<ShapeStyle>) => {
      updateShapeStyle(clipId, changes);
    },
    [clipId, updateShapeStyle],
  );

  // Geometry is a property of the shape, not a different clip: swapping it keeps
  // the styling, placement and animation the user already set.
  const handleShapeTypeChange = useCallback(
    (nextType: ShapeType) => {
      convertGraphicClip(clipId, "shape", { shapeType: nextType });
    },
    [clipId, convertGraphicClip],
  );

  if (!shapeClip) {
    return (
      <div className="p-4 text-center">
        <Square size={24} className="mx-auto mb-2 text-text-muted" />
        <p className="text-10px text-text-muted">{t("noClip")}</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <ShapeTypeGrid selected={shapeType} onSelect={handleShapeTypeChange} />

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <span className="text-10px text-text-secondary font-medium">
          {t("fill")}
        </span>
        <ColorPicker
          label={t("color")}
          value={style.fill?.color || DEFAULT_SHAPE_FILL}
          onChange={(color) =>
            handleStyleChange({
              fill: {
                ...style.fill,
                color,
                type: "solid",
                opacity: style.fill?.opacity || 1,
              },
            })
          }
        />
        <Slider
          label={t("opacity")}
          value={(style.fill?.type === "none" ? 0 : (style.fill?.opacity ?? 1)) * 100}
          onChange={(opacity) =>
            handleStyleChange({
              fill: {
                ...style.fill,
                opacity: opacity / 100,
                type: !style.fill || style.fill.type === "none" ? "solid" : style.fill.type,
              },
            })
          }
          min={0}
          max={100}
          unit="%"
        />
      </div>

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <span className="text-10px text-text-secondary font-medium">
          {t("stroke")}
        </span>
        <ColorPicker
          label={t("color")}
          value={style.stroke?.color || DEFAULT_SHAPE_STROKE}
          onChange={(color) =>
            handleStyleChange({
              stroke: {
                ...style.stroke,
                color,
                width: style.stroke?.width || 2,
                opacity: style.stroke?.opacity || 1,
              },
            })
          }
        />
        <NumberInput
          label={t("width")}
          value={style.stroke?.width || 0}
          onChange={(width) =>
            handleStyleChange({
              stroke: {
                ...style.stroke,
                width,
                color: style.stroke?.color || DEFAULT_SHAPE_STROKE,
                opacity: style.stroke?.opacity || 1,
              },
            })
          }
          min={0}
          max={50}
          unit="px"
        />
        <StrokeStyleSelector
          value={style.stroke?.dashArray}
          onChange={(dashArray) =>
            handleStyleChange({
              stroke: {
                ...style.stroke,
                dashArray,
                color: style.stroke?.color || DEFAULT_SHAPE_STROKE,
                width: style.stroke?.width || 2,
                opacity: style.stroke?.opacity || 1,
              },
            })
          }
        />
      </div>

      {shapeType === "rectangle" && (
        <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
          <span className="text-10px text-text-secondary font-medium">
            {t("corners")}
          </span>
          <Slider
            label={t("radius")}
            value={style.cornerRadius || 0}
            onChange={(cornerRadius) => handleStyleChange({ cornerRadius })}
            min={0}
            max={100}
            unit="px"
          />
        </div>
      )}

      <div className="space-y-2 p-3 bg-background-tertiary rounded-lg">
        <span className="text-10px text-text-secondary font-medium">
          {t("shadow")}
        </span>
        <ColorPicker
          label={t("color")}
          value={style.shadow?.color || "#000000"}
          onChange={(color) =>
            handleStyleChange({
              shadow: {
                color,
                offsetX: style.shadow?.offsetX || 0,
                offsetY: style.shadow?.offsetY || 0,
                blur: style.shadow?.blur || 0,
              },
            })
          }
        />
        <NumberInput
          label={t("offsetX")}
          value={style.shadow?.offsetX || 0}
          onChange={(offsetX) =>
            handleStyleChange({
              shadow: {
                offsetX,
                color: style.shadow?.color || "#000000",
                offsetY: style.shadow?.offsetY || 0,
                blur: style.shadow?.blur || 0,
              },
            })
          }
          min={-50}
          max={50}
          unit="px"
        />
        <NumberInput
          label={t("offsetY")}
          value={style.shadow?.offsetY || 0}
          onChange={(offsetY) =>
            handleStyleChange({
              shadow: {
                offsetY,
                color: style.shadow?.color || "#000000",
                offsetX: style.shadow?.offsetX || 0,
                blur: style.shadow?.blur || 0,
              },
            })
          }
          min={-50}
          max={50}
          unit="px"
        />
        <Slider
          label={t("blur")}
          value={style.shadow?.blur || 0}
          onChange={(blur) =>
            handleStyleChange({
              shadow: {
                blur,
                color: style.shadow?.color || "#000000",
                offsetX: style.shadow?.offsetX || 0,
                offsetY: style.shadow?.offsetY || 0,
              },
            })
          }
          min={0}
          max={50}
          unit="px"
        />
      </div>
    </div>
  );
};

export default ShapeSection;
