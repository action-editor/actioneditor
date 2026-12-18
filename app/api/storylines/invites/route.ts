import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { generateInviteToken } from "@/lib/share/members";
import {
	assertStorylineAccess,
	StorylineAccessError,
	listStorylineInvites,
} from "@/lib/storyline/access";
import { shareErrorResponse } from "@/lib/share/revoke";

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { storylineId?: string; email?: string; expiresInDays?: number; role?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const storylineId = body.storylineId?.trim();
	if (!storylineId) return Response.json({ error: "storylineId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertStorylineAccess(supabase, storylineId, userId, "owner");
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const days = typeof body.expiresInDays === "number" && body.expiresInDays > 0 ? body.expiresInDays : 7;
	const role = body.role === "editor" ? "editor" : "user";
	const { data: invite, error } = await supabase
		.from("storyline_invites")
		.insert({
			storyline_id: storylineId,
			role,
			token: generateInviteToken(),
			email: body.email?.trim().toLowerCase() || null,
			created_by: userId,
			expires_at: new Date(Date.now() + days * 86_400_000).toISOString(),
		})
		.select("id, token, role, email, expires_at, created_at")
		.single();
	if (error) return shareErrorResponse(error, "storyline");

	return Response.json({
		ok: true,
		invite: { ...invite, path: `/storyline-invite/${invite.token}` },
	});
}

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const storylineId = request.nextUrl.searchParams.get("storylineId");
	if (!storylineId) {
		return Response.json({ error: "storylineId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertStorylineAccess(supabase, storylineId, userId, "owner");
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const invites = (await listStorylineInvites(supabase, storylineId))
		.filter((i) => !i.email)
		.map((i) => ({
			id: i.id,
			token: i.token,
			role: i.role,
			expires_at: i.expires_at,
			created_at: i.created_at,
			path: `/storyline-invite/${i.token}`,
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
		.from("storyline_invites")
		.select("id, storyline_id")
		.eq("id", id)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	try {
		await assertStorylineAccess(supabase, invite.storyline_id, userId, "owner");
	} catch {
		return Response.json({ error: "Only the owner can revoke invites" }, { status: 403 });
	}
	const { error } = await supabase
		.from("storyline_invites")
		.update({ revoked_at: new Date().toISOString() })
		.eq("id", id);
	if (error) return shareErrorResponse(error, "storyline");
	return Response.json({ ok: true });
}
