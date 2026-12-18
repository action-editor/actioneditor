import type { AppRequest } from "@/src/web/http";
import { communityErrorResponse, NO_STORE } from "@/lib/community/http";
import { communityViewerForRequest, listBoards } from "@/lib/community/store";

/**
 * GET /api/community — this site's boards the viewer may see, in order, each
 * saying whether the viewer may read it now. Guests get the published ones; the site's owners every one.
 */
export async function GET(request: AppRequest) {
	const viewer = await communityViewerForRequest(request);
	try {
		const boards = await listBoards(viewer);
		return Response.json({ boards, signedIn: viewer.userId !== null, owner: viewer.owner }, { headers: NO_STORE });
	} catch (e) {
		return communityErrorResponse(e);
	}
}
