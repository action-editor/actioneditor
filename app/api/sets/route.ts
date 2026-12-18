import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	SetAccessError,
	listAccessibleSets,
	mapSetRow,
	publicSet,
} from "@/lib/sets/access";
import { assertModelRefsUsable, placementRefs } from "@/lib/sets/model-refs";
import { parseSetGraph, setMediaUrl } from "@/lib/sets/parse";

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	try {
		const sets = await listAccessibleSets(supabase, userId);
		return Response.json({ sets: sets.map(publicSet), count: sets.length });
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed to list sets") },
			{ status: err?.status ?? 500 },
		);
	}
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const name = typeof body.name === "string" ? body.name.trim() : "";
	if (!name) return Response.json({ error: "name is required" }, { status: 400 });

	const graph = parseSetGraph(body.rooms, body.placements);
	const supabase = getServiceSupabase();
	const walkerAvatarId = typeof body.walkerAvatarId === "string" ? body.walkerAvatarId.trim() || null : null;
	try {
		// A buyer tour serves these models to anyone: only ones the creator may use.
		await assertModelRefsUsable(supabase, userId, [
			...(walkerAvatarId ? [{ kind: "avatar" as const, refId: walkerAvatarId }] : []),
			...placementRefs(graph.placements),
		]);
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const { data, error } = await supabase
		.from("user_sets")
		.insert({
			user_id: userId,
			name,
			rooms: graph.rooms,
			placements: graph.placements,
			cover_url: setMediaUrl(body.coverUrl),
			walker_avatar_id: walkerAvatarId,
			start_room_id: typeof body.startRoomId === "string" ? body.startRoomId : null,
			tour_enabled: body.tourEnabled === true,
		})
		.select("*")
		.single();
	if (error) return Response.json({ error: error.message }, { status: 500 });

	return Response.json({
		ok: true,
		set: publicSet({
			...mapSetRow(data as Record<string, unknown>),
			shared: false,
			role: "owner",
		}),
	});
}
