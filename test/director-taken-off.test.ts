/**
 * What was put on a clip or a title is taken off (lib/ai-director/taken-off.ts). "Remove the transitions" set a crossfade
 * on every cut, "Remove the shadow from the title" let the title fade in, and each was told as gone (Qwen3 4B,
 * 2026-12-31).
 *
 *   pnpm exec tsx --test test/director-taken-off.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { looksNotAskedFor, withAWidth } from "../lib/ai-director/asked-looks";
import { worksOn } from "../lib/ai-director/clip-places";
import { asAnOrder } from "../lib/ai-director/complaints";
import { isInThePicture } from "../lib/ai-director/in-the-picture";
import { onlyStays, theOrder, withoutWhatStays } from "../lib/ai-director/what-stays";
import { asksOneThingOfIt, offeredFor } from "../lib/ai-director/open-video-questions";
import { plainForm, toolByWords } from "../lib/ai-director/plain-steps";
import { effectStays } from "../lib/ai-director/spared";
import { mayWantItGone } from "../lib/ai-director/stretch-of-time";
import { asksOfAThing, canSetIt, otherLength, perhapsOff, takenOff, takesAllOffIt, thingThere, whatIsOn, whoHasIt, withoutIt } from "../lib/ai-director/taken-off";
import type { TimelineState } from "../lib/ai-director/timeline-since";

const CLIPS = [
	...["one", "two", "three"].map((id, i) => ({ id, kind: "media", start: i * 4, duration: 4 })),
	{ id: "title", kind: "text", start: 0, duration: 4, text: "Sale" },
	{ id: "end", kind: "text", start: 8, duration: 4, text: "Bye" },
];
const NOW: TimelineState = { tracks: [{ id: "main", type: "video", clips: CLIPS.filter(({ kind }) => kind === "media") }], textClips: CLIPS.filter(({ kind }) => kind === "text") } as never;
const TOOLS = ["editor_set_transition", "editor_set_text", "editor_set_keyframes", "editor_set_motion", "editor_set_props", "editor_set_mask", "editor_set_effects", "editor_edit_clip"];

test("what goes is read by the words, in every language, and the tool that takes it off with it", () => {
	for (const [what, side, tool, ...messages] of [
		["transition", null, "editor_set_transition",
			"Remove the transitions", "Delete all the crossfades", "Get rid of the transition between the first and the second clip", "I don't want any transitions", "Quita las transiciones", "Enlève la transition entre le premier et le deuxième clip", "Je ne veux pas de transitions",
			"Togli le transizioni", "Remova as transições", "ट्रांज़िशन हटा दो", "トランジションを全部消して", "去掉所有转场", "不要转场", "Remove the first transition", "去掉第一个转场"],
		["transition", "exit", "editor_set_transition", "Remove the transition after the first clip", "Quita la transición después del primer clip", "最初のクリップの後のトランジションを消して", "去掉第一个片段后面的转场"],
		["transition", "entry", "editor_set_transition", "Remove the transition into the last clip", "Enlève la transition avant le dernier clip"],
		["fade", null, "editor_set_transition", "Remove the fade from the last clip", "Get rid of the fades", "Remove the last clip's fade", "No me gusta el fundido del último clip", "Supprime les fondus", "最後のクリップのフェードを外して"],
		["fade", "exit", "editor_set_transition", "Take the fade out off the last clip", "Remove the fade-out at the end", "最後のクリップのフェードアウトを消して"],
		["fade", "entry", "editor_set_transition", "Remove the fade in from the first clip"],
		["zoom", null, "editor_set_keyframes", "Remove the zoom from the last clip", "Take the zoom off the second clip", "Turn off the zoom on the last clip", "I don't like the zoom on the last clip", "Quita el zoom del último clip", "Rimuovi lo zoom dall'ultima clip", "Tire o zoom do último clipe", "आखिरी क्लिप से ज़ूम हटाओ", "最後のクリップのズームをなくして", "去掉最后一个片段的缩放"],
		["mirror", null, "editor_set_props", "Remove the mirror from the last clip", "Enlève le miroir du dernier clip"],
		["animation", null, "editor_set_transition", "Remove the animation from the title", "タイトルのアニメーションを消して"],
		["shadow", null, "editor_set_text", "Remove the shadow from the title", "Quita la sombra del título", "Enlève l'ombre du titre", "Togli l'ombra dal titolo", "Tire a sombra do título", "शीर्षक से छाया हटाओ", "タイトルの影を消して", "把标题的阴影去掉"],
		["outline", null, "editor_set_text", "Remove the title's outline"],
		["box", null, "editor_set_text", "Remove the background from the title", "Quita el fondo del título"],
		["underline", null, "editor_set_text", "Take the underline off the title"],
		["bold", null, "editor_set_text", "Remove the bold from the title"],
	] as Array<[string, string | null, string, ...string[]]>) {
		for (const message of messages) {
			const off = takenOff(message);
			assert.deepEqual([off?.what, off?.side, toolByWords(message, 12, CLIPS)], [what, side, tool], message);
			assert.deepEqual(offeredFor(message, TOOLS), TOOLS.filter((name) => name === tool || name === "editor_edit_clip"), message);
		}
	}
});

test("a clip that goes, a thing that stays, two things at once, and what lies in the picture are not that", () => {
	for (const message of [
		"Don't remove the transitions", "Remove the fading title", "Remove the clip with the fade", "Delete the last clip and fade out the second", "Remove the shadow from his face", "Remove the background from the last clip", "Remove the background from the captions",
		"Remove the fade from the music", "Remove the transition sound", "Remove the shadow and the outline from the title", "Remove the slow motion from the last clip", "Add a crossfade between the first and the second clip", "Fade the last clip out", "Zoom in slowly on the last clip",
		"Remove the last clip", "Delete the title", "Quita el último clip", "最後のクリップを消して", "去掉最后一个片段",
	])
		assert.equal(takenOff(message), null, message);
});

test("the clips are those that are named: by their place, on either side of a cut, or between two of them", () => {
	for (const [message, clips] of [
		["Remove the transition between the first clip and the second clip", ["one", "two"]], ["Remove the transition between clip 1 and clip 2", ["one", "two"]], ["Remove the fade between clips 2 and 3", ["two", "three"]],
		["Togli la transizione tra la prima e la seconda clip", ["one", "two"]], ["पहले और दूसरे क्लिप के बीच का ट्रांज़िशन हटाओ", ["one", "two"]], ["最初と2番目のクリップの間のトランジションを消して", ["one", "two"]], ["把第一个片段和第二个片段之间的转场去掉", ["one", "two"]],
		["Remove the transition after the first clip", ["one"]], ["Remove the transition into the last clip", ["three"]], ["Remove the first transition", null],
	] as const)
		assert.deepEqual(worksOn(takenOff(message)?.rest ?? "", NOW), clips, message);
});

const FADED = { keyframes: [{ id: "kf-entry-1", property: "opacity" }, { id: "kf-exit-1", property: "opacity" }] };
const ZOOMED = { keyframes: [{ id: "a", property: "scale.x" }, { id: "b", property: "scale.y" }] };
const into = (nextClipId: string) => ({ transitionToNext: { nextClipId } });
/** The calls for a message, on clips that are as `has` says. */
async function calls(message: string, has: Record<string, object>, ids: string[] | null = worksOn(message, NOW) ?? worksOn(takenOff(message)?.rest ?? "", NOW)) {
	const off = takenOff(message);
	assert.ok(off, message);
	return (await withoutIt(off, ids, CLIPS, async (id) => has[id] ?? {}))?.map(({ args }) => args) ?? null;
}

test("only what is there is taken off, and of several that are not named none is guessed", async () => {
	const cuts = { one: into("two"), two: into("three") };
	const cut = (clipId: string, nextClipId: string) => ({ clipId, nextClipId, type: "none" });
	assert.deepEqual(await calls("Remove the transitions", cuts), [cut("one", "two"), cut("two", "three")]);
	assert.deepEqual(await calls("Remove the transition between the first and the second clip", cuts), [cut("one", "two")]);
	assert.deepEqual(await calls("Remove the transition after the second clip", cuts), [cut("two", "three")]);
	assert.deepEqual(await calls("Remove the transition into the second clip", cuts), [cut("one", "two")]);
	assert.deepEqual(await calls("Remove the last transition", cuts), [cut("two", "three")]);
	assert.equal(await calls("Remove the third transition", cuts), null);
	assert.equal(await calls("Remove the transition", cuts), null);
	assert.deepEqual(await calls("Remove the transition", { two: into("three") }), [cut("two", "three")]);
	// "The fade" of a clip that has none of its own is the crossfade beside it.
	assert.deepEqual(await calls("Remove the fade from the last clip", cuts), [cut("two", "three")]);
	assert.deepEqual(await calls("Remove the fade from the last clip", { ...cuts, three: FADED }), [{ clipId: "three", entry: "none", exit: "none" }]);
	assert.deepEqual(await calls("Remove the fades from the titles", { one: FADED, title: { animation: { preset: "fade", inDuration: 0.5, outDuration: 0 } } }, null), [{ clipId: "title", entry: "none" }]);
	assert.deepEqual(await calls("Remove the zoom from the last clip", { three: { keyframes: [...ZOOMED.keyframes, ...FADED.keyframes] } }), [{ clipId: "three", keyframes: [], clear: ["scale.x", "scale.y"] }]);
	// It holds the clip on somebody's face, and a graphic's parts move by themselves.
	assert.deepEqual(await calls("Remove the zooms", { one: ZOOMED, two: { keyframes: [{ id: "pin:position.x:0", property: "position.x" }] }, title: ZOOMED }), [{ clipId: "one", keyframes: [], clear: ["scale.x", "scale.y"] }]);
	assert.deepEqual(await calls("Remove the mirror from the last clip", { three: { transform: { scale: { x: -1.2, y: 1.2 } } } }), [{ clipId: "three", scaleX: 1.2, scaleY: 1.2 }]);
});

test("what only seems to say so is asked of the model, and what is to stay is not taken for it", () => {
	const read = (message: string) => {
		const [sure, maybe] = [takenOff(message), perhapsOff(message)];
		assert.ok(!sure || !maybe, message);
		return sure ? `${sure.plain ? "" : "partly "}${sure.what}` : maybe ? `ask ${maybe.what}` : "";
	};
	for (const [what, ...messages] of [
		["transition", "No transitions please", "Senza dissolvenze tra le clip", "Sin transiciones", "Sans transition", "切り替え効果はいらない"],
		["zoom", "No zoom on the last clip", "Sin zoom en el último clip", "Pas de zoom sur le dernier clip", "Sem zoom no último clipe", "ズームなしで"],
		["shadow", "The title without a shadow", "El título sin sombra", "शीर्षक पर छाया नहीं चाहिए", "タイトルの影なしで", "标题不要阴影"],
		["outline", "No outline on the title", "O título sem contorno", "Le titre sans contour, s'il te plaît"],
		["rotation", "Straighten the last clip", "Remove the tilt from the last clip", "Endereza el último clip", "Redresse le dernier clip", "Raddrizza l'ultima clip", "Endireite o último clipe", "आखिरी क्लिप को सीधा करो", "最後のクリップをまっすぐにして", "把最后一个片段摆正"],
		["crop", "Remove the crop from the last clip", "Quita el recorte del último clip", "Enlève le recadrage du dernier clip"],
		["ask transition", "Lose the crossfade into the last clip", "The transitions look cheap", "Je préfère sans transition", "No transitions please, and make the title red"],
		["ask zoom", "Stop the zoom on the last clip", "The zoom on the second clip is annoying", "Keep the last clip still, no zooming", "I don't want the last clip to zoom in"],
		["ask fade", "The last clip should just start, no fade in", "Don't fade out the last clip", "The title should not fade in"],
		["ask mirror", "Undo the mirroring of the last clip", "Flip the last clip back"],
		["ask shadow", "Make the title lose its shadow", "The title doesn't need a shadow"],
		// Another one is wanted, or this one stays: never taken off by the words alone.
		["", "Don't remove the zoom from the last clip", "No quites el zoom", "No elimines las transiciones", "Não tire o zoom", "N'enlève pas le zoom", "Non togliere il contorno", "不要去掉缩放", "Not a wipe, a crossfade please", "I want a zoom, not a fade", "Add a title without a shadow", "Zoom out on the last clip", "Coloque um zoom no último clipe", "Fade out the last clip", "The fade out is too short", "Remove the last clip", "No sound during the transition"],
	]) for (const message of messages) assert.equal(read(message), what, message);
	for (const [message, order] of [
		["Remove the zoom but keep the fade on the last clip", "Remove the zoom on the last clip"],
		["Take the filters off and leave the zoom on the last clip", "Take the filters off on the last clip"],
		["Quita el zoom pero deja el fundido", "Quita el zoom"],
		["Enlève l'ombre mais garde le contour du titre", "Enlève l'ombre du titre"],
		["Mute the first clip but keep the others", ""],
		["Delete the last clip and leave the gap", ""],
		["Delete the last clip but keep the title", "Delete the last clip"],
		["Keep the zoom", ""],
	]) assert.equal(withoutWhatStays(message), order || message, message);
	// Which side, which clips, and that a cut between two clips is one cut.
	assert.deepEqual(["Lose the crossfade into the last clip", "Don't fade out the last clip", "The last clip should just start, no fade in"].map((message) => perhapsOff(message)?.side), ["entry", "exit", "entry"]);
	assert.equal(takenOff("Make it a straight cut between the first two clips")?.between, true);
	assert.equal(takenOff("No transitions please")?.several, true);
});

test("what is named before is the \"it\" that goes behind it, and a hard cut is one without a transition", () => {
	for (const [what, ...messages] of [
		["zoom", "The zoom on the second clip is annoying, get rid of it", "El zoom del segundo clip es molesto, quítalo", "Le zoom du deuxième clip est gênant, enlève-le", "Lo zoom della seconda clip è fastidioso, toglilo", "O zoom do segundo clipe é irritante, tire isso", "2番目のクリップのズームがうるさいから消して", "第二个片段的缩放很烦,去掉"],
		["shadow", "The shadow looks cheap, lose it", "The title's shadow is ugly so remove it", "La sombra del título es fea, elimínala"],
		["transition", "The transitions look cheap, take them out", "The crossfades are too slow, remove them", "I want hard cuts instead of the crossfades", "Hard cuts, no transitions", "Quiero cortes secos en vez de fundidos", "Je veux des coupes franches"],
	] as Array<[string, ...string[]]>) for (const message of messages) assert.deepEqual([takenOff(message)?.what, takenOff(message)?.plain], [what, true], message);
	assert.deepEqual(worksOn(takenOff("The zoom on the second clip is annoying, get rid of it")?.rest ?? "", NOW), ["two"]);
	// It is the clip that goes there, or a place for a cut that is named.
	for (const message of ["The last clip is boring, get rid of it", "The title is ugly, remove it", "Make a clean cut at 5 seconds", "The zoom is great, delete the last clip"]) assert.equal(takenOff(message), null, message);
});

test("less of it, another one, one that is missing and a question are not asked about as something to take off", () => {
	for (const message of [
		// "none" was the model's answer to nine of these, and the zoom, the crossfades and the outline were gone (Qwen3 4B, 2026-12-31).
		"The crossfades should not be so long", "Make the zoom on the last clip not so fast", "The zoom doesn't start early enough", "The box behind the title is not dark enough", "Make the zoom slower, but don't stop it",
		"The outline of the title is ugly, make it black", "I don't like red outlines, make it blue", "Non mi piace il contorno rosso, fallo nero", "La sombra es fea, hazla roja", "No, make the shadow of the title red",
		"The title needs a shadow, it's not readable", "The title has no shadow", "El título no tiene sombra",
		"Isn't there a zoom on the last clip?", "Why is there no transition between the clips?", "Can you make the title come in without a bounce, just a fade",
		"Don't touch the zoom", "Ne touche pas au zoom du dernier clip", "ズームは消さないで、最後のクリップをミュートして", "不要去掉缩放,把最后一个片段静音", "ज़ूम मत हटाओ, आखिरी क्लिप म्यूट करो",
	]) assert.deepEqual([takenOff(message), perhapsOff(message)], [null, null], message);
});

test("what stays is told before, behind or without an order, and nothing is done to it", () => {
	const orders: Array<[string, string]> = [
		["Don't touch the zoom, just mute the last clip", "just mute the last clip"], ["Never mind the zoom, mute the last clip", "mute the last clip"], ["Leave the zoom alone and mute the last clip", "mute the last clip"], ["Mute the last clip without touching the zoom", "Mute the last clip"],
		["No quites el zoom, silencia el último clip", "silencia el último clip"], ["Ne touche pas au zoom, coupe le son du dernier clip", "coupe le son du dernier clip"], ["Non togliere lo zoom, silenzia l'ultima clip", "silenzia l'ultima clip"], ["Não tire o zoom, silencie o último clipe", "silencie o último clipe"],
		["ज़ूम मत हटाओ, आखिरी क्लिप म्यूट करो", "आखिरी क्लिप म्यूट करो"], ["ズームは消さないで、最後のクリップをミュートして", "最後のクリップをミュートして"], ["不要去掉缩放,把最后一个片段静音", "把最后一个片段静音"],
		// The clip or the title that only the other half names.
		["Don't delete the last clip, just mute it", "just mute the last clip"], ["Don't remove the shadow of the title, just make it blue", "just make the shadow of the title blue"], ["Keep the music but lower it in the last clip", "lower the music in the last clip"], ["Leave the zoom but make it slower", "make the zoom slower"], ["Don't touch the music, delete the last clip and duplicate it", "delete the last clip and duplicate it"], ["Não tire a sombra do título, só muda a cor para azul", "só muda a cor para azul do titulo"], ["Remove the zoom and leave the shadow on the title", "Remove the zoom"],
	];
	for (const [message, order] of orders) assert.deepEqual([withoutWhatStays(message), onlyStays(message)], [order, false], message);
	for (const message of ["Don't touch the zoom", "Leave the zoom as it is", "Don't take the zoom off", "The zoom is fine", "Leave the title alone", "No toques las transiciones", "Ne touche pas au zoom du dernier clip", "Non toccare lo zoom", "Não mexa nas transições", "ज़ूम मत हटाओ", "ズームは消さないで", "不要去掉缩放"]) {
		assert.equal(onlyStays(message), true, message);
		// It was taken off just now, and is to come back.
		assert.equal(onlyStays(message, "The zoom and the transitions are gone from the title."), false, message);
	}
	for (const message of ["Don't touch the last clip, mute the others", "Keep the zoom on the last clip only", "Leave the zoom out", "Leave the shadow off", "Keep the crossfade short", "Keep only the last clip", "Don't forget the transitions", "Is the zoom fine?", "The music is good but too loud", "I don't want the zoom", "Conserva la sombra pero hazla roja",
		// Its words are the title's.
		'Add a title that says "Wait, keep the music, friends" at the top', "Add a title: keep the music", "Write Hello, keep the music", "Change the title to never mind the music"])
		assert.deepEqual([withoutWhatStays(message), onlyStays(message)], [message, false], message);
});

test("black bars go when the clip fills the frame", async () => {
	for (const message of [
		"Remove the black bars", "Get rid of the black bars on the last clip", "Make the last clip fill the frame", "I want the last clip to fill the whole screen", "Quita las barras negras", "Haz que el último clip llene la pantalla", "Enlève les bandes noires", "Mets le dernier clip en plein écran",
		"Togli le bande nere dall'ultima clip", "Metti l'ultima clip a schermo intero", "Remova as barras pretas", "Deixe o último clipe em tela cheia", "काली पट्टियाँ हटाओ", "आखिरी क्लिप को फुल स्क्रीन करो", "黒帯を消して", "最後のクリップを画面いっぱいにして", "去掉黑边", "让最后一个片段铺满屏幕",
	]) assert.deepEqual([takenOff(message)?.what, toolByWords(message, 12, CLIPS)], ["bars", "editor_set_props"], message);
	for (const message of ["The last clip has black bars", "There are black bars on the last clip", "The last clip doesn't fill the screen", "El último clip tiene barras negras", "Le dernier clip ne remplit pas l'écran", "最後のクリップに黒帯がある"]) assert.equal(perhapsOff(message)?.what, "bars", message);
	for (const message of ["Fill the screen with red", "Make the title fill the screen", "Play it in full screen", "Add black bars at the top and bottom", "Don't remove the black bars", "Remove the progress bar", "Fill the gap", "How do I go full screen?"]) assert.deepEqual([takenOff(message)?.what === "bars", perhapsOff(message)?.what === "bars"], [false, false], message);
	const film = { mediaType: "video", transform: { fitMode: "contain" } };
	const bars = (id: string) => ({ clipId: id, fit: "cover" });
	assert.deepEqual(await calls("Remove the black bars", { one: film, two: { ...film, transform: { fitMode: "cover" } }, three: film }), [bars("one"), bars("three")]);
	assert.deepEqual(await calls("Make the last clip fill the frame", { one: film, three: film }), [bars("three")]);
	// A cropped part is always shown whole.
	assert.deepEqual(await calls("Remove the black bars on the last clip", { three: { ...film, transform: { crop: { x: 0, y: 0, width: 0.5, height: 1 } } } }), [{ clipId: "three", reset: true }, bars("three")]);
});

test("everything that was put on a clip goes, and the clip stays", async () => {
	for (const message of ["Remove everything I added to the last clip", "Undo everything I did to the last clip", "Remove everything from the last clip", "Quita todo lo que añadí al último clip", "Enlève tout ce que j'ai ajouté au dernier clip", "Togli tutto quello che ho aggiunto all'ultima clip", "Tire tudo o que adicionei ao último clipe", "最後のクリップに追加したものを全部消して", "把最后一个片段恢复原样"])
		assert.deepEqual([takenOff(message)?.what, worksOn(takenOff(message)?.rest ?? "", NOW)], ["everything", ["three"]], message);
	// Clips are to go then: "everything" was the looks of the last one (2026-12-31).
	for (const message of ["Delete everything from the last clip on", "Remove everything from the second clip on", "Supprime tout à partir du dernier clip", "Elimina tutto dall'ultima clip in poi", "Remove everything", "Remove everything after 10 seconds", "Undo everything", "Remove everything except the last clip", "Don't remove everything I added to the last clip"]) assert.equal(takenOff(message), null, message);
	assert.deepEqual(await calls("Remove everything I added to the last clip", { three: { effects: [{ type: "blur" }], speed: 2, ...ZOOMED } }), [{ clipId: "three", effects: [] }, { clipId: "three", speed: 1 }, { clipId: "three", keyframes: [], clear: ["scale.x", "scale.y"] }]);
});

test("a clip that is to be as it was before is reset, and not deleted", async () => {
	// For "Reset the last clip" the clip was deleted, and doubled for the French one (Qwen 3.5 4B, 2026-12-31).
	for (const message of [
		"Reset the last clip", "Make the last clip normal again", "Put the last clip back to how it was", "Set the last clip back to normal", "Restore the last clip to its original state", "Start over with the last clip", "Undo what I did to the last clip", "Can you reset the last clip?",
		"Deja el último clip como estaba", "Restablece el último clip", "Remets le dernier clip comme avant", "Réinitialise le dernier clip", "Rimetti l'ultima clip com'era", "Ripristina l'ultima clip", "Deixe o último clipe como estava", "Redefina o último clipe",
		"आखिरी क्लिप को पहले जैसा कर दो", "आखिरी क्लिप को रीसेट करो", "最後のクリップを元に戻して", "最後のクリップをリセットして", "重置最后一个片段", "把最后一个片段变回原来的样子",
	]) {
		assert.deepEqual([takenOff(message)?.what, worksOn(takenOff(message)?.rest ?? "", NOW)], ["everything", ["three"]], message);
		assert.equal(mayWantItGone(message), false, message);
	}
	// An undo, one thing alone, another place, or a clip that was deleted.
	for (const message of [
		"Reset", "Reset the video", "元に戻して", "還原", "最後の変更を元に戻して", "撤销最后的修改", "Undo the last change", "Reset the title", "Reset the volume of the last clip", "Make the last clip normal speed again", "Set the volume of the last clip back to normal", "Restore the last clip", "Bring the last clip back",
		"Put the last clip back to where it was", "Put the last clip back to the beginning", "Leave the last clip as it was", "Keep the last clip the way it was", "Make the last clip normal size", "Don't reset the last clip", "How do I reset the last clip?", "Reset the last clip and delete the title",
	]) assert.notEqual(takenOff(message)?.what, "everything", message);
});

test("of all that is on a clip one thing can stay", async () => {
	const has = { duration: 4, speed: 2, effects: [{ type: "blur" }, { type: "brightness" }], ...ZOOMED };
	const [looks, speed, zoom] = [{ clipId: "three", effects: [] }, { clipId: "three", speed: 1 }, { clipId: "three", keyframes: [], clear: ["scale.x", "scale.y"] }];
	for (const [message, expected] of [
		["Remove everything from the last clip but keep the zoom", [looks, speed]],
		["Reset the last clip except for the zoom", [looks, speed]],
		["Reset the last clip but keep the blur", [{ clipId: "three", effects: [{ type: "blur" }] }, speed, zoom]],
		["Reset the last clip but not the speed", [looks, zoom]],
		["Remove everything from the last clip except the blur and the zoom", [{ clipId: "three", effects: [{ type: "blur" }] }, speed]],
		["Reset the last clip but keep its sound", [looks, speed, zoom]],
		["Restablece el último clip pero deja el zoom", [looks, speed]], ["Réinitialise le dernier clip mais garde le zoom", [looks, speed]], ["Ripristina l'ultima clip ma tieni lo zoom", [looks, speed]], ["Redefina o último clipe mas mantenha o zoom", [looks, speed]],
		["आखिरी क्लिप को रीसेट करो लेकिन ज़ूम रहने दो", [looks, speed]], ["最後のクリップをリセットして、でもズームはそのままで", [looks, speed]], ["重置最后一个片段，但保留缩放", [looks, speed]],
	] as const) assert.deepEqual([theOrder(message).order, await calls(message, { three: has })], [message, expected], message);
	// A logo may be in the picture. The clip is not what goes.
	assert.deepEqual([takenOff("Remove everything from the last clip but keep the logo"), takesAllOffIt("Remove everything from the last clip but keep the logo")], [null, true]);
	assert.equal(takesAllOffIt("Delete everything from the last clip on"), false);
	// The model picks the look, and the one that is to stay is left where it is.
	const form = plainForm("editor_set_effects", "Remove all the effects but keep the blur", CLIPS, 12);
	assert.deepEqual((await form?.steps({ clips: ["three"], look: "no effects" }, async () => has))?.map(({ args }) => args), [{ clipId: "three", effects: [{ type: "blur", params: {} }] }]);
	for (const [stays, type, expected] of [["the blur", "blur", true], ["the colours", "saturation", true], ["the chroma key", "chromaKey", true], ["the zoom", "blur", false], ["ぼかし", "blur", true]] as const) assert.equal(effectStays(stays, type), expected, stays);
});

test("no clip goes where nobody wants one gone", () => {
	for (const message of [
		"The last clip is a mess", "Clean up the last clip", "I messed up the last clip", "Fix the last clip", "The last clip looks weird", "I hate the last clip", "Improve the last clip", "El último clip es un desastre", "Arregla el último clip", "Le dernier clip est raté", "L'ultima clip è un disastro",
		"O último clipe está uma bagunça", "आखिरी क्लिप खराब है", "最後のクリップがひどい", "最后一个片段很糟糕",
	]) assert.equal(mayWantItGone(message), false, message);
	for (const message of [
		"I don't want the last clip anymore", "I want the last clip gone", "We don't need the last clip", "The last clip has to go", "The last clip is unnecessary", "Take the last clip out", "Leave out the last clip", "The video is better without the last clip", "The last clip doesn't belong here", "Lose the last clip", "Only the first clip", "Just the first two clips",
		"End the video after the second clip", "Ya no necesito el último clip", "El último clip sobra", "Je n'ai plus besoin du dernier clip", "Ne garde que le premier clip", "Non mi serve l'ultima clip", "Tieni solo la prima clip", "Não preciso do último clipe", "आखिरी क्लिप नहीं चाहिए", "最後のクリップはいらない", "最初のクリップだけ残して", "最后一个片段不要了", "只保留第一个片段",
	]) assert.equal(mayWantItGone(message), true, message);
});

test("a logo or a person in the footage is no clip, and that is said", () => {
	const footage = CLIPS.filter(({ kind }) => kind === "media");
	for (const message of [
		"Remove the logo from the last clip", "Remove the channel logo in the corner", "Remove the watermark", "Take the watermark off", "Get rid of the person in the background", "Erase the sticker", "Quita la marca de agua", "Enlève le logo du dernier clip", "Togli la filigrana", "Tire a marca d'água",
		"वॉटरमार्क हटाओ", "ロゴを消して", "最後のクリップの透かしを消して", "去掉水印", "把水印去掉",
	]) {
		assert.equal(isInThePicture(message, CLIPS), true, message);
		// A drawing, or a clip that lies over another, may be it.
		assert.equal(isInThePicture(message, [...CLIPS, { id: "logo", kind: "svg", start: 0, duration: 4 }]), false, message);
		assert.equal(isInThePicture(message, [...footage, { id: "png", kind: "media", start: 1, duration: 2 }]), false, message);
	}
	for (const message of ["Remove the logo clip", "Delete the last clip", "Don't remove the logo", "Remove the person's title", "Add a logo", "Put the logo in the corner", "Remove the background", "Remove the music", "人を増やして"]) assert.equal(isInThePicture(message, CLIPS), false, message);
	assert.equal(isInThePicture("Remove the logo", [{ kind: "text", start: 0, duration: 4 }]), false);
	// Its sound lies beside the clip.
	assert.equal(isInThePicture("Remove the logo", [...footage, { id: "music", kind: "media", on: "audio", start: 0, duration: 12 }]), true);
});

test("where there is none, the one call changes nothing", async () => {
	assert.deepEqual(await calls("Remove the transitions", {}), [{ clipId: "one", nextClipId: "two", type: "none" }]);
	assert.deepEqual(await calls("Remove the zoom from the last clip", {}), [{ clipId: "three", keyframes: [], clear: ["scale.x", "scale.y", "position.x", "position.y"] }]);
	assert.deepEqual(await calls("Remove the bold from the title", { title: { style: { fontWeight: 400 } } }, ["title"]), [{ clipId: "title", fontWeight: 400 }]);
});

test("a transition or an entrance that is there takes another time", async () => {
	const change = (request: string) => {
		const read = otherLength(asAnOrder(request) ?? request);
		return read && `${read.what}${read.side ? ` ${read.side}` : ""} ${read.lasts?.(1)} ${read.lasts?.(3)}`;
	};
	for (const [request, expected] of [
		["Make the crossfades shorter", "transition 0.67 2"], ["Make the crossfades a bit longer", "transition 1.2 3.6"], ["Make the crossfades twice as long", "transition 2 6"], ["The transitions are too fast", "transition 1.5 4.5"], ["The crossfades should not be so long", "transition 0.67 2"], ["Slow the transitions down", "transition 1.5 4.5"],
		["Make the crossfades 2 seconds long", "transition 2 2"], ["Make the crossfades half a second", "transition 0.5 0.5"], ["Shorten the crossfades by half a second", "transition 0.5 2.5"], ["Make the last crossfade shorter", "transition 0.67 2"],
		["Make the fade out at the end longer", "fade exit 1.5 4.5"], ["Make the fade on the last clip 1 second longer", "fade 2 4"], ["The title's animation is too slow", "animation 0.67 2"], ["The animation of the title should take 2 seconds", "animation 2 2"],
		["Haz las transiciones más cortas", "transition 0.67 2"], ["Las transiciones son demasiado rápidas", "transition 1.5 4.5"], ["Rends les transitions plus courtes", "transition 0.67 2"], ["Rendi le transizioni più lunghe", "transition 1.5 4.5"], ["As transições estão muito rápidas", "transition 1.5 4.5"],
		["ट्रांज़िशन छोटा करो", "transition 0.67 2"], ["トランジションを2秒にして", "transition 2 2"], ["让转场更长一点", "transition 1.2 3.6"], ["标题的动画慢一点", "animation 1.2 3.6"],
	]) assert.equal(change(request), expected, request);
	for (const [request, expected] of [
		["Give the crossfades more time", "transition 1.5 4.5"], ["Give the crossfades a bit less time", "transition 0.83 2.5"], ["Dale más tiempo a las transiciones", "transition 1.5 4.5"], ["Donne plus de temps aux transitions", "transition 1.5 4.5"], ["Dai più tempo alle transizioni", "transition 1.5 4.5"],
		["Let the title pop in more slowly", "animation 1.5 4.5"], ["Make the title slide in faster", "animation 0.67 2"], ["Have the title bounce in faster", "animation 0.67 2"], ["The first crossfade is over too fast", "transition 1.5 4.5"],
	]) assert.equal(change(request), expected, request);
	// A new one, another thing, two orders, or a question.
	for (const request of [
		"Let the title pop in slowly", "Let the last clip slide in slower", "Give the viewer more time to read the title", "Give the last clip more time", "Don't let the title pop in more slowly",
		"Add a 2 second crossfade between the clips", "Make a slow crossfade between the first two clips", "Give the title a 2 second fade in", "Fade out the last clip over 2 seconds", "Make the title fade in after 2 seconds", "Make the last clip shorter", "Make the title 2 seconds long",
		"Don't make the crossfades longer", "Are the crossfades too long?", "Make the crossfades shorter and the title bigger", "Make the crossfade start at 2 seconds",
	]) assert.equal(change(request), null, request);
	const there: Record<string, unknown> = { one: { transitionToNext: { nextClipId: "two", type: "wipe", duration: 1 } }, two: { transitionToNext: { nextClipId: "three", type: "crossfade", duration: 2 } }, three: { duration: 6, keyframes: [{ id: "kf-entry-opacity-0", property: "opacity", time: 0 }, { id: "kf-entry-opacity-1", property: "opacity", time: 1 }, { id: "kf-exit-opacity-0", property: "opacity", time: 4.5 }] } };
	const steps = async (request: string, ids: string[] | null = null) => (await withoutIt(otherLength(request)!, ids, CLIPS, async (id) => (there[id] ?? null) as object | null))?.map(({ args }) => args);
	assert.deepEqual(await steps("Make the crossfades shorter"), [{ clipId: "one", nextClipId: "two", type: "same", duration: 0.67 }, { clipId: "two", nextClipId: "three", type: "same", duration: 1.33 }]);
	assert.deepEqual(await steps("Make the crossfade between the first and the second clip 2 seconds long", ["one", "two"]), [{ clipId: "one", nextClipId: "two", type: "same", duration: 2 }]);
	assert.deepEqual(await steps("Make the fades of the last clip longer", ["three"]), [{ clipId: "three", entry: "same", duration: 1.5 }, { clipId: "three", exit: "same", duration: 2.25 }]);
});

test("a zoom that is there takes another time, or goes less far where its clip is over before that", async () => {
	const pace = (request: string) => {
		const read = otherLength(theOrder(asAnOrder(request) ?? request).order);
		return read && `${read.what} ${read.lasts?.(3)}`;
	};
	// A clip was slowed down, or got a zoom that had none (Qwen 3.5 4B, 2026-12-31).
	for (const [expected, ...requests] of [
		["zoom 4.5", "Make the zoom slower", "The zoom is too fast", "Slow down the zoom", "Make the zoom slower, but don't stop it", "Make the zoom on the last clip not so fast", "The zoom should be slower", "Make the zoom longer", "Haz el zoom más lento, pero no lo quites", "El zoom es demasiado rápido", "Haz el zoom no tan rápido", "Rends le zoom plus lent", "Ralentis le zoom sans l'enlever", "Lo zoom è troppo veloce", "O zoom está muito rápido", "ज़ूम को धीमा करो", "最後のクリップのズームをゆっくりにして", "ズームを遅くして、でも消さないで"],
		["zoom 2", "Make the zoom on the last clip faster", "The zoom is too slow", "The zoom should take 2 seconds", "Speed up the zoom"],
		["zoom 3.6", "Make the zoom a bit slower", "把缩放放慢一点", "缩放太快了"],
	]) for (const request of requests) assert.equal(pace(request), expected, request);
	// One is asked for, the clip itself is meant, or it is about how far it goes.
	for (const request of ["Zoom in slower on the last clip", "Make a slower zoom on the last clip", "Add a slower zoom to the last clip", "Make it zoom slower", "ゆっくりズームして", "Make the motion slower", "Slow down the last clip", "Reduce the zoom", "Don't make the zoom slower", "Is the zoom too fast?"]) assert.equal(pace(request), null, request);
	const key = (id: string, property: string, time: number, value: number) => ({ id, property, time, value, easing: "linear" });
	const there: Record<string, object> = {
		one: { duration: 6, keyframes: [] },
		two: { duration: 6, keyframes: [key("a", "scale.x", 1, 1), key("b", "scale.x", 3, 1.2)] },
		three: { duration: 6, scale: { x: 1, y: 1 }, keyframes: [key("kf-entry-scale-0", "scale.x", 0, 0.5), key("a", "scale.x", 0, 1.3), key("b", "scale.x", 6, 1), key("c", "position.x", 0, 100), key("d", "position.x", 6, -100), key("e", "opacity", 2, 0.5)] },
	};
	const steps = async (request: string, ids: string[]) => {
		const [{ tool, args }] = (await withoutIt(otherLength(request)!, ids, CLIPS, async (id) => there[id] ?? null)) ?? [{ tool: "", args: {} as Record<string, unknown> }];
		return [tool, args.clipId, ...((args.keyframes ?? []) as Array<{ id: string; time: number; value: number }>).map(({ id, time, value }) => `${id} ${value}@${time}`)].join(" ");
	};
	assert.equal(await steps("Make the zoom slower", ["two"]), "editor_set_keyframes two a 1@1 b 1.2@4");
	assert.equal(await steps("Make the zoom faster", ["two"]), "editor_set_keyframes two a 1@1 b 1.2@2.33");
	// No room for more: it ends where the clip does, nearer to where it began. How the clip comes in stays.
	assert.equal(await steps("Make the zoom slower", ["three"]), "editor_set_keyframes three kf-entry-scale-0 0.5@0 a 1.2@0 b 1@6 c 66.6667@0 d -66.6667@6");
	assert.equal((await withoutIt(otherLength("Make the zoom slower")!, ["one"], CLIPS, async (id) => there[id] ?? null))?.[0].nothing, true);
	assert.deepEqual((await withoutIt(otherLength("Make the zooms slower")!, null, CLIPS, async (id) => there[id] ?? null))?.map(({ args }) => args.clipId), ["two", "three"]);
	assert.ok(offeredFor("Make the zoom slower", ["editor_set_speed", "editor_set_keyframes", "editor_edit_clip"]).includes("editor_set_keyframes"));
});

test("a message about something that is there is about the clips and titles that have it", async () => {
	const thing = (request: string) => {
		const read = thingThere(request);
		return read && `${read.what}${read.several ? "s" : ""}`;
	};
	for (const [expected, ...requests] of [
		["outline", "Make the outline blue", "Make the title outline blue", "The outline of the title is ugly, make it black", "Non mi piace il contorno rosso, fallo nero", "Mets le contour en bleu", "Cambia el contorno a azul", "O contorno devia ser azul", "縁取りを青にして", "描边改成蓝色", "आउटलाइन को नीला करो"],
		["outlines", "I don't like red outlines, make it blue"],
		["shadow", "Change the shadow to red", "Make the title's shadow softer", "L'ombre est trop forte", "Deixe a sombra mais escura", "影をもっと濃くして", "阴影太重了"],
		["box", "The box should be red", "Make the background of the title red"],
		["zoom", "The zoom doesn't start early enough", "The zoom goes a little fast for me", "ズームをもう少し早く始めて"],
		["blur", "Make the blur stronger", "The blur is too strong"], ["film grain", "Tone down the grain"], ["dark edges", "The vignette is too dark"], ["crop", "The crop is too tight"],
	]) for (const request of requests) assert.equal(thing(request), expected, request);
	for (const request of [
		"Give the title an outline", "Give the second title the same outline", "Add a shadow to the title", "The title needs a shadow", "Pon una sombra al título", "タイトルに影をつけて", "给标题加阴影", "टाइटल पर छाया लगाओ",
		"Zoom in on the last clip", "Make a slow zoom", "Copy the zoom to the first clip", "Put the zoom on the other clips too", "Make the zoom on the last clip like the one on the first", "ズームして",
		"Blur the last clip", "Make the last clip blurry", "Make the clip blurry", "Put the video in sepia", "Make the shadows brighter", "The background should be red", "The motion is too slow", "Make the outline and the shadow blue",
	]) assert.equal(thing(request), null, request);
	const there: Record<string, object> = {
		one: { duration: 6, effects: [{ type: "blur" }] }, two: { duration: 6, keyframes: [{ id: "kf-entry-scale-0", property: "scale.x", time: 0 }] }, three: { duration: 6, keyframes: [{ id: "a", property: "scale.x", time: 0 }, { id: "b", property: "scale.x", time: 6 }] },
		title: { style: { strokeColor: "#ff0000", strokeWidth: 0 } }, end: { style: { strokeColor: "#ff0000", strokeWidth: 4 } },
	};
	const rows = [...["one", "two", "three"].map((id) => ({ id, kind: "media", on: "video" })), ...["title", "end"].map((id) => ({ id, kind: "text", on: "text" }))];
	const who = (request: string) => whoHasIt(thingThere(request)!, rows, async (id) => there[id] ?? null);
	assert.deepEqual([await who("Make the zoom stronger"), await who("The blur is too strong"), await who("Make the outline blue"), await who("Change the shadow to red")], [["three"], ["one"], ["end"], []]);
	// A tool for footage changes no outline, and the speed of a clip is not its zoom.
	const can = (request: string, tool: string) => canSetIt(thingThere(request)!, tool);
	assert.deepEqual([can("Make the outline blue", "editor_set_effects"), can("Make the outline blue", "editor_set_text"), can("The zoom is too strong", "editor_set_speed"), can("The zoom is too strong", "editor_set_motion")], [false, true, false, true]);
	for (const request of ["I don't like red outlines, make it blue", "Non mi piace il contorno rosso, fallo nero", "Make the outline blue"]) assert.equal(asksOneThingOfIt(request), true, request);
	for (const request of ["Make the outline blue, and make the title bigger", "Make the title red and mute the last clip"]) assert.equal(asksOneThingOfIt(request), false, request);
	// "Isn't there a zoom on the last clip?" was answered with no.
	assert.deepEqual(whatIsOn("three", { ...there.three, effects: [{ type: "blur" }], transitionToNext: { nextClipId: "four", type: "wipe", duration: 1 } }), ["with a slow zoom or movement", "effects: blur", "a wipe of 1 s into four"]);
	assert.deepEqual([whatIsOn("two", there.two), whatIsOn("one", { keyframes: [{ id: "kf-exit-opacity-0", property: "opacity", time: 5 }] }), whatIsOn("title", { animation: { preset: "none" } })], [["comes in with a movement"], ["fades out"], []]);
	for (const [request, asked] of [["Isn't there a zoom on the last clip?", true], ["Is there a transition between the clips?", true], ["What filters are on it?", true], ["How long is the video?", false]] as const) assert.equal(asksOfAThing(request), asked, request);
});

test("the colour of an outline, a shadow or a box is not the letters'", () => {
	const shown = (request: string) => ["color", "strokeColor", "shadowColor", "backgroundColor"].filter((field) => !looksNotAskedFor("editor_set_text", request).has(field)).join(" ");
	// The title became black, and "the outline is now black" was told (Qwen3 4B, 2026-12-31).
	for (const [field, ...requests] of [
		["strokeColor", "The outline of the title is ugly, make it black", "Make the outline of the title black", "Change the colour of the outline to black", "El contorno del título es feo, hazlo negro", "Mets le contour du titre en noir", "Il contorno del titolo è brutto, fallo nero", "O contorno do título está feio, deixe preto", "शीर्षक की आउटलाइन भद्दी है, इसे काला कर दो", "タイトルの縁取りがダサい、黒くして", "标题的描边太丑了，改成黑色"],
		["shadowColor", "The shadow is too strong, make it grey", "タイトルの影を赤にして", "把标题的阴影改成红色"],
		["backgroundColor", "Turn the box behind the title blue"],
		["color", "Make the title red", "The title is boring, make it yellow"],
		["color strokeColor", "Make the title red with a black outline"],
		["color backgroundColor", "Put a box behind the title and make the text white", "Put a box behind the title, white text"],
		["color shadowColor", "Give the title a shadow and make it red", "Remove the shadow, make it red", "Make the title pop: shadow, yellow, bigger", "Quita la sombra y hazlo rojo", "影を消して、赤くして", "Metti un'ombra e fallo rosso"],
	]) for (const request of requests) assert.equal(shown(request), field, request);
	// With no width it is not drawn.
	assert.deepEqual(withAWidth({ clipId: "title", strokeColor: "#000000", strokeWidth: 0 }, { fontSize: 48 }), { clipId: "title", strokeColor: "#000000", strokeWidth: 4 });
	assert.deepEqual(withAWidth({ clipId: "title", strokeColor: "#000000", strokeWidth: 0 }, { fontSize: 48, strokeColor: "#ff0000", strokeWidth: 6 }), { clipId: "title", strokeColor: "#000000" });
	// Four pixels became two for "Make the outline blue" (Qwen 3.5 4B, 2026-12-31).
	const [blue, has] = [{ clipId: "title", strokeColor: "#0000ff", strokeWidth: 2 }, { strokeColor: "#ff0000", strokeWidth: 4 }];
	assert.deepEqual(withAWidth(blue, has, "Make the outline blue"), { clipId: "title", strokeColor: "#0000ff" });
	assert.deepEqual(withAWidth(blue, has, "Make the outline blue and thinner"), blue);
	for (const args of [{ strokeColor: "#000000", strokeWidth: 3 }, { strokeColor: null, strokeWidth: 0 }, { color: "#ffffff" }]) assert.deepEqual(withAWidth(args, { fontSize: 48 }), args);
	// "Summer promo with shadow" became the name of the project (Qwen3 4B, 2026-12-31).
	const offered = (request: string) => offeredFor(request, ["editor_set_text", "editor_set_project"]).includes("editor_set_project");
	for (const request of ["タイトルに影が必要", "The title needs a shadow", "Make the title red"]) assert.equal(offered(request), false, request);
	for (const request of ["Change the title of the project to Red shoes", "Make the video square", "Make it vertical"]) assert.equal(offered(request), true, request);
});
