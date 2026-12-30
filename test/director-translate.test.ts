/**
 * "Translate the title into Spanish" in the Director: read without a model when
 * the message is nothing else, and aimed at the timeline when a model wrote the
 * arguments. Every model tried in the browser lost it (2026-12-30): the words
 * came back translated in the chat, and the title stayed as it was.
 * The change itself on the real editor: test/browser/director-turns.spec.ts.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { detectTranslateRequest, languageCode, translateInPlace, wordsOnTimeline } from "../lib/ai-director/translate-request";
import { asSentences, inCapitals, translateText } from "../lib/translate/text";

test("a message that is nothing but a translation is read in the languages of the app", () => {
	const reads: Array<[string, string[], string, string?]> = [
		["Translate the title into Spanish", ["title"], "es"],
		["Can you translate the title into Spanish?", ["title"], "es"],
		["please translate my captions to French", ["captions"], "fr"],
		["Translate the text from English to Hindi", ["text"], "hi", "en"],
		["Translate everything into Japanese", ["everything"], "ja"],
		["Translate the title and the captions into Italian", ["title", "captions"], "it"],
		["Put the title in Spanish", ["title"], "es"],
		["Translate it into Spanish", [], "es"],
		["Translate the title into German", ["title"], "de"],
		["Traduce el título al inglés", ["title"], "en"],
		["Traduis les sous-titres en espagnol", ["captions"], "es"],
		["Traduci il titolo in francese", ["title"], "fr"],
		["Traduza as legendas para o inglês", ["captions"], "en"],
		["शीर्षक का अनुवाद स्पेनिश में करो", ["title"], "es"],
		["タイトルをスペイン語に翻訳して", ["title"], "es"],
		["把标题翻译成西班牙语", ["title"], "es"],
	];
	for (const [message, words, target, source] of reads) {
		assert.deepEqual(detectTranslateRequest(message), { words, target, ...(source ? { source } : {}) }, message);
	}
});

test("one that wants more, or something else, goes to the model", () => {
	for (const message of [
		"Translate the title into Spanish and make it red",
		'Translate "good morning" into Spanish',
		"Can you translate captions?",
		"How do I translate the title?",
		"Can I translate the title into Spanish?",
		"Translate the title",
		"Translate the title into Spanish and French",
		"Translate the video into Spanish",
		"Add a title in Spanish",
		"Put a Spanish title on the video",
		"Make it Spanish",
		"What is the title in Spanish?",
		"Write the post in Spanish",
	]) {
		assert.equal(detectTranslateRequest(message), null, message);
	}
});

test("the words have to be on the timeline", () => {
	const there = { texts: 2, captions: 14 };
	assert.deepEqual(wordsOnTimeline(["title"], there), ["title"]);
	assert.equal(wordsOnTimeline(["captions"], { texts: 2, captions: 0 }), null, "the model can say that there are none, or make them");
	assert.equal(wordsOnTimeline(["title"], { texts: 0, captions: 14 }), null);
	assert.deepEqual(wordsOnTimeline(["everything"], { texts: 0, captions: 14 }), ["everything"]);
	// "Translate it": plain only when there is one thing it can mean.
	assert.deepEqual(wordsOnTimeline([], { texts: 1, captions: 0 }), ["text"]);
	assert.deepEqual(wordsOnTimeline([], { texts: 0, captions: 14 }), ["captions"]);
	assert.equal(wordsOnTimeline([], there), null);
});

test("arguments a model wrote for the chat are aimed at the timeline", () => {
	const rows = [{ id: "t1", text: "Summer sale ends Friday" }, { id: "t2", text: "Order at the link below" }];
	const ask = "Translate the title into Spanish and make it red";
	assert.deepEqual(translateInPlace({ text: "Summer sale ends Friday", target: "es" }, ask, rows), { target: "es", clipIds: ["t1"] });
	// editor_state prints the first forty characters.
	const long = "We bake two hundred loaves a day and start at three";
	assert.deepEqual(translateInPlace({ text: long, target: "es" }, ask, [{ id: "t9", text: long.slice(0, 40) }]), { target: "es", clipIds: ["t9"] });
	assert.deepEqual(translateInPlace({ text: "Title", target: "es" }, ask, rows), { target: "es", clipIds: ["title"] }, "words made up for the clip the message names");
	assert.deepEqual(translateInPlace({ clipIds: ["t2"], text: "x", target: "es" }, ask, rows), { clipIds: ["t2"], text: "x", target: "es" }, "a clip it named itself");
	assert.deepEqual(translateInPlace({ clipIds: ["Order at the link below", "captions"], target: "es" }, ask, rows), { clipIds: ["t2", "captions"], target: "es" }, "a clip named by what it reads");
	assert.deepEqual(translateInPlace({ target: "fr" }, "Translate the captions into French and make them yellow", rows), { target: "fr", clipIds: ["captions"] });
	// The answer to these is words in the chat.
	const inWords = { text: "Summer sale ends Friday", target: "es" };
	assert.deepEqual(translateInPlace(inWords, "What is the title in Spanish?", rows), inWords);
	const own = { text: "good morning", target: "es" };
	assert.deepEqual(translateInPlace(own, 'Translate "good morning" into Spanish for the title', rows), own);
});

test("a language comes as a code or a name", () => {
	for (const [said, code] of [["es", "es"], ["ES", "es"], ["es-MX", "es"], ["Spanish", "es"], ["español", "es"], ["スペイン語", "es"], ["pt-BR", "pt"], ["German", "de"], ["title", ""], ["", ""], [null, ""]] as const) {
		assert.equal(languageCode(said), code, String(said));
	}
});

test("a text in capitals is translated as a sentence and set in capitals again", async () => {
	assert.equal(inCapitals("HOW TO BAKE BREAD"), true);
	for (const text of ["How to bake bread", "OK", "4K", "パン", "रोटी", "NASA is here"]) assert.equal(inCapitals(text), false, text);
	assert.equal(asSentences("HOW TO BAKE BREAD. I'M READY!\nAND YOU?"), "How to bake bread. I'm ready!\nAnd you?");

	const { getEditorHost, setEditorHost } = await import("../packages/editor-host");
	const host = getEditorHost();
	const realFetch = globalThis.fetch;
	const asked: string[] = [];
	try {
		setEditorHost({ ...host, compute: { ...host.compute, cloud: true } });
		globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
			const { text } = JSON.parse(init?.body ?? "{}") as { text: string };
			asked.push(text);
			return new Response(JSON.stringify({ text: "Cómo hacer pan" }), { status: 200, headers: { "content-type": "application/json" } });
		}) as typeof fetch;
		assert.equal((await translateText({ text: "HOW TO BAKE BREAD", source: "en", target: "es" })).text, "CÓMO HACER PAN");
		assert.equal((await translateText({ text: "How to bake bread", source: "en", target: "es" })).text, "Cómo hacer pan");
		assert.deepEqual(asked, ["How to bake bread", "How to bake bread"]);
	} finally {
		globalThis.fetch = realFetch;
		setEditorHost(host);
	}
});
