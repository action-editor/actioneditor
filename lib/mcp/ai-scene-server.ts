/**
 * Server path for editor_ai_scene generate/regenerate when a generation or
 * storyline already exists — no tab needed to POST /api/ai-content.
 */

import {
	expandAiContent,
	regenerateAiContentSegment,
	startAiContentGeneration,
} from "@/lib/ai-content/run";
import { parseSceneLines } from "@/lib/ai-content/storyboard";
import { listGenerationWithSegments } from "@/lib/ai-content/generations";
import { aiSceneQuality, type SceneQualityTier } from "./quality-defaults";
import { optFieldString, optString } from "./types";
import type { McpToolContext } from "./types";

/**
 * draft | standard | final, the tiers editor_animate_scene takes. The old
 * fast | full still arrive (stored recipes, older callers) and fold into
 * draft | standard; the worker runs final as 30 steps + CFG and the hop gets the
 * 2x upscale (see aiSceneQuality). Only fast | full used to pass here, so a
 * validator-snapped "draft" was silently dropped.
 */
function qualityOf(args: Record<string, unknown>): SceneQualityTier | undefined {
	return aiSceneQuality(args.quality);
}

function talkingStyleOf(
	args: Record<string, unknown>,
): "auto" | "photo" | "stylized" | undefined {
	return args.talkingStyle === "photo" ||
		args.talkingStyle === "stylized" ||
		args.talkingStyle === "auto"
		? args.talkingStyle
		: undefined;
}

async function generationIdFromArgs(
	ctx: McpToolContext,
	args: Record<string, unknown>,
): Promise<string | null> {
	const direct = optString(args, "generationId");
	if (direct) return direct;
	const storylineId = optString(args, "storylineId");
	if (!storylineId) return null;
	const { data } = await ctx.supabase
		.from("avatar_generations")
		.select("id")
		.eq("storyline_id", storylineId)
		.order("created_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	return typeof data?.id === "string" ? data.id : null;
}

export async function tryServerAiSceneGenerate(
	args: Record<string, unknown>,
	ctx: McpToolContext,
): Promise<unknown | null> {
	const op = typeof args.op === "string" ? args.op : "";
	if (op !== "generate" && op !== "regenerate") return null;
	const generationId = await generationIdFromArgs(ctx, args);
	const storylineId = optString(args, "storylineId");
	if (!generationId && !storylineId) return null;

	const motionPrompt =
		optString(args, "motionPrompt") ?? optString(args, "prompt") ?? "";
	const script = optFieldString(args, "script");
	const sortOrder =
		typeof args.sortOrder === "number" && Number.isInteger(args.sortOrder)
			? args.sortOrder
			: typeof args.hopIndex === "number" && Number.isInteger(args.hopIndex)
				? args.hopIndex
				: undefined;

	if (!generationId) {
		return startAiContentGeneration({
			userId: ctx.userId,
			avatars: Array.isArray(args.avatars) ? (args.avatars as never) : [],
			objects: Array.isArray(args.objects) ? (args.objects as never) : [],
			layout:
				args.layout === "alternate" || args.layout === "shared_scene"
					? args.layout
					: undefined,
			motionPrompt,
			script,
			voiceId: optString(args, "voiceId"),
			startFrameUrl: optFieldString(args, "startFrameUrl"),
			endFrameUrl: optFieldString(args, "endFrameUrl"),
			durationSec:
				typeof args.durationSec === "number" ? args.durationSec : undefined,
			lines: parseSceneLines(args.lines, script),
			speakerAvatarId: optString(args, "speakerAvatarId"),
			storylineId,
			storylineSceneId: optString(args, "storylineSceneId") ?? null,
			videoUrl: optString(args, "videoUrl"),
			talkingStyle: talkingStyleOf(args),
			quality: qualityOf(args),
		});
	}

	if (op === "regenerate") {
		const pack = await listGenerationWithSegments(ctx.supabase, generationId);
		const order = sortOrder ?? 0;
		if (!pack?.segments.some((s: { sort_order?: number }) => s.sort_order === order)) {
			return expandAiContent({
				userId: ctx.userId,
				generationId,
				motionPrompt,
				script,
				sortOrder: order,
				startFrameUrl: optFieldString(args, "startFrameUrl"),
				endFrameUrl: optFieldString(args, "endFrameUrl"),
				durationSec:
					typeof args.durationSec === "number" ? args.durationSec : undefined,
				voiceId: optString(args, "voiceId"),
				lines: parseSceneLines(args.lines, script),
				speakerAvatarId: optString(args, "speakerAvatarId"),
				avatars: Array.isArray(args.avatars) ? (args.avatars as never) : undefined,
				storylineSceneId: optString(args, "storylineSceneId") ?? null,
				videoUrl: optString(args, "videoUrl"),
				reuseMotion: args.reuseMotion === true,
				talkingStyle: talkingStyleOf(args),
				quality: qualityOf(args),
			});
		}
		return regenerateAiContentSegment({
			userId: ctx.userId,
			generationId,
			sortOrder: order,
			motionPrompt: motionPrompt || undefined,
			script,
			startFrameUrl: optFieldString(args, "startFrameUrl"),
			endFrameUrl: optFieldString(args, "endFrameUrl"),
			durationSec:
				typeof args.durationSec === "number" ? args.durationSec : undefined,
			voiceId: optString(args, "voiceId"),
			lines: parseSceneLines(args.lines, script),
			speakerAvatarId: optString(args, "speakerAvatarId"),
			avatars: Array.isArray(args.avatars) ? (args.avatars as never) : undefined,
			storylineSceneId: optString(args, "storylineSceneId") ?? null,
			videoUrl: optString(args, "videoUrl"),
			reuseMotion: args.reuseMotion === true,
			talkingStyle: talkingStyleOf(args),
			quality: qualityOf(args),
		});
	}

	return expandAiContent({
		userId: ctx.userId,
		generationId,
		motionPrompt,
		script,
		sortOrder,
		startFrameUrl: optFieldString(args, "startFrameUrl"),
		endFrameUrl: optFieldString(args, "endFrameUrl"),
		durationSec:
			typeof args.durationSec === "number" ? args.durationSec : undefined,
		voiceId: optString(args, "voiceId"),
		lines: parseSceneLines(args.lines, script),
		speakerAvatarId: optString(args, "speakerAvatarId"),
		avatars: Array.isArray(args.avatars) ? (args.avatars as never) : undefined,
		storylineSceneId: optString(args, "storylineSceneId") ?? null,
		videoUrl: optString(args, "videoUrl"),
		reuseMotion: args.reuseMotion === true,
		talkingStyle: talkingStyleOf(args),
		quality: qualityOf(args),
	});
}
