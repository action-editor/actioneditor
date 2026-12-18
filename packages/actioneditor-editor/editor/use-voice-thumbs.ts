"use client";

/**
 * A head shot per voice for the transcript's speaker labels, cut from the
 * video itself: a hidden copy of the previewer's video seeks to each voice's
 * face (VisionOverview.voiceFaces) and the frame is cropped to a square around
 * it. No still is saved per face, and the caption stills rarely land on a face
 * row's time.
 *
 * A cross-origin video without CORS taints the bitmap, which only stops
 * reading its pixels back: the pane still draws it.
 */

import { useEffect, useState } from "react";
import { headCrop, type VoiceFace } from "@/lib/source/vision/speaker-lines";

/** Thumbnail side in device pixels: drawn at 20 CSS px, sharp on a 2x screen with room to spare. */
export const VOICE_THUMB_PX = 64;
/** Give up on a seek that never lands (a stream that cannot seek). */
const SEEK_TIMEOUT_MS = 8000;

function once(el: HTMLVideoElement, event: string, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		const done = (ok: boolean) => {
			clearTimeout(timer);
			el.removeEventListener(event, onEvent);
			el.removeEventListener("error", onError);
			resolve(ok);
		};
		const onEvent = () => done(true);
		const onError = () => done(false);
		const timer = setTimeout(() => done(false), timeoutMs);
		el.addEventListener(event, onEvent);
		el.addEventListener("error", onError);
	});
}

export function useVoiceThumbs(
	src: string | null | undefined,
	faces: readonly VoiceFace[] | null | undefined,
	frame: { width: number; height: number } | null | undefined,
	enabled: boolean,
): ReadonlyMap<number, ImageBitmap> {
	const [thumbs, setThumbs] = useState<ReadonlyMap<number, ImageBitmap>>(new Map());
	const facesKey = faces?.map((f) => f.join(",")).join(";") ?? "";
	const frameKey = frame ? `${frame.width}x${frame.height}` : "";

	// biome-ignore lint/correctness/useExhaustiveDependencies: faces and frame are read through their keys, so a new overview poll with the same picks does not reseek.
	useEffect(() => {
		setThumbs(new Map());
		if (!enabled || !src || !faces?.length || typeof document === "undefined" || typeof createImageBitmap !== "function") {
			return;
		}
		let cancelled = false;
		const made: ImageBitmap[] = [];
		const video = document.createElement("video");
		video.muted = true;
		video.playsInline = true;
		video.preload = "auto";
		video.src = src;
		(async () => {
			if (video.readyState < 1 && !(await once(video, "loadedmetadata", SEEK_TIMEOUT_MS))) return;
			const toSource = frame && frame.width > 0 ? video.videoWidth / frame.width : 1;
			const box = { width: video.videoWidth, height: video.videoHeight };
			for (const [voice, tSec, x, y, width, height] of faces) {
				if (cancelled) return;
				video.currentTime = Math.min(Math.max(0, tSec), Math.max(0, (video.duration || tSec) - 0.05));
				if (!(await once(video, "seeked", SEEK_TIMEOUT_MS)) || cancelled) continue;
				const crop = headCrop(
					{ x: x * toSource, y: y * toSource, width: width * toSource, height: height * toSource },
					box,
				);
				if (!(crop.size > 1)) continue;
				try {
					const bitmap = await createImageBitmap(video, crop.x, crop.y, crop.size, crop.size, {
						resizeWidth: VOICE_THUMB_PX,
						resizeHeight: VOICE_THUMB_PX,
						resizeQuality: "high",
					});
					if (cancelled) {
						bitmap.close();
						return;
					}
					made.push(bitmap);
					setThumbs((prev) => new Map(prev).set(voice, bitmap));
				} catch {
					// A frame the browser will not hand over: that voice keeps its plain label.
				}
			}
		})();
		return () => {
			cancelled = true;
			video.removeAttribute("src");
			video.load();
			for (const b of made) b.close();
		};
	}, [enabled, src, facesKey, frameKey]);

	return thumbs;
}
