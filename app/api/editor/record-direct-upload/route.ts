import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { verifyRecorderToken } from "@/lib/recorder/auth";
import { sampledContentFrom } from "@/lib/source/identity-write";
import { waitUntil } from "@/lib/util/wait-until";
import { confirmAccountUpload, copyToUploadsFolder, OWN_STORE_ID } from "@/lib/storage/account";
import { recordStorageObject } from "@/lib/storage/object-ledger";
import { getServiceSupabase } from "@/lib/supabase/service";
import { roleForMadeFile } from "@/lib/storage/output-destination";

/**
 * POST /api/editor/record-direct-upload
 *
 * Note a file the browser uploaded straight to HighLevel in the storage ledger,
 * and copy it to the person's uploads folder when they chose "keep a copy".
 *
 * The ledger is what makes a stored object deletable — HighLevel deletes by file
 * id, and a saved URL alone cannot be cleaned up. The proxy upload route records
 * this itself because it has the file id in hand; a direct upload never touches a
 * function, so it reports the identity here instead. Without this, going direct
 * would trade the body-size limit for objects that can be identified as waste but
 * never removed.
 *
 * Carries metadata only: no file bytes, so nothing here is subject to the limit
 * the direct upload exists to avoid.
 *
 * Auth matches the upload-target route it pairs with: the ae_session cookie, or
 * a signed recorder token for the standalone recorder.
 *
 * Request: JSON { url, mediaId?, locationId?, filename?, contentType?, sizeBytes?, kind?, sampled? }
 * Another account store's upload sends { upload_ref, … } (answered with its
 * url). A Supabase file ({ bucket, path }) is refused: people's files are no
 * longer kept there.
 * `sampled` is { sizeBytes, fingerprint } from lib/source/bundle/fingerprint.ts
 * (the whole file's, on part 1 of a split upload); it is checked here and kept
 * on the file's identity while SOURCE_IDENTITY_WRITE is on.
 */
export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	let userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) {
		const claims = verifyRecorderToken(request.headers.get("x-recorder-token"));
		if (claims) userId = claims.userId;
	}
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: {
		url?: unknown;
		mediaId?: unknown;
		locationId?: unknown;
		filename?: unknown;
		contentType?: unknown;
		sizeBytes?: unknown;
		kind?: unknown;
		bucket?: unknown;
		path?: unknown;
		sampled?: unknown;
		upload_ref?: unknown;
		/** The file is something the person made here (an export): its kept copy follows the outputs folder. */
		made?: unknown;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	// Another account store's upload (`storage: "put"` from the upload-target
	// route): the store says whether the file is there and what to record.
	if (typeof body.upload_ref === "string" && body.upload_ref) {
		const stored = await confirmAccountUpload(userId, body.upload_ref);
		if (!stored) return Response.json({ error: "The file was not found in account storage" }, { status: 409 });
		const n = Number(body.sizeBytes);
		await recordStorageObject({
			...stored.ledger,
			userId,
			url: stored.url,
			filename: stored.name ?? (typeof body.filename === "string" ? body.filename : null),
			contentType: typeof body.contentType === "string" ? body.contentType : null,
			sizeBytes: Number.isFinite(n) && n > 0 ? n : null,
			kind: typeof body.kind === "string" && body.kind ? body.kind : "asset",
		});
		// Already in their own folder: nothing to copy there.
		if (stored.store !== OWN_STORE_ID) copyLater(userId, stored.url, stored.name ?? body.filename, body.contentType, body.made === true);
		return Response.json({
			ok: true,
			url: stored.url,
			...(stored.fileId ? { file_id: stored.fileId } : {}),
			...(stored.name ? { name: stored.name } : {}),
		});
	}

	const url = typeof body.url === "string" ? body.url : "";
	if (!url) {
		return Response.json({ error: "url is required" }, { status: 400 });
	}
	const str = (value: unknown): string | null =>
		typeof value === "string" && value ? value : null;
	const size = Number(body.sizeBytes);
	// A malformed measurement is dropped, never an error: the upload it describes worked.
	const sampled = sampledContentFrom(
		body.sampled,
		Number.isFinite(size) && size > 0 ? size : null,
	);

	// The ledger upserts by URL: a report must not take over another account's
	// row, by its URL or by its HighLevel file id.
	const mediaId = str(body.mediaId);
	if (await ledgerHeldByAnother(userId, url, mediaId)) {
		return Response.json({ error: "Not this account's upload" }, { status: 403 });
	}

	// A Supabase file (bucket + path) is no longer reported: people's files are
	// not kept there.
	if (str(body.path) && str(body.bucket)) {
		return Response.json({ error: "Files are no longer kept in this site's storage. Reload the page." }, { status: 410 });
	}

	// Never throws; see the ledger module's note on best-effort recording.
	await recordStorageObject({
		userId,
		provider: "ghl",
		url,
		ghlMediaId: mediaId,
		ghlLocationId: str(body.locationId),
		filename: str(body.filename),
		contentType: str(body.contentType),
		sizeBytes: Number.isFinite(size) && size > 0 ? size : null,
		kind: str(body.kind) ?? "asset",
		sampled,
		// Nothing here can check that the media id is this account's.
		fileIdFromBrowser: true,
	});
	copyLater(userId, url, body.filename, body.contentType, body.made === true);

	return Response.json({ ok: true });
}

/**
 * "Keep a copy" (Settings, "Where your uploads are saved"): a tab's upload
 * never passed through the server, so its copy is read back from where it
 * landed, after the answer. Nothing happens for a person without that choice.
 */
function copyLater(userId: string, url: string, filename: unknown, contentType: unknown, made: boolean): void {
	const name = typeof filename === "string" && filename ? filename : url.split("?")[0].split("/").pop() || "file";
	waitUntil(
		(async () => {
			// Something the person made (an export) is copied to their outputs folder when they chose one,
			// as its upload follows that folder; anything else to the uploads folder.
			const role = (made && (await roleForMadeFile(getServiceSupabase(), userId))) || "input";
			await copyToUploadsFolder(userId, { url, name, contentType: typeof contentType === "string" ? contentType : null }, { role });
		})(),
	);
}

/** True when a ledger row at this URL, or for this HighLevel file id, is another account's. */
async function ledgerHeldByAnother(userId: string, url: string, mediaId: string | null): Promise<boolean> {
	const supabase = getServiceSupabase();
	const byUrl = await supabase.from("storage_objects").select("user_id").eq("url", url).limit(1).maybeSingle();
	if (byUrl.data && byUrl.data.user_id !== userId) return true;
	if (!mediaId) return false;
	const byId = await supabase
		.from("storage_objects")
		.select("user_id")
		.eq("ghl_media_id", mediaId)
		.neq("user_id", userId)
		.limit(1)
		.maybeSingle();
	return !!byId.data;
}

