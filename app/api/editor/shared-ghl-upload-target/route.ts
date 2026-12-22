import type { AppRequest } from "@/src/web/http";
import { resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { MyFilesError, offerAccountUpload } from "@/lib/storage/account";
import { roleForMadeFile } from "@/lib/storage/output-destination";
import { assertStorageRoom, StorageFullError } from "@/lib/storage/usage";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * POST /api/editor/shared-ghl-upload-target
 *
 * Where the browser sends a file for **My Files** — the app-owned shared
 * HighLevel location, inside this user's folder. Never the location's token:
 * `upload_url` is our own relay with a signed ticket
 * (integrations/highlevel/upload-relay.ts), which streams the bytes on.
 *
 * This must be the same tree `/api/ghl/media/browse-shared` lists. An earlier
 * version preferred the caller's own connected HighLevel location when they
 * had one. Browse still listed My Files folders (shared-location ids), then
 * the upload sent those ids as `parentId` on the *other* location. HighLevel
 * accepted the write; the file vanished from every folder the UI can open.
 *
 * A connected HighLevel location is a separate destination
 * (`/api/ghl/media/upload-target` + that location's folder ids).
 *
 * Auth: cookie or recorder token (same helper as browse).
 *
 * Response: { upload_url, folder_id, location_id }, from
 * the account's stores (lib/storage/account, area "my-files"); an install
 * whose My Files are in another store answers `storage: "put"` (PUT, then
 * report `upload_ref` to record-direct-upload).
 *
 * The site's own storage never stands in for a store that is failing or
 * that refuses the file's type. When the shared location cannot give a
 * target, when the body says `fallback: true` because the browser's upload
 * just failed, and for a type HighLevel rejects, the answer is an address in
 * a folder the person chose in their own storage (`storage: "put"`), and with
 * none an error (502, or 415 for the type) that says so. Optional body:
 * { filename, contentType, sizeBytes, fallback, parent_id, made }. `made: true`
 * says the file is something the person made here (an export from the editor):
 * it goes to the folder they chose for what they make (Settings → "Where what
 * you make is saved") when there is one, else as any other upload.
 *
 * Under STORAGE_USAGE_ENFORCE=1 it answers 413 with an upgrade offer when the
 * file would take the account past its cap.
 */
export async function POST(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const body = (await request.json().catch(() => ({}))) as {
		filename?: unknown;
		contentType?: unknown;
		sizeBytes?: unknown;
		fallback?: unknown;
		parent_id?: unknown;
		made?: unknown;
	};
	const named = typeof body.filename === "string" && body.filename.trim() !== "";
	const filename = named ? (body.filename as string).trim() : "file";
	const contentType = typeof body.contentType === "string" ? body.contentType : null;
	const sizeBytes = Number(body.sizeBytes);

	// A retry after a failed HighLevel attempt was already checked. A full
	// account is not refused here: the offer below goes to a folder of the
	// person's own (not counted), and answers this 413 only when there is none.
	let storageFull: StorageFullError | null = null;
	if (body.fallback !== true) {
		try {
			await assertStorageRoom({
				userId,
				destination: "shared_ghl",
				where: "shared-ghl-upload-target",
				filename,
				contentType,
				sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : null,
			});
		} catch (err) {
			if (!(err instanceof StorageFullError)) throw err;
			storageFull = err;
		}
	}

	// The account's stores (lib/storage/account), My Files only (never a
	// HighLevel location of the person's own, see above). The chain starts at
	// the person's own storage when it holds My Files (Settings → "Where your
	// uploads are saved"). A retry after the browser's upload failed asks only
	// what may keep the file then (`failedAlready`): a folder of the person's
	// own, or the site's own storage where it holds My Files.
	const retry = body.fallback === true;
	try {
		const role = body.made === true ? await roleForMadeFile(getServiceSupabase(), userId) : undefined;
		const answer = await offerAccountUpload(
			{
				userId,
				pathPrefix: `${userId}/my-files`,
				area: "my-files",
				useOwn: false,
				...(role ? { role } : {}),
				// A store that places by folder (Supabase holding My Files) needs it
				// now; HighLevel's answer is the user's root and the browser sets the folder.
				folderId: typeof body.parent_id === "string" && body.parent_id ? body.parent_id : null,
				where: "shared-ghl-upload-target",
			},
			{
				name: filename,
				contentType: contentType ?? "",
				sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
			},
			{
				...(retry ? { failedAlready: true } : {}),
				...(storageFull ? { storageFull } : {}),
				// Only a named file has a type to judge (above).
				checkType: named,
			},
		);
		return Response.json(myFilesTarget(answer));
	} catch (err) {
		if (err instanceof StorageFullError) return err.toResponse();
		console.error("[shared-ghl-upload-target] Failed:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Failed to get upload target" },
			{ status: err instanceof MyFilesError ? err.status : 500 },
		);
	}
}

/**
 * The answer in the shapes lib/storage/app-upload.ts reads: HighLevel's
 * target as before; any other store's `storage: "put"`.
 */
function myFilesTarget(
	answer: Awaited<ReturnType<typeof offerAccountUpload>>,
): Record<string, unknown> {
	const { offer } = answer;
	// The line to show when the file goes somewhere other than the usual store.
	const said = offer.fallback_message ? { fallback_message: offer.fallback_message } : {};
	if (offer.target === "ghl") {
		return {
			upload_url: offer.upload_url,
			folder_id: offer.folder_id,
			location_id: offer.location_id,
			...said,
		};
	}
	return { ...offer, storage: "put" };
}
