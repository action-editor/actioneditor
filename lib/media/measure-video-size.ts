/**
 * The real size of a video in a saved project. A template keeps no size, so an item starts with the canvas's
 * (`metadata.sizeAssumed`, lib/template/converter.ts) until its file is read. Left that way, a 512×768 clip on a
 * 1080×1920 canvas reads as already sharp, and the export never offers to upscale it.
 */

/** Null when the file cannot be read, or not in time. */
export async function measureVideoSize(video: Blob | string, timeoutMs = 15_000): Promise<{ width: number; height: number } | null> {
	const url = typeof video === "string" ? video : URL.createObjectURL(video);
	try {
		const player = document.createElement("video");
		player.preload = "metadata";
		player.muted = true;
		player.src = url;
		await new Promise<void>((resolve, reject) => {
			player.onloadedmetadata = () => resolve();
			player.onerror = () => reject(new Error("Could not read the video's size"));
			setTimeout(() => reject(new Error("The video's size took too long to read")), timeoutMs);
		});
		const { videoWidth: width, videoHeight: height } = player;
		return width > 0 && height > 0 ? { width, height } : null;
	} catch {
		return null;
	} finally {
		if (typeof video !== "string") URL.revokeObjectURL(url);
	}
}

/** A library item with the size read from its file. */
export function withVideoSize<T extends { metadata: object }>(item: T, size: { width: number; height: number } | null): T {
	return size ? { ...item, metadata: { ...item.metadata, ...size, sizeAssumed: undefined } } : item;
}
