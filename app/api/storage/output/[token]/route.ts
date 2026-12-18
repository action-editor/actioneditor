import type { AppRequest } from "@/src/web/http";
import { readOutputFile } from "@/lib/storage/output-destination";
import { serveStorageRead, storageReadOptions } from "@/lib/storage/serve-read";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/storage/output/<token> — a render or export that lives in the
 * person's own storage (lib/storage/output-destination.ts; S3 today).
 *
 * The token names the object and the connection that reads it, signed by us,
 * so the address works with no session: it is what a render's output_url
 * holds, and posting, boxes and downloads fetch it like any media URL. Each
 * request makes a fresh provider URL with the owner's credential and redirects
 * to it; a page's own fetch (Sec-Fetch-Mode: cors, or ?stream=1) is streamed
 * through here with Range passed on, since the person's bucket need not allow
 * this site to read it (the same rule as /api/share-links/file).
 *
 * Removing the connection makes the address answer 404: the file is still in
 * the person's storage, and reconnecting the same account brings it back.
 */

function handle(request: AppRequest, token: string, head: boolean): Promise<Response> {
	return serveStorageRead(request, () => readOutputFile(getServiceSupabase(), token), {
		head,
		notFound: "File not found, or its storage connection was removed",
		where: "storage/output",
	});
}

export async function GET(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return handle(request, (await params).token, false);
}

export async function HEAD(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return handle(request, (await params).token, true);
}

export function OPTIONS() {
	return storageReadOptions();
}
