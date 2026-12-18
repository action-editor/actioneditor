import type { AppRequest } from "@/src/web/http";
import { setLessonFinished, trainingViewerForRequest } from "@/lib/training/store";

/**
 * POST /api/training/progress { lessonId, finished } — marks a lesson
 * finished or not for the signed-in account. A guest's progress stays in
 * their browser (401 here).
 */
export async function POST(request: AppRequest) {
	const viewer = await trainingViewerForRequest(request);
	if (!viewer.userId) return Response.json({ error: "Sign in to keep your progress." }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { lessonId?: unknown; finished?: unknown } | null;
	if (!body || typeof body.lessonId !== "string" || typeof body.finished !== "boolean") {
		return Response.json({ error: "Send lessonId and finished." }, { status: 400 });
	}
	const ok = await setLessonFinished(viewer, body.lessonId, body.finished);
	return ok ? Response.json({ ok: true }) : Response.json({ error: "Lesson not found." }, { status: 404 });
}
