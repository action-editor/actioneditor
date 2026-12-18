import type { AppRequest } from "@/src/web/http";
import { libraryItemIdFromToken, readLinkedItem, shouldStreamShareRead } from "@/lib/share/links";
import { ShareLinkError } from "@/lib/storage/providers";
import { streamedReadHeaders } from "@/lib/storage/serve-read";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/share-links/file/<token> — one file of a pasted shared link (Google
 * Drive, Dropbox, S3), read in place (lib/share/links.ts).
 *
 * The token is the library item id signed by us, so the address works with no
 * session: boxes, Salad and hosted import fetch library URLs that way. Each
 * request reads a fresh provider URL with the item owner's credential and
 * redirects to it. Streamed through here instead, passing Range on for seeking:
 * - a download that needs a credential (Dropbox);
 * - a page's own fetch (Sec-Fetch-Mode: cors, or ?stream=1): the editor reads
 *   the bytes to decode them, and a redirect to S3 or Drive would need
 *   CORS headers those hosts do not send. A <video> tag (no-cors) and servers
 *   (no Sec-Fetch-Mode) keep the redirect, so the bytes skip us.
 *
 * Every answer allows any origin: the signed token is the permission, and the
 * desktop app's pages (http://127.0.0.1:47615) read it cross-origin.
 */

const CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
};

async function handle(request: AppRequest, token: string, head: boolean): Promise<Response> {
	const itemId = libraryItemIdFromToken(token);
	if (!itemId) return Response.json({ error: "File not found" }, { status: 404, headers: CORS });

	let read: Awaited<ReturnType<typeof readLinkedItem>>;
	try {
		read = await readLinkedItem(getServiceSupabase(), itemId);
	} catch (e) {
		if (e instanceof ShareLinkError) {
			return Response.json({ error: e.message, code: e.code }, { status: e.code === "not_found" ? 404 : e.status, headers: CORS });
		}
		console.error("[share-links/file] read failed:", e);
		return Response.json({ error: "File is unavailable" }, { status: 502, headers: CORS });
	}

	if (!shouldStreamShareRead(read, request)) {
		return new Response(null, {
			status: 302,
			headers: {
				Location: read.url,
				// The provider URL expires and the owner can unshare: never cache the redirect.
				"Cache-Control": "private, no-store",
				...CORS,
			},
		});
	}

	const headers: Record<string, string> = { ...(read.headers ?? {}) };
	const range = request.headers.get("range");
	if (range) headers.Range = range;
	const upstream = await fetch(read.url, { method: read.method ?? "GET", headers });
	if (!upstream.ok && upstream.status !== 206) {
		await upstream.body?.cancel().catch(() => {});
		return Response.json({ error: `The provider refused the download (${upstream.status})` }, { status: 502, headers: CORS });
	}
	// A safe type only (the owner's file could be a page), nosniff and a sandbox.
	// Dropbox answers application/octet-stream; nothing better is known here.
	const out = streamedReadHeaders(upstream.headers, { "Cache-Control": "private, no-store", Vary: "Sec-Fetch-Mode", ...CORS });
	if (head) {
		await upstream.body?.cancel().catch(() => {});
		return new Response(null, { status: upstream.status, headers: out });
	}
	return new Response(upstream.body, { status: upstream.status, headers: out });
}

export async function GET(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return handle(request, (await params).token, false);
}

export async function HEAD(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return handle(request, (await params).token, true);
}

export function OPTIONS() {
	return new Response(null, {
		status: 204,
		headers: { ...CORS, "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS", "Access-Control-Allow-Headers": "Range", "Access-Control-Max-Age": "86400" },
	});
}
