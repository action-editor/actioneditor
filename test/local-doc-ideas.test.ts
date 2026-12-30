import assert from "node:assert/strict";
import test from "node:test";
import {
	checkIdea,
	distinctSentences,
	docIdeaSettingsFromPipeline,
	docIdeaText,
	docSections,
	type DocIdeasComplete,
	type DocIdeaSettings,
	fitText,
	generateDocIdeas,
	echoesInstructions,
	endSentence,
	ideaSchema,
	isSpeech,
	linesFor,
	promptText,
	MAX_LOCAL_DOC_IDEAS,
	outlineSectionIdea,
	pickSections,
	plainSectionTitle,
	pointsForSeconds,
	sectionCharBudget,
	sectionPrompt,
	targetSeconds,
	unknownPeople,
	unsupportedFigures,
} from "../lib/pipeline/agent/local-doc-ideas";

/* Fixtures: the two documents used in the browser tests. */
const HABITS = {
	name: "remote-team-habits.txt",
	text: `# Five Habits of Productive Remote Teams

Remote teams that thrive share a few habits. First, they write things down: decisions live in a shared doc, not in someone's memory. Second, they protect focus time with no-meeting blocks every afternoon. Third, they over-communicate status with a short daily written check-in instead of a standup call. Fourth, they set clear response-time expectations, for example four hours for chat and one day for email. Fifth, they meet in person once a quarter to build trust.

Teams that adopted these five habits reported shipping 30 percent more features and lower burnout in a 2025 internal survey.`,
};

const filler = (t: string) =>
	Array.from(
		{ length: 14 },
		(_, i) => `Note ${i + 1} on ${t}: teams reviewed this area in the quarterly retro and kept notes for the wiki so new hires can follow the reasoning later.`,
	).join(" ");
const GUIDE = {
	name: "manager-field-guide.md",
	text: `# Field Guide for New Managers

## Section A: Running one-on-ones
Hold a 30-minute one-on-one every week. Let the report set the agenda. Write down one commitment each side makes. ${filler("one-on-ones")}

## Section B: Giving feedback
Give feedback within 48 hours. Describe the situation, the behavior and the impact. Praise in public, correct in private. ${filler("feedback")}

## Section C: Hiring your first engineer
Write a scorecard before posting the job. Use a paid take-home task capped at four hours. Call two references who were not listed by the candidate. ${filler("hiring")}`,
};

const BASE: DocIdeaSettings = { count: 5, cta: null, contextTokens: 2048 };

/** A fake model that answers from a function of the prompt, and records prompts. */
function fakeModel(answer: (prompt: string, n: number) => unknown) {
	const prompts: string[] = [];
	const opts: Parameters<DocIdeasComplete>[1][] = [];
	let n = 0;
	const complete: DocIdeasComplete = async (prompt, o) => {
		prompts.push(prompt);
		opts.push(o);
		const a = answer(prompt, n++);
		if (a instanceof Error) throw a;
		return typeof a === "string" ? a : JSON.stringify(a);
	};
	return { complete, prompts, opts };
}

const sectionOf = (prompt: string) => prompt.match(/Section: (.+)/)?.[1] ?? "";

/* ── Sections ── */

test("a short document is one section, so one idea, whatever Ideas per run says", () => {
	assert.equal(docSections(HABITS).length, 1);
	assert.equal(pickSections([HABITS], 5).sections.length, 1);
});

test("headings become sections; Ideas per run caps them; two documents take turns", () => {
	const s = docSections(GUIDE);
	assert.deepEqual(s.map((x) => x.title), ["Section A: Running one-on-ones", "Section B: Giving feedback", "Section C: Hiring your first engineer"]);
	assert.equal(pickSections([GUIDE], 2).sections.length, 2);
	const mixed = pickSections([GUIDE, HABITS], 2).sections;
	assert.deepEqual(mixed.map((x) => x.docName), [GUIDE.name, HABITS.name]);
	assert.ok(pickSections([GUIDE], 50).sections.length <= MAX_LOCAL_DOC_IDEAS);
});

test("sections used before are skipped, as the server's plannedItemIds are", () => {
	const first = pickSections([GUIDE], 2);
	const second = pickSections([GUIDE], 2, first.sections.map((s) => s.id));
	assert.equal(second.skippedUsed, 2);
	assert.deepEqual(second.sections.map((s) => s.title), ["Section C: Hiring your first engineer"]);
	assert.equal(docSections(GUIDE)[0].id, docSections(GUIDE)[0].id, "ids are stable");
});

/* ── Prompt sizing ── */

test("the prompt fits the model's window: a 2k model gets far less text than an 8k one", () => {
	const small = sectionCharBudget(2048, 4);
	const big = sectionCharBudget(8192, 4);
	assert.ok(small < 4500 && small >= 600, `small=${small}`);
	assert.ok(big > small * 3);
	const long = "A sentence about the topic. ".repeat(400);
	const prompt = sectionPrompt({ id: "x", docName: "d", title: "T", text: long }, BASE);
	// prompt tokens (3 chars each, conservatively) plus the answer fit a 2k window
	assert.ok(prompt.length / 3 + 320 <= 2048, `prompt chars ${prompt.length}`);
	assert.ok(fitText(long, 500).endsWith("."));
});

/* ── Settings → prompt ── */

test("video length sets the seconds and the number of points", () => {
	assert.equal(targetSeconds({ min: 8, max: 90 }), 49);
	assert.equal(targetSeconds({ min: 15, max: 30 }), 23);
	assert.equal(targetSeconds({ min: 60, max: 180 }), 60);
	assert.equal(pointsForSeconds(23), 2);
	assert.equal(pointsForSeconds(49), 4);
	assert.equal(pointsForSeconds(60), 5);
	const p = sectionPrompt(docSections(HABITS)[0], { ...BASE, lengthSec: { min: 15, max: 30 } });
	assert.match(p, /23-second/);
	assert.match(p, /points: 2 short slide lines/);
});

test("From documents: AI storyline asks for generated scenes, about one per 6 seconds", () => {
	const p = sectionPrompt(docSections(HABITS)[0], { ...BASE, treatment: "storyline", lengthSec: { min: 15, max: 30 } });
	assert.match(p, /23-second video made of AI-generated scenes/);
	assert.match(p, /points: 4 scenes in order/);
	assert.match(p, /describing a picture/);
	assert.doesNotMatch(p, /slide lines/);
	assert.equal(linesFor({ treatment: "storyline", lengthSec: { min: 8, max: 90 } }), 5);
	assert.equal(linesFor({ treatment: "slideshow", lengthSec: { min: 15, max: 30 } }), 2);
});

test("a model title keeps the topic, not the document's \"Section B:\" label", () => {
	const r = checkIdea(JSON.stringify({ ...good, title: "Section B: Giving Feedback" }), SEC, BASE);
	assert.equal(r.idea?.title, "Giving Feedback");
});

test("claim strength line is passed; the standard level adds nothing", () => {
	const careful = docIdeaSettingsFromPipeline({ agent: { claimStrength: 1 } as never });
	const standard = docIdeaSettingsFromPipeline({ agent: { claimStrength: 3 } as never });
	const bold = docIdeaSettingsFromPipeline({ agent: { claimStrength: 5 } as never });
	const sec = docSections(HABITS)[0];
	assert.match(sectionPrompt(sec, careful), /Tone: most careful/);
	assert.doesNotMatch(sectionPrompt(sec, standard), /Tone:/);
	assert.match(sectionPrompt(sec, bold), /Tone: boldest/);
	// The footage lines carry a named example ("Igor says…") that the 0.6B model copied.
	for (const lvl of [1, 2, 3, 4, 5]) {
		const p = sectionPrompt(sec, docIdeaSettingsFromPipeline({ agent: { claimStrength: lvl } as never }));
		assert.doesNotMatch(p, /Igor|speaker/);
	}
});

test("call to action: None means none; the message is guidance, not caption text; custom is the text", () => {
	const none = docIdeaSettingsFromPipeline({ agent: { cta: {} } as never });
	assert.equal(none.cta, null);
	assert.match(sectionPrompt(docSections(HABITS)[0], none), /No call to action/);

	const comment = docIdeaSettingsFromPipeline({
		agent: { cta: { kind: "comment", commentWord: "HABITS", message: "Ask viewers which habit they will try first" } } as never,
	});
	assert.deepEqual(comment.cta, { line: "Comment HABITS", instruction: "Ask viewers which habit they will try first" });
	const p = sectionPrompt(docSections(HABITS)[0], comment);
	assert.match(p, /End the caption with exactly: Comment HABITS/);
	assert.match(p, /Guidance for the call to action \(do not copy it word for word\): Ask viewers/);

	const custom = docIdeaSettingsFromPipeline({ agent: { cta: { kind: "custom", message: "Grab the free checklist" } } as never });
	assert.deepEqual(custom.cta, { line: "Grab the free checklist", instruction: undefined });

	const site = docIdeaSettingsFromPipeline({ agent: { cta: { kind: "visit_website", url: "https://acme.test/x" } } as never });
	assert.equal(site.cta?.line, "Visit the website — https://acme.test/x");
});

test("Ideas per run comes from the brand budget, then the legacy count", () => {
	assert.equal(docIdeaSettingsFromPipeline({ agent: { brandIdeasPerRun: 2, ideasPerRun: 9 } as never }).count, 2);
	assert.equal(docIdeaSettingsFromPipeline({ agent: { brandIdeasPerRun: 0, ideasPerRun: 3 } as never }).count, 3);
});

/* ── Checking answers ── */

const SEC = docSections(HABITS)[0];
const good = {
	title: "Write It Down",
	hook: "Your best decisions vanish in chat.",
	points: ["Decisions live in a shared doc", "Protect afternoon focus blocks", "Post a daily written check-in", "Meet in person each quarter"],
	caption: "Remote teams that write things down move faster.",
};

test("figures the section does not contain are caught: rejected in title/hook, dropped from points, caption rebuilt", () => {
	assert.deepEqual(unsupportedFigures("30% more features in 2025", HABITS.text), []);
	assert.deepEqual(unsupportedFigures("5 habits, once a quarter", HABITS.text), [], "five → 5 is allowed");
	assert.deepEqual(unsupportedFigures("A 30-minute break schedule", "no figures here"), ["30"]);
	assert.deepEqual(unsupportedFigures("3 hours", "We met at 30 Main St in 2023"), ["3"], "a figure inside another figure does not count");

	const badHook = checkIdea(JSON.stringify({ ...good, hook: "Teams ship 45% faster." }), SEC, BASE);
	assert.equal(badHook.idea, null);
	assert.match(badHook.problems.join(), /hook has figures/);

	const badPoint = checkIdea(JSON.stringify({ ...good, points: [...good.points.slice(0, 3), "Take a 15-minute break after lunch"] }), SEC, BASE);
	assert.ok(badPoint.idea);
	assert.ok(!badPoint.idea.points.some((p) => p.includes("break")));

	const badCaption = checkIdea(JSON.stringify({ ...good, caption: "Follow for more | 2025 Survey | 45% Higher Shipping" }), SEC, BASE);
	assert.equal(badCaption.idea?.caption, good.hook);
});

test("captions: no CTA when None, the CTA line appended when set, the guidance stripped if echoed", () => {
	const none = checkIdea(JSON.stringify({ ...good, caption: "Write it down. Follow for more" }), SEC, BASE);
	assert.equal(none.idea?.caption, "Write it down.");

	const cta = { line: "Comment HABITS", instruction: "Ask viewers which habit they will try first" };
	const echoed = checkIdea(JSON.stringify({ ...good, caption: "Write it down. Comment HABITS — Ask viewers which habit they will try first" }), SEC, { ...BASE, cta });
	assert.equal(echoed.idea?.caption, "Write it down. Comment HABITS");

	const missing = checkIdea(JSON.stringify(good), SEC, { ...BASE, cta });
	assert.ok(missing.idea?.caption.endsWith("Comment HABITS"));
});

test("list markers, made-up links and duplicate points are cleaned; points follow the length", () => {
	const raw = JSON.stringify({
		...good,
		hook: "Read the guide at https://made-up.example.com now",
		points: ["1. Decisions live in a shared doc", "- Decisions live in a shared doc!", "• Protect focus blocks", "Daily written check-in"],
	});
	const r = checkIdea(raw, SEC, { ...BASE, lengthSec: { min: 15, max: 30 } });
	assert.ok(r.idea);
	assert.equal(r.idea.hook, "Read the guide at now");
	assert.deepEqual(r.idea.points, ["Decisions live in a shared doc", "Protect focus blocks"]);
	assert.equal(r.idea.durationSec, 23);
});

test("an idea shows no Markdown marks: its caption is the post's text", () => {
	const marked = { title: "**Write** It Down", hook: "Your *best* decisions vanish in chat.", points: ["**Decisions** live in a shared doc", ...good.points.slice(1)], caption: "Remote teams that **write things down** move faster." };
	assert.deepEqual(checkIdea(JSON.stringify(marked), SEC, BASE).idea, checkIdea(JSON.stringify(good), SEC, BASE).idea);
});

test("an idea that repeats an earlier one is rejected", () => {
	const first = checkIdea(JSON.stringify(good), SEC, BASE).idea!;
	const again = checkIdea(JSON.stringify({ ...good, title: "Write it all down" }), SEC, BASE, [first]);
	assert.equal(again.idea, null);
	assert.match(again.problems.join(), /repeats/);
});

test("no JSON, or too few points, is rejected", () => {
	assert.equal(checkIdea("Sure! Here is an idea.", SEC, BASE).idea, null);
	assert.equal(checkIdea(JSON.stringify({ ...good, points: ["only one"] }), SEC, BASE).idea, null);
});

test("the grammar forbids empty or run-on points (Qwen 3 0.6B sent [\"\",\"\",\"\"])", () => {
	const schema = ideaSchema(4) as { properties: { points: { items: { minLength: number; maxLength: number }; maxItems: number } } };
	assert.equal(schema.properties.points.items.minLength, 4);
	assert.equal(schema.properties.points.items.maxLength, 110);
	assert.equal(schema.properties.points.maxItems, 4);
	const empty = checkIdea(JSON.stringify({ ...good, points: ["", "", "", ""] }), SEC, BASE);
	assert.equal(empty.idea, null);
});

test("the model reads the section without boilerplate; a point that repeats the hook is dropped", () => {
	const text = promptText(docSections(GUIDE)[1].text);
	assert.match(text, /Give feedback within 48 hours/);
	assert.doesNotMatch(text, /quarterly retro/);
	assert.match(sectionPrompt(docSections(GUIDE)[1], BASE), /Praise in public/);
	assert.doesNotMatch(sectionPrompt(docSections(GUIDE)[1], BASE), /quarterly retro/);
	const r = checkIdea(JSON.stringify({ ...good, points: [good.hook, ...good.points] }), SEC, BASE);
	assert.ok(r.idea && !r.idea.points.includes(good.hook));
});

test("regression, live run B (claim 1, storyline): copied example names, instruction echoes, speech as scenes", () => {
	const guideA = docSections(GUIDE)[0];
	const storyline: DocIdeaSettings = { ...BASE, treatment: "storyline", lengthSec: { min: 15, max: 30 }, cta: { line: "Comment HABITS" } };
	// Exactly what Qwen 3 0.6B returned.
	const raw = JSON.stringify({
		title: "At Most 8 Words",
		hook: "Igor says, 'We commit to 30 minutes of one-on-ones each week. Let the report set the agenda.'",
		points: ["Igor says, 'We commit to 30 minutes of one-on-ones each week.'", "Igor says, 'One commitment each side makes.'"],
		caption: "Igor says, 'Habits.'",
	});
	const r = checkIdea(raw, guideA, storyline);
	assert.equal(r.idea, null);
	const why = r.problems.join("; ");
	assert.match(why, /title has figures not in the section \(8\)/, "8 only appears in the boilerplate the model never saw");
	assert.match(why, /title repeats the instructions/);
	assert.match(why, /hook names people the section does not \(Igor\)/);

	assert.ok(isSpeech("Igor says, 'One commitment each side makes.'"));
	assert.ok(!isSpeech("A manager and an engineer talk at a desk with a notebook"));
	const scenes = checkIdea(
		JSON.stringify({
			title: "Weekly one-on-ones",
			hook: "The best meeting of your week is the one your report runs.",
			points: ["A manager and an engineer sit at a desk with a notebook", "'Let the report set the agenda,' she says", "Two people shake hands over a written list"],
			caption: "Hold one-on-ones every week and let the report lead.",
		}),
		guideA,
		storyline,
	);
	assert.deepEqual(scenes.idea?.points, ["A manager and an engineer sit at a desk with a notebook", "Two people shake hands over a written list"]);
	assert.ok(scenes.idea?.caption.endsWith("Comment HABITS"));
});

test("a caption with nothing in it but the CTA falls back to the hook", () => {
	const r = checkIdea(JSON.stringify({ ...good, caption: "Habits. Comment HABITS" }), SEC, { ...BASE, cta: { line: "Comment HABITS" } });
	assert.equal(r.idea?.caption, `${good.hook} Comment HABITS`);
});

test("appending the CTA keeps a question a question (live run D)", () => {
	const cta = { line: "Grab the free checklist" };
	const r = checkIdea(JSON.stringify({ ...good, caption: "Are you ready to build something meaningful every week?" }), SEC, { ...BASE, cta });
	assert.equal(r.idea?.caption, "Are you ready to build something meaningful every week? Grab the free checklist");
	assert.equal(endSentence("Write it down"), "Write it down.");
	assert.equal(endSentence("Write it down!"), "Write it down!");
});

test("people the section does name are fine", () => {
	assert.deepEqual(unknownPeople("Maya says decisions belong in a doc", "Maya, our lead, keeps decisions in a doc."), []);
	assert.ok(echoesInstructions("At most 8 words"));
	assert.ok(!echoesInstructions("Write it down"));
});

/* ── Fallback ── */

test("fallback drops boilerplate and uses the section heading", () => {
	const lines = distinctSentences(docSections(GUIDE)[2].text);
	assert.ok(!lines.some((l) => l.startsWith("Note ")), lines.join(" / "));
	assert.equal(plainSectionTitle("Section C: Hiring your first engineer"), "Hiring your first engineer");
	const idea = outlineSectionIdea(docSections(GUIDE)[2], { ...BASE, cta: { line: "Follow for more" } })!;
	assert.equal(idea.title, "Hiring your first engineer");
	assert.equal(idea.hook, "Write a scorecard before posting the job.");
	assert.deepEqual(idea.points, ["Use a paid take-home task capped at four hours.", "Call two references who were not listed by the candidate."]);
	assert.equal(idea.caption, "Write a scorecard before posting the job. Follow for more");
	assert.equal(idea.from, "outline");
});

/* ── Whole runs ── */

test("run: one call per section, retry once on a bad answer, then fall back", async () => {
	const m = fakeModel((prompt) => {
		const s = sectionOf(prompt);
		if (s.includes("Section A")) return { title: "Weekly one-on-ones", hook: "Your report should run the meeting.", points: ["Thirty minutes every week", "The report sets the agenda", "One commitment each"], caption: "Hold one-on-ones weekly." };
		if (s.includes("Section B")) return prompt.includes("not usable") ? { title: "Feedback fast", hook: "Wait a week and it lands as blame.", points: ["Within 48 hours", "Situation, behavior, impact"], caption: "Give it fast." } : "not json";
		return new Error("out of memory");
	});
	const r = await generateDocIdeas({ docs: [GUIDE], settings: { ...BASE, count: 3 }, complete: m.complete });
	assert.deepEqual(r.ideas.map((i) => i.from), ["model", "model", "outline"]);
	assert.equal(m.prompts.length, 1 + 2 + 2);
	assert.equal(m.opts[2].temperature, 0.3, "the retry is cooler");
	assert.equal(r.usedSectionIds.length, 3);
	assert.ok(r.rejected.length >= 3);
	for (const p of m.prompts) assert.ok(p.length < 5200, `prompt ${p.length} chars`);
});

test("run: a short document with Ideas per run 5 gives one idea, not five near-copies", async () => {
	const m = fakeModel(() => good);
	const r = await generateDocIdeas({ docs: [HABITS], settings: BASE, complete: m.complete });
	assert.equal(r.ideas.length, 1);
	assert.equal(m.prompts.length, 1);
});

test("run: a second run continues with the sections not yet used", async () => {
	const m = fakeModel((prompt) => ({ ...good, title: sectionOf(prompt), hook: `About ${sectionOf(prompt)}` }));
	const one = await generateDocIdeas({ docs: [GUIDE], settings: { ...BASE, count: 2 }, complete: m.complete });
	const two = await generateDocIdeas({ docs: [GUIDE], settings: { ...BASE, count: 2, usedSectionIds: one.usedSectionIds }, complete: m.complete });
	assert.equal(two.ideas.length, 1);
	assert.equal(two.skippedUsed, 2);
	assert.match(two.ideas[0].sectionTitle ?? "", /Section C/);
});

test("copy text has the title, hook, points and caption", () => {
	const text = docIdeaText({ title: "T", hook: "H", points: ["p1", "p2"], caption: "C", source: "s", from: "model" });
	assert.equal(text, "T\n\nHook: H\n• p1\n• p2\n\nC");
});
