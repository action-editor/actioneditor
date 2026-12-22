import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	ClonedVoiceAccessError,
	assertClonedVoiceAccess,
	parseCloneVoiceId,
	toCloneVoiceId,
} from "@/lib/tts/cloned-voice-access";
import { assertTrainable, NotTrainableError } from "@/lib/media/provenance";

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function resolveUuid(param: string): string | null {
	const fromPrefix = parseCloneVoiceId(param);
	if (fromPrefix) return fromPrefix;
	// Accept bare uuid
	if (/^[0-9a-f-]{36}$/i.test(param)) return param;
	return null;
}

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ voiceId: string }> },
) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { voiceId: raw } = await params;
	const uuid = resolveUuid(raw);
	if (!uuid) return Response.json({ error: "Invalid voice id" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		const m = await assertClonedVoiceAccess(supabase, uuid, userId, "user");
		return Response.json({
			voice: {
				id: toCloneVoiceId(m.voice.id),
				uuid: m.voice.id,
				name: m.voice.name,
				language: m.voice.language,
				gender: m.voice.gender,
				referenceAudioUrl: m.voice.reference_audio_url,
				sampleUrls: m.voice.sample_urls,
				previewUrl: m.voice.preview_url,
				exaggeration: m.voice.exaggeration,
				shared: m.role !== "owner",
				role: m.role,
				createdAt: m.voice.created_at,
				updatedAt: m.voice.updated_at,
				engine: "chatterbox",
			},
		});
	} catch (e) {
		const err = e instanceof ClonedVoiceAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? "Not found" },
			{ status: err?.status ?? 500 },
		);
	}
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ voiceId: string }> },
) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { voiceId: raw } = await params;
	const uuid = resolveUuid(raw);
	if (!uuid) return Response.json({ error: "Invalid voice id" }, { status: 400 });

	let body: {
		name?: string;
		language?: string;
		gender?: string | null;
		previewUrl?: string | null;
		exaggeration?: number;
		referenceAudioUrl?: string;
		sampleUrls?: string[];
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertClonedVoiceAccess(supabase, uuid, userId, "owner");
	} catch (e) {
		const err = e instanceof ClonedVoiceAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? "Forbidden" },
			{ status: err?.status ?? 403 },
		);
	}

	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
	if (typeof body.language === "string" && body.language.trim()) {
		patch.language = body.language.trim();
	}
	if (body.gender === "male" || body.gender === "female" || body.gender === null) {
		patch.gender = body.gender;
	}
	if (typeof body.previewUrl === "string" || body.previewUrl === null) {
		patch.preview_url = body.previewUrl;
	}
	if (typeof body.exaggeration === "number" && Number.isFinite(body.exaggeration)) {
		patch.exaggeration = Math.max(0, Math.min(1.5, body.exaggeration));
	}
	if (typeof body.referenceAudioUrl === "string" && body.referenceAudioUrl.trim()) {
		patch.reference_audio_url = body.referenceAudioUrl.trim();
	}
	if (Array.isArray(body.sampleUrls)) {
		patch.sample_urls = body.sampleUrls.filter(
			(u): u is string => typeof u === "string" && !!u.trim(),
		);
	}

	// New reference audio or samples: never a third-party provider's output (lib/media/provenance.ts).
	const replaced = [patch.reference_audio_url, ...(Array.isArray(patch.sample_urls) ? patch.sample_urls : [])].filter(
		(u): u is string => typeof u === "string",
	);
	if (replaced.length) {
		try {
			await assertTrainable(supabase, userId, replaced);
		} catch (e) {
			if (e instanceof NotTrainableError) {
				return Response.json({ error: e.message, code: "not_trainable" }, { status: e.status });
			}
			return Response.json(
				{ error: e instanceof Error ? e.message : "Could not check where these files came from. Try again." },
				{ status: 503 },
			);
		}
	}

	const { data, error } = await supabase
		.from("tts_cloned_voices")
		.update(patch)
		.eq("id", uuid)
		.select("*")
		.single();

	if (error) return Response.json({ error: error.message }, { status: 500 });

	return Response.json({
		ok: true,
		voice: {
			id: toCloneVoiceId(data.id),
			uuid: data.id,
			name: data.name,
			language: data.language,
			gender: data.gender,
			referenceAudioUrl: data.reference_audio_url,
			sampleUrls: data.sample_urls,
			previewUrl: data.preview_url,
			exaggeration: data.exaggeration,
			shared: false,
			role: "owner",
			engine: "chatterbox",
		},
	});
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ voiceId: string }> },
) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { voiceId: raw } = await params;
	const uuid = resolveUuid(raw);
	if (!uuid) return Response.json({ error: "Invalid voice id" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertClonedVoiceAccess(supabase, uuid, userId, "owner");
	} catch (e) {
		const err = e instanceof ClonedVoiceAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? "Forbidden" },
			{ status: err?.status ?? 403 },
		);
	}

	const { error } = await supabase.from("tts_cloned_voices").delete().eq("id", uuid);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}
