/**
 * Replace a media item with a file the user picked, from either Replace button
 * (the Inspector's "Replace with new file…" and the project assets list).
 *
 * Both used to call `replaceMediaAsset(id, file)` and stop there. The item then
 * held the new bytes and no URL, and a save writes each clip's src from the
 * item's URL: with none it fell back to the src the clip was loaded with, so
 * the editor showed the new file and the saved template kept the old one.
 *
 * The file is decoded first (probeLocalFile), before anything is uploaded:
 * media that plays as sound (an audio item, or one on an audio track) refuses a
 * file with none, and the library row is labelled with what the file is (an
 * .mp4 that holds only sound is audio, not video).
 *
 * The upload comes next and is awaited, because the URL has to be on the item
 * before the next save. A guest has nowhere to upload: the store keeps the new
 * bytes under the same media id (replaceMediaAsset stores the blob), which is
 * what a local save reads. A signed-in person with every cloud destination off
 * gets the replace and is told the new file stays in this browser; it is held
 * (services/local-media-persist.ts), so a save names it, and a save after a
 * destination is turned on uploads it.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import type { ActionResult } from "@actioneditor/core";
import { useProjectMediaStore } from "../stores/project-media-store";
import { useProjectStore } from "../stores/project-store";
import {
	cloudUploadDestinations,
	mediaPlaysAsSound,
	noteReplacedMedia,
	probeLocalFile,
	withUploadProgress,
} from "./local-media-persist";

export async function replaceMediaWithFile(
	mediaId: string,
	file: File,
): Promise<ActionResult> {
	const probe = await probeLocalFile(file);
	if (probe && !probe.hasSound && mediaPlaysAsSound(mediaId)) {
		return {
			success: false,
			error: {
				code: "INCOMPATIBLE_TYPE",
				message: libraryTextText("replaceMedia.noSound", { name: file.name }),
			},
		};
	}

	const destinations = cloudUploadDestinations();
	let url: string | null = null;
	if (destinations) {
		try {
			const { uploadAndPersistRecording } = await import("./recording-persist");
			url = await withUploadProgress(`replace:${mediaId}`, file.name, () =>
				uploadAndPersistRecording({
					blob: file,
					filename: file.name,
					contentType: file.type || "application/octet-stream",
					mediaType: probe?.kind,
					storageDestinations: destinations,
					folderId: useProjectMediaStore.getState().currentFolderId,
				}),
			);
		} catch (err) {
			console.warn("[replace-media] upload failed:", err);
		}
		if (!url) {
			// Replacing anyway would show the new file and save the old one.
			return {
				success: false,
				error: {
					code: "MEDIA_NOT_FOUND",
					message: libraryTextText("replaceMedia.uploadFailed"),
				},
			};
		}
		void useProjectMediaStore.getState().fetchProjectMedia();
	}

	const result = await useProjectStore
		.getState()
		.replaceMediaAsset(mediaId, file, undefined, url ? { originalUrl: url } : undefined);
	if (result.success) noteReplacedMedia(mediaId, file, url);
	return result;
}
