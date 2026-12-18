/**
 * Timeline Studio / OpenReel talking-portrait model pack resolution.
 * Supports chunked HF parts and simplified single-file aliases.
 */

import { TALKING_PORTRAIT_MODEL_FILES } from "../../browser-ai/model-bases";
import {
  ensureCachedModel,
  loadModelManifest,
  probeModelUrl,
} from "../../browser-ai/model-cache";

export type PackKind = "timeline-studio" | "simplified" | "none";

/** JoyVASA audio (HuBERT) can be single file or 50MB parts. */
export const JOYVASA_AUDIO_PARTS = [
  "joyvasa-audio.onnx.part-aa",
  "joyvasa-audio.onnx.part-ab",
  "joyvasa-audio.onnx.part-ac",
  "joyvasa-audio.onnx.part-ad",
  "joyvasa-audio.onnx.part-ae",
  "joyvasa-audio.onnx.part-af",
  "joyvasa-audio.onnx.part-ag",
  "joyvasa-audio.onnx.part-ah",
] as const;

export const JOYVASA_FILES = {
  denoiser: "joyvasa-denoiser.onnx",
  conditioning: "joyvasa-conditioning.bin",
  schedule: "joyvasa-schedule.bin",
  template: "joyvasa-motion-template.json",
  /** Simplified alias from OpenReel manifest */
  hubertAlias: TALKING_PORTRAIT_MODEL_FILES.joyvasaHubert,
  motionAlias: TALKING_PORTRAIT_MODEL_FILES.joyvasaMotion,
} as const;

export const LP_WEBGPU_FILES = {
  appearance: "liveportrait-appearance_feature_extractor.onnx",
  motionParts: [
    "liveportrait-motion-extractor.onnx.part-aa",
    "liveportrait-motion-extractor.onnx.part-ab",
    "liveportrait-motion-extractor.onnx.part-ac",
  ] as const,
  stitching: "liveportrait-stitching.onnx",
  generatorPreviewParts: [
    "liveportrait-generator-preview-fp16.onnx.part-aa",
    "liveportrait-generator-preview-fp16.onnx.part-ab",
    "liveportrait-generator-preview-fp16.onnx.part-ac",
    "liveportrait-generator-preview-fp16.onnx.part-ad",
    "liveportrait-generator-preview-fp16.onnx.part-ae",
  ] as const,
  generatorQualityParts: [
    "liveportrait-generator-quality-fp16.onnx.part-aa",
    "liveportrait-generator-quality-fp16.onnx.part-ab",
    "liveportrait-generator-quality-fp16.onnx.part-ac",
    "liveportrait-generator-quality-fp16.onnx.part-ad",
    "liveportrait-generator-quality-fp16.onnx.part-ae",
  ] as const,
  /** Simplified aliases */
  appearanceAlias: TALKING_PORTRAIT_MODEL_FILES.lpAppearance,
  motionAlias: TALKING_PORTRAIT_MODEL_FILES.lpMotion,
  warpingAlias: TALKING_PORTRAIT_MODEL_FILES.lpWarping,
  spadeAlias: TALKING_PORTRAIT_MODEL_FILES.lpSpade,
} as const;

export async function resolvePackKind(modelBaseUrl: string): Promise<PackKind> {
  const base = modelBaseUrl.replace(/\/$/, "");
  const hasDenoiser = await probeModelUrl(`${base}/${JOYVASA_FILES.denoiser}`);
  const hasAudio =
    (await probeModelUrl(`${base}/${JOYVASA_AUDIO_PARTS[0]}`)) ||
    (await probeModelUrl(`${base}/${JOYVASA_FILES.hubertAlias}`));
  const hasLp =
    (await probeModelUrl(`${base}/${LP_WEBGPU_FILES.appearance}`)) ||
    (await probeModelUrl(`${base}/${LP_WEBGPU_FILES.appearanceAlias}`));
  if (hasDenoiser && hasAudio && hasLp) return "timeline-studio";

  const simplified = [
    JOYVASA_FILES.hubertAlias,
    JOYVASA_FILES.motionAlias,
    JOYVASA_FILES.conditioning,
    JOYVASA_FILES.schedule,
    JOYVASA_FILES.template,
    LP_WEBGPU_FILES.appearanceAlias,
    LP_WEBGPU_FILES.spadeAlias,
  ];
  const ok = await Promise.all(simplified.map((f) => probeModelUrl(`${base}/${f}`)));
  if (ok.every(Boolean)) return "simplified";
  return "none";
}

/** Concatenate chunked parts (or a single file) into one ArrayBuffer. */
export async function fetchModelBytes(
  baseUrl: string,
  files: string | readonly string[],
  onProgress?: (loaded: number, message: string) => void,
): Promise<ArrayBuffer> {
  const base = baseUrl.replace(/\/$/, "");
  const list = Array.isArray(files) ? [...files] : [files];
  const parts: Uint8Array[] = [];
  let loaded = 0;
  const objectUrls: string[] = [];
  try {
    for (const file of list) {
      const url = `${base}/${file}`;
      onProgress?.(loaded, `Downloading ${file}…`);
      // Cache Storage for multi-GB ONNX so subsequent sessions skip the network.
      const cachedUrl = await ensureCachedModel("talking-portrait", url, (p) => {
        onProgress?.(loaded + (p.bytesDownloaded || 0), p.message || `Caching ${file}…`);
      });
      if (cachedUrl.startsWith("blob:")) objectUrls.push(cachedUrl);
      const res = await fetch(cachedUrl);
      if (!res.ok) throw new Error(`Model fetch failed (${res.status}): ${file}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      parts.push(buf);
      loaded += buf.byteLength;
      onProgress?.(loaded, `Downloaded ${file}`);
    }
  } finally {
    for (const u of objectUrls) {
      try {
        URL.revokeObjectURL(u);
      } catch {
        /* ignore */
      }
    }
  }
  if (parts.length === 1) {
    // Uint8Array.buffer is ArrayBufferLike (ArrayBuffer | SharedArrayBuffer); copy to a definite ArrayBuffer.
    return parts[0].slice().buffer as ArrayBuffer;
  }
  const total = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out.buffer as ArrayBuffer;
}

/** Fallbacks used when the pack ships no manifest `perf` block. */
const DEFAULT_SPADE_SIZE = { preview: 256, quality: 512 } as const;

/**
 * Spatial size the SPADE generator expects, from the manifest `perf` block.
 * Driving this from the manifest keeps the quality toggle honest: a pack whose
 * quality weights are still 256 reports 256 instead of silently claiming 512.
 */
export async function resolveSpadeSize(
  baseUrl: string,
  quality: "preview" | "quality",
): Promise<number> {
  const manifest = await loadModelManifest(baseUrl);
  const perf = manifest?.perf as Record<string, unknown> | undefined;
  const key = quality === "quality" ? "qualitySize" : "previewSize";
  const value = perf?.[key];
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  return DEFAULT_SPADE_SIZE[quality];
}

/**
 * SHA-256 (first 16 hex) of the WebGPU-rewritten SPADE generators that the
 * chunked liveportrait-webgpu parts join into, at the pack's pinned revision
 * (manifest.revision a201b681…). The manifest lists them
 * (webgpuSpadeGeneratorSha256Prefixes); these are kept for a mirror still
 * serving the older manifest, whose single prefix (03defe3d…) matched neither
 * generator, so every portrait fell back to lite.
 */
export const KNOWN_WEBGPU_SPADE_SHA256_PREFIXES = {
  preview: "5fdb50d2fdaf1d52",
  quality: "1b4630bfbe499dd1",
} as const;

/** The generator hashes a manifest names: its list, and the older single field. */
export function manifestSpadePrefixes(manifest: Record<string, unknown> | null | undefined): string[] {
  const out: string[] = [];
  const list = manifest?.webgpuSpadeGeneratorSha256Prefixes;
  if (Array.isArray(list)) for (const p of list) if (typeof p === "string" && p) out.push(p);
  const one = manifest?.webgpuSpadeGeneratorSha256Prefix;
  if (typeof one === "string" && one) out.push(one);
  return out;
}

/** True when a generator's SHA-256 (hex) starts with one of the manifest's prefixes or a known WebGPU generator's. */
export function spadeGeneratorShaAccepted(hex: string, manifestPrefixes: string | readonly string[]): boolean {
  const named = typeof manifestPrefixes === "string" ? [manifestPrefixes] : manifestPrefixes;
  return [...named, ...Object.values(KNOWN_WEBGPU_SPADE_SHA256_PREFIXES)].some((p) =>
    hex.startsWith(p.slice(0, Math.min(16, p.length))),
  );
}

/** Verify the SPADE generator's SHA-256 against the manifest's prefixes, when it names any. */
export async function verifySpadeGeneratorSha(
  baseUrl: string,
  bytes: ArrayBuffer,
): Promise<void> {
  const manifest = await loadModelManifest(baseUrl);
  const expected = manifestSpadePrefixes(manifest as Record<string, unknown> | null);
  if (expected.length === 0) return;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (!spadeGeneratorShaAccepted(hex, expected)) {
    throw new Error(
      `SPADE generator SHA mismatch (got ${hex.slice(0, 16)}…, expected prefix ${expected.map((p) => p.slice(0, 16)).join("… or ")}…)`,
    );
  }
}
