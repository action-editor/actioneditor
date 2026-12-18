import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { generateInviteToken } from "@/lib/share/members";
import { assertObjectAccess, ObjectAccessError, listObjectInvites } from "@/lib/object/access";
import { shareErrorResponse } from "@/lib/share/revoke";

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { objectId?: string; email?: string; expiresInDays?: number };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const objectId = body.objectId?.trim();
	if (!objectId) return Response.json({ error: "objectId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertObjectAccess(supabase, objectId, userId, "owner");
	} catch (e) {
		const err = e instanceof ObjectAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const days = typeof body.expiresInDays === "number" && body.expiresInDays > 0 ? body.expiresInDays : 7;
	const { data: invite, error } = await supabase
		.from("object_invites")
		.insert({
			object_id: objectId,
			role: "user",
			token: generateInviteToken(),
			email: body.email?.trim().toLowerCase() || null,
			created_by: userId,
			expires_at: new Date(Date.now() + days * 86_400_000).toISOString(),
		})
		.select("id, token, role, email, expires_at, created_at")
		.single();
	if (error) return shareErrorResponse(error, "object");
	return Response.json({
		ok: true,
		invite: { ...invite, path: `/object-invite/${invite.token}` },
	});
}

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const objectId = request.nextUrl.searchParams.get("objectId");
	if (!objectId) return Response.json({ error: "objectId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertObjectAccess(supabase, objectId, userId, "owner");
	} catch (e) {
		const err = e instanceof ObjectAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const invites = (await listObjectInvites(supabase, objectId))
		.filter((i) => !i.email)
		.map((i) => ({
			id: i.id,
			token: i.token,
			role: i.role,
			expires_at: i.expires_at,
			created_at: i.created_at,
			path: `/object-invite/${i.token}`,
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
		.from("object_invites")
		.select("id, object_id")
		.eq("id", id)
		.maybeSingle();
	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	try {
		await assertObjectAccess(supabase, invite.object_id, userId, "owner");
	} catch {
		return Response.json({ error: "Only the owner can revoke invites" }, { status: 403 });
	}
	const { error } = await supabase
		.from("object_invites")
		.update({ revoked_at: new Date().toISOString() })
		.eq("id", id);
	if (error) return shareErrorResponse(error, "object");
	return Response.json({ ok: true });
}
