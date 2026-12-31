/**
 * HighLevel's Media Library as an account store:
 * a location the account linked,
 * else its folder in this install's shared location. Tokens and the location
 * records stay core (lib/ghl); this file is what an upload asks of HighLevel.
 *
 * Server only.
 */

import { requireSharedGhlLocationId, resolveUserGhlLocation, sharedGhlLocationId, tryUserGhlUpload, uploadToSharedGhl } from "./shared-storage";
import {
	deleteGhlMediaWithToken,
	resolveGhlUploadHandoff,
	uploadToGhlMediaLibrary,
	uploadToGhlMediaLibraryByUrl,
} from "./media-upload";
import { getValidLocationToken } from "@/lib/ghl";
import { getServiceSupabase } from "@/lib/supabase/service";
import { mayUseLocation } from "@/lib/ghl/location-access";
import { highLevelMyFiles, isOwnSharedFile } from "./my-files";
import type {
	AccountFile,
	AccountPlace,
	AccountStore,
	AccountStored,
	AccountStoreRequest,
} from "@/lib/storage/account/types";
import { resolveHighLevelTarget } from "@/lib/storage/destination";
import { addressOfItsFile, TEMPLATE_THUMBNAIL_KIND } from "@/lib/storage/object-ledger";
import { assertStorageRoom, routeTypeToSupabase } from "@/lib/storage/usage";

/**
 * Copy a file at a URL into a HighLevel location the account may use (read
 * here, uploaded as bytes; integrations/highlevel/media-upload.ts). For a browser render the
 * HighLevel page confirms after it landed in our bucket. Throws when the copy
 * failed, with nothing left behind in HighLevel.
 */
export async function copyUrlToHighLevel(params: {
	internalUserId: string;
	locationId: string;
	filename: string;
	fileUrl: string;
}): Promise<{ url: string; mediaId: string }> {
	return uploadToGhlMediaLibraryByUrl(params);
}

export const highLevelAccountStore: AccountStore = {
	id: "highlevel",
	label: "HighLevel",
	aliases: ["ghl", "auto"],
	myFiles: highLevelMyFiles,
	// Account storage in HighLevel needs the site's shared location (My Files
	// folders live there). A site without one keeps files in its own storage;
	// a person's own HighLevel is still theirs to connect as their storage.
	available: () => sharedGhlLocationId() !== null,

	async place(request) {
		if (request.area === "my-files") {
			// My Files: the location of the account's own it linked last, else its
			// folder in the shared location; never a skip, as My Files always was.
			const own = request.useOwn === false ? null : await resolveUserGhlLocation(request.userId).catch(() => null);
			return {
				place: own
					? { store: "highlevel", data: { locationId: own.locationId, companyId: own.companyId, shared: false } }
					: { store: "highlevel", data: { locationId: requireSharedGhlLocationId(), companyId: null, shared: true } },
			};
		}
		const target = await resolveHighLevelTarget({
			internalUserId: request.userId,
			activeGhlContext: request.activeGhlContext,
		});
		if ("skip" in target) return { skip: target.skip };
		return {
			place: {
				store: "highlevel",
				data: { locationId: target.locationId, companyId: target.companyId, shared: target.shared === true },
			},
		};
	},

	// The shared location is ours, so it counts toward the cap (lib/storage/usage.ts).
	// A location the account linked is its own storage and never does.
	async checkRoom(place, request, file) {
		if (place.data.shared !== true) return;
		await assertStorageRoom({
			userId: request.userId,
			destination: "shared_ghl",
			where: request.where,
			filename: file.name,
			contentType: file.contentType,
			sizeBytes: file.bytes.byteLength,
		});
	},

	// HighLevel refuses 3D models, archives and subtitles (enforced only).
	accepts(name, contentType) {
		return !routeTypeToSupabase(name, contentType);
	},

	async upload(place, request, file) {
		if (request.area === "my-files") return uploadMyFile(place, request, file);
		const locationId = String(place.data.locationId);
		const out = await uploadToGhlMediaLibrary({
			internalUserId: request.userId,
			locationId,
			filename: file.name,
			contentType: file.contentType,
			bytes: file.bytes,
			parentId: request.folderId ?? null,
		});
		return {
			url: out.url,
			storageType: "ghl",
			meta: {
				ghl_location_id: locationId,
				ghl_company_id: place.data.companyId ?? null,
				ghl_media_id: out.mediaId,
				// The app-owned shared location or a subaccount the account linked:
				// which one matters when tracing where media lives.
				ghl_shared: place.data.shared === true,
			},
			ledger: { provider: "ghl", ghlMediaId: out.mediaId, ghlLocationId: locationId },
		};
	},

	// The browser posts the bytes to our relay with a signed ticket, and the
	// relay streams them to HighLevel's medias API (./upload-relay.ts): a
	// location's token is never answered. A location of the account's own that
	// can't take an upload falls back to its folder in the shared location, as
	// the editor's upload route always has.
	// The shared location is ours, so an offer into it checks the cap as an
	// upload does (`checkRoom`): a full account is refused here, and core hands
	// the file to a folder of the person's own (lib/storage/account
	// `ownWhenFull`). Exports and an agent's upload address had no check before
	// 2026-12-22 and kept filling a full account. No type check here.
	async offerUpload(place, request, file) {
		const locationId = String(place.data.locationId);
		const companyId = (place.data.companyId as string | null | undefined) ?? null;
		const sizeBytes = file.sizeBytes > 0 ? file.sizeBytes : null;
		const roomInShared = async () => {
			if (request.checkRoom !== false) {
				await assertStorageRoom({
					userId: request.userId,
					destination: "shared_ghl",
					where: request.where,
					filename: file.name,
					contentType: file.contentType,
					sizeBytes,
				});
			}
		};
		const shared = place.data.shared === true || locationId === sharedGhlLocationId();
		if (shared) await roomInShared();
		// Copied into a plain object: the handoff's interface is not a record to the offer's type.
		try {
			return { ...(await resolveGhlUploadHandoff({ internalUserId: request.userId, locationId, companyId, sizeBytes })) };
		} catch (err) {
			if (shared) throw err;
			console.warn("[storage] HighLevel location handoff failed, trying the shared location:", err);
			await roomInShared();
			return { ...(await resolveGhlUploadHandoff({ internalUserId: request.userId, locationId: requireSharedGhlLocationId(), sizeBytes })) };
		}
	},

	/**
	 * `{ media_id, location_id }` from the ledger, deleted with the location's own
	 * token, which opens everybody's files there. A browser reports the ids of its
	 * own uploads (app/api/editor/record-direct-upload), and they can be those of
	 * any file of any location. So only the file at the row's own address is
	 * deleted, and unless this server recorded the row itself, only one that the
	 * row's account could delete by hand.
	 */
	async deleteObject(ref, row) {
		const mediaId = typeof ref.media_id === "string" ? ref.media_id : "";
		const locationId = typeof ref.location_id === "string" ? ref.location_id : "";
		if (!mediaId || !locationId) throw new Error("missing HighLevel media or location id");
		if (!addressOfItsFile({ url: row.url, ghl_media_id: mediaId, created_at: row.createdAt }, locationId)) {
			throw new Error("the address on record does not name this file");
		}
		if (row.kind !== TEMPLATE_THUMBNAIL_KIND && !(await mayDeleteFile(row.userId, locationId, mediaId))) {
			throw new Error("the account on record may not delete this file");
		}
		const { data: loc } = await getServiceSupabase()
			.from("ghl_locations")
			.select("id")
			.eq("location_id", locationId)
			.eq("is_active", true)
			.limit(1)
			.maybeSingle();
		if (!loc) throw new Error(`no active HighLevel location ${locationId}`);
		await deleteGhlMediaWithToken({ token: await getValidLocationToken((loc as { id: string }).id), locationId, mediaId });
	},

	skippedMeta() {
		return { ghl_skipped: "unsupported_type" };
	},

	failedMeta(place, detail) {
		return { attempted_ghl_location_id: place.data.locationId, ghl_upload_error: detail };
	},
};

/** Whether an account could delete this file by hand: one in its own folder of the shared location, or in a location it may use. */
async function mayDeleteFile(userId: string, locationId: string, mediaId: string): Promise<boolean> {
	return locationId === sharedGhlLocationId() ? isOwnSharedFile(userId, mediaId) : mayUseLocation(getServiceSupabase(), userId, locationId);
}

/**
 * My Files: a location of the account's own first; when that upload fails,
 * its folder in the shared location (cap checked then, as the shared place
 * is ours), with My Files' naming and its folder retry (integrations/highlevel/shared-storage.ts).
 */
async function uploadMyFile(
	place: AccountPlace,
	request: AccountStoreRequest,
	file: AccountFile,
): Promise<AccountStored> {
	if (place.data.shared !== true) {
		const own = await tryUserGhlUpload(request.userId, file.name, file.contentType, file.bytes);
		if (own?.ghl) return myFileStored(own.url, own.ghl.mediaId, own.ghl.locationId, false);
		// tryUserGhlUpload said why; the shared location is next.
		if (request.checkRoom !== false) {
			await assertStorageRoom({
				userId: request.userId,
				destination: "shared_ghl",
				where: request.where,
				filename: file.name,
				contentType: file.contentType,
				sizeBytes: file.bytes.byteLength,
			});
		}
	}
	const shared = await uploadToSharedGhl(
		request.userId,
		file.name,
		file.contentType,
		file.bytes,
		request.folderId ?? undefined,
	);
	return myFileStored(shared.url, shared.ghl?.mediaId ?? "", requireSharedGhlLocationId(), true);
}

function myFileStored(url: string, mediaId: string, locationId: string, shared: boolean): AccountStored {
	return {
		url,
		storageType: "ghl",
		meta: { ghl_location_id: locationId, ghl_media_id: mediaId, ghl_shared: shared },
		ledger: { provider: "ghl", ghlMediaId: mediaId, ghlLocationId: locationId },
	};
}
