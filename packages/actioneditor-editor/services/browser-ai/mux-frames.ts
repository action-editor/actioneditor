/**
 * Mux ImageBitmap frames (+ optional audio) into a WebM blob via mediabunny.
 */

export interface MuxFrameInput {
  bitmap: ImageBitmap | HTMLCanvasElement | OffscreenCanvas;
  /** Frame duration in seconds */
  durationSec: number;
}

export interface MuxFramesOptions {
  width: number;
  height: number;
  fps?: number;
  audioBlob?: Blob | null;
  defaultFrameDurationSec?: number;
}

export async function muxFramesToWebM(
  frames: MuxFrameInput[],
  opts: MuxFramesOptions,
): Promise<Blob> {
  if (frames.length === 0) {
    throw new Error("No frames to mux");
  }

  const {
    Output,
    BufferTarget,
    WebMOutputFormat,
    VideoSampleSource,
    VideoSample,
    AudioBufferSource,
    getFirstEncodableVideoCodec,
    getFirstEncodableAudioCodec,
  } = await import("mediabunny");

  const fps = opts.fps ?? 8;
  const defaultDur = opts.defaultFrameDurationSec ?? 1 / fps;
  const target = new BufferTarget();
  const format = new WebMOutputFormat();
  const output = new Output({ format, target });

  const videoCodec =
    (await getFirstEncodableVideoCodec(format.getSupportedVideoCodecs(), {
      width: opts.width,
      height: opts.height,
    })) ?? "vp8";

  const videoSource = new VideoSampleSource({
    codec: videoCodec,
    bitrate: 2_000_000,
    hardwareAcceleration: "prefer-software",
  });
  output.addVideoTrack(videoSource, { frameRate: fps });

  let audioSource: InstanceType<typeof AudioBufferSource> | null = null;
  let decodedAudio: AudioBuffer | null = null;

  if (opts.audioBlob && opts.audioBlob.size > 0) {
    try {
      const ctx = new AudioContext();
      decodedAudio = await ctx.decodeAudioData(await opts.audioBlob.arrayBuffer());
      await ctx.close().catch(() => {});
      const audioCodec = await getFirstEncodableAudioCodec(format.getSupportedAudioCodecs(), {
        numberOfChannels: decodedAudio.numberOfChannels,
        sampleRate: decodedAudio.sampleRate,
      });
      if (audioCodec) {
        audioSource = new AudioBufferSource({
          codec: audioCodec as "opus" | "aac" | "mp3",
          bitrate: 128_000,
        });
        output.addAudioTrack(audioSource);
      }
    } catch (err) {
      console.warn("[mux-frames] Audio track skipped:", err);
      audioSource = null;
      decodedAudio = null;
    }
  }

  await output.start();

  if (audioSource && decodedAudio) {
    await audioSource.add(decodedAudio);
    audioSource.close();
  }

  let timestamp = 0;
  for (const frame of frames) {
    const duration = frame.durationSec > 0 ? frame.durationSec : defaultDur;
    const sample = new VideoSample(frame.bitmap as ImageBitmap, {
      timestamp,
      duration,
    });
    await videoSource.add(sample);
    sample.close();
    timestamp += duration;
  }

  await output.finalize();
  const buf = target.buffer;
  if (!buf) throw new Error("Mux produced empty buffer");
  return new Blob([buf], { type: "video/webm" });
}

/** Decode first video frame as a JPEG data URL thumbnail. */
export async function videoBlobThumbnail(blob: Blob): Promise<{
  thumbnailUrl: string | null;
  width: number;
  height: number;
  duration: number;
}> {
  if (typeof document === "undefined") {
    return { thumbnailUrl: null, width: 0, height: 0, duration: 0 };
  }
  const url = URL.createObjectURL(blob);
  try {
    const video = document.createElement("video");
    video.preload = "auto";
    video.muted = true;
    video.playsInline = true;
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadeddata = () => resolve();
      video.onerror = () => reject(new Error("Failed to load video for thumbnail"));
    });
    const width = video.videoWidth || 0;
    const height = video.videoHeight || 0;
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    try {
      video.currentTime = Math.min(0.05, duration || 0);
      await new Promise<void>((resolve) => {
        video.onseeked = () => resolve();
        setTimeout(() => resolve(), 250);
      });
    } catch {
      /* use frame 0 */
    }
    const THUMB = 320;
    const scale = width && height ? Math.min(THUMB / width, THUMB / height, 1) : 1;
    const tw = Math.max(1, Math.round((width || 1) * scale));
    const th = Math.max(1, Math.round((height || 1) * scale));
    const canvas = document.createElement("canvas");
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { thumbnailUrl: null, width, height, duration };
    ctx.drawImage(video, 0, 0, tw, th);
    const thumbnailUrl = canvas.toDataURL("image/jpeg", 0.75);
    return { thumbnailUrl, width, height, duration };
  } catch {
    return { thumbnailUrl: null, width: 0, height: 0, duration: 0 };
  } finally {
    URL.revokeObjectURL(url);
  }
}
