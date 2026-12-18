import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { memberEmailShown, resolveUserIdentifier } from "@/lib/share/members";
import { avatarInvitePath, inviteAvatarByEmail } from "@/lib/avatar/invites";
import {
	assertAvatarAccess,
	AvatarAccessError,
	listAvatarInvites,
} from "@/lib/avatar/access";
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
	const avatarId = request.nextUrl.searchParams.get("avatarId");
	if (!avatarId) return Response.json({ error: "avatarId is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const { data: shares, error } = await supabase
		.from("avatar_shares")
		.select(`
			id, user_id, role, created_at,
			user:users!avatar_shares_user_id_fkey(id, name, email)
		`)
		.eq("avatar_id", avatarId)
		.order("created_at", { ascending: true });
	if (error) return shareErrorResponse(error, "avatar");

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

	let pendingInvites: { id: string; email: string; role: string; created_at: string; path: string }[] = [];
	try {
		pendingInvites = (await listAvatarInvites(supabase, avatarId))
			.filter((i) => !!i.email)
			.map((i) => ({
				id: i.id,
				email: i.email as string,
				role: i.role,
				created_at: i.created_at,
				path: avatarInvitePath(i.token),
			}));
	} catch (e) {
		console.warn("[avatar-shares] Failed to list pending invites:", e);
	}

	return Response.json({ shares: formatted, invites: pendingInvites });
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { avatarId?: string; userIdentifier?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const avatarId = body.avatarId?.trim();
	const { userIdentifier } = body;
	if (!avatarId || !userIdentifier) {
		return Response.json({ error: "avatarId and userIdentifier are required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	// Settled before the share exists, so the share cannot reveal the address.
	const emailOf = await memberEmailShown(supabase, userId);
	const resolved = await resolveUserIdentifier(supabase, userIdentifier);
	if (!resolved.ok) {
		const trimmed = userIdentifier.trim();
		const looksLikeEmail = trimmed.includes("@") && !trimmed.startsWith("@");
		if (looksLikeEmail && resolved.status === 404) {
			try {
				const out = await inviteAvatarByEmail(supabase, { avatarId, email: trimmed, invitedBy: userId });
				return Response.json({ ok: true, pending: true, invite: out.invite, emailed: out.emailed });
			} catch (inviteError) {
				return shareErrorResponse(inviteError as { message: string }, "avatar");
			}
		}
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}
	if (resolved.userId === userId) {
		return Response.json({ error: "You cannot share an avatar with yourself" }, { status: 400 });
	}

	const { data: share, error } = await supabase
		.from("avatar_shares")
		.upsert(
			{ avatar_id: avatarId, user_id: resolved.userId, role: "user", added_by: userId },
			{ onConflict: "avatar_id,user_id" },
		)
		.select("id, user_id, role, created_at")
		.single();
	if (error) return shareErrorResponse(error, "avatar");

	const { data: userRow } = await supabase
		.from("users")
		.select("name, email")
		.eq("id", resolved.userId)
		.maybeSingle();

	return Response.json({
		ok: true,
		share: {
			id: share.id,
			user_id: share.user_id,
			role: share.role,
			user_name: userRow?.name ?? emailOf(resolved.userId, userRow?.email, userIdentifier) ?? "Unknown",
			user_email: emailOf(resolved.userId, userRow?.email, userIdentifier),
			created_at: share.created_at,
		},
	});
}

export async function DELETE(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const shareId = request.nextUrl.searchParams.get("id");
	const avatarIdParam = request.nextUrl.searchParams.get("avatarId");
	const inviteId = request.nextUrl.searchParams.get("inviteId");
	if (!shareId && !avatarIdParam && !inviteId && !request.nextUrl.searchParams.get("email")) {
		return Response.json({ error: "id, inviteId, or avatarId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Owner removes by email: the share and any pending invite to that address.
	const removeEmail = emailTargetOf(request.nextUrl.searchParams.get("email"), shareId, inviteId);
	if (removeEmail) {
		if (!avatarIdParam) {
			return Response.json({ error: "avatarId is required to remove someone by email" }, { status: 400 });
		}
		try {
			await assertAvatarAccess(supabase, avatarIdParam, userId, "owner");
		} catch {
			return Response.json({ error: "Only the owner can remove collaborators" }, { status: 403 });
		}
		const out = await revokeCollaborator(supabase, SHARE_SPECS.avatar, avatarIdParam, removeEmail);
		if (!out.ok) return revokeFailureResponse(out);
		return Response.json({ ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites });
	}
	const badId = invalidShareIdResponse(inviteId, "avatar") ?? invalidShareIdResponse(shareId, "avatar");
	if (badId) return badId;

	if (inviteId) {
		const { data: invite } = await supabase
			.from("avatar_invites")
			.select("id, avatar_id")
			.eq("id", inviteId)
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
			.eq("id", inviteId);
		if (error) return shareErrorResponse(error, "avatar");
		return Response.json({ ok: true });
	}

	if (shareId) {
		const { data: share } = await supabase
			.from("avatar_shares")
			.select("id, avatar_id, user_id")
			.eq("id", shareId)
			.maybeSingle();
		if (!share) return Response.json({ error: "Share not found" }, { status: 404 });
		const { data: avatar } = await supabase
			.from("user_avatars")
			.select("user_id")
			.eq("id", share.avatar_id)
			.maybeSingle();
		const isOwner = avatar?.user_id === userId;
		const isSelf = share.user_id === userId;
		if (!isOwner && !isSelf) {
			return Response.json({ error: "Not authorized to remove this share" }, { status: 403 });
		}
		const { error } = await supabase.from("avatar_shares").delete().eq("id", shareId);
		if (error) return shareErrorResponse(error, "avatar");
		return Response.json({ ok: true });
	}

	const { error } = await supabase
		.from("avatar_shares")
		.delete()
		.eq("avatar_id", avatarIdParam)
		.eq("user_id", userId);
	if (error) return shareErrorResponse(error, "avatar");
	return Response.json({ ok: true });
}
