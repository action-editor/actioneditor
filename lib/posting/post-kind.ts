/**
 * What a queue item posts: a video, an image (with optional text) or text
 * only. Pipeline posts made in Publish → New post say so in
 * `social_meta.post_kind`; a row without it is told by its media address
 * (no address is text, an image extension is an image, anything else is a
 * video, as every rendered clip is).
 *
 * Pure and client-safe.
 */

import { platformInfo } from "./platforms";

export type QueuePostKind = "video" | "image" | "text";

export const QUEUE_POST_KINDS: readonly QueuePostKind[] = ["video", "image", "text"];

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|avif|heic)(?:[?#]|$)/i;

export function isImageUrl(url: string | null | undefined): boolean {
	return IMAGE_EXT.test(url ?? "");
}

export function postKindOf(item: {
	source_video_url?: string | null;
	trimmed_video_url?: string | null;
	social_meta?: unknown;
}): QueuePostKind {
	const meta = (item.social_meta && typeof item.social_meta === "object" ? item.social_meta : {}) as Record<string, unknown>;
	const stated = meta.post_kind;
	if (stated === "video" || stated === "image" || stated === "text") return stated;
	const url = (item.trimmed_video_url || item.source_video_url || "").trim();
	if (!url) return "text";
	return isImageUrl(url) ? "image" : "video";
}

/** The media address a post of this kind sends, or "" for text. */
export function postMediaUrl(item: { source_video_url?: string | null; trimmed_video_url?: string | null; social_meta?: unknown }): string {
	if (postKindOf(item) === "text") return "";
	return (item.trimmed_video_url || item.source_video_url || "").trim();
}

/** Why an account cannot take this kind of post, in words a person reads. */
export function kindRefusal(kind: QueuePostKind, platform: string): string {
	const what = kind === "text" ? "text-only posts" : kind === "image" ? "image posts" : "videos";
	return `This ${platform ? `${platformInfo(platform).label} ` : ""}account cannot take ${what}. Unselect it${kind === "text" ? ", or add a video or image" : ""}.`;
}
