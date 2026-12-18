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
		.from("storyline_invites")
		.select("id, storyline_id, role, email, created_by, expires_at, used_at, used_by, revoked_at")
		.eq("token", token)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	if (invite.revoked_at) return Response.json({ error: "Invite has been revoked" }, { status: 410 });
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return Response.json({ error: "Invite has expired" }, { status: 410 });
	}

	const storylineId = invite.storyline_id as string;
	const { data: storyline } = await supabase
		.from("user_storylines")
		.select("id, user_id, name")
		.eq("id", storylineId)
		.maybeSingle();
	if (!storyline) return Response.json({ error: "Storyline not found" }, { status: 404 });
	const role = invite.role === "editor" ? "editor" : "user";

	if (storyline.user_id === userId) {
		if (!invite.used_at) {
			await supabase
				.from("storyline_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({ ok: true, storylineId, name: storyline.name, role: "owner" });
	}

	const { data: existing } = await supabase
		.from("storyline_shares")
		.select("role")
		.eq("storyline_id", storylineId)
		.eq("user_id", userId)
		.maybeSingle();
	if (existing) {
		if (!invite.used_at) {
			await supabase
				.from("storyline_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({
			ok: true,
			storylineId,
			name: storyline.name,
			role: existing.role ?? role,
		});
	}

	const insertShare = async (): Promise<string | null> => {
		const { error } = await supabase.from("storyline_shares").insert({
			storyline_id: storylineId,
			user_id: userId,
			role,
			added_by: (invite.created_by as string | null) ?? userId,
		});
		if (error && !/duplicate|unique/i.test(error.message)) return shareDbError(error, { entity: "storyline" }).error;
		return null;
	};

	if (invite.used_at) {
		if (invite.used_by === userId) {
			const failure = await insertShare();
			if (failure) return Response.json({ error: failure }, { status: 500 });
			return Response.json({ ok: true, storylineId, name: storyline.name, role });
		}
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}

	const nowIso = new Date().toISOString();
	const { data: claimed, error: claimError } = await supabase
		.from("storyline_invites")
		.update({ used_at: nowIso, used_by: userId })
		.eq("id", invite.id)
		.is("used_at", null)
		.select("id")
		.maybeSingle();
	if (claimError) return shareErrorResponse(claimError, "storyline");
	if (!claimed) {
		const { data: racedShare } = await supabase
			.from("storyline_shares")
			.select("role")
			.eq("storyline_id", storylineId)
			.eq("user_id", userId)
			.maybeSingle();
		if (racedShare) {
			return Response.json({
				ok: true,
				storylineId,
				name: storyline.name,
				role: racedShare.role ?? role,
			});
		}
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}

	const failure = await insertShare();
	if (failure) return Response.json({ error: failure }, { status: 500 });
	return Response.json({ ok: true, storylineId, name: storyline.name, role });
}
