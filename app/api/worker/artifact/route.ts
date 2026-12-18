import type { AppRequest } from "@/src/web/http";
import { verifyArtifactToken } from "@/lib/fleet/authorize";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { POST_MEDIA_BUCKET_PUBLIC } from "@/lib/storage/post-media";

function extFrom(value: string | null, contentType: string): string {
	const q = String(value ?? "").toLowerCase();
	if (
		q === "glb" ||
		q === "png" ||
		q === "webp" ||
		q === "mp4" ||
		q === "bin" ||
		q === "jpg" ||
		q === "jpeg" ||
		q === "srt"
	) {
		return q === "jpeg" ? "jpg" : q;
	}
	const t = contentType.toLowerCase();
	if (t.includes("gltf") || t.includes("glb")) return "glb";
	if (t.includes("png")) return "png";
	if (t.includes("webp")) return "webp";
	if (t.includes("mp4") || t.includes("webm")) return "mp4";
	if (t.includes("subrip")) return "srt";
	return "bin";
}

function objectPath(
	userId: string,
	jobId: string,
	ext: string,
	part?: string | null,
): string {
	const suffix =
		typeof part === "string" && part.trim()
			? `-${part.trim().replace(/[^a-zA-Z0-9._-]/g, "")}`
			: "";
	return `fleet/${userId}/${jobId}${suffix}.${ext}`;
}

export function stillCachePath(userId: string, key: string, ext: string): string {
	return `fleet/${userId}/cache/${key}.${ext}`;
}

/**
 * GET /api/worker/artifact?token=…&cache=<sha256>&ext=png
 * The still cache: a locked still graph draws the same picture for the
 * same inputs, so the box asks for the key before it draws. The reply
 * carries the public url when the picture is there, or a signed PUT for
 * it when not. The cache lives beside the staging objects but outside the
 * per-job paths that are dropped once My Files has the copy.
 */
async function stillCacheLookup(userId: string, key: string, ext: string) {
	if (!/^[a-f0-9]{64}$/.test(key)) {
		return Response.json({ error: "bad cache key" }, { status: 400 });
	}
	const path = stillCachePath(userId, key, ext);
	const folder = `fleet/${userId}/cache`;
	const name = `${key}.${ext}`;
	const bucket = supabaseBucket(POST_MEDIA_BUCKET_PUBLIC);
	const rows = await bucket.list(folder, { search: name, limit: 1 }).catch(() => []);
	const exists = rows.some((row) => row?.name === name);
	const pub = { publicUrl: bucket.publicUrl(path) };
	if (exists) {
		return Response.json({ ok: true, exists: true, url: pub.publicUrl, path });
	}
	const data = await bucket.signUpload(path).catch(() => null);
	return Response.json({
		ok: true,
		exists: false,
		url: pub.publicUrl,
		path,
		putUrl: data?.signedUrl ?? null,
	});
}

/**
 * GET /api/worker/artifact?token=…&ext=glb
 * Mint a Storage signed PUT into post-media `fleet/{userId}/{jobId}.ext`.
 * Staging only — mcp_job_status copies the file into that account's My Files
 * (HighLevel) and drops this object. Rigged human GLBs are ~13MB and cannot
 * POST through Next/Vercel (≈4.5MB body). The box never holds the service role
 * or a GHL token.
 */
export async function GET(req: AppRequest) {
	const token = req.nextUrl.searchParams.get("token");
	const claims = verifyArtifactToken(token);
	if (!claims) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	const ext = extFrom(req.nextUrl.searchParams.get("ext"), "");
	const cacheKey = req.nextUrl.searchParams.get("cache");
	if (cacheKey != null) {
		return stillCacheLookup(claims.userId, cacheKey, ext);
	}
	const path = objectPath(
		claims.userId,
		claims.jobId,
		ext,
		req.nextUrl.searchParams.get("part"),
	);
	const bucket = supabaseBucket(POST_MEDIA_BUCKET_PUBLIC);
	let data: { signedUrl: string; token: string };
	try {
		data = await bucket.signUpload(path);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "sign failed" }, { status: 500 });
	}
	return Response.json({
		ok: true,
		putUrl: data.signedUrl,
		token: data.token,
		path,
		publicUrl: bucket.publicUrl(path),
		jobId: claims.jobId,
	});
}

/**
 * POST /api/worker/artifact?token=…
 * Small-file fallback. Prefer GET + signed PUT for anything over a few MB.
 */
export async function POST(req: AppRequest) {
	const token = req.nextUrl.searchParams.get("token");
	const claims = verifyArtifactToken(token);
	if (!claims) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	const contentType = req.headers.get("content-type") || "application/octet-stream";
	const bytes = await req.arrayBuffer();
	if (bytes.byteLength === 0) {
		return Response.json({ error: "empty body" }, { status: 400 });
	}
	const ext = extFrom(req.nextUrl.searchParams.get("ext"), contentType);
	const path = objectPath(
		claims.userId,
		claims.jobId,
		ext,
		req.nextUrl.searchParams.get("part"),
	);
	const bucket = supabaseBucket(POST_MEDIA_BUCKET_PUBLIC);
	try {
		await bucket.upload(path, bytes, { contentType, upsert: true });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "upload failed" }, { status: 500 });
	}
	return Response.json({ ok: true, url: bucket.publicUrl(path), jobId: claims.jobId });
}
