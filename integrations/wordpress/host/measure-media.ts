/** Browser-only: a media file's kind, pixel size and length, read by the browser's own decoders. */

export type WpMediaKind = "video" | "image" | "audio";

export function mediaKindOf(mime: string): WpMediaKind | null {
	if (mime.startsWith("video/")) return "video";
	if (mime.startsWith("image/")) return "image";
	if (mime.startsWith("audio/")) return "audio";
	return null;
}

export async function measureMedia(
	file: Blob,
	kind: WpMediaKind,
): Promise<{ width: number; height: number; duration: number }> {
	const fallback = { width: 1920, height: 1080, duration: kind === "image" ? 5 : 10 };
	try {
		if (kind === "image") {
			const bitmap = await createImageBitmap(file);
			const shape = { width: bitmap.width, height: bitmap.height, duration: 5 };
			bitmap.close();
			return shape;
		}
		const url = URL.createObjectURL(file);
		try {
			const el = document.createElement(kind === "video" ? "video" : "audio");
			el.preload = "metadata";
			el.muted = true;
			await new Promise<void>((resolve, reject) => {
				el.onloadedmetadata = () => resolve();
				el.onerror = () => reject(new Error("unreadable"));
				setTimeout(() => reject(new Error("timed out")), 15_000);
				el.src = url;
			});
			const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : fallback.duration;
			const video = el as HTMLVideoElement;
			return {
				width: (kind === "video" && video.videoWidth) || fallback.width,
				height: (kind === "video" && video.videoHeight) || fallback.height,
				duration,
			};
		} finally {
			URL.revokeObjectURL(url);
		}
	} catch {
		return fallback;
	}
}
