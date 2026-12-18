/**
 * The site's own files (lib/pages/site-files.ts: what the owner puts on the
 * site's pages): one folder at the root of the shared location, beside the
 * accounts' folders and no account's own. Its files are public, as every
 * file in HighLevel's media library is to whoever has its address.
 *
 * Server only.
 */

import { getSharedGhlToken } from "@/lib/ghl";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";
import { type GhlListedItem, listGhlFolderChildren, SITE_FILES_FOLDER } from "./media-list";
import { resolveGhlUploadHandoff } from "./media-upload";
import { createGhlMediaFolder, deleteGhlMediaWithToken } from "./shared-storage";
import { listSharedRootFolders } from "./shared-user-folder";

const NO_ANSWER = "HighLevel didn't answer. Try again in a moment.";

/** The folder's id, or null when nothing was uploaded yet. Throws when HighLevel can't say. */
async function findFolder(token: string): Promise<string | null> {
	const roots = await listSharedRootFolders(token);
	if (!roots) throw new Error(NO_ANSWER);
	return roots.find((folder) => folder.name === SITE_FILES_FOLDER)?.id ?? null;
}

/** One creation at a time, so two uploads at once don't make two folders. */
let making: Promise<string> | null = null;

async function ensureFolder(token: string): Promise<string> {
	making ??= (async () => {
		const found = await findFolder(token);
		if (found) return found;
		const made = await createGhlMediaFolder(token, requireSharedGhlLocationId(), SITE_FILES_FOLDER, null);
		// Another server may have made it meanwhile: HighLevel then names ours "… (0)".
		return (await findFolder(token).catch(() => null)) ?? made;
	})().finally(() => {
		making = null;
	});
	return making;
}

/** Every file of the site. A reader makes no folder. */
export async function listHighLevelSiteFiles(): Promise<GhlListedItem[]> {
	const token = await getSharedGhlToken();
	const folderId = await findFolder(token);
	if (!folderId) return [];
	const listed = await listGhlFolderChildren({ token, locationId: requireSharedGhlLocationId(), parentId: folderId, kinds: ["file"] });
	if (listed.error) throw new Error(NO_ANSWER);
	return listed.items;
}

/** Where the owner's browser sends one file of `sizeBytes`: our relay, with a ticket for this folder only. */
export async function highLevelSiteUpload(userId: string, sizeBytes: number): Promise<{ upload_url: string }> {
	const parentId = await ensureFolder(await getSharedGhlToken());
	const { upload_url } = await resolveGhlUploadHandoff({ internalUserId: userId, locationId: requireSharedGhlLocationId(), parentId, sizeBytes });
	return { upload_url };
}

/** Deletes one of the files {@link listHighLevelSiteFiles} answered; the caller checks that it is one. */
export async function deleteHighLevelSiteFile(id: string): Promise<void> {
	await deleteGhlMediaWithToken({ token: await getSharedGhlToken(), locationId: requireSharedGhlLocationId(), mediaId: id });
}
