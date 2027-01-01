/**
 * Which tool an edit is for, by its words alone (lib/ai-director/edit-words.ts): how fast, how it looks, how it is
 * turned, how loud. Of six such messages a model in the browser gave four to another tool, and said of three that it
 * was done (2026-12-31).
 *
 *   pnpm exec tsx test/director-edit-words.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { ordersIn } from "../lib/ai-director/orders";
import { partOf, timeIsUnclear } from "../lib/ai-director/part-of-time";
import { onThePieces } from "../lib/ai-director/part-in-time";
import { isOneEdit, onlyAnswer, plainForm, saysNotOnWhat, toolByWords } from "../lib/ai-director/plain-steps";

const BY_WORDS: Record<string, string[]> = {
	editor_set_speed: [
		"Speed up the last clip", "Slow down the first 3 seconds", "make the second clip twice as fast", "Play the last clip backwards", "Put the last clip in slow motion", "speed up the video", "Double the speed of clip 2", "Make it a bit slower",
		"Acelera el último clip", "Haz más rápidos los primeros 4 segundos", "Pon el último clip en cámara lenta", "Accélère entre 3 et 6 secondes", "Rends le deuxième clip deux fois plus rapide", "Rallenta la prima clip", "Rendi l'ultima clip più veloce", "Desacelere o primeiro clipe", "Deixe o último clipe mais rápido",
		"पहले 3 सेकंड को धीमा करो", "आखिरी क्लिप को तेज करो", "最後のクリップを速くして", "最初の3秒をゆっくりにして", "最後のクリップを2倍速にして", "让最后4秒快一点", "把第一个片段放慢", "把最后一个片段加速两倍",
	],
	editor_set_effects: [
		"Darken the last 3 seconds", "darken everything from the 10 second mark", "make the first clip black and white", "put the first 6 seconds in sepia", "Blur the last clip", "Give the last clip a vintage look", "Make the video a little brighter", "Make it a black and white video", "Turn up the brightness",
		"Haz el segundo clip más claro", "Haz los primeros 5 segundos más oscuros", "Pon el video en blanco y negro", "Assombris la première vidéo", "Rends les 5 premières secondes plus sombres", "Metti in bianco e nero dal secondo 12 in poi", "Scurisci l'ultima clip", "Escureça os últimos 3 segundos", "Deixe o último clipe em preto e branco",
		"आखिरी क्लिप को ब्लैक एंड व्हाइट करो", "पहले क्लिप को धुंधला करो", "5秒から10秒までをモノクロにして", "最後のクリップを暗くして", "把最后一个片段调暗", "把第一个片段变成黑白",
	],
	editor_set_props: [
		"Rotate the first 2 seconds by 10 degrees", "rotate the last clip 90 degrees clockwise", "Tilt the second clip a bit", "Turn the last clip upside down", "Flip the last 3 seconds",
		"Gira el último clip 90 grados", "Tourne le dernier clip de 90 degrés", "Ruota l'ultima clip di 90 gradi", "Gire o último clipe 90 graus", "आखिरी क्लिप को 90 डिग्री घुमाओ", "最後のクリップを90度回転して", "把最后一个片段旋转90度",
	],
	editor_set_audio: [
		"Quiet the middle clip", "Bring the volume of the last 4 seconds down to 20%", "make the last clip louder", "Set the volume of the video to 50%", "Turn the volume down",
		"Sube el volumen del último clip", "Baisse le volume du dernier clip", "Alza il volume della prima clip", "Abaixe o volume do último clipe", "आखिरी क्लिप का वॉल्यूम बढ़ाओ", "最後のクリップの音量を上げて", "把最后一个片段的音量调低",
	],
};

test("an edit of the speed, the look, the turn or the loudness is known by its words, in eight languages", () => {
	for (const [tool, messages] of Object.entries(BY_WORDS)) {
		for (const message of messages) assert.equal(toolByWords(message, 18), tool, message);
	}
});

test("a word that is not known, a second edit, a title or a new video leaves the question to the model", () => {
	for (const message of [
		"Make the title darker", "Rotate the title", "Make the captions brighter", "Make the crossfade slower", "Speed up the music", "make the voice louder", "Blur the background of the last clip", "Blur the face", "Slow zoom on the last clip", "Add a slow fade", "Fade the last clip to black", "Freeze the last frame",
		"The last clip is too dark", "The last clip is slower now", "Why is the last clip so dark?", "Is the last clip faster?", "What is the speed of the last clip?", "Don't make it darker", "Make the first clip darker but not the last",
		"Speed up and darken the last clip", "Make the last clip brighter and louder", "Make it cinematic and add music",
		"Make it dark blue", "Make the last clip a bit bigger", "Make the video shorter", "Move the last clip down", "Turn it down", "Put the last clip on the left", "Pon el último clip más alto", "Give it a new look", "Light up the room",
		"Make a dark video", "Make a black and white video", "Create a fast clip", "make a black and white slideshow", "Make a slow motion video about cats", "Haz un video en blanco y negro", "Fais une vidéo au ralenti",
		"把视频放大一点", "把片段放在左边", "快把标题删掉", "動画を大きくして", "वीडियो को छोटा करो",
	]) assert.equal(toolByWords(message, 18), null, message);
});

test("'más oscuros' and 'plus sombres' behind a time say how it is to be, and not that more is meant", () => {
	for (const [message, rest] of [
		["Haz los primeros 5 segundos más oscuros", "haz mas oscuros"], ["Haz los últimos 3 segundos más rápidos", "haz mas rapidos"], ["Rends les 5 premières secondes plus sombres", "rends plus sombres"], ["Mute the first 5 seconds plus the last 2 seconds", "mute"],
	]) assert.equal(partOf(message)?.rest, rest, message);
	for (const message of ["Haz los primeros 5 segundos más largos", "Haz el clip 5 segundos más corto", "Rends le clip 5 secondes plus long", "Silencie os primeiros 5 segundos mas não o resto", "Silencia los primeros 5 segundos más los últimos 2"]) {
		assert.equal(partOf(message), null, message);
		assert.ok(timeIsUnclear(message, false), message);
	}
});

test("a part of the time has the verb of the order before it", () => {
	for (const [message, ...orders] of [
		["Make the title yellow and the first 5 seconds darker", "Make the title yellow", "Make the first 5 seconds darker"],
		["Make the first 5 seconds darker and the last 3 seconds brighter", "Make the first 5 seconds darker", "Make the last 3 seconds brighter"],
		["Haz el título amarillo y los primeros 5 segundos más oscuros", "Haz el título amarillo", "Haz los primeros 5 segundos más oscuros"],
		["Rends le titre jaune et les 5 premières secondes plus sombres", "Rends le titre jaune", "Rends les 5 premières secondes plus sombres"],
		["Put the title at the top and the last 3 seconds in slow motion", "Put the title at the top", "Put the last 3 seconds in slow motion"],
	]) assert.deepEqual(ordersIn(message), orders, message);
	for (const message of ["Mute the first 3 seconds and the last 2 seconds", "Make the first 5 seconds and the last 5 seconds darker", "Make the title bigger and the first 5 seconds", "Change the title to Mind the first 5 seconds", "Make the title say Watch and the first 5 seconds free"]) assert.deepEqual(ordersIn(message), [], message);
});

test("two edits with one verb, or one object at the end, are two orders, and each says what it is for", () => {
	for (const [message, ...orders] of [
		["Make the first 3 seconds darker and slower", "Make the first 3 seconds darker", "slower"],
		["Make the last clip black and white and mirrored", "Make the last clip black and white", "mirrored"],
		["Make the first 3 seconds darker, slower and silent", "Make the first 3 seconds darker", "slower", "silent"],
		["Rends les 5 premières secondes plus sombres et plus lentes", "Rends les 5 premières secondes plus sombres", "plus lentes"],
		["आखिरी क्लिप को गहरा और धीमा करो", "आखिरी क्लिप को गहरा", "धीमा करो"],
		["把最后一个片段调暗并放慢", "把最后一个片段调暗", "放慢"],
		["Mute and mirror the last clip", "Mute the last clip", "mirror the last clip"],
		["Mute, mirror and slow down the last clip", "Mute the last clip", "mirror the last clip", "slow down the last clip"],
		["Silencia y refleja el último clip", "Silencia el último clip", "refleja el último clip"],
		["Speed up and darken the video", "Speed up the video", "darken the video"],
		["Delete the first clip and mute and mirror the last one", "Delete the first clip", "mute the last clip", "mirror the last clip"],
		// The piece is longer once it is slower.
		["Slow down and blur the first 3 seconds", "Slow down the first 3 seconds", "blur"],
		["Mute it and mirror the last clip", "Mute it", "mirror the last clip"],
		["Siléncialo y refleja el último clip", "Siléncialo", "refleja el último clip"],
		["Mute and add music", "Mute", "add music"],
	]) assert.deepEqual(ordersIn(message), orders, message);
	for (const message of ["Make the last clip black and white", "Make the title bigger and red", "Make the last clip slower and darker than the first"]) assert.deepEqual(ordersIn(message), [], message);
});

test("a later edit that does not say what it is for is for what was just edited", () => {
	const rows = [1, 2, 3].map((n) => ({ id: `video-${n}`, kind: "media", on: "video", start: n * 6 - 6, duration: 6 }));
	const latest = (order: string, ids: string[], tool = "editor_set_effects") => onThePieces(tool, order, rows, { edited: new Set(), latest: ids, from: new Map() }, () => null);
	for (const order of ["sharper", "धीमा करो", "放慢", "plus lentes", "mirrored", "black and white", "もっと暗くして"]) {
		assert.ok(saysNotOnWhat(order), order);
		assert.deepEqual(latest(order, ["video-3"]), ["video-3"], order);
	}
	const cut = [{ ...rows[0], duration: 3 }, { ...rows[0], id: "piece", start: 3, duration: 3 }, ...rows.slice(1)];
	const behindAPart = (tool: string, order: string) => onThePieces(tool, order, cut, { edited: new Set(["video-1"]), latest: ["video-1"], from: new Map([["piece", "video-1"]]) }, () => null);
	assert.deepEqual(behindAPart("editor_set_effects", "darker"), ["video-1"]);
	for (const [tool, order] of [["editor_set_audio", "unmute"], ["editor_set_speed", "normal speed"], ["editor_set_speed", "velocidad normal"]]) assert.deepEqual(behindAPart(tool, order), ["piece", "video-2", "video-3"], order);
	for (const order of ["Slow down the video", "darken everything", "mute the last clip", "blur the first 3 seconds", "make all the clips darker", "पूरे वीडियो को धीमा करो", "把视频放慢", "make the title bigger", "mute the music", "mute the voices"]) assert.ok(!saysNotOnWhat(order), order);
});

test("the look is the one the words name: 'Escureça' was made warmer", () => {
	const clips = [{ id: "video-1", kind: "media", start: 0, duration: 6 }, { id: "video-2", kind: "media", start: 6, duration: 6 }];
	const asked = (message: string) => {
		const { look, strength } = (plainForm("editor_set_effects", message, clips, 12)?.schema.properties ?? {}) as Record<string, { enum: string[] }>;
		return [look.enum.length > 3 ? "any" : look.enum.join(), Boolean(strength)];
	};
	for (const [message, look, much = false] of [
		["Escureça os últimos 3 segundos", "darker"], ["Darken the last clip", "darker"], ["Haz el último clip más oscuro", "darker"], ["把最后一个片段调暗", "darker"], ["Make the last clip a little darker", "darker", true], ["Make the last clip much brighter", "brighter", true], ["make the last clip 20% darker", "darker", true],
		["make the first clip black and white", "black and white"], ["最初のクリップをぼかして", "blur"], ["पहले क्लिप को धुंधला करो", "blur"], ["Give the last clip a vintage look", "vintage"],
		// Which way it goes, or what the dark one is to be, is left to the model.
		["Fix the dark clip", "any", true], ["Make the last clip pop", "stronger colours,more contrast", true], ["Make the dark clip brighter", "darker,brighter"], ["Turn the brightness of the last clip up and down", "any"],
	] as Array<[string, string, boolean?]>) assert.deepEqual(asked(message), [look, much], message);
	assert.ok(isOneEdit("Make the last clip black and white"));
	assert.ok(!isOneEdit("Make the dark clip brighter"));
	const { schema } = plainForm("editor_set_effects", "Make the last clip black and white", clips, 12) ?? { schema: {} };
	assert.equal(onlyAnswer(schema, ["video-2"]), null, "the clip is not held to the one that is named yet");
});

test("“the rest” is an object like any other: its tool is known, and two verbs before it are both for it", () => {
	for (const [tool, ...orders] of [
		["editor_set_audio", "mute the rest", "mute the others", "silencia el resto", "coupe le son du reste", "silenzia il resto", "silencie o resto", "बाकी म्यूट करो", "残りをミュートして", "把剩下的静音"],
		["editor_set_effects", "make the rest black and white", "blur everything else", "pon el resto en blanco y negro", "残りを白黒にして"],
		["editor_set_speed", "speed up the rest of the video", "accélère le reste", "बाकी को तेज़ करो", "剩下的加速"],
		["editor_set_props", "mirror the rest", "refleja el resto"],
	]) {
		for (const order of orders) assert.equal(toolByWords(order, 18), tool, order);
	}
	for (const order of ["leave the rest", "do something with the rest"]) assert.equal(toolByWords(order, 18), null, order);
	for (const [message, ...orders] of [
		// The mute was for the first clip.
		["Mirror the first clip, then mute and mirror the rest", "Mirror the first clip", "mute the rest", "mirror"],
		["Blur the first clip; mute and mirror the second one", "Blur the first clip", "mute the second clip", "mirror the second clip"],
		["Refleja el primer clip y silencia y acelera el último", "Refleja el primer clip", "silencia el último clip", "acelera el último clip"],
		["Mute the video and mirror and blur the last clip", "Mute the video", "mirror the last clip", "blur the last clip"],
		["Mirror the first 3 seconds and mute, then speed up the last clip", "Mirror the first 3 seconds", "mute", "speed up the last clip"],
		["Make the first clip darker, slower and mute the rest", "Make the first clip darker", "slower", "mute the rest"],
		["Make the rest darker and slower", "Make the rest darker", "slower"],
	]) assert.deepEqual(ordersIn(message), orders, message);
});
