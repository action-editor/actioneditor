import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { SetAccessError, assertSetAccess, publicSet, mapSetRow } from "@/lib/sets/access";
import {
	attachSetRoomFromTab,
	generateSetRoom,
	releaseGeneratingRoom,
	startSetRoomInTab,
} from "@/lib/sets/generate-room";

/**
 * POST /api/sets/<setId>/generate-room { roomId } — bake a room: a GPU box with Blender, else the
 * server's photo-mapped box.
 *
 * A room the tab runs on the person's own Hugging Face
 * names an `op`:
 * - `tab`: checks a folder of their own could keep the model and holds the room as generating;
 *   answers `{ room }`, the spec Blender reads.
 * - `attach` { glbUrl, photos }: files the model (an address of a file in their own folder) and the
 *   edited walls (My Files addresses) on the room, and lets it go.
 * - `release`: lets the room go after the tab's run failed or was stopped.
 */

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
	const roomId = typeof body.roomId === "string" ? body.roomId : "";
	if (!roomId) return Response.json({ error: "roomId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const op = typeof body.op === "string" ? body.op : "";
	try {
		const m = await assertSetAccess(supabase, setId, userId, "owner");
		if (op === "tab") {
			const { room } = await startSetRoomInTab({ supabase, userId, set: m.set, roomId });
			return Response.json({ ok: true, status: "tab", room });
		}
		if (op === "release") {
			await releaseGeneratingRoom({ supabase, userId, setId, roomId });
			return Response.json({ ok: true });
		}
		if (op === "attach") {
			const { glbUrl } = await attachSetRoomFromTab({
				supabase,
				userId,
				set: m.set,
				roomId,
				glbUrl: body.glbUrl,
				photos: body.photos,
				startedWith: body.startedWith,
			});
			return Response.json({ ok: true, glbUrl, usedBlender: true, set: await ownerSet(supabase, setId) });
		}
		if (op) return Response.json({ error: "op is one of: tab, attach, release" }, { status: 400 });
		const result = await generateSetRoom({
			supabase,
			userId,
			set: m.set,
			roomId,
			noTab: true,
		});
		const set = await ownerSet(supabase, setId);
		if (result.status === "running") {
			return Response.json({
				ok: true,
				status: "running",
				jobId: result.jobId,
				glbUrl: null,
				usedBlender: false,
				set,
			});
		}
		return Response.json({
			ok: true,
			glbUrl: result.glbUrl,
			usedBlender: result.usedBlender,
			set,
		});
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Generate failed") },
			{ status: err?.status ?? 500 },
		);
	}
}

/** The set as its owner sees it, after a change. */
async function ownerSet(supabase: ReturnType<typeof getServiceSupabase>, setId: string) {
	const { data } = await supabase.from("user_sets").select("*").eq("id", setId).single();
	return data
		? publicSet({
				...mapSetRow(data as Record<string, unknown>),
				shared: false,
				role: "owner",
			})
		: null;
}
