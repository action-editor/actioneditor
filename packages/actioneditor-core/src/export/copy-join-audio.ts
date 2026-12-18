/**
 * copy-join-audio.ts — which parts of a timeline's sound can be copied.
 *
 * The picture side of a fast export copies compressed video (copy-join-plan.ts).
 * This is the same idea for sound. Mixing an hour of audio means decoding every
 * source, running the mixer and encoding the result, and it is the slowest part
 * left once the picture is copied. Where the mix IS one video's own sound track
 * (nothing else playing, volume at 100%, no fade, no effect), the source's
 * compressed audio packets say exactly the same thing and can be moved across.
 *
 * The output's audio track is one even row of packets, 1024 samples each for
 * AAC. Packet k holds the sound from `k * 1024 - lead` samples on the timeline,
 * where `lead` is the encoder's lead-in (audio-encoder-delay.ts) that the edit
 * list trims off the front (mp4-audio-edit-list.ts). The row is cut into runs:
 *   - "copy": packets taken from a source file. A source's own packets rarely
 *     start exactly on the row's grid, so a run is slid to the nearest slot:
 *     at most half a packet, about 11 ms at 48 kHz, and never adding up,
 *     because every run is placed against the timeline on its own;
 *   - "mix":  everything else, rendered and encoded as before, a few packets
 *     early so the encoder is settled by the first packet that is kept. A mix
 *     run is rendered slid by the same amount as the copy run beside it, so
 *     a sound that carries on from one into the other does so without a
 *     jump; between two copy runs slid differently it crosses from one
 *     amount to the other over one packet's length.
 *
 * Pure: no DOM, no mediabunny.
 */

import type { Project } from "../types/project";
import type { Clip, Track } from "../types/timeline";

/** What a source's sound track is made of, as far as copying cares. */
export interface CopyAudioFormat {
  readonly mediaId: string;
  readonly codec: string;
  /** WebCodecs codec string, e.g. "mp4a.40.2". */
  readonly codecString: string;
  readonly sampleRate: number;
  readonly channels: number;
  /** Samples in every packet. */
  readonly frameSamples: number;
  /** Presentation time of the first packet, seconds (can be below zero). */
  readonly firstTimestamp: number;
  /** Time at which the last packet ends. */
  readonly endTimestamp: number;
  /** Bits per second, when the file says. */
  readonly bitrate: number | null;
}

export interface AudioCopyRange {
  /** Timeline seconds over which the mix is this clip's sound and nothing else. */
  readonly start: number;
  readonly end: number;
  readonly mediaId: string;
  readonly clipId: string;
  /** Add to a source time to get its timeline time. */
  readonly shift: number;
}

export interface AudioCopyPlan {
  readonly ok: true;
  readonly ranges: AudioCopyRange[];
  readonly sampleRate: number;
  readonly channels: number;
  readonly frameSamples: number;
  readonly codecString: string;
  readonly copySeconds: number;
  /** Bits per second for the mixed runs, level with the copied sound. */
  readonly bitrate: number | null;
}

export interface AudioCopyRefusal {
  readonly ok: false;
  readonly reason: string;
}

export interface AudioCopyOptions {
  readonly duration: number;
  /** Speed and direction of a clip as the mixer will play it. */
  readonly speedOf?: (clip: Clip) => { speed: number; reversed: boolean; variable: boolean };
  /** Shortest stretch worth copying. */
  readonly minCopySeconds?: number;
  /** When set, the sound must already be at this rate and channel count. */
  readonly sampleRate?: number;
  readonly channels?: number;
}

interface Interval {
  start: number;
  end: number;
}

function subtract(base: Interval[], cut: Interval): Interval[] {
  const out: Interval[] = [];
  for (const piece of base) {
    if (cut.end <= piece.start || cut.start >= piece.end) {
      out.push(piece);
      continue;
    }
    if (cut.start > piece.start) out.push({ start: piece.start, end: cut.start });
    if (cut.end < piece.end) out.push({ start: cut.end, end: piece.end });
  }
  return out;
}

function near(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-3;
}

function trackIsPlain(track: Track): boolean {
  const volume = typeof track.volume === "number" && Number.isFinite(track.volume) ? track.volume : 1;
  const pan = typeof track.pan === "number" && Number.isFinite(track.pan) ? track.pan : 0;
  return near(volume, 1) && near(pan, 0);
}

/** Whether the mixer passes this clip's sound through untouched. */
function clipIsPlain(clip: Clip, options: AudioCopyOptions): boolean {
  const speed = options.speedOf?.(clip) ?? {
    speed: clip.speed ?? 1,
    reversed: clip.reversed === true,
    variable: false,
  };
  if (!near(speed.speed, 1) || speed.reversed || speed.variable) return false;
  if (!near(clip.volume ?? 1, 1)) return false;
  if (clip.audioEffects?.length) return false;
  if (clip.fade && ((clip.fade.fadeIn ?? 0) > 0 || (clip.fade.fadeOut ?? 0) > 0)) return false;
  if (clip.automation?.volume?.length || clip.automation?.pan?.length) return false;
  const pan = clip.effects?.find((e) => e.type === "pan")?.params?.value;
  if (typeof pan === "number" && !near(pan, 0)) return false;
  return true;
}

/**
 * Plan which stretches of the mix can be copied from source packets, or say
 * why none can. `formats` has one entry per video whose sound could be read.
 */
export function planAudioCopy(
  project: Project,
  formats: ReadonlyMap<string, CopyAudioFormat>,
  options: AudioCopyOptions,
): AudioCopyPlan | AudioCopyRefusal {
  const refuse = (reason: string): AudioCopyRefusal => ({ ok: false, reason });
  const duration = options.duration;
  if (!(duration > 0)) return refuse("The timeline is empty.");
  const minCopy = options.minCopySeconds ?? 3;
  const wantChannels = options.channels ?? project.settings.channels ?? 2;

  const sounding = project.timeline.tracks.filter((t) => t.type === "audio" || t.type === "video");
  // Solo changes which tracks are heard stretch by stretch; leave that to the mixer.
  if (sounding.some((t) => t.solo)) return refuse("A track is soloed.");

  const candidates: AudioCopyRange[] = [];
  for (const track of sounding) {
    if (track.muted || !trackIsPlain(track)) continue;
    for (const clip of track.clips) {
      const format = formats.get(clip.mediaId);
      if (!format) continue;
      if (format.channels !== wantChannels) continue;
      if (options.sampleRate && format.sampleRate !== options.sampleRate) continue;
      if (!clipIsPlain(clip, options)) continue;
      const shift = clip.startTime - clip.inPoint;
      let ranges: Interval[] = [
        {
          start: Math.max(0, clip.startTime, format.firstTimestamp + shift),
          end: Math.min(duration, clip.startTime + clip.duration, format.endTimestamp + shift),
        },
      ];
      // Anything else that can make a sound takes the stretch it covers.
      for (const other of sounding) {
        if (other.muted) continue;
        for (const blocker of other.clips) {
          if (blocker.id === clip.id) continue;
          const item = project.mediaLibrary.items.find((m) => m.id === blocker.mediaId);
          if (item && item.type !== "video" && item.type !== "audio") continue;
          ranges = subtract(ranges, { start: blocker.startTime, end: blocker.startTime + blocker.duration });
        }
      }
      for (const range of ranges) {
        if (range.end - range.start < minCopy) continue;
        candidates.push({ start: range.start, end: range.end, mediaId: clip.mediaId, clipId: clip.id, shift });
      }
    }
  }
  if (candidates.length === 0) {
    return refuse("No video's own sound plays alone and unchanged for long enough to copy.");
  }

  // One audio track holds one format: take the one that covers the most time.
  const groups = new Map<string, { seconds: number; members: AudioCopyRange[]; format: CopyAudioFormat }>();
  for (const candidate of candidates) {
    const format = formats.get(candidate.mediaId) as CopyAudioFormat;
    const key = `${format.codecString}|${format.sampleRate}|${format.channels}|${format.frameSamples}`;
    const group = groups.get(key) ?? { seconds: 0, members: [], format };
    group.seconds += candidate.end - candidate.start;
    group.members.push(candidate);
    groups.set(key, group);
  }
  const best = [...groups.values()].sort((a, b) => b.seconds - a.seconds)[0];
  const ranges = best.members.sort((a, b) => a.start - b.start);
  const bitrates = ranges
    .map((r) => formats.get(r.mediaId)?.bitrate ?? null)
    .filter((b): b is number => b !== null && b > 0);
  return {
    ok: true,
    ranges,
    sampleRate: best.format.sampleRate,
    channels: best.format.channels,
    frameSamples: best.format.frameSamples,
    codecString: best.format.codecString,
    copySeconds: best.seconds,
    bitrate: bitrates.length ? Math.max(...bitrates) : null,
  };
}

export interface AudioCopyRun {
  readonly kind: "copy";
  /** First and one-past-last packet slot in the output row. */
  readonly from: number;
  readonly to: number;
  readonly mediaId: string;
  /** Source time of the packet that goes in slot `from`. */
  readonly sourceStart: number;
  /**
   * How far the run is slid, seconds: the sound heard at timeline time t is
   * the sound that belongs at t + offset. Within half a packet either way.
   */
  readonly offset: number;
}

export interface AudioMixRun {
  readonly kind: "mix";
  readonly from: number;
  readonly to: number;
  /**
   * The slide of the copy runs before and after, which the mix takes on so
   * the join is seamless: `before` up to slot `at`, `after` from there.
   */
  readonly slide?: { readonly before: number; readonly after: number; readonly at: number };
}

export type AudioRun = AudioCopyRun | AudioMixRun;

export interface AudioGrid {
  readonly sampleRate: number;
  readonly frameSamples: number;
  /** The encoder's lead-in, samples. */
  readonly lead: number;
}

/** Timeline second at which the sound in slot `slot` starts. */
export function slotTime(grid: AudioGrid, slot: number): number {
  return (slot * grid.frameSamples - grid.lead) / grid.sampleRate;
}

/** Packets in the whole row for a timeline of `duration` seconds. */
export function slotCount(grid: AudioGrid, duration: number): number {
  return Math.max(1, Math.ceil((duration * grid.sampleRate + grid.lead) / grid.frameSamples));
}

/** Slots between a range's edge and the join inside it. */
export const JOIN_MARGIN = 5;

/**
 * Lay a plan's ranges onto the packet row: copy runs where a range covers
 * whole slots with a little to spare, mix runs everywhere else.
 */
export function layOutAudioRuns(
  plan: AudioCopyPlan,
  grid: AudioGrid,
  duration: number,
  /** Time of each source's first sound packet; the rest follow at even steps. */
  firstPacketAt: (mediaId: string) => number,
  minCopySeconds = 2,
): AudioRun[] {
  const frame = grid.frameSamples / grid.sampleRate;
  const total = slotCount(grid, duration);
  const copies: AudioCopyRun[] = [];
  for (const range of plan.ranges) {
    // A range ends where another sound starts or stops, and an encoder
    // changes the shape of its packets for a few of them around a sudden
    // change. A copied packet and a mixed one only fit together when both
    // have the ordinary shape, so the joins stand JOIN_MARGIN slots clear of
    // the range's edges (about a tenth of a second).
    const from = Math.ceil((range.start * grid.sampleRate + grid.lead) / grid.frameSamples - 1e-9) + JOIN_MARGIN;
    const to = Math.min(
      total,
      Math.floor((range.end * grid.sampleRate + grid.lead) / grid.frameSamples + 1e-9) - JOIN_MARGIN,
    );
    if (to - from < minCopySeconds / frame) continue;
    // The source packet nearest to where slot `from` wants to start.
    const wanted = slotTime(grid, from) - range.shift;
    const first = firstPacketAt(range.mediaId);
    const sourceStart = first + Math.round((wanted - first) / frame) * frame;
    copies.push({
      kind: "copy",
      from,
      to,
      mediaId: range.mediaId,
      sourceStart,
      // To the nanosecond, so two runs slid alike compare as equal.
      offset: Math.round((sourceStart - wanted) * 1e9) / 1e9 || 0,
    });
  }
  return rowFromCopies(copies, total);
}

/** The whole row for a set of copy runs: mix runs fill everything between them. */
export function rowFromCopies(copies: readonly AudioCopyRun[], total: number): AudioRun[] {
  const ordered = [...copies].sort((a, b) => a.from - b.from);
  const kept: AudioCopyRun[] = [];
  for (const copy of ordered) {
    if (copy.to <= copy.from) continue;
    if (kept.length && copy.from < kept[kept.length - 1].to) continue;
    kept.push(copy);
  }
  const runs: AudioRun[] = [];
  let cursor = 0;
  const mix = (from: number, to: number, before: AudioCopyRun | undefined, after: AudioCopyRun | undefined) => {
    const slide =
      before || after
        ? {
            before: (before ?? after)!.offset,
            after: (after ?? before)!.offset,
            at: Math.round((from + to) / 2),
          }
        : undefined;
    runs.push({ kind: "mix", from, to, slide });
  };
  for (const [i, copy] of kept.entries()) {
    if (copy.from > cursor) mix(cursor, copy.from, kept[i - 1], copy);
    runs.push(copy);
    cursor = copy.to;
  }
  if (cursor < total) mix(cursor, total, kept[kept.length - 1], undefined);
  return runs;
}

/** How far a join may be moved into its copy run to find a quiet packet: about a second. */
export const JOIN_SEARCH_SLOTS = 47;

/**
 * Move a copy run's two joins onto quiet packets.
 *
 * The packet where copied and mixed sound meet is the one place the two do
 * not fit exactly when the source's encoder and the browser's shape their
 * packets differently (most pairs do): for that one packet, about 21 ms, the
 * sound is off by up to a tenth of its level. Nothing can be heard of that
 * where there is nothing to hear, so each join moves, by up to a second into
 * the copied stretch, to the quietest packet there: a pause between words.
 *
 * `energy(slot)` is the loudness of the sound in that slot of the row.
 */
export function settleCopyRun(
  run: AudioCopyRun,
  grid: AudioGrid,
  energy: (slot: number) => number,
  searchSlots = JOIN_SEARCH_SLOTS,
): AudioCopyRun {
  const reach = Math.min(searchSlots, Math.floor((run.to - run.from) / 4));
  if (reach < 1) return run;
  let from = run.from;
  let to = run.to;
  // Mixed into copied: the packet that does not fit is the first copied one.
  for (let slot = run.from; slot <= run.from + reach; slot++) {
    if (energy(slot) < energy(from)) from = slot;
  }
  // Copied into mixed: it is the first mixed one, slot `to`.
  for (let slot = run.to; slot >= run.to - reach; slot--) {
    if (energy(slot) < energy(to)) to = slot;
  }
  if (from === run.from && to === run.to) return run;
  const frame = grid.frameSamples / grid.sampleRate;
  return { ...run, from, to, sourceStart: run.sourceStart + (from - run.from) * frame };
}

/**
 * How far the mix is slid at a sample of the row (seconds, as
 * `AudioCopyRun.offset`), and how much of the "after" amount is in it: 0 before
 * the crossing, 1 after, in between over one packet's length around `at`.
 */
export function slideAt(run: AudioMixRun, grid: AudioGrid, sample: number): { before: number; after: number; mix: number } {
  if (!run.slide) return { before: 0, after: 0, mix: 0 };
  const { before, after, at } = run.slide;
  if (before === after) return { before, after, mix: 0 };
  const start = at * grid.frameSamples - grid.frameSamples / 2;
  const mix = Math.max(0, Math.min(1, (sample - start) / grid.frameSamples));
  return { before, after, mix };
}

/** Slots per saved chunk of mixed sound: about 22 s at 48 kHz. */
export const MIX_CHUNK_SLOTS = 1024;

/** Cut a mix run at fixed slots of the row, so an edit re-mixes only its own chunk. */
export function chunkMixRun(run: AudioMixRun, chunkSlots = MIX_CHUNK_SLOTS): AudioMixRun[] {
  const out: AudioMixRun[] = [];
  let from = run.from;
  while (from < run.to) {
    let to = Math.min(run.to, (Math.floor(from / chunkSlots) + 1) * chunkSlots);
    // A sliver at the end joins the chunk before it.
    if (run.to - to < chunkSlots / 16) to = run.to;
    out.push({ kind: "mix", from, to, slide: run.slide });
    from = to;
  }
  return out;
}
