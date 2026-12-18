/**
 * history-track.ts — The track an undo or redo puts a clip back on.
 *
 * A save writes no track that has no clips: a saved track is `{ clips }`, and its
 * id, name and switches ride on its clips (lib/editor/sideband/track-meta.ts). So after
 * deleting the only clip on a track, saving and reopening, the delete's step —
 * which comes back with the saved history (history-persistence.ts) — names a
 * track the project no longer has. Undo put the clip back on that missing track:
 * in the engine but on no row, left out of the next save, and the step gone from
 * the undo stack (a title on template 09a052b4, 2026-11-19).
 *
 * The save goes on leaving empty tracks out. Keeping a row because an undo step
 * names it would make the saved timeline depend on the history: the row would
 * come and go with the history's caps and with other sessions' saves, and it
 * would need a carrier of its own in the edit that renders and every reader of
 * an edit would have to skip. Instead a delete records the track it took the
 * clip from (id, kind, name, switches, where it stood), and undo puts the track
 * back from that when it is gone. A step saved before steps carried it gets the
 * track rebuilt from the clip's kind, under the same id, in the row a new track
 * of that kind is given.
 *
 * Kept apart from the store so it stays pure and directly testable.
 */

import { contentRowInsertIndex, type Track } from "@actioneditor/core";

/** A track as a history step records it, to put it back if it is gone. */
export interface HistoryTrack {
  id: string;
  type: Track["type"];
  name: string;
  /** Its row when the step was made; 0 is the front, the timeline's top row. */
  index: number;
  /** The row directly in front of it then, to find its place among the rows left. */
  prev?: string;
  /** The row directly behind it then. */
  next?: string;
  locked?: true;
  hidden?: true;
  muted?: true;
  solo?: true;
  volume?: number;
  pan?: number;
}

const TRACK_TYPES: ReadonlySet<string> = new Set<Track["type"]>([
  "video",
  "audio",
  "image",
  "text",
  "graphics",
  "captions",
  "presenter",
  "scene3d",
  "object3d",
  "background",
]);

/** The kind of track each kind of step's clip sits on, for a step that recorded none. */
const TRACK_TYPE_FOR_STEP: Readonly<Record<string, Track["type"]>> = {
  text: "text",
  shape: "graphics",
  svg: "graphics",
  sticker: "graphics",
  lottie: "graphics",
  subtitle: "captions",
};

/** As the action executor names a new track of each kind. */
const TRACK_NAMES: Readonly<Record<string, string>> = {
  video: "Video",
  audio: "Audio",
  image: "Image",
  text: "Text",
  graphics: "Graphics",
  captions: "Captions",
  presenter: "Presenter",
  scene3d: "3D Scene",
  object3d: "3D Object",
  background: "Background",
};

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * `{ track }` for the track with this id as a step records it, or nothing when
 * the project has no such track. Spread into the step a delete pushes.
 */
export function recordStepTrack(
  tracks: readonly Track[],
  trackId: string | undefined,
): { track?: HistoryTrack } {
  if (!trackId) return {};
  const index = tracks.findIndex((t) => t.id === trackId);
  if (index < 0) return {};
  const t = tracks[index];
  const track: HistoryTrack = { id: t.id, type: t.type, name: t.name, index };
  const prev = tracks[index - 1]?.id;
  const next = tracks[index + 1]?.id;
  if (prev) track.prev = prev;
  if (next) track.next = next;
  if (t.locked === true) track.locked = true;
  if (t.hidden === true) track.hidden = true;
  if (t.muted === true) track.muted = true;
  if (t.solo === true) track.solo = true;
  if (isFiniteNumber(t.volume) && t.volume !== 1) track.volume = t.volume;
  if (isFiniteNumber(t.pan) && t.pan !== 0) track.pan = t.pan;
  return { track };
}

/** A recorded track read back from saved history field by field; undefined when it is not one. */
export function readStepTrack(raw: unknown): HistoryTrack | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !r.id) return undefined;
  if (typeof r.type !== "string" || !TRACK_TYPES.has(r.type)) return undefined;
  if (!isFiniteNumber(r.index) || r.index < 0) return undefined;
  const track: HistoryTrack = {
    id: r.id,
    type: r.type as Track["type"],
    name: typeof r.name === "string" ? r.name : "",
    index: Math.floor(r.index),
  };
  if (typeof r.prev === "string" && r.prev) track.prev = r.prev;
  if (typeof r.next === "string" && r.next) track.next = r.next;
  if (r.locked === true) track.locked = true;
  if (r.hidden === true) track.hidden = true;
  if (r.muted === true) track.muted = true;
  if (r.solo === true) track.solo = true;
  if (isFiniteNumber(r.volume)) track.volume = r.volume;
  if (isFiniteNumber(r.pan)) track.pan = r.pan;
  return track;
}

/** What {@link tracksWithStepTrack} reads from a step. */
export interface StepTrackRef {
  type: string;
  trackId?: string;
  trackType?: string;
  clipData?: unknown;
  track?: unknown;
}

/** The track a step's clip goes back on, and the tracks with it there. */
export interface StepTrackPlacement {
  tracks: Track[];
  trackId: string;
  /** The track was gone and has been put back. */
  rebuilt: boolean;
}

/**
 * The tracks a step's clip goes back onto: as they are when its track is there,
 * otherwise with that track put back, as the step recorded it or, for a step
 * that recorded none, as a new track of the clip's kind under the same id. Null
 * when the step names no track, or none it can say the kind of.
 *
 * The track is the one the clip names (`clipData.trackId`), since that is where
 * the engine puts it back; then the step's own `trackId`.
 */
export function tracksWithStepTrack(
  tracks: readonly Track[],
  step: StepTrackRef,
): StepTrackPlacement | null {
  const clipTrack =
    step.clipData && typeof step.clipData === "object" && !Array.isArray(step.clipData)
      ? (step.clipData as { trackId?: unknown }).trackId
      : undefined;
  const id = (typeof clipTrack === "string" && clipTrack) || step.trackId || undefined;
  if (!id) return null;
  if (tracks.some((t) => t.id === id)) return { tracks: [...tracks], trackId: id, rebuilt: false };

  const read = readStepTrack(step.track);
  const recorded = read?.id === id ? read : undefined;
  const type =
    recorded?.type ??
    TRACK_TYPE_FOR_STEP[step.type] ??
    (step.trackType && TRACK_TYPES.has(step.trackType) ? (step.trackType as Track["type"]) : undefined);
  if (!type) return null;

  const track: Track = {
    id,
    type,
    name: recorded?.name || defaultTrackName(tracks, type),
    clips: [],
    transitions: [],
    locked: recorded?.locked === true,
    hidden: recorded?.hidden === true,
    muted: recorded?.muted === true,
    solo: recorded?.solo === true,
    ...(recorded?.volume !== undefined ? { volume: recorded.volume } : {}),
    ...(recorded?.pan !== undefined ? { pan: recorded.pan } : {}),
  };
  const at = rowFor(tracks, recorded, type);
  return { tracks: [...tracks.slice(0, at), track, ...tracks.slice(at)], trackId: id, rebuilt: true };
}

/**
 * Where a put-back track goes: next to a row that stood beside it, else at its
 * old row number, else (nothing recorded) where a new track of its kind goes.
 */
function rowFor(tracks: readonly Track[], recorded: HistoryTrack | undefined, type: string): number {
  if (!recorded) return contentRowInsertIndex(tracks, type) ?? tracks.length;
  const prev = recorded.prev ? tracks.findIndex((t) => t.id === recorded.prev) : -1;
  if (prev >= 0) return prev + 1;
  const next = recorded.next ? tracks.findIndex((t) => t.id === recorded.next) : -1;
  if (next >= 0) return next;
  return Math.min(recorded.index, tracks.length);
}

function defaultTrackName(tracks: readonly Track[], type: string): string {
  if (type === "background") return "Background";
  const count = tracks.filter((t) => t.type === type).length + 1;
  return `${TRACK_NAMES[type] ?? type} ${count}`;
}
