/**
 * audio-visemes.ts — mouth shapes from recorded speech.
 *
 * Synthesised speech arrives with a viseme timeline already attached, because
 * the synthesiser knew which phoneme it was producing. A recording of a person
 * does not, so the shapes have to be recovered from the waveform.
 *
 * This does it the cheap way: loudness decides whether the mouth is open and
 * how far, and the balance of high against low frequencies decides roughly
 * which vowel it is. That is enough to read as speech in a mid or wide shot,
 * and it is visibly not enough in a tight close-up, where the mouth will be
 * making plausible shapes rather than the right ones. Proper phoneme alignment
 * against a transcript is the fix when a shot needs it.
 *
 * The analysis runs once, off the recorded buffer, and the result is stored as
 * a viseme timeline on the clip. Nothing is analysed at render time, so a take
 * behaves like every other thing in a scene: the same frame, however you got
 * to it.
 */

import type { SceneVisemeKeyframe } from "./types";

/** Analysis window. Long enough for a pitch period, short enough for a stop. */
const FRAME_SEC = 0.04;

/** Below this RMS the mouth is closed. Sits above typical room tone. */
const SILENCE_RMS = 0.012;

/** RMS treated as a fully open mouth; louder is clipped rather than wider. */
const LOUD_RMS = 0.12;

/**
 * Frequencies probed for the spectral balance. Log-spaced across the range
 * that separates vowels — below 300 Hz is pitch, above 5 kHz is mostly noise.
 */
const PROBE_HZ = [300, 500, 800, 1200, 1800, 2600, 3600, 5000] as const;

export interface AudioVisemeOptions {
  /** Seconds added to every entry, e.g. to place a turn on the timeline. */
  readonly offset?: number;
  /** Scales how far the mouth opens overall, default 1. */
  readonly intensity?: number;
}

/**
 * Energy at one frequency over one frame, via Goertzel — a single-bin DFT.
 * Eight of these is far less code than an FFT and, since only the balance
 * between bands is wanted, just as good.
 */
function goertzel(
  samples: Float32Array,
  start: number,
  length: number,
  sampleRate: number,
  frequency: number,
): number {
  const k = (2 * Math.PI * frequency) / sampleRate;
  const coefficient = 2 * Math.cos(k);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < length; i++) {
    const s0 = samples[start + i] + coefficient * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coefficient * s1 * s2)) / length;
}

/**
 * Picks a viseme from the spectral balance of one frame.
 *
 * Front vowels (`E`, `I`) put energy high, back vowels (`O`, `U`) put it low,
 * and an open `aa` sits between. A frame that is mostly high-frequency noise
 * with little body is a sibilant rather than a vowel.
 */
function visemeFor(bands: readonly number[], rms: number): string {
  const total = bands.reduce((sum, value) => sum + value, 0);
  if (total <= 0) return "sil";

  let weighted = 0;
  for (let i = 0; i < bands.length; i++) weighted += bands[i] * PROBE_HZ[i];
  const centroid = weighted / total;

  const highBand = bands[5] + bands[6] + bands[7];
  if (highBand / total > 0.55 && rms < LOUD_RMS * 0.5) return "SS";

  if (centroid < 800) return "U";
  if (centroid < 1150) return "O";
  if (centroid < 1600) return "aa";
  if (centroid < 2300) return "E";
  return "I";
}

/**
 * A viseme timeline for a recorded utterance.
 *
 * Mono samples; mix down before calling if the source has more channels.
 */
export function visemesFromAudio(
  samples: Float32Array,
  sampleRate: number,
  options: AudioVisemeOptions = {},
): SceneVisemeKeyframe[] {
  if (sampleRate <= 0 || samples.length === 0) return [];

  const offset = options.offset ?? 0;
  const intensity = options.intensity ?? 1;
  const frameLength = Math.max(1, Math.round(FRAME_SEC * sampleRate));
  const frames: Array<{ t: number; v: string }> = [];

  for (let start = 0; start + frameLength <= samples.length; start += frameLength) {
    let sumSquares = 0;
    for (let i = 0; i < frameLength; i++) {
      const value = samples[start + i];
      sumSquares += value * value;
    }
    const rms = Math.sqrt(sumSquares / frameLength);
    const t = offset + start / sampleRate;

    if (rms < SILENCE_RMS * (2 - Math.min(2, Math.max(0, intensity)))) {
      frames.push({ t, v: "sil" });
      continue;
    }

    const bands = PROBE_HZ.map((hz) =>
      goertzel(samples, start, frameLength, sampleRate, hz),
    );
    frames.push({ t, v: visemeFor(bands, rms) });
  }

  if (frames.length === 0) return [];

  // Merge neighbouring frames that agree, so a held vowel is one entry rather
  // than twenty-five a second. The renderer holds a viseme for its duration,
  // so this changes nothing on screen and a great deal in the stored size.
  const merged: SceneVisemeKeyframe[] = [];
  const frameDuration = frameLength / sampleRate;
  for (const frame of frames) {
    const last = merged[merged.length - 1];
    if (last && last.v === frame.v) {
      merged[merged.length - 1] = { ...last, d: last.d + frameDuration };
      continue;
    }
    merged.push({ v: frame.v, t: frame.t, d: frameDuration });
  }

  return merged;
}

/** Mixes any channel count down to the mono buffer the analysis expects. */
export function toMono(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) return channels[0];

  const length = channels[0].length;
  const mono = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (const channel of channels) sum += channel[i] ?? 0;
    mono[i] = sum / channels.length;
  }
  return mono;
}
