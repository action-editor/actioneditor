import type { AppRequest } from "@/src/web/http";
import { autoMediaAnalysisOn } from "@/lib/media/auto-analysis";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { parseAvatarPlatforms, parseMediaRefs, parseStringList } from "@/lib/avatar/types";
import {
	AvatarAccessError,
	listAccessibleAvatars,
	mapAvatarRow,
	optionalNullableText,
	publicAvatar,
} from "@/lib/avatar/access";
import { resolveAvatarVoiceBinding } from "@/lib/avatar/voice";
import { enqueueAvatarLooksInspect } from "@/lib/avatar/looks";
import { syncEntityVisionOnSave } from "@/lib/source/vision/enqueue";
import { NotTrainableError } from "@/lib/media/provenance";

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const supabase = getServiceSupabase();
	try {
		const avatars = await listAccessibleAvatars(supabase, userId);
		return Response.json({ avatars: avatars.map(publicAvatar), count: avatars.length });
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed to list avatars") },
			{ status: err?.status ?? 500 },
		);
	}
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const name = typeof body.name === "string" ? body.name.trim() : "";
	if (!name) return Response.json({ error: "name is required" }, { status: 400 });

	const subjectKind = body.subjectKind === "human" || body.subject_kind === "human" ? "human" : "ai";
	const sourceImages = parseMediaRefs(body.sourceImages ?? body.source_images);
	const generationPrompts = parseStringList(body.generationPrompts ?? body.generation_prompts);
	const sampleUrls = parseStringList(body.voiceSampleUrls ?? body.sampleUrls ?? body.voice_sample_urls);
	const requestedVoice = typeof body.voiceId === "string" ? body.voiceId.trim() : "";
	const interests = optionalNullableText(body.interests);
	const bio = optionalNullableText(body.bio);

	const supabase = getServiceSupabase();
	let voiceId: string | null = requestedVoice || null;
	try {
		voiceId = await resolveAvatarVoiceBinding(supabase, userId, {
			name,
			sampleUrls,
			voiceId: requestedVoice || null,
		});
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Failed to create voice clone", ...(e instanceof NotTrainableError ? { code: "not_trainable" } : {}) },
			{ status: e instanceof NotTrainableError ? e.status : 500 },
		);
	}

	const { data, error } = await supabase
		.from("user_avatars")
		.insert({
			user_id: userId,
			name,
			subject_kind: subjectKind,
			source_images: sourceImages,
			generation_prompts: generationPrompts,
			platforms: parseAvatarPlatforms(body.platforms),
			voice_id: voiceId,
			voice_sample_urls: sampleUrls,
			talking_style:
				body.talkingStyle === "photo" || body.talkingStyle === "stylized"
					? body.talkingStyle
					: "auto",
			...(interests !== undefined ? { interests } : {}),
			...(bio !== undefined ? { bio } : {}),
		})
		.select("*")
		.single();

	if (error) {
		console.error("[avatars] Insert failed:", error);
		return Response.json({ error: error.message }, { status: 500 });
	}

	const mapped = mapAvatarRow(data as Record<string, unknown>);
	if (sourceImages.length) {
		void syncEntityVisionOnSave({
			supabase,
			userId,
			avatarIds: [mapped.id],
		});
		// Look tagging starts from the dialog's button, not from a save (lib/media/auto-analysis.ts).
		if (autoMediaAnalysisOn()) void enqueueAvatarLooksInspect({
			supabase,
			userId,
			avatarId: mapped.id,
			limit: 1,
		});
	}
	return Response.json({
		ok: true,
		avatar: publicAvatar({ ...mapped, shared: false, role: "owner", clips: [] }),
	});
}
