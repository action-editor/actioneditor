import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { StorylineAccessError } from "@/lib/storyline/access";
import { getHydratedStoryline, recordStorylineOutput } from "@/lib/storyline";
import { parseClipUrls } from "@/lib/storyline/draft";

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		const pack = await getHydratedStoryline(getServiceSupabase(), id, userId);
		return Response.json({ outputs: pack.outputs });
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
			{ status: err?.status ?? 400 },
		);
	}
}

export async function POST(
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
	const kind =
		body.kind === "timeline_export" || body.kind === "template" || body.kind === "joined"
			? body.kind
			: "joined";
	try {
		const output = await recordStorylineOutput(getServiceSupabase(), {
			userId,
			storylineId: id,
			kind,
			url: typeof body.url === "string" ? body.url : null,
			templateId: typeof body.templateId === "string" ? body.templateId : null,
			clipId: typeof body.clipId === "string" ? body.clipId : null,
			clipUrls: parseClipUrls(body.clipUrls),
			generationId: typeof body.generationId === "string" ? body.generationId : null,
		});
		return Response.json({ output });
	} catch (e) {
		const err = e instanceof StorylineAccessError ? e : null;
		return Response.json(
			{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
			{ status: err?.status ?? 400 },
		);
	}
}
