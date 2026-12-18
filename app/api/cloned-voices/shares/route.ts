import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { emailLikePattern } from "@/lib/auth/app-user";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { memberEmailShown, resolveUserIdentifier, generateInviteToken } from "@/lib/share/members";
import {
	assertClonedVoiceAccess,
	ClonedVoiceAccessError,
	listClonedVoiceInvites,
	parseCloneVoiceId,
} from "@/lib/tts/cloned-voice-access";
import {
	emailTargetOf,
	invalidShareIdResponse,
	revokeCollaborator,
	revokeFailureResponse,
	SHARE_SPECS,
	shareErrorResponse,
} from "@/lib/share/revoke";

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function resolveUuid(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const fromPrefix = parseCloneVoiceId(raw);
	if (fromPrefix) return fromPrefix;
	if (/^[0-9a-f-]{36}$/i.test(raw)) return raw;
	return null;
}

export async function GET(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const voiceId = resolveUuid(request.nextUrl.searchParams.get("voiceId"));
	if (!voiceId) {
		return Response.json({ error: "voiceId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertClonedVoiceAccess(supabase, voiceId, userId, "owner");
	} catch (e) {
		const err = e instanceof ClonedVoiceAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? "Forbidden" },
			{ status: err?.status ?? 403 },
		);
	}

	const { data: shares, error } = await supabase
		.from("cloned_voice_shares")
		.select(`
			id,
			user_id,
			role,
			created_at,
			user:users!cloned_voice_shares_user_id_fkey(id, name, email)
		`)
		.eq("voice_id", voiceId)
		.order("created_at", { ascending: true });

	if (error) return shareErrorResponse(error, "voice");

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
		pendingInvites = (await listClonedVoiceInvites(supabase, voiceId))
			.filter((i) => !!i.email)
			.map((i) => ({
				id: i.id,
				email: i.email as string,
				role: i.role,
				created_at: i.created_at,
			}));
	} catch (e) {
		console.warn("[cloned-voice-shares] Failed to list pending invites:", e);
	}

	return Response.json({ shares: formatted, invites: pendingInvites });
}

export async function POST(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { voiceId?: string; userIdentifier?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const voiceId = resolveUuid(body.voiceId);
	const { userIdentifier } = body;
	if (!voiceId || !userIdentifier) {
		return Response.json(
			{ error: "voiceId and userIdentifier are required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();
	try {
		await assertClonedVoiceAccess(supabase, voiceId, userId, "owner");
	} catch (e) {
		const err = e instanceof ClonedVoiceAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? "Forbidden" },
			{ status: err?.status ?? 403 },
		);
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
				.from("cloned_voice_invites")
				.select("id, email, role, created_at")
				.eq("voice_id", voiceId)
				.ilike("email", emailLikePattern(email))
				.is("used_at", null)
				.is("revoked_at", null)
				.maybeSingle();
			if (existingInvite) {
				return Response.json({
					ok: true,
					pending: true,
					invite: {
						id: existingInvite.id,
						email: existingInvite.email,
						role: existingInvite.role,
						created_at: existingInvite.created_at,
					},
				});
			}
			const { data: invite, error: inviteError } = await supabase
				.from("cloned_voice_invites")
				.insert({
					voice_id: voiceId,
					email,
					role: "user",
					token: generateInviteToken(),
					created_by: userId,
					expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
				})
				.select("id, email, role, created_at")
				.single();

			if (inviteError) {
				return shareErrorResponse(inviteError, "voice");
			}
			return Response.json({
				ok: true,
				pending: true,
				invite: {
					id: invite.id,
					email: invite.email,
					role: invite.role,
					created_at: invite.created_at,
				},
			});
		}
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}
	if (resolved.userId === userId) {
		return Response.json({ error: "You cannot share a voice with yourself" }, { status: 400 });
	}

	const { data: share, error } = await supabase
		.from("cloned_voice_shares")
		.upsert(
			{ voice_id: voiceId, user_id: resolved.userId, role: "user", added_by: userId },
			{ onConflict: "voice_id,user_id" },
		)
		.select("id, user_id, role, created_at")
		.single();

	if (error) return shareErrorResponse(error, "voice");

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
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const shareId = request.nextUrl.searchParams.get("id");
	const voiceIdParam = resolveUuid(request.nextUrl.searchParams.get("voiceId"));
	const inviteId = request.nextUrl.searchParams.get("inviteId");

	if (!shareId && !voiceIdParam && !inviteId && !request.nextUrl.searchParams.get("email")) {
		return Response.json({ error: "id, inviteId, or voiceId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Owner removes by email: the share and any pending invite to that address.
	const removeEmail = emailTargetOf(request.nextUrl.searchParams.get("email"), shareId, inviteId);
	if (removeEmail) {
		if (!voiceIdParam) {
			return Response.json({ error: "voiceId is required to remove someone by email" }, { status: 400 });
		}
		try {
			await assertClonedVoiceAccess(supabase, voiceIdParam, userId, "owner");
		} catch {
			return Response.json({ error: "Only the owner can remove collaborators" }, { status: 403 });
		}
		const out = await revokeCollaborator(supabase, SHARE_SPECS.voice, voiceIdParam, removeEmail);
		if (!out.ok) return revokeFailureResponse(out);
		return Response.json({ ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites });
	}
	const badId = invalidShareIdResponse(inviteId, "voice") ?? invalidShareIdResponse(shareId, "voice");
	if (badId) return badId;

	if (inviteId) {
		const { data: invite } = await supabase
			.from("cloned_voice_invites")
			.select("id, voice_id")
			.eq("id", inviteId)
			.maybeSingle();
		if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
		try {
			await assertClonedVoiceAccess(supabase, invite.voice_id, userId, "owner");
		} catch {
			return Response.json({ error: "Only the owner can revoke invites" }, { status: 403 });
		}
		const { error } = await supabase
			.from("cloned_voice_invites")
			.update({ revoked_at: new Date().toISOString() })
			.eq("id", inviteId);
		if (error) return shareErrorResponse(error, "voice");
		return Response.json({ ok: true });
	}

	if (shareId) {
		const { data: share } = await supabase
			.from("cloned_voice_shares")
			.select("id, voice_id, user_id")
			.eq("id", shareId)
			.maybeSingle();
		if (!share) return Response.json({ error: "Share not found" }, { status: 404 });

		const { data: voice } = await supabase
			.from("tts_cloned_voices")
			.select("user_id")
			.eq("id", share.voice_id)
			.maybeSingle();

		const isOwner = voice?.user_id === userId;
		const isSelf = share.user_id === userId;
		if (!isOwner && !isSelf) {
			return Response.json({ error: "Not authorized to remove this share" }, { status: 403 });
		}
		const { error } = await supabase.from("cloned_voice_shares").delete().eq("id", shareId);
		if (error) return shareErrorResponse(error, "voice");
		return Response.json({ ok: true });
	}

	const { error } = await supabase
		.from("cloned_voice_shares")
		.delete()
		.eq("voice_id", voiceIdParam)
		.eq("user_id", userId);
	if (error) return shareErrorResponse(error, "voice");
	return Response.json({ ok: true });
}
