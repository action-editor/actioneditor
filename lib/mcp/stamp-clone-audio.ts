/**
 * Stamp clone:{uuid} voice ids with a public referenceAudioUrl so the Clore
 * worker can run Chatterbox without the user's cloned-voices cookies.
 */

import {
	parseCloneVoiceId,
	getClonedVoiceMembership,
} from "@/lib/tts/cloned-voice-access";
import type { getServiceSupabase } from "@/lib/supabase/service";

type ServiceClient = ReturnType<typeof getServiceSupabase>;

function publicRefUrl(raw: unknown): string | null {
	return typeof raw === "string" && /^https?:\/\//i.test(raw) ? raw : null;
}

async function lookupRef(
	supabase: ServiceClient,
	userId: string,
	voiceId: string,
): Promise<string | null> {
	const uuid = parseCloneVoiceId(voiceId);
	if (!uuid) return null;
	try {
		const m = await getClonedVoiceMembership(supabase, uuid, userId);
		const fromMember = publicRefUrl(m?.voice?.reference_audio_url);
		if (fromMember) return fromMember;
	} catch {
		// Support / QC hops are not the clone owner. Fall through.
	}
	// Job already named this clone. The ref wav is a public HTTPS URL —
	// stamp it so Chatterbox can run without a share row.
	const { data } = await supabase
		.from("tts_cloned_voices")
		.select("reference_audio_url")
		.eq("id", uuid)
		.maybeSingle();
	return publicRefUrl(data?.reference_audio_url);
}

export async function stampCloneAudioUrls(
	supabase: ServiceClient,
	userId: string,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const next: Record<string, unknown> = { ...args };
	if (typeof next.voiceId === "string") {
		const url = await lookupRef(supabase, userId, next.voiceId);
		if (url) next.referenceAudioUrl = url;
	}
	if (Array.isArray(next.cast)) {
		next.cast = await Promise.all(
			next.cast.map(async (raw) => {
				if (!raw || typeof raw !== "object") return raw;
				const c = { ...(raw as Record<string, unknown>) };
				if (typeof c.voiceId === "string") {
					const url = await lookupRef(supabase, userId, c.voiceId);
					if (url) c.referenceAudioUrl = url;
				}
				return c;
			}),
		);
	}
	return next;
}
