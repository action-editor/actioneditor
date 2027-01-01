/**
 * The times that a message says in words: which second ("the fifth second", "la 5e seconde", "第五秒"), a minute with
 * its seconds, and those that nobody can read. Each was dropped, so the edit went to the whole video (2026-12-31).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { cutsAsSaid, cutByWords } from "../lib/ai-director/a-cut";
import { partOf, saysATime, timeIsUnclear } from "../lib/ai-director/part-of-time";
import { cutsSilences } from "../lib/ai-director/sound-words";
import { stretchesIn } from "../lib/ai-director/stretch-of-time";

const LONG = 200;
const read = (message: string) => {
	const part = partOf(message);
	return part ? part.within({ start: 0, end: LONG }).map(({ start, end }) => [start, end]) : timeIsUnclear(message, false) ? "asked" : null;
};
const all = (want: unknown, messages: readonly string[]) => {
	for (const message of messages) assert.deepEqual(read(message), want, message);
};

test("which second it is, in words", () => {
	all([[5, LONG]], [
		"Mute the video from the fifth second on",
		"Mute everything after the fifth second",
		"Mute from second five",
		"Silencia el video a partir del quinto segundo",
		"Silencia desde el segundo cinco",
		"Coupe le son à partir de la 5e seconde",
		"Coupe le son à partir de la cinquième seconde",
		"Silenzia il video dal quinto secondo",
		"Silenzia dal secondo cinque",
		"Silencie a partir do quinto segundo",
		"पांचवें सेकंड से म्यूट करो",
		"五秒目からミュートして",
		"从第五秒开始静音",
	]);
	all([[4, 8]], [
		"Mute from the fourth to the eighth second",
		"Mute from second four to second eight",
		"Mute it from the 4th second to the 8th second",
		"Mute it from the fourth second to the eighth second",
		"Silencia del cuarto segundo al octavo segundo",
		"Silencia del segundo cuatro al segundo ocho",
		"Coupe le son de la 4e à la 8e seconde",
		"Coupe le son de la quatrième à la huitième seconde",
		"Silenzia dal quarto all'ottavo secondo",
		"Silencie do quarto ao oitavo segundo",
		"चौथे से आठवें सेकंड तक म्यूट करो",
		"四秒目から八秒目までミュートして",
		"第四秒到第八秒静音",
	]);
	all([[0, 4]], ["Mute until the fourth second", "Silencia hasta el cuarto segundo", "Coupe le son jusqu'à la quatrième seconde", "Coupe le son jusqu'à 4 secondes", "Silencie até o quarto segundo"]);
	all([[14, LONG]], ["Mute from the fourteenth second on", "Silenzia dal quattordicesimo secondo", "चौदहवें सेकंड से म्यूट करो"]);
});

test("the first and the last second are one second long, the third is asked about", () => {
	all([[0, 1]], ["Mute the first second", "Silencia el primer segundo", "Coupe le son de la première seconde", "Silenzia il primo secondo", "Silencie o primeiro segundo", "पहला सेकंड म्यूट करो", "第一秒静音"]);
	all([[LONG - 1, LONG]], ["Mute the last second", "Silencia el último segundo", "Silenzia l'ultimo secondo"]);
	all("asked", ["Mute the third second", "Silencia el tercer segundo", "第三秒静音"]);
	assert.deepEqual(stretchesIn("Delete the last second", LONG), [{ start: LONG - 1, end: LONG }]);
	assert.deepEqual(stretchesIn("Delete everything after the fifth second", LONG), [{ start: 5, end: LONG }]);
});

test("the second clip is no time", () => {
	for (const message of ["Mute the second clip", "Mute the second one", "Mute the second", "Mute the first and the second clip", "Mute the second two clips", "Silencia el segundo clip", "Silencia el segundo", "Coupe le son du second clip", "Silenzia il secondo", "Silencie o segundo clipe", "दूसरा क्लिप म्यूट करो", "2番目のクリップをミュートして", "把第二个片段静音"]) {
		assert.equal(read(message), null, message);
		assert.equal(saysATime(message), false, message);
	}
});

test("a minute with its seconds is one time", () => {
	all([[90, LONG]], [
		"Mute after 1 minute 30 seconds",
		"Mute after 1 minute and 30 seconds",
		"Mute after 1m30s",
		// The thirty seconds were dropped.
		"Mute after 1 min 30",
		"Coupe le son après 1 minute 30",
		"Silencia después de 1 minuto y 30 segundos",
		"Silencia a partir del minuto 1:30",
		"Silenzia dopo 1 minuto e 30 secondi",
		"1 मिनट 30 सेकंड के बाद म्यूट करो",
		"1分30秒以降をミュートして",
		"1分30秒之后静音",
	]);
	all([[70, 100]], ["Mute from 1 minute 10 seconds to 1 minute 40 seconds", "1分10秒から1分40秒までミュートして", "从1分10秒到1分40秒静音"]);
	all([[120, LONG]], ["Mute after minute 2", "Silencia a partir del minuto 2", "Coupe le son à partir de la minute 2", "Silenzia dal minuto 2", "Mute from the second minute on"]);
	all([[60, 120]], ["Mute from minute 1 to minute 2", "Silencia desde el minuto uno hasta el minuto dos"]);
	assert.deepEqual(stretchesIn("Delete the first 1 minute 30 seconds", LONG), [{ start: 0, end: 90 }]);
});

test("a time that cannot be read is asked about, and not dropped", () => {
	all("asked", [
		"Mute a few seconds",
		"Mute the last seconds",
		"Mute the boring seconds",
		"Mute for a moment",
		"Mute the video from the twenty-first second",
		"Mute the first part",
		"Mute the last bit of the video",
		"Mute halfway through",
		"Silencia unos segundos",
		"Coupe le son quelques secondes",
		"Coupe le son à partir de la vingt et unième seconde",
		"Silenzia qualche secondo",
		"Silencie alguns segundos",
		"कुछ सेकंड म्यूट करो",
		"数秒ミュートして",
		"静音几秒",
	]);
	for (const message of ["Make the last clip a few seconds shorter", "Haz el último clip unos segundos más corto", "Mute the last clip"]) assert.equal(read(message), null, message);
});

test("silent seconds are silences, and no part of the video", () => {
	for (const message of ["Cut the silent seconds", "Remove the seconds of silence", "Cut the seconds where nobody talks", "Corta los segundos de silencio", "Coupe les secondes de silence"]) assert.equal(cutsSilences(message), true, message);
});

test("“the last clip” in Japanese and Chinese is not the later part of it", () => {
	const three = [0, 1, 2].map((i) => ({ id: `v${i + 1}`, kind: "media" as const, name: `v${i + 1}`, start: 6 * i, duration: 6 }));
	for (const message of ["最後のクリップを半分に切って", "把最后一个片段从中间剪开"]) {
		assert.equal(cutsAsSaid(message), false, message);
		assert.equal(cutByWords(message, three as never, { duration: 18 } as never), null, message);
	}
});
