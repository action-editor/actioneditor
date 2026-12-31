import { getValidLocationToken, getValidTokenForLocation } from "@/lib/ghl";
import { getServiceSupabase } from "@/lib/supabase/service";
import { readUrlBytes } from "@/lib/util/url-bytes";
import { deleteGhlMediaWithToken, ensureGhlUserFolder, getSharedGhlToken, requireHighLevelCopy, sharedGhlLocationId } from "./shared-storage";
import { frameMultipartFile, framedStream, ghlUploadRelayUrl } from "./upload-relay";

export { deleteGhlMediaWithToken };

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";

// The medias API uses a different version header than the rest of the 2021-07-28
// surface. If a future version drops support, update this one line.
const MEDIAS_API_VERSION = "2021-07-28";

export interface GhlUploadResult {
	mediaId: string;
	url: string;
	name: string | null;
	locationId: string;
	raw: Record<string, unknown>;
}

/**
 * Resolve the token and folder to upload with.
 *
 * Two modes:
 *   - The user's own subaccount: `getValidTokenForLocation` both authorises the
 *     user against the location and refreshes the token.
 *   - The app-owned shared location: there is no per-user grant to check, so we
 *     use the app's token and confine the upload to that user's folder. Without
 *     the folder, every tenant's media would land in one flat root.
 *   - A HighLevel workflow's save (`workflow`): the location the workflow
 *     belongs to, written with that location's own token. The signed save
 *     stamp is the authorisation (lib/storage/workflow-save.ts), so no
 *     person's grant is asked. This site's own shared location is refused
 *     unless the operator turned workflows on for it
 *     (GHL_WORKFLOWS_ON_SHARED_LOCATION=1, {@link workflowUploadPlace}): then
 *     the operator has chosen to host those files, and they go in the
 *     account's folder there like its other files.
 */
async function resolveUploadAuth(params: {
	internalUserId: string;
	locationId: string;
	parentId?: string | null;
	workflow?: boolean;
}): Promise<{ token: string; parentId: string | null }> {
	if (params.workflow) {
		// Loaded on the call: the workflows plugin's index reaches far more than this file needs.
		const { sharedLocationAllowed } = await import("@/integrations/highlevel-workflows");
		if (workflowUploadPlace(params.locationId, sharedGhlLocationId(), sharedLocationAllowed()) === "location") {
			return { token: await workflowLocationToken(params.locationId), parentId: params.parentId ?? null };
		}
		// The shared location, with workflows turned on for it: the branch below (the app's token, the account's own folder).
	}
	if (params.locationId === sharedGhlLocationId()) {
		const token = await getSharedGhlToken();
		const parentId =
			params.parentId ??
			(await ensureGhlUserFolder(token, params.internalUserId));
		return { token, parentId };
	}

	const { token } = await getValidTokenForLocation(
		params.internalUserId,
		params.locationId,
	);
	return { token, parentId: params.parentId ?? null };
}

/**
 * Whose token writes a workflow's file: the workflow's own location's, or (`"shared"`) the app's
 * for this site's shared location. The shared location takes a workflow's file only when the
 * operator turned workflows on for it (GHL_WORKFLOWS_ON_SHARED_LOCATION=1, the same switch that
 * lets its workflows run at all: integrations/highlevel-workflows/store.ts); otherwise it throws,
 * and the save fails saying so. Pure.
 */
export function workflowUploadPlace(locationId: string, sharedLocationId: string | null, sharedAllowed: boolean): "location" | "shared" {
	if (!sharedLocationId || locationId !== sharedLocationId) return "location";
	if (!sharedAllowed) {
		throw new Error(
			"A workflow's files are not kept in this site's own HighLevel location: workflows are not turned on for it (GHL_WORKFLOWS_ON_SHARED_LOCATION). Save them to a Hugging Face bucket instead.",
		);
	}
	return "shared";
}

/** The token of the location a workflow saves to: its own, read fresh; throws saying why it cannot be used. */
async function workflowLocationToken(locationId: string): Promise<string> {
	const { data: loc, error } = await getServiceSupabase()
		.from("ghl_locations")
		.select("id")
		.eq("location_id", locationId)
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();
	if (error) throw new Error(`The HighLevel location ${locationId} could not be read (${error.message}).`);
	if (!loc) throw new Error(`Action Editor is not installed on the HighLevel location ${locationId}, or the install is inactive.`);
	try {
		return await getValidLocationToken((loc as { id: string }).id);
	} catch (err) {
		throw new Error(`The HighLevel location ${locationId} did not give a working token (${err instanceof Error ? err.message : String(err)}). Reinstall Action Editor on it.`);
	}
}

/**
 * Where the browser sends a file that is to land in HighLevel: our own relay
 * (routes/media/upload.ts), with a signed ticket in `upload_url`. Never a
 * HighLevel address and never a token: a location's token is location-wide
 * (./upload-relay.ts says what that means in the shared location), so it
 * stays on the server, which streams the bytes on.
 */
export interface GhlUploadHandoff {
	target: "ghl";
	/** A path on this site. POST the file's bytes to it (lib/storage/direct-upload.ts, sendHighLevelUpload). */
	upload_url: string;
	location_id: string;
	company_id: string | null;
	/** Per-user folder to upload into. Always set for the shared location. */
	folder_id: string | null;
	/** True when uploading into the app-owned shared location. */
	shared: boolean;
}

/**
 * Build a browser upload handoff for a resolved GHL location, handling both a
 * user's own subaccount and the app-owned shared location. The token is
 * looked up here only to learn now whether the location can take an upload
 * (a caller passes to its next store when it cannot); it is not answered.
 *
 * Callers must not call `getValidTokenForLocation` themselves: it answers only
 * for a location the account may use, which the shared one is for nobody.
 */
export async function resolveGhlUploadHandoff(
	params: {
		internalUserId: string;
		locationId: string;
		companyId?: string | null;
		parentId?: string | null;
		/** The file's size, when known: the ticket then takes no more. */
		sizeBytes?: number | null;
		/** A HighLevel workflow's save: the location's own token, never the shared location (resolveUploadAuth). */
		workflow?: boolean;
	},
	deps: { resolveAuth?: typeof resolveUploadAuth } = {},
): Promise<GhlUploadHandoff> {
	const { parentId } = await (deps.resolveAuth ?? resolveUploadAuth)(params);

	return {
		target: "ghl",
		upload_url: ghlUploadRelayUrl({
			userId: params.internalUserId,
			locationId: params.locationId,
			folderId: parentId,
			maxBytes: params.sizeBytes ?? null,
			...(params.workflow ? { workflow: true } : {}),
		}),
		location_id: params.locationId,
		company_id: params.companyId ?? null,
		folder_id: parentId,
		shared: params.locationId === sharedGhlLocationId(),
	};
}

/** HighLevel answered the upload with an error status. */
export class GhlUploadRefusedError extends Error {
	constructor(
		readonly status: number,
		detail: string,
	) {
		super(`GHL media upload failed (${status}): ${detail}`);
		this.name = "GhlUploadRefusedError";
	}
}

/**
 * Upload a file to a HighLevel Media Library from a stream of its bytes, held
 * nowhere on the way: the relay's half of a browser upload (./upload-relay.ts).
 * Same token rules and endpoint as {@link uploadToGhlMediaLibrary}. `body` must
 * hold exactly `sizeBytes`; the request fails when it does not.
 *
 * Throws {@link GhlUploadRefusedError} when HighLevel refuses the file.
 */
export async function streamToGhlMediaLibrary(
	params: {
		internalUserId: string;
		locationId: string;
		/** The name HighLevel lists the file by. */
		name: string;
		/** The file part's own name; HighLevel reads the type from its extension. */
		filename: string;
		contentType: string;
		body: ReadableStream<Uint8Array>;
		sizeBytes: number;
		parentId?: string | null;
		signal?: AbortSignal;
		/** As the ticket's (./upload-relay.ts). */
		workflow?: boolean;
	},
	deps: {
		fetch?: typeof fetch;
		resolveAuth?: typeof resolveUploadAuth;
		/** HighLevel's API address (tests). */
		apiBase?: string;
	} = {},
): Promise<GhlUploadResult> {
	const { token, parentId } = await (deps.resolveAuth ?? resolveUploadAuth)(params);

	const fields: Array<[string, string]> = [
		["hosted", "false"],
		["name", params.name],
	];
	if (parentId) fields.push(["parentId", parentId]);
	const frame = frameMultipartFile(fields, {
		field: "file",
		filename: params.filename,
		contentType: params.contentType,
		sizeBytes: params.sizeBytes,
	});
	let body = framedStream(frame, params.body, params.sizeBytes);
	const headers: Record<string, string> = {
		Accept: "application/json",
		Version: MEDIAS_API_VERSION,
		Authorization: `Bearer ${token}`,
		"Content-Type": frame.contentType,
	};
	// The length goes ahead of the bytes, so HighLevel is not sent a chunked
	// body. Workers says it with a fixed-length stream; Node with the header.
	const Fixed = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array> })
		.FixedLengthStream;
	if (Fixed) body = body.pipeThrough(new Fixed(frame.totalBytes));
	else headers["Content-Length"] = String(frame.totalBytes);

	const url = new URL(`${deps.apiBase ?? GHL_API_BASE}/medias/upload-file`);
	url.searchParams.set("altId", params.locationId);
	url.searchParams.set("altType", "location");

	const res = await (deps.fetch ?? fetch)(url.toString(), {
		method: "POST",
		headers,
		body,
		signal: params.signal,
		// A streamed request body needs this in Node; Workers has no other mode.
		duplex: "half",
	} as RequestInit);

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new GhlUploadRefusedError(res.status, text || res.statusText);
	}
	// HighLevel sometimes stores a file and names no URL. The bytes are there,
	// so that is answered as it is (an empty `url`), not as a failure the tab
	// would upload again after.
	return readUploadAnswer((await res.json().catch(() => ({}))) as Record<string, unknown>, params.name, params.locationId, true);
}

/**
 * Copy the file at `fileUrl` into a HighLevel Media Library. Its bytes are read
 * here (lib/util/url-bytes.ts: public addresses only, at most 200 MB) and uploaded
 * with {@link uploadToGhlMediaLibrary}. HighLevel's hosted import
 * (`hosted=true` + `fileUrl`) is not used: it makes an entry whose address is
 * still the source URL rather than a copy (seen on production 2026-11-18).
 * Throws when the file cannot be read, with nothing uploaded, and when the
 * answer is not HighLevel's own address, after deleting the entry it made.
 */
export async function uploadToGhlMediaLibraryByUrl(
	params: {
		internalUserId: string;
		locationId: string;
		filename: string;
		fileUrl: string;
		/** Optional folder id (parentId) inside the Media Library. */
		parentId?: string | null;
	},
	deps: {
		readUrlBytes?: typeof readUrlBytes;
		uploadToGhlMediaLibrary?: typeof uploadToGhlMediaLibrary;
		/** Deletes an entry the copy made in `params.locationId` (tests). */
		dropEntry?: (mediaId: string) => Promise<void>;
	} = {},
): Promise<GhlUploadResult> {
	const read = await (deps.readUrlBytes ?? readUrlBytes)(params.fileUrl);
	const uploaded = await (deps.uploadToGhlMediaLibrary ?? uploadToGhlMediaLibrary)({
		internalUserId: params.internalUserId,
		locationId: params.locationId,
		filename: params.filename,
		contentType: read.contentType || "application/octet-stream",
		bytes: read.bytes,
		parentId: params.parentId,
	});
	const dropEntry =
		deps.dropEntry ??
		(async (mediaId: string) => {
			// The same token rules as the upload (resolveUploadAuth), without the folder.
			const token =
				params.locationId === sharedGhlLocationId()
					? await getSharedGhlToken()
					: (await getValidTokenForLocation(params.internalUserId, params.locationId)).token;
			await deleteGhlMediaWithToken({ token, locationId: params.locationId, mediaId });
		});
	const url = await requireHighLevelCopy(uploaded, "Media Library copy", dropEntry);
	return { ...uploaded, url };
}

/**
 * Upload a file to the user's HighLevel Media Library at the specified
 * location. Uses the same OAuth token store as the rest of `lib/ghl/index.ts` —
 * `getValidTokenForLocation` verifies the user actually has access to the
 * location and refreshes the token transparently.
 *
 * Endpoint: POST /medias/upload-file (multipart/form-data).
 * Query params altId + altType are required; we always pass altType=location.
 */
export async function uploadToGhlMediaLibrary(params: {
	internalUserId: string;
	locationId: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	/** Optional folder id (parentId) inside the Media Library. */
	parentId?: string | null;
	/** A HighLevel workflow's save: the location's own token, never the shared location (resolveUploadAuth). */
	workflow?: boolean;
}): Promise<GhlUploadResult> {
	const { token, parentId } = await resolveUploadAuth(params);

	const form = new FormData();
	// GHL's `hosted` flag controls whether the API expects a `fileUrl` (hosted=true)
	// or a binary `file` field (hosted=false). We upload the raw bytes, so hosted=false.
	form.append("hosted", "false");
	form.append("name", params.filename);
	if (parentId) form.append("parentId", parentId);
	form.append(
		"file",
		new Blob([params.bytes], { type: params.contentType }),
		params.filename,
	);

	const url = new URL(`${GHL_API_BASE}/medias/upload-file`);
	url.searchParams.set("altId", params.locationId);
	url.searchParams.set("altType", "location");

	const res = await fetch(url.toString(), {
		method: "POST",
		headers: {
			Accept: "application/json",
			Version: MEDIAS_API_VERSION,
			Authorization: `Bearer ${token}`,
		},
		body: form,
	});

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(
			`GHL media upload failed (${res.status}): ${text || res.statusText}`,
		);
	}

	return readUploadAnswer((await res.json().catch(() => ({}))) as Record<string, unknown>, params.filename, params.locationId);
}

/** HighLevel's answer to an upload, with its varying field names made one. */
function readUploadAnswer(
	json: Record<string, unknown>,
	fallbackName: string,
	locationId: string,
	idAlone = false,
): GhlUploadResult {
	// Response shape (as of 2021-07-28): { fileId, url, ... } — some deployments
	// return `_id` or `id`. Normalise to a single string so callers don't care.
	const mediaId =
		(typeof json.fileId === "string" && json.fileId) ||
		(typeof json._id === "string" && json._id) ||
		(typeof json.id === "string" && json.id) ||
		"";
	const fileUrl =
		(typeof json.url === "string" && json.url) ||
		(typeof json.fileUrl === "string" && json.fileUrl) ||
		"";
	if (!fileUrl && !(idAlone && mediaId)) {
		throw new Error(
			"GHL media upload succeeded but response did not include a URL",
		);
	}
	return {
		mediaId,
		url: fileUrl,
		name: (typeof json.name === "string" ? json.name : null) ?? fallbackName,
		locationId,
		raw: json,
	};
}
