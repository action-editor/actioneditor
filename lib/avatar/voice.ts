import type { SupabaseClient } from "@supabase/supabase-js";
import { assertTrainable } from "@/lib/media/provenance";
import { toCloneVoiceId } from "@/lib/tts/cloned-voice-access";

export const DEFAULT_TALKING_VOICE_ID = "af_heart";

function trimId(value: string | null | undefined): string | null {
	const t = typeof value === "string" ? value.trim() : "";
	return t || null;
}

/** Sync pick used by client hop bodies and the async resolver. */
export function pickTalkingVoice(opts: {
	voiceId?: string | null;
	avatarVoiceId?: string | null;
	newestCloneVoiceId?: string | null;
}): string {
	return (
		trimId(opts.voiceId) ??
		trimId(opts.avatarVoiceId) ??
		trimId(opts.newestCloneVoiceId) ??
		DEFAULT_TALKING_VOICE_ID
	);
}

/** Newest Chatterbox clone this user owns (`clone:{uuid}`), or null. */
export async function newestOwnedCloneVoiceId(
	supabase: SupabaseClient,
	userId: string,
): Promise<string | null> {
	if (!userId) return null;
	const { data, error } = await supabase
		.from("tts_cloned_voices")
		.select("id")
		.eq("user_id", userId)
		.order("created_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	if (error || !data?.id) return null;
	return toCloneVoiceId(String(data.id));
}

/**
 * Talking-hop voice: explicit → speaker avatar → newest owned clone → Heart.
 * Never leave the worker to default Heart when a clone exists.
 */
export async function resolveTalkingVoice(
	supabase: SupabaseClient,
	userId: string,
	opts: { voiceId?: string | null; avatarVoiceId?: string | null } = {},
): Promise<string> {
	const explicit = trimId(opts.voiceId);
	if (explicit) return explicit;
	const avatar = trimId(opts.avatarVoiceId);
	if (avatar) return avatar;
	return (await newestOwnedCloneVoiceId(supabase, userId)) ?? DEFAULT_TALKING_VOICE_ID;
}

/** Create a Chatterbox clone from sample URLs when the user did not pick a voice. */
export async function ensureCloneVoiceFromSamples(
	supabase: SupabaseClient,
	userId: string,
	opts: { name: string; sampleUrls: string[]; voiceId?: string | null },
): Promise<string | null> {
	if (opts.voiceId?.trim()) return opts.voiceId.trim();
	const samples = opts.sampleUrls.filter((u) => typeof u === "string" && u.trim());
	if (samples.length === 0) return null;
	// A voice is never cloned from a third-party provider's output (lib/media/provenance.ts).
	await assertTrainable(supabase, userId, samples);
	const reference = samples[0];
	const { data, error } = await supabase
		.from("tts_cloned_voices")
		.insert({
			user_id: userId,
			name: opts.name.trim() || "Avatar voice",
			language: "en-US",
			reference_audio_url: reference,
			sample_urls: samples,
		})
		.select("id")
		.single();
	if (error || !data?.id) {
		throw new Error(error?.message ?? "Failed to create cloned voice");
	}
	return toCloneVoiceId(String(data.id));
}

/**
 * Avatar create/PATCH voice: explicit or samples, else bind the newest owned
 * clone. Does not insert a second `tts_cloned_voices` row.
 */
export async function resolveAvatarVoiceBinding(
	supabase: SupabaseClient,
	userId: string,
	opts: { name: string; sampleUrls: string[]; voiceId?: string | null },
): Promise<string | null> {
	const fromSamples = await ensureCloneVoiceFromSamples(supabase, userId, opts);
	if (fromSamples) return fromSamples;
	return newestOwnedCloneVoiceId(supabase, userId);
}
