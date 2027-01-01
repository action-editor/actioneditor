/**
 * What people say of an open video and a model in the browser did something else for (Qwen 3.5 4B, set 31,
 * 2026-12-31): a held frame, a title that goes for a part of the time, a look for no clip in particular, a shake, an
 * abrupt end, "What can you do?", a clip counted with a digit. For signed-in people.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { endsAbruptly } from "@/lib/ai-director/abrupt-ending";
import { asAnOrder } from "@/lib/ai-director/complaints";
import { emphasisAsked } from "@/lib/ai-director/emphasis";
import { forbids, laterTools } from "@/lib/ai-director/open-video";
import { lookOfTheVideo, plainForm, toolByWords } from "@/lib/ai-director/plain-steps";
import { perhapsOff } from "@/lib/ai-director/taken-off";
import { asksWhatItCan } from "@/lib/ai-director/thanks";
import { titleSteps, titlesOff } from "@/lib/ai-director/title-times";

const VIDEO = [["v1", 0], ["v2", 6], ["v3", 12]].map(([id, start]) => ({ id: String(id), kind: "media", on: "video", start: Number(start), duration: 6, track: "t" }));
const SONG = { id: "song", kind: "media", on: "audio", start: 0, duration: 18, track: "a" };
const TITLES = [["t1", 0, 4], ["t2", 13, 5]].map(([id, start, duration]) => ({ id: String(id), kind: "text", on: "text", text: String(id), start: Number(start), duration: Number(duration), track: "x" }));
const ROWS = [...VIDEO, SONG, ...TITLES];

test("a frame is held by a clip that is made longer, whatever comes behind it", async () => {
	const held = async (request: string, answer: Record<string, unknown>, clip: Record<string, unknown> = {}) =>
		(await plainForm("editor_set_speed", request, VIDEO, 18)?.steps(answer, async () => ({ mediaType: "video", inPoint: 0, outPoint: 6, speed: 1, ...clip })))?.map(({ tool, args }) => [tool, args.outPoint ?? args.freezeFrames]);
	assert.deepEqual(await held("Freeze the last frame for 2 seconds", { clip: "v3", at: 18, seconds: 2 }), [["editor_edit_clip", 8], ["editor_set_speed", [{ time: 5.967, duration: 2.033 }]]], "the last frame, until the clip is over");
	assert.deepEqual(await held("Freeze the first clip at 2 seconds", { clip: "v1", at: 2, seconds: 3 }), [["editor_edit_clip", 9], ["editor_set_speed", [{ time: 2, duration: 3 }]]]);
	assert.deepEqual(await held("Hold the opening shot for a second", { clip: "v2", at: 6, seconds: 1 }), [["editor_edit_clip", 7], ["editor_set_speed", [{ time: 0, duration: 1 }]]], "`at` is a second of the video");
	assert.deepEqual(await held("Freeze the picture for 2 seconds", { clip: "v1", at: 6, seconds: 2 }, { mediaType: "image" }), [["editor_edit_clip", 8]], "a photo stands still anyway");
	// A second at which the clip is not seen is asked for again.
	const form = plainForm("editor_set_speed", "Freeze the last frame for 2 seconds", VIDEO, 18);
	assert.match(form?.cannotBe?.({ clip: "v3", at: 5, seconds: 2 }) ?? "", /v3 is seen from 12 s to 18 s/);
	assert.equal(form?.cannotBe?.({ clip: "v3", at: 18, seconds: 2 }) ?? null, null);
	for (const request of ["Unfreeze the last clip", "Slow the last clip down", "Pause the music for 2 seconds"]) assert.ok(!Object.keys((plainForm("editor_set_speed", request, VIDEO, 18)?.schema.properties ?? {}) as object).includes("at"), request);
});

test("a title goes for a part of the time, and stays for the rest", () => {
	const told = (request: string, more: { title?: string; several?: boolean } = {}) => {
		const steps = titleSteps(request, 18, ROWS, { several: false, ...more });
		return Array.isArray(steps) ? steps.map(({ args }) => (args.op === "delete" ? `delete ${(args.clipIds as string[]).join()}` : args.op === "move" ? `${args.clipId} from ${args.time}` : `${args.clipId} ${args.inPoint}-${args.outPoint}`)).join("; ") : steps;
	};
	for (const request of [
		"no title in the first 2 seconds please", "Remove the title from the first 2 seconds", "Hide the title in the first 2 seconds", "Don't show the title in the first 2 seconds", "Quita el título en los primeros 2 segundos",
		"Pas de titre pendant les 2 premières secondes", "Nessun titolo nei primi 2 secondi", "Sem título nos primeiros 2 segundos", "पहले 2 सेकंड में टाइटल मत दिखाओ", "最初の2秒はタイトルを消して", "前2秒不要标题",
	]) {
		assert.equal(told(request), "t1 2-4", request);
	}
	assert.equal(told("Hide the title after 2 seconds"), "t1 0-2", "not the one that comes later");
	assert.equal(told("No text in the last 2 seconds"), "t2 13-16");
	assert.equal(told("Hide the title in the first 5 seconds"), "delete t1", "it was seen only then");
	// It is wanted from then on: it had been deleted, being over by then.
	for (const request of [
		"Don't show the title until 5 seconds", "Hide the title until 5 seconds", "No title until 5 seconds", "Don't show the title before 5 seconds", "Hide the title before 5 seconds", "No muestres el título hasta los 5 segundos", "Pas de titre jusqu'à 5 secondes", "Ne montre pas le titre avant 5 secondes",
		"Non mostrare il titolo fino a 5 secondi", "Não mostre o título até 5 segundos", "5 सेकंड तक टाइटल मत दिखाओ", "5秒までタイトルを出さないで", "5秒之前不要显示标题",
	]) {
		assert.equal(told(request), "t1 from 5", request);
	}
	assert.equal(told("Don't show the title until 2 seconds"), "t1 2-4", "it goes on being seen after that");
	assert.equal(told("Don't show the title until 11 seconds"), "t1 from 11; t1 11-13", "the next one begins at 13");
	assert.equal(told("Don't show the title until 12.8 seconds"), "when", "there is no room left for it");
	assert.equal(told("Delete the title before 5 seconds"), "delete t1", "that one goes");
	assert.equal(told("No titles in the first 14 seconds", { several: true }), "delete t1; t2 14-18");
	assert.equal(told("No title from 6 to 10 seconds"), "none");
	// Seen before and after: no title can be cut in two.
	assert.deepEqual(told("Remove the title from 1 to 3 seconds"), { start: 1, end: 3 });
	for (const request of [
		"Remove the title", "Delete the title at the start", "Delete the title that starts at 13 seconds", "Remove the title at 3 seconds", "Delete the first 2 seconds, not the title", "Delete the title and the first 2 seconds",
		"Make the title red in the first 2 seconds", "Show the title for the first 2 seconds only", "Mute the first 2 seconds", "Remove the captions in the first 2 seconds", "Why is there no title in the first 2 seconds?",
	]) {
		assert.equal(titlesOff(request, 18), null, request);
	}
});

test("a look for no clip in particular is for the selected one, and else for all of the footage", () => {
	const those = (request: string, at: { selected?: string[]; playhead?: number } = {}, before = "", tool = "editor_set_effects") => lookOfTheVideo(tool, request, ROWS, at, before)?.join() ?? null;
	for (const request of ["The colors look washed out", "Make it black and white", "Make the video brighter", "The picture is too dark", "画面を明るくして"]) {
		assert.equal(those(request), "v1,v2,v3", request);
		assert.equal(those(request, { selected: ["v2"] }), "v2", request);
	}
	assert.equal(those("Make it shake", {}, "", "editor_set_props"), "v1,v2,v3");
	for (const request of ["Make the last clip brighter", "Make this clip brighter", "Blur it here", "Blur the background", "Don't make it darker", "Make the title brighter"]) assert.equal(those(request), null, request);
	assert.equal(those("Make it brighter", { playhead: 8 }), null, "which one 'it' is, the model says");
	assert.equal(those("Make it brighter", { selected: ["t1"] }), null, "nor whether it is the title that is selected");
	assert.equal(those("The colors look washed out", { selected: ["t1"] }), "v1,v2,v3");
	assert.equal(those("And make it brighter", {}, "Mute the last clip"), null, "the clip of the order before");
	assert.equal(those("Make it bigger", {}, "", "editor_set_props"), null, "only for a shake and its like");
});

test("a shake, a pulse and their like are read by words alone", () => {
	for (const [request, kind, intensity] of [
		["add a shake effect to clip 1", "shake", 1], ["Make the first clip shake", "shake", 1], ["Give the last clip a slight shake", "shake", 0.5], ["Stop the shake", "none", 1], ["Make it pulse", "pulse", 1],
		["Add a heartbeat effect to the first clip", "heartbeat", 1], ["Haz que el último clip tiemble", "shake", 1], ["Fais trembler le dernier clip", "shake", 1], ["最後のクリップを揺らして", "shake", 1], ["让最后一个片段抖动", "shake", 1],
	] as const) {
		const asked = emphasisAsked(request);
		assert.deepEqual([asked?.kind, asked?.intensity ?? 1], [kind, intensity], request);
		assert.equal(toolByWords(request, 18, ROWS), "editor_set_props", request);
	}
	for (const request of ["Make the title shake", "Don't shake the clip", "Add a flash transition between the clips", "Why does the video shake?", "Add a shake and mute the clip", "The clip is shaky"]) assert.equal(emphasisAsked(request), null, request);
});

test("a fade or a zoom out is an order, and no fade that is to go", () => {
	for (const request of ["fade the last clip out", "Fade it out", "Fade the last clip out at the end", "Zoom the last clip out", "Fade the title out"]) assert.equal(perhapsOff(request), null, request);
});

test("a complaint with 'can you fix that' behind it, or 'fix the title' in front, is the order it is without", () => {
	for (const [request, order] of [
		["The music is too loud, can you fix that?", "Make the music quieter"], ["The title is too small, please fix", "Make the title bigger"], ["the title is too small fix it", "Make the title bigger"], ["Fix the title, it's too small", "Make the title bigger"],
		["Can you fix the music? It's too loud", "Make the music quieter"], ["Could you adjust the first clip? It is too dark", "Make the first clip brighter"], ["The title is too small and the music is too loud, can you fix that?", "Make the title bigger and make the music quieter"],
		["music is too loud", "Make the music quieter"], ["Music's too loud on the last clip", "Make the music quieter on the last clip"], ["captions are too small", "Make the captions bigger"],
		["El título es demasiado pequeño, ¿lo puedes arreglar?", "Haz el título más grande"], ["Arregla el título, es muy pequeño", "Haz el título más grande"], ["Le titre est trop petit, tu peux le corriger ?", "Rends le titre plus grand"],
		["Corrige le titre, il est trop petit", "Rends le titre plus grand"], ["Il titolo è troppo piccolo, puoi sistemarlo?", "Rendi il titolo più grande"], ["Sistema il titolo, è troppo piccolo", "Rendi il titolo più grande"],
		["O título está muito pequeno, pode corrigir?", "Deixe o título maior"], ["Você pode corrigir o título? Está muito pequeno", "Deixe o título maior"], ["टाइटल बहुत छोटा है, ठीक कर दो", "टाइटल को बड़ा कर दो"],
		["タイトルが小さすぎるので直して", "タイトルを大きくして"], ["标题太小了，能改一下吗？", "把标题调大一点"],
	]) {
		assert.equal(asAnOrder(request), order, request);
	}
	// What it says of the captions is read by its own words.
	assert.equal(asAnOrder("the captions are hard to read, can you fix that"), "the captions are hard to read");
	for (const request of [
		"Fix the title", "Can you fix it?", "Fix the typo in the title", "Why is the title too small?", "Is the music too loud?", "How do I fix the title, it's too small?", "The export is too slow, can you fix that?", "Could you fix the app, it's too slow?",
		"Can you change the music? It's boring", "Change the music, it's too sad", "Can you change the title to Hello?", "The title is good, change it back", "Arregla el título", "Corrige le titre", "直して", "改一下",
	]) {
		assert.equal(asAnOrder(request), null, request);
	}
});

test("what is to stay is not made anew: no voice for 'keep the voices', no captions for 'keep the captions'", () => {
	const [voice, captions] = ["editor_add_voiceover", "editor_captions_from_audio"];
	for (const request of [
		"get rid of the music and keep the voices", "Keep the voice but remove the music", "Mute the music and leave her voice alone", "Quita la música y deja las voces", "Enlève la musique et garde les voix", "Togli la musica ma lascia la voce", "Tira a música e deixa as vozes",
		"संगीत हटाओ और आवाज़ रहने दो", "音楽を消して声は残して", "去掉音乐，保留人声",
	]) {
		assert.ok(forbids(voice, request), request);
		assert.deepEqual(laterTools([voice], request), [], request);
	}
	for (const request of ["Delete the last clip, leave the captions", "Supprime le dernier clip mais garde les sous-titres", "最後のクリップを消して字幕は残して", "删掉最后一个片段，保留字幕"]) assert.deepEqual(laterTools([captions], request), [], request);
	for (const request of [
		"Make the title red and add a voiceover", "Add a voiceover and keep the music", "Add a voiceover that says keep calm and bake on", "Keep the title and add a voice that reads it", "Deja la música y añade una voz en off", "Garde la musique et ajoute une voix off",
		"संगीत रहने दो और वॉइसओवर जोड़ो", "音楽はそのまま、ナレーションを追加して", "保留音乐，加上配音",
	]) {
		assert.ok(!forbids(voice, request), request);
		assert.deepEqual(laterTools([voice], request), [voice], request);
	}
	assert.deepEqual(laterTools([captions], "Keep the music and add captions"), [captions]);
	// "Can't" is no "don't".
	for (const request of ["I can't read the captions", "I can't read the captions, they are too small", "No se leen los subtítulos", "Je n'arrive pas à lire les sous-titres", "Non riesco a leggere i sottotitoli", "Não consigo ler as legendas", "字幕が読めない", "字幕看不清"]) assert.ok(!forbids("editor_captions_io", request), request);
	for (const request of ["Don't change the captions", "Don't touch the captions, make the title red", "No toques los subtítulos", "Ne touche pas aux sous-titres"]) assert.ok(forbids("editor_captions_io", request), request);
});

test("the middle clip is one by its place, in every language", () => {
	for (const [request, tool] of [
		["speed up the middle clip", "editor_set_speed"], ["acelera el clip del medio", "editor_set_speed"], ["accélère le clip du milieu", "editor_set_speed"], ["accelera la clip di mezzo", "editor_set_speed"], ["acelere o clipe do meio", "editor_set_speed"], ["बीच वाली क्लिप तेज़ करो", "editor_set_speed"],
		["silencia el clip del medio", "editor_set_audio"], ["borra el clip del medio", "editor_edit_clip"], ["supprime le clip du milieu", "editor_edit_clip"], ["बीच वाली क्लिप हटाओ", "editor_edit_clip"],
	]) {
		assert.equal(toolByWords(request, 18, VIDEO), tool, request);
	}
});

test("a video that ends too abruptly gets a fade out, in the language of the message", () => {
	for (const [request, order] of [
		["the ending feels abrupt", "Fade out the last clip"], ["The video ends too abruptly", "Fade out the last clip"], ["I think the ending is a bit abrupt.", "Fade out the last clip"], ["El video termina muy de golpe", "Haz un fundido de salida en el último clip"],
		["La fin est trop brusque", "Fais un fondu de sortie sur le dernier clip"], ["La fine è troppo brusca", "Fai una dissolvenza in uscita sull'ultima clip"], ["O final está muito abrupto", "Adicione um fade-out no último clipe"],
		["वीडियो अचानक खत्म हो जाता है", "आखिरी क्लिप को फेड आउट करो"], ["終わり方が唐突すぎる", "最後のクリップをフェードアウトして"], ["结尾太突然了", "让最后一个片段淡出"],
	]) {
		assert.equal(asAnOrder(request), order, request);
	}
	for (const request of ["The beginning feels abrupt", "The music ends too abruptly", "The first clip ends too abruptly", "The ending is great", "Make the ending abrupt", "Why does the video end so abruptly?"]) assert.equal(endsAbruptly(request), null, request);
});

test("'What can you do?' is no order, and is answered by the app", () => {
	for (const request of [
		"what can you do?", "What can I ask you?", "how can you help me", "Hi! What can you do?", "¿Qué puedes hacer?", "¿En qué me puedes ayudar?", "Que peux-tu faire ?", "Qu'est-ce que tu peux faire ?", "Cosa puoi fare?", "Come puoi aiutarmi?",
		"O que você pode fazer?", "आप क्या कर सकते हैं?", "何ができますか？", "你能做什么？", "你可以帮我做什么",
	]) {
		assert.equal(asksWhatItCan(request), true, request);
	}
	for (const request of ["What can you do about the noise?", "What can I do to make the title bigger?", "What did you do?", "Can you make the title bigger?", "¿Qué puedo hacer con la música?", "你能把标题放大吗？"]) assert.equal(asksWhatItCan(request), false, request);
});

test("a clip counted with a digit is that clip, and no speed or strength", () => {
	for (const request of ["Slow the 2nd clip down", "Ralentiza el 2º clip", "Ralentis le 2e clip", "Rallenta la 2ª clip", "Deixe o 2º clipe mais lento", "2番目のクリップをスローにして", "2つ目のクリップを速くして", "把第2个片段放慢"]) assert.equal(toolByWords(request, 18, VIDEO), "editor_set_speed", request);
	for (const request of ["Make the 2nd clip black and white", "2番目のクリップを白黒にして", "把第2個片段變成黑白"]) assert.equal(toolByWords(request, 18, VIDEO), "editor_set_effects", request);
	for (const request of ["Speed the last clip up 2x", "最後のクリップを2倍速にして"]) assert.equal(toolByWords(request, 18, VIDEO), "editor_set_speed", request);
});

test("a later order about the captions reaches the tool for them, and no other does", () => {
	const offered = ["editor_set_text", "editor_captions_io", "queue_approve"];
	assert.deepEqual(laterTools(offered, "Mute the last clip and make the captions pop"), ["editor_set_text", "editor_captions_io"]);
	assert.deepEqual(laterTools(offered, "Mute the last clip and don't touch the captions"), ["editor_set_text"]);
	assert.deepEqual(laterTools(offered, "Mute the last clip and make the title pop"), ["editor_set_text"]);
});

test("a video that is to pop gets more colour, and a look that is only the closest is told as that", async () => {
	const looks = (request: string) => ((plainForm("editor_set_effects", request, VIDEO, 18)?.schema.properties as Record<string, { enum?: string[] }>)?.look?.enum ?? []).join();
	// "Cinematic" was put on for it, with less colour than before.
	for (const request of ["make it pop more", "Make it punchier", "Fais ressortir les couleurs", "Fai risaltare i colori", "もっと映えるようにして", "让画面更有冲击力"]) assert.equal(looks(request), "stronger colours,more contrast", request);
	const told = async (request: string, look: string) => (await plainForm("editor_set_effects", request, VIDEO, 18)?.steps({ clips: ["v1"], look }, async () => ({})))?.map(({ says }) => says).join();
	assert.match((await told("Give the first clip a glitch look", "film grain")) ?? "", /^v1: film grain \(.*closest to what they asked for/);
	assert.equal(await told("Give the first clip some film grain", "film grain"), "v1: film grain");
	assert.equal(await told("Make the first clip pop more", "stronger colours"), "v1: stronger colours");
});

test("a typo is put right in the title, where there are no captions it could be in", () => {
	const told = [
		"theres a typo, it should say Thursday not Friday", "Fix the typo in the title", "Debería decir jueves, no viernes", "Il y a une faute de frappe, ça devrait dire jeudi", "C'è un refuso, dovrebbe dire giovedì",
		"Tem um erro de digitação, deveria dizer quinta", "टाइटल में स्पेलिंग गलत है", "誤字があります、木曜日にして", "有个错别字，应该是周四",
	];
	// The title was moved to second 0, where it was.
	for (const request of told) assert.equal(toolByWords(request, 18, ROWS), "editor_set_text", request);
	const captioned = [...ROWS, { id: "c1", kind: "caption", on: "captions", text: "hello", start: 0, duration: 1, track: "c" }];
	for (const request of told) assert.deepEqual([toolByWords(request, 18, VIDEO), toolByWords(request, 18, captioned)], [null, null], request);
	for (const request of ["Don't fix the typo", "Add a title that says typo", "What should the title say?", "The voiceover should say hello"]) assert.equal(toolByWords(request, 18, ROWS), null, request);
});
