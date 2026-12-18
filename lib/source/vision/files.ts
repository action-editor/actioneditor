import type { SourceVisionFileRef } from "./types";

const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|flac|wma)(\?|$)/i;

const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|mpe?g)(\?|$)/i;

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp|avif|heic)(\?|$)/i;

/**
 * A still, by its type or, without one, its name. A box cannot give one
 * sentence windows (there is no duration to cut: "ffprobe duration 0"), so a
 * box-bound segment pass leaves it out (lib/source/vision/enqueue.ts).
 */
export function isImageFile(file: SourceVisionFileRef): boolean {
	const ct = (file.contentType ?? "").toLowerCase();
	if (ct) return ct.startsWith("image/");
	return IMAGE_EXT.test(file.name ?? "") || IMAGE_EXT.test(file.url ?? "");
}

/** A video, by its type or, without one, its name: the files the speakers pass can read faces and voices from. */
export function isVideoFile(file: SourceVisionFileRef): boolean {
	const ct = (file.contentType ?? "").toLowerCase();
	if (ct) return ct.startsWith("video/");
	return VIDEO_EXT.test(file.name ?? "") || VIDEO_EXT.test(file.url ?? "");
}

export function isAudioOnlyFile(file: SourceVisionFileRef): boolean {
	const ct = (file.contentType ?? "").toLowerCase();
	if (ct.startsWith("audio/")) return true;
	if (ct.startsWith("video/") || ct.startsWith("image/")) return false;
	return AUDIO_EXT.test(file.name ?? "") || AUDIO_EXT.test(file.url ?? "");
}
