import type { AppRequest } from "@/src/web/http";
import { readAllowedUrlBytes } from "@/lib/util/url-bytes";

/**
 * GET /api/social-avatar?url=<upstream>&name=<display name>
 *
 * Proxies social-platform avatar thumbnails (Facebook / Instagram / TikTok /
 * LinkedIn / X / YouTube CDNs) so the browser never makes the cross-origin
 * request that was logging 403s. Those signed CDN URLs expire and are
 * hotlink-protected; once a URL is stale the upstream returns 403 regardless of
 * who fetches it.
 *
 * This endpoint ALWAYS returns 200 with a valid image:
 *   - the upstream bytes when the fetch succeeds, or
 *   - a generated initials SVG fallback otherwise.
 * Because it never returns an error status, there is no console noise, and a
 * clean initials avatar renders in place of the broken image.
 *
 * SSRF guard: only https URLs on a small allowlist of social CDN hosts are
 * fetched; anything else falls straight through to the SVG fallback.
 */

const ALLOWED_SUFFIXES = [
	"fbcdn.net", // Facebook / Instagram
	"cdninstagram.com",
	"tiktokcdn.com", // TikTok
	"tiktokcdn-us.com",
	"ibyteimg.com",
	"ttwstatic.com",
	"licdn.com", // LinkedIn
	"twimg.com", // X / Twitter
	"ggpht.com", // YouTube
	// Profile-photo hosts only. Not googleusercontent.com, akamaihd.net or
	// cloudfront.net as a whole: anyone can publish a file under those.
	"yt3.googleusercontent.com",
	"lh3.googleusercontent.com",
];

/** Raster types only: an SVG is a document that can carry script. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);

/** An avatar is tens of KB; a cap keeps a wrong URL from filling memory. */
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

/** On every answer: never sniffed into another type, and never a page with script. */
const SAFE_HEADERS = {
	"X-Content-Type-Options": "nosniff",
	"Content-Security-Policy": "sandbox",
};

function isAllowed(u: URL): boolean {
	if (u.protocol !== "https:") return false;
	const host = u.hostname.toLowerCase();
	return ALLOWED_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

function escapeXml(s: string): string {
	return s.replace(/[<>&"']/g, (c) =>
		c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === "&" ? "&amp;" : c === '"' ? "&quot;" : "&#39;",
	);
}

function initialsSvg(name: string): string {
	const trimmed = (name || "").trim();
	const letter = escapeXml((trimmed[0] || "?").toUpperCase());
	let h = 0;
	for (let i = 0; i < trimmed.length; i++) h = (h * 31 + trimmed.charCodeAt(i)) >>> 0;
	const hue = h % 360;
	const bg = `hsl(${hue} 60% 88%)`;
	const fg = `hsl(${hue} 50% 32%)`;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72" viewBox="0 0 72 72"><rect width="72" height="72" rx="36" fill="${bg}"/><text x="50%" y="50%" dy=".35em" text-anchor="middle" font-family="system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif" font-size="34" font-weight="700" fill="${fg}">${letter}</text></svg>`;
}

function svgFallback(name: string): Response {
	return new Response(initialsSvg(name), {
		status: 200,
		headers: {
			"Content-Type": "image/svg+xml; charset=utf-8",
			...SAFE_HEADERS,
			// Short cache: a stale URL may become valid again after a reconnect.
			"Cache-Control": "public, max-age=3600",
		},
	});
}

export async function GET(request: AppRequest) {
	const sp = request.nextUrl.searchParams;
	const raw = sp.get("url");
	const name = sp.get("name") || "?";

	if (!raw) return svgFallback(name);

	let target: URL;
	try {
		target = new URL(raw);
	} catch {
		return svgFallback(name);
	}
	if (!isAllowed(target)) return svgFallback(name);

	try {
		// Redirects are read by hand and each hop held to the allowlist.
		const read = await readAllowedUrlBytes(target.toString(), isAllowed, {
			cap: MAX_AVATAR_BYTES,
			timeoutMs: 5000,
			headers: {
				"User-Agent":
					"Mozilla/5.0 (compatible; ExtensibleContentBot/1.0; +https://extensiblecontent.com)",
				Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
			},
		});
		const ct = (read.contentType ?? "").split(";")[0]?.trim() ?? "".toLowerCase();
		if (!IMAGE_TYPES.has(ct)) return svgFallback(name);

		return new Response(read.bytes, {
			status: 200,
			headers: {
				"Content-Type": ct,
				...SAFE_HEADERS,
				"Cache-Control":
					"public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400",
			},
		});
	} catch {
		return svgFallback(name);
	}
}
