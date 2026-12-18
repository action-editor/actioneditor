import type { AppRequest } from "@/src/web/http";
import { emailLikePattern } from "@/lib/auth/app-user";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { memberEmailShown, resolveUserIdentifier, generateInviteToken } from "@/lib/share/members";
import { assertSetAccess, SetAccessError, listSetInvites } from "@/lib/sets/access";
import {
	emailTargetOf,
	invalidShareIdResponse,
	revokeCollaborator,
	revokeFailureResponse,
	SHARE_SPECS,
	shareErrorResponse,
} from "@/lib/share/revoke";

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
	const { data: shares, error } = await supabase
		.from("set_shares")
		.select(`
			id, user_id, role, created_at,
			user:users!set_shares_user_id_fkey(id, name, email)
		`)
		.eq("set_id", setId)
		.order("created_at", { ascending: true });
	if (error) return shareErrorResponse(error, "set");
	const emailOf = await memberEmailShown(supabase, userId);
	const formatted = (shares ?? []).map((s) => {
		const u = Array.isArray(s.user) ? s.user[0] : s.user;
		const email = emailOf(s.user_id as string, u?.email);
		return {
			id: s.id,
			user_id: s.user_id,
			role: s.role,
			user_name: u?.name ?? email ?? "Unknown",
			user_email: email,
			created_at: s.created_at,
		};
	});
	const pendingInvites = (await listSetInvites(supabase, setId))
		.filter((i) => !!i.email)
		.map((i) => ({ id: i.id, email: i.email as string, role: i.role, created_at: i.created_at }));
	return Response.json({ shares: formatted, invites: pendingInvites });
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { setId?: string; userIdentifier?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const setId = body.setId?.trim();
	if (!setId || !body.userIdentifier) {
		return Response.json({ error: "setId and userIdentifier are required" }, { status: 400 });
	}
	const supabase = getServiceSupabase();
	try {
		await assertSetAccess(supabase, setId, userId, "owner");
	} catch (e) {
		const err = e instanceof SetAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}
	const resolved = await resolveUserIdentifier(supabase, body.userIdentifier);
	if (!resolved.ok) {
		const trimmed = body.userIdentifier.trim();
		if (trimmed.includes("@") && resolved.status === 404) {
			const email = trimmed.toLowerCase();
			const { data: existingInvite } = await supabase
				.from("set_invites")
				.select("id, email, role, created_at")
				.eq("set_id", setId)
				.ilike("email", emailLikePattern(email))
				.is("used_at", null)
				.is("revoked_at", null)
				.maybeSingle();
			if (existingInvite) return Response.json({ ok: true, pending: true, invite: existingInvite });
			const { data: invite, error: inviteError } = await supabase
				.from("set_invites")
				.insert({
					set_id: setId,
					email,
					role: "user",
					token: generateInviteToken(),
					created_by: userId,
					expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
				})
				.select("id, email, role, created_at")
				.single();
			if (inviteError) return shareErrorResponse(inviteError, "set");
			return Response.json({ ok: true, pending: true, invite });
		}
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}
	if (resolved.userId === userId) {
		return Response.json({ error: "You cannot share a set with yourself" }, { status: 400 });
	}
	const { data: share, error } = await supabase
		.from("set_shares")
		.upsert(
			{ set_id: setId, user_id: resolved.userId, role: "user", added_by: userId },
			{ onConflict: "set_id,user_id" },
		)
		.select("id, user_id, role, created_at")
		.single();
	if (error) return shareErrorResponse(error, "set");
	return Response.json({ ok: true, share });
}

export async function DELETE(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const shareId = request.nextUrl.searchParams.get("id");
	const inviteId = request.nextUrl.searchParams.get("inviteId");
	const setIdParam = request.nextUrl.searchParams.get("setId");
	const supabase = getServiceSupabase();
	// Owner removes by email: the share and any pending invite to that address.
	const removeEmail = emailTargetOf(request.nextUrl.searchParams.get("email"), shareId, inviteId);
	if (removeEmail) {
		if (!setIdParam) return Response.json({ error: "setId is required to remove someone by email" }, { status: 400 });
		try {
			await assertSetAccess(supabase, setIdParam, userId, "owner");
		} catch {
			return Response.json({ error: "Only the owner can remove collaborators" }, { status: 403 });
		}
		const out = await revokeCollaborator(supabase, SHARE_SPECS.set, setIdParam, removeEmail);
		if (!out.ok) return revokeFailureResponse(out);
		return Response.json({ ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites });
	}
	const badId = invalidShareIdResponse(inviteId, "set") ?? invalidShareIdResponse(shareId, "set");
	if (badId) return badId;
	if (inviteId) {
		const { data: invite } = await supabase.from("set_invites").select("id, set_id").eq("id", inviteId).maybeSingle();
		if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
		try {
			await assertSetAccess(supabase, invite.set_id, userId, "owner");
		} catch {
			return Response.json({ error: "Only the owner can revoke invites" }, { status: 403 });
		}
		const { error } = await supabase
			.from("set_invites")
			.update({ revoked_at: new Date().toISOString() })
			.eq("id", inviteId);
		if (error) return shareErrorResponse(error, "set");
		return Response.json({ ok: true });
	}
	if (!shareId) return Response.json({ error: "id is required" }, { status: 400 });
	const { data: share } = await supabase.from("set_shares").select("id, set_id, user_id").eq("id", shareId).maybeSingle();
	if (!share) return Response.json({ error: "Share not found" }, { status: 404 });
	const { data: row } = await supabase.from("user_sets").select("user_id").eq("id", share.set_id).maybeSingle();
	if (row?.user_id !== userId && share.user_id !== userId) {
		return Response.json({ error: "Not authorized" }, { status: 403 });
	}
	const { error } = await supabase.from("set_shares").delete().eq("id", shareId);
	if (error) return shareErrorResponse(error, "set");
	return Response.json({ ok: true });
}
