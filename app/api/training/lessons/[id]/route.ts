import type { AppRequest } from "@/src/web/http";
import { getLesson, trainingViewerForRequest } from "@/lib/training/store";

/**
 * GET /api/training/lessons/<id> — one lesson. When the viewer may open it:
 * all of it (a file video plays through /api/training/media/<id>). When it
 * is locked for them: 403 with its title and summary, so the page can say
 * what it is.
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	const viewer = await trainingViewerForRequest(request);
	const got = await getLesson(viewer, (await params).id);
	const headers = { "Cache-Control": "private, no-store" };
	if (!got.found) return Response.json({ error: "Lesson not found." }, { status: 404, headers });
	if (!got.open) return Response.json({ locked: true, lesson: got.lesson, course: got.course, signedIn: viewer.userId !== null }, { status: 403, headers });
	return Response.json({ lesson: got.lesson, course: got.course, finished: got.finished, signedIn: viewer.userId !== null }, { headers });
}
