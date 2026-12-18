/**
 * JoyVASA audio → motion coefficients (ported from Timeline Studio joyvasa.worker).
 */

import type { OrtWebGpuModule } from "../../browser-ai/ort-asyncify";
import { fetchModelBytes, JOYVASA_AUDIO_PARTS, JOYVASA_FILES } from "./model-pack";

type OrtSession = Awaited<ReturnType<OrtWebGpuModule["InferenceSession"]["create"]>>;

function tensor(ort: OrtWebGpuModule, data: Float32Array, dims: number[]) {
  return new ort.Tensor("float32", data, dims);
}

function reflectPadOnce(input: Float32Array, amount: number): Float32Array {
  const output = new Float32Array(input.length + amount * 2);
  output.set(input, amount);
  for (let i = 0; i < amount; i += 1) {
    output[amount - 1 - i] = input[i + 1] ?? input[0];
    output[amount + input.length + i] = input[input.length - 2 - i] ?? input[input.length - 1];
  }
  return output;
}

function prepareWindow(samples: Float32Array): Float32Array {
  const source = new Float32Array(64_000);
  source.set(samples.subarray(0, Math.min(samples.length, source.length)));
  return reflectPadOnce(reflectPadOnce(source, 20), 20);
}

function makeGaussian(seed = 0x6a09e667) {
  let state = seed >>> 0;
  let spare: number | null = null;
  const uniform = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) + 1) / 4294967297;
  };
  return () => {
    if (spare !== null) {
      const value = spare;
      spare = null;
      return value;
    }
    const radius = Math.sqrt(-2 * Math.log(uniform()));
    const angle = Math.PI * 2 * uniform();
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  };
}

function randomNormal(length: number, gaussian: () => number): Float32Array {
  const values = new Float32Array(length);
  for (let i = 0; i < length; i += 1) values[i] = gaussian();
  return values;
}

function repeatRows(values: Float32Array, rows: number, width: number): Float32Array {
  const output = new Float32Array(rows * width);
  for (let row = 0; row < rows; row += 1) output.set(values, row * width);
  return output;
}

async function sampleMotion(
  ort: OrtWebGpuModule,
  denoiser: OrtSession,
  audioFeatures: Float32Array,
  conditioning: Float32Array,
  schedule: Float32Array,
  onStep?: (step: number, total: number) => void,
  aborted?: () => boolean,
): Promise<Float32Array> {
  const startAudio = conditioning.subarray(0, 2560);
  const startMotion = conditioning.subarray(2560, 3290);
  const nullAudio = conditioning.subarray(3290, 3546);
  const audioBatch = new Float32Array(2 * 100 * 256);
  audioBatch.set(repeatRows(nullAudio, 100, 256), 0);
  audioBatch.set(audioFeatures, 100 * 256);
  const previousMotion = new Float32Array(2 * 10 * 73);
  previousMotion.set(startMotion, 0);
  previousMotion.set(startMotion, startMotion.length);
  const previousAudio = new Float32Array(2 * 10 * 256);
  previousAudio.set(startAudio, 0);
  previousAudio.set(startAudio, startAudio.length);
  const gaussian = makeGaussian();
  let motion = randomNormal(100 * 73, gaussian);

  for (let step = 50; step >= 1; step -= 1) {
    if (aborted?.()) throw new Error("Aborted");
    const motionBatch = new Float32Array(motion.length * 2);
    motionBatch.set(motion, 0);
    motionBatch.set(motion, motion.length);
    const feeds = {
      motion: tensor(ort, motionBatch, [2, 100, 73]),
      audio: tensor(ort, audioBatch, [2, 100, 256]),
      previous_motion: tensor(ort, previousMotion, [2, 10, 73]),
      previous_audio: tensor(ort, previousAudio, [2, 10, 256]),
      step: new ort.Tensor("int64", BigInt64Array.from([BigInt(step), BigInt(step)]), [2]),
    };
    let result: Record<string, { data: Float32Array; dispose?: () => void }>;
    try {
      result = (await denoiser.run(feeds)) as Record<
        string,
        { data: Float32Array; dispose?: () => void }
      >;
    } finally {
      for (const t of Object.values(feeds)) {
        try {
          (t as { dispose?: () => void }).dispose?.();
        } catch {
          /* ignore */
        }
      }
    }
    const prediction = (result.motion_prediction as { data: Float32Array }).data;
    try {
      const target = new Float32Array(motion.length);
      const unconditionalOffset = 10 * 73;
      const conditionalOffset = 110 * 73 + unconditionalOffset;
      for (let i = 0; i < target.length; i += 1) {
        const base = prediction[unconditionalOffset + i];
        target[i] = base + 1.15 * (prediction[conditionalOffset + i] - base);
      }
      const alpha = schedule[step * 2];
      const alphaBar = schedule[step * 2 + 1];
      const alphaBarPrevious = schedule[(step - 1) * 2 + 1];
      const beta = 1 - alpha;
      const c0 = ((1 - alphaBarPrevious) * Math.sqrt(alpha)) / (1 - alphaBar);
      const c1 = (beta * Math.sqrt(alphaBarPrevious)) / (1 - alphaBar);
      const sigma = Math.sqrt(((1 - alphaBarPrevious) / (1 - alphaBar)) * beta);
      const noise = step > 1 ? randomNormal(motion.length, gaussian) : null;
      const next = new Float32Array(motion.length);
      for (let i = 0; i < next.length; i += 1) {
        next[i] = c0 * motion[i] + c1 * target[i] + (noise ? sigma * noise[i] : 0);
      }
      motion = next;
    } finally {
      for (const v of Object.values(result)) {
        try {
          v.dispose?.();
        } catch {
          /* ignore */
        }
      }
    }
    onStep?.(51 - step, 50);
  }
  return motion;
}

export interface JoyVasaRuntime {
  audioSession: OrtSession;
  denoiserSession: OrtSession;
  conditioning: Float32Array;
  schedule: Float32Array;
  release: () => void;
}

export async function loadJoyVasaRuntime(
  ort: OrtWebGpuModule,
  modelBaseUrl: string,
  onProgress?: (msg: string, pct: number) => void,
): Promise<JoyVasaRuntime> {
  const create = async (bytes: ArrayBuffer, label: string) => {
    onProgress?.(`Init ${label}…`, 40);
    return ort.InferenceSession.create(bytes, {
      executionProviders: [{ name: "webgpu", preferredLayout: "NHWC" }],
      graphOptimizationLevel: "all",
    });
  };

  let audioBytes: ArrayBuffer;
  try {
    audioBytes = await fetchModelBytes(modelBaseUrl, JOYVASA_AUDIO_PARTS, (loaded, msg) =>
      onProgress?.(msg, 10 + Math.min(25, Math.round(loaded / 1e7))),
    );
  } catch {
    audioBytes = await fetchModelBytes(modelBaseUrl, JOYVASA_FILES.hubertAlias, (_, msg) =>
      onProgress?.(msg, 20),
    );
  }

  // Do NOT fall back to joyvasa_motion.onnx — that is a different graph.
  const denoiserBytes = await fetchModelBytes(modelBaseUrl, JOYVASA_FILES.denoiser);

  const conditioningBytes = await fetchModelBytes(modelBaseUrl, JOYVASA_FILES.conditioning);
  const scheduleBytes = await fetchModelBytes(modelBaseUrl, JOYVASA_FILES.schedule);

  // Serial session create (ORT rejects concurrent WebGPU EP init)
  const audioSession = await create(audioBytes, "JoyVASA HuBERT");
  const denoiserSession = await create(denoiserBytes, "JoyVASA motion");

  return {
    audioSession,
    denoiserSession,
    conditioning: new Float32Array(conditioningBytes),
    schedule: new Float32Array(scheduleBytes),
    release: () => {
      try {
        audioSession.release();
      } catch {
        /* ignore */
      }
      try {
        denoiserSession.release();
      } catch {
        /* ignore */
      }
    },
  };
}

export async function generateJoyVasaMotion(
  ort: OrtWebGpuModule,
  runtime: JoyVasaRuntime,
  audioSamples: Float32Array,
  onProgress?: (msg: string, pct: number) => void,
  aborted?: () => boolean,
): Promise<Float32Array> {
  onProgress?.("JoyVASA: prepare audio window…", 45);
  const window = prepareWindow(audioSamples);
  const audioResult = await runtime.audioSession.run({
    audio_padded: tensor(ort, window, [1, 64_080]),
  });
  const features = (audioResult.audio_features as { data: Float32Array }).data;
  onProgress?.("JoyVASA: motion diffusion…", 50);
  return sampleMotion(
    ort,
    runtime.denoiserSession,
    features,
    runtime.conditioning,
    runtime.schedule,
    (cur, total) => onProgress?.(`JoyVASA motion step ${cur}/${total}`, 50 + Math.round((cur / total) * 25)),
    aborted,
  );
}

/** Decode mono PCM float32 @ 16 kHz for JoyVASA windows. */
export async function decodeMonoPcm16k(
  audioBlob: Blob,
): Promise<{ samples: Float32Array; duration: number }> {
  const probe = new OfflineAudioContext(1, 1, 16000);
  const decoded = await probe.decodeAudioData(await audioBlob.arrayBuffer());
  const duration = decoded.duration;
  const length = Math.max(1, Math.ceil(duration * 16000));
  const offline = new OfflineAudioContext(1, length, 16000);
  const mix = offline.createBuffer(1, decoded.length, decoded.sampleRate);
  const ch = mix.getChannelData(0);
  for (let c = 0; c < decoded.numberOfChannels; c++) {
    const data = decoded.getChannelData(c);
    for (let i = 0; i < data.length; i++) ch[i] += data[i] / decoded.numberOfChannels;
  }
  const src = offline.createBufferSource();
  src.buffer = mix;
  src.connect(offline.destination);
  src.start();
  const rendered = await offline.startRendering();
  return { samples: rendered.getChannelData(0).slice(), duration };
}
