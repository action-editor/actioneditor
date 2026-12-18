import type { AppRequest } from "@/src/web/http";
import { communityErrorResponse, NO_STORE } from "@/lib/community/http";
import { communityViewerForRequest, reportPost } from "@/lib/community/store";

/** POST /api/community/posts/<id>/report { reason? } — tells the site's owners about a post. */
export async function POST(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await communityViewerForRequest(request);
	if (!viewer.userId) return Response.json({ error: "signIn", refusal: "signIn" }, { status: 401, headers: NO_STORE });
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	try {
		return (await reportPost(viewer, (await params).id, { reason: body?.reason }))
			? Response.json({ ok: true }, { headers: NO_STORE })
			: Response.json({ error: "Post not found." }, { status: 404, headers: NO_STORE });
	} catch (e) {
		return communityErrorResponse(e);
	}
}
