/**
 * Training on this site: its
 * courses, lessons and each account's finished lessons, read and written with
 * the service role. Server
 * only. The rules are lib/training/types.ts; the routes are /api/training/*.
 */

import type { AppRequest } from "@/src/web/http";
import { isInstallOwner } from "@/lib/auth/admin";
import { learnCallerForRequest } from "@/lib/learn/viewer";
import type { ShareRead } from "@/lib/storage/providers/types";
import { connectionWriter } from "@/lib/storage/output-destination";
import { accessForUser } from "@/lib/access/store";
import { ALL_ACCESS, NO_ACCESS } from "@/lib/access/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	canListLesson,
	canOpenLesson,
	type CourseRow,
	type CourseWithLessons,
	type LessonListItem,
	type LessonRow,
	type OpenLesson,
	parseLessonVideo,
	publicLessonVideo,
	parseTourSteps,
	tableMissing,
	type TrainingViewer,
	trainingSearchQuery,
} from "./types";

const COURSE_COLS = "id, title, summary, color, position, published";
const LESSON_LIST_COLS = "id, course_id, title, summary, kind, access, position, published";
const LESSON_COLS = `${LESSON_LIST_COLS}, body, video, tour_steps`;

/** Who is asking: signed out, an account, or one of the site's owners. Never fails. */
export async function trainingViewerForRequest(request: AppRequest): Promise<TrainingViewer> {
	const caller = await learnCallerForRequest(request);
	if (!caller) return { userId: null, owner: false, access: NO_ACCESS };
	// Through a linked site the account reads what it holds, never as an owner.
	let owner = false;
	if (caller.via === "session") {
		const { data } = await getServiceSupabase().from("users").select("email").eq("id", caller.userId).maybeSingle();
		owner = isInstallOwner(data as { email?: string | null } | null);
	}
	return { userId: caller.userId, owner, access: owner ? ALL_ACCESS : await accessForUser(caller.userId) };
}

function toCourse(r: Record<string, unknown>): CourseRow {
	return {
		id: String(r.id),
		title: String(r.title ?? ""),
		summary: String(r.summary ?? ""),
		color: typeof r.color === "string" ? r.color : null,
		position: Number(r.position ?? 0),
		published: r.published === true,
	};
}

function toLesson(r: Record<string, unknown>): LessonRow {
	return {
		id: String(r.id),
		course_id: String(r.course_id),
		title: String(r.title ?? ""),
		summary: String(r.summary ?? ""),
		kind: r.kind === "video" || r.kind === "tour" ? r.kind : "article",
		body: typeof r.body === "string" ? r.body : "",
		video: parseLessonVideo(r.video),
		tour_steps: r.tour_steps == null ? null : parseTourSteps(r.tour_steps),
		access: r.access === "free" ? "free" : "locked",
		position: Number(r.position ?? 0),
		published: r.published === true,
	};
}

async function finishedSet(userId: string | null, lessonIds: string[]): Promise<Set<string>> {
	if (!userId || !lessonIds.length) return new Set();
	const { data } = await getServiceSupabase()
		.from("training_progress")
		.select("lesson_id")
		.eq("user_id", userId)
		.in("lesson_id", lessonIds);
	return new Set((data ?? []).map((r) => String((r as { lesson_id: string }).lesson_id)));
}

/** Every course the viewer may see, in order, with its lessons (no bodies). */
export async function listCourses(viewer: TrainingViewer): Promise<CourseWithLessons[]> {
	const db = getServiceSupabase();
	let q = db.from("training_courses").select(COURSE_COLS).order("position").order("created_at");
	if (!viewer.owner) q = q.eq("published", true);
	const { data: courseRows, error } = await q;
	// A site whose database is not updated yet (/admin → Database) has no
	// training tables: it has no courses, and the rail shows Tours alone.
	if (error && tableMissing(error)) return [];
	if (error) throw new Error(error.message);
	const courses = (courseRows ?? []).map((r) => toCourse(r as Record<string, unknown>));
	if (!courses.length) return [];
	const { data: lessonRows, error: lErr } = await db
		.from("training_lessons")
		.select(LESSON_LIST_COLS)
		.in(
			"course_id",
			courses.map((c) => c.id),
		)
		.order("position")
		.order("created_at");
	if (lErr) throw new Error(lErr.message);
	const lessons = (lessonRows ?? []).map((r) => toLesson({ ...(r as Record<string, unknown>), body: "" }));
	const finished = await finishedSet(
		viewer.userId,
		lessons.map((l) => l.id),
	);
	return courses.map((course) => ({
		...course,
		lessons: lessons
			.filter((l) => l.course_id === course.id && canListLesson(viewer, l, course))
			.map(
				(l): LessonListItem => ({
					id: l.id,
					title: l.title,
					summary: l.summary,
					kind: l.kind,
					access: l.access,
					open: canOpenLesson(viewer, l, course),
					finished: finished.has(l.id),
					published: l.published,
				}),
			),
	}));
}

export type LessonAnswer =
	| { found: false }
	| { found: true; open: false; lesson: Pick<LessonRow, "id" | "course_id" | "title" | "summary" | "kind" | "access">; course: CourseRow }
	| { found: true; open: true; lesson: OpenLesson; course: CourseRow; finished: boolean };

/** One lesson for the viewer: the whole of it when they may open it, else its title and summary. */
export async function getLesson(viewer: TrainingViewer, lessonId: string): Promise<LessonAnswer> {
	if (!/^[0-9a-f-]{36}$/i.test(lessonId)) return { found: false };
	const db = getServiceSupabase();
	const { data } = await db.from("training_lessons").select(LESSON_COLS).eq("id", lessonId).maybeSingle();
	if (!data) return { found: false };
	const lesson = toLesson(data as Record<string, unknown>);
	const { data: courseData } = await db.from("training_courses").select(COURSE_COLS).eq("id", lesson.course_id).maybeSingle();
	if (!courseData) return { found: false };
	const course = toCourse(courseData as Record<string, unknown>);
	if (!canListLesson(viewer, lesson, course)) return { found: false };
	if (!canOpenLesson(viewer, lesson, course)) {
		const { id, course_id, title, summary, kind, access } = lesson;
		return { found: true, open: false, lesson: { id, course_id, title, summary, kind, access }, course };
	}
	const finished = (await finishedSet(viewer.userId, [lesson.id])).has(lesson.id);
	// A file's storage address is the server's business: the page plays it through /api/training/media.
	return { found: true, open: true, lesson: { ...lesson, video: publicLessonVideo(lesson.video) }, course, finished };
}

export interface SearchHit {
	id: string;
	course_id: string;
	title: string;
	summary: string;
	kind: LessonRow["kind"];
	open: boolean;
}

/** Lessons whose title, summary or text match every word typed (as word starts). */
export async function searchLessons(viewer: TrainingViewer, q: string, courseId?: string | null): Promise<SearchHit[]> {
	const query = trainingSearchQuery(q);
	if (!query) return [];
	const db = getServiceSupabase();
	let sel = db.from("training_lessons").select(LESSON_LIST_COLS).textSearch("search", query, { config: "simple" }).limit(40);
	if (courseId) sel = sel.eq("course_id", courseId);
	const { data, error } = await sel;
	if (error) throw new Error(error.message);
	const lessons = (data ?? []).map((r) => toLesson({ ...(r as Record<string, unknown>), body: "" }));
	if (!lessons.length) return [];
	const { data: courseRows } = await db
		.from("training_courses")
		.select(COURSE_COLS)
		.in("id", [...new Set(lessons.map((l) => l.course_id))]);
	const courses = new Map((courseRows ?? []).map((r) => [String((r as { id: string }).id), toCourse(r as Record<string, unknown>)]));
	return lessons.flatMap((l) => {
		const course = courses.get(l.course_id);
		if (!course || !canListLesson(viewer, l, course)) return [];
		return [{ id: l.id, course_id: l.course_id, title: l.title, summary: l.summary, kind: l.kind, open: canOpenLesson(viewer, l, course) }];
	});
}

/** Marks a lesson finished (or not) for an account. False when the viewer may not open it. */
export async function setLessonFinished(viewer: TrainingViewer, lessonId: string, finished: boolean): Promise<boolean> {
	if (!viewer.userId) return false;
	const got = await getLesson(viewer, lessonId);
	if (!got.found || !got.open) return false;
	const db = getServiceSupabase();
	if (finished) {
		const { error } = await db
			.from("training_progress")
			.upsert({ user_id: viewer.userId, lesson_id: lessonId, finished_at: new Date().toISOString() }, { onConflict: "user_id,lesson_id" });
		if (error) throw new Error(error.message);
	} else {
		const { error } = await db.from("training_progress").delete().eq("user_id", viewer.userId).eq("lesson_id", lessonId);
		if (error) throw new Error(error.message);
	}
	return true;
}

/**
 * How to fetch a lesson's video file now, for a viewer who may open the
 * lesson: a fresh short-lived address from the uploader's storage. Null when
 * the lesson has no file, may not be opened, or the connection is gone.
 */
export async function lessonVideoRead(viewer: TrainingViewer, lessonId: string): Promise<ShareRead | null> {
	if (!/^[0-9a-f-]{36}$/i.test(lessonId)) return null;
	const db = getServiceSupabase();
	const { data } = await db.from("training_lessons").select(LESSON_COLS).eq("id", lessonId).maybeSingle();
	if (!data) return null;
	const lesson = toLesson(data as Record<string, unknown>);
	const { data: courseData } = await db.from("training_courses").select(COURSE_COLS).eq("id", lesson.course_id).maybeSingle();
	if (!courseData || !canOpenLesson(viewer, lesson, toCourse(courseData as Record<string, unknown>))) return null;
	const video = lesson.video;
	if (!video || "url" in video) return null;
	const got = await connectionWriter(db, video.owner_user_id, video.provider, video.connection_id);
	if (!got) return null;
	return got.writer.read(got.creds, video.ref);
}
