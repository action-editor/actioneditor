/**
 * A sound, a clip or a title that stays while the others are muted, deleted or changed (lib/ai-director/kept-sound.ts,
 * what-stays.ts, `leftAlone`), and how long the reading of a message takes. "Mute the video but keep the music" muted
 * the music as well, "make the video black and white but leave the last clip as it is" changed that one too, and one
 * pattern for all that can be told to stay took a browser four seconds to build (2026-12-31).
 *
 *   pnpm exec tsx --test test/director-kept-sound.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { isAllOfIt } from "../lib/ai-director/all-of-it";
import { asAnOrder } from "../lib/ai-director/complaints";
import { leftAlone } from "../lib/ai-director/clip-places";
import type { Row } from "../lib/ai-director/closing-up";
import { sparing, without } from "../lib/ai-director/kept-sound";
import { lookMissed } from "../lib/ai-director/look-direction";
import { askedPolitely, intentByWords } from "../lib/ai-director/open-video";
import { ordersIn } from "../lib/ai-director/orders";
import { partOf } from "../lib/ai-director/part-of-time";
import { meansTheirSound, type Step, toolByWords } from "../lib/ai-director/plain-steps";
import { saysThis } from "../lib/ai-director/pointed-at";
import { measuredBy, soundTrackNamed } from "../lib/ai-director/sound-words";
import { otherLength, perhapsOff, takenOff } from "../lib/ai-director/taken-off";
import { asksForNothing } from "../lib/ai-director/thanks";
import { onlyStays, theOrder } from "../lib/ai-director/what-stays";
import { wishes } from "../lib/ai-director/wishes";

const FILMED: Row[] = ["one", "two", "three"].map((id, i) => ({ id, kind: "media", on: "video", track: "main", start: i * 6, duration: 6 }));
const TITLE: Row = { id: "title", kind: "text", on: "text", track: "titles", start: 0, duration: 4, text: "Sale" };
const MUSIC: Row = { id: "song", kind: "media", on: "audio", track: "sound", start: 0, duration: 18, name: "calm-music.mp3" };
const VOICE: Row = { id: "voice", kind: "media", on: "audio", track: "speech", start: 0, duration: 10, name: "voiceover.wav" };
const ALL = [...FILMED, TITLE, MUSIC, VOICE];

test("the voices that stay are the sound of the clips, and no half of the order", () => {
	for (const [request, order] of [
		["get rid of the music and keep the voices", "get rid of the music"], ["Keep the voice but remove the music", "remove the music"], ["Mute the music and leave her voice alone", "Mute the music"], ["Remove the music, keep the talking", "Remove the music"],
		["Remove the music, keep the voices, and delete the last clip", "Remove the music, and delete the last clip"], ["Mute the music on the last clip but keep the voices", "Mute the music on the last clip"], ["Quita la música y deja las voces", "Quita la música"],
		["Enlève la musique et garde les voix", "Enlève la musique"], ["Togli la musica ma lascia la voce", "Togli la musica"], ["Tira a música e deixa as vozes", "Tira a música"], ["संगीत हटाओ लेकिन आवाज़ें रहने दो", "संगीत हटाओ"],
		["音楽を消して声は残して", "音楽を消して"], ["去掉音乐，保留人声", "去掉音乐"], ["把音乐去掉，但保留说话声", "把音乐去掉"],
	]) {
		assert.deepEqual(theOrder(request), { order, keeps: [], spares: [] }, request);
	}
	// A voice-over has its own track, and the voices cannot be taken out of what a clip says.
	assert.deepEqual(theOrder("Enlève la musique et garde la voix off"), { order: "Enlève la musique", keeps: ["narration"], spares: [] });
	for (const request of ["Mute the video but keep the voices", "Mute everything except the voices", "Make the voices louder and the music quieter", "Keep the music under the voices", "Remove the music and add a voice", 'Add a title that says "Keep the voices, lose the music"', "声を大きくして", "把声音关掉"]) {
		assert.deepEqual(theOrder(request), { order: request, keeps: [], spares: [] }, request);
	}
});

test("a sound that is to stay is read beside the order, in every language", () => {
	for (const [keeps, order, ...messages] of [
		["music", "Mute the video", "Mute the video but keep the music", "Mute the video but not the music", "Mute the video, not the music", "Mute the video and don't touch the music"],
		["music", "Mute everything", "Mute everything, keep the music", "Mute everything but the music", "Mute everything except the music", "Mute everything except for the background music"],
		["music", "mute everything", "Except for the music, mute everything", "Apart from the music, mute everything"],
		["music", "mute everything else", "Keep the music and mute everything else"],
		["music", "Mute the sound", "Mute the sound but leave the music"],
		["music", "Make everything quieter", "Make everything quieter but keep the music as it is"],
		["music", "Quieter please", "Quieter please, but leave the music"],
		["music", "Delete the last clip", "Delete the last clip but keep the music"],
		["music", "Speed up the video", "Speed up the video but keep the music"],
		["narration", "Mute the music", "Mute the music but keep the voiceover"],
		["music+narration", "Mute the video", "Mute the video but keep the music and the voiceover"],
		["music", "Mute the video and delete the last clip", "Mute the video but keep the music and delete the last clip"],
		["music", "Silencia el video", "Silencia el video pero deja la música", "Silencia el video, no la música"],
		["music", "Silencia todo", "Silencia todo menos la música", "Silencia todo excepto la música"],
		["music", "Coupe le son de la vidéo", "Coupe le son de la vidéo mais garde la musique", "Coupe le son de la vidéo, pas la musique"],
		["music", "Muta il video", "Muta il video ma tieni la musica", "Muta il video tranne la musica"],
		["music", "Silencie o vídeo", "Silencie o vídeo mas deixe a música", "Silencie o vídeo, exceto a música"],
		["music", "वीडियो म्यूट करो", "वीडियो म्यूट करो लेकिन संगीत रहने दो"],
		["music", "सब म्यूट करो", "संगीत को छोड़कर सब म्यूट करो"],
		["music", "動画をミュートして", "動画をミュートして、音楽はそのままで"],
		["music", "ミュートして", "音楽以外をミュートして"],
		["music", "把视频静音", "把视频静音，保留音乐"],
		["music", "全部静音", "除了音乐以外全部静音"],
		["its", "Delete the last clip", "Delete the last clip and keep its sound", "Delete the last clip but keep the audio"],
		["its", "Supprime le dernier clip", "Supprime le dernier clip mais garde le son"],
		["its", "把最后一个片段删掉", "把最后一个片段删掉，保留声音"],
		["its", "Mute the first clip and delete the last one", "Mute the first clip and delete the last one but keep its sound"],
		["its", "Delete the second clip and close the gap", "Delete the second clip and close the gap but keep its sound", "Delete the second clip but keep its sound and close the gap"],
		// It goes on playing.
		["its", "Delete the last clip", "Delete the last clip but leave its audio playing", "Delete the last clip but let its sound play on", "Delete the last clip, but make sure its sound stays"],
		["music", "Cut the last 3 seconds", "Cut the last 3 seconds but let the music play on", "Cut the last 3 seconds, the music should keep playing", "Cut the last 3 seconds and make sure the music keeps playing"],
		["music", "Borra el último clip", "Borra el último clip pero deja que la música siga", "Borra el último clip, que la música siga sonando"],
		["music", "Supprime le dernier clip", "Supprime le dernier clip mais laisse la musique continuer", "Supprime le dernier clip mais laisse tourner la musique"],
		["music", "Elimina l'ultima clip", "Elimina l'ultima clip ma lascia suonare la musica"],
		["music", "Apague o último clipe", "Apague o último clipe mas deixe a música tocando"],
		["music", "आखिरी क्लिप हटा दो", "आखिरी क्लिप हटा दो लेकिन संगीत चलने दो"],
		["music", "最後のクリップを削除して", "最後のクリップを削除して、音楽は流し続けて", "最後のクリップを削除して、でも音楽はそのままで"],
		["music", "删掉最后一个片段", "删掉最后一个片段，但让音乐继续播放", "删掉最后一个片段，但保留音乐"],
		// "It" is nothing that is named behind it: the music was muted, and the clips were not (2026-12-31).
		["music", "Mute it", "Mute it but keep the music", "Mute it but not the music"],
		["music", "Siléncialo", "Siléncialo pero deja la música"],
		["music", "Coupe-le", "Coupe-le mais garde la musique"],
		["music", "Silenzialo", "Silenzialo ma lascia la musica"],
		["music", "Silencie-o", "Silencie-o mas deixe a música"],
		["music", "उसे म्यूट करो", "उसे म्यूट करो लेकिन संगीत रहने दो"],
		["music", "それをミュートして", "それをミュートして、でも音楽はそのままで"],
		["music", "把它静音", "把它静音，但保留音乐"],
		["", "Make it bigger but keep the shadow", "Make it bigger but keep the shadow"],
		// The music itself is to be changed, or the order is not one of its sound.
		["", "make the music quieter", "Keep the music but make it quieter"],
		["", "lower the music in the last clip", "Keep the music but lower it in the last clip"],
		["", "Mute the music", "Mute the music but keep the sound of the clips"],
		["", "Blur the last clip", "Blur the last clip but keep the sound"],
		["", "Add music", "Add music but keep the sound of the clips"],
	]) for (const message of messages) assert.deepEqual([theOrder(message).keeps.join("+"), theOrder(message).order], [keeps, order], message);
	// All of it is read by the model: what stays is a part of what the order is for, or nothing is said to stay.
	for (const message of [
		"Remove all the effects but keep the blur", "Remove everything from the last clip but keep the zoom", "Take the filters off but keep the blur",
		// "Más" and "mais" are "more" here, and no "but". What is let do something is told to do it.
		"Deja la música más baja", "Deja la música más alta en el último clip", "Deixe a música mais alta", "Deixe a música tocar mais alto", "Let the title fade in", "Let the music fade out", "Let the music start at 3 seconds", "The music keeps playing after the video ends",
		"Speed up the last clip but keep the sound", "Ne coupe pas la musique", "The music is good but too loud", "The music is fine but the title is too small", "Mute the last clip but the music is still too loud", "Add a title that says Everything but the music",
	]) assert.deepEqual(theOrder(message), { order: message, keeps: [], spares: [] }, message);
});

test("a clip or a title that is to be left alone is left out of the order, in every language", () => {
	const clips = FILMED.map(({ id, start = 0, duration = 0 }) => ({ id, start, duration, kind: "media" }));
	const texts = [["title", 0], ["end", 14]].map(([id, start]) => ({ id: String(id), start: Number(start), duration: 4, kind: "text", text: `${id}` }));
	const now = { tracks: [{ id: "main", type: "video", clips }, { id: "titles", type: "text", clips: texts }], textClips: texts };
	for (const [alone, order, ...messages] of [
		["three", "Make the video black and white", "Make the video black and white but leave the last clip as it is", "Make the video black and white but don't touch the last clip", "Make the video black and white but keep the last clip in colour", "Make the video black and white but keep the colour of the last clip", "Make the video black and white without changing the last clip"],
		["one", "Make everything brighter", "Make everything brighter, leave the first clip as it is"],
		["one", "darken the video", "Leave the first clip alone, darken the video"],
		["three", "Mute all the clips", "Mute all the clips but keep the sound of the last clip", "Mute all the clips but leave the last clip alone"],
		["three", "Mute it", "Mute it but leave the last clip alone"],
		["three", "Delete everything", "Delete everything but leave the last clip alone"],
		["title", "Make the video darker", "Make the video darker but leave the title alone"],
		["title", "Cut the first 3 seconds", "Cut the first 3 seconds but leave the title alone"],
		["title+end", "Make everything bigger", "Make everything bigger but don't touch the titles"],
		["end", "Make the titles red", "Make the titles red but leave the last title as it is"],
		["three", "Haz el video en blanco y negro", "Haz el video en blanco y negro pero deja el último clip como está", "Haz el video en blanco y negro pero no toques el último clip"],
		["three", "Mets la vidéo en noir et blanc", "Mets la vidéo en noir et blanc mais laisse le dernier clip tranquille", "Mets la vidéo en noir et blanc mais garde le dernier clip en couleur"],
		["three", "Metti il video in bianco e nero", "Metti il video in bianco e nero ma lascia l'ultima clip com'è"],
		["three", "Deixe o vídeo em preto e branco", "Deixe o vídeo em preto e branco mas não mexa no último clipe"],
		["three", "वीडियो को ब्लैक एंड व्हाइट करो", "वीडियो को ब्लैक एंड व्हाइट करो लेकिन आखिरी क्लिप को वैसे ही रहने दो"],
		["three", "動画を白黒にして", "動画を白黒にして、最後のクリップはそのままで", "動画を白黒にして、でも最後のクリップは変えないで"],
		["three", "把视频变成黑白", "把视频变成黑白，最后一个片段保持不变", "把视频变成黑白，但不要动最后一个片段"],
		// "But not": a model gave the look to the first clip alone.
		["three", "Make the video black and white", "Make the video black and white but not the last clip"],
		["three", "Mets la vidéo en noir et blanc", "Mets la vidéo en noir et blanc mais pas le dernier clip", "Mets la vidéo en noir et blanc mais pas le dernier"],
		["three", "वीडियो को ब्लैक एंड व्हाइट करो", "वीडियो को ब्लैक एंड व्हाइट करो लेकिन आखिरी क्लिप को नहीं"],
		["three", "把视频变成黑白", "把视频变成黑白，但最后一个片段不要"],
		["two", "Mute the first clip", "Mute the first clip but not the second one"],
		["one", "Add a fade but not on the first clip", "Add a fade but not on the first clip"],
		["", "The first clip is muted but not the second one", "The first clip is muted but not the second one"],
		// Of a clip that is not to be deleted "keep" says enough.
		["one", "Delete all the clips", "Delete all the clips but keep the first one", "Delete all the clips but keep the first clip"],
		["end", "Remove all the titles", "Remove all the titles but keep the last one"],
		["two", "Delete the first clip and mute the last one", "Delete the first clip, keep the second one and mute the last one"],
		["one", "Quita el título", "Quita el título pero deja el primer clip"],
		["one", "最後のクリップを消して", "最後のクリップを消して、最初のクリップは残して"],
		["one", "删除所有片段", "删除所有片段，但保留第一个"],
		["one", "आखिरी क्लिप हटाओ", "आखिरी क्लिप हटाओ और पहला क्लिप रहने दो"],
		["one", "Keep the first clip and delete the rest", "Keep the first clip and delete the rest"],
		["", "Cut the last clip in half and keep the first one", "Cut the last clip in half and keep the first one"],
		["", "Delete the first 3 seconds but keep the first clip", "Delete the first 3 seconds but keep the first clip"],
		["", "Remove the zoom but keep the last clip", "Remove the zoom but keep the last clip"],
		["", "Keep the last clip", "Keep the last clip"],
		// "The first one": of what, says the order.
		["one", "Blur the clips", "Blur the clips but leave the first one alone", "Blur the clips without touching the first one"],
		["end", "Make the titles red", "Make the titles red but leave the last one alone"],
		["three", "Oscurece los clips", "Oscurece los clips pero deja el último como está"],
		["three", "Assombris les clips", "Assombris les clips mais laisse le dernier tranquille"],
		["three", "Scurisci le clip", "Scurisci le clip ma lascia l'ultima così"],
		["three", "Escureça os clipes", "Escureça os clipes mas não mexa no último"],
		["three", "クリップを暗くして", "クリップを暗くして、最後のはそのままで"],
		["three", "把所有片段调暗", "把所有片段调暗，但最后一个不要动"],
		// It says by itself which ones the order is for.
		["three", "Don't touch the last clip, mute the others", "Don't touch the last clip, mute the others"],
		// What stays is the clip that the order is for, or a thing on it.
		["", "just mute the last clip", "Don't delete the last clip, just mute it"],
		["", "move the title up", "Don't touch the title, move it up"],
		["", "Remove all the effects from the clips but keep the colour of the last clip", "Remove all the effects from the clips but keep the colour of the last clip"],
	]) for (const message of messages) {
		const read = theOrder(message);
		assert.deepEqual([leftAlone(read.spares, now, () => "title").join("+"), read.order], [alone, order], message);
	}
	const step = (tool: string, args: Record<string, unknown>): Step => ({ tool, args });
	const looks = (...ids: string[]) => ids.map((clipId) => step("editor_set_effects", { clipId, effects: [] }));
	assert.deepEqual(without(looks("one", "two", "three"), ["three"]), looks("one", "two"));
	assert.deepEqual(without([step("editor_edit_clip", { op: "delete", clipIds: ["one", "three"] })], ["three"]).map(({ args }) => args), [{ op: "delete", clipIds: ["one"] }]);
	assert.deepEqual(without([step("editor_set_transition", { clipId: "two", nextClipId: "three", type: "crossfade" })], ["three"]), []);
	// A cut of time through it: none through a clip, and around a title.
	const cut = (start: number, end: number, more = {}) => step("editor_edit_clip", { op: "rippleDeleteRange", start, end, ...more });
	const closing: Row = { ...TITLE, id: "end", start: 14 };
	const rows = [...FILMED, TITLE, closing, MUSIC];
	assert.deepEqual([without([cut(0, 18)], ["three"], rows), without([cut(0, 12)], ["three"], rows)], [[], [cut(0, 12)]]);
	assert.deepEqual(without([cut(0, 3)], ["title"], rows), [cut(0, 3, { trackIds: ["main", "sound"] }), step("editor_edit_clip", { op: "move", clipId: "end", time: 11 })]);
	// In a new order of the clips it moves up with the others.
	const moves = ["three", "one", "two"].map((clipId, i) => step("editor_edit_clip", { op: "move", clipId, time: i * 6 }));
	assert.deepEqual([without(moves, ["two"]), without(moves.slice(2), ["two"])], [moves, []]);
	assert.equal(isAllOfIt("Mute all the clips", looks("one", "two").map(({ args }) => step("editor_set_audio", { clipId: args.clipId, volume: 0 })), { words: FILMED, alone: ["three"] }), true);
});

test("one clip is meant by \"it\" and \"this\", and the model is asked which", () => {
	for (const message of ["Mute it", "Mute it but keep the music", "Mute this clip", "Siléncialo", "Silenzialo", "Acelerala", "Coupe-le", "Silencie-o", "उसे म्यूट करो", "それをミュートして", "把它静音"]) assert.equal(saysThis(message), true, message);
	for (const message of ["Mute the video", "Mute this video", "Silencia todo", "全部ミュートして"]) assert.equal(saysThis(message), false, message);
});

test("the clips are meant, and not the music they are measured by", () => {
	for (const message of ["Mute all the clips", "Make the clips silent", "Turn the volume of the clips down", "Make all the clips quieter", "Quita el sonido de los clips", "Coupe le son de tous les clips", "सभी क्लिप म्यूट करो", "全部のクリップをミュートして", "把所有片段静音"]) assert.equal(meansTheirSound(message), true, message);
	for (const message of ["Mute the clips with people in them", "Mute the noisy clips", "Mute the clip", "Mute the last two clips", "Mute the intro", "Mute the video"]) assert.equal(meansTheirSound(message), false, message);
	// The music went down for the first (Qwen 3.5 4B, 2026-12-31).
	for (const [message, track, rest] of [
		["Make the clips quieter over the music", null, "make the clips quieter"], ["Make the last clip louder than the music", null, "make the last clip louder"], ["Los clips están más altos que la música", null, "los clips estan mas altos"], ["Les clips couvrent la musique", null, "les clips"], ["クリップを音楽より小さくして", null, "クリップを 小さくして"],
		["把片段的声音调得比音乐小", null, "把片段的声音调得 小"], ["Make the voiceover louder than the music", "narration", "make the voiceover louder"], ["Lower the music under the voiceover", "music", "lower the music"], ["Make the music louder than the clips", "music", undefined], ["Lower the music", "music", undefined],
	] as const) assert.deepEqual([soundTrackNamed(message), measuredBy(message)?.rest], [track, rest], message);
});

test("no step touches a sound that is to stay", () => {
	const mute = (...ids: string[]): Step[] => ids.map((clipId) => ({ tool: "editor_set_audio", args: { clipId, volume: 0 } }));
	const edit = (args: Record<string, unknown>): Step => ({ tool: "editor_edit_clip", args });
	const left = (steps: readonly Step[], keeps: Parameters<typeof sparing>[1], rows = ALL) => {
		const held = sparing(steps, keeps, rows);
		return typeof held === "string" ? held : held.map(({ args }) => args);
	};
	assert.deepEqual(left(mute("one", "two", "three", "song", "voice"), ["music"]), mute("one", "two", "three", "voice").map(({ args }) => args));
	assert.deepEqual(left(mute("one", "song", "voice"), ["music", "narration"]), mute("one").map(({ args }) => args));
	assert.deepEqual(left([edit({ op: "delete", clipIds: ["three", "song"] })], ["music"]), [{ op: "delete", clipIds: ["three"] }]);
	assert.deepEqual(left([edit({ op: "delete", clipIds: ["song"] })], ["music"]), []);
	// Time that is cut out is cut out of the other tracks.
	assert.deepEqual(left([edit({ op: "rippleDeleteRange", start: 0, end: 5 })], ["music"]), [{ op: "rippleDeleteRange", start: 0, end: 5, trackIds: ["main", "titles", "speech"] }]);
	// The clip goes, and its sound lies on a track of its own. So does music that is a part of the clip.
	const apart = [{ op: "separateAudio", clipId: "three" }, { op: "delete", clipIds: ["three"] }];
	assert.deepEqual(left([edit({ op: "delete", clipIds: ["three"] })], ["its"]), apart);
	assert.deepEqual(left([edit({ op: "delete", clipIds: ["three"] })], ["music"], [...FILMED, TITLE]), apart);
	assert.deepEqual(left([edit({ op: "delete", clipIds: ["title"] })], ["its"]), [{ op: "delete", clipIds: ["title"] }]);
	// One sound of a clip cannot go alone, and with a part of a clip its sound is cut. Where no clip plays there is none.
	assert.equal(left(mute("one", "two", "three"), ["music"], [...FILMED, TITLE]), "mixed");
	assert.equal(left([edit({ op: "rippleDeleteRange", start: 0, end: 5 })], ["its"]), "cut");
	assert.deepEqual(left([edit({ op: "rippleDeleteRange", start: 18, end: 20 })], ["its"]), [{ op: "rippleDeleteRange", start: 18, end: 20 }]);
	// "Delete the second clip but keep its sound and close the gap": it lies apart by then, and the others move up over it.
	const laid: Row = { id: "sound", kind: "media", on: "audio", track: "new", start: 6, duration: 6, name: "two.mp4" };
	for (const keeps of [["its"], ["music"]] as const) assert.deepEqual(left([edit({ op: "rippleDeleteRange", start: 6, end: 12 })], keeps, [FILMED[0], FILMED[2], TITLE, laid]), [{ op: "rippleDeleteRange", start: 6, end: 12, trackIds: ["main", "titles"] }]);
});

test("an order is done to its end when all but the sound that stays has changed", () => {
	const mute = (...ids: string[]): Step[] => ids.map((clipId) => ({ tool: "editor_set_audio", args: { clipId, volume: 0 } }));
	const rows = [...FILMED, MUSIC];
	assert.equal(isAllOfIt("Mute all the clips", mute("one", "two", "three"), { words: rows }), false);
	assert.equal(isAllOfIt("Mute all the clips", mute("one", "two", "three"), { words: rows, keeps: ["music"] }), true);
	const deletes = (...clipIds: string[]): Step[] => [...["one", "three"].map((clipId) => ({ tool: "editor_edit_clip", args: { op: "separateAudio", clipId } })), { tool: "editor_edit_clip", args: { op: "delete", clipIds } }];
	assert.equal(isAllOfIt("Delete the first and the last clip", deletes("one", "three"), { words: rows, goes: () => ["one", "three"] }), true);
	assert.equal(isAllOfIt("Delete the first and the last clip", deletes("one"), { words: rows, goes: () => ["one", "three"] }), false);
});

test("a message is read at once, a long one too", () => {
	const reads: Record<string, (message: string) => unknown> = {
		theOrder, onlyStays, asAnOrder, askedPolitely, wishes, asksForNothing, lookMissed, takenOff, perhapsOff, otherLength, ordersIn, partOf, intentByWords,
		toolByWords: (message) => toolByWords(message, 18, ALL),
	};
	// A pattern is built on its second use, and once more for the first message in another script.
	const short = ["Mute the last clip", "Make the first clip brighter", "Remove the zoom from the last clip", "最後のクリップをミュートして", "最初のクリップを明るくして", "把最后一个片段静音"];
	const long = [
		"the ".repeat(300), "a ".repeat(800), "keep the music and the ".repeat(60), "the first clip and the second clip and ".repeat(30), ". , ; ".repeat(400), "from 3 to 5 seconds and from 7 to 9 seconds ".repeat(30),
		"最後のクリップの音楽はそのままで".repeat(60), "把最后一个片段的声音".repeat(80), "आखिरी क्लिप का संगीत रहने दो ".repeat(40), "Mute every clip in the video, but keep the music under it as it is, because my client likes it. ".repeat(20),
	];
	for (const [name, read] of Object.entries(reads)) {
		const began = performance.now();
		for (const message of [...short, ...long]) read(message);
		// A few hundred milliseconds on a slow machine. It was 36 seconds.
		assert.ok(performance.now() - began < 3000, `${name} took ${Math.round(performance.now() - began)} ms`);
	}
});
