import { useTranslations } from "use-intl";
import React, { useState, useMemo, useCallback, useRef, useEffect } from "react";
import type { Keyframe } from "@actioneditor/core";
import { EASING_FUNCTIONS, type EasingName } from "@actioneditor/core";
import { X, Copy, Clipboard, Trash2 } from "lucide-react";
import {
  type KeyframeClip,
} from "./clip-keyframes";
import { openInspectorSection } from "./inspector/open-section";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Button,
  ScrollArea,
} from "@actioneditor/ui";
import { keyframePropertyColor } from "./timeline/keyframe-rows";
import { resolveColor, themeColor } from "./theme-color";

/** The easings offered, in menu order; each one's label is `easing.<value>`. */
const EASING_PRESETS: EasingName[] = [
  "linear",
  "easeInQuad",
  "easeOutQuad",
  "easeInOutQuad",
  "easeInCubic",
  "easeOutCubic",
  "easeInOutCubic",
  "easeInQuart",
  "easeOutQuart",
  "easeInOutQuart",
  "easeInBack",
  "easeOutBack",
  "easeInOutBack",
  "easeInElastic",
  "easeOutElastic",
  "easeInOutElastic",
  "easeInBounce",
  "easeOutBounce",
  "easeInOutBounce",
];

interface KeyframeEditorPanelProps {
  /** Any clip kind that takes keyframes: media, text, shape, SVG, sticker, emoji. */
  clip: KeyframeClip | null;
  /**
   * With no clip: why the selection cannot be edited here, naming its kind
   * ("A Lottie clip plays its own animation…"). Absent when nothing is selected.
   */
  unavailableReason?: string | null;
  onClose: () => void;
  onUpdateKeyframe: (keyframeId: string, updates: Partial<Keyframe>) => void;
  onDeleteKeyframe: (keyframeId: string) => void;
  onCopyKeyframes: (keyframeIds: string[]) => void;
  onPasteKeyframes: (clipId: string, time: number) => void;
  selectedKeyframeIds: string[];
  onSelectKeyframe: (keyframeId: string, addToSelection: boolean) => void;
  copiedKeyframes: Keyframe[];
  /**
   * Fill the space it is given: the phone's one panel at a time. The panel
   * scrolls, its rows wrap, and the graph is as wide as the panel (the side
   * panel's graph is 600px, wider than a phone).
   */
  fill?: boolean;
  /**
   * Bring the Inspector into view where it is not beside this panel: a phone
   * shows one panel at a time, and the compact layout keeps it in a drawer.
   * "Add keyframes in the Inspector" opened its section where nobody saw it.
   */
  onShowInspector?: () => void;
}

interface PropertyGroup {
  property: string;
  keyframes: Keyframe[];
  color: string;
}

const GRAPH_PADDING = 40;
const GRAPH_HEIGHT = 200;
/** The side panel's graph. */
const PANEL_GRAPH_WIDTH = 600;
/** The narrowest a filled graph gets; a narrower panel scrolls it. */
const MIN_FILL_GRAPH_WIDTH = 240;
/** How near a keyframe a press must land to take it: a finger is broader. */
const MOUSE_HIT_RADIUS = 10;
const TOUCH_HIT_RADIUS = 20;

export const KeyframeEditorPanel: React.FC<KeyframeEditorPanelProps> = ({
  clip,
  unavailableReason = null,
  onClose,
  onUpdateKeyframe,
  onDeleteKeyframe,
  onCopyKeyframes,
  onPasteKeyframes,
  selectedKeyframeIds,
  onSelectKeyframe,
  copiedKeyframes,
  fill = false,
  onShowInspector,
}) => {
  const t = useTranslations("editorPanelsA.keyframeEditorPanel");
  const easingLabel = (easing: string) =>
    t.has(`easing.${easing}` as never) ? t(`easing.${easing}` as never) : easing;
  const [activeProperty, setActiveProperty] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragKeyframeId, setDragKeyframeId] = useState<string | null>(null);
  // The press dragging a keyframe; a second finger is ignored.
  const dragPointerIdRef = useRef<number | null>(null);

  // Filled, the graph takes the width of the box around it. A ref callback,
  // because the box mounts only once the clip has keyframes.
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  const measureGraphBox = useCallback(
    (box: HTMLDivElement | null) => {
      if (!fill || !box) return;
      const measure = () => setFitWidth(box.clientWidth);
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(box);
      return () => observer.disconnect();
    },
    [fill],
  );
  const graphWidth = fill
    ? Math.max(MIN_FILL_GRAPH_WIDTH, Math.floor(fitWidth ?? 0))
    : PANEL_GRAPH_WIDTH;

  const propertyGroups = useMemo((): PropertyGroup[] => {
    if (!clip?.keyframes) return [];

    const groups = new Map<string, Keyframe[]>();
    for (const kf of clip.keyframes) {
      const existing = groups.get(kf.property) || [];
      existing.push(kf);
      groups.set(kf.property, existing);
    }

    return Array.from(groups.entries())
      .map(([property, keyframes]) => ({
        property,
        keyframes: keyframes.sort((a, b) => a.time - b.time),
        color: keyframePropertyColor(property),
      }))
      .sort((a, b) => a.property.localeCompare(b.property));
  }, [clip?.keyframes]);

  // Another clip may not animate the property the last one showed.
  useEffect(() => {
    if (
      propertyGroups.length > 0 &&
      !propertyGroups.some((g) => g.property === activeProperty)
    ) {
      setActiveProperty(propertyGroups[0].property);
    }
  }, [propertyGroups, activeProperty]);

  const activeGroup = useMemo(() => {
    return propertyGroups.find((g) => g.property === activeProperty) || null;
  }, [propertyGroups, activeProperty]);

  const timeRange = useMemo(() => {
    if (!activeGroup || activeGroup.keyframes.length === 0) {
      return { min: 0, max: clip?.duration || 1 };
    }
    const times = activeGroup.keyframes.map((kf) => kf.time);
    return {
      min: Math.min(0, ...times),
      max: Math.max(clip?.duration || 1, ...times),
    };
  }, [activeGroup, clip?.duration]);

  const valueRange = useMemo(() => {
    if (!activeGroup || activeGroup.keyframes.length === 0) {
      return { min: 0, max: 1 };
    }
    const values = activeGroup.keyframes.map((kf) => kf.value as number);
    const min = Math.min(...values);
    const max = Math.max(...values);
    const padding = (max - min) * 0.1 || 0.1;
    return { min: min - padding, max: max + padding };
  }, [activeGroup]);

  const timeToX = useCallback(
    (time: number): number => {
      const range = timeRange.max - timeRange.min;
      return GRAPH_PADDING + ((time - timeRange.min) / range) * (graphWidth - GRAPH_PADDING * 2);
    },
    [timeRange, graphWidth]
  );

  const valueToY = useCallback(
    (value: number): number => {
      const range = valueRange.max - valueRange.min;
      return GRAPH_PADDING + (1 - (value - valueRange.min) / range) * (GRAPH_HEIGHT - GRAPH_PADDING * 2);
    },
    [valueRange]
  );

  const xToTime = useCallback(
    (x: number): number => {
      const range = timeRange.max - timeRange.min;
      return timeRange.min + ((x - GRAPH_PADDING) / (graphWidth - GRAPH_PADDING * 2)) * range;
    },
    [timeRange, graphWidth]
  );

  const yToValue = useCallback(
    (y: number): number => {
      const range = valueRange.max - valueRange.min;
      return valueRange.min + (1 - (y - GRAPH_PADDING) / (GRAPH_HEIGHT - GRAPH_PADDING * 2)) * range;
    },
    [valueRange]
  );

  const drawGraph = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || !activeGroup) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = graphWidth * dpr;
    canvas.height = GRAPH_HEIGHT * dpr;
    ctx.scale(dpr, dpr);

    const curveColor = resolveColor(canvas, activeGroup.color);

    ctx.fillStyle = themeColor(canvas, "--gray-2");
    ctx.fillRect(0, 0, graphWidth, GRAPH_HEIGHT);

    ctx.strokeStyle = themeColor(canvas, "--gray-5");
    ctx.lineWidth = 1;
    for (let i = 0; i <= 10; i++) {
      const x = GRAPH_PADDING + (i / 10) * (graphWidth - GRAPH_PADDING * 2);
      ctx.beginPath();
      ctx.moveTo(x, GRAPH_PADDING);
      ctx.lineTo(x, GRAPH_HEIGHT - GRAPH_PADDING);
      ctx.stroke();
    }
    for (let i = 0; i <= 5; i++) {
      const y = GRAPH_PADDING + (i / 5) * (GRAPH_HEIGHT - GRAPH_PADDING * 2);
      ctx.beginPath();
      ctx.moveTo(GRAPH_PADDING, y);
      ctx.lineTo(graphWidth - GRAPH_PADDING, y);
      ctx.stroke();
    }

    ctx.strokeStyle = themeColor(canvas, "--gray-8");
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(GRAPH_PADDING, GRAPH_HEIGHT - GRAPH_PADDING);
    ctx.lineTo(graphWidth - GRAPH_PADDING, GRAPH_HEIGHT - GRAPH_PADDING);
    ctx.lineTo(graphWidth - GRAPH_PADDING, GRAPH_PADDING);
    ctx.stroke();

    ctx.fillStyle = themeColor(canvas, "--gray-11");
    ctx.font = "10px sans-serif";
    ctx.textAlign = "center";
    for (let i = 0; i <= 5; i++) {
      const time = timeRange.min + (i / 5) * (timeRange.max - timeRange.min);
      const x = timeToX(time);
      ctx.fillText(time.toFixed(2) + "s", x, GRAPH_HEIGHT - 10);
    }
    ctx.textAlign = "right";
    for (let i = 0; i <= 5; i++) {
      const value = valueRange.min + (i / 5) * (valueRange.max - valueRange.min);
      const y = valueToY(value);
      ctx.fillText(value.toFixed(2), GRAPH_PADDING - 5, y + 3);
    }

    if (activeGroup.keyframes.length > 1) {
      ctx.strokeStyle = curveColor;
      ctx.lineWidth = 2;
      ctx.beginPath();

      const samples = 100;
      for (let i = 0; i <= samples; i++) {
        const t = i / samples;
        const startIdx = Math.floor(t * (activeGroup.keyframes.length - 1));
        const endIdx = Math.min(startIdx + 1, activeGroup.keyframes.length - 1);
        const localT = t * (activeGroup.keyframes.length - 1) - startIdx;

        const startKf = activeGroup.keyframes[startIdx];
        const endKf = activeGroup.keyframes[endIdx];

        const easingFn = EASING_FUNCTIONS[startKf.easing as EasingName] || EASING_FUNCTIONS.linear;
        const easedT = easingFn(localT);

        const time = startKf.time + (endKf.time - startKf.time) * localT;
        const value =
          (startKf.value as number) +
          ((endKf.value as number) - (startKf.value as number)) * easedT;

        const x = timeToX(time);
        const y = valueToY(value);

        if (i === 0) {
          ctx.moveTo(x, y);
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    for (const kf of activeGroup.keyframes) {
      const x = timeToX(kf.time);
      const y = valueToY(kf.value as number);
      const isSelected = selectedKeyframeIds.includes(kf.id);

      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(Math.PI / 4);

      ctx.fillStyle = curveColor;
      ctx.fillRect(-6, -6, 12, 12);

      if (isSelected) {
        ctx.strokeStyle = themeColor(canvas, "--gray-12");
        ctx.lineWidth = 2;
        ctx.strokeRect(-6, -6, 12, 12);

        ctx.shadowColor = curveColor;
        ctx.shadowBlur = 10;
        ctx.fillRect(-6, -6, 12, 12);
      }

      ctx.restore();
    }
  }, [activeGroup, graphWidth, timeToX, valueToY, timeRange, valueRange, selectedKeyframeIds]);

  useEffect(() => {
    drawGraph();
  }, [drawGraph]);

  // The graph followed mouse events only, so a finger could not take a
  // keyframe. It follows pointer events now, and the canvas is
  // `touch-action: none`, so a finger drags a keyframe instead of scrolling.
  // A touch press stays with the canvas (implicit capture); a mouse press
  // does not, so a mouse drag still stops at the canvas's edge, as before.
  const handleCanvasPointerDown = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!activeGroup || e.button !== 0 || !e.isPrimary) return;

      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;

      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hitRadius =
        e.pointerType === "touch" ? TOUCH_HIT_RADIUS : MOUSE_HIT_RADIUS;

      for (const kf of activeGroup.keyframes) {
        const kfX = timeToX(kf.time);
        const kfY = valueToY(kf.value as number);
        const dist = Math.sqrt((x - kfX) ** 2 + (y - kfY) ** 2);

        if (dist < hitRadius) {
          onSelectKeyframe(kf.id, e.shiftKey || e.metaKey);
          dragPointerIdRef.current = e.pointerId;
          setIsDragging(true);
          setDragKeyframeId(kf.id);
          return;
        }
      }
    },
    [activeGroup, timeToX, valueToY, onSelectKeyframe]
  );

  const handleCanvasPointerMove = useCallback(
    (e: React.PointerEvent<HTMLCanvasElement>) => {
      if (!isDragging || !dragKeyframeId || !activeGroup) return;
      if (e.pointerId !== dragPointerIdRef.current) return;

      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;

      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;

      const newTime = Math.max(0, xToTime(x));
      const newValue = yToValue(y);

      onUpdateKeyframe(dragKeyframeId, { time: newTime, value: newValue });
    },
    [isDragging, dragKeyframeId, activeGroup, xToTime, yToValue, onUpdateKeyframe]
  );

  // A release anywhere ends the drag, and so does a press the browser takes
  // away (pointercancel). Another finger lifting does not.
  const endKeyframeDrag = useCallback((e: { pointerId: number }) => {
    const pointerId = dragPointerIdRef.current;
    if (pointerId !== null && e.pointerId !== pointerId) return;
    dragPointerIdRef.current = null;
    setIsDragging(false);
    setDragKeyframeId(null);
  }, []);

  useEffect(() => {
    const handleGlobalPointerUp = (e: PointerEvent) => endKeyframeDrag(e);
    window.addEventListener("pointerup", handleGlobalPointerUp);
    window.addEventListener("pointercancel", handleGlobalPointerUp);
    return () => {
      window.removeEventListener("pointerup", handleGlobalPointerUp);
      window.removeEventListener("pointercancel", handleGlobalPointerUp);
    };
  }, [endKeyframeDrag]);

  const handleCopy = useCallback(() => {
    onCopyKeyframes(selectedKeyframeIds);
  }, [onCopyKeyframes, selectedKeyframeIds]);

  const handlePaste = useCallback(() => {
    if (!clip) return;
    onPasteKeyframes(clip.id, 0);
  }, [clip, onPasteKeyframes]);

  const handleDelete = useCallback(() => {
    for (const id of selectedKeyframeIds) {
      onDeleteKeyframe(id);
    }
  }, [selectedKeyframeIds, onDeleteKeyframe]);

  const handleEasingChange = useCallback(
    (easing: string) => {
      for (const id of selectedKeyframeIds) {
        onUpdateKeyframe(id, { easing: easing as EasingName });
      }
    },
    [selectedKeyframeIds, onUpdateKeyframe]
  );

  // The phone's panel frame already names the panel and has a back button, so
  // filled, the panel only says what kind of clip it is editing.
  const header = fill ? (
    clip ? (
      <div className="px-4 py-2 border-b border-border text-1 text-text-muted">
        {t(`clipKinds.${clip.kind}`)}
      </div>
    ) : null
  ) : (
    <div className="flex items-center justify-between px-4 py-3 border-b border-border">
      <h3 className="text-2 font-semibold text-text-primary">
        {t("title")}
        {clip ? (
          <span className="ml-2 text-1 font-normal text-text-muted">
            {t(`clipKinds.${clip.kind}`)}
          </span>
        ) : null}
      </h3>
      <button
        type="button"
        onClick={onClose}
        aria-label={t("close")}
        className="p-1 rounded hover:bg-background-elevated text-text-muted hover:text-text-primary transition-colors"
      >
        <X size={16} />
      </button>
    </div>
  );

  const emptyClass = fill
    ? "h-full w-full min-h-0 flex flex-col overflow-y-auto bg-background-secondary"
    : "h-full w-ui-288 shrink-0 flex flex-col bg-background-secondary border-l border-border";

  if (!clip) {
    return (
      <div data-keyframe-editor-empty className={emptyClass}>
        {header}
        <div className="flex-1 flex items-center justify-center p-6 text-center text-text-muted">
          <p className="text-2">
            {unavailableReason ?? t("selectClip")}
          </p>
        </div>
      </div>
    );
  }

  if (propertyGroups.length === 0) {
    return (
      <div data-keyframe-editor-empty className={emptyClass}>
        {header}
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center text-text-muted">
          <p className="text-2">
            {t(`noKeyframes.${clip.kind}`)}
          </p>
          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-3"
            onClick={() => {
              openInspectorSection("keyframes");
              onShowInspector?.();
            }}
          >
            {t("addInInspector")}
          </Button>
          {copiedKeyframes.length > 0 ? (
            <Button variant="ghost" size="sm" className="h-8 px-3" onClick={handlePaste}>
              <Clipboard size={14} className="mr-1" />
              {t("pasteCount", { count: copiedKeyframes.length })}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      className={
        fill
          ? "h-full w-full min-h-0 flex flex-col overflow-y-auto bg-background-secondary [&>*]:shrink-0"
          : "h-full flex flex-col bg-background-secondary border-l border-border"
      }
    >
      {header}

      <div
        className={`flex items-center gap-2 px-4 py-2 border-b border-border bg-background-tertiary ${
          fill ? "flex-wrap" : ""
        }`}
      >
        <Select value={activeProperty || ""} onValueChange={setActiveProperty}>
          <SelectTrigger className={fill ? "w-full h-8" : "w-ui-180 h-8"}>
            <SelectValue placeholder={t("selectProperty")} />
          </SelectTrigger>
          <SelectContent>
            {propertyGroups.map((group) => (
              <SelectItem key={group.property} value={group.property}>
                <div className="flex items-center gap-2">
                  <div
                    className="w-3 h-3 rounded-full"
                    style={{ backgroundColor: group.color }}
                  />
                  <span>{group.property}</span>
                </div>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <div className="flex-1" />

        <Button
          variant="ghost"
          size="sm"
          onClick={handleCopy}
          disabled={selectedKeyframeIds.length === 0}
          className="h-8 px-2"
        >
          <Copy size={14} className="mr-1" />
          {t("copy")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={handlePaste}
          disabled={copiedKeyframes.length === 0}
          className="h-8 px-2"
        >
          <Clipboard size={14} className="mr-1" />
          {t("paste")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={handleDelete}
          disabled={selectedKeyframeIds.length === 0}
          className="h-8 px-2 text-red-11 hover:text-red-11"
        >
          <Trash2 size={14} className="mr-1" />
          {t("delete")}
        </Button>
      </div>

      <div className={fill ? "p-4 overflow-x-auto" : "flex-1 p-4 overflow-hidden"}>
        <div ref={measureGraphBox}>
          <canvas
            ref={canvasRef}
            width={graphWidth}
            height={GRAPH_HEIGHT}
            className="rounded border border-border cursor-crosshair touch-none"
            style={{ width: graphWidth, height: GRAPH_HEIGHT }}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={endKeyframeDrag}
            onPointerCancel={endKeyframeDrag}
          />
        </div>
      </div>

      <div className="px-4 py-3 border-t border-border bg-background-tertiary">
        <div className={`flex items-center gap-4 ${fill ? "flex-wrap gap-y-2" : ""}`}>
          <div className="flex items-center gap-2">
            <span className="text-1 text-text-muted">{t("easingLabel")}</span>
            <Select
              value={selectedKeyframeIds.length > 0 ? undefined : ""}
              onValueChange={handleEasingChange}
              disabled={selectedKeyframeIds.length === 0}
            >
              <SelectTrigger className="w-ui-160 h-7 text-1">
                <SelectValue placeholder={t("selectEasing")} />
              </SelectTrigger>
              <SelectContent>
                {EASING_PRESETS.map((preset) => (
                  <SelectItem key={preset} value={preset}>
                    {easingLabel(preset)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="flex-1" />

          <span className="text-1 text-text-muted">
            {t("selectedCount", { count: selectedKeyframeIds.length })}
          </span>
        </div>
      </div>

      {activeGroup && (
        <ScrollArea className="max-h-32 border-t border-border">
          <div className="p-2">
            <table className="w-full text-1">
              <thead>
                <tr className="text-text-muted">
                  <th className="text-left py-1 px-2">{t("time")}</th>
                  <th className="text-left py-1 px-2">{t("value")}</th>
                  <th className="text-left py-1 px-2">{t("easingColumn")}</th>
                </tr>
              </thead>
              <tbody>
                {activeGroup.keyframes.map((kf) => (
                  <tr
                    key={kf.id}
                    className={`cursor-pointer hover:bg-background-elevated transition-colors ${
                      selectedKeyframeIds.includes(kf.id) ? "bg-primary/20" : ""
                    }`}
                    onClick={(e) => onSelectKeyframe(kf.id, e.shiftKey || e.metaKey)}
                  >
                    <td className="py-1 px-2">{kf.time.toFixed(3)}s</td>
                    <td className="py-1 px-2">
                      {typeof kf.value === "number" ? kf.value.toFixed(3) : String(kf.value)}
                    </td>
                    <td className="py-1 px-2">{kf.easing ? easingLabel(kf.easing) : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ScrollArea>
      )}
    </div>
  );
};

export default KeyframeEditorPanel;
