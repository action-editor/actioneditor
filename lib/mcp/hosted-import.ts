/**
 * lib/mcp/hosted-import.ts — Ingest a link as a real copy instead of a string.
 *
 * The copy reads the file's bytes on our server and uploads them to HighLevel
 * (integrations/highlevel/url-copy.ts), up to 400 MB a file (SERVER_COPY_MAX_BYTES); a larger
 * one is not copied. The copy counts against the account's storage like any
 * upload (assertStorageRoom and the ledger, in the same file). The
 * result is a permanent CDN URL on a host we know serves CORS headers.
 * HighLevel's own import by URL (`hosted=true`) is not used: it answers with
 * the source URL instead of a copy (seen on production 2026-11-18).
 *
 * The CORS headers are why project sources want a copy. A link can be a genuine,
 * publicly fetchable MP4 and still be useless to us: the browser has to fetch it
 * to hydrate media for a render, and a host that sends no `Access-Control-Allow-
 * Origin` fails that fetch even though the server-side probe passed. Storing the
 * user's original link means discovering this at export time as a black frame.
 *
 * Hosting is best-effort by design. If the import fails we keep the verified URL
 * and say so, because a source row that exists with a caveat is more useful than
 * a hard failure on a link we already proved is real.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { SPLIT_THRESHOLD_BYTES } from "@/lib/bulk-generate/source-parts";
import type { SourceAddress } from "@/lib/source/identity";
import {
	identityCopied,
	identityStored,
	storedAddress,
} from "@/lib/source/identity-write";
import { uploadForUserByUrl } from "@/integrations/highlevel";
import { SERVER_COPY_MAX_BYTES, SERVER_COPY_TIMEOUT_MS } from "@/lib/util/url-bytes";
import {
	POST_MEDIA_BUCKET_PRIVATE,
	POST_MEDIA_BUCKET_PUBLIC,
} from "@/lib/storage/post-media";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { isGhlUrl, isSupabaseUrl } from "@/lib/storage/urls";
import type { AccountUploadResult } from "@/lib/storage/account-upload-result";

export interface HostedImportResult {
	/** The URL to store: the hosted copy when we got one, else the input. */
	url: string;
	/** True when `url` is a permanent copy on our own storage. */
	hosted: boolean;
	/** Why hosting didn't happen or wasn't needed. */
	note?: string;
	storage?: string;
	mediaId?: string | null;
	/** Set when a copy was attempted and failed — surface this to the caller. */
	warning?: string;
	/** The copy's address (provider, file id), when a copy was made and has one. */
	copy?: SourceAddress | null;
}

/** Filename from a URL path, falling back to something dated and generic. */
export function deriveFilenameFromUrl(
	url: string,
	fallbackExt = "mp4",
): string {
	try {
		const path = new URL(url).pathname;
		const last = decodeURIComponent(
			path.split("/").filter(Boolean).pop() ?? "",
		);
		if (last && /\.[a-z0-9]{2,5}$/i.test(last)) return last;
		if (last) return `${last}.${fallbackExt}`;
	} catch {
		// Not a parseable URL — the generic name below is the answer.
	}
	return `import-${Date.now()}.${fallbackExt}`;
}

/**
 * Whether an upload result is a copy we own: on HighLevel's own address, or a
 * new object in our Supabase (the fallback while shared HighLevel fails).
 * Anything else, the source URL above all, is a link and not a copy.
 */
export function isOwnCopy(result: AccountUploadResult, sourceUrl: string): boolean {
	if (!result.url || result.url === sourceUrl) return false;
	if (result.storage === "ghl") return isGhlUrl(result.url);
	if (result.storage === "supabase") return isSupabaseUrl(result.url);
	return false;
}

/**
 * Copy a verified media link into our own storage server-side.
 *
 * @param fileUrl The *verified, normalized* URL (see verifyMediaLink) — never a
 * raw share link, since the copy would store the share page.
 */
export async function importMediaLinkServerSide(
	params: {
		internalUserId: string;
		fileUrl: string;
		filename?: string;
		/** Pass false to store the link as-is (already-permanent URLs, tests). */
		hosted?: boolean;
	},
	deps: { uploadForUserByUrl?: typeof uploadForUserByUrl } = {},
): Promise<HostedImportResult> {
	const { internalUserId, fileUrl } = params;
	const filename = params.filename || deriveFilenameFromUrl(fileUrl);

	if (params.hosted === false) {
		return {
			url: fileUrl,
			hosted: false,
			note: "Stored the link as given (hosted import was declined). The browser has to be able to fetch this URL directly at render time.",
		};
	}

	// Already on the CDN we would copy it to.
	if (isGhlUrl(fileUrl)) {
		return {
			url: fileUrl,
			hosted: true,
			note: "Already a permanent storage URL.",
		};
	}

	try {
		const result = await (deps.uploadForUserByUrl ?? uploadForUserByUrl)({
			internalUserId,
			filename,
			fileUrl,
			maxBytes: SERVER_COPY_MAX_BYTES,
			timeoutMs: SERVER_COPY_TIMEOUT_MS,
		});
		// A link is not reported as hosted: it keeps the source with the warning below.
		if (!isOwnCopy(result, fileUrl)) {
			throw new Error(`storage answered with a link (${result.storage}), not a copy`);
		}
		return {
			url: result.url,
			hosted: true,
			storage: result.storage,
			mediaId: result.ghl?.mediaId ?? null,
			copy: storedAddress(internalUserId, result),
		};
	} catch (e) {
		return {
			url: fileUrl,
			hosted: false,
			warning: `Could not copy the file into your storage (${
				e instanceof Error ? e.message : String(e)
			}), so the original link was stored instead. If that host blocks cross-origin reads, rendering will fail later — re-add the file with account_upload_link if it does.`,
		};
	}
}

/**
 * Put a hosted copy on file identity (SOURCE_IDENTITY_WRITE).
 * A copy of a provider file
 * (`original`, one of this account's) joins that file; a copy of a bare link,
 * which has no address, is the first address of its content and is named.
 * Nothing is measured: the copy's bytes are read and uploaded in
 * integrations/highlevel/url-copy.ts and are not handed back here. Never throws.
 */
export async function noteHostedCopy(
	supabase: Pick<SupabaseClient, "rpc" | "from">,
	imported: HostedImportResult,
	opts: { userId: string; original?: SourceAddress | null },
): Promise<void> {
	if (!imported.copy) return;
	if (opts.original) {
		await identityCopied(supabase, opts.original, imported.copy, {
			what: "link import",
			userId: opts.userId,
		});
		return;
	}
	await identityStored(supabase, imported.copy, { what: "link import" });
}

/**
 * The bucket and object path inside a Supabase storage URL, or null if the URL
 * isn't one. Handles both public and signed object URLs.
 */
export function parseSupabaseObjectUrl(
	rawUrl: string,
): { bucket: string; path: string } | null {
	let u: URL;
	try {
		u = new URL(rawUrl);
	} catch {
		return null;
	}
	const m = u.pathname.match(
		/\/storage\/v1\/object\/(?:public|sign|authenticated)\/([^/]+)\/(.+)$/,
	);
	if (!m) return null;
	try {
		return { bucket: decodeURIComponent(m[1]), path: decodeURIComponent(m[2]) };
	} catch {
		return null;
	}
}

/**
 * Worker Comfy artifacts land at `fleet/{userId}/{jobId}.ext` in post-media
 * because the box cannot hold a GHL token. After My Files (GHL) has the copy,
 * this path is only a duplicate bill.
 */
export function isFleetArtifactPath(userId: string, path: string): boolean {
	const id = userId.trim();
	if (!id) return false;
	const prefix = `fleet/${id}/`;
	return path.startsWith(prefix) && path.length > prefix.length;
}

export async function dropFleetStagingObject(params: {
	supabase: SupabaseClient;
	url: string;
	userId: string;
}): Promise<boolean> {
	const parsed = parseSupabaseObjectUrl(params.url);
	if (!parsed) return false;
	if (
		parsed.bucket !== POST_MEDIA_BUCKET_PUBLIC &&
		parsed.bucket !== POST_MEDIA_BUCKET_PRIVATE
	) {
		return false;
	}
	if (!isFleetArtifactPath(params.userId, parsed.path)) return false;
	return supabaseBucket(parsed.bucket, params.supabase)
		.remove([parsed.path])
		.then(
			() => true,
			() => false,
		);
}

/**
 * Delete the Supabase object a presigned `source_upload_url` PUT landed in, once
 * the bytes live on the permanent CDN. Staging is the whole role that object
 * plays; leaving it behind means paying to store every source twice.
 *
 * Deletion is gated on the path belonging to the project we just verified access
 * to (`{ownerId}/{projectId}/posts/...`), so a caller cannot hand us someone
 * else's storage URL and have us remove it.
 */
export async function dropStagedSupabaseObject(params: {
	supabase: SupabaseClient;
	url: string;
	projectId: string;
}): Promise<boolean> {
	const parsed = parseSupabaseObjectUrl(params.url);
	if (!parsed) return false;
	if (
		parsed.bucket !== POST_MEDIA_BUCKET_PUBLIC &&
		parsed.bucket !== POST_MEDIA_BUCKET_PRIVATE
	) {
		return false;
	}
	if (
		!params.projectId ||
		!parsed.path.includes(`/${params.projectId}/posts/`)
	) {
		return false;
	}
	return supabaseBucket(parsed.bucket, params.supabase)
		.remove([parsed.path])
		.then(
			() => true,
			() => false,
		);
}

/**
 * A hosted import lands one large file, which every downstream decode then has
 * to seek inside. Past the split threshold the caller should follow up with
 * `source_rechunk` so deep clips read from a small part instead.
 */
export function rechunkAdvice(
	sizeBytes: number | null | undefined,
): string | null {
	if (!sizeBytes || sizeBytes <= SPLIT_THRESHOLD_BYTES) return null;
	const gb = (sizeBytes / 1_000_000_000).toFixed(1);
	return `This is a single ${gb} GB file. Call source_rechunk on it so it is split into parts and deep clips decode reliably.`;
}
