import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	SetAccessError,
	assertSetAccess,
	persistSetGraph,
	publicSet,
	setGraphOf,
} from "@/lib/sets/access";
import {
	SetGraphError,
	addDoorPortal,
	addElevator,
	addRoom,
	addStairwell,
	deleteRoom,
	updateRoom,
} from "@/lib/sets/graph";
import { isRoomKind, isSetWall, type Vec3 } from "@/lib/sets/types";

function vec3Patch(raw: unknown): Partial<Vec3> | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const o = raw as Record<string, unknown>;
	const next: Partial<Vec3> = {};
	if (typeof o.x === "number" && Number.isFinite(o.x)) next.x = o.x;
	if (typeof o.y === "number" && Number.isFinite(o.y)) next.y = o.y;
	if (typeof o.z === "number" && Number.isFinite(o.z)) next.z = o.z;
	return next.x !== undefined || next.y !== undefined || next.z !== undefined
		? next
		: undefined;
}

function fail(e: unknown) {
	const err = e instanceof SetAccessError || e instanceof SetGraphError ? e : null;
	return Response.json(
		{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
		{ status: err?.status ?? 500 },
	);
}

export async function POST(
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
		const m = await assertSetAccess(supabase, setId, userId, "owner");
		const graph = setGraphOf(m.set);
		const op = typeof body.op === "string" ? body.op : "add";
		let next = graph;
		if (op === "door") {
			const fromRoomId = typeof body.fromRoomId === "string" ? body.fromRoomId : graph.rooms[0]?.id;
			if (!fromRoomId) return Response.json({ error: "fromRoomId is required" }, { status: 400 });
			next = addDoorPortal(graph, fromRoomId, {
				wall: isSetWall(body.wall) ? body.wall : undefined,
				u: typeof body.u === "number" ? body.u : undefined,
				v: typeof body.v === "number" ? body.v : undefined,
				name: typeof body.name === "string" ? body.name : undefined,
			}).graph;
		} else if (op === "stairs") {
			const fromRoomId = typeof body.fromRoomId === "string" ? body.fromRoomId : graph.rooms[0]?.id;
			if (!fromRoomId) return Response.json({ error: "fromRoomId is required" }, { status: 400 });
			next = addStairwell(graph, fromRoomId, {
				wall: isSetWall(body.wall) ? body.wall : undefined,
				upStoreys: typeof body.upStoreys === "number" ? body.upStoreys : undefined,
			}).graph;
		} else if (op === "elevator") {
			const fromRoomId = typeof body.fromRoomId === "string" ? body.fromRoomId : graph.rooms[0]?.id;
			if (!fromRoomId) return Response.json({ error: "fromRoomId is required" }, { status: 400 });
			next = addElevator(graph, fromRoomId, {
				wall: isSetWall(body.wall) ? body.wall : undefined,
				storeys: Array.isArray(body.storeys)
					? body.storeys.filter((n): n is number => typeof n === "number")
					: undefined,
			}).graph;
		} else {
			next = addRoom(graph, {
				name: typeof body.name === "string" ? body.name : undefined,
				kind: isRoomKind(body.kind) ? body.kind : undefined,
				storey: typeof body.storey === "number" ? body.storey : undefined,
			}).graph;
		}
		const saved = await persistSetGraph(supabase, setId, next);
		return Response.json({
			ok: true,
			set: publicSet({ ...saved, shared: false, role: "owner" }),
		});
	} catch (e) {
		return fail(e);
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
	const roomId = typeof body.roomId === "string" ? body.roomId : "";
	if (!roomId) return Response.json({ error: "roomId is required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		const m = await assertSetAccess(supabase, setId, userId, "owner");
		const next = updateRoom(setGraphOf(m.set), roomId, {
			name: typeof body.name === "string" ? body.name : undefined,
			storey: typeof body.storey === "number" ? body.storey : undefined,
			photos: Array.isArray(body.photos) ? (body.photos as never) : undefined,
			script: typeof body.script === "string" ? body.script : undefined,
			voiceId: typeof body.voiceId === "string" ? body.voiceId : undefined,
			sizeMeters: vec3Patch(body.sizeMeters),
		});
		const saved = await persistSetGraph(supabase, setId, next);
		return Response.json({ ok: true, set: publicSet({ ...saved, shared: false, role: "owner" }) });
	} catch (e) {
		return fail(e);
	}
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ setId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { setId } = await params;
	const roomId = request.nextUrl.searchParams.get("roomId") ?? "";
	if (!roomId) return Response.json({ error: "roomId is required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		const m = await assertSetAccess(supabase, setId, userId, "owner");
		const saved = await persistSetGraph(supabase, setId, deleteRoom(setGraphOf(m.set), roomId));
		return Response.json({ ok: true, set: publicSet({ ...saved, shared: false, role: "owner" }) });
	} catch (e) {
		return fail(e);
	}
}
