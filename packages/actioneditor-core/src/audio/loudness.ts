/**
 * Programme loudness for an export, after ITU-R BS.1770-4: K-weighting, 400 ms
 * blocks on a 100 ms hop, an absolute gate at -70 LUFS and a relative gate 10
 * LU under the ungated mean. The meter takes the mix in chunks so the export
 * can measure while it renders, then plan one gain for the whole programme and
 * hold peaks under a ceiling with a short look-ahead limiter.
 */

interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

interface BiquadState {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
}

/** Stage 1: the head-related high shelf (+4 dB above ~1.7 kHz). */
function highShelf(sampleRate: number): Biquad {
  const f0 = 1681.974450955533;
  const G = 3.999843853973347;
  const Q = 0.7071752369554196;
  const K = Math.tan((Math.PI * f0) / sampleRate);
  const Vh = 10 ** (G / 20);
  const Vb = Vh ** 0.499666774155;
  const a0 = 1 + K / Q + K * K;
  return {
    b0: (Vh + (Vb * K) / Q + K * K) / a0,
    b1: (2 * (K * K - Vh)) / a0,
    b2: (Vh - (Vb * K) / Q + K * K) / a0,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}

/** Stage 2: the RLB high-pass (rolls off under ~38 Hz). */
function highPass(sampleRate: number): Biquad {
  const f0 = 38.13547087602444;
  const Q = 0.5003270373238773;
  const K = Math.tan((Math.PI * f0) / sampleRate);
  const a0 = 1 + K / Q + K * K;
  return {
    b0: 1,
    b1: -2,
    b2: 1,
    a1: (2 * (K * K - 1)) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
}

function runBiquad(
  f: Biquad,
  s: BiquadState,
  input: Float32Array,
  output: Float32Array,
): void {
  let { x1, x2, y1, y2 } = s;
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i];
    const y0 = f.b0 * x0 + f.b1 * x1 + f.b2 * x2 - f.a1 * y1 - f.a2 * y2;
    output[i] = y0;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
  }
  s.x1 = x1;
  s.x2 = x2;
  s.y1 = y1;
  s.y2 = y2;
}

const ABSOLUTE_GATE_LUFS = -70;
const RELATIVE_GATE_LU = -10;
const BLOCK_SECONDS = 0.4;
const HOP_SECONDS = 0.1;

function lufsOf(meanSquare: number): number {
  return -0.691 + 10 * Math.log10(Math.max(meanSquare, 1e-20));
}

/**
 * Feed the mix in chunks (any length, in order). Reads the integrated
 * loudness and the sample peak at the end. One meter per export.
 */
export class LoudnessMeter {
  private readonly shelf: Biquad;
  private readonly pass: Biquad;
  private readonly shelfState: BiquadState[] = [];
  private readonly passState: BiquadState[] = [];
  private readonly hopSamples: number;
  /** Mean square per channel of the hop being filled. */
  private hopSum: number[] = [];
  private hopCount = 0;
  /** Finished hops' power (sum over channels of mean square). */
  private readonly hops: number[] = [];
  private scratch: Float32Array = new Float32Array(0);
  public samplePeak = 0;
  public samples = 0;

  constructor(
    public readonly sampleRate: number,
    public readonly channels: number,
  ) {
    this.shelf = highShelf(sampleRate);
    this.pass = highPass(sampleRate);
    this.hopSamples = Math.max(1, Math.round(HOP_SECONDS * sampleRate));
    for (let c = 0; c < channels; c++) {
      this.shelfState.push({ x1: 0, x2: 0, y1: 0, y2: 0 });
      this.passState.push({ x1: 0, x2: 0, y1: 0, y2: 0 });
      this.hopSum.push(0);
    }
  }

  /** Add one chunk: one Float32Array per channel, equal lengths. */
  add(chunk: ReadonlyArray<Float32Array>): void {
    const length = chunk[0]?.length ?? 0;
    if (length === 0) return;
    if (this.scratch.length < length) this.scratch = new Float32Array(length);
    const weighted: Float32Array[] = [];
    for (let c = 0; c < this.channels; c++) {
      const input = chunk[c] ?? chunk[0];
      const out = new Float32Array(length);
      runBiquad(this.shelf, this.shelfState[c], input, this.scratch);
      runBiquad(this.pass, this.passState[c], this.scratch.subarray(0, length), out);
      weighted.push(out);
      for (let i = 0; i < length; i++) {
        const a = Math.abs(input[i]);
        if (a > this.samplePeak) this.samplePeak = a;
      }
    }
    for (let i = 0; i < length; i++) {
      for (let c = 0; c < this.channels; c++) {
        const z = weighted[c][i];
        this.hopSum[c] += z * z;
      }
      this.hopCount += 1;
      if (this.hopCount >= this.hopSamples) this.closeHop();
    }
    this.samples += length;
  }

  private closeHop(): void {
    let power = 0;
    for (let c = 0; c < this.channels; c++) {
      power += this.hopSum[c] / this.hopCount;
      this.hopSum[c] = 0;
    }
    this.hops.push(power);
    this.hopCount = 0;
  }

  /** Integrated loudness in LUFS, or null when nothing passed the gates. */
  integratedLufs(): number | null {
    const hopsPerBlock = Math.max(1, Math.round(BLOCK_SECONDS / HOP_SECONDS));
    const hops = this.hopCount > 0 ? [...this.hops, this.partialHopPower()] : this.hops;
    if (hops.length === 0) return null;
    const blocks: number[] = [];
    for (let i = 0; i + hopsPerBlock <= hops.length || (i === 0 && hops.length < hopsPerBlock); i++) {
      const slice = hops.slice(i, i + hopsPerBlock);
      blocks.push(slice.reduce((a, b) => a + b, 0) / slice.length);
      if (hops.length < hopsPerBlock) break;
    }
    const aboveAbsolute = blocks.filter((p) => lufsOf(p) > ABSOLUTE_GATE_LUFS);
    if (aboveAbsolute.length === 0) return null;
    const ungated = aboveAbsolute.reduce((a, b) => a + b, 0) / aboveAbsolute.length;
    const relativeGate = lufsOf(ungated) + RELATIVE_GATE_LU;
    const gated = aboveAbsolute.filter((p) => lufsOf(p) > relativeGate);
    if (gated.length === 0) return null;
    return lufsOf(gated.reduce((a, b) => a + b, 0) / gated.length);
  }

  private partialHopPower(): number {
    let power = 0;
    for (let c = 0; c < this.channels; c++) power += this.hopSum[c] / Math.max(1, this.hopCount);
    return power;
  }
}

export interface LoudnessTarget {
  /** Programme loudness to land on, e.g. -14 for social platforms. */
  targetLufs: number;
  /** Sample peak ceiling in dBFS, e.g. -1. */
  ceilingDb: number;
}

export interface LoudnessPlan {
  /** Linear gain to apply to the whole programme. */
  gain: number;
  gainDb: number;
  /** Whether the raised peaks pass the ceiling, so the limiter has work. */
  limit: boolean;
  measuredLufs: number | null;
}

const MAX_GAIN_DB = 24;

/** One gain for the programme. Quiet mixes come up, loud ones come down, silence is left alone. */
export function planLoudness(
  measuredLufs: number | null,
  samplePeak: number,
  target: LoudnessTarget,
): LoudnessPlan {
  if (measuredLufs == null || !Number.isFinite(measuredLufs)) {
    return { gain: 1, gainDb: 0, limit: false, measuredLufs };
  }
  const gainDb = Math.max(-MAX_GAIN_DB, Math.min(MAX_GAIN_DB, target.targetLufs - measuredLufs));
  const gain = 10 ** (gainDb / 20);
  const ceiling = 10 ** (target.ceilingDb / 20);
  return { gain, gainDb, limit: samplePeak * gain > ceiling, measuredLufs };
}

export interface LimiterState {
  /** Gain the limiter sat at when the previous chunk ended. */
  envelope: number;
}

/**
 * Apply `gain` and hold peaks under `ceiling` (linear). A 5 ms look-ahead
 * brings the gain down before a peak; a 60 ms release lets it back up. In
 * place; one state object carries across chunks.
 */
export function applyGainAndLimit(
  channels: ReadonlyArray<Float32Array>,
  gain: number,
  ceiling: number,
  sampleRate: number,
  state: LimiterState = { envelope: 1 },
): LimiterState {
  const length = channels[0]?.length ?? 0;
  if (length === 0) return state;
  const lookahead = Math.max(1, Math.round(0.005 * sampleRate));
  const releaseCoef = Math.exp(-1 / (0.06 * sampleRate));
  // Gain each sample needs on its own, after the programme gain.
  const need = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let peak = 0;
    for (const ch of channels) {
      const a = Math.abs(ch[i] * gain);
      if (a > peak) peak = a;
    }
    need[i] = peak > ceiling ? ceiling / peak : 1;
  }
  // Sliding minimum over the look-ahead window, so the gain is already down
  // when the peak arrives.
  const ahead = new Float32Array(length);
  const deque: number[] = [];
  let head = 0;
  for (let i = 0; i < length; i++) {
    while (deque.length > head && need[deque[deque.length - 1]] >= need[i]) deque.pop();
    deque.push(i);
    const windowStart = i - lookahead;
    while (deque[head] < windowStart) head++;
    // ahead[j] for j = i - lookahead takes the minimum over [j, i]
    if (i >= lookahead) ahead[i - lookahead] = need[deque[head]];
  }
  for (let j = Math.max(0, length - lookahead); j < length; j++) {
    let m = 1;
    for (let k = j; k < length; k++) if (need[k] < m) m = need[k];
    ahead[j] = m;
  }
  let env = state.envelope;
  for (let i = 0; i < length; i++) {
    const target = ahead[i];
    env = target < env ? target : target + (env - target) * releaseCoef;
    const g = gain * env;
    for (const ch of channels) ch[i] *= g;
  }
  return { envelope: env };
}
