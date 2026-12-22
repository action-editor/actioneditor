/**
 * Captions in another language (lib/caption/translation.ts): cues translated a
 * sentence at a time and shared back, failure shapes caught, and every
 * translated word timed inside its cue so word animations keep running.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
	type CueForTranslation,
	type CuePatch,
	cleanTranslation,
	groupCuesIntoSentences,
	shareTranslation,
	translateCaptionCues,
	translatedWordTimes,
	type TimedWord,
} from "../lib/caption/translation";
import { groupWordsIntoSubtitles } from "../lib/caption/subtitle-builder";
import { readSource } from "./helpers/read-source";

/** A translator that answers from a table, and remembers what it was asked. */
function fakeTranslator(table: Record<string, string>) {
	const calls: string[][] = [];
	const translate = async (lines: string[]) => {
		calls.push([...lines]);
		return lines.map((line) => {
			if (!(line in table)) throw new Error(`the fake was not told how to translate "${line}"`);
			return table[line];
		});
	};
	return { calls, translate };
}

/** The words cover the cue, in order, one after the other, and spell its text. */
function assertTimedInside(words: TimedWord[] | undefined, cue: { text: string; startTime: number; endTime: number }) {
	assert.ok(words && words.length > 0, `words for "${cue.text}"`);
	assert.equal(words[0].startTime, cue.startTime, "the first word starts with the cue");
	assert.equal(words[words.length - 1].endTime, cue.endTime, "the last word ends with the cue");
	for (let i = 0; i < words.length; i++) {
		assert.ok(words[i].endTime > words[i].startTime, `"${words[i].text}" is on screen for a moment`);
		if (i > 0) assert.equal(words[i].startTime, words[i - 1].endTime, "each word lasts until the next starts");
	}
	assert.equal(words.map((w) => w.text).join(" "), cue.text);
}

test("translated words share the cue's span by length when the speech inside it is not known", () => {
	assert.deepEqual(translatedWordTimes("Hola a todos", { startTime: 10, endTime: 13 }), [
		{ text: "Hola", startTime: 10, endTime: 11.154 },
		{ text: "a", startTime: 11.154, endTime: 11.615 },
		{ text: "todos", startTime: 11.615, endTime: 13 },
	]);
	assert.deepEqual(translatedWordTimes("", { startTime: 0, endTime: 1 }), []);
	assert.deepEqual(translatedWordTimes("Hola", { startTime: 2, endTime: 2 }), [], "a cue with no length has nothing to share");
});

test("translated words follow the speech inside the cue: a pause stays a pause", () => {
	const words = [
		{ text: "Hello", startTime: 0, endTime: 0.5 },
		{ text: "there.", startTime: 0.5, endTime: 1 },
		{ text: "Friends", startTime: 3, endTime: 4 },
	];
	assert.deepEqual(translatedWordTimes("Hola ahí. Amigos", { startTime: 0, endTime: 4, words }), [
		{ text: "Hola", startTime: 0, endTime: 0.521 },
		{ text: "ahí.", startTime: 0.521, endTime: 3 },
		{ text: "Amigos", startTime: 3, endTime: 4 },
	]);
	// Spoken words outside the cue, or without times, are no guide.
	const odd = translatedWordTimes("uno dos", { startTime: 5, endTime: 6, words: [{ text: "x" }, null, { text: "y", startTime: 9, endTime: 10 }] });
	assertTimedInside(odd, { text: "uno dos", startTime: 5, endTime: 6 });
	// A script without spaces is timed phrase by phrase.
	assert.deepEqual(
		translatedWordTimes("你好，朋友。", { startTime: 0, endTime: 1 }).map((w) => w.text),
		["你好，", "朋友。"],
	);
});

test("cues are joined into sentences: a full stop ends one, and so do a long pause, another track, a step back in time and a long run", () => {
	const cues: CueForTranslation[] = [
		{ text: "So we built", startTime: 0, endTime: 1 },
		{ text: "captions.", startTime: 1, endTime: 1.6 },
		{ text: "Then we added", startTime: 1.8, endTime: 2.6 },
		{ text: "speech to the middle", startTime: 2.6, endTime: 3.5 },
		{ text: "line.", startTime: 3.5, endTime: 4 },
		{ text: "  ", startTime: 4, endTime: 4.2 },
		{ text: "and so", startTime: 4.2, endTime: 5 },
		{ text: "we waited", startTime: 9, endTime: 10 },
	];
	assert.deepEqual(groupCuesIntoSentences(cues), [[0, 1], [2, 3, 4], [6], [7]]);
	assert.deepEqual(
		groupCuesIntoSentences([
			{ text: "one", trackId: "a" },
			{ text: "two", trackId: "b" },
		]),
		[[0], [1]],
	);
	assert.deepEqual(
		groupCuesIntoSentences([
			{ text: "one", startTime: 5 },
			{ text: "two", startTime: 1 },
		]),
		[[0], [1]],
	);
	const long = Array.from({ length: 7 }, () => ({ text: "x".repeat(50) }));
	assert.deepEqual(groupCuesIntoSentences(long), [[0, 1, 2, 3, 4, 5], [6]]);
});

test("a sentence's translation is shared back over its cues by length, at word boundaries", () => {
	assert.deepEqual(shareTranslation("Así que construimos subtítulos.", ["So we built", "captions."]), ["Así que construimos", "subtítulos."]);
	const three = shareTranslation("Luego añadimos voz a la línea del medio.", ["Then we added", "speech to the middle", "line."]);
	assert.equal(three.length, 3);
	assert.ok(three.every(Boolean), "every cue gets a word when there are enough");
	assert.equal(three.join(" "), "Luego añadimos voz a la línea del medio.");
	// A cut lands after a comma when one is close: the even cut is just after "cccccc", the comma just before it.
	const a = "aaaaaaaaa";
	const d = "dddddddddd";
	assert.deepEqual(shareTranslation(`${a} ${a} ${a} ${a} bbbb, cccccc ${d} ${d} ${d} ${d} eee`, ["xxxx yyyy", "zzzz wwww"]), [
		`${a} ${a} ${a} ${a} bbbb,`,
		`cccccc ${d} ${d} ${d} ${d} eee`,
	]);
	assert.deepEqual(shareTranslation(`${a} ${a} ${a} ${a} bbbb cccccc ${d} ${d} ${d} ${d} eee`, ["xxxx yyyy", "zzzz wwww"])[1], `${d} ${d} ${d} ${d} eee`, "without the comma the even cut wins");
	// Fewer words than cues: the cues left over get nothing.
	assert.deepEqual(shareTranslation("Hola.", ["Hello", "there my", "friend."]), ["", "Hola.", ""]);
	// A script without spaces is cut between characters.
	const zh = shareTranslation("所以我们制作了字幕。", ["So we built", "captions."]);
	assert.equal(zh.length, 2);
	assert.ok(zh.every(Boolean));
	assert.equal(zh.join(""), "所以我们制作了字幕。");
	assert.deepEqual(shareTranslation("Hola", ["Hello"]), ["Hola"]);
});

test("the failure shapes of a short line: a dash and a question the source did not have are taken off and flagged", () => {
	assert.deepEqual(cleanTranslation("captions.", "- ¿Qué?"), { text: "Qué.", suspect: true });
	assert.deepEqual(cleanTranslation("Is it ready?", "¿Está listo?"), { text: "¿Está listo?", suspect: false });
	assert.deepEqual(cleanTranslation("- Wait.", "- Espera."), { text: "- Espera.", suspect: false });
	assert.deepEqual(cleanTranslation("Okay.", "Está bien, está bien, está bien, está bien, está bien."), {
		text: "Está bien, está bien, está bien, está bien, está bien.",
		suspect: true,
	});
	// A wrong word in the right shape is not something this can see.
	assert.deepEqual(cleanTranslation("speech", "palabra."), { text: "palabra.", suspect: false });
	assert.equal(cleanTranslation("Hello there.", "").suspect, true);
});

const SENTENCE_CUES = [
	{
		text: "So we built",
		startTime: 0,
		endTime: 1,
		words: [
			{ text: "So", startTime: 0, endTime: 0.2 },
			{ text: "we", startTime: 0.2, endTime: 0.4 },
			{ text: "built", startTime: 0.4, endTime: 1 },
		],
	},
	{ text: "captions.", startTime: 1, endTime: 1.6, words: [{ text: "captions.", startTime: 1, endTime: 1.6 }] },
	{ text: "Then we added", startTime: 1.8, endTime: 2.6 },
	{ text: "speech to the middle", startTime: 2.6, endTime: 3.5 },
	{ text: "line.", startTime: 3.5, endTime: 4 },
];

test("whole sentences go to the translator, not fragments, and every cue comes back with timed words", async () => {
	const fake = fakeTranslator({
		"So we built captions.": "Así que construimos subtítulos.",
		"Then we added speech to the middle line.": "Luego añadimos voz a la línea del medio.",
	});
	const patches = await translateCaptionCues(SENTENCE_CUES, fake.translate);
	assert.deepEqual(fake.calls, [["So we built captions.", "Then we added speech to the middle line."]]);
	assert.equal(patches.length, SENTENCE_CUES.length);
	assert.equal(patches[0]?.text, "Así que construimos");
	assert.equal(patches[1]?.text, "subtítulos.");
	assert.equal(patches.slice(2).map((p) => p?.text).join(" "), "Luego añadimos voz a la línea del medio.");
	patches.forEach((patch, i) => {
		assert.ok(patch, `cue ${i} has a patch`);
		assert.equal(patch.startTime, undefined, "a cue keeps its own times");
		assert.equal(patch.endTime, undefined);
		assertTimedInside(patch.words, { text: patch.text, startTime: SENTENCE_CUES[i].startTime, endTime: SENTENCE_CUES[i].endTime });
	});
	// The spoken words place the translated ones: "construimos" starts in "we", near "built".
	assert.deepEqual(patches[0]?.words, [
		{ text: "Así", startTime: 0, endTime: 0.16 },
		{ text: "que", startTime: 0.16, endTime: 0.32 },
		{ text: "construimos", startTime: 0.32, endTime: 1 },
	]);
});

test("a one-word line that comes back as a question is asked again as a bare word; when that fails too it keeps its own words", async () => {
	const fake = fakeTranslator({ "Captions.": "- ¿Qué?", captions: "subtítulos" });
	const cue = { text: "Captions.", startTime: 5, endTime: 5.8, words: [{ text: "Captions.", startTime: 5, endTime: 5.8 }] };
	const [patch] = await translateCaptionCues([cue], fake.translate);
	assert.deepEqual(fake.calls, [["Captions."], ["captions"]]);
	assert.deepEqual(patch, { text: "Subtítulos.", words: [{ text: "Subtítulos.", startTime: 5, endTime: 5.8 }] });

	const worse = fakeTranslator({ "Speech.": "- ¿Qué?", speech: "¿Qué?" });
	const kept = await translateCaptionCues([{ text: "Speech.", startTime: 0, endTime: 1 }], worse.translate);
	assert.deepEqual(kept, [undefined], "left as it was, its own times and words still fit");

	// A longer line with an added question mark is cleaned but not asked again.
	const longer = fakeTranslator({ "So that is why we did it.": "- ¿Así que por eso lo hicimos?" });
	const [cleaned] = await translateCaptionCues([{ text: "So that is why we did it.", startTime: 0, endTime: 2 }], longer.translate);
	assert.equal(longer.calls.length, 1);
	assert.equal(cleaned?.text, "Así que por eso lo hicimos.");
});

test("when a sentence comes back shorter than its cues, the cues left without words give their time to the one that has them", async () => {
	const fake = fakeTranslator({ "Hello there my friend.": "Hola." });
	const cues = [
		{ text: "Hello", startTime: 0, endTime: 0.5 },
		{ text: "there my", startTime: 0.5, endTime: 1.2 },
		{ text: "friend.", startTime: 1.2, endTime: 2 },
	];
	const patches = await translateCaptionCues(cues, fake.translate);
	assert.deepEqual(patches, [null, { text: "Hola.", startTime: 0, endTime: 2, words: [{ text: "Hola.", startTime: 0, endTime: 2 }] }, null]);
	// Cues with no text are left alone and not sent.
	const blank = fakeTranslator({ "Hi.": "Hola." });
	assert.deepEqual(
		(await translateCaptionCues([{ text: "", startTime: 0, endTime: 1 }, { text: "Hi.", startTime: 1, endTime: 2 }], blank.translate)).map((p) => p?.text),
		[undefined, "Hola."],
	);
	assert.deepEqual(blank.calls, [["Hi."]]);
});

test("Spanish captions in word by word keep a time for every word, built the way the captions panel builds them", async () => {
	const spoken = "So we built captions. Then we added speech to the middle line.".split(" ");
	const words = spoken.map((text, i) => ({ text, start: i * 0.4, end: i * 0.4 + 0.35 }));
	const cues = groupWordsIntoSubtitles(words, 2, "word-by-word");
	assert.ok(cues.length >= 2);
	const fake = fakeTranslator({
		"So we built captions.": "Así que construimos subtítulos.",
		"Then we added speech to the middle line.": "Luego añadimos voz a la línea del medio.",
	});
	const patches = await translateCaptionCues(cues, fake.translate);
	assert.deepEqual(fake.calls, [["So we built captions.", "Then we added speech to the middle line."]]);
	const translated = cues
		.map((cue, i) => ({ cue, patch: patches[i] as CuePatch | null | undefined }))
		.filter(({ patch }) => patch !== null)
		.map(({ cue, patch }) => ({ ...cue, ...(patch ?? {}) }));
	for (const cue of translated) {
		assert.equal(cue.animationStyle, "word-by-word");
		assertTimedInside(cue.words as TimedWord[], cue);
	}
	assert.equal(translated.map((c) => c.text).join(" "), "Así que construimos subtítulos. Luego añadimos voz a la línea del medio.");
});

test("translateSubtitles hands its cues to the sentence translator and keeps the new words", () => {
	const src = readFileSync("packages/actioneditor-editor/services/caption-translate.ts", "utf8");
	assert.match(src, /translateCaptionCues\(/);
	assert.match(src, /\.\.\.\(patch\.words \? \{ words: patch\.words \} : \{\}\)/);
	assert.doesNotMatch(src, /return \{ \.\.\.rest, text \} as T;/, "words are no longer dropped");
});

test("a run someone is watching keeps its captions when the translation model is not downloaded", async () => {
	const { translateSubtitles } = await import("../packages/actioneditor-editor/services/caption-translate");
	const { DownloadConsentError } = await import("../lib/browser-ai/download-consent");
	const cues = [
		{ text: "Hello there.", startTime: 0, endTime: 1, trackId: "t" },
		{ text: "The weather is nice.", startTime: 1, endTime: 3, trackId: "t" },
	];
	const declined = async () => {
		throw new DownloadConsentError({ label: "The translation model", downloadBytes: 110 * 1024 ** 2 }, true);
	};
	let reason = "";
	const kept = await translateSubtitles(cues, "es", {
		translate: declined,
		onNotTranslated: (r) => {
			reason = r;
		},
	});
	assert.deepEqual(kept, cues, "the cues come back as spoken");
	assert.match(reason, /was not downloaded/);
	// An agent's job passes no onNotTranslated: the error is its to act on.
	await assert.rejects(translateSubtitles(cues, "es", { translate: declined }), /was not downloaded/);
	// Any other failure is still a failure.
	await assert.rejects(
		translateSubtitles(cues, "es", {
			translate: async () => {
				throw new Error("Failed to fetch");
			},
			onNotTranslated: () => {},
		}),
		/Failed to fetch/,
	);
	const done = await translateSubtitles(cues, "es", { translate: async (lines) => lines.map(() => "Hola a todos.") });
	assert.equal(done[0].text, "Hola a todos.");

	const service = readFileSync("packages/actioneditor-editor/services/caption-translate.ts", "utf8");
	assert.match(service, /if \(!opts\.onNotTranslated \|\| !isDownloadConsentError\(err\)\) throw err;\n\t\topts\.onNotTranslated\(err\.message\);\n\t\treturn \[\.\.\.cues\];/);
	// The editor's caption run asks for it; an agent's job does not, so its error can still send it to a cloud worker.
	assert.match(readFileSync("packages/actioneditor-editor/services/caption-generation.ts", "utf8"), /onNotTranslated: \(reason\) => \{/);
	assert.doesNotMatch(readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts"), /onNotTranslated/);
	assert.match(readFileSync("packages/actioneditor-editor/editor/inspector/CaptionGeneratePanel.tsx", "utf8"), /if \(result\.notTranslated\) \{/);
});
