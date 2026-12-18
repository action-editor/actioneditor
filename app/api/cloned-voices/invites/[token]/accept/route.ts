import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { toCloneVoiceId } from "@/lib/tts/cloned-voice-access";
import { shareDbError, shareErrorResponse } from "@/lib/share/revoke";

/**
 * Redeem a cloned-voice invite link.
 * Idempotent when the caller already owns the voice or holds a share.
 * Single-use for everyone else (atomic claim of used_at).
 */
export async function POST(
	_request: AppRequest,
	{ params }: { params: Promise<{ token: string }> },
) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { token } = await params;
	if (!token) return Response.json({ error: "token is required" }, { status: 400 });

	const supabase = getServiceSupabase();

	const { data: invite } = await supabase
		.from("cloned_voice_invites")
		.select("id, voice_id, role, email, created_by, expires_at, used_at, used_by, revoked_at")
		.eq("token", token)
		.maybeSingle();

	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	if (invite.revoked_at) {
		return Response.json({ error: "Invite has been revoked" }, { status: 410 });
	}
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return Response.json({ error: "Invite has expired" }, { status: 410 });
	}

	const voiceId = invite.voice_id as string;

	const { data: voice } = await supabase
		.from("tts_cloned_voices")
		.select("id, user_id, name")
		.eq("id", voiceId)
		.maybeSingle();

	if (!voice) return Response.json({ error: "Voice not found" }, { status: 404 });

	// Owner redeeming their own invite — mark used and succeed (idempotent).
	if (voice.user_id === userId) {
		if (!invite.used_at) {
			await supabase
				.from("cloned_voice_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({
			ok: true,
			voiceId: toCloneVoiceId(voiceId),
			name: voice.name,
			role: "owner",
		});
	}

	const { data: existing } = await supabase
		.from("cloned_voice_shares")
		.select("role")
		.eq("voice_id", voiceId)
		.eq("user_id", userId)
		.maybeSingle();

	// Already have a share — idempotent success even if invite is already used.
	if (existing) {
		if (!invite.used_at) {
			await supabase
				.from("cloned_voice_invites")
				.update({ used_at: new Date().toISOString(), used_by: userId })
				.eq("id", invite.id)
				.is("used_at", null);
		}
		return Response.json({
			ok: true,
			voiceId: toCloneVoiceId(voiceId),
			name: voice.name,
			role: existing.role ?? "user",
		});
	}

	// Grant the share; a unique violation means a concurrent redeem already did.
	const insertShare = async (): Promise<string | null> => {
		const { error } = await supabase.from("cloned_voice_shares").insert({
			voice_id: voiceId,
			user_id: userId,
			role: "user",
			added_by: (invite.created_by as string | null) ?? userId,
		});
		if (error && !/duplicate|unique/i.test(error.message)) return shareDbError(error, { entity: "voice" }).error;
		return null;
	};

	if (invite.used_at) {
		if (invite.used_by === userId) {
			// This caller already claimed the invite but has no share (we checked
			// above), so the earlier request died between the claim and the insert.
			// Repair it instead of reporting access that does not exist.
			const failure = await insertShare();
			if (failure) return Response.json({ error: failure }, { status: 500 });
			return Response.json({
				ok: true,
				voiceId: toCloneVoiceId(voiceId),
				name: voice.name,
				role: "user",
			});
		}
		// Used by someone else and caller has no share.
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}

	// Atomic claim: only one concurrent redeem can set used_at.
	const nowIso = new Date().toISOString();
	const { data: claimed, error: claimError } = await supabase
		.from("cloned_voice_invites")
		.update({ used_at: nowIso, used_by: userId })
		.eq("id", invite.id)
		.is("used_at", null)
		.select("id")
		.maybeSingle();

	if (claimError) {
		return shareErrorResponse(claimError, "voice");
	}
	if (!claimed) {
		// Lost the race — re-check share / used_by for idempotency.
		const { data: racedShare } = await supabase
			.from("cloned_voice_shares")
			.select("role")
			.eq("voice_id", voiceId)
			.eq("user_id", userId)
			.maybeSingle();
		if (racedShare) {
			return Response.json({
				ok: true,
				voiceId: toCloneVoiceId(voiceId),
				name: voice.name,
				role: racedShare.role ?? "user",
			});
		}
		return Response.json({ error: "Invite has already been used" }, { status: 410 });
	}

	const failure = await insertShare();
	if (failure) return Response.json({ error: failure }, { status: 500 });

	return Response.json({
		ok: true,
		voiceId: toCloneVoiceId(voiceId),
		name: voice.name,
		role: "user",
	});
}
