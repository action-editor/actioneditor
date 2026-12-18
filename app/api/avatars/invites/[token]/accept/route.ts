import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { shareDbError, shareErrorResponse } from "@/lib/share/revoke";

export async function POST(
	_request: AppRequest,
	{ params }: { params: Promise<{ token: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { token } = await params;
	if (!token) return Response.json({ error: "token is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const { data: invite } = await supabase
		.from("avatar_invites")
		.select("id, avatar_id, role, email, created_by, expires_at, used_at, used_by, revoked_at")
		.eq("token", token)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	if (invite.revoked_at) return Response.json({ error: "Invite has been revoked" }, { status: 410 });
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return Response.json({ error: "Invite has expired" }, { status: 410 });
	}

	const avatarId = invite.avatar_id as string;
	const { data: avatar } = await supabase
		.from("user_avatars")
		.select("id, user_id, name")
		.eq("id", avatarId)
		.maybeSingle();
	if (!avatar) return Response.json({ error: "Avatar not found" }, { status: 404 });

	if (avatar.user_id === userId) {
		if (!invite.used_at) {
			await supabase
				.from("avatar_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({ ok: true, avatarId, name: avatar.name, role: "owner" });
	}

	const { data: existing } = await supabase
		.from("avatar_shares")
		.select("role")
		.eq("avatar_id", avatarId)
		.eq("user_id", userId)
		.maybeSingle();
	if (existing) {
		if (!invite.used_at) {
			await supabase
				.from("avatar_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({
			ok: true,
			avatarId,
			name: avatar.name,
			role: existing.role ?? "user",
		});
	}

	const insertShare = async (): Promise<string | null> => {
		const { error } = await supabase.from("avatar_shares").insert({
			avatar_id: avatarId,
			user_id: userId,
			role: "user",
			added_by: (invite.created_by as string | null) ?? userId,
		});
		if (error && !/duplicate|unique/i.test(error.message)) return shareDbError(error, { entity: "avatar" }).error;
		return null;
	};

	if (invite.used_at) {
		if (invite.used_by === userId) {
			const failure = await insertShare();
			if (failure) return Response.json({ error: failure }, { status: 500 });
			return Response.json({ ok: true, avatarId, name: avatar.name, role: "user" });
		}
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}

	const nowIso = new Date().toISOString();
	const { data: claimed, error: claimError } = await supabase
		.from("avatar_invites")
		.update({ used_at: nowIso, used_by: userId })
		.eq("id", invite.id)
		.is("used_at", null)
		.select("id")
		.maybeSingle();
	if (claimError) return shareErrorResponse(claimError, "avatar");
	if (!claimed) {
		const { data: racedShare } = await supabase
			.from("avatar_shares")
			.select("role")
			.eq("avatar_id", avatarId)
			.eq("user_id", userId)
			.maybeSingle();
		if (racedShare) {
			return Response.json({
				ok: true,
				avatarId,
				name: avatar.name,
				role: racedShare.role ?? "user",
			});
		}
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}

	const failure = await insertShare();
	if (failure) return Response.json({ error: failure }, { status: 500 });
	return Response.json({ ok: true, avatarId, name: avatar.name, role: "user" });
}
