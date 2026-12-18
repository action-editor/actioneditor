/**
 * export-chunk-key.ts — what a stretch of an export is made from, as a key.
 *
 * A fast export (copy-join-plan.ts) draws and encodes the timeline in chunks
 * of a few seconds and keeps each chunk's packets (export-chunk-store.ts). The
 * next export of the same project takes a chunk back instead of drawing it
 * again when nothing that goes into it has changed. This file decides
 * "nothing has changed": it writes down everything in the project that can
 * reach the chunk and hashes it.
 *
 * A wrong "unchanged" puts an old picture in a new file, so the rule is to
 * leave things IN unless they are known not to matter:
 *   - anything with a start and a length (clips, titles, captions, layers) is
 *     kept when it overlaps the chunk, with its times measured from the
 *     chunk's start, so an edit elsewhere on the timeline leaves the key alone
 *     and a chunk that only moved keeps its key;
 *   - settings keyed by a clip (masks, grades, speed ramps) are kept for the
 *     clips that were kept;
 *   - everything else in the project is kept whole, so a setting this file has
 *     never heard of changes every key rather than none.
 * Ids are replaced by their order of appearance, because reopening a project
 * hands out new ones.
 *
 * Pure: no DOM beyond `crypto.subtle`, which Node has too.
 */

import type { Project } from "../types/project";

export type ChunkKind = "picture" | "sound";

export interface ChunkWindow {
  /** Timeline seconds. */
  readonly start: number;
  readonly end: number;
}

/** Bumped when the way chunks are drawn or encoded changes. */
export const EXPORT_CHUNK_VERSION = 1;

/**
 * The build of the app that drew a chunk. The key covers the project, not the
 * code that draws it: a release that changes how a title or an effect looks
 * would otherwise keep handing back chunks drawn the old way. With the build
 * in the key every release starts clean, at the cost of drawing once more.
 * PUBLIC_ASSET_VERSION is the commit on Vercel and the build's time
 * elsewhere (vite.config.mts); the build writes it into the bundle as text.
 */
let buildId: string | null = null;
export function exportBuildId(): string {
  if (buildId !== null) return buildId;
  try {
    buildId = process.env.PUBLIC_ASSET_VERSION || "dev";
  } catch {
    // A bundle with no `process` (the browser tests').
    buildId = "dev";
  }
  return buildId;
}
/** For tests, and for a host that knows its build some other way. */
export function setExportBuildId(id: string | null): void {
  buildId = id;
}

const ROOT_SKIP = new Set(["id", "name", "createdAt", "modifiedAt", "mediaLibrary"]);
const TIMELINE_SKIP = new Set(["duration", "markers", "beatMarkers", "beatAnalysis"]);
const TRACK_SKIP = new Set(["name", "locked"]);
/** Clip and track fields that only the mix reads. */
const SOUND_ONLY = new Set(["volume", "fade", "audioEffects", "automation", "muted", "solo", "pan"]);
/** Clip fields that only the picture reads. */
const PICTURE_ONLY = new Set(["transform", "keyframes", "blendMode", "blendOpacity", "emphasisAnimation"]);
/** Project lists that never reach the mix. */
const SOUND_ROOT_KEEP = new Set(["timeline", "speed", "settings"]);

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Timed {
  start: number;
  end: number;
}

function timedRange(value: unknown): Timed | null {
  if (!isObject(value)) return null;
  const start = value.startTime;
  if (typeof start !== "number" || !Number.isFinite(start)) return null;
  if (typeof value.duration === "number" && Number.isFinite(value.duration)) {
    return { start, end: start + value.duration };
  }
  if (typeof value.endTime === "number" && Number.isFinite(value.endTime)) {
    return { start, end: value.endTime };
  }
  return null;
}

function round(value: number): number {
  return Math.round(value * 1e5) / 1e5;
}

function hashString(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

function hashBytes(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/** What identifies a media file's contents, without reading them. */
function mediaIdentity(item: Record<string, unknown>): string {
  const blob = item.blob as { size?: number; type?: string; lastModified?: number } | null | undefined;
  const metadata = isObject(item.metadata) ? item.metadata : {};
  const parts = [
    String(item.type ?? ""),
    blob ? `${blob.size ?? ""}:${blob.type ?? ""}:${blob.lastModified ?? ""}` : `url:${String(item.originalUrl ?? item.id ?? "")}`,
    `${metadata.width ?? ""}x${metadata.height ?? ""}:${metadata.duration ?? ""}`,
    item.alphaPacking ? JSON.stringify(item.alphaPacking) : "",
    Array.isArray(item.parts) ? `parts:${item.parts.length}` : "",
  ];
  return `media(${parts.join("|")})`;
}

const CLIP_REF = /clip[a-z]*ids?$/i;

/**
 * Everything in `project` that can reach the picture (or the mix) between
 * `window.start` and `window.end`, as one stable string. `pad` widens the
 * window for things that reach past their own edges (a transition, an
 * encoder's lead-in). `extra` is whatever else decides the bytes: the size,
 * the encoder's setup.
 */
export function chunkSignature(
  project: Project,
  window: ChunkWindow,
  kind: ChunkKind,
  extra: unknown = null,
  pad = 0,
): string {
  const from = window.start - pad;
  const to = window.end + pad;
  // A clip that starts where the chunk ends is not in it, whatever the rounding.
  const overlaps = (range: Timed) => range.start < to - 1e-6 && range.end > from + 1e-6;

  const media = new Map<string, string>();
  for (const item of project.mediaLibrary?.items ?? []) {
    media.set(item.id, mediaIdentity(item as unknown as Record<string, unknown>));
  }

  // First pass: which ids exist, and which of them are in the window.
  const all = new Set<string>();
  const kept = new Set<string>();
  const skippedTracks = new Set<string>();
  for (const track of project.timeline?.tracks ?? []) {
    const outOfKind =
      kind === "picture" ? track.type === "audio" : track.type !== "audio" && track.type !== "video";
    if (outOfKind) skippedTracks.add(track.id);
  }
  const collect = (value: unknown, inSkippedTrack: boolean): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry, inSkippedTrack);
      return;
    }
    if (!isObject(value)) return;
    const range = timedRange(value);
    if (range && typeof value.id === "string") {
      all.add(value.id);
      const onSkipped =
        inSkippedTrack || (typeof value.trackId === "string" && skippedTracks.has(value.trackId));
      if (!onSkipped && overlaps(range)) kept.add(value.id);
    }
    for (const key of Object.keys(value)) {
      if (key === "mediaLibrary") continue;
      const child = value[key];
      if (typeof child === "object" && child !== null) {
        collect(child, inSkippedTrack || (typeof value.id === "string" && skippedTracks.has(value.id)));
      }
    }
  };
  collect(project, false);

  const alias = new Map<string, string>();
  const aliasOf = (id: string): string => {
    let name = alias.get(id);
    if (!name) {
      name = `#${alias.size}`;
      alias.set(id, name);
    }
    return name;
  };
  // Ids of things with a time range; track ids join `all` but always stay.
  const timedIds = new Set<string>(all);
  for (const track of project.timeline?.tracks ?? []) all.add(track.id);

  const DROP = Symbol("drop");
  const write = (value: unknown, where: "root" | "timeline" | "track" | "clip" | "other"): Json | typeof DROP => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
      if (media.has(value)) return media.get(value) as string;
      if (all.has(value)) return kept.has(value) || !timedIds.has(value) ? aliasOf(value) : "#gone";
      return value.length > 4096 ? `text(${value.length}:${hashString(value)})` : value;
    }
    if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
    if (typeof value === "boolean") return value;
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") return null;
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      return `bytes(${bytes.byteLength}:${hashBytes(bytes)})`;
    }
    if (value instanceof ArrayBuffer) return `bytes(${value.byteLength}:${hashBytes(new Uint8Array(value))})`;
    if (typeof Blob !== "undefined" && value instanceof Blob) return `blob(${value.size}:${value.type})`;
    if (Array.isArray(value)) {
      const out: Json[] = [];
      for (const entry of value) {
        const written = write(entry, "other");
        if (written !== DROP) out.push(written);
      }
      return out;
    }
    if (!isObject(value)) return null;

    const range = timedRange(value);
    if (range) {
      if (typeof value.id === "string" ? !kept.has(value.id) : !overlaps(range)) return DROP;
      if (typeof value.trackId === "string" && skippedTracks.has(value.trackId)) return DROP;
    } else {
      // A setting that names clips goes with them.
      let named = 0;
      let live = 0;
      for (const key of Object.keys(value)) {
        if (!CLIP_REF.test(key)) continue;
        const refs = Array.isArray(value[key]) ? (value[key] as unknown[]) : [value[key]];
        for (const ref of refs) {
          if (typeof ref !== "string" || !timedIds.has(ref)) continue;
          named++;
          if (kept.has(ref)) live++;
        }
      }
      if (named > 0 && live === 0) return DROP;
    }

    const isTrack = where === "track";
    if (isTrack && typeof value.id === "string" && skippedTracks.has(value.id)) return DROP;
    const out: { [key: string]: Json } = {};
    const keys = Object.keys(value).sort();
    if (where === "root" && keys.includes("timeline")) {
      // The timeline first, so ids are numbered in timeline order.
      keys.splice(keys.indexOf("timeline"), 1);
      keys.unshift("timeline");
    }
    for (const key of keys) {
      if (where === "root" && (ROOT_SKIP.has(key) || (kind === "sound" && !SOUND_ROOT_KEEP.has(key)))) continue;
      if (where === "timeline" && TIMELINE_SKIP.has(key)) continue;
      if (where === "timeline" && kind === "sound" && key !== "tracks") continue;
      if (isTrack && TRACK_SKIP.has(key)) continue;
      if (isTrack && kind === "sound" && key === "transitions") continue;
      if ((isTrack || where === "clip") && (kind === "picture" ? SOUND_ONLY : PICTURE_ONLY).has(key)) continue;
      const child = value[key];
      // A map keyed by clip id keeps the entries of the clips that were kept.
      if (timedIds.has(key) && !kept.has(key)) continue;
      let written: Json | typeof DROP;
      if (range && key === "startTime") written = round((child as number) - window.start);
      else if (range && key === "endTime") written = round((child as number) - window.start);
      else if (where === "root" && key === "timeline") written = write(child, "timeline");
      else if (where === "timeline" && key === "tracks") {
        written = (Array.isArray(child) ? child : [])
          .map((track) => write(track, "track"))
          .filter((track): track is Json => track !== DROP);
      } else if (isTrack && key === "clips") {
        written = (Array.isArray(child) ? child : [])
          .map((clip) => write(clip, "clip"))
          .filter((clip): clip is Json => clip !== DROP);
      } else written = write(child, "other");
      if (written === DROP || written === null) continue;
      // An empty list says the same as no list.
      if (typeof written === "object" && (Array.isArray(written) ? written.length : Object.keys(written).length) === 0) {
        continue;
      }
      out[all.has(key) ? aliasOf(key) : key] = written;
    }
    return out;
  };
  const body = write(project, "root");
  const more = write(extra, "other");
  return stableStringify({
    v: EXPORT_CHUNK_VERSION,
    build: exportBuildId(),
    kind,
    length: round(window.end - window.start),
    extra: more === DROP ? null : more,
    project: body === DROP ? null : body,
  });
}

/** JSON with every object's keys in order, so equal values give equal text. */
function stableStringify(value: Json): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
}

/** SHA-256 of a signature, as hex: the chunk's file name. */
export async function chunkKey(signature: string): Promise<string> {
  const bytes = new TextEncoder().encode(signature);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
