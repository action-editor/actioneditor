/**
 * LivePortrait WebGPU frame render (ported from Timeline Studio liveportrait.worker).
 * Expects rewritten SPADE/generator graphs (SHA-256 prefixes in the pack manifest).
 */

import type { OrtWebGpuModule } from "../../browser-ai/ort-asyncify";
import {
  fetchModelBytes,
  JOYVASA_FILES,
  LP_WEBGPU_FILES,
  resolveSpadeSize,
  verifySpadeGeneratorSha,
} from "./model-pack";

type OrtSession = Awaited<ReturnType<OrtWebGpuModule["InferenceSession"]["create"]>>;
type OrtTensor = InstanceType<OrtWebGpuModule["Tensor"]>;

function tensor(ort: OrtWebGpuModule, data: Float32Array, dims: number[]) {
  return new ort.Tensor("float32", data, dims);
}

function multiply3x3(a: Float32Array, b: Float32Array): Float32Array {
  const out = new Float32Array(9);
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      out[row * 3 + col] =
        a[row * 3] * b[col] + a[row * 3 + 1] * b[3 + col] + a[row * 3 + 2] * b[6 + col];
    }
  }
  return out;
}

function transpose3x3(value: Float32Array): Float32Array {
  return new Float32Array([
    value[0], value[3], value[6],
    value[1], value[4], value[7],
    value[2], value[5], value[8],
  ]);
}

function rotationMatrix(pitchDegree: number, yawDegree: number, rollDegree: number): Float32Array {
  const x = (pitchDegree * Math.PI) / 180;
  const y = (yawDegree * Math.PI) / 180;
  const z = (rollDegree * Math.PI) / 180;
  const rx = new Float32Array([1, 0, 0, 0, Math.cos(x), -Math.sin(x), 0, Math.sin(x), Math.cos(x)]);
  const ry = new Float32Array([Math.cos(y), 0, Math.sin(y), 0, 1, 0, -Math.sin(y), 0, Math.cos(y)]);
  const rz = new Float32Array([Math.cos(z), -Math.sin(z), 0, Math.sin(z), Math.cos(z), 0, 0, 0, 1]);
  const value = multiply3x3(rz, multiply3x3(ry, rx));
  return new Float32Array([
    value[0], value[3], value[6],
    value[1], value[4], value[7],
    value[2], value[5], value[8],
  ]);
}

function headposeDegree(logits: Float32Array): number {
  let max = -Infinity;
  for (const value of logits) max = Math.max(max, value);
  let sum = 0;
  let weighted = 0;
  for (let i = 0; i < logits.length; i += 1) {
    const value = Math.exp(logits[i] - max);
    sum += value;
    weighted += value * i;
  }
  return (weighted / sum) * 3 - 97.5;
}

function transformKeypoints(motion: Record<string, { data: Float32Array }>): Float32Array {
  const rotation = rotationMatrix(
    headposeDegree(motion.pitch.data),
    headposeDegree(motion.yaw.data),
    headposeDegree(motion.roll.data),
  );
  const out = new Float32Array(63);
  for (let point = 0; point < 21; point += 1) {
    const offset = point * 3;
    for (let axis = 0; axis < 3; axis += 1) {
      out[offset + axis] =
        motion.scale.data[0] *
        (motion.kp.data[offset] * rotation[axis] +
          motion.kp.data[offset + 1] * rotation[3 + axis] +
          motion.kp.data[offset + 2] * rotation[6 + axis] +
          motion.exp.data[offset + axis]);
    }
    out[offset] += motion.t.data[0];
    out[offset + 1] += motion.t.data[1];
  }
  return out;
}

type MotionTemplate = Record<string, number | number[]>;

function templateValue(template: MotionTemplate, key: string, index = 0): number {
  const v = template[key];
  return Array.isArray(v) ? (v[index] as number) : (v as number);
}

function decodeJoyVasaFrame(
  coefficients: Float32Array,
  frame: number,
  template: MotionTemplate,
): {
  exp: Float32Array;
  scale: number;
  translation: Float32Array;
  rotation: Float32Array;
} {
  const offset = frame * 73;
  const exp = new Float32Array(63);
  const meanExp = template.mean_exp as number[];
  const stdExp = template.std_exp as number[];
  for (let i = 0; i < 63; i += 1) exp[i] = coefficients[offset + i] * stdExp[i] + meanExp[i];
  const interpolate = (key: string, value: number, index = 0) =>
    value * (templateValue(template, `max_${key}`, index) - templateValue(template, `min_${key}`, index)) +
    templateValue(template, `min_${key}`, index);
  const scale = interpolate("scale", coefficients[offset + 63]);
  const translation = new Float32Array(3);
  for (let i = 0; i < 3; i += 1) translation[i] = interpolate("t", coefficients[offset + 64 + i], i);
  const pitch = interpolate("pitch", coefficients[offset + 67]);
  const yaw = interpolate("yaw", coefficients[offset + 68]);
  const roll = interpolate("roll", coefficients[offset + 69]);
  return { exp, scale, translation, rotation: rotationMatrix(pitch, yaw, roll) };
}

function buildDrivingKeypoints(
  motion: Record<string, { data: Float32Array }>,
  driving: ReturnType<typeof decodeJoyVasaFrame>,
  initialDriving: ReturnType<typeof decodeJoyVasaFrame>,
): Float32Array {
  const sourceRotation = rotationMatrix(
    headposeDegree(motion.pitch.data),
    headposeDegree(motion.yaw.data),
    headposeDegree(motion.roll.data),
  );
  const relativeRotation = multiply3x3(
    multiply3x3(driving.rotation, transpose3x3(initialDriving.rotation)),
    sourceRotation,
  );
  const lipPoints = new Set([6, 12, 14, 17, 19, 20]);
  const output = new Float32Array(63);
  for (let point = 0; point < 21; point += 1) {
    const base = point * 3;
    for (let axis = 0; axis < 3; axis += 1) {
      const relativeExpression =
        motion.exp.data[base + axis] + driving.exp[base + axis] - initialDriving.exp[base + axis];
      const expression = lipPoints.has(point) ? driving.exp[base + axis] : relativeExpression;
      const canonical =
        motion.kp.data[base] * relativeRotation[axis] +
        motion.kp.data[base + 1] * relativeRotation[3 + axis] +
        motion.kp.data[base + 2] * relativeRotation[6 + axis];
      output[base + axis] =
        motion.scale.data[0] * (driving.scale / initialDriving.scale) * (canonical + expression);
    }
    output[base] += motion.t.data[0] + driving.translation[0] - initialDriving.translation[0];
    output[base + 1] += motion.t.data[1] + driving.translation[1] - initialDriving.translation[1];
  }
  return output;
}

function selectAdaptiveMotionFrames(
  coefficients: Float32Array,
  duration: number,
  maximumFps: number,
): number[] {
  const lastFrame = Math.min(99, Math.max(1, Math.round(duration * 25)));
  const mandatoryGap = 25;
  const selected = new Set([0, lastFrame]);
  for (let frame = mandatoryGap; frame < lastFrame; frame += mandatoryGap) selected.add(frame);

  const candidates: Array<{ frame: number; energy: number }> = [];
  for (let frame = 1; frame < lastFrame; frame += 1) {
    const offset = frame * 73;
    const previous = (frame - 1) * 73;
    let squared = 0;
    for (let index = 0; index < 63; index += 1) {
      const delta = coefficients[offset + index] - coefficients[previous + index];
      squared += delta * delta;
    }
    for (let index = 67; index < 70; index += 1) {
      const delta = coefficients[offset + index] - coefficients[previous + index];
      squared += delta * delta * 0.2;
    }
    candidates.push({ frame, energy: Math.sqrt(squared / 63) });
  }
  const energies = candidates.map(({ energy }) => energy).sort((a, b) => a - b);
  const threshold = energies[Math.floor(energies.length * 0.62)] || 0;
  const maximumCount = Math.max(selected.size, Math.ceil(duration * maximumFps) + 1);
  for (const candidate of candidates.sort((a, b) => b.energy - a.energy)) {
    if (selected.size >= maximumCount || candidate.energy < threshold) break;
    const separated = [...selected].every((frame) => Math.abs(frame - candidate.frame) >= 8);
    if (separated) selected.add(candidate.frame);
  }
  return [...selected].sort((a, b) => a - b);
}

async function preprocessPortrait(
  ort: OrtWebGpuModule,
  blob: Blob,
  targetSize = 256,
): Promise<OrtTensor> {
  const bitmap = await createImageBitmap(blob);
  const size = Math.min(bitmap.width, bitmap.height);
  const sx = Math.max(0, (bitmap.width - size) / 2);
  const sy = Math.max(0, (bitmap.height - size) / 2 - size * 0.125);
  const canvas = new OffscreenCanvas(targetSize, targetSize);
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.clearRect(0, 0, targetSize, targetSize);
  context.drawImage(bitmap, sx, sy, size, size, 0, 0, targetSize, targetSize);
  bitmap.close();
  const rgba = context.getImageData(0, 0, targetSize, targetSize).data;
  const plane = targetSize * targetSize;
  const chw = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i += 1) {
    const alpha = rgba[i * 4 + 3] / 255;
    chw[i] = (rgba[i * 4] / 255) * alpha;
    chw[plane + i] = (rgba[i * 4 + 1] / 255) * alpha;
    chw[plane * 2 + i] = (rgba[i * 4 + 2] / 255) * alpha;
  }
  return tensor(ort, chw, [1, 3, targetSize, targetSize]);
}

function frameToBitmap(data: Float32Array, dims: number[]): ImageBitmap {
  const height = dims[2] ?? 256;
  const width = dims[3] ?? 256;
  const plane = width * height;
  const rgba = new Uint8ClampedArray(plane * 4);
  for (let i = 0; i < plane; i += 1) {
    rgba[i * 4] = Math.round(Math.max(0, Math.min(1, data[i])) * 255);
    rgba[i * 4 + 1] = Math.round(Math.max(0, Math.min(1, data[plane + i])) * 255);
    rgba[i * 4 + 2] = Math.round(Math.max(0, Math.min(1, data[plane * 2 + i])) * 255);
    rgba[i * 4 + 3] = 255;
  }
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d")!.putImageData(new ImageData(rgba, width, height), 0, 0);
  return canvas.transferToImageBitmap();
}

export interface LivePortraitRuntime {
  appearance: OrtSession;
  motion: OrtSession;
  stitching: OrtSession;
  generator: OrtSession;
  template: MotionTemplate;
  quality: "preview" | "quality";
  /** Input/output spatial size for SPADE, from the manifest `perf` block. */
  size: number;
  release: () => void;
}

export async function loadLivePortraitRuntime(
  ort: OrtWebGpuModule,
  modelBaseUrl: string,
  quality: "preview" | "quality",
  onProgress?: (msg: string, pct: number) => void,
): Promise<LivePortraitRuntime> {
  const create = async (bytes: ArrayBuffer, label: string, nhwc = false) => {
    onProgress?.(`Init ${label}…`, 70);
    return ort.InferenceSession.create(bytes, {
      executionProviders: [
        nhwc ? { name: "webgpu", preferredLayout: "NHWC" } : "webgpu",
      ],
      graphOptimizationLevel: "all",
    });
  };

  let appearanceBytes: ArrayBuffer;
  try {
    appearanceBytes = await fetchModelBytes(modelBaseUrl, LP_WEBGPU_FILES.appearance);
  } catch {
    appearanceBytes = await fetchModelBytes(modelBaseUrl, LP_WEBGPU_FILES.appearanceAlias);
  }

  let motionBytes: ArrayBuffer;
  try {
    motionBytes = await fetchModelBytes(modelBaseUrl, LP_WEBGPU_FILES.motionParts);
  } catch {
    motionBytes = await fetchModelBytes(modelBaseUrl, LP_WEBGPU_FILES.motionAlias);
  }

  const stitchingBytes = await fetchModelBytes(modelBaseUrl, LP_WEBGPU_FILES.stitching).catch(() =>
    fetchModelBytes(modelBaseUrl, "lp_stitching.onnx"),
  );

  const genParts =
    quality === "quality"
      ? LP_WEBGPU_FILES.generatorQualityParts
      : LP_WEBGPU_FILES.generatorPreviewParts;
  let generatorBytes: ArrayBuffer;
  try {
    generatorBytes = await fetchModelBytes(modelBaseUrl, genParts, (_, msg) => onProgress?.(msg, 65));
  } catch {
    generatorBytes = await fetchModelBytes(modelBaseUrl, LP_WEBGPU_FILES.spadeAlias);
  }
  await verifySpadeGeneratorSha(modelBaseUrl, generatorBytes);

  const templateRes = await fetch(
    `${modelBaseUrl.replace(/\/$/, "")}/${JOYVASA_FILES.template}`,
  );
  if (!templateRes.ok) throw new Error("Missing joyvasa-motion-template.json");
  const template = (await templateRes.json()) as MotionTemplate;

  // Serial creates
  const appearance = await create(appearanceBytes, "LP appearance");
  const motion = await create(motionBytes, "LP motion");
  const stitching = await create(stitchingBytes, "LP stitching");
  const generator = await create(generatorBytes, "LP SPADE/generator", true);

  return {
    appearance,
    motion,
    stitching,
    generator,
    template,
    quality,
    size: await resolveSpadeSize(modelBaseUrl, quality),
    release: () => {
      for (const s of [appearance, motion, stitching, generator]) {
        try {
          s.release();
        } catch {
          /* ignore */
        }
      }
    },
  };
}

export async function renderLivePortraitFrames(
  ort: OrtWebGpuModule,
  runtime: LivePortraitRuntime,
  portraitBlob: Blob,
  motionCoefficients: Float32Array,
  opts: {
    durationSec: number;
    renderFps: number;
    neuralFps?: number;
    aborted?: () => boolean;
    onProgress?: (msg: string, pct: number) => void;
  },
): Promise<ImageBitmap[]> {
  const image = await preprocessPortrait(ort, portraitBlob, runtime.size);
  opts.onProgress?.("LP appearance extract…", 78);
  const feature = (await runtime.appearance.run({ img: image })).output as OrtTensor;
  const sourceMotion = (await runtime.motion.run({ img: image })) as Record<
    string,
    { data: Float32Array }
  >;
  image.dispose?.();

  const source = transformKeypoints(sourceMotion);
  const sourceTensor = tensor(ort, source, [1, 21, 3]);
  const stitchInput = new Float32Array(126);
  const stitchTensor = tensor(ort, stitchInput, [1, 126]);
  const drivingInput = new Float32Array(63);
  const drivingTensor = tensor(ort, drivingInput, [1, 21, 3]);
  const initialDriving = decodeJoyVasaFrame(motionCoefficients, 0, runtime.template);
  const safeDuration = Math.max(0.25, Math.min(12, opts.durationSec));
  const neuralFps = opts.neuralFps ?? (runtime.quality === "quality" ? 4 : 2);
  const motionFrames = selectAdaptiveMotionFrames(motionCoefficients, safeDuration, neuralFps);
  const bitmaps: ImageBitmap[] = [];

  for (let i = 0; i < motionFrames.length; i += 1) {
    if (opts.aborted?.()) throw new Error("Aborted");
    const motionFrame = motionFrames[i];
    opts.onProgress?.(
      `LP SPADE frame ${i + 1}/${motionFrames.length}…`,
      80 + Math.round((i / motionFrames.length) * 15),
    );
    const driving = decodeJoyVasaFrame(motionCoefficients, motionFrame, runtime.template);
    const rawDriving = buildDrivingKeypoints(sourceMotion, driving, initialDriving);
    stitchInput.set(source);
    stitchInput.set(rawDriving, 63);
    const stitchResult = await runtime.stitching.run({ input: stitchTensor });
    drivingInput.set(rawDriving);
    const stitchOut = (stitchResult.output as { data: Float32Array }).data;
    for (let j = 0; j < 63; j += 1) drivingInput[j] += stitchOut[j];
    for (let point = 0; point < 21; point += 1) {
      drivingInput[point * 3] += stitchOut[63];
      drivingInput[point * 3 + 1] += stitchOut[64];
    }
    const generated = await runtime.generator.run({
      feature_3d: feature,
      kp_source: sourceTensor,
      kp_driving: drivingTensor,
    });
    const out = (generated.out || generated.output) as OrtTensor;
    try {
      bitmaps.push(frameToBitmap(new Float32Array(out.data as Float32Array), [...out.dims]));
    } finally {
      try {
        out.dispose?.();
      } catch {
        /* ignore */
      }
      for (const v of Object.values(stitchResult)) {
        try {
          (v as { dispose?: () => void }).dispose?.();
        } catch {
          /* ignore */
        }
      }
    }
  }

  sourceTensor.dispose?.();
  stitchTensor.dispose?.();
  drivingTensor.dispose?.();
  feature.dispose?.();

  // Expand keyframes to renderFps timeline by duplicating (simple hold)
  const targetCount = Math.max(bitmaps.length, Math.ceil(safeDuration * opts.renderFps));
  while (bitmaps.length < targetCount) {
    const last = bitmaps[bitmaps.length - 1];
    const c = new OffscreenCanvas(last.width, last.height);
    c.getContext("2d")!.drawImage(last, 0, 0);
    bitmaps.push(c.transferToImageBitmap());
  }
  return bitmaps;
}
