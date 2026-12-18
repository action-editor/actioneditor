import assert from "node:assert/strict";
import test from "node:test";
import type { LocalDocIdea } from "../lib/pipeline/agent/local-doc-ideas";
import { ideaSlides, ideaTemplate, ideaTemplateName } from "../lib/pipeline/agent/local-idea-template";

const IDEA: LocalDocIdea = {
	title: "Hiring your first engineer",
	hook: "Most first hires fail before the interview starts.",
	points: ["Write a scorecard before posting", "Paid take-home, four hours max", "Call references the candidate did not list"],
	caption: "Hire on evidence. Grab the free checklist",
	source: "manager-field-guide.md",
	sectionTitle: "Section C: Hiring your first engineer",
	durationSec: 49,
	treatment: "slideshow",
	ctaLine: "Grab the free checklist",
	from: "model",
};

/** Every text a template edit shows, from its clips and its merge defaults. */
function shownText(edit: Record<string, unknown>): string {
	const merge = (edit.merge as Array<{ find: string; replace: string }> | undefined) ?? [];
	let all = JSON.stringify((edit.timeline as Record<string, unknown>)?.tracks ?? []);
	for (const m of merge) all = all.split(m.find).join(m.replace);
	return all;
}

test("slides: title + hook, one per point, closing CTA", () => {
	const slides = ideaSlides(IDEA);
	assert.deepEqual(slides.map((s) => s.kind), ["title", "content", "content", "content", "outro"]);
	assert.equal(slides[0].heading, IDEA.title);
	assert.equal(slides[0].body, IDEA.hook);
	assert.equal(slides[4].heading, "Grab the free checklist");
});

test("no CTA slide when the pipeline's call to action is None", () => {
	const slides = ideaSlides({ ...IDEA, ctaLine: undefined });
	assert.equal(slides.at(-1)?.kind, "content");
});

test("the template shows the idea's words at the right size", () => {
	const t = ideaTemplate(IDEA, "9:16");
	const output = t.edit.output as { size?: { width: number; height: number }; format?: string };
	assert.deepEqual(output.size, { width: 1080, height: 1920 });
	assert.equal(output.format, "mp4");
	assert.equal(t.slideCount, 5);
	assert.ok(t.durationSec > 5 && t.durationSec < 120, `duration ${t.durationSec}`);
	const shown = shownText(t.edit);
	for (const line of [IDEA.title, IDEA.hook, ...IDEA.points, "Grab the free checklist"]) {
		assert.ok(shown.includes(line), `missing: ${line}`);
	}
	assert.equal(t.name, "Hiring your first engineer (9:16)");
	assert.equal(ideaTemplateName({ title: "x".repeat(100) }, "1:1").length, 70 + " (1:1)".length);
});

test("other sizes compile too", () => {
	for (const ratio of ["1:1", "16:9", "4:5"]) {
		const t = ideaTemplate(IDEA, ratio);
		const size = (t.edit.output as { size: { width: number; height: number } }).size;
		assert.ok(size.width > 0 && size.height > 0, ratio);
		assert.ok(shownText(t.edit).includes(IDEA.hook), ratio);
	}
});
