/**
 * HighLevel as account storage: the shared location (`requireSharedGhlLocationId()`,
 * a folder per user) and a person's own connected location. Uploads, folders,
 * the shared token and campaign uploads. Moved from lib/account/storage.ts
 * into HighLevel's
 * own folder, so only HighLevel's code calls its media API. The account store
 * that runs these is integrations/highlevel/storage.ts; finding a user's folder
 * is ./shared-user-folder.ts. The result type is core's
 * (lib/storage/account-upload-result.ts).
 *
 * Server only.
 */

import { getSharedGhlToken, getValidLocationToken, getValidTokenForLocation } from "@/lib/ghl";

// The shared location's token is core's (lib/ghl): tokens and sign-in stay there.
export { getSharedGhlToken };
import { requireGhlCdnUrl } from "@/lib/storage/urls";
import type { AccountUploadResult } from "@/lib/storage/account-upload-result";
import { getServiceSupabase } from "@/lib/supabase/service";

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * The shared HighLevel location all users fall back to when they haven't
 * connected their own subaccount. Exported so the generic storage resolver
 * (`lib/storage/destination.ts`) can target it too.
 */
import { isSharedGhlLocation, requireSharedGhlLocationId, sharedGhlLocationId } from "@/lib/ghl/shared-location";
import {
	cacheSharedUserFolder,
	findGhlUserFolder,
	listSharedRootFolders,
	listSharedUserFolderCopies,
	pickSharedUserFolder,
	pickSharedUserFolderRemembered,
	type SharedRootFolder,
} from "./shared-user-folder";

export { isSharedGhlLocation, requireSharedGhlLocationId, sharedGhlLocationId };
// Finding the user's folder is HighLevel's own (lib/ghl/shared-user-folder.ts); kept here for callers.
export { findGhlUserFolder, listSharedRootFolders, listSharedUserFolderCopies, type SharedRootFolder };

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const MEDIAS_API_VERSION = "2021-07-28";

/**
 * Shadow mode for the storage rules: log when this upload to the shared
 * location would be rerouted or refused. Fire and forget; loaded lazily
 * because the rules read entitlements.
 */
export function shadowSharedUpload(
	internalUserId: string,
	where: string,
	filename: string | null,
	contentType: string | null,
	sizeBytes: number | null,
): void {
	void import("@/lib/storage/usage")
		.then((m) =>
			// Enforced, the upload was already checked before it started.
			m.storageUsageEnforced()
				? undefined
				: m.shadowStorageDecision({
						userId: internalUserId,
						destination: "shared_ghl",
						where,
						filename,
						contentType,
						sizeBytes,
					}),
		)
		.catch(() => {});
}

// Copies of a file at a URL (uploadForUserByUrl, uploadToSharedGhlByUrl,
// uploadToCampaignFolderByUrl) are in lib/ghl/url-copy.ts: they read addresses
// users give, which is server-only work, and this module is reached from
// client code.

// ═══════════════════════════════════════════════════════════════════════════════
// USER'S OWN GHL UPLOAD
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Resolve the user's own GHL location (if they connected one via the
 * Integrations page). Returns null if they have no GHL connection.
 *
 * Exported so the social-connections loader can also check for user locations.
 */
export async function resolveUserGhlLocation(internalUserId: string): Promise<{
	locationId: string;
	locationDbId: string;
	companyId: string | null;
} | null> {
	const supabase = getServiceSupabase();

	// Find connections the user has access to
	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", internalUserId);

	const connIds = (access ?? []).map((a) => a.connection_id).filter(Boolean);
	if (connIds.length === 0) return null;

	// Find active locations for those connections, excluding the shared one
	const { data: locs } = await supabase
		.from("ghl_locations")
		.select("id, location_id, connection_id")
		.in("connection_id", connIds)
		.eq("is_active", true)
		.neq("location_id", requireSharedGhlLocationId())
		.neq("access_token", "pending")
		.neq("access_token", "pending-link")
		.order("created_at", { ascending: false })
		.limit(1);

	if (!locs || locs.length === 0) return null;
	const loc = locs[0];

	// Get companyId
	const { data: conn } = await supabase
		.from("ghl_connections")
		.select("company_id")
		.eq("id", loc.connection_id)
		.maybeSingle();

	return {
		locationId: loc.location_id as string,
		locationDbId: loc.id as string,
		companyId: (conn?.company_id as string | null) ?? null,
	};
}

/**
 * Try uploading to the user's own GHL location. Returns null if user has
 * no connected GHL subaccount or the upload fails. Exported for
 * lib/ghl/url-copy.ts.
 */
export async function tryUserGhlUpload(
	internalUserId: string,
	filename: string,
	contentType: string,
	bytes: ArrayBuffer,
): Promise<AccountUploadResult | null> {
	try {
		const userLoc = await resolveUserGhlLocation(internalUserId);
		if (!userLoc) return null;

		const token = await getValidLocationToken(userLoc.locationDbId);
		const form = new FormData();
		form.append("hosted", "false");
		form.append("name", `${Date.now()}_${filename}`);
		form.append("file", new Blob([bytes], { type: contentType }), filename);

		const url = new URL(`${GHL_API_BASE}/medias/upload-file`);
		url.searchParams.set("altId", userLoc.locationId);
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
				`User GHL upload failed (${res.status}): ${text || res.statusText}`,
			);
		}

		const json = (await res.json()) as Record<string, unknown>;
		const mediaId =
			(typeof json.fileId === "string" && json.fileId) ||
			(typeof json._id === "string" && json._id) ||
			(typeof json.id === "string" && json.id) ||
			"";
		const fileUrl =
			(typeof json.url === "string" && json.url) ||
			(typeof json.fileUrl === "string" && json.fileUrl) ||
			"";
		if (!fileUrl)
			throw new Error("User GHL upload succeeded but no URL returned");

		return {
			url: fileUrl,
			storage: "ghl",
			ghl: { mediaId, locationId: userLoc.locationId },
		};
	} catch (err) {
		console.warn(
			"[account-storage] User GHL upload failed, trying shared GHL:",
			err,
		);
		return null;
	}
}

export interface SharedGhlUploadTarget {
	/** Full GHL upload URL with altId/altType query params. */
	upload_url: string;
	/** The shared location's OAuth token. Never answered to a browser. */
	token: string;
	/** GHL API version header value. */
	api_version: string;
	/** ID of the per-user folder for parentId. */
	folder_id: string;
	/** Shared GHL location ID. */
	location_id: string;
}

/**
 * The shared location's token and this user's folder in it, for server code
 * that lists, moves, deletes or uploads there. Server only: the token is the
 * whole shared location's (every account's files, and every other scope the
 * HighLevel app holds), so it is never put in a response. A browser's upload
 * goes through the relay (./upload-relay.ts).
 */
export async function getSharedGhlUploadTarget(
	internalUserId: string,
): Promise<SharedGhlUploadTarget> {
	const token = await getSharedGhlToken();
	const folderId = await ensureGhlUserFolder(token, internalUserId);

	const uploadUrl = new URL(`${GHL_API_BASE}/medias/upload-file`);
	uploadUrl.searchParams.set("altId", requireSharedGhlLocationId());
	uploadUrl.searchParams.set("altType", "location");

	return {
		upload_url: uploadUrl.toString(),
		token,
		api_version: MEDIAS_API_VERSION,
		folder_id: folderId,
		location_id: requireSharedGhlLocationId(),
	};
}

/**
 * Upload a file to the shared HighLevel location in a per-user folder.
 * Exported for copies from a URL (integrations/highlevel/url-copy.ts), which
 * upload the bytes they read.
 *
 * `signal`, when given, goes to the upload's request and its retry, so an
 * abort stops the request and the reading of its answer. The token and the
 * folder lookup do not take it. Without one, nothing times the upload out.
 */
export async function uploadToSharedGhl(
	internalUserId: string,
	filename: string,
	contentType: string,
	bytes: ArrayBuffer,
	parentFolderId?: string,
	signal?: AbortSignal,
): Promise<AccountUploadResult> {
	const token = await getSharedGhlToken();
	const own = !parentFolderId?.trim();
	let folderId =
		parentFolderId?.trim() ||
		(await ensureGhlUserFolder(token, internalUserId));

	const url = new URL(`${GHL_API_BASE}/medias/upload-file`);
	url.searchParams.set("altId", requireSharedGhlLocationId());
	url.searchParams.set("altType", "location");

	const send = (parentId: string) => {
		const form = new FormData();
		form.append("hosted", "false");
		form.append("name", `${Date.now()}_${filename}`);
		form.append("parentId", parentId);
		form.append("file", new Blob([bytes], { type: contentType }), filename);
		return fetch(url.toString(), {
			method: "POST",
			headers: {
				Accept: "application/json",
				Version: MEDIAS_API_VERSION,
				Authorization: `Bearer ${token}`,
			},
			body: form,
			signal,
		});
	};

	let res = await send(folderId);
	if (own && [400, 404, 422].includes(res.status)) {
		// The remembered folder may be gone. Look it up again now, once, and
		// send again only when the answer is a different folder.
		const again = await ensureGhlUserFolder(token, internalUserId, undefined, true).catch(() => "");
		if (again && again !== folderId) {
			folderId = again;
			res = await send(folderId);
		}
	}

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(
			`Shared GHL media upload failed (${res.status}): ${text || res.statusText}`,
		);
	}

	const json = (await res.json()) as Record<string, unknown>;
	const mediaId =
		(typeof json.fileId === "string" && json.fileId) ||
		(typeof json._id === "string" && json._id) ||
		(typeof json.id === "string" && json.id) ||
		"";
	const fileUrl =
		(typeof json.url === "string" && json.url) ||
		(typeof json.fileUrl === "string" && json.fileUrl) ||
		"";
	if (!fileUrl) throw new Error("GHL upload succeeded but no URL returned");

	return {
		url: fileUrl,
		storage: "ghl",
		ghl: { mediaId, locationId: requireSharedGhlLocationId() },
	};
}

/**
 * The address of the copy HighLevel made, or a failure that first deletes the
 * entry it made. A hosted import (`hosted: "true"` with a `fileUrl`) does not
 * copy: HighLevel makes an entry whose address is still the source URL and
 * answers 200 with its id (seen on production 2026-11-18). Copies upload
 * bytes, so such an answer is not expected; when one comes, `drop` deletes
 * the entry before this throws, and the error says whether that worked.
 */
export async function requireHighLevelCopy(
	copy: { url: string; mediaId: string },
	what: string,
	drop: (mediaId: string) => Promise<void>,
): Promise<string> {
	try {
		return requireGhlCdnUrl(copy.url, what);
	} catch (err) {
		const refused = err instanceof Error ? err.message : String(err);
		if (!copy.mediaId) {
			throw new Error(`${refused}; HighLevel gave no media id for the entry it made, so it could not be deleted`);
		}
		let outcome: string;
		try {
			await drop(copy.mediaId);
			outcome = `the entry it made (${copy.mediaId}) was deleted`;
		} catch (dropErr) {
			outcome = `HighLevel would not delete the entry it made (${copy.mediaId}): ${dropErr instanceof Error ? dropErr.message : String(dropErr)}`;
		}
		throw new Error(`${refused}; ${outcome}`);
	}
}

/**
 * Delete one Media Library file, given a token already scoped to the location.
 *
 * Takes the token rather than resolving one so both callers keep their own
 * authorisation: the API route checks the signed-in user's grant to the location,
 * while a maintenance script runs as the service role against a location it read
 * from the storage ledger. Neither should inherit the other's rules. Kept here so
 * a campaign upload can delete what it made (lib/ghl/media-upload.ts imports this
 * module, and re-exports this function).
 */
export async function deleteGhlMediaWithToken(params: {
	token: string;
	/** The GHL location id to delete against (`altId`). */
	locationId: string;
	mediaId: string;
}): Promise<void> {
	const url = new URL(
		`${GHL_API_BASE}/medias/${encodeURIComponent(params.mediaId)}`,
	);
	url.searchParams.set("altId", params.locationId);
	url.searchParams.set("altType", "location");

	const res = await fetch(url.toString(), {
		method: "DELETE",
		headers: {
			Accept: "application/json",
			Authorization: `Bearer ${params.token}`,
			Version: MEDIAS_API_VERSION,
		},
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(
			`GHL media delete failed (${res.status}): ${text.slice(0, 300) || res.statusText}`,
		);
	}
}


/**
 * In-memory lock to prevent concurrent `ensureGhlUserFolder` calls for the
 * same user from racing and creating duplicate folders.
 *
 * This only dedupes within a single serverless invocation. Across concurrent
 * Vercel lambdas the cross-invocation lease below (on
 * `users.ghl_folder_resolving_until`) serializes the expensive first
 * resolution so they don't all run the paginated root scan at once.
 */
const _folderLocks = new Map<string, Promise<string>>();

// ── Cross-invocation folder-resolution lease ──────────────────────────────
// Mirrors the GHL token-refresh lease in lib/ghl/index.ts. Without a cached folder
// ID, `_ensureGhlUserFolderInner` scans the shared location root (up to ~20
// paginated GHL calls). The in-memory `_folderLocks` map can't dedupe across
// lambda instances, so concurrent first-time calls would all run that scan and
// hammer GHL into rate-limiting (500s). A short compare-and-set lease lets one
// caller resolve while the others wait for it to publish the folder ID.
const FOLDER_LEASE_TTL_MS = 30_000;
const FOLDER_WAIT_MAX_MS = 15_000;
const FOLDER_WAIT_POLL_MS = 750;

function _folderSleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

async function acquireFolderLease(
	supabase: ReturnType<typeof getServiceSupabase>,
	internalUserId: string,
	force = false,
): Promise<boolean> {
	const nowIso = new Date().toISOString();
	const untilIso = new Date(Date.now() + FOLDER_LEASE_TTL_MS).toISOString();
	let q = supabase
		.from("users")
		.update({ ghl_folder_resolving_until: untilIso } as Record<string, unknown>)
		.eq("id", internalUserId);
	if (!force) {
		q = q.or(
			`ghl_folder_resolving_until.is.null,ghl_folder_resolving_until.lt.${nowIso}`,
		);
	}
	const { data, error } = await q.select("id").maybeSingle();
	if (error) {
		// If the lease can't be taken (e.g. transient DB error), fall through to
		// resolving without it rather than blocking the upload/browse entirely.
		console.warn(
			`[ensureGhlUserFolder] Failed to acquire folder lease for user ${internalUserId}:`,
			error.message,
		);
		return false;
	}
	return !!data;
}

async function releaseFolderLease(
	supabase: ReturnType<typeof getServiceSupabase>,
	internalUserId: string,
): Promise<void> {
	try {
		await supabase
			.from("users")
			.update({ ghl_folder_resolving_until: null } as Record<string, unknown>)
			.eq("id", internalUserId);
	} catch {
		/* best-effort; the TTL frees it otherwise */
	}
}

/**
 * Wait for the lease holder to publish a resolved `ghl_shared_folder_id`.
 * Returns the folder ID if one appears, or null if the holder released the
 * lease without publishing one / we timed out (caller should resolve itself).
 */
async function waitForCachedFolder(
	supabase: ReturnType<typeof getServiceSupabase>,
	internalUserId: string,
): Promise<string | null> {
	const start = Date.now();
	while (Date.now() - start < FOLDER_WAIT_MAX_MS) {
		await _folderSleep(FOLDER_WAIT_POLL_MS);
		const { data } = await supabase
			.from("users")
			.select("ghl_shared_folder_id, ghl_folder_resolving_until")
			.eq("id", internalUserId)
			.maybeSingle();
		if (!data) return null;
		const folderId = (data.ghl_shared_folder_id as string | null) ?? null;
		if (folderId) return folderId;
		const stillLocked =
			!!data.ghl_folder_resolving_until &&
			new Date(data.ghl_folder_resolving_until as string).getTime() >
				Date.now();
		// Lease released but still no folder → let the caller resolve itself.
		if (!stillLocked) return null;
	}
	return null;
}

/** HighLevel could not say whether this user has a folder, so none was created. */
export class GhlFolderLookupError extends Error {
	constructor(userId: string) {
		super(`Could not list HighLevel folders for user ${userId}; try again shortly.`);
		this.name = "GhlFolderLookupError";
	}
}


/**
 * Ensure a per-user folder exists in the shared GHL Media Library. For code
 * that is about to write; a reader uses {@link findGhlUserFolder}. Throws
 * {@link GhlFolderLookupError} rather than create a folder when HighLevel
 * cannot say whether one already exists.
 *
 * Folder structure: `{userId}/` at root, with optional subfolders like
 * `source-files/`, `generations/`, `templates/`.
 *
 * Uses `POST /medias/folder` (Version 2021-07-28) to create folders.
 * Caches the root folder ID in the `users` table to avoid repeated lookups.
 *
 * Deduplicates concurrent calls for the same user via an in-memory lock.
 *
 * @returns The folder ID to upload into (either root or subfolder).
 */
export async function ensureGhlUserFolder(
	token: string,
	internalUserId: string,
	subfolder?: "source-files" | "generations" | "templates",
	/**
	 * Skip the cached folder ID and re-search/re-create from scratch. Use this
	 * to self-heal when a previously-cached folder ID is rejected by GHL (e.g.
	 * the folder was deleted out from under us and a browse returns 422).
	 */
	forceRefresh = false,
): Promise<string> {
	// A forced refresh must not reuse (or be reused by) a normal in-flight
	// resolution that may return the stale cached ID — run it standalone.
	if (forceRefresh) {
		return _ensureGhlUserFolderInner(token, internalUserId, subfolder, true);
	}

	// Build a cache key that includes the subfolder so root-level and
	// subfolder requests don't collide.
	const lockKey = `${internalUserId}:${subfolder ?? "__root__"}`;

	// If another call for the same user is already in-flight, wait for it.
	const inflight = _folderLocks.get(lockKey);
	if (inflight) {
		return inflight;
	}

	const promise = _ensureGhlUserFolderInner(token, internalUserId, subfolder);

	// Store the promise so concurrent calls can reuse it.
	_folderLocks.set(lockKey, promise);

	try {
		return await promise;
	} finally {
		// Clean up after completion so future calls re-check.
		_folderLocks.delete(lockKey);
	}
}

async function _ensureGhlUserFolderInner(
	token: string,
	internalUserId: string,
	subfolder?: "source-files" | "generations" | "templates",
	forceRefresh = false,
): Promise<string> {
	const supabase = getServiceSupabase();
	let rootFolderId: string | null = null;

	// ── 1. Check cached root folder ID (skipped on a forced refresh) ────
	// The Supabase client returns failures in `{ error }` rather than throwing,
	// so surface real DB errors (RLS, connection) instead of silently treating
	// them as a cache miss. We still fall through to a re-resolve on any error.
	if (!forceRefresh) {
		try {
			const { data: user, error } = await supabase
				.from("users")
				.select("ghl_shared_folder_id")
				.eq("id", internalUserId)
				.maybeSingle();
			if (error) {
				console.warn(
					`[ensureGhlUserFolder] Failed to read cached folder ID for user ${internalUserId}:`,
					error.message,
				);
			} else {
				rootFolderId = (user?.ghl_shared_folder_id as string | null) ?? null;
			}
		} catch (readErr) {
			console.warn("[ensureGhlUserFolder] Cache read threw:", readErr);
		}
	}

	// ── 2. Open the folder named with this user id ──────────────────────
	// The cache sometimes points at HighLevel's duplicate ("{user id} (0)"),
	// which is a different folder from the one that holds their files.
	// Listing the location root and picking the exact name corrects that.
	// The answer is remembered for a few hours, so an upload or a browse does
	// not list every account's folder each time; a forced refresh lists now.
	const picked = await pickSharedUserFolderRemembered(supabase, token, internalUserId, forceRefresh);
	if (picked?.ok && picked.rootId) {
		rootFolderId = picked.rootId;
	} else if (picked?.ok) {
		rootFolderId = null;
	} else if (rootFolderId) {
		// The listing failed, often a rate limit. Only a definite answer retires
		// the cached folder: a 429 here says nothing about whether it exists.
		const state = await checkGhlFolder(token, rootFolderId);
		if (state === "gone") {
			console.warn(
				`[ensureGhlUserFolder] Cached folder ${rootFolderId} for user ${internalUserId} no longer valid — re-searching.`,
			);
			rootFolderId = null;
		}
	}

	// ── 3-4. Resolve the root folder under a cross-invocation lease ─────
	// If we still need to resolve (cache miss or stale), serialize across
	// lambda instances so only one caller runs the paginated root scan; the
	// others wait for it to publish the folder ID.
	if (!rootFolderId) {
		let leaseHeld = false;
		try {
			const acquired = await acquireFolderLease(
				supabase,
				internalUserId,
				forceRefresh,
			);
			if (acquired) {
				leaseHeld = true;
			} else {
				// Another invocation is resolving — wait for it to publish.
				const waited = await waitForCachedFolder(supabase, internalUserId);
				if (waited) {
					rootFolderId = waited;
				} else {
					// Holder timed out / gave up — take over the lease ourselves.
					await acquireFolderLease(supabase, internalUserId, true);
					leaseHeld = true;
				}
			}

			if (!rootFolderId) {
				// ── 3. Search for existing folder by name ───────────────
				// A listing that failed is not an empty library: creating now could
				// leave the user a second folder, so this call fails and the next
				// one looks again.
				const roots = await listSharedRootFolders(token);
				if (!roots) throw new GhlFolderLookupError(internalUserId);
				rootFolderId = roots.find((folder) => folder.name === internalUserId)?.id ?? null;
				if (rootFolderId) {
					console.log(
						`[ensureGhlUserFolder] Found existing folder ${rootFolderId} for user ${internalUserId}`,
					);
				}

				// ── 4. Create the root folder if needed ─────────────────
				if (!rootFolderId) {
					console.log(
						`[ensureGhlUserFolder] Creating new folder for user ${internalUserId}`,
					);
					rootFolderId = await createGhlFolder(token, internalUserId, null);
					// HighLevel renames a colliding create to "{name} (0)". If the
					// real folder showed up, use that one.
					const again = await pickSharedUserFolder(token, internalUserId);
					if (again?.ok && again.rootId) rootFolderId = again.rootId;
				}

				if (rootFolderId) {
					await cacheSharedUserFolder(supabase, internalUserId, rootFolderId);
				}
			}
		} finally {
			if (leaseHeld) await releaseFolderLease(supabase, internalUserId);
		}
	}

	if (!subfolder) return rootFolderId;

	// ── 5. Ensure subfolder exists ──────────────────────────────────────
	let subFolderId = await findGhlFolder(token, subfolder, rootFolderId);
	if (!subFolderId) {
		subFolderId = await createGhlFolder(token, subfolder, rootFolderId);
	}

	return subFolderId;
}

/**
 * Find or create a named folder under this user's My Files root. Used when an
 * agent wants a human-readable grouping (a course, a kit) instead of dumping
 * files at the root.
 */
export async function ensureSharedGhlNamedFolder(
	internalUserId: string,
	name: string,
): Promise<string> {
	const token = await getSharedGhlToken();
	const root = await ensureGhlUserFolder(token, internalUserId);
	const trimmed = name.trim();
	if (!trimmed) return root;
	const existing = await findGhlFolder(token, trimmed, root);
	if (existing) return existing;
	return createGhlFolder(token, trimmed, root);
}


/**
 * Search for a folder by exact name inside a parent (null = root).
 *
 * GHL's `query` parameter does fuzzy/substring matching which is unreliable
 * for UUID-style folder names. When searching at root level (parentId=null),
 * we paginate through all root folders and do an exact name match client-side.
 * When searching within a parent, we use `query` for efficiency but still
 * verify the exact name.
 */
async function findGhlFolder(
	token: string,
	folderName: string,
	parentId: string | null,
): Promise<string | null> {
	try {
		if (parentId) {
			// Subfolder search — parentId scopes it, use query for efficiency
			const url = new URL(`${GHL_API_BASE}/medias/files`);
			url.searchParams.set("altType", "location");
			url.searchParams.set("altId", requireSharedGhlLocationId());
			url.searchParams.set("type", "folder");
			url.searchParams.set("query", folderName);
			url.searchParams.set("parentId", parentId);
			url.searchParams.set("limit", "100");

			const res = await fetch(url.toString(), {
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${token}`,
					Version: MEDIAS_API_VERSION,
				},
			});
			if (!res.ok) return null;
			const data = await res.json();
			const files = (data.files ?? data.medias ?? []) as Record<
				string,
				unknown
			>[];
			const match = files.find(
				(f) => (f.name as string) === folderName && f.type === "folder",
			);
			return match ? String(match.id || match._id || "") || null : null;
		}

		const roots = await listSharedRootFolders(token);
		return roots?.find((folder) => folder.name === folderName)?.id ?? null;
	} catch (err) {
		console.warn("[findGhlFolder] Search failed:", err);
		return null;
	}
}

/**
 * Whether a folder still exists. HighLevel answers 404 or 422 for one that is
 * gone; a rate limit, an outage or a token problem is "unknown".
 */
async function checkGhlFolder(
	token: string,
	folderId: string,
): Promise<"exists" | "gone" | "unknown"> {
	// List children of this folder. GHL requires `type` on /medias/files —
	// omitting it returns 422 and would make every cached folder look stale.
	const url = new URL(`${GHL_API_BASE}/medias/files`);
	url.searchParams.set("altType", "location");
	url.searchParams.set("altId", requireSharedGhlLocationId());
	url.searchParams.set("parentId", folderId);
	url.searchParams.set("type", "folder");
	url.searchParams.set("limit", "1");
	url.searchParams.set("sortBy", "createdAt");
	url.searchParams.set("sortOrder", "desc");

	try {
		const res = await fetch(url.toString(), {
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${token}`,
				Version: MEDIAS_API_VERSION,
			},
		});
		if (res.ok) return "exists";
		return res.status === 404 || res.status === 422 ? "gone" : "unknown";
	} catch {
		return "unknown";
	}
}

/** Create a folder in the shared GHL location and return its ID. */
async function createGhlFolder(
	token: string,
	name: string,
	parentId: string | null,
): Promise<string> {
	return createGhlMediaFolder(token, requireSharedGhlLocationId(), name, parentId);
}

/**
 * Create a folder in an arbitrary GHL location's Media Library and return its
 * ID. Generic version of {@link createGhlFolder} usable for any location the
 * caller has a valid token for.
 */
export async function createGhlMediaFolder(
	token: string,
	locationId: string,
	name: string,
	parentId: string | null,
): Promise<string> {
	const body: Record<string, string> = {
		altId: locationId,
		altType: "location",
		name,
	};
	if (parentId) body.parentId = parentId;

	const res = await fetch(`${GHL_API_BASE}/medias/folder`, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
			Version: MEDIAS_API_VERSION,
		},
		body: JSON.stringify(body),
	});

	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(
			`Failed to create GHL folder '${name}': ${res.status} ${text}`,
		);
	}

	const json = (await res.json()) as Record<string, unknown>;
	const folderId = String(json.id || json._id || json.folderId || "");
	if (!folderId)
		throw new Error(`GHL folder '${name}' created but no ID returned`);
	return folderId;
}

// ═══════════════════════════════════════════════════════════════════════════════
// CAMPAIGN MEDIA UPLOAD — Shared `campaigns` folder
// ═══════════════════════════════════════════════════════════════════════════════

/** Name of the top-level folder for all campaign media. */
const CAMPAIGNS_ROOT_FOLDER_NAME = "campaigns";

/**
 * Upload a file into the shared GHL location's `campaigns` folder.
 * Creates the folder if it doesn't exist.
 *
 * @returns GHL media ID + permanent URL.
 */
export async function uploadToCampaignFolder(params: {
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
}): Promise<{ mediaId: string; url: string }> {
	const { filename, contentType, bytes } = params;
	const token = await getSharedGhlToken();

	// Ensure top-level "campaigns" folder exists
	let campaignsFolderId = await findGhlFolder(
		token,
		CAMPAIGNS_ROOT_FOLDER_NAME,
		null,
	);
	if (!campaignsFolderId) {
		campaignsFolderId = await createGhlFolder(
			token,
			CAMPAIGNS_ROOT_FOLDER_NAME,
			null,
		);
	}

	// Upload the file into the campaigns folder
	const form = new FormData();
	form.append("hosted", "false");
	form.append("name", `${Date.now()}_${filename}`);
	form.append("parentId", campaignsFolderId);
	form.append("file", new Blob([bytes], { type: contentType }), filename);

	const url = new URL(`${GHL_API_BASE}/medias/upload-file`);
	url.searchParams.set("altId", requireSharedGhlLocationId());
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
			`Campaign media upload failed (${res.status}): ${text || res.statusText}`,
		);
	}

	const json = (await res.json()) as Record<string, unknown>;
	const mediaId =
		(typeof json.fileId === "string" && json.fileId) ||
		(typeof json._id === "string" && json._id) ||
		(typeof json.id === "string" && json.id) ||
		"";
	const fileUrl =
		(typeof json.url === "string" && json.url) ||
		(typeof json.fileUrl === "string" && json.fileUrl) ||
		"";
	if (!fileUrl)
		throw new Error("Campaign upload succeeded but no URL returned");
	// An answer that is not HighLevel's own address stores no file; the entry
	// it made is deleted before this fails.
	const copied = await requireHighLevelCopy({ url: fileUrl, mediaId }, "Campaign media upload", (id) =>
		deleteGhlMediaWithToken({ token, locationId: requireSharedGhlLocationId(), mediaId: id }),
	);

	return { mediaId, url: copied };
}
