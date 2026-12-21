/**
 * Point onnxruntime-web's WebGPU build at the wasm pair vendored under public/.
 *
 * `onnxruntime-web/webgpu` loads `ort-wasm-simd-threaded.asyncify.{mjs,wasm}` —
 * one pair for every track, since 1.23 folded the old JSEP glue into the Asyncify
 * build. Left alone it resolves them relative to whatever URL the bundler gave
 * the importing chunk, a folder of built scripts where no
 * such file exists; ORT then reaches for jsDelivr and, inside a worker, fails
 * with an XMLHttpRequest "Invalid URL" while it is nominally still loading a
 * model. Same-origin also matters on the headless worker, whose datacenter IPs
 * cannot rely on a CDN.
 */

import { absoluteAssetUrl } from "@actioneditor/core/utils/asset-origin";

export const ORT_ASYNCIFY_PUBLIC_DIR = "/lib/ort-asyncify";

export type OrtWebGpuModule = typeof import("onnxruntime-web/webgpu");

/**
 * The directory ORT should prefix its wasm filenames with, as an absolute URL.
 *
 * Absolute, not `/lib/…`: a worker created from a blob or a bundler chunk has no
 * usable base for a root-relative path, which is the case this exists for.
 */
export function ortWebGpuWasmPrefix(origin?: string): string {
  // With an asset origin set the pair comes from there (ORT fetches a
  // cross-origin .mjs itself and imports it from a blob).
  // In the Claude artifact the app's files sit under a path, not at the origin's root, and an
  // import() cannot be redirected there the way a fetch is: its bridge names the root (__AE_ROOT__).
  const artifactRoot = (globalThis as { __AE_ROOT__?: string }).__AE_ROOT__;
  const own = artifactRoot || origin || (typeof self !== "undefined" ? self.location?.origin : "") || "";
  return `${absoluteAssetUrl(ORT_ASYNCIFY_PUBLIC_DIR, own)}/`;
}

/** Point ORT at the matching Asyncify .mjs + .wasm pair (served from public/). */
export function configureOrtAsyncify(ort: OrtWebGpuModule, origin?: string): void {
  const base = ortWebGpuWasmPrefix(origin).replace(/\/$/, "");
  const env = ort.env as {
    wasm: {
      numThreads?: number;
      simd?: boolean;
      wasmPaths?: string | { mjs?: string; wasm?: string };
    };
  };
  env.wasm.numThreads = 1;
  env.wasm.simd = true;
  env.wasm.wasmPaths = {
    mjs: `${base}/ort-wasm-simd-threaded.asyncify.mjs`,
    wasm: `${base}/ort-wasm-simd-threaded.asyncify.wasm`,
  };
}

export async function loadOrtWebGpuAsyncify(origin?: string): Promise<OrtWebGpuModule> {
  const ort = await import("onnxruntime-web/webgpu");
  configureOrtAsyncify(ort, origin);
  return ort;
}
