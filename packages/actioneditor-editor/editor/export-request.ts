/**
 * What the export dialog hands back to the toolbar.
 *
 * Export used to be video-only: `ExportDialog.onExport` took a
 * `VideoExportSettings` and the toolbar assumed a muxed video file came out the
 * other end. Stills, animated GIFs and audio-only exports do not fit that
 * shape — three of the four skip `createExportWritable` entirely, because the
 * engine hands back a finished blob rather than streaming into a writable — so
 * the callback carries a discriminated union instead.
 */

import type {
	AudioExportSettings,
	GifExportSettings,
	ImageExportSettings,
	VideoExportSettings,
} from "@actioneditor/core";

/** Window event that opens the export window, or closes it with `detail.open: false`. */
export const EXPORT_DIALOG_EVENT = "ae:export-dialog";

export type ExportKind = "video" | "audio" | "image" | "gif";

interface ExportRequestBase {
	/**
	 * Upscale timeline footage that is below the export size once, on a GPU box,
	 * before encoding. False falls back to the per-frame Lanczos pass, which is
	 * softer and re-runs on every export.
	 */
	prepareSources: boolean;
}

export interface VideoExportRequest extends ExportRequestBase {
	kind: "video";
	settings: VideoExportSettings;
}

export interface AudioExportRequest extends ExportRequestBase {
	kind: "audio";
	settings: AudioExportSettings;
}

export interface ImageExportRequest extends ExportRequestBase {
	kind: "image";
	settings: ImageExportSettings;
	/** Timeline seconds to render. Prefilled from the playhead. */
	time: number;
}

export interface GifExportRequest extends ExportRequestBase {
	kind: "gif";
	settings: GifExportSettings;
}

export type ExportRequest =
	| VideoExportRequest
	| AudioExportRequest
	| ImageExportRequest
	| GifExportRequest;

/** File extension for a request, used for the filename and the MIME map. */
export function exportRequestExtension(request: ExportRequest): string {
	switch (request.kind) {
		case "video":
			return request.settings.format === "mov"
				? "mov"
				: request.settings.format === "webm"
					? "webm"
					: "mp4";
		case "audio":
			return request.settings.format;
		case "image":
			return request.settings.format === "jpg"
				? "jpg"
				: request.settings.format;
		case "gif":
			return "gif";
	}
}

/**
 * Activity / analytics label. The Devices panel used to say "Rendering a video"
 * for a 200KB still, which reads as a stuck job.
 */
export function exportRequestActivity(request: ExportRequest): string {
	switch (request.kind) {
		case "video":
			return "Rendering a video";
		case "audio":
			return "Rendering audio";
		case "image":
			return "Rendering a still";
		case "gif":
			return "Rendering a GIF";
	}
}

/** Does this request produce a file the `ExportCompleteModal` can preview as an image? */
export function isImageExport(request: ExportRequest): boolean {
	return request.kind === "image" || request.kind === "gif";
}
