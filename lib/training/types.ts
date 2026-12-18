/**
 * Training's shapes and rules.
 * Pure and browser-safe: the API routes, the rail and /admin → Training share
 * them.
 */

import type { LearnSource } from "@/lib/learn/types";
import { type AccessSet, coversCourse } from "@/lib/access/types";

export const LESSON_KINDS = ["article", "video", "tour"] as const;
export type LessonKind = (typeof LESSON_KINDS)[number];

export const LESSON_ACCESS = ["free", "locked"] as const;
export type LessonAccess = (typeof LESSON_ACCESS)[number];

/** Gradients a course square can take; null picks one from its position. */
export const COURSE_COLORS = ["violet", "emerald", "orange", "rose", "cyan", "fuchsia", "lime", "sky"] as const;
export type CourseColor = (typeof COURSE_COLORS)[number];

/** Where a lesson's video is: a file in the uploader's storage connection, or a link. */
export type LessonVideo =
	| {
			connection_id: string;
			owner_user_id: string;
			provider: string;
			ref: Record<string, string | null>;
			name: string;
			content_type: string;
			size: number | null;
	  }
	| { url: string };

/** A lesson's video as a page sees it: a link, or a file it plays through /api/training/media/<lesson>. */
export type PublicLessonVideo = { url: string } | { file: { name: string; content_type: string } };

export function publicLessonVideo(video: LessonVideo | null): PublicLessonVideo | null {
	if (!video) return null;
	if ("url" in video) return { url: video.url };
	return { file: { name: video.name, content_type: video.content_type } };
}

/** A lesson as the viewer who may open it gets it. */
export type OpenLesson = Omit<LessonRow, "video"> & { video: PublicLessonVideo | null };

/** One tour step a site owner wrote: it points at a `data-tour` anchor of the editor. */
export interface LessonTourStep {
	anchor: string | null;
	title: string;
	text: string;
	position: "center" | "top" | "bottom" | "left" | "right";
}

export interface CourseRow {
	id: string;
	title: string;
	summary: string;
	color: string | null;
	position: number;
	published: boolean;
}

export interface LessonRow {
	id: string;
	course_id: string;
	title: string;
	summary: string;
	kind: LessonKind;
	body: string;
	video: LessonVideo | null;
	tour_steps: LessonTourStep[] | null;
	access: LessonAccess;
	position: number;
	published: boolean;
}

/** A lesson as a course's list shows it: no body. */
export interface LessonListItem {
	id: string;
	title: string;
	summary: string;
	kind: LessonKind;
	access: LessonAccess;
	/** The viewer may open it now. */
	open: boolean;
	finished: boolean;
	published: boolean;
}

export interface CourseWithLessons extends CourseRow {
	lessons: LessonListItem[];
	/** Set on Action Editor's courses shown on another site (lib/learn/types.ts); absent for this site's. */
	source?: LearnSource;
}

/** Who is looking: nobody signed in, an account, or one of the site's owners. */
export interface TrainingViewer {
	userId: string | null;
	owner: boolean;
	/** What the viewer's access products open (lib/access); owners hold everything. */
	access: AccessSet;
}

/**
 * Whether the viewer may open a lesson: a free one, anyone (guests too); a
 * locked one, the site's owners and anyone holding an unlock. An unpublished
 * lesson or course only its owners.
 */
export function canOpenLesson(
	viewer: TrainingViewer,
	lesson: Pick<LessonRow, "access" | "published">,
	course: Pick<CourseRow, "id" | "published">,
): boolean {
	if (viewer.owner) return true;
	if (!lesson.published || !course.published) return false;
	return lesson.access === "free" || coversCourse(viewer.access, course.id);
}

/** Whether the viewer may see a lesson in the list at all (unpublished ones are the owners'). */
export function canListLesson(viewer: TrainingViewer, lesson: Pick<LessonRow, "published">, course: Pick<CourseRow, "published">): boolean {
	return viewer.owner || (lesson.published && course.published);
}

/** Whether some of a course's lessons are locked for the viewer: its square opens the sales page. */
export function courseHasLocked(course: { lessons: Pick<LessonListItem, "open">[] } | null | undefined): boolean {
	return !!course?.lessons.some((l) => !l.open);
}

/**
 * A new lesson's access: the first in its course is free, the rest locked
 * (owner decision 2026-12-11: Tours plus the first lesson of each course are free).
 */
export function defaultLessonAccess(lessonsAlreadyInCourse: number): LessonAccess {
	return lessonsAlreadyInCourse === 0 ? "free" : "locked";
}

const POSITIONS = ["center", "top", "bottom", "left", "right"] as const;

/** Tour steps from stored or posted JSON: well-formed ones only, at most 40. */
export function parseTourSteps(raw: unknown): LessonTourStep[] {
	if (!Array.isArray(raw)) return [];
	const out: LessonTourStep[] = [];
	for (const s of raw.slice(0, 40)) {
		if (!s || typeof s !== "object") continue;
		const o = s as Record<string, unknown>;
		const title = typeof o.title === "string" ? o.title.trim().slice(0, 120) : "";
		const text = typeof o.text === "string" ? o.text.trim().slice(0, 1000) : "";
		if (!title && !text) continue;
		const anchor = typeof o.anchor === "string" && /^[a-z0-9-]{1,64}$/.test(o.anchor) ? o.anchor : null;
		const position = POSITIONS.includes(o.position as (typeof POSITIONS)[number])
			? (o.position as LessonTourStep["position"])
			: anchor
				? "bottom"
				: "center";
		out.push({ anchor, title, text, position });
	}
	return out;
}

/** A stored video value, or null when it is not one. */
export function parseLessonVideo(raw: unknown): LessonVideo | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	if (typeof o.url === "string") return /^https?:\/\//.test(o.url) ? { url: o.url } : null;
	if (
		typeof o.connection_id === "string" &&
		typeof o.owner_user_id === "string" &&
		typeof o.provider === "string" &&
		o.ref &&
		typeof o.ref === "object"
	) {
		return {
			connection_id: o.connection_id,
			owner_user_id: o.owner_user_id,
			provider: o.provider,
			ref: o.ref as Record<string, string | null>,
			name: typeof o.name === "string" ? o.name : "video",
			content_type: typeof o.content_type === "string" ? o.content_type : "video/mp4",
			size: typeof o.size === "number" ? o.size : null,
		};
	}
	return null;
}

/** Search words from what the person typed: Postgres `simple` prefix query, or null for nothing to search. */
export function trainingSearchQuery(q: string): string | null {
	const words = q
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((w) => w.length > 0)
		.slice(0, 8);
	return words.length ? words.map((w) => `${w}:*`).join(" & ") : null;
}

/** Postgres "no such table" (42P01) or PostgREST's "not in the schema cache" (PGRST205): the database is not updated yet. */
export function tableMissing(error: { code?: string | null }): boolean {
	return error.code === "42P01" || error.code === "PGRST205";
}
