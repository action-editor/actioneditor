import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { shareErrorResponse } from "@/lib/share/revoke";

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
		.from("set_invites")
		.select("id, set_id, created_by, expires_at, used_at, used_by, revoked_at")
		.eq("token", token)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	if (invite.revoked_at) return Response.json({ error: "Invite has been revoked" }, { status: 410 });
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return Response.json({ error: "Invite has expired" }, { status: 410 });
	}
	const setId = invite.set_id as string;
	const { data: row } = await supabase.from("user_sets").select("id, user_id, name").eq("id", setId).maybeSingle();
	if (!row) return Response.json({ error: "Set not found" }, { status: 404 });
	if (row.user_id === userId) {
		if (!invite.used_at) {
			await supabase
				.from("set_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({ ok: true, setId, name: row.name, role: "owner" });
	}
	const { data: existing } = await supabase
		.from("set_shares")
		.select("role")
		.eq("set_id", setId)
		.eq("user_id", userId)
		.maybeSingle();
	if (existing) {
		if (!invite.used_at) {
			await supabase
				.from("set_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({ ok: true, setId, name: row.name, role: existing.role ?? "user" });
	}
	if (invite.used_at && invite.used_by !== userId) {
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}
	const { data: claimed, error: claimError } = invite.used_at
		? { data: { id: invite.id }, error: null }
		: await supabase
				.from("set_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null)
				.select("id")
				.maybeSingle();
	if (claimError) return shareErrorResponse(claimError, "set");
	if (!claimed) return Response.json({ error: "Invite has already been used" }, { status: 410 });
	const { error } = await supabase.from("set_shares").insert({
		set_id: setId,
		user_id: userId,
		role: "user",
		added_by: (invite.created_by as string | null) ?? userId,
	});
	if (error && !/duplicate|unique/i.test(error.message)) {
		return shareErrorResponse(error, "set");
	}
	return Response.json({ ok: true, setId, name: row.name, role: "user" });
}
