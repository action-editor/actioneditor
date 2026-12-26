import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { parseSceneQuality, parseSceneSeed } from "@/lib/ai-content/chain";
import { startAiContentGeneration } from "@/lib/ai-content/run";
import { parseSceneLines } from "@/lib/ai-content/storyboard";
import { featureGateForRequest, withTrialNote } from "@/lib/plan/entitlements-read";

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	// "Run on" the person's own compute: their page runs the scene, so no plan or credit is asked.
	const inTab = body.runIn === "tab";
	if (!inTab) {
		const upgrade = await featureGateForRequest(request, userId, "comfy", "ai-content/generate", {
			trial: "comfy_generation",
		});
		if (upgrade) return upgrade;
	}

	try {
		const result = await startAiContentGeneration({
			userId,
			pipelineId: typeof body.pipelineId === "string" ? body.pipelineId : null,
			avatars: Array.isArray(body.avatars) ? (body.avatars as never) : [],
			objects: Array.isArray(body.objects) ? (body.objects as never) : [],
			layout: body.layout === "alternate" || body.layout === "shared_scene" ? body.layout : undefined,
			motionPrompt: typeof body.motionPrompt === "string" ? body.motionPrompt : "",
			script: typeof body.script === "string" ? body.script : undefined,
			voiceId: typeof body.voiceId === "string" ? body.voiceId : undefined,
			startImageUrl: typeof body.startImageUrl === "string" ? body.startImageUrl : undefined,
			startFrameUrl: typeof body.startFrameUrl === "string" ? body.startFrameUrl : undefined,
			endFrameUrl: typeof body.endFrameUrl === "string" ? body.endFrameUrl : undefined,
			durationSec: typeof body.durationSec === "number" ? body.durationSec : undefined,
			speechStartSec:
				typeof body.speechStartSec === "number" ? body.speechStartSec : undefined,
			lines: parseSceneLines(body.lines, typeof body.script === "string" ? body.script : undefined),
			speakerAvatarId:
				typeof body.speakerAvatarId === "string" ? body.speakerAvatarId : undefined,
			storylineId: typeof body.storylineId === "string" ? body.storylineId : null,
			storylineSceneId:
				typeof body.storylineSceneId === "string" ? body.storylineSceneId : null,
			videoUrl: typeof body.videoUrl === "string" ? body.videoUrl : undefined,
			quality: parseSceneQuality(body.quality),
			seed: parseSceneSeed(body.seed),
			landsOnClip: body.landsOnClip === true,
			inTab,
		});
		return withTrialNote(request, Response.json(result));
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Generate failed" },
			{ status: 400 },
		);
	}
}
