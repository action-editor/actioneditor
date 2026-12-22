/**
 * Copies of a file at a URL onto HighLevel. Each reads the file's bytes here
 * (lib/util/url-bytes.ts: public addresses only, at most 200 MB, 120 seconds) and
 * uploads them with the uploader for its target in lib/ghl/shared-storage.ts, which
 * sends `hosted: "false"` and a file part.
 *
 * These used HighLevel's hosted import (`hosted: "true"` with a `fileUrl`),
 * which does not copy: HighLevel makes a media entry whose address is still the
 * source URL and answers 200 with its id (seen on production 2026-11-18, and
 * taken to hold for every source host). A caller then recorded that link as a
 * HighLevel file, or refused it and left the entry in the folder. Here an answer
 * that is not HighLevel's own address fails once the entry it made is deleted
 * (requireHighLevelCopy), and a file that cannot be read is uploaded nowhere.
 *
 * Server only: the address check resolves names with node:dns. The uploaders
 * are lib/ghl/shared-storage.ts and core's copy to the person's uploads
 * folder ("keep a copy", lib/storage/account copyToUploadsFolder).
 */

import { getValidTokenForLocation } from "@/lib/ghl";
import { assertStorageRoom, routeTypeToSupabase, StorageFullError, storageUsageEnforced } from "@/lib/storage/usage";
import { isGhlUrl, isSupabaseUrl } from "@/lib/storage/urls";
import { readUrlBytes } from "@/lib/util/url-bytes";
import { deleteGhlMediaWithToken, getSharedGhlToken, requireHighLevelCopy, sharedGhlLocationId, shadowSharedUpload, tryUserGhlUpload, uploadToCampaignFolder, uploadToSharedGhl } from "./shared-storage";
import { ledgerRecord, type AccountUploadResult } from "@/lib/storage/account-upload-result";

/** An entry a copy made in a HighLevel location. */
export interface CopyEntry {
	internalUserId: string;
	locationId: string;
	mediaId: string;
}

/** What a copy calls, under the names of the functions they stand in for (tests). */
export interface UrlCopyDeps {
	readUrlBytes?: typeof readUrlBytes;
	tryUserGhlUpload?: typeof tryUserGhlUpload;
	uploadToSharedGhl?: typeof uploadToSharedGhl;
	uploadToCampaignFolder?: typeof uploadToCampaignFolder;
	/** Keeps a file HighLevel failed to keep, or refuses by type, in a folder of the person's own storage. */
	keepInOwnFolder?: typeof keepInOwnFolder;
	/** Deletes an entry a copy made, with a token for its location. */
	dropEntry?: (entry: CopyEntry) => Promise<void>;
}

const OCTET_STREAM = "application/octet-stream";

/**
 * A file HighLevel failed to keep, or refuses by type, goes to a folder the
 * person chose in their own storage (lib/storage/account, `storeInOwnFolder`:
 * the site's own storage does not stand in). Throws, saying so, when they
 * chose none or it failed too. Loaded when used: account storage loads
 * HighLevel's store, which loads this file.
 */
async function keepInOwnFolder(input: {
	userId: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	where: string;
	/** HighLevel's failure; null when it refuses the type. */
	cause: unknown;
	/** The cap's refusal for the shared location: the folder keeps it instead (not counted). */
	full?: Error;
}): Promise<AccountUploadResult> {
	const [{ storeInOwnFolder }, { recordStorageObject }] = await Promise.all([import("@/lib/storage/account"), import("@/lib/storage/object-ledger")]);
	const stored = await storeInOwnFolder(
		{ userId: input.userId, pathPrefix: `${input.userId}/my-files`, area: "my-files", where: input.where },
		{ name: input.filename, contentType: input.contentType, bytes: input.bytes },
		input.full
			? { from: "HighLevel", full: input.full }
			: input.cause === null
				? { from: "HighLevel", refusedType: true }
				: { from: "HighLevel", detail: input.cause instanceof Error ? input.cause.message : String(input.cause) },
	);
	// Awaited: the host stops work still running once the answer is sent (lib/util/wait-until.ts). Never throws.
	await recordStorageObject({
		...stored.ledger,
		userId: input.userId,
		url: stored.url,
		filename: input.filename,
		contentType: input.contentType || null,
		sizeBytes: input.bytes.byteLength,
		kind: "asset",
	});
	return { url: stored.url, storage: stored.ledger.provider };
}

/** Deletes an entry in the shared location with the app's token, or in the user's own with theirs. */
async function dropEntryWithToken(entry: CopyEntry): Promise<void> {
	const token =
		entry.locationId === sharedGhlLocationId()
			? await getSharedGhlToken()
			: (await getValidTokenForLocation(entry.internalUserId, entry.locationId)).token;
	await deleteGhlMediaWithToken({ token, locationId: entry.locationId, mediaId: entry.mediaId });
}

/** `uploaded` when its address is HighLevel's own; otherwise a failure, once the entry it made is deleted. */
async function heldToCopy(
	uploaded: AccountUploadResult,
	internalUserId: string,
	what: string,
	drop: (entry: CopyEntry) => Promise<void>,
): Promise<AccountUploadResult> {
	const locationId = uploaded.ghl?.locationId ?? "";
	const url = await requireHighLevelCopy({ url: uploaded.url, mediaId: uploaded.ghl?.mediaId ?? "" }, what, (mediaId) =>
		drop({ internalUserId, locationId, mediaId }),
	);
	return { ...uploaded, url };
}

/** Bytes into the user's folder of the shared location, held to a copy. */
async function copyBytesToSharedGhl(
	internalUserId: string,
	filename: string,
	contentType: string,
	bytes: ArrayBuffer,
	deps: UrlCopyDeps,
): Promise<AccountUploadResult> {
	const uploaded = await (deps.uploadToSharedGhl ?? uploadToSharedGhl)(internalUserId, filename, contentType, bytes);
	return heldToCopy(uploaded, internalUserId, "copy onto shared HighLevel", deps.dropEntry ?? dropEntryWithToken);
}

/**
 * Copy a file at a URL for an account: into their own HighLevel location when
 * they have one, else into their folder of the shared location, else (shared
 * HighLevel failing, or a type it refuses) into a folder they chose in their
 * own storage. The site's own storage does not stand in. A file already in our
 * Supabase stays there when shared HighLevel fails: callers keep its URL.
 *
 * @throws when the file cannot be read (nothing is copied anywhere), and when
 * no target takes it (HighLevel failed or refuses the type, and they chose no
 * folder of their own).
 */
export async function uploadForUserByUrl(
	params: {
		internalUserId: string;
		filename: string;
		fileUrl: string;
		/** The most to read, and how long to give it. Left out: 200 MB, 120 seconds (lib/util/url-bytes.ts). */
		maxBytes?: number;
		timeoutMs?: number;
	},
	deps: UrlCopyDeps = {},
): Promise<AccountUploadResult> {
	const { internalUserId, filename, fileUrl } = params;
	const toOwnFolder = deps.keepInOwnFolder ?? keepInOwnFolder;
	const read = deps.readUrlBytes ?? readUrlBytes;
	const file = await (params.maxBytes || params.timeoutMs
		? read(fileUrl, { ...(params.maxBytes ? { cap: params.maxBytes } : {}), ...(params.timeoutMs ? { timeoutMs: params.timeoutMs } : {}) })
		: read(fileUrl));
	const contentType = file.contentType || OCTET_STREAM;
	const size = file.bytes.byteLength;

	// ── 1. The user's own HighLevel location (null when they have none, or it fails) ──
	const own = await (deps.tryUserGhlUpload ?? tryUserGhlUpload)(internalUserId, filename, contentType, file.bytes);
	if (own) {
		try {
			const copy = await heldToCopy(own, internalUserId, "copy onto your HighLevel location", deps.dropEntry ?? dropEntryWithToken);
			copyToUploadsFolderLater(internalUserId, filename, contentType, file.bytes);
			void ledgerRecord(internalUserId, copy, filename, contentType, size);
			return copy;
		} catch (err) {
			// As for any failure there (tryUserGhlUpload): the shared location is next.
			console.warn("[ghl-url-copy] User GHL answer is not a copy, trying shared GHL:", err);
		}
	}

	// ── 2. The user's folder of the shared location ──
	if (storageUsageEnforced()) {
		try {
			await assertStorageRoom({
				userId: internalUserId,
				destination: "shared_ghl",
				where: "uploadForUserByUrl",
				filename,
				contentType,
				sizeBytes: size,
			});
		} catch (err) {
			// Full: a folder of the person's own keeps it (not counted), else the cap's refusal stands.
			if (!(err instanceof StorageFullError)) throw err;
			return toOwnFolder({ userId: internalUserId, filename, contentType, bytes: file.bytes, where: "uploadForUserByUrl", cause: null, full: err });
		}
		if (routeTypeToSupabase(filename, contentType)) {
			if (isSupabaseUrl(fileUrl)) throw new Error(`HighLevel does not take ${filename}; it stays in Supabase`);
			return toOwnFolder({ userId: internalUserId, filename, contentType, bytes: file.bytes, where: "uploadForUserByUrl", cause: null });
		}
	}
	let copy: AccountUploadResult;
	try {
		copy = await copyBytesToSharedGhl(internalUserId, filename, contentType, file.bytes, deps);
	} catch (err) {
		// A file already in our Supabase stays where it is: callers keep that URL.
		if (isSupabaseUrl(fileUrl)) throw err;
		// ── 3. Shared HighLevel failed: a folder of the person's own storage, else the copy fails ──
		return toOwnFolder({
			userId: internalUserId,
			filename,
			contentType,
			bytes: file.bytes,
			where: "uploadForUserByUrl",
			cause: err,
		});
	}
	copyToUploadsFolderLater(internalUserId, filename, contentType, file.bytes);
	shadowSharedUpload(internalUserId, "uploadForUserByUrl", filename, contentType, size);
	void ledgerRecord(internalUserId, copy, filename, contentType, size);
	return copy;
}

/**
 * Copy a file at a URL into the user's folder of the shared HighLevel location.
 *
 * @throws when the file cannot be read (nothing is uploaded), when the upload
 * fails, and when the answer is not HighLevel's own address.
 */
export async function uploadToSharedGhlByUrl(
	internalUserId: string,
	filename: string,
	fileUrl: string,
	deps: UrlCopyDeps = {},
): Promise<AccountUploadResult> {
	const file = await (deps.readUrlBytes ?? readUrlBytes)(fileUrl);
	return copyBytesToSharedGhl(internalUserId, filename, file.contentType || OCTET_STREAM, file.bytes, deps);
}

/**
 * Copy a file at a URL into the shared location's `campaigns` folder.
 * uploadToCampaignFolder holds HighLevel's answer to its own address, and
 * deletes the entry it made when it is not.
 *
 * @returns GHL media ID + permanent URL.
 * @throws when the file cannot be read (nothing is uploaded), and when the
 * upload fails.
 */
export async function uploadToCampaignFolderByUrl(
	params: {
		filename: string;
		fileUrl: string;
	},
	deps: UrlCopyDeps = {},
): Promise<{ mediaId: string; url: string }> {
	const file = await (deps.readUrlBytes ?? readUrlBytes)(params.fileUrl);
	return (deps.uploadToCampaignFolder ?? uploadToCampaignFolder)({
		filename: params.filename,
		contentType: file.contentType || OCTET_STREAM,
		bytes: file.bytes,
	});
}

/**
 * What a confirmed render records as its HighLevel copy, or null when `result`
 * is none: a Supabase fallback, or an address that is not HighLevel's own. The
 * render row then keeps the Supabase URL it was uploaded to.
 */
export function highLevelCopyFields(
	result: AccountUploadResult,
): { ghl_url: string; ghl_media_id: string; ghl_location_id: string } | null {
	if (result.storage !== "ghl" || !isGhlUrl(result.url)) return null;
	return {
		ghl_url: result.url,
		ghl_media_id: result.ghl?.mediaId ?? "",
		ghl_location_id: result.ghl?.locationId ?? "",
	};
}

/**
 * "Keep a copy" (Settings, "Where your uploads are saved"): the folder the
 * person chose gets a copy, in the background. Loaded when used: account
 * storage loads HighLevel's store, which loads this file.
 */
function copyToUploadsFolderLater(userId: string, name: string, contentType: string, bytes: ArrayBuffer): void {
	void import("@/lib/storage/account")
		.then((m) => m.copyToUploadsFolder(userId, { name, contentType, bytes }))
		.catch(() => {});
}
