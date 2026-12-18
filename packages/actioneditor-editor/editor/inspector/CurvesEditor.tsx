import React, {
  useCallback,
  useRef,
  useState,
  useMemo,
  useEffect,
} from "react";
import { useTranslations } from "use-intl";
import { RotateCcw } from "lucide-react";
import type { CurvesValues, CurvePoint } from "@actioneditor/core";

export const DEFAULT_CURVES: CurvesValues = {
  rgb: [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ],
  red: [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ],
  green: [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ],
  blue: [
    { x: 0, y: 0 },
    { x: 1, y: 1 },
  ],
};

/**
 * Channel colors for display
 */
const CHANNEL_COLORS: Record<string, string> = {
  rgb: "var(--gray-12)",
  red: "var(--red-9)",
  green: "var(--green-9)",
  blue: "var(--blue-9)",
};

/**
 * Props for the CurvesEditor component
 */
interface CurvesEditorProps {
  values: CurvesValues;
  onChange: (values: CurvesValues) => void;
  onReset?: () => void;
}

/**
 * Channel selector tab
 */
const ChannelTab: React.FC<{
  channel: string;
  label: string;
  isActive: boolean;
  onClick: () => void;
}> = ({ channel, label, isActive, onClick }) => (
  <button
    onClick={onClick}
    className={`px-3 py-1 text-10px font-medium rounded transition-colors ${
      isActive
        ? "bg-background-tertiary text-text-primary"
        : "text-text-muted hover:text-text-secondary"
    }`}
    style={{
      borderBottom: isActive ? `2px solid ${CHANNEL_COLORS[channel]}` : "none",
    }}
  >
    {label}
  </button>
);

/**
 * Catmull-Rom spline interpolation for smooth curves
 */
function catmullRomInterpolate(points: CurvePoint[], t: number): number {
  if (points.length < 2) return t;

  // Sort points by x
  const sorted = [...points].sort((a, b) => a.x - b.x);

  // Find the segment containing t
  let segmentIndex = 0;
  for (let i = 0; i < sorted.length - 1; i++) {
    if (t >= sorted[i].x && t <= sorted[i + 1].x) {
      segmentIndex = i;
      break;
    }
  }

  // Get 4 control points for Catmull-Rom
  const p0 = segmentIndex > 0 ? sorted[segmentIndex - 1] : sorted[segmentIndex];
  const p1 = sorted[segmentIndex];
  const p2 = sorted[Math.min(segmentIndex + 1, sorted.length - 1)];
  const p3 = sorted[Math.min(segmentIndex + 2, sorted.length - 1)];

  // Calculate local t within segment
  const segmentT = p2.x !== p1.x ? (t - p1.x) / (p2.x - p1.x) : 0;
  const t2 = segmentT * segmentT;
  const t3 = t2 * segmentT;

  // Catmull-Rom spline formula
  const y =
    0.5 *
    (2 * p1.y +
      (-p0.y + p2.y) * segmentT +
      (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
      (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3);

  return Math.max(0, Math.min(1, y));
}

/**
 * Generate SVG path for a curve
 */
function generateCurvePath(
  points: CurvePoint[],
  width: number,
  height: number,
): string {
  if (points.length < 2) return "";

  const sorted = [...points].sort((a, b) => a.x - b.x);
  const pathPoints: string[] = [];

  // Generate path with many interpolated points for smoothness
  const steps = 100;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const y = catmullRomInterpolate(sorted, t);
    const x = t * width;
    const yPos = height - y * height;
    pathPoints.push(i === 0 ? `M ${x} ${yPos}` : `L ${x} ${yPos}`);
  }

  return pathPoints.join(" ");
}

/**
 * CurvesEditor Component
 *
 * - 5.1: Display interactive curve editor with RGB master and individual channels
 * - 5.2: Interpolate smoothly between points using spline interpolation
 * - 5.3: Remap pixel values according to curve shape when dragged
 * - 5.4: Recalculate curve when points are removed
 */
export const CurvesEditor: React.FC<CurvesEditorProps> = ({
  values,
  onChange,
  onReset: _onReset,
}) => {
  void _onReset;
  const t = useTranslations("inspectorEffects.curvesEditor");
  const [activeChannel, setActiveChannel] = useState<keyof CurvesValues>("rgb");
  const [selectedPointIndex, setSelectedPointIndex] = useState<number | null>(
    null,
  );
  const [isDragging, setIsDragging] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);

  const canvasWidth = 200;
  const canvasHeight = 200;
  const padding = 8;

  // Get current channel points
  const currentPoints = useMemo(() => {
    return values[activeChannel] || DEFAULT_CURVES[activeChannel];
  }, [values, activeChannel]);

  // Handle point drag
  const handlePointDrag = useCallback(
    (e: React.MouseEvent | MouseEvent) => {
      if (!svgRef.current || selectedPointIndex === null) return;

      const rect = svgRef.current.getBoundingClientRect();
      const x = Math.max(
        0,
        Math.min(
          1,
          (e.clientX - rect.left - padding) / (canvasWidth - 2 * padding),
        ),
      );
      const y = Math.max(
        0,
        Math.min(
          1,
          1 - (e.clientY - rect.top - padding) / (canvasHeight - 2 * padding),
        ),
      );

      // Don't allow moving first or last point horizontally
      const newPoints = [...currentPoints];
      if (selectedPointIndex === 0) {
        newPoints[selectedPointIndex] = { x: 0, y };
      } else if (selectedPointIndex === currentPoints.length - 1) {
        newPoints[selectedPointIndex] = { x: 1, y };
      } else {
        // Constrain x to be between adjacent points
        const prevX = newPoints[selectedPointIndex - 1]?.x || 0;
        const nextX = newPoints[selectedPointIndex + 1]?.x || 1;
        const constrainedX = Math.max(prevX + 0.01, Math.min(nextX - 0.01, x));
        newPoints[selectedPointIndex] = { x: constrainedX, y };
      }

      onChange({
        ...values,
        [activeChannel]: newPoints,
      });
    },
    [selectedPointIndex, currentPoints, activeChannel, values, onChange],
  );

  // A point followed mouse events only, so a finger could not drag one. A
  // press with the main button (a finger or a pen counts) by the first pointer
  // drags it now; a second finger is ignored, and a press the browser takes
  // away ends the drag as a release does.
  const dragPointerRef = useRef<number | null>(null);
  // The click that ends a press on a point is not a click on the curve: it
  // added a second point where the first one was.
  const pointPressRef = useRef(false);

  const handlePointPointerDown = useCallback(
    (index: number) => (e: React.PointerEvent) => {
      if (e.button !== 0 || !e.isPrimary) return;
      e.stopPropagation();
      dragPointerRef.current = e.pointerId;
      pointPressRef.current = true;
      setSelectedPointIndex(index);
      setIsDragging(true);
    },
    [],
  );

  // The press's mouse event, as before: no text selection, and no further.
  const stopMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  }, []);

  // Handle pointer up
  useEffect(() => {
    const handlePointerUp = (e: PointerEvent) => {
      if (e.pointerId !== dragPointerRef.current) return;
      dragPointerRef.current = null;
      setIsDragging(false);
      setSelectedPointIndex(null);
    };

    const handlePointerMove = (e: PointerEvent) => {
      if (isDragging && e.pointerId === dragPointerRef.current) {
        handlePointDrag(e);
      }
    };

    if (isDragging) {
      document.addEventListener("pointermove", handlePointerMove);
      document.addEventListener("pointerup", handlePointerUp);
      document.addEventListener("pointercancel", handlePointerUp);
    }

    return () => {
      document.removeEventListener("pointermove", handlePointerMove);
      document.removeEventListener("pointerup", handlePointerUp);
      document.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [isDragging, handlePointDrag]);

  // Handle click on canvas to add point
  const handleCanvasClick = useCallback(
    (e: React.MouseEvent) => {
      if (pointPressRef.current) {
        pointPressRef.current = false;
        return;
      }
      if (!svgRef.current || isDragging) return;

      const rect = svgRef.current.getBoundingClientRect();
      const x = (e.clientX - rect.left - padding) / (canvasWidth - 2 * padding);
      const y =
        1 - (e.clientY - rect.top - padding) / (canvasHeight - 2 * padding);

      // Don't add points outside valid range
      if (x < 0.01 || x > 0.99 || y < 0 || y > 1) return;

      // Add new point
      const newPoints = [...currentPoints, { x, y }].sort((a, b) => a.x - b.x);

      onChange({
        ...values,
        [activeChannel]: newPoints,
      });
    },
    [currentPoints, activeChannel, values, onChange, isDragging],
  );

  // Handle double-click on point to remove it
  const handlePointDoubleClick = useCallback(
    (index: number) => (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();

      // Don't remove first or last point
      if (index === 0 || index === currentPoints.length - 1) return;

      const newPoints = currentPoints.filter((_, i) => i !== index);

      onChange({
        ...values,
        [activeChannel]: newPoints,
      });
    },
    [currentPoints, activeChannel, values, onChange],
  );

  // Keyboard twin of the pointer edits on a focused point: arrows move it
  // (Shift for bigger steps; the end points move up and down only),
  // Delete/Backspace removes it as a double-click does, and + or Insert adds a
  // point halfway to the next one as a click on the curve does.
  const handlePointKeyDown = useCallback(
    (index: number) => (e: React.KeyboardEvent<SVGCircleElement>) => {
      const step = e.shiftKey ? 0.1 : 0.01;
      const isEndpoint = index === 0 || index === currentPoints.length - 1;
      const point = currentPoints[index];
      if (!point) return;
      let { x, y } = point;
      switch (e.key) {
        case "ArrowUp":
          y += step;
          break;
        case "ArrowDown":
          y -= step;
          break;
        case "ArrowLeft":
          if (isEndpoint) return;
          x -= step;
          break;
        case "ArrowRight":
          if (isEndpoint) return;
          x += step;
          break;
        case "Delete":
        case "Backspace": {
          e.preventDefault();
          if (isEndpoint) return;
          onChange({
            ...values,
            [activeChannel]: currentPoints.filter((_, i) => i !== index),
          });
          return;
        }
        case "+":
        case "=":
        case "Insert": {
          e.preventDefault();
          const next = currentPoints[index + 1] ?? currentPoints[index - 1];
          if (!next) return;
          const midX = (point.x + next.x) / 2;
          if (Math.abs(next.x - point.x) < 0.02) return;
          const newPoints = [
            ...currentPoints,
            { x: midX, y: catmullRomInterpolate(currentPoints, midX) },
          ].sort((a, b) => a.x - b.x);
          onChange({ ...values, [activeChannel]: newPoints });
          return;
        }
        default:
          return;
      }
      e.preventDefault();
      y = Math.max(0, Math.min(1, y));
      if (!isEndpoint) {
        const prevX = currentPoints[index - 1]?.x ?? 0;
        const nextX = currentPoints[index + 1]?.x ?? 1;
        x = Math.max(prevX + 0.01, Math.min(nextX - 0.01, x));
      }
      const newPoints = [...currentPoints];
      newPoints[index] = { x, y };
      onChange({ ...values, [activeChannel]: newPoints });
    },
    [currentPoints, activeChannel, values, onChange],
  );

  // Reset current channel
  const handleResetChannel = useCallback(() => {
    onChange({
      ...values,
      [activeChannel]: [...DEFAULT_CURVES[activeChannel]],
    });
  }, [activeChannel, values, onChange]);

  // Generate curve path
  const curvePath = useMemo(() => {
    return generateCurvePath(
      currentPoints,
      canvasWidth - 2 * padding,
      canvasHeight - 2 * padding,
    );
  }, [currentPoints]);

  // Generate diagonal reference line
  const diagonalPath = `M ${padding} ${canvasHeight - padding} L ${
    canvasWidth - padding
  } ${padding}`;

  return (
    <div className="space-y-3">
      {/* Channel Tabs */}
      <div className="flex gap-1 justify-center">
        <ChannelTab
          channel="rgb"
          label="RGB"
          isActive={activeChannel === "rgb"}
          onClick={() => setActiveChannel("rgb")}
        />
        <ChannelTab
          channel="red"
          label="R"
          isActive={activeChannel === "red"}
          onClick={() => setActiveChannel("red")}
        />
        <ChannelTab
          channel="green"
          label="G"
          isActive={activeChannel === "green"}
          onClick={() => setActiveChannel("green")}
        />
        <ChannelTab
          channel="blue"
          label="B"
          isActive={activeChannel === "blue"}
          onClick={() => setActiveChannel("blue")}
        />
      </div>

      {/* Curve Canvas */}
      <div className="relative bg-background-tertiary rounded-lg overflow-hidden">
        {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noNoninteractiveElementInteractions: click-to-add is a mouse shortcut; each point is a focusable slider whose + / Insert key adds a point (handlePointKeyDown) */}
        <svg
          ref={svgRef}
          width={canvasWidth}
          height={canvasHeight}
          className="cursor-crosshair touch-none"
          // A press that did not start on a point clears the mark a point's
          // press leaves for the click after it (released off the canvas, that
          // click never came).
          onPointerDownCapture={() => {
            pointPressRef.current = false;
          }}
          onClick={handleCanvasClick}
        >
          {/* Grid lines */}
          <defs>
            <pattern
              id="grid"
              width={canvasWidth / 4}
              height={canvasHeight / 4}
              patternUnits="userSpaceOnUse"
            >
              <path
                d={`M ${canvasWidth / 4} 0 L 0 0 0 ${canvasHeight / 4}`}
                fill="none"
                stroke="var(--gray-a4)"
                strokeWidth="0.5"
              />
            </pattern>
          </defs>
          <rect width={canvasWidth} height={canvasHeight} fill="url(#grid)" />

          {/* Diagonal reference line */}
          <path
            d={diagonalPath}
            fill="none"
            stroke="var(--gray-a6)"
            strokeWidth="1"
            strokeDasharray="4,4"
          />

          {/* Curve */}
          <g transform={`translate(${padding}, ${padding})`}>
            <path
              d={curvePath}
              fill="none"
              stroke={CHANNEL_COLORS[activeChannel]}
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />

            {/* Control points */}
            {currentPoints.map((point, index) => {
              const x = point.x * (canvasWidth - 2 * padding);
              const y = (1 - point.y) * (canvasHeight - 2 * padding);
              const isSelected = selectedPointIndex === index;
              const isEndpoint =
                index === 0 || index === currentPoints.length - 1;

              return (
                <g key={index}>
                  {/* Point hit area (larger for easier clicking) */}
                  <circle
                    cx={x}
                    cy={y}
                    r={12}
                    fill="transparent"
                    className="cursor-pointer outline-none focus-visible:stroke-[var(--gray-12)]"
                    role="slider"
                    tabIndex={0}
                    aria-label={t("pointLabel", { index: index + 1, count: currentPoints.length })}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(point.y * 100)}
                    aria-valuetext={`${Math.round(point.x * 100)} → ${Math.round(point.y * 100)}`}
                    onKeyDown={handlePointKeyDown(index)}
                    onPointerDown={handlePointPointerDown(index)}
                    onMouseDown={stopMouseDown}
                    onDoubleClick={handlePointDoubleClick(index)}
                  />
                  {/* Visible point */}
                  <circle
                    cx={x}
                    cy={y}
                    r={isSelected ? 6 : 4}
                    fill={isEndpoint ? "var(--gray-9)" : CHANNEL_COLORS[activeChannel]}
                    stroke="white"
                    strokeWidth={isSelected ? 2 : 1}
                    className="pointer-events-none"
                  />
                </g>
              );
            })}
          </g>
        </svg>
      </div>

      {/* Controls */}
      <div className="flex justify-between items-center">
        <span className="text-9px text-text-muted">
          {t("hint")}
        </span>
        <button
          onClick={handleResetChannel}
          className="flex items-center gap-1 px-2 py-1 text-10px text-text-muted hover:text-text-primary transition-colors"
        >
          <RotateCcw size={10} />
          {t("reset")}
        </button>
      </div>

      {/* Point count indicator */}
      <div className="text-9px text-text-muted text-center">
        {t("pointCount", { count: currentPoints.length })}
      </div>
    </div>
  );
};

export default CurvesEditor;
