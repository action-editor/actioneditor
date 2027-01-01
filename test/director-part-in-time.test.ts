/**
 * An edit that is asked for a part of the time: "Mute the first 5 seconds", "black and white, but keep the last 3
 * seconds in colour". The whole clip was changed, and that told as done, on a signed-in person's video (2026-12-30).
 * A time that is not understood is asked about: nothing is done to the whole of a clip then.
 *
 * Run: pnpm exec tsx test/director-part-in-time.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { onThisClip, putOn, runOfClips, timeByClips, titlesByClips, whatGoes, worksOn } from "../lib/ai-director/clip-places";
import type { Row } from "../lib/ai-director/closing-up";
import { withDigits } from "../lib/ai-director/number-words";
import { fromAClip, onThePart, onThePieces, partAsked, type Pieces, pieceAt, saysNotWhen, soundAt } from "../lib/ai-director/part-in-time";
import { cutsTimeForAThing, type Step } from "../lib/ai-director/plain-steps";
import { leavesTheRest, partOf, restOfAClip, saysTheRest } from "../lib/ai-director/part-of-time";
import { theTitle } from "../lib/ai-director/pointed-at";
import { heardOnlyThen, measuredBy, soundWanted, trackGoes } from "../lib/ai-director/sound-words";
import { stretchesIn } from "../lib/ai-director/stretch-of-time";
import { plain } from "../lib/ai-director/translate-request";
import { whatStays } from "../lib/ai-director/what-stays";

const LONG = 18;
const [ONE, TWO, THREE]: Row[] = [0, 6, 12].map((start, i) => ({ id: `video-${i + 1}`, kind: "media", start, duration: 6, track: "v", on: "video" }));
const MUSIC: Row = { id: "music", kind: "media", start: 0, duration: LONG, track: "a", on: "audio" };
const TITLES: Row[] = [["text-1", 0, 4], ["text-2", 13, 5]].map(([id, start, duration]) => ({ id, kind: "text", text: `Title ${id}`, start, duration, track: "t", on: "text" }) as Row);
const ROWS = [ONE, TWO, THREE, MUSIC, ...TITLES];
const STATE = {
	tracks: ["v", "a", "t"].map((id) => ({ id, type: { v: "video", a: "audio", t: "text" }[id], clips: ROWS.filter(({ track }) => track === id) })),
	textClips: TITLES,
} as unknown as Parameters<typeof worksOn>[1];

const inShort = (stretches: ReadonlyArray<{ start: number; end: number }>) => stretches.map(({ start, end }) => `${start}-${end}`).join(" ");
const asked = (tool: string, request: string, rows: readonly Row[] = ROWS) => partAsked(tool, request, rows, LONG, (text) => worksOn(text, STATE));
/** On which clips, where on them, and "?" where the model says which clips. */
const where = (tool: string, request: string) => {
	const part = asked(tool, request);
	if (!part) return saysNotWhen(tool, request) ? "asks" : "whole clips";
	if (!part.ids) return "?";
	return part.ids.map((id) => `${id} ${inShort(part.on(ROWS.find((row) => row.id === id) as Row))}`).join(", ") || "asks";
};

test("the part of the time is read in every language of the app, and the edit is what is left of the words", () => {
	const messages: Array<[string, string[]]> = [
		["0-5", [
			"Mute the first 5 seconds", "Mute the first five seconds", "Mute the video for the first 5 seconds", "Mute the 5 seconds at the start", "Mute from the start to 5 seconds", "Mute the video until 5 seconds", "Mute the video till the 5 second mark",
			"Silencia los primeros cinco segundos", "Silencia desde el principio hasta los 5 segundos", "Coupe le son des cinq premières secondes", "Coupe le son du début jusqu'à 5 secondes", "Silenzia i primi 5 secondi", "Silencie os primeiros 5 segundos",
			"पहले 5 सेकंड म्यूट करो", "शुरू के 5 सेकंड म्यूट करो", "वीडियो को 5 सेकंड तक म्यूट करो", "最初の5秒をミュートして", "はじめの五秒をミュートして", "動画を5秒までミュートして", "把前5秒静音", "把开头五秒静音",
			"Mute the first 5 seconds and leave the rest as it is", "Silencia los primeros 5 segundos y deja el resto igual", "Coupe le son des 5 premières secondes et laisse le reste comme ça", "Silenzia i primi 5 secondi e lascia il resto com'è",
			"Silencie os primeiros 5 segundos e deixe o resto como está", "पहले 5 सेकंड म्यूट करो और बाकी वैसे ही रहने दो", "最初の5秒をミュートして、残りはそのままにして", "把前5秒静音，其他不变",
		]],
		["15-18", [
			"Mute the last 3 seconds", "Mute the final three seconds", "Mute the 3 seconds at the end", "Mute the video after 15 seconds", "Mute the video from 15 seconds to the end", "Mute the video from 0:15 on",
			"Silencia los últimos tres segundos", "Silencia 3 segundos al final", "Coupe le son des 3 secondes de la fin", "Coupe le son de 15 secondes à la fin", "Silenzia i 3 secondi alla fine", "Silencie os 3 segundos do final",
			"आखिरी तीन सेकंड म्यूट करो", "अंत के 3 सेकंड म्यूट करो", "最後の3秒をミュートして", "ラスト三秒をミュートして", "15秒から最後までミュートして", "把后3秒静音", "把最后三秒静音", "从15秒到最后静音",
		]],
		["4-8", [
			"Mute it from the 4th to the 8th second", "Assombris de la 4ème à la 8ème seconde", "Oscurece del 4º al 8º segundo", "4वें सेकंड से 8वें सेकंड तक म्यूट करो", "4秒目から8秒目まで暗くして", "把第4秒到第8秒调暗", "把第4到第8秒调暗",
			"Mute the video from 4 to 8 seconds", "Mute seconds 4 to 8", "Mute it from 0:04 to 0:08", "Mute the audio from second 4 to second 8", "Mute only the part between four and eight seconds", "Mets en noir et blanc de 4 à 8 secondes", "4秒から8秒までミュートして", "把4到8秒静音"]],
		["5-18", [
			"Blur the video but keep the first 5 seconds sharp", "Keep the first 5 seconds in color and make the rest black and white", "Blur the video after the first five seconds", "Make everything black and white except the first 5 seconds",
			"Pon el video en blanco y negro pero deja los primeros 5 segundos en color", "Pon el video en blanco y negro después de los primeros cinco segundos", "Mets la vidéo en noir et blanc mais garde les 5 premières secondes en couleur",
			"Garde les 5 premières secondes en couleur et mets le reste en noir et blanc", "Metti il video in bianco e nero ma lascia i primi 5 secondi a colori", "Deixe o vídeo em preto e branco mas mantenha os primeiros 5 segundos em cores",
			"वीडियो को ब्लैक एंड व्हाइट करो लेकिन पहले 5 सेकंड रंगीन रखो", "पहले 5 सेकंड रंगीन रखो और बाकी को ब्लैक एंड व्हाइट करो", "पहले पाँच सेकंड के बाद वीडियो को ब्लैक एंड व्हाइट करो", "動画を白黒にして、最初の5秒はカラーのままにして",
			"最初の5秒はそのままで、残りを白黒にして", "最初の5秒以外を白黒にして", "把视频变成黑白，但前5秒保持彩色", "前5秒保持彩色，其他变成黑白", "除了前5秒，全部变成黑白",
		]],
		["0-15", ["Mute the video until the last 3 seconds", "Mute everything but the last three seconds", "Mute the video but keep the last 3 seconds audible", "Silencia el video hasta los últimos 3 segundos", "最後の3秒までミュートして"]],
		["0-3 15-18", [
			"Mute the first and last 3 seconds", "Mute the first 3 and the last 3 seconds", "Mute the first 3 seconds and the last 3 seconds", "Silencia los primeros y los últimos 3 segundos", "Coupe le son des 3 premières et des 3 dernières secondes",
			"Silenzia i primi 3 e gli ultimi 3 secondi", "Silencie os primeiros 3 e os últimos 3 segundos", "पहले 3 और आखिरी 3 सेकंड म्यूट करो", "最初と最後の3秒をミュートして", "把前3秒和后3秒静音",
		]],
		["3-15", ["Mute everything except the first 3 and the last 3 seconds", "Mute the middle 12 seconds"]],
		["9-18", ["Mute the second half of the video", "Mute the last half", "Leave the first half as it is and mute the second half", "前半はそのままで、後半をミュートして", "前半部分不变，后半部分静音"]],
		["0-9", [
			"Lower the volume in the first half and leave the second half as it is", "Leave the second half as it is and mute the first half", "Baja el volumen en la primera mitad y deja la segunda mitad como está", "Coupe le son de la première moitié et laisse la deuxième moitié comme ça",
			"Silenzia la prima metà e lascia la seconda metà così", "Silencie a primeira metade e deixe a segunda metade como está", "पहले आधे हिस्से को म्यूट करो और दूसरा आधा वैसे ही रहने दो", "把前半部分静音，后半部分不变",
		]],
		["0-2", [
			"Blur the beginning of the video for 2 seconds", "Mute the beginning for two seconds", "Desenfoca el principio del video durante 2 segundos", "Floute le début de la vidéo pendant 2 secondes", "Sfoca l'inizio del video per 2 secondi",
			"Desfoque o início do vídeo por 2 segundos", "वीडियो की शुरुआत को 2 सेकंड के लिए ब्लर करो", "動画の冒頭を2秒間ぼかして", "把视频开头模糊2秒",
		]],
	];
	for (const [wanted, all] of messages) {
		for (const message of all) {
			const part = partOf(message);
			assert.equal(part && inShort(part.within({ start: 0, end: LONG })), wanted, message);
			assert.doesNotMatch(part?.rest ?? "", /\d|#|秒|second|segund|सेकंड|\b(?:rest|resto|reste)\b|残り|其他|बाकी/, `${message}: "${part?.rest}"`);
		}
	}
});

test("the part lies on the clips it falls on, or on the one that is named", () => {
	const cases: Array<[string, string, string]> = [
		["editor_set_audio", "Mute the first 5 seconds", "video-1 0-5, music 0-5"],
		["editor_set_audio", "Mute everything after 10 seconds", "video-2 10-12, video-3 12-18, music 10-18"],
		["editor_set_audio", "Mute the first 2 seconds of the last clip", "video-3 12-14"],
		["editor_set_audio", "Mute the last clip for the first 2 seconds", "video-3 12-14"],
		["editor_set_audio", "最後のクリップの最初の2秒をミュートして", "video-3 12-14"],
		["editor_set_audio", "把最后一个片段的前2秒静音", "video-3 12-14"],
		["editor_set_audio", "Mute the first second of every clip", "video-1 0-1, video-2 6-7, video-3 12-13"],
		["editor_set_audio", "Mute the music for the first 5 seconds", "?"],
		["editor_set_speed", "Slow down the last 3 seconds", "video-3 15-18"],
		["editor_set_speed", "Make it faster but keep the last 4 seconds at normal speed", "video-1 0-6, video-2 6-12, video-3 12-14"],
		["editor_set_speed", "Slow the second clip down after 2 seconds", "video-2 8-12"],
		["editor_set_speed", "Ralentis les 2 premières secondes du deuxième clip", "video-2 6-8"],
		["editor_set_effects", "Make the last 2 seconds of each clip darker", "video-1 4-6, video-2 10-12, video-3 16-18"],
		["editor_set_effects", "Make seconds 3 to 6 of the second clip darker", "video-2 9-12"],
		["editor_set_effects", "Blur the video between 4 and 8 seconds", "video-1 4-6, video-2 6-8"],
		["editor_set_props", "Mirror the first 3 seconds", "video-1 0-3"],
		["editor_set_effects", "Blur the beginning of the last clip for 2 seconds", "video-3 12-14"],
		["editor_set_audio", "把第2个片段的前3秒静音", "video-2 6-9"],
		["editor_set_motion", "Zoom in slowly over the last 3 seconds", "video-3 15-18"],
		["editor_set_motion", "Slowly zoom in from 4 to 8 seconds", "video-1 4-6, video-2 6-8"],
		["editor_set_motion", "Zoom out slowly in the last 2 seconds of the first clip", "video-1 4-6"],
		["editor_set_motion", "आखिरी 3 सेकंड में धीरे-धीरे ज़ूम इन करो", "video-3 15-18"],
		["editor_set_motion", "最後の3秒でゆっくりズームインして", "video-3 15-18"],
	];
	for (const [tool, message, wanted] of cases) assert.equal(where(tool, message), wanted, message);
});

test("a time that is not understood is asked about, and one that belongs to the edit is left to it", () => {
	for (const [tool, messages] of [
		["editor_set_audio", ["Mute it for 5 seconds", "Mute 5 seconds", "Mute the first few seconds", "Mute the first few seconds and the last 3 seconds", "Mute from 30 to 40 seconds", "Mute the first clip and the last 3 seconds", "Keep only the sound of the first 5 seconds", "5秒ミュートして", "静音5秒", "Silencia unos 5 segundos"]],
		["editor_set_effects", ["Make the video black and white but keep the first 5 seconds blurry", "Make everything black and white except the first 2 seconds of the last clip", "Darken the last clip for 3 seconds"]],
		["editor_set_speed", ["Slow down the clip for 5 seconds"]],
		["editor_set_motion", ["Zoom in slowly for 3 seconds"]],
	] as const) {
		for (const message of messages) assert.equal(where(tool, message), "asks", message);
	}
	for (const [tool, messages] of [
		["editor_set_audio", ["Fade out the music over the last 3 seconds", "Fade in the sound for 2 seconds", "Lower the music while I speak in the first 5 seconds", "Mute the last clip", "Mute the clip at 8 seconds", "Mute the 6 second clip", "Mute the second one"]],
		["editor_set_speed", ["Speed the video up to 10 seconds", "Speed up the video to 10 seconds", "Make the last clip 2 seconds slower", "Slow the last clip down by 2 seconds", "Haz el clip 2 segundos más lento", "把最后一个片段放慢2秒", "Freeze the last 2 seconds", "Speed ramp from 4 to 8 seconds"]],
		["editor_set_effects", ["Make the first clip black and white", "Make the clip at 8 seconds black and white"]],
		// A title is not cut in two.
		["editor_set_props", ["Make the title bigger for the first 3 seconds"]],
		["editor_set_crop", ["Crop the video to 16:10", "Crop it to 9:16"]],
		["editor_set_text", ["Make the title red for the first 3 seconds"]],
		["editor_set_motion", ["Zoom in slowly on the last clip", "Make the last clip fly in for 1 second"]],
	] as const) {
		for (const message of messages) assert.equal(where(tool, message), "whole clips", message);
	}
});

test("the clip is cut where the part begins and ends, the last cut first, and the edit goes to the piece between", () => {
	const steps = (tool: string, request: string, args: Record<string, unknown>, rows = ROWS) => {
		const part = asked(tool, request, rows);
		assert.ok(part, request);
		const whole = (part.ids ?? []).map((clipId): Step => ({ tool, args: { clipId, ...args }, says: clipId }));
		return onThePart(whole, part, rows).map(({ args: { clipId, op, time, ...more }, at, ofAPart }) => {
			assert.ok(ofAPart);
			return op === "split" ? `cut ${clipId} at ${time}` : `${clipId} at ${at?.time}${"affectLinkedAudio" in more ? " alone" : ""}`;
		});
	};
	assert.deepEqual(steps("editor_set_audio", "Mute the video from 4 to 8 seconds", { muted: true }), ["cut video-2 at 8", "cut music at 8", "cut video-1 at 4", "cut music at 4", "video-1 at 5", "video-2 at 7", "music at 6"]);
	assert.deepEqual(steps("editor_set_effects", "Make the first 6 seconds black and white", { effects: [] }), ["video-1 at 3"], "a whole clip needs no cut");
	assert.deepEqual(steps("editor_set_speed", "Slow down the first 2 seconds", { speed: 0.5 }), ["cut video-1 at 2", "video-1 at 1 alone"]);
	const own: Row = { ...ONE, id: "its-sound", track: "a2", on: "audio" };
	assert.deepEqual(steps("editor_set_speed", "Slow down the first 2 seconds", { speed: 0.5 }, [...ROWS, own]), ["cut video-1 at 2", "cut its-sound at 2", "video-1 at 1 alone", "its-sound at 1 alone"], "sound that was separated is cut and slowed with its picture");
	const part = asked("editor_set_audio", "Mute the last 3 seconds");
	assert.ok(part);
	const fade: Step = { tool: "editor_set_audio", args: { clipId: "music", fadeOut: 3 } };
	assert.deepEqual(onThePart([fade], part, ROWS), [fade], "a fade has its own time");
});

test("a slow zoom begins and ends with the part, and cuts nothing", () => {
	const zoom = (clipId: string): Step => ({ tool: "editor_set_keyframes", args: { clipId, keyframes: [{ time: 0, property: "scale.x", value: 1 }, { time: 6, property: "scale.x", value: 1.2 }] }, says: `${clipId}: zoom in` });
	const moved = (request: string) => {
		const part = asked("editor_set_motion", request);
		assert.ok(part?.ids, request);
		return onThePart(part.ids.map(zoom), part, ROWS).map(({ tool, args, says }) => [tool, (args.keyframes as Array<{ time: number; value: number }>).map(({ time, value }) => `${time}=${value}`).join(" "), says]);
	};
	assert.deepEqual(moved("Zoom in slowly over the last 3 seconds"), [["editor_set_keyframes", "3=1 6=1.2", "video-3: zoom in, from 15 to 18 s"]]);
	assert.deepEqual(moved("Slowly zoom in from 4 to 8 seconds").map(([, frames]) => frames), ["4=1 6=1.2", "0=1 2=1.2"]);
	// "In" and "on" are a part of what is asked for here.
	assert.equal(partOf("Slowly zoom in from 4 to 8 seconds")?.rest, "slowly zoom in");
	assert.equal(partOf("Turn the sound on from 4 to 8 seconds")?.rest, "turn the sound on");
	assert.equal(partOf("Turn on the sound in the first 3 seconds")?.rest, "turn on the sound");
});

test("the piece is found by its place once the cuts are made", () => {
	const pieces: Row[] = [{ ...ONE, duration: 4 }, { ...ONE, id: "piece", start: 4, duration: 2 }, TWO, THREE, MUSIC];
	assert.equal(pieceAt({ time: 5, track: "v" }, pieces)?.id, "piece");
	assert.equal(pieceAt({ time: 5, track: "a" }, pieces)?.id, "music");
});

test("'don't mute the first 5 seconds' turns their sound on, and any other such order is asked about", () => {
	for (const message of ["Don't mute the first 5 seconds", "No silencies los primeros 5 segundos", "Ne coupe pas le son des 5 premières secondes", "Non silenziare i primi 5 secondi", "Não silencie os primeiros 5 segundos", "पहले 5 सेकंड म्यूट मत करो", "最初の5秒をミュートしないで", "不要把前5秒静音"]) {
		assert.equal(where("editor_set_audio", message), "video-1 0-5, music 0-5", message);
		assert.equal(soundWanted(asked("editor_set_audio", message)?.request ?? ""), 1, message);
	}
	assert.equal(where("editor_set_effects", "Don't blur the first 5 seconds"), "asks");
	assert.equal(where("editor_set_effects", "Undo the blur in the first 5 seconds"), "video-1 0-5");
});

test("'the rest' behind an edit of a part is the other pieces, 'the rest of the first clip' is what is left of it, and 'it' is the piece", () => {
	const cut: Row[] = [{ ...ONE, duration: 5 }, { ...ONE, id: "piece", start: 5, duration: 1 }, TWO, THREE, MUSIC, ...TITLES];
	const done: Omit<Pieces, "before"> = { edited: new Set(["video-1"]), latest: ["video-1"], from: new Map([["piece", "video-1"]]) };
	const on = (tool: string, message: string, pieces = done) => onThePieces(tool, message, cut, pieces, (text) => worksOn(text, STATE));
	assert.deepEqual(on("editor_set_speed", "speed up the rest"), ["piece", "video-2", "video-3"]);
	assert.deepEqual(on("editor_set_audio", "silencia el resto"), ["piece", "video-2", "video-3", "music"]);
	for (const message of ["mute the rest", "delete the rest", "silencie o resto", "coupe le reste", "accélère le reste de la vidéo", "metti il resto in bianco e nero", "silenzia il resto del video", "deixe o resto em preto e branco", "बाकी को म्यूट करो", "残りを白黒にして", "其他静音"]) assert.ok(saysTheRest(message), message);
	for (const message of ["mute the rest of the first clip", "speed up the rest of it", "mute the rest of that clip", "silencia el resto del primer clip", "coupe le son du reste du premier clip", "silenzia il resto della prima clip", "silencie o resto do primeiro clipe", "पहले क्लिप का बाकी हिस्सा म्यूट करो", "最初のクリップの残りをミュートして", "把第一个片段的其余部分静音"]) {
		assert.deepEqual(on("editor_set_audio", message), ["piece"], message);
		assert.equal(saysTheRest(message), false, message);
	}
	for (const message of ["mirror it", "mute them", "silencie-os", "उन्हें म्यूट करो", "それをミュートして", "把它静音"]) assert.deepEqual(on("editor_set_audio", message), ["video-1"], message);
	for (const message of ["Mute the first 5 seconds and leave the rest as it is", "Leave the rest of the first clip as it is", "Mute the last clip", "mute the music and make it louder"]) assert.equal(on("editor_set_audio", message), null, message);
	assert.equal(on("editor_set_audio", "mute the rest", { edited: new Set(), latest: ["video-1"], from: new Map() }), null, "no part came before it");
	assert.equal(on("editor_set_text", "make the rest blue"), null);
	assert.equal(restOfAClip("Leave the rest of the first clip as it is"), null);
	for (const order of ["leave the rest as it is", "and keep the rest as it is", "y deja el resto como está", "laisse le reste tel quel", "残りはそのままにして", "बाकी रहने दो", "其余保持不变"]) assert.ok(leavesTheRest(order), order);
	assert.equal(leavesTheRest("mute the rest"), false);
});

test("'from the second clip on' is every clip up to the end, and the music from there", () => {
	const run = (message: string) => runOfClips(message, STATE);
	const says: Array<[string, { start: number; end: number } | undefined, string[]]> = [
		["video-2 video-3", { start: 6, end: 18 }, ["Mute the video from the second clip on", "mute everything from the second clip to the end", "Mute the second clip and everything after it", "Silencia el video a partir del segundo clip", "Coupe le son à partir du deuxième clip", "Silenzia il video dalla seconda clip in poi", "Silencie o vídeo a partir do segundo clipe", "दूसरे क्लिप से आगे सब म्यूट करो", "2番目のクリップ以降をミュートして", "从第二个片段开始静音"]],
		["video-3", { start: 12, end: 18 }, ["Mute everything after the second clip", "Borra todo lo que hay después del segundo clip", "Supprime tout après le deuxième clip", "Elimina tutto dopo la seconda clip", "Exclua tudo depois do segundo clipe", "दूसरे क्लिप के बाद सब हटाओ", "2番目のクリップの後を全部削除して", "删除第二个片段之后的所有内容"]],
		["video-1", { start: 0, end: 6 }, ["Mute everything before the second clip", "Delete the video until the second clip", "Elimina tutto prima della seconda clip"]],
		["video-3", undefined, ["Mute the clips after the second one", "Delete all the clips after clip 2", "删除第二个片段之后的所有片段"]],
		["", { start: 18, end: 18 }, ["Mute everything after the last clip"]],
	];
	for (const [ids, stretch, messages] of says) {
		for (const message of messages) {
			assert.equal(run(message)?.ids.join(" "), ids, message);
			assert.deepEqual(run(message)?.stretch, stretch, message);
		}
	}
	for (const message of ["Mute the clip after the second one", "Move the second clip to the end", "Put the logo on the second clip", "Copia el estilo desde el primer clip al segundo", "Add a title after the second clip", "从第二个片段删除音乐", "Make the video fade out after the last clip", "Don't mute the video from the second clip on"]) assert.equal(run(message), null, message);
	const part = fromAClip("editor_set_audio", ROWS, run("Mute everything after the second clip"));
	assert.deepEqual(part?.ids?.map((id) => `${id} ${inShort(part.on(ROWS.find((row) => row.id === id) as Row))}`), ["video-3 12-18", "music 12-18"]);
	assert.equal(fromAClip("editor_set_audio", ROWS, run("Mute the clips after the second one")), null, "the music is none of the clips");
	assert.equal(fromAClip("editor_set_speed", ROWS, run("Speed up everything after the second clip")), null);
});

test("a sound goes quiet while a clip plays, or from there on, and is cut nowhere else", () => {
	const when = (message: string) => timeByClips(message, STATE);
	// All of the music was gone for "Mute the music on the last clip", and "Done" was told (2026-12-31).
	const says: Array<[string, string[]]> = [
		["12-18", ["Mute the music on the last clip", "Mute the last clip's music", "Remove the music from the last clip", "Don't play the music on the last clip", "The last clip shouldn't have music", "And now mute the music on the last clip", "Quita la música durante el último clip", "No quiero música en el último clip", "Coupe la musique pendant le dernier clip", "Togli la musica dall'ultima clip", "Não quero música no último clipe", "आखिरी क्लिप में संगीत बंद करो", "最後のクリップの音楽を消して", "最后一个片段不要音乐", "Stop the music at the last clip", "Silencia la música cuando empiece el último clip"]],
		["6-18", ["Mute the music after the first clip", "The music should stop after the first clip", "Mute the music from the second clip on", "Silencia la música después del primer clip", "Coupe la musique après le premier clip", "Togli la musica dopo la prima clip", "Tire a música depois do primeiro clipe", "पहली क्लिप के बाद संगीत बंद करो", "最初のクリップの後は音楽を消して", "第一个片段之后把音乐静音", "删除第一个片段之后的音乐"]],
		["0-12", ["Mute the music before the last clip", "Mute the music until the last clip starts", "Mute the music on every clip but the last", "Silencia la música excepto en el último clip", "Coupe la musique jusqu'au dernier clip", "Togli la musica tranne nell'ultima clip", "Tire a música até o último clipe", "आखिरी क्लिप को छोड़कर संगीत बंद करो", "最後のクリップまで音楽を消して", "除了最后一个片段，把音乐静音"]],
		["0-6", ["Turn the music off in the first clip", "删除第一个片段的音乐", "Mute the music until the end of the first clip", "Mute the music from the beginning until the first clip ends"]],
		["0-12", ["Mute the music from the start of the video to the end of the second clip", "Silencia la música desde el principio hasta el final del segundo clip", "Coupe la musique du début jusqu'à la fin du deuxième clip", "Togli la musica dall'inizio fino alla fine della seconda clip", "Tire a música do início até o fim do segundo clipe", "दूसरी क्लिप खत्म होने तक म्यूजिक बंद करो", "2番目のクリップが終わるまで音楽を消して", "把音乐静音直到第二个片段结束"]],
		["6-12 12-18", ["Mute the music during the last two clips"]],
		["0-6 12-18", ["Mute the music on the first and the last clip"]],
	];
	for (const [at, messages] of says) {
		for (const message of messages) {
			const read = when(message);
			assert.ok(read && read !== "unclear", message);
			assert.equal(inShort(read.at), at, message);
			assert.equal(trackGoes(read.rest), true, message);
		}
	}
	for (const message of ["Lower the music during the last clip", "The music is too loud on the last clip", "Turn the music down by half on the last clip", "Baja la música en el último clip", "最後のクリップで音楽を小さくして", "最后一个片段的时候音乐小一点"]) {
		const read = when(message);
		assert.ok(read && read !== "unclear" && inShort(read.at) === "12-18", message);
		assert.equal(trackGoes(read.rest), false, message);
	}
	for (const message of ["Mute the music at the end of the last clip", "Mute the music between the first and the last clip", "Quita la música al final del último clip", "最后一个片段的结尾把音乐关掉"]) assert.equal(when(message), "unclear", message);
	for (const message of ["Mute the music", "Mute the last clip and the music", "Mute the last clip but keep the music", "Make the music as loud as the last clip", "The music is louder than the last clip", "Lower the music on every clip"]) assert.equal(when(message), null, message);
	// It is quiet everywhere else then. "Mute the music only on the last clip" is the other way round.
	for (const message of ["Play the music only on the last clip", "I only want music on the last clip", "Only the last clip should have music", "Quiero música solo en el último clip", "Mets la musique seulement sur le dernier clip", "Metti la musica solo sull'ultima clip", "Coloque a música só no último clipe", "सिर्फ आखिरी क्लिप में संगीत चाहिए", "最後のクリップだけ音楽を流して", "只在最后一个片段播放音乐"]) {
		const read = when(message);
		assert.ok(read && read !== "unclear" && inShort(read.at) === "12-18", message);
		assert.equal(heardOnlyThen(read.rest), true, message);
	}
	for (const message of ["Mute the music only on the last clip", "Lower the music only on the last clip", "Play the music on the last clip", "最後のクリップだけ音楽を消して"]) {
		const read = when(message);
		assert.equal(read && read !== "unclear" && heardOnlyThen(read.rest), false, message);
	}
	// "Keep" and "let" too: the last clip lost its music, or nothing changed (2026-12-31).
	for (const message of ["Keep the music only on the last clip", "The music should stay only on the last clip", "Let the music play on the last clip only", "Deja la música solo en el último clip", "Garde la musique seulement sur le dernier clip", "音乐只保留在最后一个片段"]) {
		assert.equal(whatStays(message), null, message);
		const read = when(message);
		assert.equal(read && read !== "unclear" && heardOnlyThen(read.rest), true, message);
	}
	assert.ok(whatStays("Keep the music on the last clip"));
	assert.equal(when("Start with no music, it should only come in with the last clip"), "unclear");
	for (const message of ["The music should end when the last clip begins", "The music should stop when the last clip comes", "La música debe parar cuando llega el último clip", "La musique doit s'arrêter quand le dernier clip arrive", "La musica deve fermarsi quando arriva l'ultima clip", "A música deve parar quando chega o último clipe", "最後のクリップになったら音楽を止めて"]) {
		const read = when(message);
		assert.equal(read && read !== "unclear" && inShort(read.at), "12-18", message);
	}
	// "That", "like", "è" and "más" say nothing of what it is measured by: all of the music was changed for them, or the wrong clip.
	const [first, last] = [["0-6", 1], ["12-18", -1]] as const;
	const said: Array<[readonly [string, number], string[]]> = [
		[first, ["I'd like the music quieter during the first clip", "Quiero que la música se oiga más baja en el primer clip", "Baja más la música en el primer clip", "Voglio che la musica sia più bassa nella prima clip", "Quero que a música fique mais baixa no primeiro clipe"]],
		[last, ["Nell'ultima clip la musica è troppo alta", "The music on the last clip is too loud", "La música del último clip está muy alta", "A música do último clipe está muito alta", "Quita la música que suena en el último clip", "最後のクリップの音楽が大きすぎる", "最后一个片段的音乐太大声了"]],
	];
	for (const [[wanted], messages] of said) {
		for (const message of messages) {
			const read = when(message);
			assert.equal(read && read !== "unclear" && inShort(read.at), wanted, message);
		}
	}
	const second = when("Sur le deuxième clip, je ne veux pas entendre la musique");
	assert.ok(second && second !== "unclear" && inShort(second.at) === "6-12" && trackGoes(second.rest));
	assert.equal(measuredBy("Turn the clips down so I can hear the music")?.track, "music");
	for (const message of ["I don't want to hear the music", "No quiero oír la música", "Non voglio sentire la musica", "Não quero ouvir a música"]) assert.deepEqual([measuredBy(message), trackGoes(message)], [null, true], message);
	// It is said where, and not understood: that is asked, and never all of the music.
	for (const message of ["Lower the music on the last clip and the first one", "Lower the music on the other clips", "Lower the music on the next clip", "Lower the music on the clip after the first one", "The music is good but too loud on the last clip", "Lower the music also on the last clip", "Lower the music when the title shows", "Lower the music on the seventh clip", "Baja la música mientras se ve el título"]) assert.equal(when(message), "unclear", message);
	for (const message of ["Lower the music on all the clips", "Lower the music over the video clips", "Lower the music in the video", "Make the music as loud as on the first clip"]) assert.equal(when(message), null, message);
	// The clip's own sound can be what stays: "mute everything but the last clip".
	assert.deepEqual(["Mute everything but the last clip", "Mute everything except on the last clip"].map((message) => {
		const read = when(message);
		return read && read !== "unclear" && read.itself;
	}), [true, false]);
	assert.equal(when("Mute the music but not the first clip"), null);
	const quiet = soundAt("mute the music", ROWS, [{ start: 12, end: 18 }], ["music"]);
	assert.ok(quiet);
	assert.deepEqual(onThePart([{ tool: "editor_set_audio", args: { clipId: "music", volume: 0 }, says: "" }], quiet, ROWS).map(({ args: { clipId, op, time }, at }) => (op === "split" ? `cut ${clipId} at ${time}` : `${clipId} at ${at?.time}`)), ["cut music at 12", "music at 15"]);
});

test("'this clip' is the one that is selected and 'here' is where the playhead stands, and never all of the music", () => {
	const when = (message: string, screen: { selected: string[]; playhead: number }) => {
		const read = timeByClips(message, STATE, screen);
		return read === null || read === "unclear" ? String(read) : inShort(read.at);
	};
	const [second, at8, none] = [{ selected: ["video-2"], playhead: 0 }, { selected: [], playhead: 8 }, { selected: [], playhead: 0 }];
	// With a clip selected, all of the music went for each of these, told as "Done." (2026-12-31).
	for (const message of [
		"Mute the music on this clip", "No music on this clip", "Turn the music down on the selected clip", "Mute the music here", "Quita la música en este clip", "Baja la música aquí", "Coupe la musique sur ce clip", "Baisse la musique ici",
		"Togli la musica in questa clip", "Abbassa la musica qui", "Tire a música neste clipe", "Abaixe a música aqui", "इस क्लिप में संगीत बंद करो", "यहाँ संगीत बंद करो", "このクリップの音楽を消して", "ここの音楽を消して", "把这个片段的音乐关掉", "这里不要音乐",
	]) {
		assert.equal(when(message, second), "6-12", message);
		assert.equal(when(message, at8), "6-12", message);
		assert.equal(when(message, none), "unclear", message);
	}
	for (const message of [
		"Mute the music from here on", "Stop the music here", "The music should stop here", "Silencia la música a partir de aquí", "Para la música aquí", "Coupe la musique à partir d'ici", "Arrête la musique ici", "Togli la musica da qui in poi", "Ferma la musica qui",
		"Tire a música daqui em diante", "यहाँ से संगीत बंद करो", "ここから音楽を消して", "ここで音楽を止めて", "从这里开始关掉音乐", "音乐在这里停",
	]) {
		assert.equal(when(message, second), "6-18", message);
		assert.equal(when(message, at8), "8-18", message);
	}
	for (const message of ["Mute the music until here", "Silencia la música hasta aquí", "Tire a música até aqui", "यहाँ तक संगीत बंद करो", "ここまで音楽を消して", "到这里为止关掉音乐"]) assert.equal(when(message, at8), "0-8", message);
	assert.deepEqual([when("Mute the music after this clip", second), when("Mute the music except on this clip", second)], ["12-18", "0-6 12-18"]);
	// The music itself is selected, "cut the music here" splits it, and "this video" is all of it.
	assert.equal(when("Mute this clip", { selected: ["music"], playhead: 0 }), "null");
	for (const message of ["Cut the music here", "Mute the music in this video", "Mute the music"]) assert.equal(when(message, second), "null", message);
	// The zoom went on the first clip where the model named that.
	const chosen = (message: string, selected = ["video-2"]) => onThisClip(message, STATE, { selected, playhead: 0 })?.join(" ");
	for (const message of ["Mute this clip", "Zoom in on this clip", "Silencia este clip", "Coupe le son de ce clip", "Silenzia questa clip", "Silencie este clipe", "इस क्लिप को म्यूट करो", "このクリップをミュートして", "把这个片段静音"]) assert.equal(chosen(message), "video-2", message);
	assert.equal(chosen("Mute these clips", ["video-1", "video-2"]), "video-1 video-2");
	for (const message of ["Mute the clip after this one", "Mute every clip except this one", "Make this clip like the first clip", "Delete the title on this clip", "Mute the clips"]) assert.equal(chosen(message), undefined, message);
	assert.equal(chosen("Mute this clip", ["music"]), undefined);
	// The first title of the video was meant for it.
	const third = { selected: ["video-3"], playhead: 0 };
	for (const message of ["Delete the title on this clip", "Delete the titles on this clip", "Quita el título de este clip", "Supprime le titre de ce clip", "このクリップのタイトルを消して", "删除这个片段的标题"]) assert.equal(whatGoes(message, STATE, undefined, false, third)?.join(" "), "text-2", message);
	assert.equal(theTitle("Make the title on this clip red", ROWS, third)?.id, "text-2");
	assert.equal(theTitle("Make the title on this clip red", ROWS, second)?.id, undefined);
});

test("a zoom, a filter or a volume 'on the last clip' goes on that one", () => {
	const meant = (message: string) => (worksOn(message, STATE) ?? putOn(message, STATE))?.join(" ");
	// The first clip got it from a model in five languages, and nothing said that another was named (2026-12-31).
	const says: Array<[string, string[]]> = [
		["video-3", ["Zoom in on the last clip", "Put a blur on the last clip", "Turn the volume down on the last clip", "Zoom in on the face in the last clip", "Slow motion on the last clip", "Haz zoom en el último clip", "Mets un flou sur le dernier clip", "Fai uno zoom sull'ultima clip", "Coloque um desfoque no último clipe", "आखिरी क्लिप पर ज़ूम करो", "最後のクリップにズームして", "在最后一个片段上放大"]],
		["video-1", ["Add film grain to the first clip", "Turn the brightness up on the first clip"]],
		["video-2 video-3", ["Zoom in slowly on the last two clips"]],
		["video-1 video-3", ["Zoom in on the first and the last clip"]],
	];
	for (const [ids, messages] of says) for (const message of messages) assert.equal(meant(message), ids, message);
	for (const message of ["Make it dark like the last clip", "Make this one look like the last clip", "Copy the zoom from the first clip to the last clip", "Put a title on the last clip", "Zoom in until the last clip starts"]) assert.equal(putOn(message, STATE), null, message);
});

test("'the titles after the first clip' are those that are there then, and no clip", () => {
	// In Spanish, Portuguese and French all of the video behind that clip was cut out for it, in Chinese a clip (2026-12-31).
	const says: Array<[string, string[]]> = [
		["text-2", ["Get rid of the titles that come after the first clip", "Delete the titles that show up after the first clip", "Supprime les titres qui apparaissent après le premier clip", "Delete the titles after the first clip", "Delete the titles from the second clip on", "Delete the titles during the last two clips", "Quita los títulos después del primer clip", "Supprime les titres après le premier clip", "Elimina i titoli dopo la prima clip", "Apague os títulos depois do primeiro clipe", "पहली क्लिप के बाद के सारे टाइटल हटाओ", "最初のクリップの後のタイトルを全部消して", "删除第一个片段之后的所有标题"]],
		["text-1", ["Borra los títulos que hay antes del último clip", "Elimina i titoli che ci sono prima dell'ultima clip", "Delete all the titles before the last clip", "Delete all titles except on the last clip"]],
	];
	for (const [ids, messages] of says) for (const message of messages) assert.equal(whatGoes(message, STATE)?.join(" "), ids, message);
	// All of the video behind the clip was cut out for "the titles that come after it".
	const cut = [{ tool: "editor_edit_clip", args: { op: "rippleDeleteRange", start: 4, end: 18 }, says: "" }];
	for (const message of ["Drop the text behind the first clip", "Remove all my titles", "Quita los subtítulos de la segunda parte", "Take out the background music there", "删除所有标题", "タイトルを全部消して"]) assert.equal(cutsTimeForAThing(message, cut), true, message);
	for (const message of ["Delete the part with the title", "Cut out the scene with the text", "Cut out everything behind the title", "Delete the video after the title", "Delete the last clip"]) assert.equal(cutsTimeForAThing(message, cut), false, message);
	assert.equal(cutsTimeForAThing("Remove all my titles", [{ tool: "editor_edit_clip", args: { op: "delete", clipIds: ["text-1"] }, says: "" }]), false);
	assert.deepEqual(worksOn("Make the titles after the first clip red", STATE), ["text-2"]);
	assert.deepEqual(titlesByClips("Pon los títulos después del primer clip en rojo", STATE, true)?.ids, ["text-2"]);
	for (const message of ["Move the titles after the first clip", "Pon los títulos después del primer clip", "Put all the titles before the last clip"]) assert.equal(titlesByClips(message, STATE), null, message);
	for (const message of ["Quita los títulos después del primer clip", "Coupe le son après le premier clip", "Quita las transiciones después del primer clip", "Delete all the titles from the second clip on"]) assert.equal(runOfClips(message, STATE), null, message);
});

test("what is cut out of the video is read with number words, at both ends and up to the end", () => {
	const cuts: Array<[string, string[]]> = [
		["15-18", ["Delete the last three seconds", "Cut 3 seconds off the end", "Borra los últimos tres segundos", "Supprime les trois dernières secondes", "Elimina gli ultimi tre secondi", "Apague os últimos três segundos", "आखिरी तीन सेकंड हटाओ", "最後の三秒を削除して", "删除最后三秒", "删除后3秒"]],
		["15-18 0-2", ["Cut the first two and the last three seconds"]],
		["16-18 0-2", ["Remove the first and last 2 seconds"]],
		["12-18", ["Delete from 12 seconds to the end", "Borra desde el segundo 12 hasta el final", "12秒から最後まで削除して", "删除从12秒到最后的部分"]],
		["10-18", ["Delete everything after the first ten seconds", "Trim the video to ten seconds"]],
		["0-13", ["Delete everything before the last 5 seconds"]],
		["5-13", ["Keep the first and last 5 seconds"]],
		["7-11", ["Delete the middle 4 seconds"]],
		// Where to cut, how long two ends are together, and another clip.
		["", ["Trim 2 seconds on each end", "Cut the video in five seconds", "Cut after five seconds", "Delete the first 10 and the last 10 seconds", "Delete the second one", "Remove the logo after five seconds"]],
	];
	for (const [wanted, messages] of cuts) {
		for (const message of messages) assert.equal(inShort(stretchesIn(message, LONG) ?? []), wanted, message);
	}
});

test("a number is digits before a unit of time, and stays a word elsewhere", () => {
	for (const [message, wanted] of [
		["the first two and the last three seconds", "the first 2 and the last 3 seconds"], ["two and a half seconds", "2.5 seconds"], ["half a minute", "30 seconds"], ["Les cinq premières secondes", "les 5 premieres secondes"],
		["二十五秒", "25秒"], ["十秒", "10秒"], ["两秒", "2秒"], ["पाँच सेकंड", "5 सेकंड"],
		["Make the second one two seconds longer", "make the second one 2 seconds longer"], ["Mute the last two clips", "mute the last two clips"], ["第三个片段", "第三个片段"], ["म्यूट कर दो", "म्यूट कर दो"],
	]) {
		assert.equal(withDigits(plain(message)), wanted);
	}
});
