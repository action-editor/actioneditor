/**
 * What the words of a message settle without a model on a signed-in person's open video, and what they do not: a word
 * that such a reader does not know may turn the order round. "Delete the first clip or the last", "remove the music
 * from the last clip" and "the title is really big now, thanks" were done as if the other half was not there
 * (2026-12-30). What is not read here goes to the model, which costs a few seconds and nothing else.
 *
 * Run: pnpm exec tsx test/director-plain-meaning.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { notNamed, titlesInQuotes, whatGoes, worksOn } from "../lib/ai-director/clip-places";
import { asAnOrder } from "../lib/ai-director/complaints";
import { cutOut, type Row } from "../lib/ai-director/closing-up";
import { detectFindRequest } from "../lib/ai-director/look";
import { ordersIn } from "../lib/ai-director/orders";
import { asksHow } from "../lib/ai-director/phrasing";
import { namesWhatGoes } from "../lib/ai-director/place-words";
import { deletesSomeTime, stepByWords, toolByWords } from "../lib/ai-director/plain-steps";
import { asAsked } from "../lib/ai-director/present-values";
import { cutsSilences, heardAgain, oneSound, onlyThatSound, soundWanted } from "../lib/ai-director/sound-words";
import { asksForNothing } from "../lib/ai-director/thanks";
import { namedByItsWords, otherLetters, writesNewWords } from "../lib/ai-director/title-words";
import { inOtherLetters } from "../lib/ai-director/translate-request";
import { turnedRound } from "../lib/ai-director/turned-round";

type Timeline = Parameters<typeof worksOn>[1];
const timeline = (words: readonly [string, string], clips = 3) =>
	({
		tracks: [
			{ id: "t", type: "text", clips: [{ id: "text-1", start: 0, duration: 4 }, { id: "text-2", start: 6 * clips - 5, duration: 5 }] },
			{ id: "v", type: "video", clips: Array.from({ length: clips }, (_, i) => ({ id: `video-${i + 1}`, start: i * 6, duration: 6 })) },
		],
		textClips: words.map((text, i) => ({ id: `text-${i + 1}`, text, start: i ? 6 * clips - 5 : 0, duration: 4 + i })),
	}) as unknown as Timeline;
const VIDEO = timeline(["Summer sale ends Friday", "Order at the link below"]);

test("a clip goes only where nothing but its place is said", () => {
	for (const message of [
		"Delete the last clip", "Delete the last clip and the title", "Delete clip 2", "Delete the title", "Delete the first two clips", "Delete the two last clips", "Delete the last video clip", "Delete the last one", "Delete the title of the second clip",
		"Delete the title on the last clip", "Delete the last clip and its title", "Delete the first and the third clip", "Remove the second title", "Delete the middle clip", "Get rid of the last clip", "Delete the third video clip please",
		"Borra el último clip", "Borra los dos últimos clips", "Elimina el primer clip de video", "Quita el título del segundo clip", "Supprime le dernier clip", "Supprime les deux premiers clips", "Supprime le titre du dernier clip",
		"Elimina l'ultima clip", "Elimina le prime due clip", "Apague o último clipe", "Apague os dois últimos clipes", "Remova o título do segundo clipe", "आखिरी क्लिप हटाओ", "पहली दो क्लिप हटा दो", "शीर्षक हटाओ", "最後のクリップを削除して", "删除最后一个片段",
	]) {
		assert.ok(namesWhatGoes(message), message);
	}
	for (const message of [
		"Delete the last second of the first clip", "Delete the middle of the first clip", "Delete the end of the last clip", "Delete the first half of the clip", "Supprime la dernière seconde du premier clip", "Borra el último segundo del último clip",
		"Delete the photo on the first clip", "Remove the picture from the last clip", "Delete the video from the last clip", "Quita la imagen del último clip", "Tire uma foto do último clipe", "Remove the music from the last clip", "最後のクリップから音楽を削除して", "从最后一个片段删除音乐",
		"Delete the last clip. No, the first one.", "Borra el último clip. No, el primero", "Delete the title. No, the first clip", "Delete the last clip. The first one", "Delete one of the last two clips", "Remove one of the first two titles", "Delete the first clip or the last", "Delete the first or the last clip",
		"Drop the last clip on the first clip", "Drop the last title in the middle", "Delete my last video", "Delete the title and the text", "Don't delete the last clip", "पहली क्लिप मत हटाओ", "Delete all clips except the first",
	]) {
		assert.equal(whatGoes(message, VIDEO, "text-1"), null, message);
	}
	assert.deepEqual(whatGoes("Delete the title of the first and the last clip", VIDEO, "text-1"), ["text-1", "text-2"]);
	assert.equal(whatGoes("Delete the title of the first or the last clip", VIDEO, "text-1"), null);
});

test("something taken off a clip, or moved from one to another, leaves the clip itself alone", () => {
	const clips = ["video-1", "video-2", "video-3"];
	for (const message of [
		"Remove the music from the last clip", "Take the sound off the last clip", "Cut the first 2 seconds off the last clip", "Quita la música del último clip", "Rimuovi la musica dall'ultima clip", "Supprime la musique du dernier clip", "Tire o som do último clipe",
		"आखिरी क्लिप से संगीत हटाओ", "最後のクリップから音楽を削除して", "从最后一个片段中删除音乐",
	]) {
		assert.deepEqual([worksOn(message, VIDEO), notNamed(message, clips, VIDEO).only], [["video-3"], ["video-3"]], message);
	}
	for (const message of ["Move the title from the first clip to the second clip", "Copy the look from the first clip to the last clip"]) assert.equal(worksOn(message, VIDEO), null, `${message}: the model reads it`);
	for (const message of ["Mute the first or the last clip", "Silencia el primer clip o el último clip", "Mute either the first or the second clip"]) assert.equal(worksOn(message, VIDEO), null, message);
	assert.deepEqual(worksOn("Remova o título do primeiro clipe", VIDEO), ["text-1"], "Portuguese 'o' is 'the'");
	// From one to another is all between them, for what is done to each.
	for (const message of ["Mute the first clip to the third clip", "Mute from the first clip to the third clip", "Delete from the first to the third clip", "पहली क्लिप से तीसरी क्लिप तक म्यूट करो", "最初のクリップから3番目のクリップまで削除", "从第一个片段到第三个片段静音"]) {
		assert.deepEqual(worksOn(message, VIDEO), clips, message);
	}
	assert.deepEqual(worksOn("Move the first clip to the third clip", VIDEO), ["video-1"], "that is where it goes");
});

test("a shot and a scene are clips, a close-up and the foreground are none", () => {
	for (const [ids, ...messages] of [
		["video-3", "Make the last shot brighter", "Mute the last scene", "Haz la última toma más brillante", "Silencia la última escena", "Rends le dernier plan plus lumineux", "Rendi l'ultima ripresa più luminosa", "Deixe a última cena mais clara", "आखिरी शॉट को चमकीला करो", "最後のシーンを明るくして", "最后一个镜头调亮"],
		["video-2", "Brighten the second shot", "Mute shot 2"],
		["video-1,video-2", "Mute the first two shots"],
		["", "Pon el título en primer plano", "Haz un primer plano de su cara", "Mets le titre au premier plan", "Coloque o logo em segundo plano", "Add a new scene", "Add a 3D scene"],
	]) for (const message of messages) assert.equal(worksOn(message, VIDEO)?.join() ?? "", ids, message);
	assert.deepEqual(whatGoes("Delete the second shot", VIDEO, "text-1"), ["video-2"]);
});

test("a reply is in the letters of the message, or in those of English", () => {
	for (const [message, sentence, left] of [
		["ちょっと暗いかも", "已将最后一个片段调暗。", true],
		["ちょっと暗いかも", "最後のクリップを明るくしました。", false],
		["ちょっと暗いかも", "The last clip is brighter now.", false],
		["把最后一个片段调亮", "最後のクリップを明るくしました。", true],
		["Make it brighter", "已完成。", true],
		["Make it brighter", "The title “夏のセール” is brighter.", false],
		["Make the title say 夏のセール終了", "The title now says 夏のセール終了.", false],
	] as const) assert.equal(inOtherLetters(message, sentence), left, `${message}: ${sentence}`);
});

test("a title that reads like a place names no clip", () => {
	const called = timeline(["Our last clip", "Order now"], 4);
	const goes = (message: string) => whatGoes(titlesInQuotes(message, called), called, "text-1");
	assert.deepEqual(goes("Delete the title Our last clip"), ["text-1"]);
	assert.deepEqual(goes('Delete the title "Our last clip"'), ["text-1"]);
	assert.deepEqual(goes("Delete the last clip"), ["video-4"]);
	assert.equal(goes("Delete our last clip"), null, "the clip, or the title that reads so");
});

test("'the last one' is of the kind that was spoken of", () => {
	for (const [message, orders] of [
		["Make the title uppercase and the last one lowercase", ["Make the title uppercase", "Make the last title lowercase"]],
		["Make the titles red and the last one blue", ["Make the titles red", "Make the last title blue"]],
		["Delete the title and make the last one red", ["Delete the title", "make the last title red"]],
		["Speed up the first clip and slow down the last one", ["Speed up the first clip", "slow down the last clip"]],
		// The music is one, and "the last one" none of it.
		["Mute the music and delete the last one", ["Mute the music", "delete the last one"]],
	] as const) {
		assert.deepEqual(ordersIn(message), orders);
	}
});

test("bigger, louder and faster go the way that is asked for, and a big red title stays as big", () => {
	const [T, A, S] = ["editor_set_text", "editor_set_audio", "editor_set_speed"];
	const now: Record<string, number> = { [T]: 48, [A]: 100, [S]: 1 };
	const ways: Array<[string, "+" | "-" | "0", string[]]> = [
		[T, "+", ["Make the title bigger", "make the title big and red", "Make the title a little bigger", "Make the title bigger so that I don't miss it", "Haz el título más grande", "Rends le titre plus grand", "Rendi il titolo più grande", "Deixe o título maior", "शीर्षक को बड़ा करो", "タイトルを大きくして", "把标题改大一点"]],
		[T, "-", ["Make the title smaller", "Make the title less big", "Make the title not so big", "Haz el título menos grande", "Rends le titre moins grand", "Rendi il titolo meno grande", "Deixe o título menos grande", "शीर्षक को और छोटा करो", "タイトルを小さくして"]],
		[T, "0", ["Make the big title red", "Make the small title white", "The title is really big", "Don't make the title any smaller", "No hagas el título más grande", "Ne rends pas le titre plus grand", "बड़े शीर्षक को लाल करो", "शीर्षक को बड़ा मत करो", "大きいタイトルを赤くして", "タイトルを大きくしないで", "不要把标题放大", "把大标题改成红色"]],
		[A, "+", ["Make the music louder", "Turn up the music"]],
		[A, "-", ["Turn the music down", "Make the music not so loud", "Make the music less loud", "Make the loud music quieter", "Baja la música", "Rends la musique moins forte", "Abbassa la musica", "Abaixe a música", "音楽を小さくして", "把音乐调小一点", "संगीत धीमा करो"]],
		[A, "0", ["The music is really loud", "Make the music as loud as the voice", "Don't make the music louder", "La música no debe estar más alta que la voz"]],
		[S, "+", ["Make the first clip faster", "Speed up the slow clip"]],
		[S, "-", ["Slow down the last clip", "Put the last clip in slow motion", "The first clip should not be so fast"]],
		[S, "0", ["The first clip is really fast"]],
	];
	for (const [tool, wanted, messages] of ways) {
		for (const message of messages) {
			const to = asAsked(tool, message, now[tool], now[tool]);
			assert.equal(to > now[tool] ? "+" : to < now[tool] ? "-" : "0", wanted, message);
		}
	}
});

test("a remark is no order, and a complaint is", () => {
	for (const message of ["The title is really big now, thanks", "The title is so tiny I can't read it", "The AI is too slow", "O som não está muito alto", "标题不太大", "El título no es muy grande", "The music isn't too loud", "This is very good", "Il titolo non è troppo grande", "Le titre n'est pas trop grand", "The first clip is very bright, I love it"]) {
		assert.equal(asAnOrder(message), null, message);
	}
	for (const [message, order] of [["The title is too small", "Make the title bigger"], ["The music is so loud!", "Make the music quieter"], ["El título es muy grande", "Haz el título más pequeño"], ["标题太大了", "把标题调小一点"], ["The videos are so long", "Make the videos shorter"]]) {
		assert.equal(asAnOrder(message), order);
	}
});

test("thanks and praise ask for nothing, and a wish beside them does", () => {
	for (const message of [
		"The title is really big now, thanks", "Thanks!", "Perfect, thanks!", "Looks great now", "I love it", "it works, thanks", "Awesome 🎉", "The first clip is black and white now, thanks",
		"¡Gracias!", "Queda genial así", "C'est parfait", "Super, merci", "Perfetto, grazie", "Mi piace molto", "Ficou perfeito", "Obrigado", "बहुत अच्छा लग रहा है, धन्यवाद", "いい感じです、ありがとう", "太好了，谢谢",
	]) {
		assert.ok(asksForNothing(message), message);
	}
	for (const message of [
		"Thanks, now make it blue", "Great, but the title is too small", "The title is still white, thanks", "The title should be bigger, thanks", "The last clip is missing, thanks", "Can you make the title bigger, thanks", "Add a title that says Thanks", "Thanks for watching", "Write Thank you at the end", 'Add "Perfect"',
		"ok", "The title is really big", "I'd like it better in yellow", "I like the title in yellow", "Looks good?", "Better lighting", "cooler", "El título sigue blanco, gracias", "Le titre est encore blanc, merci", "Grazie, rendilo blu", "ありがとう、タイトルを赤にして", "标题太大了，谢谢",
	]) {
		assert.ok(!asksForNothing(message), message);
	}
	assert.ok(!asksForNothing("Perfect", "Should I make the title red?"), "that is an answer");
	// With no comma, and how it is now in the languages that put it otherwise.
	for (const message of ["thanks the title is bigger now", "gracias el título ya es más grande", "merci le titre est plus grand maintenant", "धन्यवाद, अब टाइटल बड़ा है", "ありがとう、タイトルが大きくなりました", "谢谢，标题变大了", "No thanks", "never mind", "forget it", "olvídalo", "laisse tomber", "lascia perdere", "deixa pra lá", "रहने दो", "やっぱりいいです", "算了"]) assert.ok(asksForNothing(message), message);
	for (const message of ["thanks the title is upside down", "thanks now make it red", "thanks mute the first clip", "धन्यवाद, लेकिन अब टाइटल गलत है", "ありがとう、タイトルが見えなくなりました", "谢谢，标题变没了", "谢谢，标题要变大"]) assert.ok(!asksForNothing(message), message);
});

test("the sound goes off by words alone, for a part of the time too, and 'mirror' needs no question there either", () => {
	const clips = [0, 6, 12].map((start, i) => ({ id: `video-${i + 1}`, kind: "media", start, duration: 6, on: "video" }));
	const music = { id: "music", kind: "media", start: 0, duration: 18, on: "audio" };
	for (const message of [
		"Mute the last clip", "Turn the sound off", "Turn the sound of the last clip off", "Unmute the last clip", "Don't mute the last clip", "No silencies el último clip", "ミュートしないで", "不要静音", "Mute the first 5 seconds", "Silencia el último clip", "Quita el sonido del último clip", "Coupe le son des 5 premières secondes", "Togli l'audio dall'ultima clip", "Tire o som do último clipe",
		"आवाज़ बंद करो", "आखिरी चार सेकंड की आवाज़ बंद करो", "最後のクリップの音を消して", "動画の音をオフにして", "把最后一个片段静音", "关掉最后一个片段的声音",
	]) {
		assert.equal(toolByWords(message, 18, clips), "editor_set_audio", message);
	}
	for (const message of [
		"Mute the music while I speak", "Add a silent gap", "Mute the title", "Remove the noise from the sound", "Why is the video silent?", "Make a video without sound", "Export the video without sound", "Remove the music",
	]) {
		assert.equal(toolByWords(message, 18, clips), null, message);
	}
	assert.equal(toolByWords("Turn off the captions", 18, clips), "editor_captions_io");
	assert.equal(soundWanted("Turn the volume down"), undefined, "quieter, not off");
	assert.equal(toolByWords("Turn the sound off", 18, [...clips, music]), null, "the sound on its own track may be meant");
	assert.equal(toolByWords("Mute the last clip", 18, [...clips, music]), "editor_set_audio");
	for (const message of ["Mirror the video only from 6 to 12 seconds", "Mirror the last 2 seconds of the first clip"]) assert.equal(toolByWords(message, 18, clips), "editor_set_props", message);
});

test("'mute' is told from taking the mute off, from the silent parts, from one sound of many and from a remark that something is silent", () => {
	const is = (message: string) => (cutsSilences(message) ? "silences" : heardAgain(message) ? "make it heard" : oneSound(message) ? `only the ${oneSound(message)}` : soundWanted(message) === 0 ? "off" : soundWanted(message) === 1 ? "on" : "neither");
	const said: Record<string, string[]> = {
		off: ["Mute the last clip", "Turn the sound on the last clip off", "The second clip should be silent", "mute all the clips", "the first clip should have no sound", "Quítale el sonido", "Mets la vidéo en sourdine", "Metti in muto l'ultima clip", "Deixe o último clipe sem som", "दूसरे क्लिप को म्यूट करो", "音を消して", "把声音关掉"],
		on: ["Unmute the last clip", "Take the mute off the second clip", "remove the mute from the last clip", "Bring back the sound", "Don't mute the last clip", "Take the last clip off mute", "The last clip should not be muted", "first clip no mute", "Tire o primeiro clipe do mudo", "Sors le dernier clip du mode muet", "Togli l'ultima clip dal muto", "पहले क्लिप को म्यूट से हटाओ", "最後のクリップをミュートから外して", "最后一个片段不要静音", "Quita el silencio del segundo clip", "Enlève la sourdine du deuxième clip", "Togli il muto dalla seconda clip", "Tire o mudo", "दूसरे क्लिप का म्यूट हटाओ", "ミュートを解除して", "取消第二个片段的静音"],
		silences: ["Remove the silences", "Cut out the silent parts", "Quita los silencios", "Supprime les blancs", "Taglia le pause", "Remova as partes em silêncio", "चुप्पी हटाओ", "無音部分をカットして", "剪掉所有的停顿"],
		"make it heard": ["The second clip is muted", "I can't hear the second clip", "El último clip no tiene sonido", "Le deuxième clip est muet", "Il video non ha audio", "O vídeo está mudo", "दूसरे क्लिप में आवाज़ नहीं है", "2番目のクリップの音が出ません", "第二个片段没有声音"],
		"only the music": ["Mute the music of the first clip", "Silencia la música", "Coupe la musique", "Togli la musica", "Silencie a música", "संगीत म्यूट करो", "音楽をミュートして", "把音乐静音"],
		"only the sound": ["Mute the cough", "mute the background noise", "silencia los pájaros"],
		neither: ["Add 2 seconds of silence at the start", "Turn the volume down", "Fade the sound out", "Agrega un silencio de 2 segundos", "Baisse le son", "音を大きくして", "声音大一点"],
	};
	for (const [wanted, messages] of Object.entries(said)) {
		for (const message of messages) assert.equal(is(message), wanted, message);
	}
	assert.equal(oneSound("视频静音只要音乐"), null, "the music is what stays");
	// Of three clips a model muted one, and it told that only the music was left.
	for (const message of ["Only keep the music", "I only want to hear the music", "Deja solo la música", "Quiero escuchar solo la música", "Ne garde que la musique", "Voglio sentire solo la musica", "Deixe só a música", "सिर्फ संगीत रखो", "音楽だけ残して", "只保留音乐"]) assert.equal(onlyThatSound(message), "music", message);
	assert.equal(onlyThatSound("Keep only the voiceover"), "narration");
	for (const message of ["Only the music", "Just play the music", "Only the music is too loud", "Keep only the music and delete the rest", "I only want music in the first clip", "Quita solo la música", "音楽だけミュートして", "只保留音乐，其他都删掉"]) assert.equal(onlyThatSound(message), null, message);
	// When it is silent is said behind it.
	assert.equal(heardAgain("The video is muted in the first 5 seconds"), "unmute the video in the first 5 seconds");
	assert.equal(heardAgain("El video está mudo los últimos 5 segundos"), "reactiva el sonido de el video los ultimos 5 segundos");
	assert.equal(heardAgain("The video is silent for a reason"), null);
	for (const message of ["I muted the last clip", "The video is mirrored", "El video está en modo espejo", "O vídeo está em modo espelho", "動画は反転しています", "视频是镜像的", "Copy the title over the last clip"]) assert.equal(toolByWords(message, 18, []), null, `${message}: no order`);
	for (const message of ["Pon el último clip en modo espejo", "I want the last clip mirrored", "把最后一个片段做成镜像"]) assert.equal(toolByWords(message, 18, []), "editor_set_props", message);
});

test("a clip that is named by its number, or a time that is not all said, needs no model to be asked about", () => {
	for (const message of ["Mute clip 2", "Delete clip 2", "Mute clip 5", "Silencia el clip 2", "2番目のクリップをミュートして"]) assert.ok(toolByWords(message, 18, []), message);
	assert.deepEqual(worksOn("Mute clip 2", VIDEO), ["video-2"]);
	assert.equal(worksOn('Make "Clip 2" red', VIDEO), null, "that may be what a title says");
	for (const message of ["Remove 5 seconds from the video", "Delete the first few seconds", "Cut 3 seconds", "Quita 5 segundos del video", "5秒削除して"]) {
		assert.ok(deletesSomeTime(message), message);
		assert.equal(toolByWords(message, 18, []), "editor_edit_clip", message);
	}
	for (const message of ["Delete the first 5 seconds", "Delete the 6 second clip", "Delete the clip at 8 seconds", "Delete the last clip", "Trim the last clip by 2 seconds", "Make the last clip 2 seconds shorter"]) assert.ok(!deletesSomeTime(message), message);
});

test("not, without, except, undo and why turn an order round, in every language of the app", () => {
	for (const message of [
		"Don't mute the last clip", "Mirror the last clip but not the first", "Undo the cut", "Why is the clip mirrored", "Delete the title. No, the first clip", "You already cut the last 3 seconds", "Do you think I should cut it",
		"No silencies el último clip", "Deshaz el corte", "Ne coupe pas le son du dernier clip", "Annulla il taglio", "Não corte os últimos 3 segundos", "आखिरी 3 सेकंड मत हटाओ", "最後のクリップをミュートしないで", "不要把最后一个片段静音", "撤销删除最后3秒",
	]) {
		assert.ok(turnedRound(message), message);
	}
	for (const message of ["Mute the last clip", "Delete the second clip but leave the gap", "I don't want the last clip anymore", "Muestra el video sin sonido", "Coloque o logotipo no topo", "把不透明度调到一半", 'Add a title that says "Don\'t miss it"', "音をなくして"]) {
		assert.ok(!turnedRound(message), message);
	}
});

test("the letters of a title change only where that is asked for, and its own words name it", () => {
	const shown = ["Summer sale ends Friday", "Order at the link below"];
	const titles = shown.map((text, i) => ({ id: `text-${i + 1}`, kind: "text", text }));
	for (const message of [
		"make both titles uppercase", "make the title all caps", "Pon el título en mayúsculas", "Mets les titres en majuscules", "Metti il titolo in maiuscolo", "Coloque o título em maiúsculas", "शीर्षक को बड़े अक्षरों में करो", "タイトルを大文字に変えて", "把两个标题都改成大写", "Change Summer sale ends Friday to uppercase", "Can you make the title all caps?",
	]) {
		assert.ok(otherLetters(message, shown)?.alone, message);
	}
	for (const message of ["Don't make the title uppercase", "Remove the capital letters from the title", "Make all titles uppercase except the last one", "Why is the title in capital letters", "Fix the capital letters in the title", "不要把标题改成大写", "タイトルを大文字にしないで", "शीर्षक को बड़े अक्षरों में मत करो"]) {
		assert.equal(otherLetters(message, shown), null, message);
	}
	const [SALE] = shown;
	const reads = (message: string) => {
		const title = namedByItsWords(message, titles);
		return title?.toRead ? title.words : null;
	};
	for (const [message, words] of [
		[`Change ${SALE} to Winter sale starts Monday`, "Winter sale starts Monday"], [`Change ${SALE} to 50% off`, "50% off"], [`Change ${SALE} to "something shorter"`, "something shorter"], [`Troque ${SALE} por Promoção de inverno`, "Promoção de inverno"], [`Remplace ${SALE} par Soldes d'hiver`, "Soldes d'hiver"],
	]) {
		assert.equal(reads(message), words, message);
	}
	for (const message of [`Change ${SALE} to something shorter`, `Change ${SALE} to a question`, `Change ${SALE} to be shorter`, `Replace ${SALE} with our website address`, `Cambia ${SALE} a algo más corto`, `${SALE}をもっと短いものに変えて`]) assert.equal(reads(message), null, message);
	// Its colour or its size is a change of the title too, and no new words: the model writes those.
	const clips = titles.map((title) => ({ ...title, start: 0, duration: 4 }));
	for (const message of [`Change ${SALE} to yellow`, `Change ${SALE} to 72 pixels`, `Change ${SALE} to bold`]) assert.deepEqual([toolByWords(message, 18, clips), stepByWords("editor_set_text", message, 18, clips)], ["editor_set_text", null], message);
});

test("'write' adds a title only where the words for it are said", () => {
	for (const message of ["Write Hello in the middle of the screen", "Escribe Hola en el centro", "Écris Bonjour au milieu", "Scrivi Ciao al centro dello schermo", "Escreva Olá no meio da tela", "बीच में नमस्ते लिखो", "画面の中央にこんにちはと書いて", "在屏幕中间写上你好", "Write SALE", 'Write "The end" at the end']) assert.ok(writesNewWords(message), message);
	for (const message of ["Write a description for this video", "Write a blog post about this video", "Write me a script", "write hashtags for this video", "Write it bigger", "Write the title in red", "Escribe una descripción para este video", "Écris une description", "Escreva uma legenda para o post", "इस वीडियो के लिए विवरण लिखो", "この動画の説明を書いて", "为这个视频写一段描述", "Don't write Hello in the middle", "Write in the middle"]) {
		assert.ok(!writesNewWords(message), message);
	}
});

test("an edit that begins with find, show or give is no search of the files", () => {
	for (const message of [
		"Find and remove the pauses in my video", "Find the pauses in my video and remove them", "Find the filler words in my video and cut them out", "Find and replace Summer with Winter in my video", "Look for silence in my video and cut it", "Find a better font for the title",
		"Show the logo at the end of the video", "Show the title for 3 seconds in the video", "Show the photo with a white border", "Show the picture in black and white", "Show the photo on the left", "Show the video in slow motion", "Give the photo a white border", "Give the last clip a warmer look",
		"Give the clips on the timeline a crossfade", "Bring up the volume of the first clip", "Pull up the sound in the last clip", "Get the clip in the middle to play faster",
	]) {
		assert.equal(detectFindRequest(message), null, message);
	}
	for (const message of ["Find the shot with the coffee cup", "Find where she says free shipping", "Show me the clip with the dog", "Which video shows the kitchen", "Find beach footage", "Show me the moment where the ball goes in", "Where does the dog appear"]) assert.ok(detectFindRequest(message), message);
});

test("how something is done is asked in other words in Japanese", () => {
	for (const message of ["クリップを分割するには？", "タイトルのフォントを変えるには？", "無音を削除する方法は？", "字幕はどうやって追加しますか？", "ミュートのやり方は？", "How do I add captions?", "¿Cómo divido un clip?", "如何添加字幕"]) assert.ok(asksHow(message), message);
	for (const message of ["音楽を追加したい", "タイトルを赤にして", "最後には音楽を入れて", "タイトルには影をつけて", "クリップを分割して", "最後のクリップには何がある？", "音楽は？"]) assert.ok(!asksHow(message), message);
});

test("a title that stands alone in a gap stays, over the clip that moves up, where no other lies there then", () => {
	const row = (id: string, start: number, duration: number, on: string, track: string): Row => ({ id, start, duration, on, track, kind: on === "text" ? "text" : "media", ...(on === "text" ? { text: id } : {}) });
	const cut = (last: number) => cutOut([{ start: 6, end: 12 }], [row("a", 0, 6, "video", "v"), row("c", 12, 6, "video", "v"), row("alone", 7, 2, "text", "t"), row("last", last, 2, "text", "t")]);
	assert.deepEqual(cut(16).map(({ args }) => args), [{ op: "rippleDeleteRange", start: 6, end: 12, trackIds: ["v"] }, { op: "move", clipId: "last", time: 10 }]);
	assert.deepEqual(cut(13).map(({ args }) => args), [{ op: "rippleDeleteRange", start: 6, end: 12 }], "the last title would lie over it");
	assert.match(cut(13)[0].says ?? "", /Gone with it.*"alone"/, "and that is told");
});
