import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { postPipelineQueueItem, PipelinePostError } from "@/lib/pipeline/post";

/**
 * Pipeline Queue Post API
 *
 * POST /api/pipeline-queue/post
 * Body: { id: string }
 *
 * Triggers immediate posting of a pipeline_queue item via GHL social posting API.
 * The item must be in 'approved' or 'scheduled' status. The posting logic lives
 * in lib/pipeline/post.ts so it can be shared with the MCP queue.post_now tool.
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const id = body.id as string;
	if (!id) {
		return Response.json({ error: "id required" }, { status: 400 });
	}

	try {
		const result = await postPipelineQueueItem(userId, id);
		return Response.json(result);
	} catch (err) {
		if (err instanceof PipelinePostError) {
			return Response.json({ error: err.message }, { status: err.status });
		}
		const msg = err instanceof Error ? err.message : "Unknown error";
		return Response.json({ error: msg }, { status: 500 });
	}
}
