import React, { useCallback, useId, useState, useMemo } from "react";
import { useTranslations } from "use-intl";
import {
  ArrowRight,
  ArrowLeft,
  ArrowUp,
  ArrowDown,
  ZoomIn,
  ZoomOut,
  RotateCw,
  Eye,
  Circle,
  Square,
  Diamond,
  Star,
  Droplets,
} from "lucide-react";
import type {
  Keyframe,
  EasingType,
  Transform,
} from "@actioneditor/core";
import { useProjectStore } from "../../stores/project-store";
import { toast } from "../../stores/notification-store";
import {
  detectCurrentTransitions as detectTransitions,
  fadeKeyframes,
  type TransitionPreset,
} from "../clip-fades";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@actioneditor/ui";

interface TransitionConfig {
  preset: TransitionPreset;
  duration: number;
  easing: EasingType;
}

const PRESETS: {
  id: TransitionPreset;
  label: string;
  icon: React.ReactNode;
}[] = [
  { id: "none", label: "None", icon: null },
  { id: "fade", label: "Fade", icon: <Eye size={12} /> },
  { id: "slide-left", label: "Slide Left", icon: <ArrowLeft size={12} /> },
  { id: "slide-right", label: "Slide Right", icon: <ArrowRight size={12} /> },
  { id: "slide-up", label: "Slide Up", icon: <ArrowUp size={12} /> },
  { id: "slide-down", label: "Slide Down", icon: <ArrowDown size={12} /> },
  { id: "zoom-in", label: "Zoom In", icon: <ZoomIn size={12} /> },
  { id: "zoom-out", label: "Zoom Out", icon: <ZoomOut size={12} /> },
  { id: "rotate", label: "Rotate", icon: <RotateCw size={12} /> },
  { id: "blur", label: "Blur", icon: <Droplets size={12} /> },
  { id: "iris-circle", label: "Iris Circle", icon: <Circle size={12} /> },
  { id: "iris-rectangle", label: "Iris Rect", icon: <Square size={12} /> },
  { id: "iris-diamond", label: "Iris Diamond", icon: <Diamond size={12} /> },
  { id: "iris-star", label: "Iris Star", icon: <Star size={12} /> },
];

const EASINGS: { id: EasingType; label: string }[] = [
  { id: "linear", label: "Linear" },
  { id: "ease-in", label: "Ease In" },
  { id: "ease-out", label: "Ease Out" },
  { id: "ease-in-out", label: "Ease In Out" },
];

interface ClipTransitionSectionProps {
  clipId: string;
}

interface ClipLike {
  id: string;
  duration: number;
  transform: Transform;
  keyframes?: Keyframe[];
}

interface CanvasDimensions {
  width: number;
  height: number;
}

/**
 * Distance a slide preset moves a clip so it starts/ends fully off-screen.
 *
 * Media (video/image) clips store `position` in canvas PIXELS (center origin),
 * so a slide must travel a whole canvas dimension to clear the frame. Text and
 * graphics clips use NORMALIZED 0..1 positions, where the off-screen distance is
 * a fraction of the viewport. Using the wrong units makes slides a sub-pixel
 * no-op on footage (the long-standing bug this fixes).
 */
function calculateSlideOffsets(
  baseTransform: Transform,
  canvas: CanvasDimensions,
  isPixelSpace: boolean,
): { left: number; right: number; up: number; down: number } {
  if (isPixelSpace) {
    // A full canvas dimension always clears a centered clip; overshoot slightly
    // so off-center / large clips also fully exit.
    return {
      left: canvas.width * 1.1 + baseTransform.position.x,
      right: canvas.width * 1.1 - baseTransform.position.x,
      up: canvas.height * 1.1 + baseTransform.position.y,
      down: canvas.height * 1.1 - baseTransform.position.y,
    };
  }
  const posX = baseTransform.position.x;
  const posY = baseTransform.position.y;
  const buffer = 0.1;

  return {
    left: posX + 0.5 + buffer,
    right: 1 - posX + 0.5 + buffer,
    up: posY + 0.5 + buffer,
    down: 1 - posY + 0.5 + buffer,
  };
}

function generateKeyframes(
  clip: ClipLike,
  entryConfig: TransitionConfig,
  exitConfig: TransitionConfig,
  isPixelSpace: boolean,
  canvas: CanvasDimensions,
): Keyframe[] {
  const keyframes: Keyframe[] = [];
  const baseTransform = clip.transform;
  const duration = clip.duration;

  const entryEnd = entryConfig.duration;
  const exitStart = duration - exitConfig.duration;

  const offsets = calculateSlideOffsets(baseTransform, canvas, isPixelSpace);

  if (entryConfig.preset !== "none") {
    switch (entryConfig.preset) {
      case "fade":
        // One generator for a fade, shared with the MCP tools (../clip-fades).
        keyframes.push(
          ...(fadeKeyframes({
            duration,
            opacity: baseTransform.opacity,
            fadeIn: entryEnd,
            easingIn: entryConfig.easing,
          }) as Keyframe[]),
        );
        break;
      case "slide-left":
        keyframes.push(
          {
            id: `kf-entry-pos-0`,
            time: 0,
            property: "position.x",
            value: baseTransform.position.x - offsets.left,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-pos-1`,
            time: entryEnd,
            property: "position.x",
            value: baseTransform.position.x,
            easing: entryConfig.easing,
          },
        );
        break;
      case "slide-right":
        keyframes.push(
          {
            id: `kf-entry-pos-0`,
            time: 0,
            property: "position.x",
            value: baseTransform.position.x + offsets.right,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-pos-1`,
            time: entryEnd,
            property: "position.x",
            value: baseTransform.position.x,
            easing: entryConfig.easing,
          },
        );
        break;
      case "slide-up":
        keyframes.push(
          {
            id: `kf-entry-pos-0`,
            time: 0,
            property: "position.y",
            value: baseTransform.position.y - offsets.up,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-pos-1`,
            time: entryEnd,
            property: "position.y",
            value: baseTransform.position.y,
            easing: entryConfig.easing,
          },
        );
        break;
      case "slide-down":
        keyframes.push(
          {
            id: `kf-entry-pos-0`,
            time: 0,
            property: "position.y",
            value: baseTransform.position.y + offsets.down,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-pos-1`,
            time: entryEnd,
            property: "position.y",
            value: baseTransform.position.y,
            easing: entryConfig.easing,
          },
        );
        break;
      case "zoom-in":
        keyframes.push(
          {
            id: `kf-entry-scale-0`,
            time: 0,
            property: "scale.x",
            value: 0.3,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-1`,
            time: 0,
            property: "scale.y",
            value: 0.3,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-2`,
            time: entryEnd,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-3`,
            time: entryEnd,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-0`,
            time: 0,
            property: "opacity",
            value: 0,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-1`,
            time: entryEnd,
            property: "opacity",
            value: baseTransform.opacity,
            easing: entryConfig.easing,
          },
        );
        break;
      case "zoom-out":
        keyframes.push(
          {
            id: `kf-entry-scale-0`,
            time: 0,
            property: "scale.x",
            value: 1.8,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-1`,
            time: 0,
            property: "scale.y",
            value: 1.8,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-2`,
            time: entryEnd,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-3`,
            time: entryEnd,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-0`,
            time: 0,
            property: "opacity",
            value: 0,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-1`,
            time: entryEnd,
            property: "opacity",
            value: baseTransform.opacity,
            easing: entryConfig.easing,
          },
        );
        break;
      case "rotate":
        keyframes.push(
          {
            id: `kf-entry-rot-0`,
            time: 0,
            property: "rotation",
            value: baseTransform.rotation - 90,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-rot-1`,
            time: entryEnd,
            property: "rotation",
            value: baseTransform.rotation,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-0`,
            time: 0,
            property: "scale.x",
            value: 0.5,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-1`,
            time: 0,
            property: "scale.y",
            value: 0.5,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-2`,
            time: entryEnd,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-3`,
            time: entryEnd,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-0`,
            time: 0,
            property: "opacity",
            value: 0,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-1`,
            time: entryEnd,
            property: "opacity",
            value: baseTransform.opacity,
            easing: entryConfig.easing,
          },
        );
        break;
      case "blur":
        keyframes.push(
          {
            id: `kf-entry-blur-0`,
            time: 0,
            property: "blur",
            value: 30,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-blur-1`,
            time: entryEnd,
            property: "blur",
            value: 0,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-0`,
            time: 0,
            property: "opacity",
            value: 0,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-1`,
            time: entryEnd,
            property: "opacity",
            value: baseTransform.opacity,
            easing: entryConfig.easing,
          },
        );
        break;
      case "iris-circle":
      case "iris-rectangle":
      case "iris-diamond":
      case "iris-star":
        keyframes.push(
          {
            id: `kf-entry-scale-0`,
            time: 0,
            property: "scale.x",
            value: 0,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-1`,
            time: 0,
            property: "scale.y",
            value: 0,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-2`,
            time: entryEnd,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-scale-3`,
            time: entryEnd,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-0`,
            time: 0,
            property: "opacity",
            value: 0.5,
            easing: entryConfig.easing,
          },
          {
            id: `kf-entry-opacity-1`,
            time: entryEnd,
            property: "opacity",
            value: baseTransform.opacity,
            easing: entryConfig.easing,
          },
        );
        break;
    }
  }

  if (exitConfig.preset !== "none") {
    switch (exitConfig.preset) {
      case "fade":
        keyframes.push(
          ...(fadeKeyframes({
            duration,
            opacity: baseTransform.opacity,
            fadeOut: exitConfig.duration,
            easingOut: exitConfig.easing,
          }) as Keyframe[]),
        );
        break;
      case "slide-left":
        keyframes.push(
          {
            id: `kf-exit-pos-0`,
            time: exitStart,
            property: "position.x",
            value: baseTransform.position.x,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-pos-1`,
            time: duration,
            property: "position.x",
            value: baseTransform.position.x - offsets.left,
            easing: exitConfig.easing,
          },
        );
        break;
      case "slide-right":
        keyframes.push(
          {
            id: `kf-exit-pos-0`,
            time: exitStart,
            property: "position.x",
            value: baseTransform.position.x,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-pos-1`,
            time: duration,
            property: "position.x",
            value: baseTransform.position.x + offsets.right,
            easing: exitConfig.easing,
          },
        );
        break;
      case "slide-up":
        keyframes.push(
          {
            id: `kf-exit-pos-0`,
            time: exitStart,
            property: "position.y",
            value: baseTransform.position.y,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-pos-1`,
            time: duration,
            property: "position.y",
            value: baseTransform.position.y - offsets.up,
            easing: exitConfig.easing,
          },
        );
        break;
      case "slide-down":
        keyframes.push(
          {
            id: `kf-exit-pos-0`,
            time: exitStart,
            property: "position.y",
            value: baseTransform.position.y,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-pos-1`,
            time: duration,
            property: "position.y",
            value: baseTransform.position.y + offsets.down,
            easing: exitConfig.easing,
          },
        );
        break;
      case "zoom-in":
        keyframes.push(
          {
            id: `kf-exit-scale-0`,
            time: exitStart,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-1`,
            time: exitStart,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-2`,
            time: duration,
            property: "scale.x",
            value: 1.8,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-3`,
            time: duration,
            property: "scale.y",
            value: 1.8,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-0`,
            time: exitStart,
            property: "opacity",
            value: baseTransform.opacity,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-1`,
            time: duration,
            property: "opacity",
            value: 0,
            easing: exitConfig.easing,
          },
        );
        break;
      case "zoom-out":
        keyframes.push(
          {
            id: `kf-exit-scale-0`,
            time: exitStart,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-1`,
            time: exitStart,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-2`,
            time: duration,
            property: "scale.x",
            value: 0.3,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-3`,
            time: duration,
            property: "scale.y",
            value: 0.3,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-0`,
            time: exitStart,
            property: "opacity",
            value: baseTransform.opacity,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-1`,
            time: duration,
            property: "opacity",
            value: 0,
            easing: exitConfig.easing,
          },
        );
        break;
      case "rotate":
        keyframes.push(
          {
            id: `kf-exit-rot-0`,
            time: exitStart,
            property: "rotation",
            value: baseTransform.rotation,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-rot-1`,
            time: duration,
            property: "rotation",
            value: baseTransform.rotation + 90,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-0`,
            time: exitStart,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-1`,
            time: exitStart,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-2`,
            time: duration,
            property: "scale.x",
            value: 0.5,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-3`,
            time: duration,
            property: "scale.y",
            value: 0.5,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-0`,
            time: exitStart,
            property: "opacity",
            value: baseTransform.opacity,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-1`,
            time: duration,
            property: "opacity",
            value: 0,
            easing: exitConfig.easing,
          },
        );
        break;
      case "blur":
        keyframes.push(
          {
            id: `kf-exit-blur-0`,
            time: exitStart,
            property: "blur",
            value: 0,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-blur-1`,
            time: duration,
            property: "blur",
            value: 30,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-0`,
            time: exitStart,
            property: "opacity",
            value: baseTransform.opacity,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-1`,
            time: duration,
            property: "opacity",
            value: 0,
            easing: exitConfig.easing,
          },
        );
        break;
      case "iris-circle":
      case "iris-rectangle":
      case "iris-diamond":
      case "iris-star":
        keyframes.push(
          {
            id: `kf-exit-scale-0`,
            time: exitStart,
            property: "scale.x",
            value: baseTransform.scale.x,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-1`,
            time: exitStart,
            property: "scale.y",
            value: baseTransform.scale.y,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-2`,
            time: duration,
            property: "scale.x",
            value: 0,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-scale-3`,
            time: duration,
            property: "scale.y",
            value: 0,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-0`,
            time: exitStart,
            property: "opacity",
            value: baseTransform.opacity,
            easing: exitConfig.easing,
          },
          {
            id: `kf-exit-opacity-1`,
            time: duration,
            property: "opacity",
            value: 0.5,
            easing: exitConfig.easing,
          },
        );
        break;
    }
  }

  return keyframes;
}

/** Read back by the shared reader, typed to the editor's easings. */
const detectCurrentTransitions = (clip: ClipLike) =>
  detectTransitions<EasingType>(clip);

export const ClipTransitionSection: React.FC<ClipTransitionSectionProps> = ({
  clipId,
}) => {
  const {
    project,
    updateClipKeyframes,
    updateTextClipKeyframes,
    updateGraphicClipKeyframes,
    getTextClip,
    getShapeClip,
    getSVGClip,
    getStickerClip,
  } = useProjectStore();
  const t = useTranslations("inspectorEffects.clipTransitionSection");
  const uid = useId();
  const presetLabel = (id: TransitionPreset) => {
    const fallback = PRESETS.find((p) => p.id === id)?.label ?? id;
    return t.has(`presets.${id}` as never) ? t(`presets.${id}` as never) : fallback;
  };
  const easingLabel = (id: EasingType, fallback: string) =>
    t.has(`easings.${id}` as never) ? t(`easings.${id}` as never) : fallback;
  const { settings } = project;

  const clip = useMemo(() => {
    const regularClip = project.timeline.tracks
      .flatMap((t) => t.clips)
      .find((c) => c.id === clipId);
    if (regularClip)
      return { type: "regular" as const, data: regularClip as ClipLike };

    const textClip = getTextClip(clipId);
    if (textClip) return { type: "text" as const, data: textClip as ClipLike };

    const shapeClip = getShapeClip(clipId);
    if (shapeClip)
      return { type: "shape" as const, data: shapeClip as ClipLike };

    const svgClip = getSVGClip(clipId);
    if (svgClip) return { type: "svg" as const, data: svgClip as ClipLike };

    const stickerClip = getStickerClip(clipId);
    if (stickerClip)
      return { type: "sticker" as const, data: stickerClip as ClipLike };

    return null;
  }, [
    project.timeline.tracks,
    clipId,
    getTextClip,
    getShapeClip,
    getSVGClip,
    getStickerClip,
    project.modifiedAt,
  ]);

  const detected = clip
    ? detectCurrentTransitions(clip.data)
    : {
        entry: {
          preset: "none" as TransitionPreset,
          duration: 0.5,
          easing: "ease-out" as EasingType,
        },
        exit: {
          preset: "none" as TransitionPreset,
          duration: 0.5,
          easing: "ease-in" as EasingType,
        },
      };

  const [entryPreset, setEntryPreset] = useState<TransitionPreset>(
    detected.entry.preset,
  );
  const [entryDuration, setEntryDuration] = useState(detected.entry.duration);
  const [entryEasing, setEntryEasing] = useState<EasingType>(
    detected.entry.easing,
  );

  const [exitPreset, setExitPreset] = useState<TransitionPreset>(
    detected.exit.preset,
  );
  const [exitDuration, setExitDuration] = useState(detected.exit.duration);
  const [exitEasing, setExitEasing] = useState<EasingType>(
    detected.exit.easing,
  );

  const applyTransitions = useCallback(() => {
    if (!clip) {
      return;
    }

    const existingKeyframes = (clip.data.keyframes || []).filter(
      (kf) => !kf.id.startsWith("kf-entry-") && !kf.id.startsWith("kf-exit-"),
    );

    const canvas = { width: settings.width, height: settings.height };
    // Only true media clips (video/image) store position in canvas pixels;
    // text/shape/svg/sticker use normalized 0..1 positions.
    const isPixelSpace = clip.type === "regular";
    const newKeyframes = generateKeyframes(
      clip.data,
      { preset: entryPreset, duration: entryDuration, easing: entryEasing },
      { preset: exitPreset, duration: exitDuration, easing: exitEasing },
      isPixelSpace,
      canvas,
    );

    const allKeyframes = [...existingKeyframes, ...newKeyframes];

    if (clip.type === "text") {
      updateTextClipKeyframes(clipId, allKeyframes);
    } else if (
      clip.type === "shape" ||
      clip.type === "svg" ||
      clip.type === "sticker"
    ) {
      updateGraphicClipKeyframes(clipId, allKeyframes);
    } else {
      updateClipKeyframes(clipId, allKeyframes);
    }

    const parts: string[] = [];
    if (entryPreset !== "none") {
      parts.push(t("toastEntry", { preset: presetLabel(entryPreset) }));
    }
    if (exitPreset !== "none") {
      parts.push(t("toastExit", { preset: presetLabel(exitPreset) }));
    }
    if (parts.length > 0) {
      toast.success(t("toastApplied"), parts.join(", "));
    } else {
      toast.info(t("toastCleared"));
    }
  }, [
    clip,
    clipId,
    entryPreset,
    entryDuration,
    entryEasing,
    exitPreset,
    exitDuration,
    exitEasing,
    updateClipKeyframes,
    updateTextClipKeyframes,
    settings,
    t,
  ]);

  if (!clip) return null;

  return (
    <div className="space-y-4">
      {/* Entry Transition */}
      <div className="space-y-2">
        <span className="text-10px font-medium text-text-secondary uppercase tracking-wider">
          {t("entryAnimation")}
        </span>
        <div className="grid grid-cols-3 gap-1">
          {PRESETS.map((preset) => (
            <button
              key={`entry-${preset.id}`}
              onClick={() => setEntryPreset(preset.id)}
              className={`flex items-center justify-center gap-1 py-1.5 px-2 rounded text-9px transition-all ${
                entryPreset === preset.id
                  ? "bg-primary text-primary-foreground font-medium"
                  : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary hover:border-text-muted"
              }`}
            >
              {preset.icon}
              <span>{presetLabel(preset.id)}</span>
            </button>
          ))}
        </div>
        {entryPreset !== "none" && (
          <div className="flex gap-2 mt-2">
            <div className="flex-1">
              <label htmlFor={`${uid}-entry-duration`} className="text-9px text-text-muted">{t("duration")}</label>
              <input
                id={`${uid}-entry-duration`}
                type="number"
                step="0.1"
                min="0.1"
                max={clip.data.duration / 2}
                value={entryDuration}
                onChange={(e) =>
                  setEntryDuration(parseFloat(e.target.value) || 0.5)
                }
                className="w-full px-2 py-1 text-10px bg-background-tertiary border border-border rounded"
              />
            </div>
            <div className="flex-1">
              <label htmlFor={`${uid}-entry-easing`} className="text-9px text-text-muted">{t("easing")}</label>
              <Select value={entryEasing} onValueChange={(v) => setEntryEasing(v as EasingType)}>
                <SelectTrigger id={`${uid}-entry-easing`} className="w-full bg-background-tertiary border-border text-text-primary text-10px h-7">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-background-secondary border-border">
                  {EASINGS.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {easingLabel(e.id, e.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        )}
      </div>

      {/* Exit Transition */}
      <div className="space-y-2">
        <span className="text-10px font-medium text-text-secondary uppercase tracking-wider">
          {t("exitAnimation")}
        </span>
        <div className="grid grid-cols-3 gap-1">
          {PRESETS.map((preset) => (
            <button
              key={`exit-${preset.id}`}
              onClick={() => setExitPreset(preset.id)}
              className={`flex items-center justify-center gap-1 py-1.5 px-2 rounded text-9px transition-all ${
                exitPreset === preset.id
                  ? "bg-primary text-primary-foreground font-medium"
                  : "bg-background-tertiary border border-border text-text-secondary hover:text-text-primary hover:border-text-muted"
              }`}
            >
              {preset.icon}
              <span>{presetLabel(preset.id)}</span>
            </button>
          ))}
        </div>
        {exitPreset !== "none" && (
          <div className="flex gap-2 mt-2">
            <div className="flex-1">
              <label htmlFor={`${uid}-exit-duration`} className="text-9px text-text-muted">{t("duration")}</label>
              <input
                id={`${uid}-exit-duration`}
                type="number"
                step="0.1"
                min="0.1"
                max={clip.data.duration / 2}
                value={exitDuration}
                onChange={(e) =>
                  setExitDuration(parseFloat(e.target.value) || 0.5)
                }
                className="w-full px-2 py-1 text-10px bg-background-tertiary border border-border rounded"
              />
            </div>
            <div className="flex-1">
              <label htmlFor={`${uid}-exit-easing`} className="text-9px text-text-muted">{t("easing")}</label>
              <Select value={exitEasing} onValueChange={(v) => setExitEasing(v as EasingType)}>
                <SelectTrigger id={`${uid}-exit-easing`} className="w-full bg-background-tertiary border-border text-text-primary text-10px h-7">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="bg-background-secondary border-border">
                  {EASINGS.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {easingLabel(e.id, e.label)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        )}
      </div>

      {/* Apply Button */}
      <button
        onClick={applyTransitions}
        className="w-full py-2 bg-primary hover:bg-primary-hover text-primary-foreground font-medium rounded-lg text-11px transition-all"
      >
        {t("apply")}
      </button>
    </div>
  );
};

export default ClipTransitionSection;
