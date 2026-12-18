import React, { useCallback, useRef, useMemo } from "react";
import { RotateCcw } from "lucide-react";
import type { ColorWheelValues } from "@actioneditor/core";
import { useTranslations } from "use-intl";

export const DEFAULT_COLOR_WHEEL_VALUES: ColorWheelValues = {
  shadows: { r: 0, g: 0, b: 0 },
  midtones: { r: 0, g: 0, b: 0 },
  highlights: { r: 0, g: 0, b: 0 },
  shadowsLift: 0,
  midtonesGamma: 1,
  highlightsGain: 1,
};

interface ColorWheelsControlProps {
  values: ColorWheelValues;
  onChange: (values: ColorWheelValues) => void;
  onReset?: () => void;
}

interface ColorWheelProps {
  label: string;
  color: { r: number; g: number; b: number };
  onChange: (color: { r: number; g: number; b: number }) => void;
  onReset: () => void;
}

const LGGSlider: React.FC<{
  label: string;
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  defaultValue: number;
  step?: number;
}> = ({ label, value, onChange, min, max, defaultValue, step = 0.01 }) => {
  const t = useTranslations("inspectorSections.colorWheelsControl");
  const percentage = ((value - min) / (max - min)) * 100;

  const handleDoubleClick = useCallback(() => {
    onChange(defaultValue);
  }, [onChange, defaultValue]);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-10px text-text-secondary">{label}</span>
        {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: double-click reset is a mouse shortcut; the range input below reaches every value, the default included, with the arrow keys */}
        <span
          className="text-10px font-mono text-text-primary cursor-pointer hover:text-accent"
          onDoubleClick={handleDoubleClick}
          title={t("doubleClickReset")}
        >
          {value.toFixed(2)}
        </span>
      </div>
      <div className="h-1.5 bg-background-tertiary rounded-full relative overflow-hidden">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer z-10"
        />
        <div
          className="absolute top-0 left-0 h-full bg-text-secondary rounded-full transition-all"
          style={{ width: `${percentage}%` }}
        />
        <div
          className="absolute top-1/2 -translate-y-1/2 w-2.5 h-2.5 bg-white rounded-full shadow-sm pointer-events-none transition-all"
          style={{ left: `calc(${percentage}% - 5px)` }}
        />
      </div>
    </div>
  );
};

/**
 * Individual Color Wheel component
 *
 * Display color wheel for tonal range
 * Apply color shift when dragged
 */
const ColorWheel: React.FC<ColorWheelProps> = ({
  label,
  color,
  onChange,
  onReset,
}) => {
  const t = useTranslations("inspectorSections.colorWheelsControl");
  const wheelRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);

  // Convert RGB color shift to position on wheel
  const getPositionFromColor = useMemo(() => {
    // Calculate angle from color (simplified - using r and b as x/y)
    const x = color.r;
    const y = -color.b; // Invert b for visual consistency
    const saturation = Math.sqrt(x * x + y * y);
    const angle = Math.atan2(y, x);

    return {
      x: Math.cos(angle) * saturation * 28,
      y: Math.sin(angle) * saturation * 28,
      saturation: Math.min(saturation, 1),
    };
  }, [color.r, color.b]);

  // The wheel followed mouse events only, so a finger could not turn it. A
  // press with the main button (a finger or a pen counts) by the first pointer
  // drags the dot now; a second finger is ignored, and a press the browser
  // takes away ends the drag as a release does.
  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary) return;
      const wheel = wheelRef.current;
      if (!wheel) return;

      isDragging.current = true;
      const pointerId = e.pointerId;
      const rect = wheel.getBoundingClientRect();
      const centerX = rect.width / 2;
      const centerY = rect.height / 2;

      const updatePosition = (clientX: number, clientY: number) => {
        const x = (clientX - rect.left - centerX) / centerX;
        const y = (clientY - rect.top - centerY) / centerY;

        // Clamp to unit circle
        const distance = Math.sqrt(x * x + y * y);
        const clampedDistance = Math.min(distance, 1);
        const normalizedX = distance > 0 ? (x / distance) * clampedDistance : 0;
        const normalizedY = distance > 0 ? (y / distance) * clampedDistance : 0;

        // Convert position to RGB color shift
        // Using a simplified mapping: x -> r, -y -> b, derived g
        const r = normalizedX;
        const b = -normalizedY;
        const g = -(r + b) / 2; // Balance to maintain neutral gray

        onChange({ r, g, b });
      };

      updatePosition(e.clientX, e.clientY);

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        if (isDragging.current) {
          updatePosition(moveEvent.clientX, moveEvent.clientY);
        }
      };

      const handlePointerEnd = (endEvent: PointerEvent) => {
        if (endEvent.pointerId !== pointerId) return;
        isDragging.current = false;
        document.removeEventListener("pointermove", handlePointerMove);
        document.removeEventListener("pointerup", handlePointerEnd);
        document.removeEventListener("pointercancel", handlePointerEnd);
      };

      document.addEventListener("pointermove", handlePointerMove);
      document.addEventListener("pointerup", handlePointerEnd);
      document.addEventListener("pointercancel", handlePointerEnd);
    },
    [onChange],
  );

  const handleDoubleClick = useCallback(() => {
    onReset();
  }, [onReset]);

  // Keyboard twin of the drag: arrows move the dot (Shift for bigger steps),
  // Delete/Backspace/Home put it back in the centre as a double-click does.
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 0.1 : 0.02;
      let r = color.r;
      let b = color.b;
      switch (e.key) {
        case "ArrowRight":
          r += step;
          break;
        case "ArrowLeft":
          r -= step;
          break;
        case "ArrowUp":
          b += step;
          break;
        case "ArrowDown":
          b -= step;
          break;
        case "Delete":
        case "Backspace":
        case "Home":
          e.preventDefault();
          onReset();
          return;
        default:
          return;
      }
      e.preventDefault();
      const distance = Math.sqrt(r * r + b * b);
      if (distance > 1) {
        r /= distance;
        b /= distance;
      }
      onChange({ r, g: -(r + b) / 2, b });
    },
    [color.r, color.b, onChange, onReset],
  );

  return (
    <div className="flex flex-col items-center gap-1.5">
      <span className="text-9px text-text-muted uppercase tracking-wider font-medium">
        {label}
      </span>
      <div
        ref={wheelRef}
        className="w-16 h-16 rounded-full relative cursor-crosshair touch-none shadow-inner focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        style={{
          background: `conic-gradient(
 from 90deg,
 hsl(0, 70%, 50%),
 hsl(60, 70%, 50%),
 hsl(120, 70%, 50%),
 hsl(180, 70%, 50%),
 hsl(240, 70%, 50%),
 hsl(300, 70%, 50%),
 hsl(360, 70%, 50%)
 )`,
        }}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(getPositionFromColor.saturation * 100)}
        aria-valuetext={`R ${color.r.toFixed(2)} B ${color.b.toFixed(2)}`}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        title={t("dragToAdjust")}
      >
        {/* Center gradient overlay for saturation falloff */}
        <div
          className="absolute inset-0 rounded-full"
          style={{
            background:
              "radial-gradient(circle, rgba(128,128,128,1) 0%, rgba(128,128,128,0) 70%)",
          }}
        />
        {/* Indicator dot */}
        <div
          className="absolute w-3 h-3 border-2 border-white rounded-full shadow-md pointer-events-none z-10"
          style={{
            left: `calc(50% + ${getPositionFromColor.x}px - 6px)`,
            top: `calc(50% + ${getPositionFromColor.y}px - 6px)`,
            backgroundColor:
              getPositionFromColor.saturation > 0.1
                ? `rgb(${128 + color.r * 127}, ${128 + color.g * 127}, ${
                    128 + color.b * 127
                  })`
                : "white",
          }}
        />
      </div>
    </div>
  );
};

/**
 * ColorWheelsControl Component
 *
 * - 4.1: Display three color wheels for shadows, midtones, highlights
 * - 4.2: Apply color shift to corresponding tonal range when dragged
 * - 4.3: Modify shadow lift, midtone gamma, and highlight gain
 */
export const ColorWheelsControl: React.FC<ColorWheelsControlProps> = ({
  values,
  onChange,
  onReset,
}) => {
  const t = useTranslations("inspectorSections.colorWheelsControl");
  // Handle color wheel changes
  const handleShadowsChange = useCallback(
    (color: { r: number; g: number; b: number }) => {
      onChange({ ...values, shadows: color });
    },
    [values, onChange],
  );

  const handleMidtonesChange = useCallback(
    (color: { r: number; g: number; b: number }) => {
      onChange({ ...values, midtones: color });
    },
    [values, onChange],
  );

  const handleHighlightsChange = useCallback(
    (color: { r: number; g: number; b: number }) => {
      onChange({ ...values, highlights: color });
    },
    [values, onChange],
  );

  // Handle lift/gamma/gain changes
  const handleLiftChange = useCallback(
    (lift: number) => {
      onChange({ ...values, shadowsLift: lift });
    },
    [values, onChange],
  );

  const handleGammaChange = useCallback(
    (gamma: number) => {
      onChange({ ...values, midtonesGamma: gamma });
    },
    [values, onChange],
  );

  const handleGainChange = useCallback(
    (gain: number) => {
      onChange({ ...values, highlightsGain: gain });
    },
    [values, onChange],
  );

  // Reset handlers for individual wheels
  const resetShadows = useCallback(() => {
    onChange({ ...values, shadows: { r: 0, g: 0, b: 0 } });
  }, [values, onChange]);

  const resetMidtones = useCallback(() => {
    onChange({ ...values, midtones: { r: 0, g: 0, b: 0 } });
  }, [values, onChange]);

  const resetHighlights = useCallback(() => {
    onChange({ ...values, highlights: { r: 0, g: 0, b: 0 } });
  }, [values, onChange]);

  return (
    <div className="space-y-4">
      {/* Reset All Button */}
      {onReset && (
        <div className="flex justify-end">
          <button
            onClick={onReset}
            className="flex items-center gap-1 px-2 py-1 text-10px text-text-muted hover:text-text-primary transition-colors"
          >
            <RotateCcw size={10} />
            {t("reset")}
          </button>
        </div>
      )}

      {/* Color Wheels Row */}
      <div className="flex justify-around items-start">
        <ColorWheel
          label={t("shadows")}
          color={values.shadows}
          onChange={handleShadowsChange}
          onReset={resetShadows}
        />
        <ColorWheel
          label={t("midtones")}
          color={values.midtones}
          onChange={handleMidtonesChange}
          onReset={resetMidtones}
        />
        <ColorWheel
          label={t("highlights")}
          color={values.highlights}
          onChange={handleHighlightsChange}
          onReset={resetHighlights}
        />
      </div>

      {/* Lift/Gamma/Gain Sliders */}
      <div className="space-y-2 pt-2 border-t border-border">
        <LGGSlider
          label={t("lift")}
          value={values.shadowsLift}
          onChange={handleLiftChange}
          min={-1}
          max={1}
          defaultValue={0}
        />
        <LGGSlider
          label={t("gamma")}
          value={values.midtonesGamma}
          onChange={handleGammaChange}
          min={0.1}
          max={4}
          defaultValue={1}
        />
        <LGGSlider
          label={t("gain")}
          value={values.highlightsGain}
          onChange={handleGainChange}
          min={0}
          max={4}
          defaultValue={1}
        />
      </div>
    </div>
  );
};

export default ColorWheelsControl;
