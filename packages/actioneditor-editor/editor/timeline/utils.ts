import { Film, Volume2, Image, Type, Shapes, Layers, Captions, User, Box, Boxes, Palette, Music, UserRound } from "lucide-react";
import type { Track } from "@actioneditor/core";
import {
  TRACK_TYPES,
  isTrackTypeId,
  trackTypeDef,
  type BuiltinTrackType,
  type TrackTypeId,
} from "@/packages/actioneditor-core/src/types/track-types";
import type {
  SnapPoint,
  SnapResult,
  SnapSettings,
  ClipStyle,
  TrackInfo,
} from "./types";

export const calculateSnap = (
  rawTime: number,
  clipId: string,
  tracks: Track[],
  playheadPosition: number,
  snapSettings: SnapSettings,
  pixelsPerSecond: number,
  clipDuration?: number,
): SnapResult => {
  if (!snapSettings.enabled) {
    return { time: rawTime, snapped: false };
  }

  const thresholdSeconds = snapSettings.snapThreshold / pixelsPerSecond;
  const snapPoints: SnapPoint[] = [];

  if (snapSettings.snapToClips) {
    for (const track of tracks) {
      for (const clip of track.clips) {
        if (clip.id === clipId) continue;
        snapPoints.push({ time: clip.startTime, type: "clip-start" });
        snapPoints.push({
          time: clip.startTime + clip.duration,
          type: "clip-end",
        });
      }
    }
  }

  if (snapSettings.snapToPlayhead) {
    snapPoints.push({ time: playheadPosition, type: "playhead" });
  }

  if (snapSettings.snapToGrid) {
    const nearestGrid =
      Math.round(rawTime / snapSettings.gridSize) * snapSettings.gridSize;
    snapPoints.push({ time: nearestGrid, type: "grid" });
    if (clipDuration) {
      const endTime = rawTime + clipDuration;
      const nearestEndGrid =
        Math.round(endTime / snapSettings.gridSize) * snapSettings.gridSize;
      snapPoints.push({ time: nearestEndGrid, type: "grid" });
    }
  }

  const priorityOrder: Record<string, number> = {
    "clip-start": 0,
    "clip-end": 0,
    "playhead": 1,
    "grid": 2,
  };

  let closestPoint: SnapPoint | undefined;
  let closestDistance = Infinity;
  let closestPriority = Infinity;
  let snapFromEnd = false;

  for (const point of snapPoints) {
    const pointPriority = priorityOrder[point.type] ?? 2;

    const startDistance = Math.abs(point.time - rawTime);
    if (startDistance < thresholdSeconds) {
      const isBetter =
        pointPriority < closestPriority ||
        (pointPriority === closestPriority && startDistance < closestDistance);
      if (isBetter) {
        closestDistance = startDistance;
        closestPriority = pointPriority;
        closestPoint = point;
        snapFromEnd = false;
      }
    }

    if (clipDuration) {
      const clipEndTime = rawTime + clipDuration;
      const endDistance = Math.abs(point.time - clipEndTime);
      if (endDistance < thresholdSeconds) {
        const isBetter =
          pointPriority < closestPriority ||
          (pointPriority === closestPriority && endDistance < closestDistance);
        if (isBetter) {
          closestDistance = endDistance;
          closestPriority = pointPriority;
          closestPoint = point;
          snapFromEnd = true;
        }
      }
    }
  }

  if (closestPoint) {
    const snappedTime = snapFromEnd
      ? closestPoint.time - (clipDuration ?? 0)
      : closestPoint.time;
    return {
      time: Math.max(0, snappedTime),
      snapped: true,
      snapPoint: { ...closestPoint, time: closestPoint.time },
    };
  }

  return { time: rawTime, snapped: false };
};

export const generateWaveformPath = (
  waveformData: Float32Array | number[],
  width: number,
): string => {
  if (!waveformData || waveformData.length === 0) {
    return "M0,20 L100,20";
  }

  const samples = Array.from(waveformData);
  const step = Math.max(1, Math.floor(samples.length / width));
  const points: string[] = [];

  for (let i = 0; i < width; i++) {
    const sampleIndex = Math.min(i * step, samples.length - 1);
    const value = Math.abs(samples[sampleIndex] || 0);
    const y = 20 - value * 18;
    points.push(`${i === 0 ? "M" : "L"}${i},${y}`);
  }

  return points.join(" ");
};

export const formatTimecode = (
  timeInSeconds: number,
  frameRate: number = 30,
): string => {
  if (!isFinite(timeInSeconds) || isNaN(timeInSeconds) || timeInSeconds < 0) {
    return "00:00:00:00";
  }
  const hours = Math.floor(timeInSeconds / 3600);
  const minutes = Math.floor((timeInSeconds % 3600) / 60);
  const seconds = Math.floor(timeInSeconds % 60);
  const frames = Math.floor((timeInSeconds % 1) * frameRate);
  return `${hours.toString().padStart(2, "0")}:${minutes
    .toString()
    .padStart(2, "0")}:${seconds.toString().padStart(2, "0")}:${frames
    .toString()
    .padStart(2, "0")}`;
};

/**
 * A time measured backwards from the end of the composition: `-00:05:00`.
 *
 * The tail of a bulk-generate template is authored relative to the end, because
 * the end is the only fixed point when the middle footage arrives with a merge
 * row. `formatTimecode` cannot express this — it early-returns `00:00:00:00` for
 * anything negative — so the from-end side of the ruler needs its own formatter
 * rather than a minus sign glued on in CSS.
 */
export const formatFromEndTimecode = (
  secondsBeforeEnd: number,
  frameRate: number = 30,
): string => {
  const value = Math.abs(secondsBeforeEnd);
  if (!isFinite(value) || isNaN(value)) return "00:00:00";
  // The end itself is `00:00`, not `-00:00`.
  const sign = value < 1 / (frameRate * 2) ? "" : "-";
  return `${sign}${formatTimecode(value, frameRate).slice(3)}`;
};

/** How one track type looks in the editor. The facts are in TRACK_TYPES (core). */
export interface TrackTypeUi {
  /** The lane header's short label: "V" gives V1, V2…; a singleton has no number. */
  labelPrefix: string;
  /** The lane header's icon and colours. */
  icon: React.ElementType;
  color: string;
  textColor: string;
  bgLight: string;
  /** A media clip's block on the lane. Titles and graphics draw their own. */
  clipStyle: ClipStyle;
  /** Its item in the Add Track menu; items of one `group` sit between separators. */
  menu: { icon: React.ElementType; iconClass: string; group: number };
}

const UNKNOWN_CLIP_STYLE: ClipStyle = {
  bg: "bg-gray-8/10",
  border: "border-gray-8/30",
  text: "text-text-secondary",
  selectedText: "text-text-primary",
};

/** A row whose type this build does not know (a newer template, a plugin's). */
const UNKNOWN_TRACK_UI = {
  labelPrefix: "?",
  icon: Layers,
  color: "bg-gray-8",
  textColor: "text-gray-11",
  bgLight: "bg-gray-8/20",
};

/**
 * Keyed by every TrackTypeId: a type added to TRACK_TYPES does not compile
 * until it is given a label, an icon, colours and a menu item here.
 */
export const TRACK_TYPE_UI: Record<TrackTypeId, TrackTypeUi> = {
  video: {
    labelPrefix: "V",
    icon: Film,
    color: "bg-primary",
    textColor: "text-primary",
    bgLight: "bg-primary/20",
    clipStyle: {
      bg: "bg-primary/10",
      border: "border-primary/30",
      text: "text-gray-12",
      selectedText: "text-gray-12",
    },
    menu: { icon: Film, iconClass: "text-green-11", group: 0 },
  },
  audio: {
    labelPrefix: "A",
    icon: Volume2,
    color: "bg-accent-9",
    textColor: "text-accent-11",
    bgLight: "bg-accent-9/20",
    clipStyle: {
      bg: "bg-accent-9/10",
      border: "border-accent-8/30",
      text: "text-text-secondary",
      selectedText: "text-accent-11",
    },
    menu: { icon: Music, iconClass: "text-accent-11", group: 0 },
  },
  image: {
    labelPrefix: "I",
    icon: Image,
    color: "bg-purple-9",
    textColor: "text-purple-11",
    bgLight: "bg-purple-9/20",
    clipStyle: {
      bg: "bg-purple-9/10",
      border: "border-purple-8/30",
      text: "text-purple-12 dark:text-purple-11",
      selectedText: "text-purple-12 dark:text-purple-11",
    },
    menu: { icon: Image, iconClass: "text-purple-11", group: 1 },
  },
  text: {
    labelPrefix: "T",
    icon: Type,
    color: "bg-amber-9",
    textColor: "text-amber-11",
    bgLight: "bg-amber-9/20",
    clipStyle: UNKNOWN_CLIP_STYLE,
    menu: { icon: Type, iconClass: "text-yellow-11", group: 1 },
  },
  graphics: {
    labelPrefix: "G",
    icon: Shapes,
    color: "bg-green-9",
    textColor: "text-green-11",
    bgLight: "bg-green-9/20",
    clipStyle: UNKNOWN_CLIP_STYLE,
    menu: { icon: Shapes, iconClass: "text-pink-11", group: 1 },
  },
  captions: {
    labelPrefix: "CC",
    icon: Captions,
    color: "bg-amber-9",
    textColor: "text-amber-11",
    bgLight: "bg-amber-9/20",
    clipStyle: {
      bg: "bg-amber-9/10",
      border: "border-amber-8/30",
      text: "text-amber-12 dark:text-amber-11",
      selectedText: "text-amber-12 dark:text-amber-11",
    },
    menu: { icon: Captions, iconClass: "text-amber-11", group: 2 },
  },
  presenter: {
    labelPrefix: "P",
    icon: User,
    color: "bg-fuchsia-9",
    textColor: "text-fuchsia-11",
    bgLight: "bg-fuchsia-9/20",
    clipStyle: {
      bg: "bg-fuchsia-9/10",
      border: "border-fuchsia-8/30",
      text: "text-fuchsia-12 dark:text-fuchsia-11",
      selectedText: "text-fuchsia-12 dark:text-fuchsia-11",
    },
    menu: { icon: UserRound, iconClass: "text-cyan-11", group: 2 },
  },
  scene3d: {
    labelPrefix: "3D",
    icon: Box,
    color: "bg-cyan-9",
    textColor: "text-cyan-11",
    bgLight: "bg-cyan-9/20",
    clipStyle: {
      bg: "bg-cyan-9/10",
      border: "border-cyan-8/30",
      text: "text-cyan-12 dark:text-cyan-11",
      selectedText: "text-cyan-12 dark:text-cyan-11",
    },
    menu: { icon: Box, iconClass: "text-cyan-11", group: 3 },
  },
  object3d: {
    labelPrefix: "O",
    icon: Boxes,
    color: "bg-teal-9",
    textColor: "text-teal-11",
    bgLight: "bg-teal-9/20",
    clipStyle: {
      bg: "bg-teal-9/10",
      border: "border-teal-8/30",
      text: "text-teal-12 dark:text-teal-11",
      selectedText: "text-teal-12 dark:text-teal-11",
    },
    menu: { icon: Boxes, iconClass: "text-teal-11", group: 3 },
  },
  background: {
    labelPrefix: "BG",
    icon: Palette,
    color: "bg-indigo-9",
    textColor: "text-indigo-11",
    bgLight: "bg-indigo-9/20",
    clipStyle: {
      bg: "bg-indigo-9/10",
      border: "border-indigo-8/30",
      text: "text-indigo-12 dark:text-indigo-11",
      selectedText: "text-indigo-12 dark:text-indigo-11",
    },
    menu: { icon: Palette, iconClass: "text-indigo-11", group: 4 },
  },
};

/**
 * The Add Track menu: the track types in table order, split where the menu
 * group changes (a separator is drawn between two groups).
 */
export const ADD_TRACK_MENU: ReadonlyArray<ReadonlyArray<BuiltinTrackType>> = (() => {
  const groups: BuiltinTrackType[][] = [];
  let last: number | undefined;
  for (const def of TRACK_TYPES) {
    const group = TRACK_TYPE_UI[def.id].menu.group;
    if (group !== last) groups.push([]);
    groups[groups.length - 1].push(def);
    last = group;
  }
  return groups;
})();

export const getTrackInfo = (track: Track, index: number): TrackInfo => {
  const def = trackTypeDef(track.type as string);
  const ui = def ? TRACK_TYPE_UI[def.id] : UNKNOWN_TRACK_UI;
  return {
    // One per project is not numbered: "BG", not "BG1".
    label: def?.singleton ? ui.labelPrefix : `${ui.labelPrefix}${index + 1}`,
    icon: ui.icon,
    color: ui.color,
    textColor: ui.textColor,
    bgLight: ui.bgLight,
  };
};

export const getClipStyle = (trackType: string): ClipStyle => {
  return { ...(isTrackTypeId(trackType) ? TRACK_TYPE_UI[trackType].clipStyle : UNKNOWN_CLIP_STYLE) };
};
