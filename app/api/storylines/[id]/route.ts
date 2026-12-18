import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { StorylineAccessError } from "@/lib/storyline/access";
import {
	deleteStoryline,
	forkStoryline,
	getHydratedStoryline,
	updateStorylineMeta,
} from "@/lib/storyline";
import { parseSelectedMap, parseStorylineLayout } from "@/lib/storyline/draft";

function fail(e: unknown) {
	const err = e instanceof StorylineAccessError ? e : null;
	return Response.json(
		{ error: err?.message ?? (e instanceof Error ? e.message : "Failed") },
		{ status: err?.status ?? 400 },
	);
}

export async function GET(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		return Response.json(await getHydratedStoryline(getServiceSupabase(), id, userId));
	} catch (e) {
		return fail(e);
	}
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
		if (body.op === "fork") {
			return Response.json(
				await forkStoryline(getServiceSupabase(), {
					userId,
					storylineId: id,
					pipelineId: typeof body.pipelineId === "string" ? body.pipelineId : null,
				}),
			);
		}
		return Response.json(
			await updateStorylineMeta(getServiceSupabase(), {
				userId,
				storylineId: id,
				name: typeof body.name === "string" ? body.name : undefined,
				layout: body.layout === "alternate" || body.layout === "shared_scene"
					? parseStorylineLayout(body.layout)
					: undefined,
				selectedAvatars:
					body.selectedAvatars !== undefined
						? parseSelectedMap(body.selectedAvatars)
						: undefined,
				selectedObjects:
					body.selectedObjects !== undefined
						? parseSelectedMap(body.selectedObjects)
						: undefined,
			}),
		);
	} catch (e) {
		return fail(e);
	}
}

export async function DELETE(
	_request: AppRequest,
	{ params }: { params: Promise<{ id: string }> },
) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	try {
		return Response.json(await deleteStoryline(getServiceSupabase(), { userId, storylineId: id }));
	} catch (e) {
		return fail(e);
	}
}
