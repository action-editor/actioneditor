import type { AppRequest } from "@/src/web/http";
import { emailLikePattern } from "@/lib/auth/app-user";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { memberEmailShown, resolveUserIdentifier, generateInviteToken } from "@/lib/share/members";
import {
	assertStorylineAccess,
	StorylineAccessError,
	listStorylineInvites,
} from "@/lib/storyline/access";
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

	const { data: shares, error } = await supabase
		.from("storyline_shares")
		.select(`
			id, user_id, role, created_at,
			user:users!storyline_shares_user_id_fkey(id, name, email)
		`)
		.eq("storyline_id", storylineId)
		.order("created_at", { ascending: true });
	if (error) return shareErrorResponse(error, "storyline");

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

	let pendingInvites: { id: string; email: string; role: string; created_at: string }[] = [];
	try {
		pendingInvites = (await listStorylineInvites(supabase, storylineId))
			.filter((i) => !!i.email)
			.map((i) => ({
				id: i.id,
				email: i.email as string,
				role: i.role,
				created_at: i.created_at,
			}));
	} catch (e) {
		console.warn("[storyline-shares] Failed to list pending invites:", e);
	}

	return Response.json({ shares: formatted, invites: pendingInvites });
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { storylineId?: string; userIdentifier?: string; role?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const storylineId = body.storylineId?.trim();
	const { userIdentifier } = body;
	const role = body.role === "editor" ? "editor" : "user";
	if (!storylineId || !userIdentifier) {
		return Response.json(
			{ error: "storylineId and userIdentifier are required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();
	try {
		await assertStorylineAccess(supabase, storylineId, userId, "owner");
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	// Settled before the share exists, so the share cannot reveal the address.
	const emailOf = await memberEmailShown(supabase, userId);
	const resolved = await resolveUserIdentifier(supabase, userIdentifier);
	if (!resolved.ok) {
		const trimmed = userIdentifier.trim();
		const looksLikeEmail = trimmed.includes("@") && !trimmed.startsWith("@");
		if (looksLikeEmail && resolved.status === 404) {
			const email = trimmed.toLowerCase();
			const { data: existingInvite } = await supabase
				.from("storyline_invites")
				.select("id, email, role, created_at")
				.eq("storyline_id", storylineId)
				.ilike("email", emailLikePattern(email))
				.is("used_at", null)
				.is("revoked_at", null)
				.maybeSingle();
			if (existingInvite) {
				return Response.json({ ok: true, pending: true, invite: existingInvite });
			}
			const { data: invite, error: inviteError } = await supabase
				.from("storyline_invites")
				.insert({
					storyline_id: storylineId,
					email,
					role,
					token: generateInviteToken(),
					created_by: userId,
					expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
				})
				.select("id, email, role, created_at")
				.single();
			if (inviteError) return shareErrorResponse(inviteError, "storyline");
			return Response.json({ ok: true, pending: true, invite });
		}
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}
	if (resolved.userId === userId) {
		return Response.json({ error: "You cannot share a storyline with yourself" }, { status: 400 });
	}

	const { data: share, error } = await supabase
		.from("storyline_shares")
		.upsert(
			{ storyline_id: storylineId, user_id: resolved.userId, role, added_by: userId },
			{ onConflict: "storyline_id,user_id" },
		)
		.select("id, user_id, role, created_at")
		.single();
	if (error) return shareErrorResponse(error, "storyline");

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
	const storylineIdParam = request.nextUrl.searchParams.get("storylineId");
	const inviteId = request.nextUrl.searchParams.get("inviteId");
	if (!shareId && !storylineIdParam && !inviteId && !request.nextUrl.searchParams.get("email")) {
		return Response.json({ error: "id, inviteId, or storylineId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Owner removes by email: the share and any pending invite to that address.
	const removeEmail = emailTargetOf(request.nextUrl.searchParams.get("email"), shareId, inviteId);
	if (removeEmail) {
		if (!storylineIdParam) {
			return Response.json({ error: "storylineId is required to remove someone by email" }, { status: 400 });
		}
		try {
			await assertStorylineAccess(supabase, storylineIdParam, userId, "owner");
		} catch {
			return Response.json({ error: "Only the owner can remove collaborators" }, { status: 403 });
		}
		const out = await revokeCollaborator(supabase, SHARE_SPECS.storyline, storylineIdParam, removeEmail);
		if (!out.ok) return revokeFailureResponse(out);
		return Response.json({ ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites });
	}
	const badId = invalidShareIdResponse(inviteId, "storyline") ?? invalidShareIdResponse(shareId, "storyline");
	if (badId) return badId;

	if (inviteId) {
		const { data: invite } = await supabase
			.from("storyline_invites")
			.select("id, storyline_id")
			.eq("id", inviteId)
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
			.eq("id", inviteId);
		if (error) return shareErrorResponse(error, "storyline");
		return Response.json({ ok: true });
	}

	if (shareId) {
		const { data: share } = await supabase
			.from("storyline_shares")
			.select("id, storyline_id, user_id")
			.eq("id", shareId)
			.maybeSingle();
		if (!share) return Response.json({ error: "Share not found" }, { status: 404 });
		const { data: storyline } = await supabase
			.from("user_storylines")
			.select("user_id")
			.eq("id", share.storyline_id)
			.maybeSingle();
		const isOwner = storyline?.user_id === userId;
		const isSelf = share.user_id === userId;
		if (!isOwner && !isSelf) {
			return Response.json({ error: "Not authorized to remove this share" }, { status: 403 });
		}
		const { error } = await supabase.from("storyline_shares").delete().eq("id", shareId);
		if (error) return shareErrorResponse(error, "storyline");
		return Response.json({ ok: true });
	}

	const { error } = await supabase
		.from("storyline_shares")
		.delete()
		.eq("storyline_id", storylineIdParam)
		.eq("user_id", userId);
	if (error) return shareErrorResponse(error, "storyline");
	return Response.json({ ok: true });
}
