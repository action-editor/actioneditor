import type { SupabaseClient } from "@supabase/supabase-js";
import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	assertMediaAccess,
	listOwnSharedStorageFiles,
	MediaAccessError,
	type MediaFileRow,
} from "@/lib/media/access";
import { indexedFileUrl } from "@/lib/storage/provider-file-index";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/media/file/[fileId] — resolve a shared file to something playable.
 *
 * `fileId` is a `media_files.id`. The permission check runs against the caller,
 * and the URL is then resolved with the *owner's* access, which is what lets
 * someone open a file from storage they have no connection to.
 *
 * This is deliberately not a byte gate, and it is not on the hot path. HighLevel
 * URLs are public by design and handed out directly all over the
 * app, so `listSharedWithMe` gives shared rows those URLs straight away — they
 * have to work from Salad's Node side and from `copyToFilesafe`, neither of which
 * has a browser session. Per-file permissions govern *discoverability*: whose
 * library a file appears in and who can select it, not possession of a URL.
 *
 * What reaches this route is therefore mostly the occasional HighLevel or My Files
 * file too new or too obscure for the bulk lookup to have resolved.
 */

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

/**
 * A URL the server can fetch for a catalogued file, resolved with the owner's
 * access. Tried cheapest-first; the subtree walk is a last resort because it
 * costs several provider calls.
 */
async function resolveOwnerUrl(
	supabase: SupabaseClient,
	file: MediaFileRow,
): Promise<string | null> {
	// HighLevel / My Files. Anything this app uploaded is in the object ledger,
	// under the file owner's account: a row another account wrote for the same
	// id is not where this file lives.
	const { data: ledger } = await supabase
		.from("storage_objects")
		.select("url")
		.eq("ghl_media_id", file.file_id)
		.eq("user_id", file.owner_id)
		.limit(1)
		.maybeSingle();
	if (ledger?.url) return ledger.url as string;

	const { data: projectItem } = await supabase
		.from("library_items")
		.select("url")
		.eq("source", "ghl")
		.eq("source_id", file.file_id)
		.eq("user_id", file.owner_id)
		.limit(1)
		.maybeSingle();
	if (projectItem?.url) return projectItem.url as string;

	// Our own file index: filled by My Files walks and by pipeline selections.
	const indexed = await indexedFileUrl(supabase, file.file_id);
	if (indexed) return indexed;

	if (file.provider === "SharedStorage") {
		const own = await listOwnSharedStorageFiles(supabase, file.owner_id);
		const match = own.find((f) => String(f.id || f._id || "") === file.file_id);
		if (match?.url) return String(match.url);
	}

	return null;
}

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ fileId: string }> },
) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { fileId } = await params;
	const supabase = getServiceSupabase();

	const { data: file } = await supabase
		.from("media_files")
		.select(
			"id, owner_id, provider, source_id, file_id, name, content_type, size_bytes, visibility",
		)
		.eq("id", fileId)
		.maybeSingle();

	// 404 rather than 403 throughout, so this cannot be used to test whether an id
	// exists.
	if (!file) return Response.json({ error: "File not found" }, { status: 404 });

	const row = file as MediaFileRow;

	try {
		await assertMediaAccess(
			supabase,
			userId,
			{ provider: row.provider, sourceId: row.source_id, fileId: row.file_id },
			"viewer",
		);
	} catch (e) {
		if (e instanceof MediaAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	let url: string | null;
	try {
		url = await resolveOwnerUrl(supabase, row);
	} catch (e) {
		console.error("[media-file] URL resolution failed:", e);
		return Response.json({ error: "File is unavailable" }, { status: 502 });
	}
	if (!url)
		return Response.json({ error: "File is unavailable" }, { status: 502 });

	// Redirect for every provider: the CDN does the transfer and
	// range requests, so seeking in a shared video keeps working without this
	// route sitting in the data path.
	return new Response(null, {
		status: 302,
		headers: {
			Location: url,
			// A provider URL can expire and the grant can be revoked, so a shared cache
			// must not answer a later request from this redirect.
			"Cache-Control": "private, no-store",
		},
	});
}
