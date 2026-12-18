import type { SupabaseClient } from "@supabase/supabase-js";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { POST_MEDIA_BUCKET_PRIVATE, POST_MEDIA_BUCKET_PUBLIC } from "@/lib/storage/post-media";
import { isOwnSupabaseStorageUrl } from "@/lib/storage/urls";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A HighLevel media id and the like: safe inside a PostgREST filter. */
const PLAIN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SIGNED_TTL = 3600;

/** Bucket and path of a storage URL on this install's own Supabase, else null. */
export function storagePathFromUrl(url: string): { bucket: string; path: string } | null {
	if (!isOwnSupabaseStorageUrl(url)) return null;
	try {
		const u = new URL(url);
		const marker = "/storage/v1/object/";
		const rest = u.pathname.slice(u.pathname.indexOf(marker) + marker.length);
		const parts = rest.replace(/^(sign|public|authenticated)\//, "").split("/");
		const bucket = parts.shift();
		if (!bucket || !parts.length) return null;
		const path = decodeURIComponent(parts.join("/"));
		if (path.split("/").some((p) => p === ".." || p === ".")) return null;
		return { bucket, path };
	} catch {
		return null;
	}
}

/** True when the owner's storage ledger or library has a row with this URL. */
async function ownerHasUrl(supabase: SupabaseClient, ownerId: string, url: string): Promise<boolean> {
	for (const table of ["storage_objects", "library_items"] as const) {
		const { data } = await supabase.from(table).select("url").eq("user_id", ownerId).eq("url", url).limit(1).maybeSingle();
		if (data?.url) return true;
	}
	return false;
}

/**
 * A URL the offer's owner may hand out, or null. A file on this install's
 * storage must be under the owner's own prefix (`{ownerId}/...`): the
 * private bucket is signed with the service role, so a path is the only
 * thing between a collaborator and every account's files. Any other URL is
 * returned as it is and only ever read through the public-only reader.
 */
async function ownersUrl(
	supabase: SupabaseClient,
	ownerId: string,
	url: string,
	/** The URL came from a row of the owner's (ledger, library), which is proof enough. */
	proven = false,
): Promise<string | null> {
	if (!/^https?:\/\//i.test(url)) return null;
	const parsed = storagePathFromUrl(url);
	if (!parsed) {
		// Supabase-shaped but not ours: not read or signed here.
		return /\/storage\/v1\/object\//.test(url) ? null : url;
	}
	if (!proven && !parsed.path.startsWith(`${ownerId}/`) && !(await ownerHasUrl(supabase, ownerId, url))) return null;
	if (parsed.bucket === POST_MEDIA_BUCKET_PUBLIC) return url;
	if (parsed.bucket !== POST_MEDIA_BUCKET_PRIVATE && !url.includes("/object/sign/")) return url;
	return (await supabaseBucket(parsed.bucket, supabase).signRead(parsed.path, SIGNED_TTL).catch(() => "")) || null;
}

/**
 * Resolve a stack item pointer to a URL the current viewer can fetch.
 * Always uses the offer owner's library / storage, not the collaborator's ACL,
 * and only rows and paths that are the owner's: the pointer is whatever an
 * editor of the offer typed.
 */
export async function resolveOfferFileUrl(
	supabase: SupabaseClient,
	ownerId: string,
	ref: string,
): Promise<string | null> {
	if (!ref || !ownerId) return null;
	if (/^https?:\/\//i.test(ref)) return ownersUrl(supabase, ownerId, ref);

	if (UUID_RE.test(ref)) {
		const { data: file } = await supabase
			.from("media_files")
			.select("id, owner_id, provider, source_id, file_id")
			.eq("id", ref)
			.eq("owner_id", ownerId)
			.maybeSingle();
		if (file) {
			const { data: ledger } = await supabase
				.from("storage_objects")
				.select("url")
				.eq("user_id", ownerId)
				.eq("ghl_media_id", file.file_id)
				.limit(1)
				.maybeSingle();
			if (ledger?.url) return ownersUrl(supabase, ownerId, ledger.url as string, true);
			const { data: projectItem } = await supabase
				.from("library_items")
				.select("url")
				.eq("user_id", ownerId)
				.eq("source_id", file.file_id)
				.limit(1)
				.maybeSingle();
			if (projectItem?.url) return ownersUrl(supabase, ownerId, projectItem.url as string, true);
		}
		const { data: item } = await supabase
			.from("library_items")
			.select("url")
			.eq("id", ref)
			.eq("user_id", ownerId)
			.maybeSingle();
		if (item?.url) return ownersUrl(supabase, ownerId, item.url as string, true);
	}

	// A bare id is only ever matched as one, never spliced into a filter.
	if (!PLAIN_ID_RE.test(ref)) return null;
	const { data: owned } = await supabase
		.from("storage_objects")
		.select("url")
		.eq("user_id", ownerId)
		.eq("ghl_media_id", ref)
		.limit(1)
		.maybeSingle();
	if (owned?.url) return ownersUrl(supabase, ownerId, owned.url as string, true);
	return null;
}
