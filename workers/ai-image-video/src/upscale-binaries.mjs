/**
 * Disk presence for the Real-ESRGAN ncnn sidecar. Same shape as
 * livestreamBinariesPresent — probe and /readyz read this, not Comfy.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

export function upscaleBinPath() {
	return process.env.REALESRGAN_BIN || "/opt/realesrgan/realesrgan-ncnn-vulkan";
}

export function upscaleModelsDir() {
	return process.env.REALESRGAN_MODELS || "/opt/realesrgan/models";
}

export function upscaleModelFiles(model = "realesr-animevideov3", scale = 2) {
	const dir = upscaleModelsDir();
	if (model === "realesr-animevideov3") {
		return [
			join(dir, `realesr-animevideov3-x${scale}.bin`),
			join(dir, `realesr-animevideov3-x${scale}.param`),
		];
	}
	return [join(dir, `${model}.bin`), join(dir, `${model}.param`)];
}

export function upscaleBinariesPresent() {
	if (!existsSync(upscaleBinPath())) return false;
	const video2 = upscaleModelFiles("realesr-animevideov3", 2);
	const plus = upscaleModelFiles("realesrgan-x4plus", 4);
	return video2.every((p) => existsSync(p)) || plus.every((p) => existsSync(p));
}
