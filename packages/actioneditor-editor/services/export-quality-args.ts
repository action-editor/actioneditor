/**
 * What an export another machine writes takes along besides its size and container: as arguments of
 * `template_render_video` and `editor_export_video` where the export window sends it away, and read back
 * on the page that renders it. Both live here so that neither side forgets one.
 */
import { containerCodec, recommendedVideoBitrateKbps, uncompressedSoundCodec, type VideoExportSettings } from "@actioneditor/core";
import type { ExportOptions } from "@/lib/editor/automation";

type QualitySettings = Pick<VideoExportSettings, "format" | "codec" | "width" | "height" | "frameRate" | "bitrate" | "audioSettings">;

export type ExportQualityArgs = {
	/** The codec the file will have: a preset can name ProRes, which the tools do not take and no browser writes. */
	codec: string;
	frameRate: number;
	videoBitrate?: number;
	audioBitrate?: number;
	/** 16, 24 or 32: uncompressed sound of that depth, in a MOV. */
	uncompressedSoundBits?: number;
};

/** A bitrate below what the machine gives a video of this size is not sent: the window's own number does not follow the size. */
export function exportQualityArgs(settings: QualitySettings): ExportQualityArgs {
	const { format, codec, width, height, frameRate, bitrate, audioSettings } = settings;
	return {
		codec: containerCodec(format, codec),
		frameRate,
		...(bitrate > recommendedVideoBitrateKbps(width, height, frameRate) ? { videoBitrate: bitrate } : {}),
		...(uncompressedSoundCodec(format, audioSettings)
			? { uncompressedSoundBits: audioSettings.bitDepth }
			: audioSettings.bitrate > 0
				? { audioBitrate: audioSettings.bitrate }
				: {}),
	};
}

/** The codec is read with the container (`resolveVideoFormat`). A rate that is not given is the project's own. */
export function exportQualityFromArgs(args: Record<string, unknown>): Pick<ExportOptions, "frameRate" | "bitrate" | "sound"> {
	const upTo = (value: unknown, most: number) => (typeof value === "number" && value > 0 ? Math.min(value, most) : undefined);
	const kbps = (value: unknown, most: number) => upTo(typeof value === "number" ? Math.round(value) : value, most);
	const frameRate = upTo(args.frameRate, 240);
	const bitrate = kbps(args.videoBitrate, 200_000);
	const audio = kbps(args.audioBitrate, 512);
	const bitDepth = ([16, 24, 32] as const).find((bits) => bits === args.uncompressedSoundBits);
	const sound = bitDepth ? { format: "wav" as const, bitDepth } : audio ? { bitrate: audio } : undefined;
	return { ...(frameRate ? { frameRate } : {}), ...(bitrate ? { bitrate } : {}), ...(sound ? { sound } : {}) };
}
