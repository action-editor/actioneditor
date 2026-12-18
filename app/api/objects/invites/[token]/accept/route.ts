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
		.from("object_invites")
		.select("id, object_id, role, created_by, expires_at, used_at, used_by, revoked_at")
		.eq("token", token)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	if (invite.revoked_at) return Response.json({ error: "Invite has been revoked" }, { status: 410 });
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return Response.json({ error: "Invite has expired" }, { status: 410 });
	}

	const objectId = invite.object_id as string;
	const { data: obj } = await supabase
		.from("user_objects")
		.select("id, user_id, name")
		.eq("id", objectId)
		.maybeSingle();
	if (!obj) return Response.json({ error: "Object not found" }, { status: 404 });

	if (obj.user_id === userId) {
		if (!invite.used_at) {
			await supabase
				.from("object_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({ ok: true, objectId, name: obj.name, role: "owner" });
	}

	const { data: existing } = await supabase
		.from("object_shares")
		.select("role")
		.eq("object_id", objectId)
		.eq("user_id", userId)
		.maybeSingle();
	if (existing) {
		if (!invite.used_at) {
			await supabase
				.from("object_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({ ok: true, objectId, name: obj.name, role: existing.role ?? "user" });
	}

	if (invite.used_at && invite.used_by !== userId) {
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}

	const { data: claimed, error: claimError } = invite.used_at
		? { data: { id: invite.id }, error: null }
		: await supabase
				.from("object_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null)
				.select("id")
				.maybeSingle();
	if (claimError) return shareErrorResponse(claimError, "object");
	if (!claimed) return Response.json({ error: "Invite has already been used" }, { status: 410 });

	const { error } = await supabase.from("object_shares").insert({
		object_id: objectId,
		user_id: userId,
		role: "user",
		added_by: (invite.created_by as string | null) ?? userId,
	});
	if (error && !/duplicate|unique/i.test(error.message)) {
		return shareErrorResponse(error, "object");
	}
	return Response.json({ ok: true, objectId, name: obj.name, role: "user" });
}
