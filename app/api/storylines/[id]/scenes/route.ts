import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { StorylineAccessError } from "@/lib/storyline/access";
import { replaceStorylineScenes } from "@/lib/storyline";
import { emptyLine, parseSceneLines } from "@/lib/ai-content/storyboard";
import { clampClipDuration } from "@/lib/speech/placement";

export async function PUT(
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
	const raw = Array.isArray(body.scenes) ? body.scenes : [];
	const scenes = raw.map((row, i) => {
		const o = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
		const lines = parseSceneLines(
			o.lines,
			typeof o.script === "string" ? o.script : undefined,
		);
		return {
			id: typeof o.id === "string" ? o.id : undefined,
			sortOrder: typeof o.sortOrder === "number" ? o.sortOrder : i,
			motionPrompt: typeof o.motionPrompt === "string" ? o.motionPrompt : "",
			durationSec: clampClipDuration(
				typeof o.durationSec === "number" ? o.durationSec : undefined,
			),
			lines: lines.length ? lines : [emptyLine()],
			startFrameUrl: typeof o.startFrameUrl === "string" ? o.startFrameUrl : null,
			endFrameUrl: typeof o.endFrameUrl === "string" ? o.endFrameUrl : null,
			currentSegmentId:
				typeof o.currentSegmentId === "string" ? o.currentSegmentId : null,
		};
	});
	try {
		return Response.json(
			await replaceStorylineScenes(getServiceSupabase(), {
				userId,
				storylineId: id,
				scenes,
			}),
		);
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
			{ status: err?.status ?? 400 },
		);
	}
}
