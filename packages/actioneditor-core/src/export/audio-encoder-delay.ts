/**
 * audio-encoder-delay.ts — how many priming samples this browser's AAC
 * encoder puts in front of the sound.
 *
 * An AAC encoder emits silence before the first real sample (2112 samples for
 * Chrome on macOS, measured by encoding a tone and decoding it with ffmpeg and
 * mediabunny). The number belongs to the encoder, not the format, so other
 * platforms (Windows Media Foundation, Android MediaCodec) can differ and are
 * not known in advance. Rather than guess per platform, the page measures its
 * own encoder once: it encodes a short noise burst with the WebCodecs
 * AudioEncoder the export uses, decodes it, and finds where the burst came
 * back. mp4-audio-edit-list.ts writes that number into the export's edit list.
 *
 * A browser with no AAC encoder of its own writes AAC with the app's, whose
 * priming is a known number. Null whenever the answer is not certain (no
 * WebCodecs, a weak match), and the caller then leaves the start of the audio
 * as it is.
 */

import { APP_AAC_PRIMING_SAMPLES } from "../media/aac-encoder";

/** Where the burst starts in the test signal, in samples. */
const BURST_AT = 4096;
const BURST_LENGTH = 2048;
/** No AAC-LC encoder primes with more than this; a match beyond it is noise. */
const MAX_DELAY = 8192;
/** Silence after the burst so the encoder's delay and padding cannot cut it off. */
const TAIL = MAX_DELAY + 2048;
const FRAME = 1024;
/** Normalised correlation the best lag must reach to be believed. */
const MIN_MATCH = 0.6;
const TIMEOUT_MS = 5000;

const measured = new Map<string, Promise<number | null>>();

/**
 * The AAC encoder's priming in samples at this rate and channel count, or null
 * when it cannot be measured here. Measured once per page and remembered.
 */
export function measureAacPrimingSamples(options: {
  sampleRate: number;
  channels: number;
  /** bits per second; the priming does not depend on it, but the encoder must accept it. */
  bitrate?: number;
}): Promise<number | null> {
  const sampleRate = Math.round(options.sampleRate);
  const channels = Math.max(1, Math.min(2, Math.round(options.channels)));
  const key = `${sampleRate}/${channels}`;
  let pending = measured.get(key);
  if (!pending) {
    pending = withTimeout(
      measure(sampleRate, channels, options.bitrate ?? 128_000),
      TIMEOUT_MS,
    ).catch(() => null);
    measured.set(key, pending);
  }
  return pending;
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** The test signal: silence, a Hann-shaped burst of low-passed noise, silence. */
export function primingTestSignal(): Float32Array {
  const signal = new Float32Array(BURST_AT + BURST_LENGTH + TAIL);
  let seed = 0x2f6b1d35;
  let smooth = 0;
  for (let i = 0; i < BURST_LENGTH; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = seed / 2 ** 31 - 1;
    // Keep the energy well inside an AAC encoder's passband.
    smooth = 0.55 * smooth + 0.45 * white;
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (BURST_LENGTH - 1));
    signal[BURST_AT + i] = 0.6 * smooth * hann;
  }
  return signal;
}

/**
 * The lag (0..MAX_DELAY samples) at which `decoded` best matches the burst in
 * `signal`, or null when no lag matches well enough to trust.
 */
export function findBurstDelay(
  signal: Float32Array,
  decoded: Float32Array,
): number | null {
  const burst = signal.subarray(BURST_AT, BURST_AT + BURST_LENGTH);
  let burstEnergy = 0;
  for (const v of burst) burstEnergy += v * v;
  if (!(burstEnergy > 0)) return null;

  let bestLag = -1;
  let best = 0;
  for (let lag = 0; lag <= MAX_DELAY; lag++) {
    const start = BURST_AT + lag;
    if (start + burst.length > decoded.length) break;
    let dot = 0;
    let energy = 0;
    const window = decoded.subarray(start, start + burst.length);
    for (let i = 0; i < burst.length; i++) {
      const v = window[i] ?? 0;
      dot += v * (burst[i] ?? 0);
      energy += v * v;
    }
    if (!(energy > 0)) continue;
    const match = dot / Math.sqrt(burstEnergy * energy);
    if (match > best) {
      best = match;
      bestLag = lag;
    }
  }
  return bestLag >= 0 && best >= MIN_MATCH ? bestLag : null;
}

function firstChannel(data: AudioData): Float32Array {
  const frames = data.numberOfFrames;
  const out = new Float32Array(frames);
  if (data.format === "f32-planar") {
    data.copyTo(out, { planeIndex: 0 });
  } else if (data.format === "f32") {
    const channels = data.numberOfChannels;
    const all = new Float32Array(frames * channels);
    data.copyTo(all, { planeIndex: 0 });
    for (let i = 0; i < frames; i++) out[i] = all[i * channels] ?? 0;
  } else {
    data.copyTo(out, { planeIndex: 0, format: "f32-planar" });
  }
  return out;
}

async function measure(
  sampleRate: number,
  channels: number,
  bitrate: number,
): Promise<number | null> {
  if (
    typeof AudioEncoder === "undefined" ||
    typeof AudioDecoder === "undefined" ||
    typeof AudioData === "undefined"
  ) {
    return null;
  }
  // The codec string mediabunny gives AAC-LC above 24 kHz, as the export uses.
  const config: AudioEncoderConfig = {
    codec: "mp4a.40.2",
    sampleRate,
    numberOfChannels: channels,
    bitrate,
  };
  const support = await AudioEncoder.isConfigSupported(config).catch(() => null);
  // No encoder of the browser's: any AAC an export wrote here came from the
  // app's own (media/aac-encoder.ts), whose priming is known.
  if (!support?.supported) return APP_AAC_PRIMING_SAMPLES;

  const signal = primingTestSignal();
  const chunks: EncodedAudioChunk[] = [];
  let decoderConfig: AudioDecoderConfig | null = null;
  let failed = false;
  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      chunks.push(chunk);
      if (metadata?.decoderConfig) decoderConfig = metadata.decoderConfig;
    },
    error: () => {
      failed = true;
    },
  });
  try {
    encoder.configure(config);
    for (let at = 0; at < signal.length; at += FRAME) {
      const frames = Math.min(FRAME, signal.length - at);
      const planar = new Float32Array(frames * channels);
      for (let c = 0; c < channels; c++) {
        planar.set(signal.subarray(at, at + frames), c * frames);
      }
      const data = new AudioData({
        format: "f32-planar",
        sampleRate,
        numberOfFrames: frames,
        numberOfChannels: channels,
        timestamp: Math.round((at * 1_000_000) / sampleRate),
        data: planar,
      });
      encoder.encode(data);
      data.close();
    }
    await encoder.flush();
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
  const config2 = decoderConfig as AudioDecoderConfig | null;
  if (failed || !config2 || chunks.length === 0) return null;

  const pieces: Float32Array[] = [];
  const decoder = new AudioDecoder({
    output: (data) => {
      try {
        pieces.push(firstChannel(data));
      } catch {
        failed = true;
      } finally {
        data.close();
      }
    },
    error: () => {
      failed = true;
    },
  });
  try {
    decoder.configure(config2);
    for (const chunk of chunks) decoder.decode(chunk);
    await decoder.flush();
  } finally {
    if (decoder.state !== "closed") decoder.close();
  }
  if (failed) return null;

  let length = 0;
  for (const piece of pieces) length += piece.length;
  const decoded = new Float32Array(length);
  let offset = 0;
  for (const piece of pieces) {
    decoded.set(piece, offset);
    offset += piece.length;
  }
  return findBurstDelay(signal, decoded);
}
