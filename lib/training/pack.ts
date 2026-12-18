/**
 * PLUGGABLE SEAM: course content packs (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Course content packs: courses and
 * their lessons as one JSON file an owner exports from /admin → Training and
 * imports on another site. Data only: titles, Markdown, tour steps and video
 * links. No ids, no storage references, no access products, no settings.
 *
 *   { packVersion: 1, id, name, author, version,
 *     courses: [{ title, description, lessons: [{ title, summary?, body, tourSteps?, videoUrl? }] }] }
 *
 * A pack is somebody else's text, so nothing in it is trusted:
 * - `parseCoursePack` checks every value and keeps only the fields above.
 *   Lesson bodies must read as the lesson Markdown (lib/training/markdown.ts,
 *   which draws data, never HTML, and drops unsafe addresses), tour steps go
 *   through `parseTourSteps`, and a video link must be a safe https address.
 * - `importCoursePack` parses again, then writes through the same functions
 *   /admin → Training writes with (lib/training/admin.ts), which check every
 *   value a second time. Imported courses and lessons arrive unpublished.
 * - Caps: 2 MB, 50 courses, 500 lessons.
 *
 * Parsing is pure and browser-safe; exporting and importing are server only
 * (they load lib/training/admin.ts when called).
 *
 * What plugs in: a data pack, one JSON file of courses and lessons. A site's
 * owner imports it at /admin → Training (src/screens/admin-training.tsx,
 * through `importPack` in app/api/training/admin/route.ts). Nobody else can,
 * and no plugin does. What it adds are ordinary courses of this site's own
 * training source (lib/learn/sources.ts, `site`), written as drafts.
 *
 * To add one: write the JSON above with `packVersion: 1`, an `id` of
 * lower-case letters, digits, dots, "-" and "_" (64 at most) and a `version`
 * such as 1.0.0, or export one from /admin → Training. It must pass
 * `parseCoursePack`.
 *
 * To add a field to a lesson or a course: read and check it in `parseLesson`
 * or `parseCoursePack`, write it in `importCoursePack` and read it back in
 * `exportCoursePack`. Keep in step: the limits copied at the top of this
 * file with lib/training/admin.ts (a pack that parses must be one the
 * writers take), and `packLessonKind` with `LessonKind` in ./types.ts. A
 * change old packs cannot be read by is a new PACK_VERSION, and a reader for
 * both.
 *
 * Do not: write an imported pack with anything but the admin write
 * functions, keep a field `parseCoursePack` did not check, or let a pack
 * carry ids, storage references, access products or settings.
 *
 * Not pluggable yet: a pack is imported once and then is this site's own
 * courses. It is not kept installed, updated or removed as a pack, and its
 * `id` and `version` are returned to the owner's page but not stored. A
 * lesson's video travels only as an https link.
 *
 * Tests: test/training-pack.test.ts.
 */

import { parseLessonMarkdown, safeUrl } from "./markdown";
import { type LessonKind, type LessonTourStep, parseTourSteps } from "./types";

export const PACK_VERSION = 1;
export const PACK_MAX_BYTES = 2 * 1024 * 1024;
export const PACK_MAX_COURSES = 50;
export const PACK_MAX_LESSONS = 500;

// The same limits lib/training/admin.ts writes with: a pack that parses is one the writers take.
const COURSE_TITLE_MAX = 120;
const LESSON_TITLE_MAX = 160;
const SUMMARY_MAX = 600;
const BODY_MAX = 200_000;
const TOUR_STEPS_MAX = 40;
const VIDEO_URL_MAX = 2000;

export interface PackLesson {
	title: string;
	summary?: string;
	/** Markdown (lib/training/markdown.ts). */
	body: string;
	/** A tour lesson's steps. */
	tourSteps?: LessonTourStep[];
	/** A video lesson's link (https). A video kept in the exporter's storage is not part of a pack. */
	videoUrl?: string;
}

export interface PackCourse {
	title: string;
	description: string;
	lessons: PackLesson[];
}

export interface CoursePack {
	packVersion: 1;
	id: string;
	name: string;
	author: string;
	version: string;
	courses: PackCourse[];
}

/** A pack that is refused: the message says which value and why. */
export class CoursePackError extends Error {}

function isRecord(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

function text(v: unknown, field: string, max: number, required: boolean): string {
	if (v === undefined || v === null) {
		if (required) throw new CoursePackError(`${field} is required.`);
		return "";
	}
	if (typeof v !== "string") throw new CoursePackError(`${field} must be text.`);
	const s = stripControl(v).trim();
	if (required && !s) throw new CoursePackError(`${field} is required.`);
	if (s.length > max) throw new CoursePackError(`${field} is longer than ${max} characters.`);
	return s;
}

/** Without the control characters no lesson needs (a database refuses NUL); tabs and new lines stay. */
function stripControl(s: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
	return s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

function byteLength(s: string): number {
	return new TextEncoder().encode(s).byteLength;
}

function parseLesson(raw: unknown, where: string): PackLesson {
	if (!isRecord(raw)) throw new CoursePackError(`${where} must be an object.`);
	const lesson: PackLesson = {
		title: text(raw.title, `${where} title`, LESSON_TITLE_MAX, true),
		body: "",
	};
	const summary = text(raw.summary, `${where} summary`, SUMMARY_MAX, false);
	if (summary) lesson.summary = summary;

	if (raw.body !== undefined && raw.body !== null && typeof raw.body !== "string") throw new CoursePackError(`${where} body must be Markdown text.`);
	const body = stripControl(typeof raw.body === "string" ? raw.body : "");
	if (body.length > BODY_MAX) throw new CoursePackError(`${where} body is longer than ${BODY_MAX} characters.`);
	try {
		// The same reader a member's page uses: a body it cannot read is not a lesson.
		parseLessonMarkdown(body);
	} catch {
		throw new CoursePackError(`${where} body is not lesson Markdown.`);
	}
	lesson.body = body;

	if (raw.tourSteps !== undefined && raw.tourSteps !== null) {
		if (!Array.isArray(raw.tourSteps)) throw new CoursePackError(`${where} tourSteps must be a list.`);
		if (raw.tourSteps.length > TOUR_STEPS_MAX) throw new CoursePackError(`${where} has more than ${TOUR_STEPS_MAX} tour steps.`);
		const steps = parseTourSteps(raw.tourSteps.map((s) => (isRecord(s) ? { ...s, title: stripText(s.title), text: stripText(s.text) } : s)));
		if (steps.length) lesson.tourSteps = steps;
	}

	if (raw.videoUrl !== undefined && raw.videoUrl !== null && raw.videoUrl !== "") {
		if (typeof raw.videoUrl !== "string" || raw.videoUrl.length > VIDEO_URL_MAX) throw new CoursePackError(`${where} videoUrl must be a link.`);
		const url = safeUrl(raw.videoUrl);
		if (!url || !url.startsWith("https://")) throw new CoursePackError(`${where} videoUrl must start with https://.`);
		lesson.videoUrl = url;
	}
	return lesson;
}

function stripText(v: unknown): unknown {
	return typeof v === "string" ? stripControl(v) : v;
}

/**
 * A pack from its JSON text (or the value already read from it), checked and
 * reduced to the fields a pack has. Throws CoursePackError for anything else.
 */
export function parseCoursePack(input: unknown): CoursePack {
	let raw: unknown = input;
	if (typeof input === "string") {
		if (byteLength(input) > PACK_MAX_BYTES) throw new CoursePackError("The pack is larger than 2 MB.");
		try {
			raw = JSON.parse(input);
		} catch {
			throw new CoursePackError("The pack is not JSON.");
		}
	} else {
		let size: number;
		try {
			size = byteLength(JSON.stringify(input) ?? "");
		} catch {
			throw new CoursePackError("The pack is not JSON.");
		}
		if (size > PACK_MAX_BYTES) throw new CoursePackError("The pack is larger than 2 MB.");
	}
	if (!isRecord(raw)) throw new CoursePackError("The pack must be an object.");
	if (raw.packVersion !== PACK_VERSION) throw new CoursePackError(`This is not a version ${PACK_VERSION} course pack.`);

	const id = text(raw.id, "The pack's id", 64, true);
	if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(id)) throw new CoursePackError("The pack's id must be lower-case letters, digits, dots and dashes.");
	const name = text(raw.name, "The pack's name", COURSE_TITLE_MAX, true);
	const author = text(raw.author, "The pack's author", 120, false);
	const version = text(raw.version, "The pack's version", 32, true);
	if (!/^[\w.+-]{1,32}$/.test(version)) throw new CoursePackError("The pack's version must look like 1.0.0.");

	if (!Array.isArray(raw.courses) || raw.courses.length === 0) throw new CoursePackError("The pack has no courses.");
	if (raw.courses.length > PACK_MAX_COURSES) throw new CoursePackError(`The pack has more than ${PACK_MAX_COURSES} courses.`);
	let lessonCount = 0;
	const courses: PackCourse[] = raw.courses.map((c: unknown, ci: number) => {
		const where = `Course ${ci + 1}`;
		if (!isRecord(c)) throw new CoursePackError(`${where} must be an object.`);
		const lessonsRaw = c.lessons ?? [];
		if (!Array.isArray(lessonsRaw)) throw new CoursePackError(`${where} lessons must be a list.`);
		lessonCount += lessonsRaw.length;
		if (lessonCount > PACK_MAX_LESSONS) throw new CoursePackError(`The pack has more than ${PACK_MAX_LESSONS} lessons.`);
		return {
			title: text(c.title, `${where} title`, COURSE_TITLE_MAX, true),
			description: text(c.description, `${where} description`, SUMMARY_MAX, false),
			lessons: lessonsRaw.map((l: unknown, li: number) => parseLesson(l, `${where}, lesson ${li + 1}`)),
		};
	});
	return { packVersion: PACK_VERSION, id, name, author, version, courses };
}

/** The kind a pack lesson is written as: a tour when it has steps, a video when it has a link, else an article. */
export function packLessonKind(lesson: PackLesson): LessonKind {
	return lesson.tourSteps?.length ? "tour" : lesson.videoUrl ? "video" : "article";
}

/** The writes an import makes: lib/training/admin.ts's own, or stand-ins in a test. */
export interface PackWriter {
	createCourse: (ownerId: string, body: Record<string, unknown>) => Promise<string>;
	updateCourse: (id: string, body: Record<string, unknown>) => Promise<boolean>;
	createLesson: (body: Record<string, unknown>) => Promise<string>;
	deleteCourse: (id: string) => Promise<boolean>;
}

export interface ImportPackOptions {
	/** The site owner importing: the courses' `created_by`. */
	ownerId: string;
	writer?: PackWriter;
}

export interface ImportPackResult {
	pack: { id: string; name: string; version: string };
	courses: { id: string; title: string; lessons: number }[];
	lessons: number;
}

/**
 * Writes a pack's courses and lessons as drafts (unpublished), after the
 * site's own courses, through the admin write functions. The pack is parsed
 * here whatever the caller did with it. When a write fails, the courses this
 * import made are removed again and the error is thrown.
 */
export async function importCoursePack(pack: unknown, opts: ImportPackOptions): Promise<ImportPackResult> {
	const checked = parseCoursePack(pack);
	if (!opts.ownerId) throw new CoursePackError("An owner is required to import a pack.");
	const writer: PackWriter = opts.writer ?? (await import("./admin"));
	const made: ImportPackResult["courses"] = [];
	try {
		for (const course of checked.courses) {
			const courseId = await writer.createCourse(opts.ownerId, { title: course.title, summary: course.description });
			made.push({ id: courseId, title: course.title, lessons: 0 });
			await writer.updateCourse(courseId, { published: false });
			// One at a time: a lesson's place in its course is the number already there.
			for (const lesson of course.lessons) {
				await writer.createLesson({
					course_id: courseId,
					title: lesson.title,
					...(lesson.summary ? { summary: lesson.summary } : {}),
					body: lesson.body,
					kind: packLessonKind(lesson),
					published: false,
					...(lesson.tourSteps?.length ? { tour_steps: lesson.tourSteps } : {}),
					...(lesson.videoUrl ? { video_url: lesson.videoUrl } : {}),
				});
				made[made.length - 1].lessons += 1;
			}
		}
	} catch (e) {
		await Promise.all(made.map((c) => writer.deleteCourse(c.id).catch(() => false)));
		throw e;
	}
	return {
		pack: { id: checked.id, name: checked.name, version: checked.version },
		courses: made,
		lessons: made.reduce((n, c) => n + c.lessons, 0),
	};
}

export interface ExportPackOptions {
	/** Reads every course and lesson, drafts included: lib/training/admin.ts `adminTraining` unless given. */
	reader?: () => Promise<{ courses: Record<string, unknown>[]; lessons: Record<string, unknown>[] }>;
	name?: string;
	author?: string;
	version?: string;
}

function slug(s: string): string {
	return (
		s
			.toLowerCase()
			.normalize("NFKD")
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 56) || "courses"
	);
}

/**
 * One course (or several, in the order given) as a pack. A lesson's video
 * goes along only when it is an https link: a file in the owner's storage
 * stays there. Throws CoursePackError when a course is not found or the pack
 * would pass a cap.
 */
export async function exportCoursePack(courseId: string | readonly string[], opts: ExportPackOptions = {}): Promise<CoursePack> {
	const ids = typeof courseId === "string" ? [courseId] : [...courseId];
	if (ids.length === 0 || ids.some((id) => typeof id !== "string")) throw new CoursePackError("Name the course to export.");
	if (ids.length > PACK_MAX_COURSES) throw new CoursePackError(`A pack holds at most ${PACK_MAX_COURSES} courses.`);
	const read = opts.reader ?? (await import("./admin")).adminTraining;
	const data = await read();
	const courses: PackCourse[] = ids.map((id) => {
		const course = data.courses.find((c) => c.id === id);
		if (!course) throw new CoursePackError("Course not found.");
		const lessons = data.lessons
			.filter((l) => l.course_id === id)
			.map((l): PackLesson => {
				const lesson: PackLesson = { title: String(l.title ?? "").trim() || "Untitled lesson", body: typeof l.body === "string" ? l.body : "" };
				if (typeof l.summary === "string" && l.summary.trim()) lesson.summary = l.summary;
				const steps = l.kind === "tour" ? parseTourSteps(l.tour_steps) : [];
				if (steps.length) lesson.tourSteps = steps;
				const video = l.video as { url?: unknown } | null | undefined;
				const url = video && typeof video.url === "string" ? safeUrl(video.url) : null;
				if (url?.startsWith("https://")) lesson.videoUrl = url;
				return lesson;
			});
		return { title: String(course.title ?? ""), description: typeof course.summary === "string" ? course.summary : "", lessons };
	});
	const name = (opts.name ?? courses[0].title).slice(0, COURSE_TITLE_MAX) || "Courses";
	// Parsed like any other pack: what leaves is something an import takes.
	return parseCoursePack({
		packVersion: PACK_VERSION,
		id: slug(name),
		name,
		author: (opts.author ?? "").slice(0, 120),
		version: opts.version ?? "1.0.0",
		courses,
	});
}
