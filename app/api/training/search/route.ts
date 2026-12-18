import type { AppRequest } from "@/src/web/http";
import { searchLessons, trainingViewerForRequest } from "@/lib/training/store";

/** GET /api/training/search?q=<words>[&course=<id>] — lessons whose title, summary or text start with every word. */
export async function GET(request: AppRequest) {
	const q = (request.nextUrl.searchParams.get("q") ?? "").slice(0, 200);
	const course = request.nextUrl.searchParams.get("course");
	const viewer = await trainingViewerForRequest(request);
	try {
		const hits = await searchLessons(viewer, q, course && /^[0-9a-f-]{36}$/i.test(course) ? course : null);
		return Response.json({ hits }, { headers: { "Cache-Control": "private, no-store" } });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Search failed." }, { status: 500 });
	}
}
