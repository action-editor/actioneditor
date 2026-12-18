/**
 * Where a PowerPoint import keeps the deck's pictures, videos and sounds.
 * The import dialog and
 * editor_import_pptx both go through here.
 *
 * A guest's files stay on this computer, under the local template the import
 * is about to make (`local://` addresses), listed by name for that template's
 * row. A signed-in person's are uploaded through `upload`.
 */

import { localMediaUrl } from "@/lib/editor/session";
import type { PptxStore } from "@/lib/template/pptx-import";
import { type LocalLibraryEntry, newLocalTemplateId } from "./local-projects";
import { saveMediaBlob } from "./media-storage";

/** The local template a guest's import goes into, and the names of its files. */
export type PptxLocalTemplate = { id: string; media: LocalLibraryEntry[] };

export type PptxUpload = (blob: Blob, filename: string, contentType: string) => Promise<string | null>;

export function pptxImportStore(opts: { guest: boolean; upload?: PptxUpload }): {
	store: PptxStore;
	local: PptxLocalTemplate | null;
} {
	const local = opts.guest ? { id: newLocalTemplateId(), media: [] as LocalLibraryEntry[] } : null;
	const store: PptxStore = async (f) => {
		try {
			if (local) {
				const blobId = crypto.randomUUID();
				await saveMediaBlob(local.id, blobId, f.blob, {
					duration: 0,
					width: f.width,
					height: f.height,
					frameRate: 0,
					codec: "",
					sampleRate: 0,
					channels: 0,
					fileSize: f.blob.size,
				});
				local.media.push({ blobId, name: f.filename, type: f.kind === "picture" ? "image" : f.kind });
				return localMediaUrl(blobId);
			}
			if (!opts.upload) return null;
			return await opts.upload(f.blob, f.filename, f.contentType);
		} catch (err) {
			console.warn("[pptx-import] could not keep", f.filename, err);
			return null;
		}
	};
	return { store, local };
}
