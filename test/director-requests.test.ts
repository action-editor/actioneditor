/**
 * What the Director makes of a message before a model is asked, and what it
 * makes of a model's word that nothing is left to do. Every sentence here was
 * read wrong, or came close to it, before 2026-12-30.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { detectIntentHeuristic } from "../lib/ai-director/intent";
import { asksHow, givesOrder, givesOrderAnywhere, politeOrder } from "../lib/ai-director/phrasing";
import { wantsNewSlideshow } from "../lib/ai-director/slide-deck";
import { nothingLeft, whatIsLeft } from "../lib/ai-director/step-questions";
import { withoutGone } from "../lib/ai-director/timeline-since";

const sorted = (message: string) => detectIntentHeuristic(message)?.intent ?? null;

test("an order put as a question is an order", () => {
	assert.equal(politeOrder("Can you make the title red?"), "make the title red");
	assert.equal(politeOrder("Could you please add captions?"), "add captions");
	assert.equal(politeOrder("The title is too small, can you make it bigger?"), "The title is too small, make it bigger");
	assert.equal(politeOrder("Hey, can you turn the music down?"), "turn the music down");
	for (const message of ["Can you make the title red?", "Can you translate the title into Spanish?", "Can you please add captions?", "Can you add a logo?", "The title is too small, can you make it bigger?"]) {
		assert.equal(sorted(message), "edit", message);
	}
});

test("what the app can do at all is a question", () => {
	for (const message of ["Can you translate videos?", "Can you add captions to a video?", "Can you edit photos?", "Can you export in 4K?"]) {
		assert.equal(politeOrder(message), null, message);
		assert.notEqual(sorted(message), "edit", message);
	}
});

test("asking how something is done starts nothing", () => {
	for (const message of [
		"How do I delete a clip?",
		"How do I make a slideshow?",
		"How can I make clips from my podcast?",
		"How do I post to TikTok?",
		"Is there a way to add captions?",
		"Can you tell me how to delete a clip?",
		"I don't know how to delete a clip",
		"ok so how do I delete a clip",
		"What happens when I delete a clip?",
		"Why did you delete the second clip?",
		"Should I cut the intro?",
		"Does it add captions?",
		"What does ripple delete do?",
	]) {
		assert.equal(sorted(message), "question", message);
	}
	assert.equal(wantsNewSlideshow("How do I make a slideshow?"), false);
	assert.equal(wantsNewSlideshow("Tell me how to make a slideshow"), false);
	assert.equal(wantsNewSlideshow("Make a slideshow about how to bake bread"), true);
	assert.equal(sorted("Can I get a slideshow about our prices?"), "slideshow");
});

test("words a text is to say do not make a question of the order", () => {
	assert.equal(asksHow('Add a text that says "How do I bake bread?"'), false);
	for (const message of ['Add a text that says "How to bake bread"', 'Change the title to "What is new"', "Make the title say what is new"]) assert.equal(sorted(message), "edit", message);
	// An order behind a question is one.
	assert.equal(sorted("Which clip is longest? Delete it"), "edit");
	assert.equal(givesOrder("Is the title too small? Make it bigger"), true);
	assert.equal(givesOrder("Is the text cut off at the bottom?"), false);
	assert.equal(givesOrder("Check if the title covers her face and move it if so"), false);
	assert.equal(givesOrderAnywhere("Check if the title covers her face and move it if so"), true);
	assert.equal(givesOrderAnywhere("Is the text cut off and hard to read?"), false);
	// A suggestion waits for the model, which can see what it is about.
	assert.equal(sorted("How about a red title?"), null);
});

test("the requests the GPU suite asks a real model are not taken by the new rules", () => {
	const { requests } = JSON.parse(readFileSync("test/browser/fixtures/director-requests.json", "utf8")) as { requests: Array<{ request?: string; expect?: { intent?: string } }> };
	assert.ok(requests.some((r) => r.expect?.intent), "the fixtures say what each one is");
	const wrong = requests.flatMap(({ request, expect }) => {
		const now = request ? sorted(request) : null;
		return now && expect?.intent && now !== expect.intent ? [`${request}: ${now}, not ${expect.intent}`] : [];
	});
	assert.deepEqual(wrong, []);
});

test("a model that writes that nothing remains is done, whatever word it uses", () => {
	for (const said of [null, undefined, "", "  ", "null", "None", "none.", '"None"', "Nothing", "nothing else", "Nothing left to do.", "N/A", "None - the title is red now", "None (all parts are done)", "Done", "All done!", "No more steps.", "no remaining parts", "nada", "Ninguno.", "Rien", "Aucun", "Nenhuma", "Niente", "कुछ नहीं", "なし", "ありません。", "无", "没有"]) {
		assert.equal(nothingLeft(said), true, String(said));
	}
	for (const said of ["make the title red", "Delete the third clip", "None of the captions are red yet", "No captions were added yet", "nothing was translated: translate the title", "Done with the first clip, the third is left", "the title is not red"]) {
		assert.equal(nothingLeft(said), false, said);
	}
	const left = whatIsLeft({ timeline: "", message: "Make the title red", done: [], tools: ["editor_set_text"], toolNotes: "" });
	const read = left.validate as (raw: unknown) => string | null;
	assert.equal(read({ parts: [], remaining: "None", tool: "editor_set_text" }), null, "a tool named beside it does not run");
	assert.equal(read({ parts: [], remaining: "make it red", tool: "editor_set_text" }), "editor_set_text");
});

test("a step aimed at clips that are deleted already keeps the rest, or is none", () => {
	const gone = new Set(["a", "t"]);
	assert.deepEqual(withoutGone({ op: "delete", clipIds: ["a", "b", "c"] }, gone), { op: "delete", clipIds: ["b", "c"] });
	assert.deepEqual(withoutGone({ op: "delete", clipId: "a", clipIds: ["b"] }, gone), { op: "delete", clipIds: ["b"] });
	assert.deepEqual(withoutGone({ op: "delete", clipId: "b", clipIds: ["a"] }, gone), { op: "delete", clipId: "b" });
	assert.equal(withoutGone({ op: "delete", clipId: "a" }, gone), null);
	assert.equal(withoutGone({ op: "delete", clipIds: ["a"] }, gone), null);
	assert.equal(withoutGone({ clipId: "b", nextClipId: "a", type: "crossfade" }, gone), null, "a transition into a deleted clip");
	assert.equal(withoutGone({ op: "delete", trackId: "t" }, gone), null);
	const untouched = { clipId: "b", text: "Hello", runs: [{ text: "x" }] };
	assert.deepEqual(withoutGone(untouched, gone), untouched);
});
