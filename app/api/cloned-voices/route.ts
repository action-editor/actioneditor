import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	ClonedVoiceAccessError,
	listAccessibleClonedVoices,
	mapClonedVoiceRow,
	toCloneVoiceId,
} from "@/lib/tts/cloned-voice-access";
import { assertTrainable, NotTrainableError } from "@/lib/media/provenance";

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function publicVoice(v: {
	id: string;
	name: string;
	language: string;
	gender: string | null;
	reference_audio_url: string;
	sample_urls: string[];
	preview_url: string | null;
	exaggeration: number;
	created_at: string;
	updated_at: string;
	shared: boolean;
	role: string;
	voiceId: string;
}) {
	return {
		id: v.voiceId,
		uuid: v.id,
		name: v.name,
		language: v.language,
		gender: v.gender,
		referenceAudioUrl: v.reference_audio_url,
		sampleUrls: v.sample_urls,
		previewUrl: v.preview_url,
		exaggeration: v.exaggeration,
		shared: v.shared,
		role: v.role,
		createdAt: v.created_at,
		updatedAt: v.updated_at,
		engine: "chatterbox" as const,
	};
}

/** GET — list owned + shared clones for the signed-in user. */
export async function GET() {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const supabase = getServiceSupabase();
	try {
		const voices = await listAccessibleClonedVoices(supabase, userId);
		return Response.json({ voices: voices.map(publicVoice), count: voices.length });
	} catch (e) {
		const err = e instanceof ClonedVoiceAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed to list voices") },
			{ status: err?.status ?? 500 },
		);
	}
}

/** POST — create a cloned voice on the caller's account. */
export async function POST(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: {
		name?: string;
		language?: string;
		gender?: string | null;
		referenceAudioUrl?: string;
		sampleUrls?: string[];
		previewUrl?: string | null;
		exaggeration?: number;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const name = typeof body.name === "string" ? body.name.trim() : "";
	const referenceAudioUrl =
		typeof body.referenceAudioUrl === "string" ? body.referenceAudioUrl.trim() : "";
	if (!name || !referenceAudioUrl) {
		return Response.json(
			{ error: "name and referenceAudioUrl are required" },
			{ status: 400 },
		);
	}

	const sampleUrls = Array.isArray(body.sampleUrls)
		? body.sampleUrls.filter((u): u is string => typeof u === "string" && !!u.trim())
		: [referenceAudioUrl];

	const exaggeration =
		typeof body.exaggeration === "number" && Number.isFinite(body.exaggeration)
			? Math.max(0, Math.min(1.5, body.exaggeration))
			: 0.5;

	const gender =
		body.gender === "male" || body.gender === "female" ? body.gender : null;

	const supabase = getServiceSupabase();
	// A voice is never cloned from a third-party provider's output (lib/media/provenance.ts).
	try {
		await assertTrainable(supabase, userId, [referenceAudioUrl, ...sampleUrls]);
	} catch (e) {
		if (e instanceof NotTrainableError) {
			return Response.json({ error: e.message, code: "not_trainable" }, { status: e.status });
		}
		return Response.json(
			{ error: e instanceof Error ? e.message : "Could not check where these files came from. Try again." },
			{ status: 503 },
		);
	}
	const { data, error } = await supabase
		.from("tts_cloned_voices")
		.insert({
			user_id: userId,
			name,
			language: typeof body.language === "string" && body.language.trim()
				? body.language.trim()
				: "en-US",
			gender,
			reference_audio_url: referenceAudioUrl,
			sample_urls: sampleUrls,
			preview_url: typeof body.previewUrl === "string" ? body.previewUrl : null,
			exaggeration,
		})
		.select("*")
		.single();

	if (error) {
		console.error("[cloned-voices] Insert failed:", error);
		return Response.json({ error: error.message }, { status: 500 });
	}

	const mapped = mapClonedVoiceRow(data as Record<string, unknown>);
	return Response.json({
		ok: true,
		voice: publicVoice({
			...mapped,
			shared: false,
			role: "owner",
			voiceId: toCloneVoiceId(mapped.id),
		}),
	});
}
