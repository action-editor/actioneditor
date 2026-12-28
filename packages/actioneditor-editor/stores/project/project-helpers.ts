import { v4 as uuidv4 } from "uuid";
import type { Project, ProjectSettings, Timeline } from "@actioneditor/core";
import { generateProjectName } from "../../utils/project-names";

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  width: 1920,
  height: 1080,
  frameRate: 30,
  sampleRate: 48000,
  channels: 2,
};

export function createDefaultTimeline(): Timeline {
  return {
    tracks: [],
    subtitles: [],
    duration: 0,
    markers: [],
  };
}

export function createEmptyProject(
  name?: string,
  settings?: Partial<ProjectSettings>,
): Project {
  const now = Date.now();
  const projectName = name || generateProjectName();
  return {
    id: uuidv4(),
    name: projectName,
    createdAt: now,
    modifiedAt: now,
    settings: { ...DEFAULT_PROJECT_SETTINGS, ...settings },
    mediaLibrary: { items: [] },
    timeline: createDefaultTimeline(),
  };
}

export function calculateTimelineDuration(project: Project): number {
  let maxEnd = 0;
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) {
      const clipEnd = clip.startTime + clip.duration;
      if (clipEnd > maxEnd) {
        maxEnd = clipEnd;
      }
    }
  }
  return maxEnd;
}

/**
 * A background layer is stretched to whatever the video turns out to be, so it
 * cannot also be part of what decides that length — measuring it would pin the
 * content to the last length it happened to have.
 *
 * Decorative full-canvas clips authored against the 1h sentinel are skipped for
 * the same reason: they cover the composition rather than extend it.
 */
export const BACKGROUND_SENTINEL_SEC = 3600;

/** Shortest a background may be, so an empty timeline still shows the colour. */
export const MIN_BACKGROUND_DURATION_SEC = 5;

/**
 * How long the real content runs, ignoring background tracks.
 *
 * `extraContentEnd` carries the furthest end of clips the engines own (text,
 * shapes, SVG), which live outside `track.clips` and would otherwise be
 * invisible here.
 */
export function calculateContentDuration(
  project: Project,
  extraContentEnd = 0,
): number {
  let maxEnd = extraContentEnd;
  for (const track of project.timeline.tracks) {
    if (track.type === "background") continue;
    for (const clip of track.clips) {
      if (clip.duration >= BACKGROUND_SENTINEL_SEC) continue;
      const clipEnd = clip.startTime + clip.duration;
      if (clipEnd > maxEnd) {
        maxEnd = clipEnd;
      }
    }
  }
  for (const subtitle of project.timeline.subtitles ?? []) {
    if (subtitle.endTime > maxEnd) {
      maxEnd = subtitle.endTime;
    }
  }
  return maxEnd;
}

/**
 * Hold every background clip at 0 for the content length.
 *
 * Returns the same project reference when nothing needs to move, so callers can
 * use identity to decide whether to write to the store — this runs after every
 * timeline mutation and most of them do not touch the background.
 */
export function syncBackgroundTrackLength(
  project: Project,
  extraContentEnd = 0,
): Project {
  const hasBackground = project.timeline.tracks.some(
    (track) => track.type === "background" && track.clips.length > 0,
  );
  if (!hasBackground) return project;

  const duration = Math.max(
    calculateContentDuration(project, extraContentEnd),
    MIN_BACKGROUND_DURATION_SEC,
  );

  let changed = false;
  const tracks = project.timeline.tracks.map((track) => {
    if (track.type !== "background" || track.clips.length === 0) return track;
    let trackChanged = false;
    const clips = track.clips.map((clip) => {
      if (clip.startTime === 0 && clip.duration === duration) return clip;
      trackChanged = true;
      return {
        ...clip,
        startTime: 0,
        duration,
        inPoint: 0,
        outPoint: duration,
      };
    });
    if (!trackChanged) return track;
    changed = true;
    return { ...track, clips };
  });

  if (!changed) return project;

  return {
    ...project,
    timeline: {
      ...project.timeline,
      tracks,
      duration: Math.max(project.timeline.duration ?? 0, duration),
    },
  };
}

/** The background and the timeline's own length as long as the content, also where that got shorter. */
export function fitLengthToContent(project: Project, extraContentEnd = 0): Project {
  const synced = syncBackgroundTrackLength(project, extraContentEnd);
  const { timeline } = synced;
  const hasBackground = timeline.tracks.some((t) => t.type === "background" && t.clips.length > 0);
  const duration = Math.max(
    calculateContentDuration(synced, extraContentEnd),
    hasBackground ? MIN_BACKGROUND_DURATION_SEC : 0,
  );
  return duration === timeline.duration ? synced : { ...synced, timeline: { ...timeline, duration } };
}
