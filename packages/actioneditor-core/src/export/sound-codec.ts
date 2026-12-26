/**
 * sound-codec.ts — How a video file's sound is written. The page's export, its
 * background worker and a copy join (export-engine.ts) all decide it here.
 */
import type { AudioCodec } from "mediabunny";
import type { AudioExportSettings } from "./types";

/** The bitrates to try, the one asked for first. A preset for uncompressed sound asks for none (0). */
export function soundBitrates(kbps: number): number[] {
  return [...new Set([kbps * 1000, 192_000, 128_000, 96_000])].filter((rate) => rate > 0);
}

/**
 * The file's first codec that can be encoded here, at any of these bitrates
 * before the next codec at the best one. Asked through mediabunny, which also
 * knows an encoder the app registered (media/aac-encoder.ts);
 * AudioEncoder.isConfigSupported only knows the browser's.
 */
export async function chooseSoundCodec(
  mb: Pick<typeof import("mediabunny"), "canEncodeAudio">,
  outputFormat: { getSupportedAudioCodecs: () => AudioCodec[] },
  settings: Pick<AudioExportSettings, "bitrate" | "channels" | "sampleRate">,
): Promise<{ codec: AudioCodec; bitrate: number }> {
  for (const codec of outputFormat.getSupportedAudioCodecs()) {
    for (const bitrate of soundBitrates(settings.bitrate)) {
      const supported = await mb.canEncodeAudio(codec, {
        numberOfChannels: settings.channels,
        sampleRate: settings.sampleRate,
        bitrate,
      });
      if (supported) return { codec, bitrate };
    }
  }
  return { codec: "aac", bitrate: 128_000 };
}
