import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { parseSceneQuality, parseSceneSeed } from "@/lib/ai-content/chain";
import {
	assembleAiContent,
	deleteAiContentScene,
	expandAiContent,
	finishTabScene,
	regenerateAiContentSegment,
	reorderAiContentScenes,
	setGenerationMode,
} from "@/lib/ai-content/run";
import { parseSceneLines } from "@/lib/ai-content/storyboard";
import { listGenerationWithSegments } from "@/lib/ai-content/generations";
import { assertStorylineAccess } from "@/lib/storyline/access";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const supabase = getServiceSupabase();
	const pack = await listGenerationWithSegments(supabase, id);
	if (!pack) return Response.json({ error: "Not found" }, { status: 404 });
	if (pack.generation.user_id !== userId) {
		const sl = pack.generation.storyline_id as string | null;
		if (!sl) return Response.json({ error: "Not found" }, { status: 404 });
		try {
			await assertStorylineAccess(supabase, sl, userId, "user");
		} catch {
			return Response.json({ error: "Not found" }, { status: 404 });
		}
	}
	return Response.json(pack);
}

export async function PATCH(
	request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	try {
		if (body.op === "expand") {
			return Response.json(
				await expandAiContent({
					userId,
					generationId: id,
					motionPrompt: typeof body.motionPrompt === "string" ? body.motionPrompt : "",
					script: typeof body.script === "string" ? body.script : undefined,
					startFrameUrl:
						typeof body.startFrameUrl === "string" ? body.startFrameUrl : undefined,
					endFrameUrl:
						typeof body.endFrameUrl === "string" ? body.endFrameUrl : undefined,
					durationSec:
						typeof body.durationSec === "number" ? body.durationSec : undefined,
					speechStartSec:
						typeof body.speechStartSec === "number"
							? body.speechStartSec
							: undefined,
					voiceId: typeof body.voiceId === "string" ? body.voiceId : undefined,
					lines: parseSceneLines(body.lines, typeof body.script === "string" ? body.script : undefined),
					speakerAvatarId:
						typeof body.speakerAvatarId === "string" ? body.speakerAvatarId : undefined,
					avatars: Array.isArray(body.avatars) ? (body.avatars as never) : undefined,
					sortOrder:
						typeof body.sortOrder === "number" && Number.isInteger(body.sortOrder)
							? body.sortOrder
							: undefined,
					storylineSceneId:
						typeof body.storylineSceneId === "string" ? body.storylineSceneId : null,
					videoUrl: typeof body.videoUrl === "string" ? body.videoUrl : undefined,
					reuseMotion: body.reuseMotion === true,
					quality: parseSceneQuality(body.quality),
					seed: parseSceneSeed(body.seed),
					landsOnClip: body.landsOnClip === true,
					inTab: body.runIn === "tab",
				}),
			);
		}
		if (body.op === "regenerate") {
			const script =
				typeof body.script === "string" ? body.script : undefined;
			return Response.json(
				await regenerateAiContentSegment({
					userId,
					generationId: id,
					sortOrder: Number(body.sortOrder),
					motionPrompt: typeof body.motionPrompt === "string" ? body.motionPrompt : undefined,
					...(script !== undefined ? { script } : {}),
					startFrameUrl:
						typeof body.startFrameUrl === "string" ? body.startFrameUrl : undefined,
					startImageUrl:
						typeof body.startImageUrl === "string" ? body.startImageUrl : undefined,
					endFrameUrl:
						typeof body.endFrameUrl === "string" ? body.endFrameUrl : undefined,
					durationSec:
						typeof body.durationSec === "number" ? body.durationSec : undefined,
					speechStartSec:
						typeof body.speechStartSec === "number"
							? body.speechStartSec
							: undefined,
					voiceId: typeof body.voiceId === "string" ? body.voiceId : undefined,
					...(Array.isArray(body.lines) || script !== undefined
						? {
								lines: parseSceneLines(body.lines, script),
							}
						: {}),
					speakerAvatarId:
						typeof body.speakerAvatarId === "string" ? body.speakerAvatarId : undefined,
					avatars: Array.isArray(body.avatars) ? (body.avatars as never) : undefined,
					storylineSceneId:
						typeof body.storylineSceneId === "string" ? body.storylineSceneId : null,
					videoUrl: typeof body.videoUrl === "string" ? body.videoUrl : undefined,
					reuseMotion: body.reuseMotion === true,
					quality: parseSceneQuality(body.quality),
					seed: parseSceneSeed(body.seed),
					landsOnClip: body.landsOnClip === true,
					inTab: body.runIn === "tab",
				}),
			);
		}
		if (body.op === "finish") {
			// A scene the person's page ran on their own compute (Run on): its clip, or that it failed.
			return Response.json(
				await finishTabScene({
					userId,
					generationId: id,
					segmentId: typeof body.segmentId === "string" ? body.segmentId : "",
					outputUrl: typeof body.outputUrl === "string" ? body.outputUrl : null,
					lastFrameUrl: typeof body.lastFrameUrl === "string" ? body.lastFrameUrl : null,
					failed: body.failed === true,
				}),
			);
		}
		if (body.op === "delete") {
			return Response.json(
				await deleteAiContentScene({
					userId,
					generationId: id,
					sortOrder: Number(body.sortOrder),
				}),
			);
		}
		if (body.op === "reorder") {
			const order = Array.isArray(body.order)
				? body.order.map((n) => Number(n)).filter((n) => Number.isInteger(n))
				: [];
			return Response.json(
				await reorderAiContentScenes({ userId, generationId: id, order }),
			);
		}
		if (body.op === "assemble") {
			return Response.json(await assembleAiContent({ userId, generationId: id }));
		}
		if (body.op === "mode") {
			const treatAs = body.treatAs === "joined" ? "joined" : "individual";
			return Response.json(await setGenerationMode({ userId, generationId: id, treatAs }));
		}
		return Response.json({ error: "Unknown op" }, { status: 400 });
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Update failed" },
			{ status: 400 },
		);
	}
}
