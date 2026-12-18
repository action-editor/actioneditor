import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	SetAccessError,
	assertSetAccess,
	mapSetRow,
	persistSetGraph,
	publicSet,
	setGraphOf,
} from "@/lib/sets/access";
import { assertModelRefsUsable, placementRefs } from "@/lib/sets/model-refs";
import { parseSetGraph, setMediaUrl } from "@/lib/sets/parse";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ setId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { setId } = await params;
	const supabase = getServiceSupabase();
	try {
		const m = await assertSetAccess(supabase, setId, userId, "user");
		return Response.json({
			set: publicSet({ ...m.set, shared: m.role !== "owner", role: m.role }),
		});
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Not found" }, { status: err?.status ?? 500 });
	}
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ setId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { setId } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		const m = await assertSetAccess(supabase, setId, userId, "user");
		const ownerOnly =
			body.tourEnabled !== undefined ||
			body.rooms !== undefined ||
			body.coverUrl !== undefined ||
			body.startRoomId !== undefined ||
			typeof body.name === "string";
		if (ownerOnly && m.role !== "owner") {
			if (body.placements === undefined && body.walkerAvatarId === undefined) {
				return Response.json({ error: "Only the owner can edit this set" }, { status: 403 });
			}
		}
		if (body.tourEnabled !== undefined && m.role !== "owner") {
			return Response.json({ error: "Only the owner can enable the buyer tour" }, { status: 403 });
		}

		const owner = m.role === "owner";
		const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
		// Name, rooms, cover and start room are the owner's: a collaborator's
		// values for them are ignored, even alongside placements they may send.
		if (typeof body.name === "string" && body.name.trim() && owner) {
			patch.name = body.name.trim();
		}
		if (owner && (typeof body.coverUrl === "string" || body.coverUrl === null)) {
			patch.cover_url = setMediaUrl(body.coverUrl);
		}
		if (typeof body.walkerAvatarId === "string" || body.walkerAvatarId === null) {
			const walker = typeof body.walkerAvatarId === "string" ? body.walkerAvatarId.trim() || null : null;
			// The tour serves this avatar's model to anyone: only one the saver may use.
			if (walker && walker !== m.set.walker_avatar_id) {
				await assertModelRefsUsable(supabase, userId, [{ kind: "avatar", refId: walker }]);
			}
			patch.walker_avatar_id = walker;
		}
		if (owner && (typeof body.startRoomId === "string" || body.startRoomId === null)) {
			patch.start_room_id = typeof body.startRoomId === "string" ? body.startRoomId : null;
		}
		if (typeof body.tourEnabled === "boolean") patch.tour_enabled = body.tourEnabled;

		const roomsChange = owner && body.rooms !== undefined;
		if (roomsChange || body.placements !== undefined) {
			const graph = parseSetGraph(
				roomsChange ? body.rooms : m.set.rooms,
				body.placements !== undefined ? body.placements : m.set.placements,
			);
			if (body.placements !== undefined) {
				await assertModelRefsUsable(supabase, userId, placementRefs(graph.placements), placementRefs(m.set.placements));
			}
			const saved = await persistSetGraph(supabase, setId, graph, patch);
			return Response.json({
				ok: true,
				set: publicSet({ ...saved, shared: m.role !== "owner", role: m.role }),
			});
		}

		const { data, error } = await supabase
			.from("user_sets")
			.update(patch)
			.eq("id", setId)
			.select("*")
			.single();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		return Response.json({
			ok: true,
			set: publicSet({
				...mapSetRow(data as Record<string, unknown>),
				shared: m.role !== "owner",
				role: m.role,
			}),
		});
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ setId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { setId } = await params;
	const supabase = getServiceSupabase();
	try {
		await assertSetAccess(supabase, setId, userId, "owner");
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const { error } = await supabase.from("user_sets").delete().eq("id", setId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}

export { setGraphOf };
