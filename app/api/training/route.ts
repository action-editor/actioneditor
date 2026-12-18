import type { AppRequest } from "@/src/web/http";
import { listCourses, trainingViewerForRequest } from "@/lib/training/store";

/**
 * GET /api/training — this site's courses the viewer may see, in order, each
 * with its lessons (title, kind, free or locked, open now, finished). Guests
 * get the published ones; the site's owners every one.
 */
export async function GET(request: AppRequest) {
	const viewer = await trainingViewerForRequest(request);
	try {
		const courses = await listCourses(viewer);
		return Response.json(
			{ courses, signedIn: viewer.userId !== null, owner: viewer.owner },
			{ headers: { "Cache-Control": "private, no-store" } },
		);
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Training could not be read." }, { status: 500 });
	}
}
