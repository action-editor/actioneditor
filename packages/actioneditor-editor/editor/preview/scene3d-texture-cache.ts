/**
 * scene3d-texture-cache.ts — images and videos used as surfaces in a 3D scene.
 *
 * The rule that governs everything here is the one the rest of the 3D path
 * follows: a frame is a function of the timeline time it was asked for. An
 * image is trivially that. A video is not — it has its own clock — so it is
 * seeked to the time being drawn rather than left to play, which is what makes
 * an export match the preview and a scrub match a play.
 */

import * as THREE from "three";
import type { ObjectTexture } from "@actioneditor/core";
import { useProjectStore } from "../../stores/project-store";

/** How far the element may drift before it is worth paying for a seek. */
const SEEK_TOLERANCE_SEC = 0.04;

/** A seek that never fires leaves the export hanging, so give up and draw. */
const SEEK_TIMEOUT_MS = 2000;

export interface TextureEntry {
	texture: THREE.Texture;
	/** Present for video sources; the element the texture reads from. */
	video?: HTMLVideoElement;
}

const entries = new Map<string, Promise<TextureEntry | null>>();
const blobUrls = new Map<string, string>();

const VIDEO_PATTERN = /\.(mp4|webm|mov|m4v|ogv)(\?|#|$)/i;

/** Where a texture's bytes live — a URL as given, or a media library item. */
export function resolveTextureUrl(
	texture: ObjectTexture,
): { url: string; isVideo: boolean } | null {
	if (texture.url) {
		return { url: texture.url, isVideo: VIDEO_PATTERN.test(texture.url) };
	}
	if (!texture.mediaId) return null;

	const item = useProjectStore.getState().getMediaItem(texture.mediaId);
	if (!item) return null;
	const isVideo = item.type === "video";

	const cached = blobUrls.get(texture.mediaId);
	if (cached) return { url: cached, isVideo };

	if (item.blob) {
		const objectUrl = URL.createObjectURL(item.blob);
		blobUrls.set(texture.mediaId, objectUrl);
		return { url: objectUrl, isVideo };
	}
	return item.originalUrl ? { url: item.originalUrl, isVideo } : null;
}

/** Identity of a texture's bytes, so a re-render reuses rather than reloads. */
export function textureKey(texture: ObjectTexture): string {
	return texture.url ?? texture.mediaId ?? "";
}

function loadImageTexture(url: string): Promise<TextureEntry | null> {
	return new Promise((resolve) => {
		new THREE.TextureLoader().load(
			url,
			(texture) => {
				texture.colorSpace = THREE.SRGBColorSpace;
				texture.wrapS = THREE.RepeatWrapping;
				texture.wrapT = THREE.RepeatWrapping;
				resolve({ texture });
			},
			undefined,
			() => resolve(null),
		);
	});
}

function loadVideoTexture(url: string): Promise<TextureEntry | null> {
	return new Promise((resolve) => {
		const video = document.createElement("video");
		video.src = url;
		video.crossOrigin = "anonymous";
		video.muted = true;
		video.playsInline = true;
		// The scene's audio comes off the timeline, not off a surface, and an
		// autoplaying element would drift from the frame being drawn anyway.
		video.preload = "auto";

		const done = () => {
			const texture = new THREE.VideoTexture(video);
			texture.colorSpace = THREE.SRGBColorSpace;
			texture.wrapS = THREE.RepeatWrapping;
			texture.wrapT = THREE.RepeatWrapping;
			resolve({ texture, video });
		};
		video.addEventListener("loadeddata", done, { once: true });
		video.addEventListener("error", () => resolve(null), { once: true });
		video.load();
	});
}

export function loadTexture(texture: ObjectTexture): Promise<TextureEntry | null> {
	const resolved = resolveTextureUrl(texture);
	if (!resolved) return Promise.resolve(null);

	const cached = entries.get(resolved.url);
	if (cached) return cached;

	const pending = resolved.isVideo
		? loadVideoTexture(resolved.url)
		: loadImageTexture(resolved.url);
	entries.set(resolved.url, pending);
	pending.then((entry) => {
		if (!entry) entries.delete(resolved.url);
	});
	return pending;
}

/**
 * Puts a video surface on the frame being drawn.
 *
 * Resolves once the element is actually showing that moment, because returning
 * early means the exporter encodes whichever frame the decoder happened to
 * have — usually the previous one, and at the start of a clip, a black one.
 */
export async function seekVideoTexture(
	entry: TextureEntry,
	spec: ObjectTexture,
	clipLocalTime: number,
): Promise<void> {
	const video = entry.video;
	if (!video) return;

	const length = video.duration;
	if (!Number.isFinite(length) || length <= 0) return;

	const raw = clipLocalTime + (spec.offset ?? 0);
	const target =
		spec.loop === false
			? Math.min(Math.max(raw, 0), Math.max(0, length - 1e-3))
			: ((raw % length) + length) % length;

	if (Math.abs(video.currentTime - target) <= SEEK_TOLERANCE_SEC) {
		entry.texture.needsUpdate = true;
		return;
	}

	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			video.removeEventListener("seeked", onSeeked);
			resolve();
		}, SEEK_TIMEOUT_MS);
		const onSeeked = () => {
			clearTimeout(timer);
			resolve();
		};
		video.addEventListener("seeked", onSeeked, { once: true });
		video.currentTime = target;
	});
	entry.texture.needsUpdate = true;
}

export function clearTextureCache(): void {
	for (const pending of entries.values()) {
		pending.then((entry) => {
			entry?.texture.dispose();
			if (entry?.video) entry.video.src = "";
		});
	}
	entries.clear();
	for (const url of blobUrls.values()) URL.revokeObjectURL(url);
	blobUrls.clear();
}
