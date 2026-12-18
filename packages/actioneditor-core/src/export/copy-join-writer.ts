/**
 * copy-join-writer.ts — read source formats and carry out a copy-join plan.
 *
 * `openCopySource` reads what copy-join-plan.ts needs to know about a file.
 * `writeCopyJoin` then walks the plan: for a copy span it moves the source's
 * packets into the output's video track with their times shifted onto the
 * timeline; for a render span it asks the caller for encoded packets of that
 * stretch. Nothing is held in memory beyond the packet in hand, so the length
 * of the video does not matter.
 *
 * mediabunny is passed in (the export engine loads it lazily); in Node the
 * same code runs against files, which is how the unit test exercises it.
 */

import type {
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  InputAudioTrack,
  InputVideoTrack,
} from "mediabunny";
import type { AudioCopyRun, AudioGrid, AudioMixRun, AudioRun, CopyAudioFormat } from "./copy-join-audio";
import {
  avcParameterSetPrefix,
  avcProfileIsEightBit420,
  bytesKey,
  parseAvcConfig,
  withPrefix,
} from "./copy-join-bitstream";
import type {
  CopyCodec,
  CopyJoinPlan,
  CopySourceFormat,
  CopySpan,
  KeyFrameLookup,
  RenderSpan,
} from "./copy-join-plan";

type Mediabunny = typeof import("mediabunny");

export interface CopySource {
  readonly format: CopySourceFormat;
  readonly input: Input;
  readonly track: InputVideoTrack;
  readonly sink: EncodedPacketSink;
  readonly decoderConfig: VideoDecoderConfig;
  /** Parameter sets to put before key frames when setups are mixed (AVC). */
  readonly keyPrefix: Uint8Array | null;
  /** The file's sound track, when its packets could be copied (AAC-LC). */
  readonly audio: CopyAudioSource | null;
}

export interface CopyAudioSource {
  readonly format: CopyAudioFormat;
  readonly track: InputAudioTrack;
  readonly sink: EncodedPacketSink;
}

/**
 * What copy-join-audio.ts needs to know about a file's sound, or null when
 * its packets cannot be copied: only plain AAC-LC in even 1024-sample packets.
 */
async function openCopyAudio(mb: Mediabunny, mediaId: string, input: Input): Promise<CopyAudioSource | null> {
  try {
    const track = await input.getPrimaryAudioTrack();
    if (!track) return null;
    const codec = await track.getCodec();
    if (codec !== "aac") return null;
    const config = await track.getDecoderConfig();
    // HE-AAC (40.5, 40.29) halves the coded rate and cannot sit beside AAC-LC.
    if (!config || config.codec !== "mp4a.40.2") return null;
    const sampleRate = config.sampleRate;
    const channels = config.numberOfChannels;
    if (!sampleRate || !channels) return null;
    const stats = await track.computePacketStats(200);
    const frameSamples = Math.round(sampleRate / stats.averagePacketRate);
    if (frameSamples !== 1024) return null;
    const [firstTimestamp, endTimestamp] = await Promise.all([track.getFirstTimestamp(), track.computeDuration()]);
    return {
      format: {
        mediaId,
        codec: "aac",
        codecString: config.codec,
        sampleRate,
        channels,
        frameSamples,
        firstTimestamp,
        endTimestamp,
        bitrate: Number.isFinite(stats.averageBitrate) && stats.averageBitrate > 0 ? stats.averageBitrate : null,
      },
      track,
      sink: new mb.EncodedPacketSink(track),
    };
  } catch {
    return null;
  }
}

const COPY_CODECS: readonly CopyCodec[] = ["avc", "hevc", "vp8", "vp9", "av1"];
const STANDARD_RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 120];

/** 29.9700x → 30000/1001, and so on; an odd rate is kept as measured. */
export function snapFrameRate(rate: number): number {
  if (!Number.isFinite(rate) || rate <= 0) return 30;
  // 30 and 30000/1001 are 0.1% apart, so the window has to be tighter than that.
  for (const standard of STANDARD_RATES) {
    if (Math.abs(rate - standard) / standard < 0.0004) return standard;
  }
  return rate;
}

function descriptionBytes(config: VideoDecoderConfig): Uint8Array | null {
  const d = config.description;
  if (!d) return null;
  if (d instanceof Uint8Array) return d;
  if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
  return new Uint8Array(d as ArrayBuffer);
}

function eightBit420(codec: CopyCodec, config: VideoDecoderConfig, description: Uint8Array | null): boolean {
  if (codec === "avc") {
    const parsed = description ? parseAvcConfig(description) : null;
    return parsed ? avcProfileIsEightBit420(parsed.profile) : false;
  }
  const parts = (config.codec ?? "").split(".");
  if (codec === "hevc") return parts[1] === "1" || parts[1] === "A1";
  if (codec === "vp9") return parts[1] === "00" && (parts[3] ?? "08") === "08";
  if (codec === "av1") return parts[1] === "0" && (parts[3] ?? "08") === "08";
  return true; // vp8 is always 8-bit 4:2:0
}

/**
 * Open a video file for copying. Returns null when it has no video track or
 * its codec cannot be carried over; the caller then draws that clip instead.
 * The caller owns the result and must `input.dispose()` it.
 */
export async function openCopySource(
  mb: Mediabunny,
  mediaId: string,
  blob: Blob,
): Promise<CopySource | null> {
  const input = new mb.Input({ source: new mb.BlobSource(blob), formats: mb.ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    const codec = track ? await track.getCodec() : null;
    if (!track || !codec || !COPY_CODECS.includes(codec as CopyCodec)) {
      input.dispose();
      return null;
    }
    const decoderConfig = await track.getDecoderConfig();
    if (!decoderConfig) {
      input.dispose();
      return null;
    }
    const description = descriptionBytes(decoderConfig);
    const avc = codec === "avc" && description ? parseAvcConfig(description) : null;
    if (codec === "avc" && !avc) {
      // AVC without an avcC (Annex B in a transport stream) is not handled.
      input.dispose();
      return null;
    }
    const stats = await track.computePacketStats(120);
    const [codedWidth, codedHeight, rotation, firstTimestamp, endTimestamp] = await Promise.all([
      track.getCodedWidth(),
      track.getCodedHeight(),
      track.getRotation(),
      track.getFirstTimestamp(),
      track.computeDuration(),
    ]);
    const format: CopySourceFormat = {
      mediaId,
      codec: codec as CopyCodec,
      codedWidth,
      codedHeight,
      rotation: rotation as 0 | 90 | 180 | 270,
      configKey: `${decoderConfig.codec}|${bytesKey(description)}`,
      nalLengthSize: avc ? avc.nalLengthSize : codec === "hevc" && description && description.byteLength > 21 ? (description[21] & 3) + 1 : null,
      eightBit420: eightBit420(codec as CopyCodec, decoderConfig, description),
      frameRate: snapFrameRate(stats.averagePacketRate),
      firstTimestamp,
      endTimestamp,
      bitrate: Number.isFinite(stats.averageBitrate) && stats.averageBitrate > 0 ? stats.averageBitrate : null,
    };
    return {
      format,
      input,
      track,
      sink: new mb.EncodedPacketSink(track),
      decoderConfig,
      keyPrefix: codec === "avc" && description ? avcParameterSetPrefix(description) : null,
      audio: await openCopyAudio(mb, mediaId, input),
    };
  } catch (error) {
    input.dispose();
    throw error;
  }
}

/** Key-frame positions read from the opened sources' own indexes. */
export function keyFrameLookup(sources: ReadonlyMap<string, CopySource>): KeyFrameLookup {
  const meta = { metadataOnly: true } as const;
  return {
    async keyAtOrAfter(mediaId, time) {
      const source = sources.get(mediaId);
      if (!source) return null;
      const at = await source.sink.getKeyPacket(time, meta);
      if (!at) {
        const first = await source.sink.getFirstPacket(meta);
        return first && first.type === "key" ? first.timestamp : null;
      }
      if (at.timestamp >= time - 1e-6) return at.timestamp;
      const next = await source.sink.getNextKeyPacket(at, meta);
      return next ? next.timestamp : null;
    },
    async keyAtOrBefore(mediaId, time) {
      const source = sources.get(mediaId);
      if (!source) return null;
      const at = await source.sink.getKeyPacket(time, meta);
      return at ? at.timestamp : null;
    },
  };
}

/** One encoded frame of a drawn span, as the caller's encoder produced it. */
export interface RenderedPacket {
  /** Length-prefixed (AVCC) data, 4-byte lengths. */
  readonly data: Uint8Array;
  readonly key: boolean;
  /** Timeline seconds. */
  readonly timestamp: number;
  readonly duration: number;
  /** The encoder's `avcC`, sent with its first packet and whenever it changes. */
  readonly description?: Uint8Array;
  readonly codec?: string;
}

export interface CopyJoinWriteOptions {
  readonly mb: Mediabunny;
  readonly plan: CopyJoinPlan;
  readonly sources: ReadonlyMap<string, CopySource>;
  readonly videoSource: EncodedVideoPacketSource;
  /** Encodes a drawn span. Required when the plan has render spans. */
  readonly renderSpan?: (span: RenderSpan) => AsyncIterable<RenderedPacket>;
  readonly signal?: AbortSignal;
  /** Called with the timeline time written so far. */
  readonly onProgress?: (seconds: number, span: CopySpan | RenderSpan) => void;
  /** Awaited before video up to `seconds` is written, so sound can keep pace. */
  readonly beforeTime?: (seconds: number) => Promise<void>;
}

export interface CopyJoinWriteStats {
  copiedPackets: number;
  renderedPackets: number;
  /** Frames left out because they are shown before their span's key frame. */
  droppedLeadingPackets: number;
}

class Cancelled extends Error {
  constructor() {
    super("Export cancelled by user");
    this.name = "CopyJoinCancelled";
  }
}

export function isCopyJoinCancelled(error: unknown): boolean {
  return error instanceof Error && error.name === "CopyJoinCancelled";
}

export async function writeCopyJoin(options: CopyJoinWriteOptions): Promise<CopyJoinWriteStats> {
  const { mb, plan, sources, videoSource, signal } = options;
  const stats: CopyJoinWriteStats = { copiedPackets: 0, renderedPackets: 0, droppedLeadingPackets: 0 };
  let announced = false;
  let renderPrefix: Uint8Array | null = null;
  let lastBeat = -Infinity;

  const beat = async (seconds: number, span: CopySpan | RenderSpan) => {
    if (signal?.aborted) throw new Cancelled();
    // Once a second of video is often enough for sound to keep pace and for
    // the progress bar; per packet it would dominate the copy.
    if (seconds - lastBeat < 1) return;
    lastBeat = seconds;
    if (options.beforeTime) await options.beforeTime(seconds);
    options.onProgress?.(seconds, span);
  };

  for (const span of plan.spans) {
    if (signal?.aborted) throw new Cancelled();

    if (span.kind === "copy") {
      const source = sources.get(span.mediaId);
      if (!source) throw new Error(`Copy join: source ${span.mediaId} is not open`);
      const data = { verifyKeyPackets: true } as const;
      const first = await source.sink.getKeyPacket(span.sourceStart, data);
      if (!first || Math.abs(first.timestamp - span.sourceStart) > 1e-3) {
        throw new Error("Copy join: the planned key frame is not where the file's index said");
      }
      const last =
        span.sourceEnd === null
          ? undefined
          : ((await source.sink.getKeyPacket(span.sourceEnd, { metadataOnly: true })) ?? undefined);
      if (span.sourceEnd !== null && (!last || Math.abs(last.timestamp - span.sourceEnd) > 1e-3)) {
        throw new Error("Copy join: the planned end key frame is not where the file's index said");
      }
      const shift = span.start - span.sourceStart;
      for await (const packet of source.sink.packets(first, last)) {
        // Frames shown before the key frame lean on the GOP before it, which
        // is not being copied (an open GOP's leading pictures).
        if (packet.timestamp < span.sourceStart - 1e-6) {
          stats.droppedLeadingPackets++;
          continue;
        }
        const timestamp = Math.max(0, packet.timestamp + shift);
        await beat(timestamp, span);
        const key = packet.type === "key";
        const body =
          plan.mixedConfigs && key && source.keyPrefix ? withPrefix(source.keyPrefix, packet.data) : packet.data;
        const out = packet.clone({ timestamp, data: body });
        if (!announced) {
          announced = true;
          await videoSource.add(out, { decoderConfig: source.decoderConfig });
        } else {
          await videoSource.add(out);
        }
        stats.copiedPackets++;
      }
      continue;
    }

    if (!options.renderSpan) throw new Error("Copy join: the plan has drawn spans but no renderer was given");
    for await (const rendered of options.renderSpan(span)) {
      await beat(rendered.timestamp, span);
      if (rendered.description) renderPrefix = avcParameterSetPrefix(rendered.description);
      const body =
        plan.mixedConfigs && rendered.key && renderPrefix ? withPrefix(renderPrefix, rendered.data) : rendered.data;
      const out = new mb.EncodedPacket(body, rendered.key ? "key" : "delta", Math.max(0, rendered.timestamp), rendered.duration);
      if (!announced) {
        if (!rendered.description || !rendered.codec) {
          throw new Error("Copy join: the first drawn packet came without its encoder setup");
        }
        announced = true;
        await videoSource.add(out, {
          decoderConfig: {
            codec: rendered.codec,
            codedWidth: plan.width,
            codedHeight: plan.height,
            description: rendered.description,
          },
        });
      } else {
        await videoSource.add(out);
      }
      stats.renderedPackets++;
    }
  }
  return stats;
}

/** One encoded packet of mixed sound, as the caller's encoder produced it. */
export interface MixedAudioPacket {
  readonly data: Uint8Array;
  /** The encoder's setup; needed on the first packet of the whole track. */
  readonly description?: Uint8Array;
  readonly codec?: string;
}

export interface CopyJoinAudioOptions {
  readonly mb: Mediabunny;
  readonly runs: readonly AudioRun[];
  readonly grid: AudioGrid;
  readonly channels: number;
  readonly sources: ReadonlyMap<string, CopySource>;
  readonly audioSource: EncodedAudioPacketSource;
  /** Renders and encodes the packets of slots [from, to), exactly that many. */
  readonly mixRun: (run: AudioMixRun) => AsyncIterable<MixedAudioPacket>;
  readonly signal?: AbortSignal;
}

export interface CopyJoinAudioStats {
  copiedPackets: number;
  mixedPackets: number;
  /** Copy runs cut short because the source's packets were not evenly spaced. */
  brokenRuns: number;
}

/**
 * Write the audio row run by run. A generator, so the caller can keep the
 * sound a little ahead of the picture: each step writes one packet and yields
 * the timeline second the row has reached.
 */
export async function* writeCopyJoinAudio(
  options: CopyJoinAudioOptions,
  stats: CopyJoinAudioStats = { copiedPackets: 0, mixedPackets: 0, brokenRuns: 0 },
): AsyncGenerator<number, CopyJoinAudioStats> {
  const { mb, grid, audioSource, signal } = options;
  const frame = grid.frameSamples / grid.sampleRate;
  let announced: { codec: string; description: Uint8Array } | null = null;

  const add = async (slot: number, data: Uint8Array) => {
    if (signal?.aborted) throw new Cancelled();
    const packet = new mb.EncodedPacket(data, "key", slot * frame, frame);
    if (!announcedSent) {
      if (!announced) throw new Error("Copy join: the first sound packet came without its encoder setup");
      announcedSent = true;
      await audioSource.add(packet, {
        decoderConfig: {
          codec: announced.codec,
          sampleRate: grid.sampleRate,
          numberOfChannels: options.channels,
          description: announced.description,
        },
      });
    } else {
      await audioSource.add(packet);
    }
  };
  let announcedSent = false;

  const mix = async function* (run: AudioMixRun): AsyncGenerator<number> {
    let slot = run.from;
    for await (const packet of options.mixRun(run)) {
      if (slot >= run.to) break;
      if (!announced && packet.description && packet.codec) {
        announced = { codec: packet.codec, description: packet.description };
      }
      await add(slot, packet.data);
      stats.mixedPackets++;
      slot++;
      yield (slot * grid.frameSamples - grid.lead) / grid.sampleRate;
    }
    if (slot !== run.to) throw new Error("Copy join: a mixed stretch of sound came back short");
  };

  const copy = async function* (run: AudioCopyRun): AsyncGenerator<number> {
    const source = options.sources.get(run.mediaId)?.audio;
    let slot = run.from;
    if (source) {
      // The plan worked out which packet this is from the file's first one;
      // a file whose packets are not evenly spaced puts another there.
      const first = await source.sink.getPacket(run.sourceStart + frame / 4);
      if (first && Math.abs(first.timestamp - run.sourceStart) <= 2e-4) {
        let expected = first.timestamp;
        for await (const packet of source.sink.packets(first)) {
          if (slot >= run.to) break;
          // A gap or a doubled packet would slide everything after it: stop
          // copying there and mix the rest of the run.
          if (Math.abs(packet.timestamp - expected) > 2e-4) break;
          expected = packet.timestamp + frame;
          await add(slot, packet.data);
          stats.copiedPackets++;
          slot++;
          yield (slot * grid.frameSamples - grid.lead) / grid.sampleRate;
        }
      }
    }
    if (slot < run.to) {
      stats.brokenRuns++;
      const slide = { before: run.offset, after: run.offset, at: slot };
      yield* mix({ kind: "mix", from: slot, to: run.to, slide });
    }
  };

  for (const run of options.runs) {
    if (signal?.aborted) throw new Cancelled();
    if (run.kind === "mix") yield* mix(run);
    else yield* copy(run);
  }
  return stats;
}

export type { EncodedPacket };
