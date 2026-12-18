import type { AppRequest } from "@/src/web/http";
import { communityErrorResponse, NO_STORE } from "@/lib/community/http";
import { communityViewerForRequest, deletePost, editPost } from "@/lib/community/store";

/** PATCH /api/community/posts/<id> { body } — changes the text of one's own post. */
export async function PATCH(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	try {
		return (await editPost(viewer, (await params).id, { body: body?.body }))
			? Response.json({ ok: true }, { headers: NO_STORE })
			: Response.json({ error: "Post not found." }, { status: 404, headers: NO_STORE });
	} catch (e) {
		return communityErrorResponse(e);
	}
}

/** DELETE /api/community/posts/<id> — deletes one's own post (a thread's first post deletes the thread). */
export async function DELETE(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	try {
		return (await deletePost(viewer, (await params).id))
			? Response.json({ ok: true }, { headers: NO_STORE })
			: Response.json({ error: "Post not found." }, { status: 404, headers: NO_STORE });
	} catch (e) {
		return communityErrorResponse(e);
	}
}
