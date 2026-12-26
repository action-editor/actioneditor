import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { loadPublicTourSet } from "@/lib/sets/access";
import { firstBakedRoomId } from "@/lib/sets/parse";
import { tourRateLimitAllow } from "@/lib/sets/tour-rate-limit";
import { clientIp } from "@/lib/util/client-ip";

export async function GET(
	request: AppRequest,
	{ params }: { params: Promise<{ setId: string }> },
) {
	const { setId } = await params;
	const ip = clientIp(request.headers) ?? "local";
	if (!tourRateLimitAllow(`${ip}:${setId}`)) {
		return Response.json({ error: "Too many requests" }, { status: 429 });
	}
	const supabase = getServiceSupabase();
	const set = await loadPublicTourSet(supabase, setId);
	if (!set) return Response.json({ error: "Not found" }, { status: 404 });

	const startRoomId = set.start_room_id ?? firstBakedRoomId(set.rooms);
	const baked = set.rooms.some(
		(r) => r.glbUrl || r.photos.some((p) => typeof p.url === "string" && p.url.trim()),
	);
	return Response.json({
		ok: true,
		id: set.id,
		name: set.name,
		coverUrl: set.cover_url,
		rooms: set.rooms.map((r) => ({
			...r,
			glbUrl: r.glbUrl
				? `/api/sets/${set.id}/file/room/${r.id}?v=${encodeURIComponent(set.updated_at)}`
				: null,
			// The photo a wall was made from stays the owner's: the tour shows the wall.
			photos: r.photos.map(({ original: _own, ...p }, i) => ({
				...p,
				url: `/api/sets/${set.id}/file/photo/${r.id}/${i}`,
			})),
		})),
		placements: set.placements.map((p) => ({
			...p,
			modelUrl: `/api/sets/${set.id}/file/placement/${p.id}`,
		})),
		walkerAvatarId: set.walker_avatar_id,
		walkerUrl: set.walker_avatar_id ? `/api/sets/${set.id}/file/walker` : null,
		startRoomId,
		ready: baked,
	});
}
