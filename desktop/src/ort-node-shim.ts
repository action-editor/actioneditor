/**
 * `onnxruntime-node` for the box code the job host runs (comfy-jobs-host.ts):
 * the app ships no native ONNX runtime (Electron is its only runtime
 * dependency), so the box helpers' small models (YuNet, AuraFace, YOLOS-tiny,
 * DINOv2-small) run on onnxruntime-web's WebAssembly build, on the CPU, as the
 * editor tab runs them. scripts/desktop/build-main.mjs aliases the import here
 * and copies the .wasm beside the bundle.
 *
 * The box asks for CUDA or "cpu" and passes a file path; here every session is
 * WebAssembly and the file is read first.
 */
import fs from "node:fs";
import path from "node:path";
import * as web from "onnxruntime-web";

web.env.wasm.numThreads = 1;
// Packaged, dist/ort is unpacked beside the asar archive (electron-builder.yml asarUnpack).
web.env.wasm.wasmPaths = `${path.join(__dirname.replace(/app\.asar(?=$|[\\/])/, "app.asar.unpacked"), "ort")}${path.sep}`;

export const Tensor = web.Tensor;
export const env = web.env;

export const InferenceSession = {
	create(source: string | Uint8Array, options: web.InferenceSession.SessionOptions = {}) {
		const bytes = typeof source === "string" ? new Uint8Array(fs.readFileSync(source)) : source;
		return web.InferenceSession.create(bytes, { ...options, executionProviders: ["wasm"] });
	},
};

export default { Tensor, env, InferenceSession };
