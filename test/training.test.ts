/**
 * Training: who may open a lesson,
 * the first-lesson-free default, posted tour steps and videos, search words,
 * and the safe Markdown lessons are written in.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { embedFor, embedSrc, markdownPlainText, parseInline, parseLessonMarkdown, safeUrl } from "@/lib/training/markdown";
import {
	canListLesson,
	canOpenLesson,
	defaultLessonAccess,
	parseLessonVideo,
	parseTourSteps,
	publicLessonVideo,
	tableMissing,
	trainingSearchQuery,
} from "@/lib/training/types";
import { ALL_ACCESS, addUnlocks, NO_ACCESS } from "@/lib/access/types";
import { schemaHasRls, schemaPrivileges } from "./helpers/schema-sql";

const COURSE = "33333333-3333-4333-8333-333333333333";
const OTHER_COURSE = "44444444-4444-4444-8444-444444444444";
const guest = { userId: null, owner: false, access: NO_ACCESS };
const buyer = { userId: "u", owner: false, access: addUnlocks(NO_ACCESS, ["training:all"]) };
const owner = { userId: "o", owner: true, access: ALL_ACCESS };
const pub = { id: COURSE, published: true };
const draft = { id: COURSE, published: false };

// A product for one course opens that course's locked lessons only; community:all opens none.
{
	const one = { userId: "x", owner: false, access: addUnlocks(NO_ACCESS, [`course:${COURSE}`]) };
	assert.equal(canOpenLesson(one, { access: "locked", published: true }, pub), true);
	assert.equal(canOpenLesson(one, { access: "locked", published: true }, { ...pub, id: OTHER_COURSE }), false);
	const boards = { userId: "x", owner: false, access: addUnlocks(NO_ACCESS, ["community:all"]) };
	assert.equal(canOpenLesson(boards, { access: "locked", published: true }, pub), false);
}

// Who opens what: free to anyone, locked to owners and unlock holders, drafts to owners only.
{
	assert.equal(canOpenLesson(guest, { access: "free", published: true }, pub), true);
	assert.equal(canOpenLesson(guest, { access: "locked", published: true }, pub), false);
	assert.equal(canOpenLesson(buyer, { access: "locked", published: true }, pub), true);
	assert.equal(canOpenLesson(buyer, { access: "free", published: false }, pub), false);
	assert.equal(canOpenLesson(buyer, { access: "free", published: true }, draft), false);
	assert.equal(canOpenLesson(owner, { access: "locked", published: false }, draft), true);
	assert.equal(canListLesson(guest, draft, pub), false);
	assert.equal(canListLesson(guest, pub, pub), true);
	assert.equal(canListLesson(owner, draft, draft), true);
}

// The first lesson of each course is free, the rest locked.
{
	assert.equal(defaultLessonAccess(0), "free");
	assert.equal(defaultLessonAccess(1), "locked");
	assert.equal(defaultLessonAccess(9), "locked");
}

// Tour steps: empty ones dropped, bad anchors become a centred step, at most 40.
{
	const steps = parseTourSteps([
		{ anchor: "new-pipeline-btn", title: "Make one", text: "Click here", position: "right" },
		{ anchor: "x\"]; alert(1)", title: "Odd", text: "" },
		{ title: "", text: "" },
		"nope",
		{ anchor: "rail", title: "No position" },
	]);
	assert.deepEqual(steps, [
		{ anchor: "new-pipeline-btn", title: "Make one", text: "Click here", position: "right" },
		{ anchor: null, title: "Odd", text: "", position: "center" },
		{ anchor: "rail", title: "No position", text: "", position: "bottom" },
	]);
	assert.equal(parseTourSteps(Array.from({ length: 50 }, () => ({ title: "t" }))).length, 40);
	assert.deepEqual(parseTourSteps("x"), []);
}

// Videos: an https link or a stored file; the page never sees where the file is kept.
{
	assert.deepEqual(parseLessonVideo({ url: "https://youtu.be/abcdefghijk" }), { url: "https://youtu.be/abcdefghijk" });
	assert.equal(parseLessonVideo({ url: "javascript:alert(1)" }), null);
	assert.equal(parseLessonVideo({ connection_id: "c" }), null);
	const file = parseLessonVideo({
		connection_id: "c",
		owner_user_id: "o",
		provider: "huggingface",
		ref: { bucket: "me/private", path: "training/a.mp4" },
		name: "a.mp4",
		content_type: "video/mp4",
		size: 10,
	});
	assert.ok(file && !("url" in file));
	const shown = publicLessonVideo(file);
	assert.deepEqual(shown, { file: { name: "a.mp4", content_type: "video/mp4" } });
	assert.ok(!JSON.stringify(shown).includes("private"));
}

// Search words become a prefix query; nothing to search gives null.
{
	assert.equal(trainingSearchQuery("Hook  ideas!"), "hook:* & ideas:*");
	assert.equal(trainingSearchQuery("  ,; "), null);
	assert.equal(trainingSearchQuery("a' | b & c"), "a:* & b:* & c:*");
	assert.equal(trainingSearchQuery("café 動画"), "café:* & 動画:*");
}

// Links: only http(s), mailto and site paths; images only http(s) or site paths.
{
	assert.equal(safeUrl("javascript:alert(1)"), null);
	assert.equal(safeUrl("data:text/html,x"), null);
	assert.equal(safeUrl("https://example.com/a"), "https://example.com/a");
	assert.equal(safeUrl("/workspace"), "/workspace");
	assert.equal(safeUrl("//evil.example"), null);
	assert.equal(safeUrl("mailto:a@b.c", "image"), null);
}

// Embeds: YouTube (no-cookie), Vimeo and video files; anything else is not an embed.
{
	assert.equal(embedSrc(embedFor("https://www.youtube.com/watch?v=dQw4w9WgXcQ")!), "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
	assert.equal(embedSrc(embedFor("https://youtu.be/dQw4w9WgXcQ")!), "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ");
	assert.equal(embedSrc(embedFor("https://vimeo.com/123456789")!), "https://player.vimeo.com/video/123456789");
	assert.deepEqual(embedFor("https://cdn.example.com/a.mp4"), { kind: "file", url: "https://cdn.example.com/a.mp4" });
	assert.equal(embedFor("https://example.com/page"), null);
	assert.equal(embedFor("javascript:alert(1)"), null);
}

// Markdown: headings, lists, quotes, code, images, embeds; HTML stays text.
{
	const blocks = parseLessonMarkdown(
		[
			"# Title",
			"",
			"Some **bold** and *em* with [a link](https://example.com) and `code`.",
			"",
			"- one",
			"- two",
			"",
			"1. first",
			"2. second",
			"",
			"> quoted",
			"",
			"```",
			"<b>raw</b>",
			"```",
			"",
			"---",
			"",
			"![alt](https://example.com/a.png)",
			"",
			"https://youtu.be/dQw4w9WgXcQ",
			"",
			"<script>alert(1)</script>",
		].join("\n"),
	);
	assert.deepEqual(
		blocks.map((b) => b.t),
		["heading", "p", "list", "list", "quote", "code", "rule", "image", "embed", "p"],
	);
	const last = blocks.at(-1);
	assert.ok(last?.t === "p" && last.c.every((n) => n.t === "text"));
	const inline = parseInline("[bad](javascript:alert(1)) **x**");
	assert.ok(!inline.some((n) => n.t === "link"));
	assert.ok(inline.some((n) => n.t === "strong"));
	assert.equal(markdownPlainText("# Hi\n\n**Bold** [link](https://x.com)"), "Hi Bold link");
}

// The lesson view draws blocks as React elements, never as HTML.
{
	for (const f of ["LessonBody.tsx", "LessonView.tsx", "TrainingPanel.tsx", "TrainingRailItems.tsx"]) {
		const src = readFileSync(new URL(`../packages/actioneditor-editor/training/${f}`, import.meta.url), "utf8");
		assert.ok(!src.includes("dangerouslySetInnerHTML"), `${f} sets HTML`);
	}
}

// The schema keeps the tables server-only, like every other table.
{
	for (const t of ["training_courses", "training_lessons", "training_progress"]) {
		assert.ok(schemaHasRls(t), `${t} has no RLS`);
		assert.equal(schemaPrivileges(t), `GRANT ALL ON TABLE "public"."${t}" TO "service_role";`, `${t} is granted to more than the server`);
	}
}

console.log("training: ok");

// Before the database update a site has no training tables: no courses, not an error.
{
	assert.equal(tableMissing({ code: "42P01" }), true);
	assert.equal(tableMissing({ code: "PGRST205" }), true);
	assert.equal(tableMissing({ code: "23505" }), false);
	console.log("training: missing tables ok");
}
