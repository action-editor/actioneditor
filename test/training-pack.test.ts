/**
 * Course content packs (lib/training/pack.ts): export → parse → import round
 * trip through a stand-in for the admin writers, the lesson sanitizer on what
 * is imported, the caps (2 MB, 50 courses, 500 lessons) and refused shapes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLessonMarkdown } from "@/lib/training/markdown";
import {
	type CoursePack,
	CoursePackError,
	exportCoursePack,
	importCoursePack,
	PACK_MAX_BYTES,
	PACK_MAX_COURSES,
	PACK_MAX_LESSONS,
	type PackWriter,
	packLessonKind,
	parseCoursePack,
} from "@/lib/training/pack";

let n = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
	try {
		await fn();
		n++;
	} catch (e) {
		console.error(`FAILED: ${name}`);
		throw e;
	}
}

const COURSE = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";

/** What adminTraining() reads: rows as the database holds them. */
const stored = {
	courses: [
		{ id: COURSE, title: "Editing basics", summary: "Cut, caption, export.", color: "violet", position: 0, published: true, created_by: "owner-1", sales_page: "Buy it" },
		{ id: OTHER, title: "Another", summary: "", color: null, position: 1, published: false },
	],
	lessons: [
		{ id: "l1", course_id: COURSE, title: "Welcome", summary: "Start here", kind: "article", body: "# Hello\n\nA **first** lesson with a [link](https://example.org).", video: null, tour_steps: null, access: "free", position: 0, published: true },
		{ id: "l2", course_id: COURSE, title: "Watch", summary: "", kind: "video", body: "", video: { url: "https://www.youtube.com/watch?v=abc123" }, tour_steps: null, access: "locked", position: 1, published: true },
		{
			id: "l3",
			course_id: COURSE,
			title: "Stored video",
			summary: "",
			kind: "video",
			body: "",
			video: { connection_id: "conn-9", owner_user_id: "owner-1", provider: "huggingface", ref: { bucket: "private" }, name: "a.mp4", content_type: "video/mp4", size: 1 },
			tour_steps: null,
			access: "locked",
			position: 2,
			published: true,
		},
		{ id: "l4", course_id: COURSE, title: "Tour", summary: "", kind: "tour", body: "", video: null, tour_steps: [{ anchor: "timeline", title: "The timeline", text: "Clips go here.", position: "top" }], access: "locked", position: 3, published: false },
		{ id: "l5", course_id: OTHER, title: "Elsewhere", summary: "", kind: "article", body: "x", video: null, tour_steps: null, access: "free", position: 0, published: true },
	],
};
const reader = async () => stored;

/** Stand-ins for lib/training/admin.ts's writers: they record what an import asks for. */
function fakeWriter(failAtLesson = -1) {
	const calls: { fn: string; args: unknown[] }[] = [];
	const courses = new Map<string, { ownerId: string; body: Record<string, unknown>; published: boolean | undefined; lessons: Record<string, unknown>[] }>();
	let lessonCount = 0;
	const writer: PackWriter = {
		createCourse: async (ownerId, body) => {
			calls.push({ fn: "createCourse", args: [ownerId, body] });
			const id = `course-${courses.size + 1}`;
			courses.set(id, { ownerId, body, published: undefined, lessons: [] });
			return id;
		},
		updateCourse: async (id, body) => {
			calls.push({ fn: "updateCourse", args: [id, body] });
			const c = courses.get(id);
			if (!c) return false;
			if (typeof body.published === "boolean") c.published = body.published;
			return true;
		},
		createLesson: async (body) => {
			calls.push({ fn: "createLesson", args: [body] });
			if (lessonCount++ === failAtLesson) throw new Error("the database went away");
			courses.get(String(body.course_id))?.lessons.push(body);
			return `lesson-${lessonCount}`;
		},
		deleteCourse: async (id) => {
			calls.push({ fn: "deleteCourse", args: [id] });
			return courses.delete(id);
		},
	};
	return { writer, calls, courses };
}

const minimal = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
	packVersion: 1,
	id: "basics",
	name: "Basics",
	author: "Someone",
	version: "1.0.0",
	courses: [{ title: "One", description: "", lessons: [{ title: "L", body: "text" }] }],
	...over,
});
const refused = (pack: unknown, why: RegExp) => assert.throws(() => parseCoursePack(pack), (e) => e instanceof CoursePackError && why.test(e.message), String(why));

async function main() {
	let exported: CoursePack;

	await test("a course exports as data only", async () => {
		exported = await exportCoursePack(COURSE, { reader, author: "My Site" });
		assert.deepEqual(exported, {
			packVersion: 1,
			id: "editing-basics",
			name: "Editing basics",
			author: "My Site",
			version: "1.0.0",
			courses: [
				{
					title: "Editing basics",
					description: "Cut, caption, export.",
					lessons: [
						{ title: "Welcome", summary: "Start here", body: "# Hello\n\nA **first** lesson with a [link](https://example.org)." },
						{ title: "Watch", body: "", videoUrl: "https://www.youtube.com/watch?v=abc123" },
						// A file in the owner's storage stays there.
						{ title: "Stored video", body: "" },
						{ title: "Tour", body: "", tourSteps: [{ anchor: "timeline", title: "The timeline", text: "Clips go here.", position: "top" }] },
					],
				},
			],
		});
		// No ids, storage references, owners, prices or publish state leave the site.
		const text = JSON.stringify(exported);
		for (const secret of [COURSE, "conn-9", "owner-1", "huggingface", "private", "sales_page", "Buy it", "published", "access"]) {
			assert.equal(text.includes(secret), false, secret);
		}
		const two = await exportCoursePack([OTHER, COURSE], { reader, name: "Both", version: "2.1" });
		assert.deepEqual(two.courses.map((c) => c.title), ["Another", "Editing basics"]);
		assert.equal(two.id, "both");
		assert.equal(two.version, "2.1");
		await assert.rejects(exportCoursePack("55555555-5555-4555-8555-555555555555", { reader }), /Course not found/);
		await assert.rejects(exportCoursePack([], { reader }), CoursePackError);
	});

	await test("export → parse → import writes the same course through the admin writers, as drafts", async () => {
		const parsed = parseCoursePack(JSON.stringify(exported));
		assert.deepEqual(parsed, exported);
		const { writer, calls, courses } = fakeWriter();
		const result = await importCoursePack(parsed, { ownerId: "owner-2", writer });
		assert.deepEqual(result, {
			pack: { id: "editing-basics", name: "Editing basics", version: "1.0.0" },
			courses: [{ id: "course-1", title: "Editing basics", lessons: 4 }],
			lessons: 4,
		});
		const course = courses.get("course-1");
		assert.ok(course);
		assert.equal(course.ownerId, "owner-2");
		assert.deepEqual(course.body, { title: "Editing basics", summary: "Cut, caption, export." });
		assert.equal(course.published, false);
		// Lessons in order, one write each, every one unpublished, in the admin route's own field names.
		assert.deepEqual(calls.map((c) => c.fn), ["createCourse", "updateCourse", "createLesson", "createLesson", "createLesson", "createLesson"]);
		assert.deepEqual(course.lessons, [
			{ course_id: "course-1", title: "Welcome", summary: "Start here", body: exported.courses[0].lessons[0].body, kind: "article", published: false },
			{ course_id: "course-1", title: "Watch", body: "", kind: "video", published: false, video_url: "https://www.youtube.com/watch?v=abc123" },
			{ course_id: "course-1", title: "Stored video", body: "", kind: "article", published: false },
			{ course_id: "course-1", title: "Tour", body: "", kind: "tour", published: false, tour_steps: exported.courses[0].lessons[3].tourSteps },
		]);
		// A pack never chooses who can read a lesson: no access, position, id or video file is passed on.
		for (const lesson of course.lessons) {
			for (const key of Object.keys(lesson)) assert.ok(["course_id", "title", "summary", "body", "kind", "published", "tour_steps", "video_url"].includes(key), key);
		}
		// What was imported exports again as the same pack content.
		const again = await exportCoursePack("course-1", {
			author: "My Site",
			reader: async () => ({
				courses: [{ id: "course-1", title: course.body.title, summary: course.body.summary }],
				lessons: course.lessons.map((l) => ({ ...l, video: l.video_url ? { url: l.video_url } : null })),
			}),
		});
		assert.deepEqual(again, exported);
	});

	await test("imported content goes through the lesson sanitizer and the same checks as the editor", async () => {
		const hostile = minimal({
			extra: "ignored",
			__proto__: { polluted: true },
			courses: [
				{
					title: "  Hostile  ",
					description: "d",
					id: COURSE,
					published: true,
					created_by: "someone-else",
					lessons: [
						{
							title: "XSS\u0000",
							body: 'Hi <script>alert(1)</script> [click](javascript:alert(1)) ![x](data:text/html,<b>) <img src=x onerror=alert(1)>\u0000\r\n[ok](https://example.org)',
							published: true,
							access: "free",
							kind: "video",
							id: "l1",
							course_id: OTHER,
							video: { connection_id: "conn-9", owner_user_id: "owner-1", provider: "s3", ref: {} },
							tourSteps: [
								{ anchor: "../../etc", title: "T".repeat(500), text: "x", position: "sideways", onClick: "alert(1)" },
								{ anchor: "timeline", title: "", text: "" },
								"nope",
								{ anchor: "export-button", title: "Go\u0000", text: "there", position: "left" },
							],
						},
					],
				},
			],
		});
		const pack = parseCoursePack(JSON.stringify(hostile));
		assert.deepEqual(Object.keys(pack), ["packVersion", "id", "name", "author", "version", "courses"]);
		assert.deepEqual(Object.keys(pack.courses[0]), ["title", "description", "lessons"]);
		const lesson = pack.courses[0].lessons[0];
		assert.deepEqual(Object.keys(lesson), ["title", "body", "tourSteps"]);
		assert.equal(pack.courses[0].title, "Hostile");
		assert.equal(lesson.title, "XSS");
		assert.equal(lesson.body.includes("\u0000"), false);
		assert.equal(lesson.body.includes("\r"), false);
		// Steps as the tour editor would keep them: bad anchor and position dropped, text capped, empty ones gone.
		assert.deepEqual(lesson.tourSteps, [
			{ anchor: null, title: "T".repeat(120), text: "x", position: "center" },
			{ anchor: "export-button", title: "Go", text: "there", position: "left" },
		]);
		assert.equal(({} as Record<string, unknown>).polluted, undefined);

		// The body is drawn by the lesson reader: data, no markup, no unsafe address.
		const drawn = JSON.stringify(parseLessonMarkdown(lesson.body));
		assert.equal(/"t":"(html|script|raw)"/.test(drawn), false);
		assert.equal(/"(href|src)":"(javascript|data):/i.test(drawn), false);
		assert.match(drawn, /"href":"https:\/\/example\.org\/?"/);

		const { writer, courses } = fakeWriter();
		await importCoursePack(hostile, { ownerId: "owner-2", writer });
		const written = courses.get("course-1");
		assert.ok(written);
		assert.equal(written.published, false);
		assert.equal(written.ownerId, "owner-2");
		assert.deepEqual(Object.keys(written.lessons[0]).sort(), ["body", "course_id", "kind", "published", "title", "tour_steps"]);
		assert.equal(written.lessons[0].published, false);
		assert.equal(written.lessons[0].course_id, "course-1");
		assert.equal(written.lessons[0].kind, "tour");

		// A video link must be a safe https address.
		for (const videoUrl of ["javascript:alert(1)", "data:text/html,x", "http://example.org/a.mp4", "//example.org/a.mp4", "/etc/passwd", "https://exa mple.org", 7, { url: "https://example.org" }]) {
			refused(minimal({ courses: [{ title: "C", lessons: [{ title: "L", body: "", videoUrl }] }] }), /videoUrl/);
		}
		assert.equal(packLessonKind({ title: "L", body: "", videoUrl: "https://example.org/a.mp4" }), "video");
		assert.equal(packLessonKind({ title: "L", body: "" }), "article");
	});

	await test("import parses the pack itself and only writes through the admin functions", async () => {
		const { writer, calls } = fakeWriter();
		await assert.rejects(importCoursePack(minimal({ packVersion: 2 }), { ownerId: "o", writer }), CoursePackError);
		await assert.rejects(importCoursePack({ ...minimal(), courses: [{ title: "", lessons: [] }] }, { ownerId: "o", writer }), CoursePackError);
		await assert.rejects(importCoursePack(minimal(), { ownerId: "", writer }), CoursePackError);
		assert.deepEqual(calls, []);
		const src = readFileSync("lib/training/pack.ts", "utf8");
		assert.doesNotMatch(src, /getServiceSupabase|\.from\(|\.insert\(|supabase/i);
		assert.match(src, /opts\.writer \?\? \(await import\("\.\/admin"\)\)/);
		// The admin route is the owner's, and answers a refused pack as bad input.
		const route = readFileSync("app/api/training/admin/route.ts", "utf8");
		assert.match(route, /importCoursePack\(body\.pack, \{ ownerId: owner\.userId \}\)/);
		assert.match(route, /e instanceof CoursePackError/);
		assert.ok(route.indexOf("siteOwnerForRequest(request)") < route.indexOf("importCoursePack(body.pack"));
	});

	await test("a write that fails takes the import's courses away again", async () => {
		const pack = minimal({
			courses: [
				{ title: "A", lessons: [{ title: "1", body: "" }] },
				{ title: "B", lessons: [{ title: "2", body: "" }, { title: "3", body: "" }] },
			],
		});
		const { writer, calls, courses } = fakeWriter(2);
		await assert.rejects(importCoursePack(pack, { ownerId: "o", writer }), /the database went away/);
		assert.equal(courses.size, 0);
		assert.deepEqual(calls.filter((c) => c.fn === "deleteCourse").map((c) => c.args[0]).sort(), ["course-1", "course-2"]);
	});

	await test("caps: 2 MB, 50 courses, 500 lessons, and the editor's own lengths", () => {
		assert.equal(PACK_MAX_BYTES, 2 * 1024 * 1024);
		assert.equal(PACK_MAX_COURSES, 50);
		assert.equal(PACK_MAX_LESSONS, 500);
		const lessons = (count: number) => Array.from({ length: count }, (_, i) => ({ title: `L${i}`, body: "" }));
		const coursesOf = (count: number, each: number) => Array.from({ length: count }, (_, i) => ({ title: `C${i}`, description: "", lessons: lessons(each) }));

		assert.equal(parseCoursePack(minimal({ courses: coursesOf(50, 10) })).courses.length, 50);
		refused(minimal({ courses: coursesOf(51, 0) }), /more than 50 courses/);
		refused(minimal({ courses: coursesOf(50, 11) }), /more than 500 lessons/);
		refused(minimal({ courses: coursesOf(1, 501) }), /more than 500 lessons/);
		refused(minimal({ courses: [] }), /no courses/);

		// Size, as text and as a value already read (multi-byte characters count as bytes).
		const big = "é".repeat(150_000);
		const heavy = minimal({ courses: coursesOf(1, 0).map((c) => ({ ...c, lessons: Array.from({ length: 8 }, () => ({ title: "L", body: big })) })) });
		assert.ok(JSON.stringify(heavy).length < PACK_MAX_BYTES);
		refused(JSON.stringify(heavy), /larger than 2 MB/);
		refused(heavy, /larger than 2 MB/);
		refused(`${" ".repeat(PACK_MAX_BYTES)}{}`, /larger than 2 MB/);

		refused(minimal({ courses: [{ title: "C", lessons: [{ title: "L", body: "x".repeat(200_001) }] }] }), /body is longer/);
		refused(minimal({ courses: [{ title: "x".repeat(121), lessons: [] }] }), /title is longer than 120/);
		refused(minimal({ courses: [{ title: "C", description: "x".repeat(601), lessons: [] }] }), /description is longer than 600/);
		refused(minimal({ courses: [{ title: "C", lessons: [{ title: "x".repeat(161), body: "" }] }] }), /title is longer than 160/);
		refused(minimal({ courses: [{ title: "C", lessons: [{ title: "L", body: "", tourSteps: Array.from({ length: 41 }, () => ({ title: "s", text: "" })) }] }] }), /more than 40 tour steps/);
	});

	await test("refused shapes", () => {
		refused("not json", /not JSON/);
		refused("[]", /must be an object/);
		refused("null", /must be an object/);
		refused(null, /must be an object/);
		refused(42, /must be an object/);
		refused(minimal({ packVersion: 2 }), /version 1 course pack/);
		refused(minimal({ packVersion: "1" }), /version 1 course pack/);
		refused({ ...minimal(), packVersion: undefined }, /version 1 course pack/);
		refused(minimal({ id: "Has Spaces" }), /id must be/);
		refused(minimal({ id: "../../etc" }), /id must be/);
		refused(minimal({ id: 7 }), /id must be text/);
		refused(minimal({ name: "" }), /name is required/);
		refused(minimal({ name: ["x"] }), /name must be text/);
		refused(minimal({ author: { name: "x" } }), /author must be text/);
		refused(minimal({ version: "1.0 <script>" }), /version must look like/);
		refused(minimal({ courses: "all" }), /no courses/);
		refused(minimal({ courses: ["one"] }), /Course 1 must be an object/);
		refused(minimal({ courses: [{ lessons: [] }] }), /Course 1 title is required/);
		refused(minimal({ courses: [{ title: "C", lessons: "many" }] }), /lessons must be a list/);
		refused(minimal({ courses: [{ title: "C", lessons: ["one"] }] }), /lesson 1 must be an object/);
		refused(minimal({ courses: [{ title: "C", lessons: [{ body: "x" }] }] }), /lesson 1 title is required/);
		refused(minimal({ courses: [{ title: "C", lessons: [{ title: "L", body: { html: "<b>" } }] }] }), /body must be Markdown text/);
		refused(minimal({ courses: [{ title: "C", lessons: [{ title: "L", body: "", tourSteps: "steps" }] }] }), /tourSteps must be a list/);
		// A cyclic value is not JSON.
		const loop: Record<string, unknown> = minimal();
		loop.self = loop;
		refused(loop, /not JSON/);
		// A course with no lessons, and a lesson with no body, are fine.
		const ok = parseCoursePack(minimal({ author: undefined, courses: [{ title: "C" }, { title: "D", lessons: [{ title: "L" }] }] }));
		assert.equal(ok.author, "");
		assert.deepEqual(ok.courses, [
			{ title: "C", description: "", lessons: [] },
			{ title: "D", description: "", lessons: [{ title: "L", body: "" }] },
		]);
	});

	console.log(`training-pack: ok (${n})`);
}

void main();
