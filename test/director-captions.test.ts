/**
 * Captions, for a signed-in person's open video: what is said in it is written down (caption-words.ts), and what is
 * there can be made bigger, coloured, moved and taken off (captions-there.ts, caption-steps.ts).
 *
 * Found with Qwen 3.5 4B on 2026-12-31: "add captions" wrote the titles a second time, "make the captions bigger"
 * changed the titles, and "add captions for the first 5 seconds" was done for the whole video.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { captionedClips, captionSteps, changesTheCaptions, forTheCaptions, maybeNotAll, newCaptions, onCaptions, wantsCaptions } from "@/lib/ai-director/caption-steps";
import { asksForCaptions, forCaptions } from "@/lib/ai-director/caption-words";
import { captionsGo, captionsMadeSo, captionsToLook, stillTheCaptions } from "@/lib/ai-director/captions-there";
import { ordersIn } from "@/lib/ai-director/orders";
import { stepByWords, toolByWords } from "@/lib/ai-director/plain-steps";

const CAPTIONS = [["one", 0, 4.5], ["two", 4.5, 4.5], ["three", 9, 4.5], ["four", 13.5, 4.4]].map(([id, start, duration]) => ({ id: String(id), kind: "caption", on: "captions", text: `the ${id}`, start: Number(start), duration: Number(duration) }));
const VIDEO = [["video-1", 0], ["video-2", 6], ["video-3", 12]].map(([id, start]) => ({ id: String(id), kind: "media", on: "video", start: Number(start), duration: 6 }));
const TITLE = { id: "text-1", kind: "text", on: "text", text: "Summer sale", start: 0, duration: 4 };
const ROWS = [...VIDEO, TITLE, ...CAPTIONS];
/** The steps in short: "clear", "remove two", "all color #ffff00". */
const steps = (request: string, named: string[] | null = null, screen = {}) => {
	const told = captionSteps(request, 18, ROWS, named, screen);
	return Array.isArray(told) ? told.map(({ args: { op, subtitleId, ...look } }) => [op === "updateGroup" ? "all" : op === "update" ? "" : op, subtitleId, ...Object.entries(look).flat()].filter((word) => word !== "" && word !== undefined).join(" ")) : told;
};

test("captions are asked for in many words, and what is said is written down", () => {
	for (const message of [
		"add captions", "Add captions to the video", "Add subtitles", "Add closed captions", "Add automatic captions to the whole video", "Put subtitles on the video", "Caption the video", "Subtitle the video", "Generate captions",
		"Create captions for the whole video", "I want captions", "I need subtitles", "Give it captions", "Add captions for what I'm saying", "There are no captions", "Add captions to the last clip", "Add subtitles to the second clip",
		"Añade subtítulos", "Agrega subtítulos", "Ponle subtítulos", "Pon los subtítulos", "Necesito subtítulos", "Crea subtítulos para todo el vídeo", "Subtitúlalo", "Me gustaría tener subtítulos", "Ajoute des sous-titres",
		"Mets des sous-titres", "Je veux des sous-titres", "Il me faut des sous-titres", "Sous-titre la vidéo", "Ajoute des sous-titres au dernier clip", "Aggiungi sottotitoli al video", "Mettici i sottotitoli",
		"Vorrei dei sottotitoli", "Sottotitola il video", "Aggiungi i sottotitoli all'ultima clip", "Adicione legendas ao vídeo", "Coloca legenda no vídeo", "Quero legendas", "Crie legendas para o vídeo inteiro", "Preciso de legendas",
		"कैप्शन जोड़ो", "वीडियो में कैप्शन जोड़ें", "सबटाइटल चाहिए", "पूरे वीडियो में सबटाइटल डालो", "字幕を付けて", "字幕を追加して", "字幕を入れて", "動画に字幕を入れてほしい", "自動で字幕を付けて", "キャプションを追加して", "加字幕", "添加字幕", "給影片加字幕", "自动生成字幕", "我想要字幕",
	]) {
		assert.equal(asksForCaptions(message), true, message);
	}
	for (const message of [
		"Don't add captions", "I want no captions", "No captions please", "Remove the captions", "Hide the captions", "Add captions in yellow", "Add big captions", "Add captions at the top", "Add captions saying \"Hello\"",
		"Make the captions bigger", "Make the captions yellow", "Translate the captions into Spanish", "Add Spanish captions", "Add captions and music", "Add captions for the first 5 seconds", "How do I add captions?",
		"Where are the captions?", "Fix the captions", "The captions are wrong", "Write a caption for Instagram", "Add a caption that says Sale", "Add captions except on the first clip", "Delete the captions on the last clip",
		"Show the captions", "Add TikTok captions", "No quiero subtítulos", "Quita los subtítulos", "Añade subtítulos en amarillo", "Haz los subtítulos más grandes", "Je ne veux pas de sous-titres", "Enlève les sous-titres",
		"Ajoute des sous-titres en anglais", "Mets les sous-titres en haut", "Non voglio i sottotitoli", "Togli i sottotitoli", "Metti i sottotitoli in alto", "Não quero legendas", "Coloque as legendas em cima",
		"Coloque a legenda em inglês", "Escreva uma legenda para o Instagram", "कैप्शन हटाओ", "कैप्शन मत लगाओ", "字幕はいらない", "字幕を消して", "字幕を上に", "字幕を付けないで", "不要字幕", "去掉字幕", "加英文字幕", "别加字幕",
	]) {
		assert.equal(asksForCaptions(message), false, message);
	}
	// The tool for words that are known already wrote the titles as captions.
	assert.equal(forCaptions("editor_add_captions", "Add captions"), "editor_captions_from_audio");
	assert.equal(forCaptions("editor_add_captions", 'Add captions that say "Hello"'), "editor_add_captions");
});

test("a look for the captions that are there is read by words alone", () => {
	for (const [look, messages] of [
		[{ scale: 1.5 }, [
			"Make the captions bigger", "The captions are too small", "The captions are too small, make them bigger", "Make the text of the captions bigger", "Make the caption text bigger", "Haz los subtítulos más grandes",
			"Los subtítulos son demasiado pequeños", "Rends les sous-titres plus grands", "Les sous-titres sont trop petits", "Rendi i sottotitoli più grandi", "Deixe as legendas maiores", "As legendas estão muito pequenas",
			"कैप्शन बड़े करो", "字幕を大きくして", "字幕が小さすぎる", "字幕太小了",
		]],
		[{ scale: 1.2 }, [
			"Make the captions a bit bigger", "把字幕调大一点",
		]],
		[{ scale: 0.5 }, [
			"Make the captions much smaller",
		]],
		[{ scale: 2 }, [
			"Make the captions twice as big",
		]],
		[{ scale: 0.67 }, [
			"The captions are too big",
		]],
		[{ color: "#ffff00" }, [
			"Make the captions yellow", "I want the captions in yellow", "Pon los subtítulos en amarillo", "Mets les sous-titres en jaune", "Metti i sottotitoli in giallo", "Coloque as legendas em amarelo", "कैप्शन पीले कर दो",
			"字幕を黄色にして", "把字幕变成黄色",
		]],
		[{ color: "#ffffff" }, [
			"Change the caption color to white",
		]],
		[{ color: "#ff0000" }, [
			"Change the color of the subtitles to red",
		]],
		[{ scale: 1.5, color: "#ffff00" }, [
			"Make the captions yellow and bigger",
		]],
		[{ position: "top" }, [
			"Move the captions to the top", "Pon los subtítulos arriba", "Mets les sous-titres en haut", "Sposta i sottotitoli in alto", "Coloque as legendas em cima", "कैप्शन को ऊपर ले जाओ", "字幕を上に移動して", "把字幕放到顶部",
		]],
		[{ position: "bottom" }, [
			"Put the captions at the bottom of the screen",
		]],
		[{ position: "center" }, [
			"Center the captions", "Put the captions in the middle",
		]],
		[{ backgroundColor: null }, [
			"Remove the black box behind the captions", "Remove the background from the captions", "No box behind the captions please", "Quita el fondo de los subtítulos", "字幕の背景を消して", "去掉字幕的背景",
		]],
		[{ backgroundColor: "#000000" }, [
			"Put a black box behind the captions",
		]],
	] as Array<[Record<string, unknown>, string[]]>) {
		for (const message of messages) assert.deepEqual(captionsToLook(message), look, message);
	}
	for (const message of [
		"Make the title yellow", "Make the title and the captions yellow", "Make the captions bigger than the title", "Don't make the captions bigger", "Are the captions too small?", "How do I make the captions bigger?",
		"Make the captions light blue", "Make the captions yellow with a black outline", "Make the captions bold", "Make the captions bigger in the first 5 seconds", "Make the captions 60 pixels", "Fix the spelling in the captions",
		"Move the captions up a bit", "Make the captions like the title", "Make the word \"sale\" in the captions red", "Translate the captions to Spanish", "Make the captions the same size as the title", "Make the clip bigger",
		"Make the captions yellow and mute the music", "Add captions", "Make the captions slower", "Move the captions to the first clip", "The captions cover the face, move them to the top", "Remove the captions",
		"Make the captions less yellow", "Don't put the captions at the top", "Make the captions bigger but not yellow", "Haz los subtítulos más grandes que el título", "把字幕放到第一个片段", "字幕を最後のクリップに移動して",
	]) {
		assert.equal(captionsToLook(message), null, message);
	}
	// That nobody can read them is a wish too.
	for (const message of ["I can't read the captions", "The captions are hard to read", "No se leen los subtítulos", "Les sous-titres sont illisibles", "字幕が読みにくい", "字幕看不清"]) assert.deepEqual(captionsToLook(message), { scale: 1.5 }, message);
	assert.deepEqual(captionsToLook("The captions are hard to read, make them yellow"), { color: "#ffff00" });
});

test("captions are taken off only where nothing else is said", () => {
	for (const message of [
		"Remove the captions", "Delete all the captions", "Get rid of the captions", "Get rid of the subtitles please", "Take the captions off", "Take off the captions", "I don't want captions anymore", "I don't want any captions",
		"No captions please", "No more captions", "I don't like the captions, remove them", "Turn off the captions", "Remove the captions from the last clip", "Delete the captions on the first clip", "Quita los subtítulos",
		"Elimina todos los subtítulos", "Sin subtítulos", "Enlève les sous-titres", "Supprime tous les sous-titres", "Je ne veux pas de sous-titres", "Togli i sottotitoli", "Rimuovi tutti i sottotitoli", "Tire as legendas",
		"Remova todas as legendas", "कैप्शन हटाओ", "सारे कैप्शन हटा दो", "字幕を消して", "字幕を全部削除して", "去掉字幕", "把所有字幕都删掉", "删除字幕", "Turn the captions off", "不要字幕",
	]) {
		assert.equal(captionsGo(message), true, message);
	}
	for (const message of [
		"The captions have to go", "Add captions", "Don't remove the captions", "Remove the title but keep the captions", "Remove the captions and mute the music", "Remove the background of the captions", "Can I remove the captions?",
		"Remove the word \"um\" from the captions", "Remove the captions' background", "No, keep the captions", "Keep the captions", "Remove the typo in the captions", "Make the captions smaller", "Move the captions down",
		"Put the captions away from the face", "字幕を消さないで", "不要删除字幕", "字幕不要动", "No quites los subtítulos", "N'enlève pas les sous-titres", "Non togliere i sottotitoli", "Não tire as legendas", "कैप्शन मत हटाओ", "Move the captions away",
		"Turn the captions around", "别把字幕删掉",
		"Delete the last clip and its captions", "Delete the captions and the last clip", "最後のクリップと字幕を消して",
	]) {
		assert.equal(captionsGo(message), false, message);
	}
});

test("a box or a colour given to the captions that are there writes no new ones", () => {
	const black = { backgroundColor: "#000000" };
	for (const message of [
		"Give the captions a black background", "give captions a black box", "Add a black background to the captions", "Add a black box behind the captions", "Add black background to captions",
		"Dale un fondo negro a los subtítulos", "Añade un fondo negro a los subtítulos", "Agrega un recuadro negro detrás de los subtítulos", "Ajoute un fond noir aux sous-titres", "Ajoute un fond noir derrière les sous-titres",
		"Aggiungi uno sfondo nero ai sottotitoli", "Aggiungi un riquadro nero dietro i sottotitoli", "Adicione um fundo preto às legendas", "Adicione um fundo preto atrás das legendas", "कैप्शन में काला बैकग्राउंड जोड़ो", "कैप्शन के पीछे काला बैकग्राउंड लगाओ",
		"字幕に黒い背景をつけて", "字幕の後ろに黒い背景を追加して", "字幕加个黑色背景", "给字幕加上黑色背景", "在字幕后面加黑色背景",
	]) {
		assert.equal(captionsMadeSo(message), null, message);
		assert.deepEqual(captionsToLook(message), black, message);
		assert.ok(changesTheCaptions(message, 18) && !wantsCaptions(message, 18), message);
	}
	assert.deepEqual(captionsToLook("Give the subtitles a yellow color"), { color: "#ffff00" });
	assert.deepEqual(captionsToLook("Give the captions a bigger size"), { scale: 1.5 });
	// Which box, the model says. It picked the tool that writes captions.
	assert.ok(forTheCaptions("editor_captions_from_audio", "Add a dark background to the subtitles"));
	for (const message of [
		"Add captions with a black background", "Add subtitles on a black background", "Add captions to the video with a black background", "Give it captions with a black background", "Añade subtítulos con fondo negro", "Ajoute des sous-titres sur fond noir",
		"Aggiungi sottotitoli con sfondo nero", "काले बैकग्राउंड वाले कैप्शन जोड़ो", "黒い背景の字幕をつけて", "加上黑色背景的字幕",
	]) {
		assert.deepEqual(captionsMadeSo(message), black, message);
		assert.ok(wantsCaptions(message, 18) && !changesTheCaptions(message, 18), message);
	}
	for (const message of ["Give me captions in yellow", "Give the video yellow captions", "Add the captions in yellow"]) assert.deepEqual(captionsMadeSo(message), { color: "#ffff00" }, message);
});

test("new captions can be told how to look, and for when", () => {
	assert.deepEqual(captionsMadeSo("Add captions in yellow"), { color: "#ffff00" });
	assert.deepEqual(captionsMadeSo("Add captions at the top of the screen"), { position: "top" });
	assert.deepEqual(captionsMadeSo("Add captions without a background"), { backgroundColor: null });
	for (const message of ["Añade subtítulos en amarillo", "Ajoute des sous-titres en jaune", "Adicione legendas em amarelo", "黄色い字幕を付けて", "加上黄色字幕", "पीले कैप्शन जोड़ो"]) assert.deepEqual(captionsMadeSo(message), { color: "#ffff00" }, message);
	for (const message of ["Add captions", "Add captions that say yellow", "Make the captions yellow", "Move the captions to the top", "Remove the captions at the top", "Add a title in yellow above the captions"]) assert.equal(captionsMadeSo(message), null, message);
	const made = (message: string) => ((told) => (Array.isArray(told) ? told.map(({ tool, args }) => [tool.replace("editor_", ""), JSON.stringify(args)].join(" ")) : told))(newCaptions(message, 18));
	assert.deepEqual(made("Add captions"), ["captions_from_audio {}"]);
	assert.deepEqual(made("Add captions in yellow"), ["captions_from_audio {}", 'captions_io {"op":"updateGroup","color":"#ffff00"}']);
	assert.deepEqual(made("Add captions for the first 5 seconds"), ['captions_from_audio {"start":0,"end":5}']);
	assert.equal(made("Add captions for 5 seconds"), "when", "from when on is asked, and the whole video is not captioned");
});

test("which captions: all of them, those of a clip, of a time, or the ones that are counted", () => {
	assert.deepEqual(steps("Remove the captions"), ["clear"]);
	assert.deepEqual(steps("Make the captions yellow and bigger"), ["all scale 1.5 color #ffff00"]);
	assert.deepEqual(steps("Remove the captions from the last clip", ["video-3"]), ["remove three", "remove four"].slice(1));
	assert.deepEqual(steps("Make the captions bigger on the second clip", ["video-2"]), ["two scale 1.5", "three scale 1.5"]);
	assert.deepEqual(steps("Hide the captions in the first 5 seconds"), ["remove one"]);
	assert.deepEqual(steps("Make the captions red after 9 seconds"), ["three color #ff0000", "four color #ff0000"]);
	assert.deepEqual(steps("Remove the caption at 5 seconds"), ["remove two"]);
	assert.deepEqual(steps("5秒の字幕を消して"), ["remove two"]);
	for (const message of ["Delete the first caption", "Borra el primer subtítulo", "最初の字幕を消して", "删掉第一个字幕", "पहला कैप्शन हटाओ"]) assert.deepEqual(steps(message), ["remove one"], message);
	assert.deepEqual(steps("Delete the last two captions"), ["remove three", "remove four"]);
	assert.deepEqual(steps("Make the second caption red"), ["two color #ff0000"]);
	assert.deepEqual(steps("Delete this caption", null, { playhead: 10 }), ["remove three"]);
	assert.deepEqual(steps("Make this caption red", null, { playhead: 10, selected: ["one"] }), ["one color #ff0000"]);
	// A time that is not understood is asked for, and the change is not made for all of them.
	assert.equal(steps("Make the captions red for 5 seconds"), "when");
	assert.equal(captionSteps("Remove the captions", 18, VIDEO, null), "none");
	assert.equal(steps("Fix the spelling in the captions"), null);
});

test("which clip has the captions that are meant", () => {
	const clips = (message: string, latest: string[] = [], screen = {}) => captionedClips(message, ROWS, latest, screen);
	assert.equal(clips("Remove the captions"), null);
	assert.equal(clips("Make the captions on the clips bigger"), null, "all of them");
	assert.deepEqual(clips("Remove the captions of this clip", [], { selected: ["video-2"] }), ["video-2"]);
	assert.deepEqual(clips("Remove the captions of this clip", [], { playhead: 13 }), ["video-3"]);
	// "Mute the last clip and remove its captions" took all of them off.
	assert.deepEqual(clips("remove its captions", ["video-3"]), ["video-3"]);
	assert.deepEqual(clips("Remove the captions of the seventh clip"), [], "none can be told, and all of them are not meant");
});

test("an order behind one for the captions is for them too", () => {
	assert.equal(stillTheCaptions("move them to the top", "Make the captions bigger", true), "move the captions to the top");
	assert.equal(stillTheCaptions("Now make them yellow", "Add captions", false), "Now make the captions yellow");
	assert.equal(stillTheCaptions("even bigger", "Make the captions bigger", false), "captions even bigger");
	assert.equal(stillTheCaptions("Make the caption bigger", undefined, false, true), "Make the captions bigger", "where there are some");
	for (const [message, before] of [["Make them yellow", "Make the title bigger"], ["Delete it", "Make the captions yellow"], ["Make the title red", "Add captions"], ["make it vertical", "Add captions"], ["Make the caption bigger", undefined]] as const) {
		assert.equal(stillTheCaptions(message, before, message === "make it vertical"), message, message);
	}
	assert.deepEqual(ordersIn("Add captions and make them yellow"), ["Add captions", "make them yellow"]);
	assert.deepEqual(ordersIn("Add a title and make it yellow"), [], "a new title is made as it is wanted");
});

test("a tool for titles or clips is not used for the captions, and theirs not where they are only mentioned", () => {
	for (const [tool, message] of [["editor_set_text", "Make the captions bold"], ["editor_set_props", "Move the captions up a bit"], ["editor_add_captions", "Make the captions light blue"], ["editor_animate_text", "Make the captions pop"], ["editor_edit_clip", "Move the captions higher"]]) {
		assert.equal(forTheCaptions(tool, message), true, message);
	}
	for (const [tool, message] of [
		["editor_set_motion", "Zoom in on the first clip but leave the captions"], ["editor_set_props", "Make the clips smaller so there is room for the captions"], ["editor_set_effects", "Make the video black and white but not the captions"],
		["editor_set_props", "Move the logo above the captions"], ["editor_set_text", "Make the title the same color as the captions"], ["editor_edit_clip", "Delete the last clip and its captions"], ["editor_captions_from_audio", "Add captions in yellow"],
	]) {
		assert.equal(forTheCaptions(tool, message), false, message);
	}
	assert.equal(toolByWords("Make the captions bigger", 18, ROWS), "editor_captions_io");
	assert.equal(toolByWords("Add captions in yellow", 18, ROWS), "editor_captions_from_audio");
	assert.equal(toolByWords("Make the title bigger", 18, ROWS), null);
	assert.equal(stepByWords("editor_captions_io", "Fix the captions", 18, ROWS), null);
	// Their name is read as "the sound" where a time is looked for: a message about the sound came back as one about them.
	for (const message of ["sound only for the first 5 seconds", "no sound after the first 5 seconds", "in the first 5 seconds turn the sound off", "no captions and no sound after the first 5 seconds"]) {
		assert.equal(changesTheCaptions(message, 18) || wantsCaptions(message, 18), false, message);
	}
	// The tool for clips knows no caption: "delete captions-2" was refused.
	const taken = onCaptions({ tool: "editor_edit_clip", args: { op: "delete", clipIds: ["text-1", "two"] } }, ROWS).map(({ tool, args }) => [tool, args]);
	assert.deepEqual(taken, [["editor_edit_clip", { op: "delete", clipIds: ["text-1"] }], ["editor_captions_io", { op: "remove", subtitleId: "two" }]]);
	// A model that wrote "clear" for some of them.
	for (const message of ["Remove the captions with the typo", "Remove the captions about bread", "Remove the captions at the start of the last clip"]) assert.equal(maybeNotAll(message, { args: { op: "clear" } }), true, message);
	for (const message of ["Remove the captions", "I hate these captions, they have to go"]) assert.equal(maybeNotAll(message, { args: { op: "clear" } }), false, message);
});
