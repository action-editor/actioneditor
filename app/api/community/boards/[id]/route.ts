import type { AppRequest } from "@/src/web/http";
import { communityErrorResponse, NO_STORE } from "@/lib/community/http";
import { communityViewerForRequest, createThread, listThreads } from "@/lib/community/store";
import { parseThreadSort } from "@/lib/community/types";

/**
 * GET /api/community/boards/<id>?sort=activity|new&q= — a board's threads,
 * pinned first. On a board the viewer may not read the list is empty and
 * `board.open` is false. `refusal` says why the viewer may not start a thread
 * (null: they may).
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	const url = new URL(request.url);
	try {
		const got = await listThreads(viewer, (await params).id, parseThreadSort(url.searchParams.get("sort")), url.searchParams.get("q") ?? "");
		if (!got.found) return Response.json({ error: "Board not found." }, { status: 404, headers: NO_STORE });
		return Response.json(
			{ board: got.board, threads: got.threads, refusal: got.refusal, signedIn: viewer.userId !== null },
			{ headers: NO_STORE },
		);
	} catch (e) {
		return communityErrorResponse(e);
	}
}

/** POST /api/community/boards/<id> { title, body } — starts a thread → { id, status } (pending: waits for approval). */
export async function POST(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	try {
		const made = await createThread(viewer, (await params).id, { title: body?.title, body: body?.body });
		if (!made) return Response.json({ error: "Board not found." }, { status: 404, headers: NO_STORE });
		return Response.json(made, { headers: NO_STORE });
	} catch (e) {
		return communityErrorResponse(e);
	}
}
