import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { loadPublicTourSet } from "@/lib/sets/access";
import { setMayServeModel } from "@/lib/sets/model-refs";
import { readStoredOrPublicUrlBytes } from "@/lib/util/url-bytes";

/** Caps per kind: a baked room or a rigged character is tens of MB, a photo a few. */
const MODEL_MAX_BYTES = 100 * 1024 * 1024;
const PHOTO_MAX_BYTES = 25 * 1024 * 1024;

const PHOTO_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/avif"]);

/**
 * A tour file, read through the public-only reader (or this install's own
 * storage). The URLs are the set owner's to type, and this answer needs no
 * sign-in, so the type is fixed per kind and never the upstream's own: a
 * stored HTML page must not come back as a page on this origin.
 */
async function proxyUrl(url: string, kind: "model" | "photo"): Promise<Response> {
	let read: Awaited<ReturnType<typeof readStoredOrPublicUrlBytes>>;
	try {
		read = await readStoredOrPublicUrlBytes(url, { cap: kind === "model" ? MODEL_MAX_BYTES : PHOTO_MAX_BYTES, timeoutMs: 60_000 });
	} catch {
		return new Response("Not found", { status: 404 });
	}
	const upstreamType = (read.contentType ?? "").split(";")[0]?.trim() ?? "".toLowerCase();
	const type =
		kind === "model" ? "model/gltf-binary" : PHOTO_TYPES.has(upstreamType) ? upstreamType : "application/octet-stream";
	return new Response(read.bytes, {
		status: 200,
		headers: {
			"Content-Type": type,
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "sandbox",
			"Cache-Control": "public, max-age=60, must-revalidate",
		},
	});
}

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ setId: string; asset: string[] }> },
) {
	const { setId, asset } = await params;
	const supabase = getServiceSupabase();
	const set = await loadPublicTourSet(supabase, setId);
	if (!set) return new Response("Not found", { status: 404 });

	const [kind, a, b] = asset;
	if (kind === "room" && a) {
		const room = set.rooms.find((r) => r.id === a);
		if (!room?.glbUrl) return new Response("Not found", { status: 404 });
		return proxyUrl(room.glbUrl, "model");
	}
	if (kind === "photo" && a) {
		const room = set.rooms.find((r) => r.id === a);
		const idx = Number(b ?? 0);
		const photo = room?.photos[idx];
		if (!photo?.url) return new Response("Not found", { status: 404 });
		return proxyUrl(photo.url, "photo");
	}
	if (kind === "walker" && set.walker_avatar_id) {
		if (!(await setMayServeModel(supabase, set, { kind: "avatar", refId: set.walker_avatar_id }))) {
			return new Response("Not found", { status: 404 });
		}
		const { data } = await supabase
			.from("user_avatars")
			.select("model_url")
			.eq("id", set.walker_avatar_id)
			.maybeSingle();
		const url = typeof data?.model_url === "string" ? data.model_url : null;
		if (!url) return new Response("Not found", { status: 404 });
		return proxyUrl(url, "model");
	}
	if (kind === "placement" && a) {
		const place = set.placements.find((p) => p.id === a);
		if (!place) return new Response("Not found", { status: 404 });
		if (!(await setMayServeModel(supabase, set, { kind: place.kind, refId: place.refId }))) {
			return new Response("Not found", { status: 404 });
		}
		const table = place.kind === "avatar" ? "user_avatars" : "user_objects";
		const { data } = await supabase.from(table).select("model_url").eq("id", place.refId).maybeSingle();
		const url = typeof data?.model_url === "string" ? data.model_url : null;
		if (!url) return new Response("Not found", { status: 404 });
		return proxyUrl(url, "model");
	}
	return new Response("Not found", { status: 404 });
}
