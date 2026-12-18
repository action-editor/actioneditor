import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";

/**
 * Share-aware access for `public.tts_cloned_voices`.
 * Owner = tts_cloned_voices.user_id; sharees get role `user` via cloned_voice_shares.
 */

export type ClonedVoiceRole = "owner" | "user";

export interface ClonedVoiceRow {
	id: string;
	user_id: string;
	name: string;
	language: string;
	gender: string | null;
	reference_audio_url: string;
	sample_urls: string[];
	preview_url: string | null;
	exaggeration: number;
	created_at: string;
	updated_at: string;
}

export interface ClonedVoiceMembership {
	role: ClonedVoiceRole;
	ownerId: string;
	voiceId: string;
	voice: ClonedVoiceRow;
}

export class ClonedVoiceAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "ClonedVoiceAccessError";
		this.status = status;
	}
}

const ROLE_RANK: Record<ClonedVoiceRole, number> = {
	user: 1,
	owner: 2,
};

function parseSampleUrls(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((u): u is string => typeof u === "string" && u.length > 0);
}

export function mapClonedVoiceRow(row: Record<string, unknown>): ClonedVoiceRow {
	return {
		id: String(row.id),
		user_id: String(row.user_id),
		name: String(row.name ?? ""),
		language: String(row.language ?? "en-US"),
		gender: (row.gender as string | null) ?? null,
		reference_audio_url: String(row.reference_audio_url ?? ""),
		sample_urls: parseSampleUrls(row.sample_urls),
		preview_url: (row.preview_url as string | null) ?? null,
		exaggeration:
			typeof row.exaggeration === "number" && Number.isFinite(row.exaggeration)
				? row.exaggeration
				: 0.5,
		created_at: String(row.created_at ?? ""),
		updated_at: String(row.updated_at ?? ""),
	};
}

/** Public voice id used in TTS pickers / generateTTS. */
export function toCloneVoiceId(uuid: string): string {
	return `clone:${uuid}`;
}

export function parseCloneVoiceId(voiceId: string | null | undefined): string | null {
	if (!voiceId || !voiceId.startsWith("clone:")) return null;
	const id = voiceId.slice("clone:".length).trim();
	return id || null;
}

export function isClonedVoiceId(voiceId: string | null | undefined): boolean {
	return parseCloneVoiceId(voiceId) != null;
}

export async function getClonedVoiceMembership(
	supabase: SupabaseClient,
	voiceId: string,
	userId: string,
): Promise<ClonedVoiceMembership | null> {
	if (!voiceId || !userId) return null;

	const { data: voice } = await supabase
		.from("tts_cloned_voices")
		.select("*")
		.eq("id", voiceId)
		.maybeSingle();

	if (!voice?.id) return null;

	const mapped = mapClonedVoiceRow(voice as Record<string, unknown>);
	const ownerId = mapped.user_id;

	if (ownerId === userId) {
		return { role: "owner", ownerId, voiceId: mapped.id, voice: mapped };
	}

	const { data: share } = await supabase
		.from("cloned_voice_shares")
		.select("role")
		.eq("voice_id", voiceId)
		.eq("user_id", userId)
		.maybeSingle();

	if (!share) return null;
	return { role: "user", ownerId, voiceId: mapped.id, voice: mapped };
}

export async function assertClonedVoiceAccess(
	supabase: SupabaseClient,
	voiceId: string,
	userId: string,
	required: ClonedVoiceRole = "user",
): Promise<ClonedVoiceMembership> {
	const membership = await getClonedVoiceMembership(supabase, voiceId, userId);
	if (!membership) {
		throw new ClonedVoiceAccessError("Cloned voice not found", 404);
	}
	if (ROLE_RANK[membership.role] < ROLE_RANK[required]) {
		throw new ClonedVoiceAccessError(`Requires ${required} role on cloned voice`, 403);
	}
	return membership;
}

export interface AccessibleClonedVoice extends ClonedVoiceRow {
	shared: boolean;
	role: ClonedVoiceRole;
	/** Voice id for TTS: clone:{uuid} */
	voiceId: string;
}

/**
 * Convert pending email invites for this user into share rows (best-effort).
 */
export async function resolvePendingClonedVoiceInvites(
	supabase: SupabaseClient,
	userId: string,
): Promise<void> {
	if (!userId) return;
	try {
		const { data: user } = await supabase
			.from("users")
			.select("email")
			.eq("id", userId)
			.maybeSingle();

		const email = (user?.email as string | null)?.trim().toLowerCase();
		if (!email || isPlaceholderAuthEmail(email)) return;

		const nowIso = new Date().toISOString();
		const { data: invites } = await supabase
			.from("cloned_voice_invites")
			.select("id, voice_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);

		for (const invite of invites ?? []) {
			if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
				continue;
			}
			const { error: upsertError } = await supabase.from("cloned_voice_shares").upsert(
				{
					voice_id: invite.voice_id,
					user_id: userId,
					role: "user",
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "voice_id,user_id", ignoreDuplicates: true },
			);
			if (upsertError) {
				console.warn(
					"[cloned-voice-access] share upsert failed for invite",
					invite.id,
					upsertError.message,
				);
				continue;
			}
			await supabase
				.from("cloned_voice_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[cloned-voice-access] resolvePendingClonedVoiceInvites failed:", e);
	}
}

export async function listAccessibleClonedVoices(
	supabase: SupabaseClient,
	userId: string,
): Promise<AccessibleClonedVoice[]> {
	if (!userId) return [];

	await resolvePendingClonedVoiceInvites(supabase, userId);

	const { data: owned, error: ownedErr } = await supabase
		.from("tts_cloned_voices")
		.select("*")
		.eq("user_id", userId)
		.order("created_at", { ascending: false });

	if (ownedErr) throw new ClonedVoiceAccessError(ownedErr.message, 500);

	const { data: shares, error: shareErr } = await supabase
		.from("cloned_voice_shares")
		.select("role, voice:voice_id(*)")
		.eq("user_id", userId);

	if (shareErr) throw new ClonedVoiceAccessError(shareErr.message, 500);

	const out: AccessibleClonedVoice[] = [];
	const seen = new Set<string>();

	for (const row of owned ?? []) {
		const v = mapClonedVoiceRow(row as Record<string, unknown>);
		seen.add(v.id);
		out.push({
			...v,
			shared: false,
			role: "owner",
			voiceId: toCloneVoiceId(v.id),
		});
	}

	for (const row of shares ?? []) {
		const raw = Array.isArray(row.voice) ? row.voice[0] : row.voice;
		if (!raw?.id) continue;
		const v = mapClonedVoiceRow(raw as Record<string, unknown>);
		if (seen.has(v.id)) continue;
		seen.add(v.id);
		out.push({
			...v,
			shared: true,
			role: "user",
			voiceId: toCloneVoiceId(v.id),
		});
	}

	return out;
}

export interface ClonedVoiceInviteRow {
	id: string;
	voice_id: string;
	role: "user";
	token: string;
	email: string | null;
	created_by: string | null;
	expires_at: string | null;
	created_at: string;
}

export async function listClonedVoiceInvites(
	supabase: SupabaseClient,
	voiceId: string,
): Promise<ClonedVoiceInviteRow[]> {
	if (!voiceId) return [];
	const { data, error } = await supabase
		.from("cloned_voice_invites")
		.select("id, voice_id, role, token, email, created_by, expires_at, created_at")
		.eq("voice_id", voiceId)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });

	if (error) throw new ClonedVoiceAccessError(error.message, 500);

	const now = Date.now();
	return (data ?? [])
		.filter((r) => !r.expires_at || new Date(r.expires_at as string).getTime() >= now)
		.map((r) => ({
			id: r.id as string,
			voice_id: r.voice_id as string,
			role: "user" as const,
			token: r.token as string,
			email: (r.email as string | null) ?? null,
			created_by: (r.created_by as string | null) ?? null,
			expires_at: (r.expires_at as string | null) ?? null,
			created_at: r.created_at as string,
		}));
}
