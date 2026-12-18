import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { AvatarAccessError, assertAvatarAccess, mapAvatarClipRow } from "@/lib/avatar/access";
import { insertAvatarClip } from "@/lib/avatar/clips";

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const url = typeof body.url === "string" ? body.url.trim() : "";
	if (!url) return Response.json({ error: "url is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	try {
		const data = await insertAvatarClip(supabase, {
			avatarId,
			kind: body.kind === "output" ? "output" : "source",
			url,
			name: typeof body.name === "string" ? body.name : null,
			fileId: typeof body.fileId === "string" ? body.fileId : null,
			sourceId: typeof body.sourceId === "string" ? body.sourceId : null,
			provider: typeof body.provider === "string" ? body.provider : null,
			contentType: typeof body.contentType === "string" ? body.contentType : null,
			origin: typeof body.origin === "string" ? body.origin : "upload",
			usedClipIds: Array.isArray(body.usedClipIds)
				? body.usedClipIds.filter((id: unknown): id is string => typeof id === "string")
				: [],
		});
		return Response.json({ ok: true, clip: mapAvatarClipRow(data) });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Could not add the clip" }, { status: 500 });
	}
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const clipId = typeof body.clipId === "string" ? body.clipId : "";
	if (!clipId || !body.look || typeof body.look !== "object") {
		return Response.json({ error: "clipId and look are required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const { data, error } = await supabase
		.from("avatar_clips")
		.update({ look: body.look })
		.eq("id", clipId)
		.eq("avatar_id", avatarId)
		.select("*")
		.maybeSingle();
	if (error) return Response.json({ error: error.message }, { status: 500 });
	if (!data) return Response.json({ error: "Clip not found" }, { status: 404 });
	return Response.json({ ok: true, clip: mapAvatarClipRow(data as Record<string, unknown>) });
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	const clipId = request.nextUrl.searchParams.get("clipId") ?? request.nextUrl.searchParams.get("id");
	if (!clipId) return Response.json({ error: "clipId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const { error } = await supabase
		.from("avatar_clips")
		.delete()
		.eq("id", clipId)
		.eq("avatar_id", avatarId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}
