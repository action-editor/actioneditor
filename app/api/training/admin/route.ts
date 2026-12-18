import type { AppRequest } from "@/src/web/http";
import {
	adminTraining,
	confirmLessonVideo,
	createCourse,
	createLesson,
	deleteCourse,
	deleteLesson,
	lessonVideoUpload,
	reorder,
	TrainingInputError,
	updateCourse,
	updateLesson,
	videoConnections,
} from "@/lib/training/admin";
import { CoursePackError, exportCoursePack, importCoursePack, PACK_MAX_BYTES } from "@/lib/training/pack";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { siteSettings } from "@/lib/site/settings";
import { StorageConnectError } from "@/lib/storage/providers/connect";

/**
 * The site owner's training editor (/admin → Training).
 *
 * GET — { courses, lessons, connections }: everything, unpublished included,
 *   and the owner's storage connections a lesson video can be uploaded to.
 * POST { action, … } — one change:
 *   createCourse { title, summary? } → { id }
 *   updateCourse { id, title?, summary?, color?, published? }
 *   deleteCourse { id }
 *   createLesson { course_id, title?, kind? } → { id } (first lesson free, the rest locked)
 *   updateLesson { id, title?, summary?, body?, kind?, access?, published?, tour_steps?, video_url? }
 *   deleteLesson { id }
 *   reorderCourses { ids } / reorderLessons { ids }
 *   videoUpload { id, connection_id, provider, bucket?, folder?, name, content_type } → { upload, video }
 *   confirmVideo { id, video }
 *   exportPack { id } or { ids } → { pack }: the course(s) as a content pack (lib/training/pack.ts)
 *   importPack { pack } → { pack, courses, lessons }: its courses added as drafts (2 MB, 50 courses, 500 lessons)
 */
export async function GET(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const [data, connections] = await Promise.all([adminTraining(), videoConnections(owner.userId)]);
	return Response.json({ ...data, connections }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	// A pack is the largest thing sent here (2 MB, a little more once wrapped and escaped).
	if (Number(request.headers.get("content-length") ?? 0) > PACK_MAX_BYTES + 64 * 1024) {
		return Response.json({ error: "That is too large." }, { status: 413 });
	}
	const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
	if (!body || typeof body.action !== "string") return Response.json({ error: "Send an action." }, { status: 400 });
	const id = typeof body.id === "string" ? body.id : "";
	const found = (ok: boolean) => (ok ? Response.json({ ok: true }) : Response.json({ error: "Not found." }, { status: 404 }));
	try {
		switch (body.action) {
			case "createCourse":
				return Response.json({ id: await createCourse(owner.userId, body) });
			case "updateCourse":
				return found(await updateCourse(id, body));
			case "deleteCourse":
				return found(await deleteCourse(id));
			case "createLesson":
				return Response.json({ id: await createLesson(body) });
			case "updateLesson":
				return found(await updateLesson(id, body));
			case "deleteLesson":
				return found(await deleteLesson(id));
			case "reorderCourses":
				await reorder("training_courses", body.ids);
				return Response.json({ ok: true });
			case "reorderLessons":
				await reorder("training_lessons", body.ids);
				return Response.json({ ok: true });
			case "videoUpload":
				return Response.json(await lessonVideoUpload(owner.userId, id, body));
			case "confirmVideo":
				return (await confirmLessonVideo(owner.userId, id, body.video))
					? Response.json({ ok: true })
					: Response.json({ error: "The uploaded file was not found in your storage." }, { status: 409 });
			case "exportPack": {
				const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === "string") : [id];
				return Response.json({ pack: await exportCoursePack(ids, { author: siteSettings().name ?? "" }) }, { headers: { "Cache-Control": "private, no-store" } });
			}
			case "importPack":
				return Response.json(await importCoursePack(body.pack, { ownerId: owner.userId }));
			default:
				return Response.json({ error: "Unknown action." }, { status: 400 });
		}
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		const input = e instanceof TrainingInputError || e instanceof StorageConnectError || e instanceof CoursePackError;
		return Response.json({ error: message }, { status: input ? 400 : 500 });
	}
}
