import type { AppRequest } from "@/src/web/http";
import { isHighLevelFileHost, isOwnSupabaseStorageUrl } from "@/lib/storage/urls";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { readAllowedUrlBytes } from "@/lib/util/url-bytes";

/** A generated still is a few MB. */
const MAX_STILL_BYTES = 40 * 1024 * 1024;

const STILL_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/avif", "image/gif"]);

/** HighLevel's file hosts over https, or this install's own Supabase storage (not any Supabase project). */
function stillUrlAllowed(raw: string | URL): boolean {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return false;
	}
	if (isOwnSupabaseStorageUrl(url.toString())) return true;
	return url.protocol === "https:" && isHighLevelFileHost(url.hostname.toLowerCase());
}

/** Browser CORS fallback when filing a generated still into HighLevel. */
export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { url?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const url = typeof body.url === "string" ? body.url.trim() : "";
	if (!stillUrlAllowed(url)) {
		return Response.json({ error: "That image URL cannot be fetched" }, { status: 400 });
	}

	let read: Awaited<ReturnType<typeof readAllowedUrlBytes>>;
	try {
		// Each redirect is held to the same hosts.
		read = await readAllowedUrlBytes(url, stillUrlAllowed, { cap: MAX_STILL_BYTES, timeoutMs: 60_000 });
	} catch (err) {
		return Response.json(
			{ error: `Could not download image (${err instanceof Error ? err.message : "failed"})` },
			{ status: 502 },
		);
	}
	// An image type we know, never the upstream's word for anything else (an SVG or a page).
	const upstream = (read.contentType ?? "").split(";")[0]?.trim() ?? "".toLowerCase();
	const type = STILL_TYPES.has(upstream) ? upstream : "application/octet-stream";
	return new Response(read.bytes, {
		headers: {
			"Content-Type": type,
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "sandbox",
			"Cache-Control": "no-store",
		},
	});
}
