/**
 * Filing a generated still into a folder of My Files when My Files is this
 * install's shared HighLevel location (lib/storage/generated-save-to.ts says
 * why it is a second upload, confirmed, then the first copy deleted).
 * HighLevel's own: only this plugin lists or uploads HighLevel media.
 *
 * Server only.
 */

import * as accountStorage from "./shared-storage";
import * as folders from "./folder-index";
import * as list from "./media-list";
import * as upload from "./media-upload";
import { isOwnSharedFile } from "./my-files";
import * as move from "@/lib/source/file-move";
import { GENERATED_STILL_MAX_BYTES, type GeneratedSaveTo, type SaveToOutcome } from "@/lib/storage/generated-save-to";
import * as ledger from "@/lib/storage/object-ledger";
import { markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import * as supabase from "@/lib/supabase/service";
import { readStoredOrPublicUrlBytes, UrlReadError } from "@/lib/util/url-bytes";

/** Put one persisted still into `saveTo` (see fileGeneratedIntoMyFiles). */
export async function fileGeneratedIntoHighLevelMyFiles(opts: {
	userId: string;
	saveTo: GeneratedSaveTo;
	url: string;
	ghlMediaId: string;
	locationId: string | null;
	name: string;
	contentType: string;
	/** Storage ledger kind of the original, so the folder copy counts the same. */
	ledgerKind: string;
	/** See fileGeneratedIntoMyFiles. */
	justUploaded?: boolean;
}): Promise<SaveToOutcome> {
	const folderId = opts.saveTo.folderId;
	const failed = (error: string): SaveToOutcome => ({ status: "failed", folderId, error });
	try {
		const target = await accountStorage.getSharedGhlUploadTarget(opts.userId);
		// A user with their own HighLevel location gets the copy there, where
		// My Files folder ids mean nothing.
		if (opts.locationId !== target.location_id) {
			return failed("This picture was saved to your own HighLevel location, not My Files");
		}
		if (!opts.justUploaded && !(await isOwnSharedFile(opts.userId, opts.ghlMediaId))) {
			return failed("This picture is not in your My Files");
		}
		const dest = move.sharedStorageDestination(target.folder_id, folderId);
		if (dest === target.folder_id) {
			return { status: "filed", folderId, url: opts.url, ghlMediaId: opts.ghlMediaId };
		}
		// Our own index can say yes without a HighLevel call; a miss asks it.
		const inTree = await folders.folderInTreeThroughIndex({
			supabase: supabase.getServiceSupabase(),
			scope: folders.sharedFolderScope(opts.userId),
			token: target.token,
			rootFolderId: target.folder_id,
			folderId: dest,
		});
		if (!inTree) return failed("That folder is not in your My Files");

		// The address can come from a job's result, which the tab that ran the job
		// writes: read as a user's address, at a public address only and each
		// redirect checked, never with a plain fetch (lib/util/url-bytes.ts).
		let bytes: ArrayBuffer;
		try {
			bytes = (await readStoredOrPublicUrlBytes(opts.url, { cap: GENERATED_STILL_MAX_BYTES, timeoutMs: 90_000 })).bytes;
		} catch (err) {
			if (!(err instanceof UrlReadError)) throw err;
			return failed(`Could not read the picture back (${err.status ?? err.message})`);
		}
		const copy = await upload.uploadToGhlMediaLibrary({
			internalUserId: opts.userId,
			locationId: target.location_id,
			filename: opts.name,
			contentType: opts.contentType,
			bytes,
			parentId: dest,
		});

		// The folder copy has to be listed there before the other one goes.
		const listed = await list.listGhlFolderChildren({
			token: target.token,
			locationId: target.location_id,
			parentId: dest,
			query: opts.name,
			kinds: ["file"],
		});
		const confirmed = listed.items.some(
			(item) => item.id === copy.mediaId && item.parentId === dest,
		);
		if (!confirmed) {
			return failed("HighLevel took the upload but does not list it in that folder yet");
		}

		const db = supabase.getServiceSupabase();
		await ledger.recordStorageObject(
			{
				userId: opts.userId,
				provider: "ghl",
				url: copy.url,
				ghlMediaId: copy.mediaId,
				ghlLocationId: target.location_id,
				filename: opts.name,
				contentType: opts.contentType,
				sizeBytes: bytes.byteLength,
				kind: opts.ledgerKind,
			},
			db,
		);

		let leftover: string | undefined;
		try {
			await upload.deleteGhlMediaWithToken({
				token: target.token,
				locationId: target.location_id,
				mediaId: opts.ghlMediaId,
			});
			await markGhlStorageChanged(db, opts.userId, target.location_id);
			// By media id as well as URL: after a My Files move the job can hold an
			// address the row no longer does. Never throws.
			await ledger.markGhlFileDeleted(
				{ userId: opts.userId, locationId: target.location_id, mediaId: opts.ghlMediaId, urls: [opts.url] },
				"filed into the folder picked under Save to",
				db,
			);
		} catch (err) {
			leftover = err instanceof Error ? err.message : String(err);
			console.warn("[highlevel/file-generated] filed, but the top copy stays:", leftover);
		}
		return {
			status: "filed",
			folderId,
			url: copy.url,
			ghlMediaId: copy.mediaId,
			...(leftover ? { leftover } : {}),
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		console.warn("[highlevel/file-generated] could not file the generated still:", message);
		return failed(message);
	}
}
