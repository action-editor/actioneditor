/**
 * Serving a file that lives in storage we read with a credential (a person's
 * bucket, this install's account bucket): redirect to a fresh provider URL,
 * or stream it through here for a page's own fetch (Sec-Fetch-Mode: cors, or
 * ?stream=1) with Range passed on, since the bucket need not allow this site
 * to read it. Used by /api/storage/output/<token> and /api/storage/account/<token>.
 */

import type { AppRequest } from "@/src/web/http";
import { shouldStreamShareRead } from "@/lib/share/links";
import type { ShareRead } from "@/lib/storage/providers/types";

export const STORAGE_READ_CORS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
};

const PASS_HEADERS = ["content-length", "content-range", "accept-ranges", "last-modified", "etag"];

/** Image types a browser only ever draws: not SVG, which is a document. */
const SAFE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon"]);

/**
 * The Content-Type a stored file is served with from this origin: its own
 * when it is audio, video or a raster image, else application/octet-stream.
 * The type is the uploader's word, and an HTML or SVG file served as itself
 * here would run its script as this site.
 */
export function safeServedType(upstream: string | null): string {
	const type = (upstream ?? "").split(";")[0]?.trim() ?? "".toLowerCase();
	if (/^(audio|video)\/[a-z0-9.+-]+$/.test(type) || SAFE_IMAGE_TYPES.has(type)) return type;
	return "application/octet-stream";
}

/**
 * The headers a streamed storage read answers with: the upstream's length,
 * range and validators (so a video still seeks), a safe type, and never a
 * page: nosniff, a sandbox, and a download for anything not media.
 */
export function streamedReadHeaders(upstream: Headers, base: Record<string, string>): Headers {
	const out = new Headers(base);
	for (const h of PASS_HEADERS) {
		const v = upstream.get(h);
		if (v) out.set(h, v);
	}
	const type = safeServedType(upstream.get("content-type"));
	out.set("Content-Type", type);
	if (type === "application/octet-stream") out.set("Content-Disposition", "attachment");
	out.set("X-Content-Type-Options", "nosniff");
	out.set("Content-Security-Policy", "sandbox");
	return out;
}

/**
 * Answer one read. `read` throws: 502; resolves null: 404 with `notFound`.
 */
export async function serveStorageRead(
	request: AppRequest,
	read: () => Promise<ShareRead | null>,
	opts: { head: boolean; notFound: string; where: string },
): Promise<Response> {
	const CORS = STORAGE_READ_CORS;
	let answer: ShareRead | null;
	try {
		answer = await read();
	} catch (e) {
		console.error(`[${opts.where}] read failed:`, e);
		return Response.json({ error: "File is unavailable" }, { status: 502, headers: CORS });
	}
	if (!answer) return Response.json({ error: opts.notFound }, { status: 404, headers: CORS });

	if (!shouldStreamShareRead(answer, request)) {
		return new Response(null, {
			status: 302,
			// The provider URL expires and access can be removed: never cache the redirect.
			headers: { Location: answer.url, "Cache-Control": "private, no-store", ...CORS },
		});
	}

	const headers: Record<string, string> = { ...(answer.headers ?? {}) };
	const range = request.headers.get("range");
	if (range) headers.Range = range;
	const upstream = await fetch(answer.url, { method: answer.method ?? "GET", headers });
	if (!upstream.ok && upstream.status !== 206) {
		await upstream.body?.cancel().catch(() => {});
		return Response.json(
			{ error: upstream.status === 404 ? "The file is no longer in your storage" : `The provider refused the download (${upstream.status})` },
			{ status: upstream.status === 404 ? 404 : 502, headers: CORS },
		);
	}
	const out = streamedReadHeaders(upstream.headers, { "Cache-Control": "private, no-store", Vary: "Sec-Fetch-Mode", ...CORS });
	if (opts.head) {
		await upstream.body?.cancel().catch(() => {});
		return new Response(null, { status: upstream.status, headers: out });
	}
	return new Response(upstream.body, { status: upstream.status, headers: out });
}

export function storageReadOptions(): Response {
	return new Response(null, {
		status: 204,
		headers: {
			...STORAGE_READ_CORS,
			"Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
			"Access-Control-Allow-Headers": "Range",
			"Access-Control-Max-Age": "86400",
		},
	});
}
