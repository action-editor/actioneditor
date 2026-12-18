import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { generateInviteToken } from "@/lib/share/members";
import { assertSetAccess, SetAccessError, listSetInvites } from "@/lib/sets/access";
import { shareErrorResponse } from "@/lib/share/revoke";

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { setId?: string; email?: string; expiresInDays?: number };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const setId = body.setId?.trim();
	if (!setId) return Response.json({ error: "setId is required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertSetAccess(supabase, setId, userId, "owner");
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const days = typeof body.expiresInDays === "number" && body.expiresInDays > 0 ? body.expiresInDays : 7;
	const { data: invite, error } = await supabase
		.from("set_invites")
		.insert({
			set_id: setId,
			role: "user",
			token: generateInviteToken(),
			email: body.email?.trim().toLowerCase() || null,
			created_by: userId,
			expires_at: new Date(Date.now() + days * 86_400_000).toISOString(),
		})
		.select("id, token, role, email, expires_at, created_at")
		.single();
	if (error) return shareErrorResponse(error, "set");
	return Response.json({ ok: true, invite: { ...invite, path: `/set-invite/${invite.token}` } });
}

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const setId = request.nextUrl.searchParams.get("setId");
	if (!setId) return Response.json({ error: "setId is required" }, { status: 400 });
	const supabase = getServiceSupabase();
	try {
		await assertSetAccess(supabase, setId, userId, "owner");
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const invites = (await listSetInvites(supabase, setId))
		.filter((i) => !i.email)
		.map((i) => ({
			id: i.id,
			token: i.token,
			role: i.role,
			expires_at: i.expires_at,
			created_at: i.created_at,
			path: `/set-invite/${i.token}`,
		}));
	return Response.json({ invites });
}
