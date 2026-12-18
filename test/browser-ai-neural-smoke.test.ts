/**
 * Automated smoke for the talking-portrait helpers and the motion warp (no WebGPU / no ONNX weights).
 * Manual Chrome checklist is printed at the end for e2e-verify-neural.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  motionDeltas,
  warpLatentNchw,
} from "../packages/actioneditor-editor/services/browser-i2v/pipeline/motion-warp";
import {
  JOYVASA_AUDIO_PARTS,
  JOYVASA_FILES,
  KNOWN_WEBGPU_SPADE_SHA256_PREFIXES,
  manifestSpadePrefixes,
  LP_WEBGPU_FILES,
  spadeGeneratorShaAccepted,
  verifySpadeGeneratorSha,
} from "../packages/actioneditor-editor/services/browser-talking-portrait/pipeline/model-pack";
import {
  TALKING_PORTRAIT_MODEL_FILES,
} from "../packages/actioneditor-editor/services/browser-ai/model-bases";
import { isGpuDeviceLostMessage } from "../packages/actioneditor-editor/services/browser-talking-portrait/pipeline/gpu-errors";
import { ORT_ASYNCIFY_PUBLIC_DIR } from "../packages/actioneditor-editor/services/browser-ai/ort-asyncify";

// Track C geometric helpers
const deltas = motionDeltas(8, 12, 8);
assert.equal(deltas.length, 8);
assert.equal(deltas[0].dx, 0);
assert.ok(deltas[7].dx > 0);

const latent = new Float32Array(4 * 8 * 8);
latent[0] = 1;
const warped = warpLatentNchw(latent, 4, 8, 8, 1, 0);
assert.equal(warped.length, latent.length);

// Filenames pinned
assert.equal(TALKING_PORTRAIT_MODEL_FILES.lpSpade, "lp_spade_generator.onnx");
assert.equal(JOYVASA_AUDIO_PARTS.length, 8);
assert.equal(JOYVASA_FILES.denoiser, "joyvasa-denoiser.onnx");
assert.ok(LP_WEBGPU_FILES.generatorPreviewParts.length >= 4);
assert.equal(ORT_ASYNCIFY_PUBLIC_DIR, "/lib/ort-asyncify");

// The pack manifest names one generator prefix (03defe3d…) that neither pinned WebGPU generator
// has; the check rejected both, so every portrait fell back to lite. The known ones pass, the
// manifest's still passes, anything else is still refused.
const manifestPrefix = "03defe3d3a391a897ae4ed4059d19ff12c9a3f46f9c605471c365775388bc551";
const pad = (p: string) => p + "0".repeat(64 - p.length);
assert.ok(spadeGeneratorShaAccepted(pad(KNOWN_WEBGPU_SPADE_SHA256_PREFIXES.preview), manifestPrefix));
assert.ok(spadeGeneratorShaAccepted(pad(KNOWN_WEBGPU_SPADE_SHA256_PREFIXES.quality), manifestPrefix));
assert.ok(spadeGeneratorShaAccepted(manifestPrefix, manifestPrefix));
assert.equal(spadeGeneratorShaAccepted(pad("5fdb50d2fdaf1d5"), manifestPrefix), false);
async function spadeVerifyChecks() {
  const realFetch = globalThis.fetch;
  let manifest: Record<string, unknown> = { webgpuSpadeGeneratorSha256Prefix: manifestPrefix };
  globalThis.fetch = (async () => new Response(JSON.stringify(manifest))) as typeof fetch;
  try {
    const bytes = new TextEncoder().encode("not a generator").buffer as ArrayBuffer;
    await assert.rejects(verifySpadeGeneratorSha("https://models.test/tp", bytes), /SPADE generator SHA mismatch/);
    manifest = {};
    await verifySpadeGeneratorSha("https://models.test/tp", bytes);
  } finally {
    globalThis.fetch = realFetch;
  }
}

// A dedicated worker has no OfflineAudioContext: decoding the speech there threw on every run and
// the portrait fell back to lite. The page decodes it to 16 kHz PCM and the worker gets samples.
const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const portraitWorker = src("packages/actioneditor-editor/services/browser-talking-portrait/talking-portrait.worker.ts");
assert.doesNotMatch(portraitWorker, /decodeMonoPcm16k|new OfflineAudioContext|new AudioContext/);
assert.match(portraitWorker, /pcm16k: ArrayBuffer;/);
const portraitClient = src("packages/actioneditor-editor/services/browser-talking-portrait/client.ts");
assert.match(portraitClient, /const pcm = await decodeMonoPcm16k\(speech\.blob\);/);
assert.match(portraitClient, /w\.postMessage\(req, \[imageBuf, req\.pcm16k\]\)/);

// A lost WebGPU device leaves the worker's sessions dead, and every later job in the tab failed at
// once. The client closes that worker (ledger and lock with it) so the next job loads afresh.
assert.ok(isGpuDeviceLostMessage("failed to call OrtRun(). ERROR_CODE: 1, ERROR_MESSAGE: webgpu BufferManager::Download Failed to download data from buffer"));
assert.ok(isGpuDeviceLostMessage("Device was lost before MapAsync completed"));
assert.equal(isGpuDeviceLostMessage("Could not decode the image"), false);
assert.equal(isGpuDeviceLostMessage("aborted"), false);
assert.match(portraitClient, /if \(isGpuDeviceLostMessage\(msg\.message\)\) dropDeadWorker\(w\);/);
assert.match(portraitClient, /function dropDeadWorker\(dead: Worker\): void \{\s+if \(worker !== dead\) return;[\s\S]{0,120}dead\.terminate\(\);\s+noteBrowserAiGone\("talking-portrait"\);/);

// The repo's manifest names the two pinned generators, not the prefix that matched neither.
const packManifest = JSON.parse(src("public/models/browser-talking-portrait/manifest.json")) as Record<string, unknown>;
assert.deepEqual(manifestSpadePrefixes(packManifest), Object.values(KNOWN_WEBGPU_SPADE_SHA256_PREFIXES));
assert.deepEqual(manifestSpadePrefixes({ webgpuSpadeGeneratorSha256Prefix: "abc" }), ["abc"]);
assert.deepEqual(manifestSpadePrefixes({}), []);
assert.equal(spadeGeneratorShaAccepted(pad("ffff"), ["0000"]), false);

spadeVerifyChecks()
  .then(() => console.log("browser-ai-neural-smoke.test.ts: ok"))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
console.log(`
Manual Chrome WebGPU checklist (e2e-verify-neural):
1. Track B with Timeline Studio pack: short talking WebM; lips move with Kokoro audio.
2. Missing models: B lite still succeeds with a clear toast.
3. Image animation in the tab: a camera move over a still, no model loaded.
`);
