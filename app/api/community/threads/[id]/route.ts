import type { AppRequest } from "@/src/web/http";
import { communityErrorResponse, NO_STORE } from "@/lib/community/http";
import { communityViewerForRequest, deleteThread, getThread, replyToThread } from "@/lib/community/store";

/**
 * GET /api/community/threads/<id> — one thread and its posts. On a board the
 * viewer may not read: 403 with the board alone, so the page can show its
 * sales page without giving away the thread's title.
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	try {
		const got = await getThread(viewer, (await params).id);
		if (!got.found) return Response.json({ error: "Thread not found." }, { status: 404, headers: NO_STORE });
		if (!got.open) {
			return Response.json({ locked: true, board: got.board, signedIn: viewer.userId !== null }, { status: 403, headers: NO_STORE });
		}
		return Response.json(
			{ thread: got.thread, board: got.board, posts: got.posts, refusal: got.refusal, signedIn: viewer.userId !== null, owner: viewer.owner },
			{ headers: NO_STORE },
		);
	} catch (e) {
		return communityErrorResponse(e);
	}
}

/** POST /api/community/threads/<id> { body } — replies → { id, status } (pending: waits for approval). */
export async function POST(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	try {
		const made = await replyToThread(viewer, (await params).id, { body: body?.body }, request);
		if (!made) return Response.json({ error: "Thread not found." }, { status: 404, headers: NO_STORE });
		return Response.json(made, { headers: NO_STORE });
	} catch (e) {
		return communityErrorResponse(e);
	}
}

/** DELETE /api/community/threads/<id> — deletes the thread and its posts: the site's owners any thread, a member their own. */
export async function DELETE(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	try {
		return (await deleteThread(viewer, (await params).id))
			? Response.json({ ok: true }, { headers: NO_STORE })
			: Response.json({ error: "Thread not found." }, { status: 404, headers: NO_STORE });
	} catch (e) {
		return communityErrorResponse(e);
	}
}
