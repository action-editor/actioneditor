import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { matchHelpFacts } from "../lib/help/knowledge";
import { publicSite, setPublicSite } from "../lib/site/public-site";

const ROOT = process.cwd();

test("ripple-delete questions match the product fact", () => {
	for (const query of [
		"what is ripple delete",
		"What's the difference between delete and ripple delete?",
		"delete vs ripple",
		"does delete leave a gap",
		"ripple-delete the hole",
	]) {
		const hits = matchHelpFacts(query);
		assert.equal(hits.length, 1, query);
		assert.equal(hits[0].id, "delete-vs-ripple");
		assert.match(hits[0].answer, /same track/i);
	}
});

test("the fact about HighLevel workflows names this site, whose own price a paid run has", () => {
	const answer = () => matchHelpFacts("how do HighLevel workflows work here")[0].answer;
	const product = publicSite();
	const before = answer();
	assert.match(before, /HighLevel then charges Action Editor's price for each finished run/);
	setPublicSite({ ...product, name: "Example Video" });
	try {
		assert.equal(answer().replaceAll("Example Video", "Action Editor"), before);
		assert.doesNotMatch(answer(), /Action Editor/);
	} finally {
		setPublicSite(product);
	}
});

test("product lab questions match the product fact", () => {
	for (const query of [
		"what is product lab",
		"Product Lab listing kit",
		"how do I make a $17 digital product",
		"is mini membership a paywall product",
	]) {
		const hits = matchHelpFacts(query);
		assert.ok(hits.some((h) => h.id === "product-lab"), query);
	}
});

test("motion graphics questions match their facts first", () => {
	const cases: Array<[string, string[]]> = [
		["motion-look", ["what's a look", "what is a look", "which look should I pick", "change the project look", "explain the look dropdown", "what does the punchy look do"]],
		["motion-section", ["what is the motion section", "where is the motion section", "what are the motion knobs", "what does the enter knob do", "what does save as my graphic do"]],
		["graphics-panel", ["where is the graphics panel", "where is the motion graphics panel", "open the graphics library", "how do I add a lower third", "where do I find motion graphics"]],
		["graphics-density", ["what is graphics density", "set the graphics density to heavy", "what does density mean for motion graphics", "light vs heavy graphics"]],
	];
	for (const [id, queries] of cases) {
		for (const query of queries) {
			const hits = matchHelpFacts(query);
			assert.ok(hits.length >= 1, `${query} matched nothing`);
			assert.equal(hits[0].id, id, query);
		}
	}
});

test("ordinary delete edits do not look like the glossary question", () => {
	for (const query of [
		"delete the second clip",
		"delete this project",
		"remove the pipeline",
		"how do I split a clip",
		"look at the second clip",
		"make the motion smoother",
		"this looks wrong",
		"add a graphic",
	]) {
		assert.equal(matchHelpFacts(query).length, 0, query);
	}
});

test("Help and the director actually read the facts", () => {
	const hub = readFileSync(
		join(ROOT, "packages/actioneditor-editor/tour/TourHub.tsx"),
		"utf8",
	);
	assert.match(hub, /matchHelpFacts/);
	const interpreter = readFileSync(
		join(ROOT, "lib/ai-director/interpreter.ts"),
		"utf8",
	);
	assert.match(interpreter, /matchHelpFacts/);
	const answer = readFileSync(join(ROOT, "lib/ai-director/answer.ts"), "utf8");
	assert.match(answer, /matchHelpFacts/);
	const deepDive = readFileSync(
		join(ROOT, "packages/actioneditor-editor/tour/tour-hub-steps/editor-deep-dive-steps.ts"),
		"utf8",
	);
	assert.match(deepDive, /Delete and Ripple Delete/);
});

test("keyboard timeline questions match the product fact", () => {
	for (const query of [
		"can I use the timeline with a keyboard",
		"how do I move a clip without the mouse",
		"does the timeline work with a screen reader",
		"keyboard shortcut to nudge a clip",
		"is the editor keyboard accessible",
	]) {
		const hits = matchHelpFacts(query);
		assert.deepEqual(hits.map((h) => h.id), ["timeline-keyboard"], query);
		assert.match(hits[0].answer, /Shift\+F10/);
	}
	assert.deepEqual(matchHelpFacts("what is ripple delete").map((h) => h.id), ["delete-vs-ripple"]);
});
