/**
 * Upscale on this computer (the desktop ComfyUI plan, "Beyond ComfyUI",
 * stage 6): the same Real-ESRGAN ncnn program and models the boxes and the GPU
 * panel run (workers/ai-image-video/src/upscale-job.mjs), downloaded from its
 * upstream release on request and checked against a pinned sha256. It uses
 * Vulkan, so it runs on NVIDIA, AMD, Intel and Apple graphics, with no ComfyUI.
 *
 * Pure: the pins, the model choice, the program's arguments. The size plan is
 * the GPU panel's own (workers/gpu-panel/mcp-jobs.mjs upscalePlan).
 * desktop/src/native/realesrgan.ts downloads and runs it.
 */

export const REALESRGAN_RELEASE = "v0.2.5.0";
export const REALESRGAN_BUILD = "20220424";

export interface RealEsrganAsset {
	url: string;
	sha256: string;
	bytes: number;
	/** The program's name inside the zip. */
	program: string;
}

const asset = (os: "ubuntu" | "windows" | "macos", sha256: string, bytes: number): RealEsrganAsset => ({
	url: `https://github.com/xinntao/Real-ESRGAN/releases/download/${REALESRGAN_RELEASE}/realesrgan-ncnn-vulkan-${REALESRGAN_BUILD}-${os}.zip`,
	sha256,
	bytes,
	program: os === "windows" ? "realesrgan-ncnn-vulkan.exe" : "realesrgan-ncnn-vulkan",
});

const MAC = asset("macos", "e0ad05580abfeb25f8d8fb55aaf7bedf552c375b5b4d9bd3c8d59764d2cc333a", 51_817_124);
const WINDOWS = asset("windows", "abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d", 45_474_481);
const LINUX = asset("ubuntu", "e5aa6eb131234b87c0c51f82b89390f5e3e642b7b70f2b9bbe95b6a285a40c96", 46_931_474);

/**
 * The release zip for this computer, or null. The Mac program is universal;
 * Windows on ARM runs the x64 one under emulation; there is no Linux ARM build.
 * Checked 2026-12-03.
 */
export function realEsrganAssetFor(platform: string, arch: string): RealEsrganAsset | null {
	if (platform === "darwin") return MAC;
	if (platform === "win32" && (arch === "x64" || arch === "arm64")) return WINDOWS;
	if (platform === "linux" && arch === "x64") return LINUX;
	return null;
}

/** The files kept from the zip: the program, the Windows OpenMP runtime beside it, and the models. */
export function keptFromZip(name: string): boolean {
	return /^realesrgan-ncnn-vulkan(\.exe)?$/.test(name) || /^vcomp140\.dll$/i.test(name) || /^models\/[^/]+\.(bin|param)$/.test(name);
}

/** Every model the zip carries, by the name the program takes (`-n`). */
export const REALESRGAN_MODELS = ["realesr-animevideov3", "realesrgan-x4plus", "realesrgan-x4plus-anime"] as const;

/** The panel's limits (workers/ai-image-video/src/upscale-job.mjs). */
export const UPSCALE_MAX_SOURCE_SEC = 45;
export const UPSCALE_MAX_FRAMES = 720;

/**
 * The model and its native scale, as the panel picks them (gpu-panel.mjs
 * chooseUpscaleModel): a photo at 4× takes x4plus, everything else the video
 * model at the nearest scale it has (2, 3 or 4). The exact size is then a
 * plain resize from there.
 */
export function upscaleModelFor(video: boolean, nativeScale: number): { model: string; scale: 2 | 3 | 4 } {
	const scale = nativeScale >= 4 ? 4 : nativeScale >= 3 ? 3 : 2;
	if (!video && scale === 4) return { model: "realesrgan-x4plus", scale: 4 };
	return { model: "realesr-animevideov3", scale };
}

/** The program's arguments: one picture, or a folder of frames into another. */
export function realEsrganArgs(input: string, output: string, model: string, scale: number, modelsDir: string): string[] {
	return ["-i", input, "-o", output, "-n", model, "-s", String(scale), "-m", modelsDir, "-f", "png"];
}

/** A file the job takes as its source: a still or a video. */
export function upscaleSourceKind(type: string, name = ""): "image" | "video" | null {
	const t = type.toLowerCase();
	if (t.startsWith("image/")) return "image";
	if (t.startsWith("video/")) return "video";
	if (/\.(png|jpe?g|webp|bmp)$/i.test(name)) return "image";
	if (/\.(mp4|mov|webm|mkv|m4v)$/i.test(name)) return "video";
	return null;
}

export interface VideoInfo {
	width: number;
	height: number;
	fps: number;
	durationSec: number;
	hasAudio: boolean;
}

/**
 * What `ffmpeg -i <file>` prints about a video (the app ships no ffprobe):
 * the first video stream's size and frame rate, the length, and whether there
 * is sound. Null when there is no video stream.
 */
export function parseFfmpegInfo(stderr: string): VideoInfo | null {
	const video = /Stream #\d+:\d+[^\n]*: Video: [^\n]*/.exec(stderr)?.[0];
	if (!video) return null;
	const size = /, (\d{2,5})x(\d{2,5})[\s,[]/.exec(video);
	if (!size) return null;
	const fps = /, ([\d.]+) fps/.exec(video)?.[1] ?? /, ([\d.]+) tbr/.exec(video)?.[1];
	const d = /Duration: (\d+):(\d+):([\d.]+)/.exec(stderr);
	return {
		width: Number(size[1]),
		height: Number(size[2]),
		fps: Number(fps) > 0 ? Number(fps) : 30,
		durationSec: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0,
		hasAudio: /Stream #\d+:\d+[^\n]*: Audio: /.test(stderr),
	};
}
