import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { StorylineAccessError } from "@/lib/storyline/access";
import { publicStoryline } from "@/lib/storyline/access";
import { createStoryline, listStorylinesForUser } from "@/lib/storyline";
import { parseSelectedMap, parseStorylineLayout } from "@/lib/storyline/draft";
import { parseSceneLines, emptyLine } from "@/lib/ai-content/storyboard";
import { clampClipDuration } from "@/lib/speech/placement";

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		const { storylines, pinnedStorylineId } = await listStorylinesForUser(
			getServiceSupabase(),
			{
				userId,
				pipelineId: request.nextUrl.searchParams.get("pipelineId"),
			},
		);
		return Response.json({
			storylines: storylines.map(publicStoryline),
			pinnedStorylineId,
		});
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
			{ status: err?.status ?? 400 },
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
	try {
		const rawScenes = Array.isArray(body.scenes) ? body.scenes : [];
		const scenes = rawScenes.map((row, i) => {
			const o = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
			const lines = parseSceneLines(o.lines, typeof o.script === "string" ? o.script : undefined);
			return {
				sortOrder: typeof o.sortOrder === "number" ? o.sortOrder : i,
				motionPrompt: typeof o.motionPrompt === "string" ? o.motionPrompt : "",
				durationSec: clampClipDuration(
					typeof o.durationSec === "number" ? o.durationSec : undefined,
				),
				lines: lines.length ? lines : [emptyLine()],
				startFrameUrl: typeof o.startFrameUrl === "string" ? o.startFrameUrl : null,
				endFrameUrl: typeof o.endFrameUrl === "string" ? o.endFrameUrl : null,
			};
		});
		const created = await createStoryline(getServiceSupabase(), {
			userId,
			name: typeof body.name === "string" ? body.name : undefined,
			layout: parseStorylineLayout(body.layout),
			selectedAvatars: parseSelectedMap(body.selectedAvatars),
			selectedObjects: parseSelectedMap(body.selectedObjects),
			scenes: scenes.length ? scenes : undefined,
			pipelineId: typeof body.pipelineId === "string" ? body.pipelineId : null,
		});
		return Response.json(created);
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
			{ status: err?.status ?? 400 },
		);
	}
}
