/**
 * Writing training: the site owner's courses and lessons (/admin → Training,
 * /api/training/admin/*). Server only; every caller has already checked
 * siteOwnerForRequest. Values are checked here, so a route passes the body
 * as it came.
 */

import { salesPageColumnMissing } from "@/lib/access/sales";
import { SALES_PAGE_MAX } from "@/lib/access/types";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { DirectUploadAddress } from "@/lib/storage/direct-upload";
import { connectionWriter, uploadPageOrigin } from "@/lib/storage/output-destination";
import { destinationConnections } from "@/lib/storage/connections";
import { COURSE_COLORS, defaultLessonAccess, LESSON_KINDS, type LessonVideo, parseLessonVideo, parseTourSteps } from "./types";

export class TrainingInputError extends Error {}

function text(v: unknown, field: string, max: number, required = false): string | undefined {
	if (v === undefined) return undefined;
	if (typeof v !== "string") throw new TrainingInputError(`${field} must be text.`);
	const s = v.trim();
	if (required && !s) throw new TrainingInputError(`${field} is required.`);
	if (s.length > max) throw new TrainingInputError(`${field} is longer than ${max} characters.`);
	return s;
}

function bool(v: unknown, field: string): boolean | undefined {
	if (v === undefined) return undefined;
	if (typeof v !== "boolean") throw new TrainingInputError(`${field} must be true or false.`);
	return v;
}

const UUID = /^[0-9a-f-]{36}$/i;

/** All courses, unpublished too, each with its lessons in full (for the editor). */
export async function adminTraining(): Promise<{ courses: Record<string, unknown>[]; lessons: Record<string, unknown>[] }> {
	const db = getServiceSupabase();
	const [{ data: courses, error: e1 }, { data: lessons, error: e2 }] = await Promise.all([
		db.from("training_courses").select("*").order("position").order("created_at"),
		db
			.from("training_lessons")
			.select("id, course_id, title, summary, kind, body, video, tour_steps, access, position, published, updated_at")
			.order("position")
			.order("created_at"),
	]);
	if (e1 || e2) throw new Error((e1 ?? e2)?.message);
	return { courses: courses ?? [], lessons: lessons ?? [] };
}

export async function createCourse(ownerId: string, body: Record<string, unknown>): Promise<string> {
	const db = getServiceSupabase();
	const title = text(body.title, "Title", 120, true) as string;
	const { count } = await db.from("training_courses").select("id", { count: "exact", head: true });
	const { data, error } = await db
		.from("training_courses")
		.insert({ title, summary: text(body.summary, "Summary", 600) ?? "", position: count ?? 0, created_by: ownerId })
		.select("id")
		.single();
	if (error) throw new Error(error.message);
	return String((data as { id: string }).id);
}

export async function updateCourse(id: string, body: Record<string, unknown>): Promise<boolean> {
	if (!UUID.test(id)) return false;
	const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
	const title = text(body.title, "Title", 120, true);
	if (title !== undefined) patch.title = title;
	const summary = text(body.summary, "Summary", 600);
	if (summary !== undefined) patch.summary = summary;
	const salesPage = text(body.sales_page, "Sales page", SALES_PAGE_MAX);
	if (salesPage !== undefined) patch.sales_page = salesPage;
	const published = bool(body.published, "Published");
	if (published !== undefined) patch.published = published;
	if (body.color !== undefined) {
		if (body.color !== null && !(COURSE_COLORS as readonly unknown[]).includes(body.color)) throw new TrainingInputError("Unknown color.");
		patch.color = body.color;
	}
	const { data, error } = await getServiceSupabase().from("training_courses").update(patch).eq("id", id).select("id");
	if (error) {
		const missing = salesPageColumnMissing(error.message);
		throw missing ? new TrainingInputError(missing) : new Error(error.message);
	}
	return (data ?? []).length > 0;
}

export async function deleteCourse(id: string): Promise<boolean> {
	if (!UUID.test(id)) return false;
	const { data, error } = await getServiceSupabase().from("training_courses").delete().eq("id", id).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

/** Sets the order of courses, or of one course's lessons: ids in their new order. */
export async function reorder(table: "training_courses" | "training_lessons", ids: unknown): Promise<void> {
	if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== "string" || !UUID.test(id))) {
		throw new TrainingInputError("ids must be a list of ids.");
	}
	const db = getServiceSupabase();
	await Promise.all(
		(ids as string[]).map(async (id, position) => {
			const { error } = await db.from(table).update({ position }).eq("id", id);
			if (error) throw new Error(error.message);
		}),
	);
}

function lessonPatch(body: Record<string, unknown>): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	const title = text(body.title, "Title", 160, true);
	if (title !== undefined) patch.title = title;
	const summary = text(body.summary, "Summary", 600);
	if (summary !== undefined) patch.summary = summary;
	if (body.body !== undefined) {
		if (typeof body.body !== "string" || body.body.length > 200_000) throw new TrainingInputError("The lesson text is too long.");
		patch.body = body.body;
	}
	if (body.kind !== undefined) {
		if (!(LESSON_KINDS as readonly unknown[]).includes(body.kind)) throw new TrainingInputError("Unknown lesson kind.");
		patch.kind = body.kind;
	}
	if (body.access !== undefined) {
		if (body.access !== "free" && body.access !== "locked") throw new TrainingInputError("Access is free or locked.");
		patch.access = body.access;
	}
	const published = bool(body.published, "Published");
	if (published !== undefined) patch.published = published;
	if (body.tour_steps !== undefined) patch.tour_steps = body.tour_steps === null ? null : parseTourSteps(body.tour_steps);
	if (body.video_url !== undefined) {
		// A link (YouTube, Vimeo, a file address); a file is set by confirmLessonVideo.
		if (body.video_url === null || body.video_url === "") patch.video = null;
		else {
			const v = parseLessonVideo({ url: body.video_url });
			if (!v) throw new TrainingInputError("The video link must start with https://.");
			patch.video = v;
		}
	}
	return patch;
}

export async function createLesson(body: Record<string, unknown>): Promise<string> {
	const courseId = typeof body.course_id === "string" && UUID.test(body.course_id) ? body.course_id : null;
	if (!courseId) throw new TrainingInputError("course_id is required.");
	const db = getServiceSupabase();
	const { count } = await db.from("training_lessons").select("id", { count: "exact", head: true }).eq("course_id", courseId);
	const patch = lessonPatch({ ...body, title: body.title ?? "Untitled lesson" });
	const { data, error } = await db
		.from("training_lessons")
		.insert({ access: defaultLessonAccess(count ?? 0), ...patch, course_id: courseId, position: count ?? 0 })
		.select("id")
		.single();
	if (error) throw new Error(error.message);
	return String((data as { id: string }).id);
}

export async function updateLesson(id: string, body: Record<string, unknown>): Promise<boolean> {
	if (!UUID.test(id)) return false;
	const patch = { ...lessonPatch(body), updated_at: new Date().toISOString() };
	const { data, error } = await getServiceSupabase().from("training_lessons").update(patch).eq("id", id).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

export async function deleteLesson(id: string): Promise<boolean> {
	if (!UUID.test(id)) return false;
	const { data, error } = await getServiceSupabase().from("training_lessons").delete().eq("id", id).select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}

/** The owner's storage connections a lesson video can go to. */
export async function videoConnections(ownerId: string): Promise<{ id: string; provider: string; label: string }[]> {
	const rows = await destinationConnections(getServiceSupabase(), ownerId);
	return rows.map((r) => ({ id: r.id, provider: r.provider, label: r.displayName }));
}

const VIDEO_TYPES = new Set(["video/mp4", "video/webm", "video/quicktime", "video/x-m4v"]);

/**
 * An address the owner's tab uploads a lesson video to, in one of their own
 * storage connections, and the value to send back to confirm it.
 */
export async function lessonVideoUpload(
	ownerId: string,
	lessonId: string,
	body: Record<string, unknown>,
): Promise<{ upload: DirectUploadAddress; video: LessonVideo }> {
	if (!UUID.test(lessonId)) throw new TrainingInputError("Unknown lesson.");
	const connectionId = typeof body.connection_id === "string" ? body.connection_id : "";
	const provider = typeof body.provider === "string" ? body.provider : "";
	const contentType = typeof body.content_type === "string" ? body.content_type : "";
	const name = (typeof body.name === "string" ? body.name : "video.mp4").replace(/[^\w.-]+/g, "-").slice(-80) || "video.mp4";
	if (!VIDEO_TYPES.has(contentType)) throw new TrainingInputError("Upload an MP4, WebM or MOV video.");
	const got = await connectionWriter(getServiceSupabase(), ownerId, provider, connectionId);
	if (!got) throw new TrainingInputError("That storage connection is not yours or no longer works.");
	// Where in that storage: the bucket (Hugging Face, S3) and a folder, "training" when none is given.
	// Every storage reads the folder as `prefix`: under another name the video landed at the top of the bucket.
	const parsed = got.writer.parseLocation({
		bucket: typeof body.bucket === "string" ? body.bucket : undefined,
		prefix: typeof body.folder === "string" && body.folder.trim() ? body.folder : "training",
	});
	// The folder is made (or found) first, as when a folder is chosen in Settings: Drive uploads into a folder
	// by its id, so without this it answered "That Google Drive folder is not set up".
	const location = await got.writer.checkWrite(got.creds, parsed.location);
	// The origin is for a storage whose upload address must name the page that sends the file (Drive).
	const direct = await got.writer.directUpload(got.creds, location, { name: `${lessonId}-${Date.now()}-${name}`, contentType, origin: uploadPageOrigin() });
	// Whatever shape the storage offers (a PUT, a form, Hugging Face's chunked upload): the tab sends it with sendDirectUpload.
	return {
		upload: { upload_url: direct.url, upload_method: direct.method, upload_headers: direct.headers, ...(direct.form ? { upload_form: direct.form } : {}) },
		video: { connection_id: connectionId, owner_user_id: ownerId, provider, ref: direct.ref, name, content_type: contentType, size: null },
	};
}

/** After the upload: check the file is there, then set it as the lesson's video. */
export async function confirmLessonVideo(ownerId: string, lessonId: string, raw: unknown): Promise<boolean> {
	const video = parseLessonVideo(raw);
	if (!UUID.test(lessonId) || !video || "url" in video || video.owner_user_id !== ownerId) return false;
	const got = await connectionWriter(getServiceSupabase(), ownerId, video.provider, video.connection_id);
	if (!got) return false;
	const stat = await got.writer.stat(got.creds, video.ref).catch(() => null);
	if (!stat) return false;
	const stored: LessonVideo = { ...video, ref: stat.ref ?? video.ref, size: stat.size };
	return updateLessonVideo(lessonId, stored);
}

async function updateLessonVideo(lessonId: string, video: LessonVideo): Promise<boolean> {
	const { data, error } = await getServiceSupabase()
		.from("training_lessons")
		.update({ video, kind: "video", updated_at: new Date().toISOString() })
		.eq("id", lessonId)
		.select("id");
	if (error) throw new Error(error.message);
	return (data ?? []).length > 0;
}
