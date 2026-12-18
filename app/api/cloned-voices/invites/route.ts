import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { generateInviteToken } from "@/lib/share/members";
import {
	assertClonedVoiceAccess,
	ClonedVoiceAccessError,
	listClonedVoiceInvites,
	parseCloneVoiceId,
} from "@/lib/tts/cloned-voice-access";
import { shareErrorResponse } from "@/lib/share/revoke";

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

export async function POST(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { voiceId?: string; email?: string; expiresInDays?: number };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const voiceId = resolveUuid(body.voiceId);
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

	// Default link invites expire in 7 days unless expiresInDays is provided.
	const days =
		typeof body.expiresInDays === "number" && body.expiresInDays > 0
			? body.expiresInDays
			: 7;
	const expiresAt = new Date(Date.now() + days * 86_400_000).toISOString();

	const email = body.email?.trim().toLowerCase() || null;
	const token = generateInviteToken();

	const { data: invite, error } = await supabase
		.from("cloned_voice_invites")
		.insert({
			voice_id: voiceId,
			role: "user",
			token,
			email,
			created_by: userId,
			expires_at: expiresAt,
		})
		.select("id, token, role, email, expires_at, created_at")
		.single();

	if (error) return shareErrorResponse(error, "voice");

	return Response.json({
		ok: true,
		invite: {
			id: invite.id,
			token: invite.token,
			role: invite.role,
			email: invite.email,
			expires_at: invite.expires_at,
			created_at: invite.created_at,
			path: `/cloned-voice-invite/${invite.token}`,
		},
	});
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

	const invites = (await listClonedVoiceInvites(supabase, voiceId))
		.filter((i) => !i.email)
		.map((i) => ({
			id: i.id,
			token: i.token,
			role: i.role,
			expires_at: i.expires_at,
			created_at: i.created_at,
			path: `/cloned-voice-invite/${i.token}`,
		}));

	return Response.json({ invites });
}

export async function DELETE(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const id = request.nextUrl.searchParams.get("id");
	if (!id) return Response.json({ error: "id is required" }, { status: 400 });

	const supabase = getServiceSupabase();
	const { data: invite } = await supabase
		.from("cloned_voice_invites")
		.select("id, voice_id")
		.eq("id", id)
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
		.eq("id", id);
	if (error) return shareErrorResponse(error, "voice");
	return Response.json({ ok: true });
}
