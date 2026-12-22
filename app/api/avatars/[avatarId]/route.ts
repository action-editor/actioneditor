import type { AppRequest } from "@/src/web/http";
import { autoMediaAnalysisOn } from "@/lib/media/auto-analysis";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { mergeAvatarSourceImages, parseAvatarPlatforms, parseMediaRefs, parseStringList } from "@/lib/avatar/types";
import {
	AvatarAccessError,
	assertAvatarAccess,
	mapAvatarRow,
	optionalNullableText,
	publicAvatar,
} from "@/lib/avatar/access";
import { resolveAvatarVoiceBinding } from "@/lib/avatar/voice";
import { enqueueAvatarLooksInspect } from "@/lib/avatar/looks";
import { syncEntityVisionOnSave } from "@/lib/source/vision/enqueue";
import { NotTrainableError } from "@/lib/media/provenance";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	if (!avatarId) return Response.json({ error: "Invalid avatar id" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		const m = await assertAvatarAccess(supabase, avatarId, userId, "user");
		const { data: clips } = await supabase
			.from("avatar_clips")
			.select("*, posts:avatar_content_posts(*)")
			.eq("avatar_id", avatarId)
			.order("created_at", { ascending: false });
		const { mapAvatarClipRow } = await import("@/lib/avatar/access");
		return Response.json({
			avatar: publicAvatar({
				...m.avatar,
				shared: m.role !== "owner",
				role: m.role,
				clips: (clips ?? []).map((c) => mapAvatarClipRow(c as Record<string, unknown>)),
			}),
		});
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Not found" }, { status: err?.status ?? 500 });
	}
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	if (!avatarId) return Response.json({ error: "Invalid avatar id" }, { status: 400 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
	if (body.subjectKind === "ai" || body.subjectKind === "human") patch.subject_kind = body.subjectKind;
	if (body.subject_kind === "ai" || body.subject_kind === "human") patch.subject_kind = body.subject_kind;
	if (body.sourceImages !== undefined || body.source_images !== undefined) {
		const { data: currentImages } = await supabase
			.from("user_avatars")
			.select("source_images")
			.eq("id", avatarId)
			.maybeSingle();
		patch.source_images = mergeAvatarSourceImages(
			currentImages?.source_images,
			body.sourceImages ?? body.source_images,
		);
	}
	if (body.generationPrompts !== undefined || body.generation_prompts !== undefined) {
		patch.generation_prompts = parseStringList(body.generationPrompts ?? body.generation_prompts);
	}
	if (body.platforms !== undefined) {
		patch.platforms = parseAvatarPlatforms(body.platforms);
	}
	if (
		body.talkingStyle === "auto" ||
		body.talkingStyle === "photo" ||
		body.talkingStyle === "stylized"
	) {
		patch.talking_style = body.talkingStyle;
	}
	const interests = optionalNullableText(body.interests);
	if (interests !== undefined) patch.interests = interests;
	const bio = optionalNullableText(body.bio);
	if (bio !== undefined) patch.bio = bio;
	if (typeof body.modelUrl === "string" || body.modelUrl === null) {
		patch.model_url =
			typeof body.modelUrl === "string" && body.modelUrl.trim()
				? body.modelUrl.trim()
				: null;
	}

	const sampleUrls =
		body.voiceSampleUrls !== undefined || body.sampleUrls !== undefined
			? parseStringList(body.voiceSampleUrls ?? body.sampleUrls)
			: null;
	const requestedVoice = typeof body.voiceId === "string" ? body.voiceId.trim() : undefined;
	if (requestedVoice !== undefined || sampleUrls) {
		try {
			patch.voice_id = await resolveAvatarVoiceBinding(supabase, userId, {
				name: typeof body.name === "string" ? body.name : "Avatar voice",
				sampleUrls: sampleUrls ?? [],
				voiceId: requestedVoice ?? null,
			});
		} catch (e) {
			return Response.json(
				{ error: e instanceof Error ? e.message : "Failed to create voice clone", ...(e instanceof NotTrainableError ? { code: "not_trainable" } : {}) },
				{ status: e instanceof NotTrainableError ? e.status : 500 },
			);
		}
		if (sampleUrls) patch.voice_sample_urls = sampleUrls;
	} else {
		const { data: current } = await supabase
			.from("user_avatars")
			.select("voice_id")
			.eq("id", avatarId)
			.maybeSingle();
		if (!current?.voice_id) {
			try {
				const bound = await resolveAvatarVoiceBinding(supabase, userId, {
					name: typeof body.name === "string" ? body.name : "Avatar voice",
					sampleUrls: [],
				});
				if (bound) patch.voice_id = bound;
			} catch (e) {
				return Response.json(
					{ error: e instanceof Error ? e.message : "Failed to bind voice" },
					{ status: 500 },
				);
			}
		}
	}

	const { data, error } = await supabase
		.from("user_avatars")
		.update(patch)
		.eq("id", avatarId)
		.select("*")
		.single();
	if (error) return Response.json({ error: error.message }, { status: 500 });

	const mapped = mapAvatarRow(data as Record<string, unknown>);
	if (patch.source_images !== undefined) {
		void syncEntityVisionOnSave({
			supabase,
			userId,
			avatarIds: [avatarId],
		});
		// Look tagging starts from the dialog's button, not from a save (lib/media/auto-analysis.ts).
		if (autoMediaAnalysisOn()) void enqueueAvatarLooksInspect({
			supabase,
			userId,
			avatarId,
			limit: 1,
		});
	}
	return Response.json({
		ok: true,
		avatar: publicAvatar({ ...mapped, shared: false, role: "owner", clips: [] }),
	});
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ avatarId: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { avatarId } = await params;
	if (!avatarId) return Response.json({ error: "Invalid avatar id" }, { status: 400 });

	const supabase = getServiceSupabase();
	try {
		await assertAvatarAccess(supabase, avatarId, userId, "owner");
	} catch (e) {
		const err = e instanceof AvatarAccessError ? e : null;
		return Response.json({ error: err?.message ?? "Forbidden" }, { status: err?.status ?? 403 });
	}

	const { error } = await supabase.from("user_avatars").delete().eq("id", avatarId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}
