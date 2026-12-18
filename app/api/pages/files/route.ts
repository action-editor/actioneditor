import type { AppRequest } from "@/src/web/http";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { findDownload, onAnotherSite, withType } from "@/lib/pages/downloads";
import { visibleSiteBlocks } from "@/lib/pages/site";
import { savedHomepageForRequest } from "@/lib/pages/store";
import { streamedReadHeaders } from "@/lib/storage/serve-read";
import { publicFetch } from "@/lib/util/url-bytes";

/** Long enough for a large file on a slow line; the host's own limits are shorter. */
const TIMEOUT_MS = 10 * 60 * 1000;

/**
 * GET /api/pages/files?page=/press&file=https://… — one file of a downloads
 * block (lib/pages/blocks/downloads.ts) that is kept on another site, as a
 * download. A browser ignores a link's `download` for another site's file, and
 * may not be allowed to read it for the zip.
 *
 * Not an open relay: it answers only for an address the site's owner put in a
 * downloads block that this visitor can see on that page. The address is read
 * as any address someone typed is (public hosts only, lib/util/url-bytes.ts),
 * and always handed over as a download, never as a page of this site.
 */
export async function GET(request: AppRequest) {
	const gone = () => Response.json({ error: "This file isn't available." }, { status: 404, headers: { "Cache-Control": "no-store" } });
	const page = request.nextUrl.searchParams.get("page") ?? "";
	const address = request.nextUrl.searchParams.get("file") ?? "";
	if (!page.startsWith("/") || !address) return gone();
	const blocks = page === "/" ? await savedHomepageForRequest() : await visibleSiteBlocks(page, await readFirstPartyInternalUserId().catch(() => null));
	const found = blocks && findDownload(blocks, address);
	if (!found) return gone();

	// This site's own file: the browser fetches it (a Worker can't call its own address).
	const own = onAnotherSite(address) ? new URL(address) : null;
	if (!own || own.host === request.nextUrl.host) {
		const location = own ? `${own.pathname}${own.search}` : address;
		return new Response(null, { status: 302, headers: { Location: location, "Cache-Control": "no-store" } });
	}

	let upstream: Response;
	try {
		upstream = await publicFetch(address, { headers: { "Accept-Encoding": "identity" }, signal: AbortSignal.any([request.signal, AbortSignal.timeout(TIMEOUT_MS)]) });
	} catch (e) {
		console.warn("[pages/files] not read:", e instanceof Error ? e.message : e);
		return Response.json({ error: "This file isn't available." }, { status: 502, headers: { "Cache-Control": "no-store" } });
	}
	if (!upstream.ok) {
		await upstream.body?.cancel().catch(() => {});
		return Response.json({ error: "This file isn't available." }, { status: 502, headers: { "Cache-Control": "no-store" } });
	}
	const headers = streamedReadHeaders(upstream.headers, { "Cache-Control": "private, max-age=300" });
	// A host that compressed it all the same: its length is not the length sent on.
	if (upstream.headers.get("content-encoding")) headers.delete("content-length");
	const filename = withType(found.filename, upstream.headers.get("content-type"));
	const ascii = filename.replace(/[^\x20-\x7e]+/g, "_").replace(/["\\%]/g, "_");
	const encoded = encodeURIComponent(filename).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	headers.set("Content-Disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`);
	return new Response(upstream.body, { status: 200, headers });
}
