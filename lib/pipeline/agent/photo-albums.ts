/**
 * Leftover kit photos → PlannerTextBlock albums (vision clusters when indexed).
 */

import type { VisionFileStatus } from "@/lib/source/vision/types";
import type { PlannerSourceFile, PlannerTextBlock } from "./types";

const ALBUM_SIZE = 8;

export type PhotoFile = PlannerSourceFile & { url: string };

export function photoAlbumBlocks(
	photos: readonly PhotoFile[],
	vision: readonly VisionFileStatus[] = [],
): PlannerTextBlock[] {
	if (photos.length === 0) return [];
	const byKey = new Map(
		vision.map((v) => [`${v.provider}::${v.fileId}`, v]),
	);
	const clustered = new Map<string, PhotoFile[]>();
	const leftover: PhotoFile[] = [];
	for (const photo of photos) {
		const key = `${photo.provider ?? "file"}::${photo.fileId}`;
		const row = byKey.get(key);
		const cluster = row?.clusterId?.trim();
		const labels = (row?.labels ?? []).filter(Boolean);
		if (cluster) {
			const list = clustered.get(`c:${cluster}`) ?? [];
			list.push(photo);
			clustered.set(`c:${cluster}`, list);
		} else if (labels.length > 0) {
			const labelKey = `l:${[...labels].sort().join("|")}`;
			const list = clustered.get(labelKey) ?? [];
			list.push(photo);
			clustered.set(labelKey, list);
		} else {
			leftover.push(photo);
		}
	}
	const albums: PlannerTextBlock[] = [];
	for (const [key, files] of clustered) {
		const labels = files.flatMap((f) => {
			const row = byKey.get(`${f.provider ?? "file"}::${f.fileId}`);
			return row?.labels ?? [];
		});
		const caption =
			labels.slice(0, 6).join(", ") ||
			files.map((f) => f.name).slice(0, 3).join(", ");
		albums.push({
			id: `photos:${key}`,
			kind: "photos",
			title: caption.slice(0, 80) || "Photos",
			text: caption || files.map((f) => f.name).join(", "),
			imageUrls: files.map((f) => f.url),
		});
	}
	for (let i = 0; i < leftover.length; i += ALBUM_SIZE) {
		const batch = leftover.slice(i, i + ALBUM_SIZE);
		const caption = batch.map((f) => f.name.replace(/\.[^.]+$/, "")).join(", ");
		albums.push({
			id: `photos:album:${i / ALBUM_SIZE}`,
			kind: "photos",
			title: caption.slice(0, 80) || "Photos",
			text: caption || "Photo album",
			imageUrls: batch.map((f) => f.url),
		});
	}
	return albums;
}
