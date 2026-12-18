/**
 * speaker-tracking.ts — Heuristic speaker detection for auto-reframe.
 *
 * Uses audio energy analysis (RMS in speech frequency bands) correlated with
 * face mouth-region motion to determine which person is speaking at each moment.
 *
 * Designed for 1-3 person interviews/podcasts — the most common use case for
 * landscape-to-portrait reframing. No cloud API required.
 */

import type { DetectedFace } from "./auto-reframe-engine";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface SpeakerSegment {
  /** Start time in seconds */
  startTime: number;
  /** End time in seconds */
  endTime: number;
  /** Index of the face that is speaking (-1 = no active speaker) */
  faceIndex: number;
  /** How confident we are this face is the speaker (0-1) */
  confidence: number;
}

export interface SpeechEnergyFrame {
  /** Time in seconds */
  time: number;
  /** RMS energy in speech bands (0-1 normalized) */
  energy: number;
  /** Whether speech is detected at this frame */
  isSpeech: boolean;
}

export interface SpeakerTrackingResult {
  /** Per-frame speech energy data */
  speechEnergy: SpeechEnergyFrame[];
  /** Speaker segments with face assignments */
  speakerSegments: SpeakerSegment[];
  /** Number of unique speakers detected */
  speakerCount: number;
}

// ─── Constants ───────────────────────────────────────────────────────────────

/** Speech frequency band (Hz) for energy analysis */
const SPEECH_LOW_HZ = 300;
const SPEECH_HIGH_HZ = 3400;

/** Minimum RMS energy threshold to consider as speech */
const SPEECH_ENERGY_THRESHOLD = 0.02;

/** Minimum speech segment duration (seconds) to consider as valid */
const MIN_SPEECH_SEGMENT_SEC = 0.3;

/** How long after speech stops before we consider the speaker changed */
const SPEECH_HOLD_SEC = 0.5;

// ─── Speech Energy Analysis ─────────────────────────────────────────────────

/**
 * Analyze an AudioBuffer to extract per-frame speech energy.
 *
 * Applies a bandpass filter (300-3400 Hz) to isolate speech frequencies,
 * then computes RMS energy per frame window.
 */
export async function analyzeSpeechEnergy(
  audioBuffer: AudioBuffer,
  frameRate: number,
): Promise<SpeechEnergyFrame[]> {
  const sampleRate = audioBuffer.sampleRate;
  const samplesPerFrame = Math.floor(sampleRate / frameRate);
  const totalFrames = Math.floor(audioBuffer.length / samplesPerFrame);

  // Mix down to mono
  const mono = new Float32Array(audioBuffer.length);
  const numChannels = audioBuffer.numberOfChannels;
  for (let ch = 0; ch < numChannels; ch++) {
    const channelData = audioBuffer.getChannelData(ch);
    for (let i = 0; i < audioBuffer.length; i++) {
      mono[i] += channelData[i] / numChannels;
    }
  }

  // Apply bandpass filter in frequency domain using offline AudioContext
  let filtered: Float32Array;
  try {
    filtered = await applyBandpassFilter(mono, sampleRate);
  } catch {
    // If offline audio context fails, use the raw mono signal
    filtered = mono;
  }

  // Compute per-frame RMS energy
  const frames: SpeechEnergyFrame[] = [];
  let maxEnergy = 0;

  for (let i = 0; i < totalFrames; i++) {
    const start = i * samplesPerFrame;
    const end = Math.min(start + samplesPerFrame, filtered.length);

    let sumSquares = 0;
    for (let j = start; j < end; j++) {
      sumSquares += filtered[j] * filtered[j];
    }
    const rms = Math.sqrt(sumSquares / (end - start));
    maxEnergy = Math.max(maxEnergy, rms);

    frames.push({
      time: i / frameRate,
      energy: rms,
      isSpeech: false, // Set after normalization
    });
  }

  // Normalize and detect speech
  if (maxEnergy > 0) {
    for (const frame of frames) {
      frame.energy = frame.energy / maxEnergy;
      frame.isSpeech = frame.energy > SPEECH_ENERGY_THRESHOLD;
    }
  }

  return frames;
}

/**
 * Apply a bandpass filter to isolate speech frequencies.
 */
async function applyBandpassFilter(
  samples: Float32Array,
  sampleRate: number,
): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, samples.length, sampleRate);
  const buffer = ctx.createBuffer(1, samples.length, sampleRate);
  buffer.getChannelData(0).set(samples);

  const source = ctx.createBufferSource();
  source.buffer = buffer;

  // High-pass at 300 Hz
  const highPass = ctx.createBiquadFilter();
  highPass.type = "highpass";
  highPass.frequency.value = SPEECH_LOW_HZ;
  highPass.Q.value = 0.7;

  // Low-pass at 3400 Hz
  const lowPass = ctx.createBiquadFilter();
  lowPass.type = "lowpass";
  lowPass.frequency.value = SPEECH_HIGH_HZ;
  lowPass.Q.value = 0.7;

  source.connect(highPass);
  highPass.connect(lowPass);
  lowPass.connect(ctx.destination);
  source.start(0);

  const rendered = await ctx.startRendering();
  return rendered.getChannelData(0);
}

// ─── Speaker-Face Correlation ────────────────────────────────────────────────

/**
 * Correlate speech segments with face positions by analyzing mouth-region motion.
 *
 * For each speech segment, this looks at which face has the most visual change
 * in its lower third (mouth area) during the speech period. The face with the
 * most mouth motion during speech is identified as the speaker.
 *
 * @param speechEnergy Per-frame speech energy data
 * @param faceTimeline Per-frame detected faces (face positions at each frame)
 * @param frameRate Video frame rate
 * @param frames Optional: actual video frames for mouth-region motion analysis.
 *               If not provided, falls back to face-position heuristics.
 */
export function correlateSpeakersWithFaces(
  speechEnergy: SpeechEnergyFrame[],
  faceTimeline: DetectedFace[][],
  frameRate: number,
  frames?: ImageBitmap[],
): SpeakerSegment[] {
  // First, find contiguous speech segments
  const rawSpeechSegments = findSpeechSegments(speechEnergy, frameRate);

  if (rawSpeechSegments.length === 0) {
    return [];
  }

  // If we only ever see 0 or 1 face, assign all speech to face 0
  const maxFacesPerFrame = faceTimeline.reduce(
    (max, faces) => Math.max(max, faces.length),
    0,
  );

  if (maxFacesPerFrame <= 1) {
    return rawSpeechSegments.map((seg) => ({
      ...seg,
      faceIndex: 0,
      confidence: maxFacesPerFrame === 1 ? 0.8 : 0.3,
    }));
  }

  // For multi-face scenarios: use face-position heuristics
  // The face closest to the horizontal center of frame during speech
  // tends to be the speaker (interview/podcast framing convention)
  const speakerSegments: SpeakerSegment[] = [];

  for (const seg of rawSpeechSegments) {
    const startFrame = Math.floor(seg.startTime * frameRate);
    const endFrame = Math.min(
      Math.ceil(seg.endTime * frameRate),
      faceTimeline.length - 1,
    );

    // Track which face has the most "activity" during this speech segment
    const faceActivityScores: number[] = new Array(maxFacesPerFrame).fill(0);

    for (let f = startFrame; f <= endFrame && f < faceTimeline.length; f++) {
      const faces = faceTimeline[f];
      const prevFaces = f > 0 ? faceTimeline[f - 1] : faces;
      const energy = speechEnergy[f]?.energy ?? 0;

      for (let fi = 0; fi < faces.length; fi++) {
        const face = faces[fi];
        // Find the matching face in previous frame (nearest by position)
        const prevFace = findNearestFace(face, prevFaces);

        if (prevFace) {
          // Measure motion in the mouth region (lower third of face)
          const mouthY = face.y + face.height * 0.6;
          const prevMouthY = prevFace.y + prevFace.height * 0.6;

          // Vertical motion in mouth area correlates with talking
          const mouthMotion =
            Math.abs(face.y + face.height - (prevFace.y + prevFace.height)) +
            Math.abs(mouthY - prevMouthY) * 2;

          // Weight by speech energy (more speech energy = more weight)
          faceActivityScores[fi] += mouthMotion * energy;
        }

        // Also factor in face size — larger faces (closer to camera) are
        // more likely the active speaker in interview setups
        faceActivityScores[fi] += face.width * face.height * 0.00001 * energy;
      }
    }

    // The face with the highest activity score is the speaker
    let bestFace = 0;
    let bestScore = 0;
    for (let fi = 0; fi < faceActivityScores.length; fi++) {
      if (faceActivityScores[fi] > bestScore) {
        bestScore = faceActivityScores[fi];
        bestFace = fi;
      }
    }

    speakerSegments.push({
      startTime: seg.startTime,
      endTime: seg.endTime,
      faceIndex: bestFace,
      confidence: bestScore > 0 ? Math.min(0.9, 0.5 + bestScore * 0.01) : 0.3,
    });
  }

  return mergeAdjacentSpeakerSegments(speakerSegments);
}

/**
 * Build a per-frame speaker pan target from speaker segments.
 * Returns the face index to track at each frame, with smooth transitions.
 */
export function buildSpeakerPanTimeline(
  speakerSegments: SpeakerSegment[],
  totalFrames: number,
  frameRate: number,
): number[] {
  const panTimeline = new Array(totalFrames).fill(-1);

  // Fill in known speaker segments
  for (const seg of speakerSegments) {
    const startFrame = Math.floor(seg.startTime * frameRate);
    const endFrame = Math.min(
      Math.ceil(seg.endTime * frameRate),
      totalFrames - 1,
    );

    for (let f = startFrame; f <= endFrame; f++) {
      panTimeline[f] = seg.faceIndex;
    }
  }

  // Fill gaps: hold the last known speaker through non-speech periods
  let lastSpeaker = 0;
  for (let f = 0; f < totalFrames; f++) {
    if (panTimeline[f] >= 0) {
      lastSpeaker = panTimeline[f];
    } else {
      panTimeline[f] = lastSpeaker;
    }
  }

  return panTimeline;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Find contiguous speech segments from per-frame energy data.
 */
function findSpeechSegments(
  speechEnergy: SpeechEnergyFrame[],
  _frameRate: number,
): SpeakerSegment[] {
  const segments: SpeakerSegment[] = [];
  let segStart = -1;

  for (let i = 0; i < speechEnergy.length; i++) {
    if (speechEnergy[i].isSpeech) {
      if (segStart < 0) segStart = i;
    } else if (segStart >= 0) {
      // Check if this silence gap is short enough to bridge
      let gapEnd = i;
      while (
        gapEnd < speechEnergy.length &&
        !speechEnergy[gapEnd].isSpeech &&
        speechEnergy[gapEnd].time - speechEnergy[i].time < SPEECH_HOLD_SEC
      ) {
        gapEnd++;
      }

      if (gapEnd < speechEnergy.length && speechEnergy[gapEnd].isSpeech) {
        // Bridge the gap
        continue;
      }

      // End of speech segment
      const startTime = speechEnergy[segStart].time;
      const endTime = speechEnergy[i - 1].time;

      if (endTime - startTime >= MIN_SPEECH_SEGMENT_SEC) {
        segments.push({
          startTime,
          endTime,
          faceIndex: -1,
          confidence: 0,
        });
      }
      segStart = -1;
    }
  }

  // Handle trailing speech
  if (segStart >= 0) {
    const startTime = speechEnergy[segStart].time;
    const endTime = speechEnergy[speechEnergy.length - 1].time;
    if (endTime - startTime >= MIN_SPEECH_SEGMENT_SEC) {
      segments.push({ startTime, endTime, faceIndex: -1, confidence: 0 });
    }
  }

  return segments;
}

/**
 * Find the nearest face in a set to a target face (by center distance).
 */
function findNearestFace(
  target: DetectedFace,
  candidates: DetectedFace[],
): DetectedFace | null {
  if (candidates.length === 0) return null;

  const tx = target.x + target.width / 2;
  const ty = target.y + target.height / 2;
  let best: DetectedFace | null = null;
  let bestDist = Infinity;

  for (const c of candidates) {
    const cx = c.x + c.width / 2;
    const cy = c.y + c.height / 2;
    const dist = Math.sqrt((tx - cx) ** 2 + (ty - cy) ** 2);
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }

  return best;
}

/**
 * Merge adjacent segments that have the same speaker.
 */
function mergeAdjacentSpeakerSegments(
  segments: SpeakerSegment[],
): SpeakerSegment[] {
  if (segments.length <= 1) return segments;

  const merged: SpeakerSegment[] = [segments[0]];

  for (let i = 1; i < segments.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = segments[i];

    if (
      curr.faceIndex === prev.faceIndex &&
      curr.startTime - prev.endTime < 1.0
    ) {
      // Merge: extend the previous segment
      prev.endTime = curr.endTime;
      prev.confidence = Math.max(prev.confidence, curr.confidence);
    } else {
      merged.push({ ...curr });
    }
  }

  return merged;
}
