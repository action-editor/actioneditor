/**
 * Short answers to what the Director asked: "4 to 8" behind "From which second to which second?", "the last one"
 * behind "I count only 3 clips". A model in the browser understood five of eleven (2026-12-31). The order they
 * complete is put together from the message before.
 *
 * Run: pnpm exec tsx test/director-short-answer.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createTranslator } from "use-intl";
import { readPlaces } from "../lib/ai-director/place-words";
import { partOf } from "../lib/ai-director/part-of-time";
import { completedBy, orderAnswered, type Question } from "../lib/ai-director/short-answer";
import { stretchesIn } from "../lib/ai-director/stretch-of-time";
import { LOCALES } from "../lib/i18n/locales";

const LONG = 18;
const SECONDS: Question = { about: "seconds", length: LONG };
const PLACE: Question = { about: "place", count: 3 };
const SOUND: Question = { about: "sound" };

/** "4-7", "clip 2", "open" when it is asked once more, "none" when it is no answer. */
function meant(order: string, answer: string, question: Question): string {
	const got = completedBy(answer, order, question);
	if (got === null) return "none";
	if (!got) return "open";
	const parts = partOf(got)?.within({ start: 0, end: LONG }) ?? stretchesIn(got, LONG);
	return parts ? parts.map(({ start, end }) => `${start}-${end}`).join(" ") : readPlaces(got).named.map(({ places }) => `clip ${places.join(",")}`).join(" ");
}

test("a time completes the order that was asked about, in every language of the app", () => {
	const cases: Array<[string, Record<string, string[]>]> = [
		["Mute it for 3 seconds", { "4-7": ["4 to 7", "from 4 to 7 seconds", "0:04-0:07", "4–7", "between 4 and 7", "4", "from 4", "yes, 4 to 7 please"], "0-3": ["the first 3", "the first ones"], "15-18": ["the last 3 seconds please", "at the end"], "5-18": ["from 5 to the end"], "0-18": ["all of it", "the whole video"], "clip 2": ["the second clip"], open: ["3 seconds"] }],
		["Silencia el video durante 3 segundos", { "4-7": ["del 4 al 7", "del segundo 4 al 7", "entre 4 y 7", "desde el 4"], "0-3": ["los primeros 3"], "15-18": ["los últimos 3 segundos"], "0-18": ["todo"], "clip 2": ["el segundo clip"] }],
		["Coupe le son pendant 3 secondes", { "4-7": ["de 4 à 7", "de la seconde 4 à la seconde 7", "à partir de 4"], "0-3": ["les 3 premières"], "15-18": ["les 3 dernières secondes"], "0-18": ["tout"], "clip 2": ["le deuxième clip"] }],
		["Silenzialo per 3 secondi", { "4-7": ["da 4 a 7", "dal secondo 4"], "0-3": ["i primi 3"], "15-18": ["gli ultimi 3 secondi"], "0-18": ["tutto"] }],
		["Silencie por 3 segundos", { "4-7": ["de 4 a 7", "a partir do 4"], "0-3": ["os primeiros 3"], "15-18": ["os últimos 3 segundos"], "0-18": ["tudo"] }],
		["इसे 3 सेकंड के लिए म्यूट करो", { "4-7": ["4 से 7", "4 से 7 सेकंड"], "0-3": ["पहले 3 सेकंड"], "15-18": ["आखिरी 3"], "0-18": ["पूरा वीडियो"], "clip 2": ["दूसरा क्लिप"] }],
		["3秒間ミュートして", { "4-7": ["4秒から7秒", "4秒から7秒まで", "4秒から"], "0-3": ["最初の3秒"], "15-18": ["最後の3秒です"], "0-18": ["全部"], "clip 2": ["2番目のクリップ"] }],
		["静音3秒", { "4-7": ["4到7秒", "从4秒到7秒", "从4秒开始"], "0-3": ["前3秒"], "15-18": ["最后3秒"], "0-18": ["全部"], "clip 2": ["第二个片段"] }],
		["Mute the first few seconds", { "0-3": ["3", "3 seconds", "0 to 3"] }],
		["Delete the last few seconds of the video", { "15-18": ["3", "the last 3 seconds"] }],
		["Remove 5 seconds from the video", { "13-18": ["the last"], "0-5": ["the first"], "4-9": ["4 to 9", "from 4"], none: ["all of it"] }],
	];
	for (const [order, answers] of cases) {
		for (const [wanted, said] of Object.entries(answers)) {
			for (const answer of said) assert.equal(meant(order, answer, SECONDS), wanted, `${order} + ${answer}`);
		}
	}
});

test("a place takes that of the clip there is none of, and a sound that cannot go alone is muted there", () => {
	const cases: Array<[string, Record<string, string[]>]> = [
		["Delete the fifth clip", { "clip -1": ["the last one", "last one please"], "clip 3": ["the third", "3", "clip 3"], "clip 2": ["number 2", "#2", "the 2nd"], none: ["never mind"] }],
		["Borra el quinto clip", { "clip -1": ["el último"], "clip 3": ["el tercero"] }], ["Supprime le cinquième clip", { "clip -1": ["le dernier"], "clip 3": ["le troisième"] }], ["Elimina la quinta clip", { "clip -1": ["l'ultima"], "clip 3": ["la terza"] }],
		["Apague o quinto clipe", { "clip -1": ["o último"], "clip 3": ["o terceiro"] }], ["पांचवां क्लिप हटाओ", { "clip -1": ["आखिरी वाला"], "clip 3": ["तीसरा", "3"] }], ["5番目のクリップを削除して", { "clip -1": ["最後の"], "clip 3": ["3番目", "3"] }], ["删除第五个片段", { "clip -1": ["最后一个"], "clip 3": ["第三个", "3"] }],
	];
	for (const [order, answers] of cases) {
		for (const [wanted, said] of Object.entries(answers)) {
			for (const answer of said) assert.equal(meant(order, answer, PLACE), wanted, `${order} + ${answer}`);
		}
	}
	for (const [answer, wanted] of [["4 to 7", "4-7"], ["the last clip", "clip -1"]]) assert.equal(meant("Mute the cough", answer, SOUND), wanted);
	assert.equal(completedBy("all of it", "Mute the cough", SOUND), "mute the whole video");
});

test("the other orders of the message wait behind the one that was asked about", () => {
	assert.match(completedBy("4 to 7", "Mirror it for 3 seconds and mute the first clip", SECONDS) ?? "", /^mirror it .*4.*7.*, mute the first clip$/i);
	assert.doesNotMatch(completedBy("4 to 7", "Mute the first clip and mirror it for 3 seconds", SECONDS) ?? "", /mute the first clip/i, "that one is done already");
	assert.match(completedBy("the last one", "Delete the fifth clip and make the title red", PLACE) ?? "", /^delete the last clip, make the title red$/i);
});

test("the Director knows its own question in every language it is shown in, and goes back to the order before it", () => {
	const texts = LOCALES.map((locale) => {
		const messages = { browserAi: JSON.parse(readFileSync(path.join(process.cwd(), `lib/i18n/messages/${locale}/browserAi.json`), "utf8")) };
		return createTranslator({ locale, messages, namespace: "browserAi" }) as unknown as (key: string, values?: Record<string, string | number>) => string;
	});
	for (const [at, locale] of LOCALES.entries()) {
		const text = texts[at];
		const asks = text("director.whichSeconds", { length: 17.5 });
		const after = (order: string, said: string, answer: string) => orderAnswered(answer, [{ role: "user", text: order }, { role: "assistant", text: said }], texts);
		assert.deepEqual(after("Mute it for 3 seconds", asks, "4 to 7"), { order: "mute it 4 to 7 seconds" }, locale);
		assert.deepEqual(after("Mute it for 3 seconds", `Done.\n\n${asks}`, "all of it"), { order: "mute it from 0 to 17.5 seconds" }, locale);
		assert.deepEqual(after("Mute the cough", text("director.oneSound"), "the last clip"), { order: "mute the last clip" }, locale);
		assert.deepEqual(after("Delete clip 5", text("clipPlaces.missing", { kind: "clip", count: 3 }), "the last one"), { order: "delete the last clip" }, locale);
		assert.equal(after("Mute it for 3 seconds", asks, "3 seconds"), "again", locale);
		assert.equal(after("Mute it for 3 seconds", asks, "no"), "nothing", locale);
		// Asked once more: the order stands before the answer that left it open.
		const twice = [{ role: "user", text: "Mute it for 3 seconds" }, { role: "assistant", text: asks }, { role: "user", text: "3 seconds" }, { role: "assistant", text: asks }];
		assert.deepEqual(orderAnswered("4 to 7", twice, texts), { order: "mute it 4 to 7 seconds" }, locale);
		for (const message of ["Mute the second clip", "make the title red", "why?"]) assert.equal(after("Mute it for 3 seconds", asks, message), null, `${locale}: ${message}`);
		assert.equal(after("Mute the first clip", "Done.", "4 to 7"), null, `${locale}: nothing was asked`);
	}
});
