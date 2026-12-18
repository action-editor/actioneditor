import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { AvatarAccessError, assertAvatarAccess } from "@/lib/avatar/access";

export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ clipId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { clipId } = await params;

	let body: { socialConnectionId?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const socialConnectionId = body.socialConnectionId?.trim();
	if (!socialConnectionId) {
		return Response.json({ error: "socialConnectionId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const { data: clip } = await supabase
		.from("avatar_clips")
		.select("id, avatar_id")
		.eq("id", clipId)
		.maybeSingle();
	if (!clip) return Response.json({ error: "Clip not found" }, { status: 404 });

	try {
		await assertAvatarAccess(supabase, clip.avatar_id, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const { data, error } = await supabase
		.from("avatar_content_posts")
		.upsert(
			{
				clip_id: clipId,
				social_connection_id: socialConnectionId,
				source: "manual",
				posted_at: new Date().toISOString(),
			},
			{ onConflict: "clip_id,social_connection_id" },
		)
		.select("*")
		.single();
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true, post: data });
}

export async function DELETE(
	request: AppRequest,
	{ params }: { params: Promise<{ clipId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { clipId } = await params;
	const postId = request.nextUrl.searchParams.get("id");
	const socialConnectionId = request.nextUrl.searchParams.get("socialConnectionId");

	const supabase = getServiceSupabase();
	const { data: clip } = await supabase
		.from("avatar_clips")
		.select("id, avatar_id")
		.eq("id", clipId)
		.maybeSingle();
	if (!clip) return Response.json({ error: "Clip not found" }, { status: 404 });

	try {
		await assertAvatarAccess(supabase, clip.avatar_id, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	let q = supabase.from("avatar_content_posts").delete().eq("clip_id", clipId);
	if (postId) q = q.eq("id", postId);
	else if (socialConnectionId) q = q.eq("social_connection_id", socialConnectionId);
	else return Response.json({ error: "id or socialConnectionId is required" }, { status: 400 });

	const { error } = await q;
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}
