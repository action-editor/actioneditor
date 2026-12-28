/**
 * sound-codec.ts — How a video file's sound is written. The page's export, its
 * background worker and a copy join (export-engine.ts) all decide it here, and
 * the export dialog names it from here.
 */
import type { AudioCodec } from "mediabunny";
import type { AudioExportSettings, VideoExportSettings } from "./types";

type Container = VideoExportSettings["format"];

/** The bitrates to try, the one asked for first. A preset for uncompressed sound asks for none (0). */
export function soundBitrates(kbps: number): number[] {
  return [...new Set([kbps * 1000, 192_000, 128_000, 96_000])].filter((rate) => rate > 0);
}

/**
 * The codec of the uncompressed sound a video asks for ("wav"), or null where
 * its sound is compressed. Only a MOV is written with it: an MP4 can hold it on
 * paper (ISO/IEC 23003-5), but few players read it there.
 */
export function uncompressedSoundCodec(
  container: Container,
  sound: Pick<AudioExportSettings, "format" | "bitDepth">,
): AudioCodec | null {
  if (container !== "mov" || sound.format !== "wav") return null;
  // 32 bits are floating point, as in a WAV of that depth.
  return sound.bitDepth === 16 ? "pcm-s16" : sound.bitDepth === 32 ? "pcm-f32" : "pcm-s24";
}

/**
 * The rate of a video's sound when this one is asked for: 48 kHz at most.
 * AAC and Opus encoders go no higher, and a MOV cannot state 96 kHz (its sound
 * header has 16 bits for the rate).
 */
export function videoSoundRate(asked: number): number {
  return Math.min(asked, 48_000);
}

/**
 * Uncompressed sound where it is asked for and the container takes it.
 * Otherwise the file's first codec that can be encoded here, at any of these
 * bitrates before the next codec at the best one. Asked through mediabunny,
 * which also knows an encoder the app registered (media/aac-encoder.ts);
 * AudioEncoder.isConfigSupported only knows the browser's.
 */
export async function chooseSoundCodec(
  mb: Pick<typeof import("mediabunny"), "canEncodeAudio">,
  outputFormat: { getSupportedAudioCodecs: () => AudioCodec[] },
  settings: Pick<AudioExportSettings, "format" | "bitDepth" | "bitrate" | "channels" | "sampleRate">,
  container: Container,
): Promise<{ codec: AudioCodec; bitrate?: number }> {
  const uncompressed = uncompressedSoundCodec(container, settings);
  if (uncompressed) return { codec: uncompressed };
  for (const codec of outputFormat.getSupportedAudioCodecs()) {
    for (const bitrate of soundBitrates(settings.bitrate)) {
      const supported = await mb.canEncodeAudio(codec, {
        numberOfChannels: settings.channels,
        sampleRate: videoSoundRate(settings.sampleRate),
        bitrate,
      });
      if (supported) return { codec, bitrate };
    }
  }
  return { codec: "aac", bitrate: 128_000 };
}
