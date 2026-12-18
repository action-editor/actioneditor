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
		.from("inspiration_library_invites")
		.select("id, library_id, role, created_by, expires_at, used_at, used_by, revoked_at")
		.eq("token", token)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	if (invite.revoked_at) return Response.json({ error: "Invite has been revoked" }, { status: 410 });
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return Response.json({ error: "Invite has expired" }, { status: 410 });
	}

	const libraryId = invite.library_id as string;
	const { data: library } = await supabase
		.from("inspiration_libraries")
		.select("id, user_id, name")
		.eq("id", libraryId)
		.maybeSingle();
	if (!library) return Response.json({ error: "Library not found" }, { status: 404 });
	const role = invite.role === "editor" ? "editor" : "viewer";

	if (library.user_id === userId) {
		if (!invite.used_at) {
			await supabase
				.from("inspiration_library_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({
			ok: true,
			libraryId,
			name: library.name,
			role: "owner",
		});
	}

	const { data: existing } = await supabase
		.from("inspiration_library_shares")
		.select("role")
		.eq("library_id", libraryId)
		.eq("user_id", userId)
		.maybeSingle();
	if (existing) {
		if (!invite.used_at) {
			await supabase
				.from("inspiration_library_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({
			ok: true,
			libraryId,
			name: library.name,
			role: existing.role ?? role,
		});
	}

	const nowIso = new Date().toISOString();
	if (!invite.used_at) {
		await supabase
			.from("inspiration_library_invites")
			.update({ used_at: nowIso, used_by: userId })
			.eq("id", invite.id)
			.is("used_at", null);
	}

	const { error } = await supabase.from("inspiration_library_shares").upsert(
		{
			library_id: libraryId,
			user_id: userId,
			role,
			added_by: (invite.created_by as string | null) ?? userId,
		},
		{ onConflict: "library_id,user_id" },
	);
	if (error) return shareErrorResponse(error, "library");
	return Response.json({
		ok: true,
		libraryId,
		name: library.name,
		role,
	});
}
