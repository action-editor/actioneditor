/**
 * Avatar GLB proxy — fetches GLB files from origins that block browser CORS
 * (Ready Player Me). Fleet meshes on this install's Supabase storage are
 * loaded directly; this route still allows that host if a caller proxies it.
 * The client requests `/api/avatar-proxy?url=<encoded-glb-url>`.
 *
 * No sign-in, so: only the hosts avatarProxyHostAllowed names, each redirect
 * checked against them again, a size cap, and the answer always typed as a
 * GLB (never the upstream's type), so nothing it returns runs as a page here.
 */
import { AppRequest, AppResponse } from "@/src/web/http";
import { avatarProxyHostAllowed } from "@/lib/avatar/model-url";
import { ownSupabaseOrigins } from "@/lib/storage/urls";
import { readAllowedUrlBytes, UrlReadError } from "@/lib/util/url-bytes";

/** A rigged character is ~13 MB; this leaves room and stops a runaway read. */
const MAX_GLB_BYTES = 100 * 1024 * 1024;

function proxyable(u: URL): boolean {
	if (!avatarProxyHostAllowed(u.hostname)) return false;
	// http only for this install's own Supabase (a local one in development).
	return u.protocol === "https:" || ownSupabaseOrigins().has(u.origin.toLowerCase());
}

export async function GET(req: AppRequest) {
	const url = req.nextUrl.searchParams.get("url");
	if (!url) {
		return AppResponse.json({ error: "Missing `url` query parameter" }, { status: 400 });
	}

	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return AppResponse.json({ error: "Invalid URL" }, { status: 400 });
	}

	if (!proxyable(parsed)) {
		return AppResponse.json(
			{ error: `Host "${parsed.hostname}" is not in the allowlist` },
			{ status: 403 },
		);
	}

	try {
		const read = await readAllowedUrlBytes(parsed.toString(), proxyable, {
			cap: MAX_GLB_BYTES,
			timeoutMs: 60_000,
			headers: { Accept: "model/gltf-binary, application/octet-stream" },
		});
		return new AppResponse(read.bytes, {
			status: 200,
			headers: {
				"Content-Type": "model/gltf-binary",
				"Content-Length": String(read.bytes.byteLength),
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": "sandbox",
				"Cache-Control": "public, max-age=86400, s-maxage=604800",
			},
		});
	} catch (err) {
		if (err instanceof UrlReadError && err.reason === "status" && err.status) {
			return AppResponse.json({ error: `Upstream returned ${err.status}` }, { status: err.status >= 500 ? 502 : err.status });
		}
		if (err instanceof UrlReadError && err.reason === "refused") {
			return AppResponse.json({ error: "The GLB address redirected outside the allowlist" }, { status: 403 });
		}
		console.error("[avatar-proxy] fetch failed:", err instanceof Error ? err.message : err);
		return AppResponse.json({ error: "Failed to fetch GLB from upstream" }, { status: 502 });
	}
}
