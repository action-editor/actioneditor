/**
 * video-codec.ts — Which codec a video file's picture is written in: the one
 * asked for, wherever the container holds it and this browser can encode it.
 *
 * The export used to take the container's first encodable codec whatever was
 * asked, so an "H.265" or "VP9" MP4 came out as H.264 and was reported as what
 * had been asked. The page decides here, once, and tells its background worker
 * (export-engine.ts), so the file and the export's account of it are the same.
 */
import type { VideoCodec } from "mediabunny";
import type { VideoExportSettings } from "./types";

/** The codecs a file can be written in. ProRes is not one: no browser encodes it. */
export type WrittenCodec = Exclude<VideoExportSettings["codec"], "prores">;

/** The settings' names, as mediabunny calls them. */
export const MEDIABUNNY_CODEC: Record<WrittenCodec, VideoCodec> = {
  h264: "avc",
  h265: "hevc",
  vp8: "vp8",
  vp9: "vp9",
  av1: "av1",
};

/** The codecs a container holds, the one it is usually written with first. */
export function containerCodecs(container: VideoExportSettings["format"]): readonly WrittenCodec[] {
  return container === "webm" ? ["vp9", "av1", "vp8"] : ["h264", "h265", "vp9", "av1", "vp8"];
}

/**
 * The codec a container is written with when this one is asked for: that one,
 * or the container's usual one where it cannot hold it (H.264 in a WebM) or
 * nothing can encode it (ProRes).
 */
export function containerCodec(
  container: VideoExportSettings["format"],
  asked: VideoExportSettings["codec"],
): WrittenCodec {
  const [usual, ...others] = containerCodecs(container) as [WrittenCodec, ...WrittenCodec[]];
  return others.find((codec) => codec === asked) ?? usual;
}

export interface ChosenVideoCodec {
  readonly codec: WrittenCodec;
  /** What its encoder was found with: H.265 has no software encoder in Chrome. */
  readonly hardwareAcceleration: "prefer-software" | "no-preference";
}

/**
 * The codec to write, or null when this browser can encode none. Asked through
 * mediabunny, which also knows the desktop app's own encoder (desktop-h264.ts).
 */
export async function chooseVideoCodec(
  mb: Pick<typeof import("mediabunny"), "canEncodeVideo">,
  settings: Pick<VideoExportSettings, "format" | "codec" | "width" | "height">,
): Promise<ChosenVideoCodec | null> {
  const { width, height } = settings;
  const first = containerCodec(settings.format, settings.codec);
  for (const codec of [first, ...containerCodecs(settings.format).filter((other) => other !== first)]) {
    for (const hardwareAcceleration of ["prefer-software", "no-preference"] as const) {
      if (await mb.canEncodeVideo(MEDIABUNNY_CODEC[codec], { width, height, hardwareAcceleration })) {
        return { codec, hardwareAcceleration };
      }
    }
  }
  return null;
}
