/**
 * Stands in for the renderer in worker-generate.spec.ts: everything a Generate run does around it
 * (reading the pipeline, expanding rows and clips, creating each video's template, the upload and
 * the queue) stays real. A render is a few bytes that pass the render check.
 */

let loaded = "";

export async function loadTemplateIntoStore({ templateId }: { templateId: string }): Promise<void> {
	loaded = templateId;
}
export async function waitForEditorReady(): Promise<void> {}
export async function hydrateProjectMediaBlobs(): Promise<void> {}
let landed = "";
export async function landFinishedAiRecipes(): Promise<void> {
	landed = loaded;
}
/** Every video whose template is named here has a picture that cannot be loaded. */
export async function requirePictures(): Promise<void> {
	if (landed !== loaded) throw new Error("Asked before the finished AI pictures were in their places.");
	const lost = (window as unknown as { __noPicture?: string[] }).__noPicture ?? [];
	if (lost.includes(loaded)) throw new Error("Cannot export: 1 picture(s) could not be loaded (none.png).");
}
export async function addSubtitlesToProject(): Promise<void> {}
export { fontsMissingWarning } from "../../lib/fonts/web-fonts";
export async function ensureWebFonts(): Promise<void> {}
export const SOCIAL_LOUDNESS = undefined;

export async function reframeClipToRatios(opts: { sourceVideoUrl: string; startSec: number; endSec: number; ratios: Array<{ id: string }> }) {
	const span = `${opts.startSec}-${opts.endSec}`;
	return {
		urlsByRatio: Object.fromEntries(opts.ratios.map((r) => [r.id, `${opts.sourceVideoUrl}?cut=${span}&ratio=${r.id}`])),
		durationSec: opts.endSec - opts.startSec,
		framing: [],
	};
}

const SECONDS = 10;
export async function exportWithFallback(width: number, height: number) {
	return {
		blob: new Blob([loaded], { type: "video/mp4" }),
		effectiveWidth: width,
		effectiveHeight: height,
		effectiveFrameRate: 30,
		effectiveBitrateKbps: 8000,
		scale: 1,
		requested: { width, height, frameRate: 30 },
		capped: false,
		capReasons: [],
		videoDurationSec: SECONDS,
		attempts: [],
		stats: { framesRendered: SECONDS * 30 },
	};
}
/** Every video whose template is named here comes out black. */
export async function probeRenderedVideo(blob: Blob) {
	const black = (window as unknown as { __black?: string[] }).__black ?? [];
	const luma = black.includes(await blob.text()) ? { mean: 0, max: 0 } : { mean: 120, max: 240 };
	return {
		durationSec: SECONDS,
		frames: Array.from({ length: 6 }, (_, time) => ({ time, ...luma })),
		audio: { hasTrack: true, peak: 0.5, rms: 0.1 },
	};
}
export async function exportAndUpload(opts: { templateId: string; onProgress: (s: { phase?: string; fileUrl?: string }) => void }): Promise<void> {
	opts.onProgress({ phase: "Uploading…", fileUrl: `https://files.test/${opts.templateId}.mp4` });
}
