import assert from "node:assert/strict";
import test from "node:test";
import {
	hashtagsFrom,
	postCopyFromIdea,
	postCopyFromTexts,
	postCopyText,
	textsInEdit,
	titleHashtag,
} from "../lib/bulk-generate/local-post-copy";
import { ideaTemplate } from "../lib/pipeline/agent/local-idea-template";

const IDEA = {
	title: "Hiring Your First Engineer",
	hook: "Most first hires fail before the interview starts.",
	points: ["Write a scorecard before posting the job", "Use a paid take-home task capped at four hours", "Call references the candidate did not list"],
	caption: "Hire on evidence, not gut feel. Grab the free checklist",
};

test("hashtags come from the words a text uses most, without filler words", () => {
	assert.deepEqual(hashtagsFrom("Feedback within 48 hours. Feedback in private. Praise in public.", 3), ["#feedback", "#private", "#praise"]);
	assert.deepEqual(hashtagsFrom("the and with your"), []);
	assert.equal(titleHashtag("Hiring Your First Engineer"), "#HiringYourFirstEngineer");
	assert.equal(titleHashtag("A title that is much too long to be a tag"), null);
	// Accented letters stay: this title was posted as "#DucationFinanciRe".
	assert.equal(titleHashtag("Éducation financière"), "#ÉducationFinancière");
	assert.equal(titleHashtag("चाय की दुकान"), null);
	assert.deepEqual(hashtagsFrom("La crème brûlée, une crème légère", 2), ["#crème", "#brûlée"]);
});

test("an idea's post: its title, its caption as the description, and hashtags", () => {
	const copy = postCopyFromIdea(IDEA);
	assert.equal(copy.title, "Hiring Your First Engineer");
	assert.equal(copy.description, IDEA.caption);
	assert.equal(copy.hashtags[0], "#HiringYourFirstEngineer");
	assert.ok(copy.hashtags.length >= 3 && copy.hashtags.length <= 5, copy.hashtags.join(" "));
	assert.ok(copy.hashtags.every((t) => /^#\w+$/.test(t)));
});

test("any other template: its text in timeline order makes the title and description", () => {
	const copy = postCopyFromTexts("row 1 · 9:16", ["Spring Sale", "https://cdn.example.com/a.png", "#ff0000", "Everything 20% off this weekend", "Spring Sale", "12"]);
	assert.equal(copy.title, "Spring Sale");
	assert.equal(copy.description, "Everything 20% off this weekend");
	assert.ok(copy.hashtags.includes("#SpringSale"));
	assert.equal(postCopyFromTexts("row 1", []).title, "row 1");
});

test("the texts of a compiled template are read back in the order they play", () => {
	const t = ideaTemplate({ ...IDEA, source: "d", from: "model", ctaLine: "Grab the free checklist" }, "9:16");
	const texts = textsInEdit(t.edit);
	assert.equal(texts[0], IDEA.title);
	assert.ok(texts.includes(IDEA.hook));
	assert.ok(texts.indexOf(IDEA.points[0]) < texts.indexOf(IDEA.points[2]));
	assert.ok(texts.includes("Grab the free checklist"));
	const copy = postCopyFromTexts("x", texts);
	assert.equal(copy.title, IDEA.title);
	assert.match(copy.description, /Most first hires fail/);
});

test("row values override the template's defaults", () => {
	const edit = {
		merge: [{ find: "{{ HEADLINE }}", replace: "Default headline" }],
		timeline: { tracks: [{ clips: [{ start: 0, asset: { type: "text", text: "{{ HEADLINE }}" } }] }] },
	};
	assert.deepEqual(textsInEdit(edit), ["Default headline"]);
	assert.deepEqual(textsInEdit(edit, { HEADLINE: "Row headline" }), ["Row headline"]);
});

test("a field's name is spelled one way, and a hidden track shows nothing", () => {
	const clip = (start: number, text: unknown, track?: Record<string, unknown>) => ({ clips: [{ start, asset: { type: "text", text }, ...(track ? { openreelTrack: track } : {}) }] });
	const edit = {
		merge: [{ find: "FIRST_LINE", replace: "Read me first" }],
		timeline: { tracks: [clip(4, "Seen", { hidden: false }), clip(2, "Not seen", { hidden: true }), clip(0, "{{ first_line }}"), clip(1, { odd: true }), clip(3, "{{ GONE }}")] },
	};
	assert.deepEqual(textsInEdit(edit), ["Read me first", "Seen"]);
	assert.deepEqual(textsInEdit(edit, { "First line": "From the row" }), ["From the row", "Seen"]);
	assert.deepEqual(textsInEdit(null), []);
});

test("a video that shows no text is listed by its row, which makes no hashtag", () => {
	assert.deepEqual(postCopyFromTexts("row 1", ["https://cdn.example.com/v.mp4"]), { title: "row 1", description: "", hashtags: [] });
	assert.deepEqual(postCopyFromTexts("Maria", []), { title: "Maria", description: "", hashtags: ["#Maria"] });
});

test("copy text for the clipboard", () => {
	assert.equal(postCopyText({ title: "T", description: "D", hashtags: ["#a", "#b"] }), "T\n\nD\n\n#a #b");
});
