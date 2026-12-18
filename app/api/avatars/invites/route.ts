import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { generateInviteToken } from "@/lib/share/members";
import { assertAvatarAccess, AvatarAccessError, listAvatarInvites } from "@/lib/avatar/access";
import { shareErrorResponse } from "@/lib/share/revoke";

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { avatarId?: string; email?: string; expiresInDays?: number };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const avatarId = body.avatarId?.trim();
	if (!avatarId) return Response.json({ error: "avatarId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const days = typeof body.expiresInDays === "number" && body.expiresInDays > 0 ? body.expiresInDays : 7;
	const { data: invite, error } = await supabase
		.from("avatar_invites")
		.insert({
			avatar_id: avatarId,
			role: "user",
			token: generateInviteToken(),
			email: body.email?.trim().toLowerCase() || null,
			created_by: userId,
			expires_at: new Date(Date.now() + days * 86_400_000).toISOString(),
		})
		.select("id, token, role, email, expires_at, created_at")
		.single();
	if (error) return shareErrorResponse(error, "avatar");

	return Response.json({
		ok: true,
		invite: { ...invite, path: `/avatar-invite/${invite.token}` },
	});
}

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const avatarId = request.nextUrl.searchParams.get("avatarId");
	if (!avatarId) return Response.json({ error: "avatarId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const invites = (await listAvatarInvites(supabase, avatarId))
		.filter((i) => !i.email)
		.map((i) => ({
			id: i.id,
			token: i.token,
			role: i.role,
			expires_at: i.expires_at,
			created_at: i.created_at,
			path: `/avatar-invite/${i.token}`,
		}));
	return Response.json({ invites });
}

export async function DELETE(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const id = request.nextUrl.searchParams.get("id");
	if (!id) return Response.json({ error: "id is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const { data: invite } = await supabase
		.from("avatar_invites")
		.select("id, avatar_id")
		.eq("id", id)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	try {
		await assertAvatarAccess(supabase, invite.avatar_id, userId, "owner");
	} catch {
		return Response.json({ error: "Only the owner can revoke invites" }, { status: 403 });
	}
	const { error } = await supabase
		.from("avatar_invites")
		.update({ revoked_at: new Date().toISOString() })
		.eq("id", id);
	if (error) return shareErrorResponse(error, "avatar");
	return Response.json({ ok: true });
}
