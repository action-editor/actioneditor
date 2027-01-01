/**
 * What the Director needs to work on a signed-in person's open video with a
 * model in their browser: which messages are about that video, what a step may
 * go on with, what a cut-off answer still holds, and the app's own help for a
 * question about how something is done.
 *
 * Run: pnpm exec tsx test/director-open-video.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { decoderSafeSchema, toolAllowListNow, withoutTheOrder, withoutToolTalk } from "../lib/ai-director/agent-loop";
import { schemaTextFor } from "../lib/ai-director/catalog-format";
import { looksNotAskedFor, oneFont } from "../lib/ai-director/asked-looks";
import { clipsByPlace, heldToTheOthers, namedAtAll, notNamed, speaksOfTheOthers, whatGoes, worksOn } from "../lib/ai-director/clip-places";
import { coloursNamed } from "../lib/ai-director/colour-words";
import { asAnOrder } from "../lib/ai-director/complaints";
import { detectFindRequest } from "../lib/ai-director/look";
import { asksForSeveral, type ClipAsItIs, namesClips, ofAnotherKind, onlyAnswer, onlyOn, onTheseClips, plainForm, stepByWords, type TimelineClip, toolByWords, wholeVideo } from "../lib/ai-director/plain-steps";
import { ordersIn } from "../lib/ai-director/orders";
import { type OnScreen, pointedAt, saysHere } from "../lib/ai-director/pointed-at";
import { asAsked, asksHowItIs, asksWhatATitleHas, type ClipDetail, howItIs, howLongEach, presentValues, seenBetween, titlesOverClips, volumeAsMeant } from "../lib/ai-director/present-values";
import { askedAbout, stretchesIn, whenIn } from "../lib/ai-director/stretch-of-time";
import { besideATitle, inLetters, otherLetters, placedBeside, seenInTheVideo, withoutAllLetters, withoutOldWords } from "../lib/ai-director/title-words";
import { aboutTheOpenVideo, askedPolitely, ASKED_FOR_ALONE, inOwnWords, forbids, laterTools, intentByWords, mayTryAgain, OPEN_VIDEO_TOOLS } from "../lib/ai-director/open-video";
import { isAllOfIt } from "../lib/ai-director/all-of-it";
import { asksForOneChange, asksForOneThing, idsInWords, offeredFor, openVideoDesk, shortIds, TOOL_IN_WORDS, withoutShortIds } from "../lib/ai-director/open-video-questions";
import { asksAboutTheApp, asksHow } from "../lib/ai-director/phrasing";
import { readPlaces } from "../lib/ai-director/place-words";
import { queueNow } from "../lib/ai-director/queue-now";
import { finishedFields } from "../lib/ai-director/structured";
import { namesAnotherSpeed } from "../lib/ai-director/told-speed";
import { rankItems, type SearchableItem } from "../packages/actioneditor-editor/tour/SearchableRegistry";

const page = globalThis as { __mediaEditorHostSave?: unknown };
const openTheEditor = () => {
	(globalThis as { window?: unknown }).window = globalThis;
	page.__mediaEditorHostSave = () => {};
};
afterEach(() => {
	delete page.__mediaEditorHostSave;
	delete (globalThis as { window?: unknown }).window;
});

test("an edit of the open video, or a question about it, waits for no pipeline", () => {
	const edits = ["Make the title red", "Add a title that says Grand opening", "Make the video faster", "How long is my video?", "How do I add captions?", "Haz el título rojo"];
	for (const message of edits) assert.equal(aboutTheOpenVideo(message), false, `${message}: no video is open`);
	openTheEditor();
	for (const message of edits) assert.equal(aboutTheOpenVideo(message), true, message);
	const onAClip = [
		"Split the second clip at 9 seconds", "Make the first clip play twice as fast", "Add a crossfade between the first and the second clip", "Mute the first clip", "Rotate the second clip by 90 degrees", "Make every clip black and white", "The last clip should start at 14 seconds",
		"Delete the clip", "Make all the clips quieter", "Remove the background from the first clip", "Delete the first and the third video clip", "Make the clips black and white",
		"Sube el volumen del primer clip", "Corta el segundo clip en dos", "Coupe le deuxième clip en deux", "Accorcia l'ultimo clip a 3 secondi", "Silencie o primeiro clipe", "Make clip 2 slower",
	];
	for (const message of onAClip) assert.equal(aboutTheOpenVideo(message), true, message);
	const ofARecording = ["Make 5 clips from this video", "Find the best clips", "Make the clips", "Clip the best moments of the first video", "Create clips about our prices", "Turn the clips I liked into videos", "Make some clips"];
	for (const message of [...ofARecording, "Make a slideshow about our prices", "Make a video about my bakery", "Schedule this for tomorrow on TikTok", "Create a new pipeline", "Cut the best moments out of my podcast"]) {
		assert.equal(aboutTheOpenVideo(message), false, message);
	}
});

test("a plain order is an edit by its words and a plain question a question, in every language of the app; a post and a new video are neither", () => {
	const orders = [
		'Put a title that says "Look here" over the second clip', "Make the video square", "Undo that", "Duplicate the title", "Draw a red circle in the middle", "Export the video", "Please use a handwritten font for the title", 'Write "Free shipping" at the bottom', 'Put a text that says "Email me" in the middle',
		"Haz el título rojo", 'Pon un título que diga "¿Listo?"', "Por favor, quita el fondo", "Sube el volumen",
		"Ajoute un titre qui dit Bonjour", "Rends le titre plus grand", "Mets le titre en haut",
		"Sposta il titolo a 5 secondi", "Coloque uma música calma", "Apague o título",
		"दूसरी क्लिप को तेज़ करो", "शीर्षक हटाओ", "एक शीर्षक जोड़ें", "शीर्षक को लाल कर दो",
		"タイトルを削除して", "タイトルを赤くしてください", "最初のクリップを白黒にして", "添加一个标题：开业大吉", "把标题改成红色", "请删除标题",
		"Close the gap", "Ferme le trou", "隙間を詰めて",
		// Behind "can you fix that" it was taken for a question, and got a help text (Qwen3 4B, 2026-12-31).
		"The captions are hard to read", "I can't read the captions", "Les sous-titres sont illisibles", "字幕が読みにくい", "字幕看不清",
	];
	const questions = [
		"¿Cuánto dura mi video?", "¿Qué dice el título?", "¿De qué color es el título?", "Quelle est la couleur du titre ?", "Combien de temps dure la vidéo ?", "Quanto dura il video?", "Qual é a cor do título?", "Che colore ha il titolo?",
		"मेरा वीडियो कितना लंबा है?", "タイトルは何色ですか？", "ビデオの長さは？", "我的视频有多长？", "标题是什么颜色",
	];
	const others = [
		"Why are the captions hard to read?", "Are the captions too small?", "The captions are fine",
		"¿Puedes poner el título en rojo?", "Peux-tu supprimer le premier titre ?", "¿Por qué es tan pequeño? Hazlo más grande", "タイトルを赤くできますか？", "字幕の付け方を説明して", "能把标题改成红色吗？", "给我看看标题", "Gracias", "谢谢",
		"Crea un video sobre perros", "Crée une vidéo sur les chiens", "Monte une vidéo de mes vacances", "動画を作って", "做一个关于狗的视频", "वीडियो बनाओ",
		"Corta los mejores momentos de la entrevista", "Corta clips de la entrevista", "Sube el video a Instagram", "この動画を投稿して", "把视频发布出去",
		"Write me a script about dogs", "Use what?", "Save my API key", "Set up my Instagram", "Change my plan", "Create a new pipeline", "Make a video about my bakery", "Changement de plan",
	];
	for (const message of [...orders, ...questions]) assert.equal(intentByWords(message), null, `${message}: no video is open`);
	openTheEditor();
	for (const message of orders) assert.equal(intentByWords(message), "edit", message);
	for (const message of questions) assert.equal(intentByWords(message), "question", message);
	for (const message of others) assert.equal(intentByWords(message), null, message);
});

test("a later step only changes the open video: no post, no approval, no paid picture", () => {
	const offered = ["editor_open", "editor_set_text", "editor_add_text", "queue_approve", "queue_schedule", "publish", "generate_run", "editor_generate_image", "editor_export_video", ...OPEN_VIDEO_TOOLS];
	const later = laterTools(offered, "Make the title red and add a fade");
	assert.ok(later.includes("editor_set_text") && later.includes("editor_add_text") && later.includes("translate"));
	for (const tool of ["editor_open", "queue_approve", "queue_schedule", "publish", "generate_run", "editor_generate_image", "editor_export_video"]) assert.ok(!later.includes(tool), tool);
	assert.ok(laterTools(offered, "Make the title red and export it").includes("editor_export_video"));
	// The model may name these as what is left. They are told to the person, not run.
	for (const tool of ASKED_FOR_ALONE) {
		assert.ok(toolAllowListNow().includes(tool), tool);
		assert.deepEqual(laterTools([tool], "Make the title red and post it"), [], tool);
	}
});

test("what a message wants none of is not offered, and 'no captions' is offered what takes them off", () => {
	assert.ok(forbids("editor_export_video", "Make the title bigger, don't export it yet") && !forbids("editor_export_video", "Make the title red and export it"));
	const captions = "editor_captions_io";
	for (const request of ["No captions please", "no captions after the first 5 seconds", "Sin subtítulos por favor", "Pas de sous-titres sur le dernier clip", "Senza sottotitoli", "Sem legendas no último clipe", "मुझे कैप्शन नहीं चाहिए", "字幕はいらない", "最后一个片段不要字幕"]) {
		assert.equal(forbids(captions, request), false, request);
		assert.deepEqual(laterTools([captions, "editor_captions_from_audio"], request), [captions], request);
	}
	for (const request of ["Don't touch the captions, make the title red", "Make the title bigger, don't remove the captions", "No toques los subtítulos", "Ne supprime pas les sous-titres", "कैप्शन मत हटाओ", "字幕は消さないで", "不要删除字幕"]) {
		assert.ok(forbids(captions, request) && !laterTools([captions], request).length, request);
	}
});

test("only a quick change is tried again, and never a deletion", () => {
	assert.ok(mayTryAgain("editor_set_text", { clipId: "a" }) && mayTryAgain("editor_edit_clip", { op: "split" }));
	for (const [tool, args] of [["editor_edit_clip", { op: "delete" }], ["editor_edit_clip", { op: "rippleDelete" }], ["editor_add_voiceover", {}], ["editor_captions_from_audio", {}], ["translate", {}], ["queue_approve", {}], ["editor_open", {}]] as const) {
		assert.ok(!mayTryAgain(tool, args), tool);
	}
});

test("the notes for a slideshow stay out of an edit, and the brand comes back when it is asked for", () => {
	const request = "Make the title bigger";
	const notes = "FILES: none.\n\nBRAND on this pipeline. Use it on the slides.\nColors: primary #16a34a";
	assert.equal(inOwnWords({ request, message: `${request}\n\n${notes}` }), request);
	const files = inOwnWords({ request, message: `${request}\n\n${notes}`, files: [{ fileId: "f1", provider: "Local", name: "cat.mp4" }] });
	assert.match(files, /^Make the title bigger\n\n[\s\S]*cat\.mp4/);
	assert.match(inOwnWords({ request: "Use our brand colour", message: `Use our brand colour\n\n${notes}` }), /#16a34a/);
});

test("an answer that was cut off keeps the fields it finished", () => {
	assert.deepEqual(finishedFields('{"text":"Sale, now","startSeconds":2,"animation":"slide-in-up-1s-ease-out-0-0-0-1-1'), { text: "Sale, now", startSeconds: 2 });
	assert.deepEqual(finishedFields('```json\n{"text":"a \\"b, c\\"","style":{"color":"#ff0000","size":4},"x":{"y":1'), { text: 'a "b, c"', style: { color: "#ff0000", size: 4 } });
	// Whole, not one field finished, or no object at all: nothing to keep.
	assert.equal(finishedFields('{"text":"done"}'), null);
	assert.equal(finishedFields('{"animation":"slide-in-'), null);
	assert.equal(finishedFields("I cannot do that"), null);
});

test("a field that takes a listed name or a plugin's id is held to the list, and to an id the person wrote", () => {
	const schema = { type: "object", properties: { animation: { type: "string", anyOf: [{ enum: ["none", "fade"] }, { pattern: "^[a-z0-9-]*/[a-z0-9-]*$", maxLength: 80 }], description: "Entrance" } } };
	const names = (request?: string) => (decoderSafeSchema(schema, request) as { properties: { animation: Record<string, unknown> } }).properties.animation;
	assert.deepEqual(names(), { type: "string", enum: ["none", "fade"], description: "Entrance" });
	assert.deepEqual(names("Animate the title with acme/sparkle please").enum, ["none", "fade", "acme/sparkle"]);
	assert.deepEqual(names("See https://acme.com/a/b").enum, ["none", "fade"]);
	// Two shapes a field may have are left as they are.
	const either = { type: "object", properties: { at: { anyOf: [{ type: "number" }, { type: "string" }] } } };
	assert.deepEqual(decoderSafeSchema(either), either);
});

const item = (id: string, label: string, description: string, type: SearchableItem["type"] = "tour-step"): SearchableItem => ({ type, id, label, description, keywords: [], category: "", tourId: id.split(":")[0], stepIndex: 0 });

test("the help lines a question gets go by its rarer words", () => {
	const items = [
		item("editor:files", "Add your videos", "Add files puts videos from this computer into the pipeline."),
		item("tracks:add", "Add a track", "A track is a lane: video, audio or text. Add as many as you like."),
		item("captions:0", "Captions", "Add a Captions track, then generate from audio."),
		item("clips:0", "Add a clip", "The lane + adds a video clip."),
		item("shared:0", "Shared folders", "Videos your team added."),
		item("split", "Split", "Split clip at playhead", "feature"),
	];
	const first = (question: string) => rankItems(question, items)[0]?.item.id;
	assert.equal(first("How do I add captions to my video?"), "captions:0");
	assert.equal(first("How do I split a clip in two?"), "split");
	// "red" is not in "Shared", "caption" is in "Captions".
	assert.equal(first("make it red"), undefined);
	assert.equal(first("caption"), "captions:0");
});

test("a question about the app is told from one about the video", () => {
	for (const text of ["Where do I approve a video?", "How do I add captions?"]) assert.equal(asksHow(text), true, text);
	for (const text of ["¿Cómo añado subtítulos?", "Hola, ¿cómo exporto el video?", "Comment ajouter des sous-titres ?", "Come aggiungo i sottotitoli?", "Como adiciono legendas?", "मैं कैप्शन कैसे जोड़ूँ?", "字幕はどうやって追加しますか？", "怎么添加字幕？", "如何添加字幕"]) assert.equal(asksHow(text), true, text);
	for (const text of ["Como título pon Hola", "Come up with a title", "Comment on the video", "这个标题怎么样？", "为什么视频怎么没有声音", 'Pon un título que diga "¿Cómo hacer pan?"', "标题如何？", "Haz el título rojo"]) assert.equal(asksHow(text), false, text);
	for (const text of ["Where is the export button?", "What is a merge field?", "What does the Speed section do?"]) assert.equal(asksAboutTheApp(text), true, text);
	for (const text of ["How long is my video?", "Which colour is the title?", "How many clips are there?"]) assert.equal(asksHow(text) || asksAboutTheApp(text), false, text);
});

test("every tool offered for an open video says what it is for", () => {
	openTheEditor();
	const offered = toolAllowListNow();
	assert.ok(offered.length > 50 && !offered.includes("editor_state"));
	assert.deepEqual(offered.filter((name) => !TOOL_IN_WORDS[name]), []);
	const desk = openVideoDesk(offered, "PLUGIN TOOLS: …\n");
	assert.match(desk, /^TOOLS:\n- editor_/);
	assert.match(desk, /\nPLUGIN TOOLS: …\n\n$/);
	assert.match(openVideoDesk(["acme_sparkle"]), /- acme_sparkle\n/);
});

test("what is left is not asked after a message that wants one thing", () => {
	const one = ["Make the title red", "Make the first clip black and white", "Pon el primer clip en blanco y negro", "Add a crossfade between the first and the second clip", "Añade un fundido entre el primer y el segundo clip", 'Add a text that says "Buy and save, now"', "Split the second clip at 9 seconds", "Make the video square", "Haz el título rojo", "Supprime le titre", "Accorcia l'ultimo clip a 3 secondi", "Deixe o título vermelho", "タイトルを赤くしてください", "2番目のクリップを9秒で分割して", "把标题改成红色", "शीर्षक को लाल करो", "Rends le premier clip plus sombre", "Rends le titre plus grand", "Use a different font for the title, like Playfair Display", "The colors of the last clip are too dull"];
	const more = ["Delete the title plus the last clip", "Make it a warm color, like orange, and move it up", "Delete the second clip and make the title red", "Add a fade between the first and the second clip and make the title red", "Make the titles red", "Delete every clip except the first", "Make the title red. Move it up", "Haz el título rojo y borra el segundo clip", "Supprime le titre et mets la vidéo au carré", "Cancella il titolo e aggiungi musica", "Apague o título e adicione música", "タイトルを赤くして動画を正方形にして", "删除第一个和第三个片段", "शीर्षक को लाल करो और दूसरी क्लिप हटाओ", "Mach den Titel rot und lösche den zweiten Clip"];
	for (const message of one) assert.equal(asksForOneThing(message), true, message);
	for (const message of more) assert.equal(asksForOneThing(message), false, message);
});

test("the steps of an order are all of it when they are on every clip it is for", () => {
	const video = (id: string, start: number) => ({ id, start, duration: 6 });
	const state = { tracks: [{ id: "track-2", type: "video", clips: [video("video-1", 0), video("video-2", 6), video("video-3", 12)] }], textClips: [{ id: "text-1", start: 0, duration: 4 }, { id: "text-2", start: 12, duration: 4 }] };
	const words = [...state.tracks[0].clips.map((clip) => ({ ...clip, kind: "media" })), ...state.textClips.map((clip) => ({ ...clip, kind: "text" }))];
	const all = (order: string, ...steps: Array<{ tool?: string; args: Record<string, unknown> }>) =>
		isAllOfIt(order, steps.map(({ tool = "editor_set_effects", args }) => ({ tool, args })), { words, rest: clipsByPlace(order, state).rest, goes: (one) => whatGoes(one, state, "text-1"), worksOn: (one) => worksOn(one, state) });
	const on = (...clipIds: string[]) => clipIds.map((clipId) => ({ args: { clipId } }));
	for (const [order, ...clips] of [
		["Swap the last two clips", "video-2", "video-3"],
		["Flip the order of the first two clips", "video-1", "video-2"],
		["Make the first and the third clip brighter", "video-1", "video-3"],
		["Swap the second and the last clip", "video-2", "video-3"],
		["Rends le premier et le dernier clip plus sombres", "video-1", "video-3"],
		["把第一个和第三个片段变亮", "video-1", "video-3"],
		["Make every clip black and white", "video-1", "video-2", "video-3"],
		["Mute all clips except the last", "video-1", "video-2"],
		["Swap the two titles", "text-1", "text-2"],
	]) {
		assert.equal(all(order, ...on(...clips)), true, order);
		assert.equal(all(order, ...on(clips[0])), false, `${order}: one of them alone`);
	}
	// "All the filters" are of the clip that is named.
	for (const order of ["Remove all the filters from the last clip", "Clear all the filters of the last clip", "Quita todos los filtros del último clip"]) assert.deepEqual([all(order, ...on("video-3")), all(order, ...on("video-1"))], [true, false], order);
	for (const [message, ...ids] of [["I can barely see anything in the last clip, it is so dark", "video-3"], ["Everything is blurry in the first clip", "video-1"], ["No se ve nada en el último clip", "video-3"], ["On ne voit rien dans le dernier clip", "video-3"]]) assert.deepEqual(namedAtAll(message, state), ids, message);
	for (const message of ["Make all the clips like the last clip", "Todo el video es más oscuro que el último clip", "Make the others like the last clip"]) assert.equal(namedAtAll(message, state), null, message);
	// A cut has two clips.
	const cut = (clipId: string, nextClipId: string) => ({ tool: "editor_set_transition", args: { clipId, nextClipId } });
	assert.deepEqual([all("Add a fade between all the clips", cut("video-1", "video-2"), cut("video-2", "video-3")), all("Add a fade between all the clips", cut("video-1", "video-2"))], [true, false]);
	// What is to be written is no part of the order.
	const text = (words: string) => ({ tool: "editor_add_text", args: { text: words } });
	for (const [order, written] of [["Add a title at the end: Thanks for watching", "Thanks for watching"], ["Add the words Buy now and save big at 8 seconds", "Buy now and save big"], ["Put the words free shipping under the title", "Free shipping"]]) assert.equal(all(order, text(written)), true, order);
	assert.equal(all("Add the words Buy now and save big", text("Buy now")), false, "half of it");
	assert.equal(all("Add a title: Hello, and make it red", text("Hello")), false);
	for (const order of ["Make both titles yellow and bold", "Fade the first clip in and the last clip out", "Make the first clip brighter and the last clip darker"]) assert.equal(all(order, ...on("video-1", "video-3", "text-1", "text-2")), false, order);
	// All that is to go, and nothing else was done.
	assert.deepEqual([all("Supprime le dernier clip et le titre", { args: { op: "delete", clipIds: ["video-3", "text-1"] } }), all("Supprime le dernier clip et le titre", { args: { op: "delete", clipIds: ["video-3"] } })], [true, false]);
	const on1 = (message: string) => worksOn(message, state);
	for (const [message, ...ids] of [["Lower the sound of the last clip", "video-3"], ["Aumente o volume do último clipe", "video-3"], ["Make the title of the first clip red", "text-1"], ["Make the last clip as loud as the first", "video-3"], ["Move the first clip after the last one", "video-1"], ["Make clip 2 brighter", "video-2"]]) assert.deepEqual(on1(message), ids, message);
	for (const message of ["Put the logo over the last clip", "Move the ninth clip", "Delete the clip after the first one", "Mute all clips except the last", "Add a fade between the first and the second clip", "Make the title Clip 2", "Put clip 2 on the title", "Make the title red"]) assert.equal(on1(message), null, message);
});

test("a step can be on no other clip than the ones its order names", () => {
	const clips: TimelineClip[] = [{ id: "video-1", kind: "media", start: 0, duration: 6 }, { id: "video-2", kind: "media", start: 6, duration: 6 }, { id: "video-3", kind: "media", start: 12, duration: 6 }];
	const schema = (tool: string, message: string, ids: string[] | null) => onlyOn(plainForm(tool, message, clips, 18)?.schema ?? {}, ids) as { properties: Record<string, { items: { enum: string[] }; maxItems: number }>; anyOf: Array<{ properties: Record<string, { enum?: string[]; const?: string }> }> };
	const louder = schema("editor_set_audio", "Aumente o volume do último clipe", ["video-3"]).properties;
	assert.deepEqual([louder.clips.items.enum, louder.clips.maxItems, Object.keys(louder)], [["video-3"], 1, ["clips", "percent"]]);
	const two = schema("editor_set_effects", "Pon el primer y el tercer clip en blanco y negro", ["video-1", "video-3"]).properties.clips;
	assert.deepEqual([two.items.enum, two.maxItems], [["video-1", "video-3"], 2]);
	const swap = schema("editor_edit_clip", "Split the last clip in two", ["video-3"]).anyOf.find(({ properties }) => properties.op.const === "swap");
	assert.deepEqual([swap?.properties.clip.enum, swap?.properties.with.enum], [["video-3"], ["video-1", "video-2", "video-3"]], "where it goes is any of them");
	// "The title covers the captions, move it up": a caption is no clip, and can only be deleted like one.
	const withCaptions: TimelineClip[] = [...clips, { id: "text-1", kind: "text", text: "Sale", start: 0, duration: 4 }, { id: "caption-1", kind: "caption", text: "We bake", start: 0, duration: 4 }];
	assert.deepEqual((plainForm("editor_set_props", "Move the title up", withCaptions, 18)?.schema as never as { properties: { clips: { items: unknown } } }).properties.clips.items, { type: "string", enum: ["video-1", "video-2", "video-3", "text-1"] });
	assert.match(JSON.stringify(plainForm("editor_edit_clip", "Delete what is said there", withCaptions, 18)?.schema), /caption-1/);
	// A title is none of the clips a tool is for: then any of those, as before.
	assert.deepEqual(schema("editor_set_audio", "Mute the title", ["text-1"]).properties.clips.items.enum, ["video-1", "video-2", "video-3"]);
	const known = (tool: string, message: string, ids: string[] | null) => onlyAnswer(schema(tool, message, ids), ids);
	assert.deepEqual(
		[known("editor_set_audio", "Mute the last clip", ["video-3"]), known("editor_edit_clip", "Move the last clip to the start", ["video-3"]), known("editor_set_audio", "Mute the first and the last clip", ["video-1", "video-3"]), known("editor_set_audio", "Mute the clip", null), known("editor_set_audio", "Mute the title", ["text-1"]), known("editor_set_audio", "Make the last clip louder", ["video-3"])],
		[{ clips: ["video-3"] }, { clip: "video-3" }, { clips: ["video-1", "video-3"] }, null, null, null],
	);
});

test("a whole track is changed only when the words can mean one", () => {
	const tools = ["editor_edit_clip", "editor_edit_track"];
	for (const message of ["Delete the first and the third clip", "Move the title to 5 seconds", 'Add a title that says "Track record"', "Borra el título", "Supprime le premier clip", "タイトルを削除して", "删除标题", "शीर्षक हटाओ"]) assert.deepEqual(offeredFor(message, tools), ["editor_edit_clip"], message);
	for (const message of ["Delete the text track", "Hide the captions", "Bring the title in front of the video", "Borra la pista de texto", "Muestra los subtítulos", "Masque les sous-titres", "トラックを削除して", "字幕を隠して", "删除文字轨道", "कैप्शन छिपाओ"]) assert.deepEqual(offeredFor(message, tools), tools, message);
});

test("a field's listed values are told where its words do not name them", () => {
	const text = schemaTextFor({
		name: "editor_set_project",
		description: "Project settings. More.",
		inputSchema: {
			properties: {
				op: { type: "string", enum: ["updateSettings", "setTiming"] },
				align: { type: "string", enum: ["left", "right"], description: "left or right" },
				look: { anyOf: [{ enum: ["none", "fade"] }, { pattern: "/" }], description: "Entrance" },
				size: { enum: Array.from({ length: 30 }, (_, i) => `s${i}`) },
				count: { type: "integer", enum: [1, 2] },
			},
			required: ["op"],
		},
	});
	assert.deepEqual(text.split("\n").slice(0, 4), ["editor_set_project: Project settings.", "op* (updateSettings|setTiming)", "align — left or right", "look (none|fade) — Entrance"]);
	assert.match(text, /size \(s0\|.*\|s19\|…\)\ncount$/);
});

test("a question about the review queue is answered from the queue", async () => {
	const asked: string[] = [];
	const answer = { status: 200, body: { result: { items: [
		{ status: "reviewing", clip_title: "Summer sale" },
		{ status: "scheduled", clip_title: "Opening day", scheduled_for: "2027-01-02T18:00:00Z" },
		{ status: "reviewing", clip_title: null },
	] } as { items: unknown[] } } };
	const { fetch } = globalThis;
	globalThis.fetch = (async (_url: string, init: { body: string }) => {
		asked.push(init.body);
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	}) as never;
	try {
		for (const message of ["How long is my video?", "Make the title red", 'Add a title that says "Join the queue"']) assert.equal(await queueNow(message, "p1"), "", message);
		assert.equal(asked.length, 0);
		const note = await queueNow("What is waiting in my review queue?", "p1");
		assert.deepEqual(JSON.parse(asked[0]), { tool: "queue_list", args: { limit: 50, pipelineId: "p1" } });
		assert.match(note, /^REVIEW QUEUE of the open pipeline, read just now:\n- 2 waiting for review: "Summer sale", "Untitled"\n- 1 scheduled: "Opening day" for .*2027/);
		for (const message of ["Which videos are waiting for approval?", "¿Qué hay en mi cola de revisión?", "Qu'y a-t-il dans la file de révision ?", "Cosa c'è nella coda di revisione?", "O que está na fila de revisão?", "रिव्यू कतार में क्या है?", "レビューキューには何がありますか？", "审核队列里有什么？"]) assert.match(await queueNow(message), /^REVIEW QUEUE, read/, message);
		answer.body.result.items = [];
		assert.match(await queueNow("What is in my queue?"), /no video is in it/);
		// Not read is not empty.
		answer.status = 500;
		assert.equal(await queueNow("What is in my queue?"), "REVIEW QUEUE: it could not be read just now.");
	} finally {
		globalThis.fetch = fetch;
	}
});

test("a model reads short ids and its answer gets the real ones back", () => {
	const [first, second, title] = ["clip-1766739871530-h7r4t2y9d", "clip-1766739874186-z1p6s8f3e", "text-1798667205981-4ctn55r19"];
	const tracks = [
		{ id: "track-1766739920101-a1b2c3d4e", type: "text", clips: [{ id: title, start: 0 }] },
		// Each picture from the library gets a track, the newest on top: numbered by time all the same.
		{ id: "track-1766739871512-f5g6h7i8j", type: "video", clips: [{ id: second, start: 6 }, { id: `${first}-audio`, start: 9 }] },
		{ id: "main", type: "video", clips: [{ id: first, start: 0 }] },
	];
	const ids = shortIds("Delete the title");
	ids.learn({ tracks, textClips: [{ id: title }] });
	const note = `Put it on the main track. ${JSON.stringify(tracks)}`;
	const read = ids.shorten(note);
	assert.match(read, /^Put it on the main track\. .*"id":"track-1","type":"text","clips":\[\{"id":"text-1"/);
	assert.deepEqual([...read.matchAll(/"(video-\d)"/g)].map((m) => m[1]), ["video-2", "video-3", "video-1"]);
	assert.equal(ids.restore(read), note);
	assert.equal(ids.restore('{"op":"delete","clipIds":["video-1","video-3"],"text":"video-1 and more"}'), JSON.stringify({ op: "delete", clipIds: [first, `${first}-audio`], text: "video-1 and more" }));
	// A clip a step made: a new number, and the others keep theirs.
	const added = "clip-1766739879902-b5n0j4k7g";
	ids.learn({ tracks: [{ id: "main", type: "video", clips: [{ id: added, start: 0 }, { id: first, start: 1 }] }] });
	assert.equal(ids.shorten(`${first} ${added}`), "video-1 video-4");
	// A name the person wrote, or that another clip has, is given to none.
	const written = shortIds('Add a title that says "video-1"');
	written.learn({ tracks: [{ id: "main", type: "video", clips: [{ id: first, start: 0 }, { id: "video-2", start: 4 }] }] });
	assert.equal(written.shorten(`${first} video-2`), "video-3 video-2");
	written.learn({ tracks: [{ id: "video-3", type: "video", clips: [{ id: first, start: 0 }] }] });
	assert.equal(written.restore('"video-3"'), '"video-3"');
});

test("a reply names no short id", () => {
	const reply = (text: string) => withoutToolTalk(text, [], "Done.");
	assert.equal(reply("The second clip (video-2) has been split at 9 seconds."), "The second clip has been split at 9 seconds.");
	assert.equal(reply("The first and third video clips have been deleted. The remaining video clip is now video-2."), "The first and third video clips have been deleted.");
	assert.equal(reply("video-2 is gone."), "Done.");
	for (const fine of ["The title now reads (in red) Text 2.", "I added my-video-2.mp4 after the first clip.", "video-2.mp4 is on the timeline now."]) assert.equal(reply(fine), fine);
});

test("a reply names no speed that was not set", () => {
	for (const [speeds, ...wrong] of [
		[[0.67], "The middle 4 seconds of your video are now playing at half speed.", "The last clip plays at half its original speed.", "The clip now plays at 50% speed.", "El último clip va a la mitad de velocidad.", "L'ultima clip va a metà velocità.", "O último clipe está na metade da velocidade.", "आखिरी क्लिप अब आधी गति से चलता है।", "最后一个片段现在以一半的速度播放。"],
		[[1.5], "Los primeros 4 segundos del video ahora se reproducen al doble de velocidad.", "Le dernier clip passe deux fois plus vite.", "आखिरी क्लिप अब दोगुनी गति से चलता है।", "最後のクリップは2倍速で再生されます。", "最后一个片段现在以两倍速度播放。", "The clip now plays 2x faster."],
	] as Array<[number[], ...string[]]>) for (const sentence of wrong) assert.ok(namesAnotherSpeed(sentence, speeds), sentence);
	for (const [speeds, ...right] of [
		[[0.67], "The last clip now plays slower, at 0.67x.", "The last clip is 33% slower.", "The clip plays at 67% of its original speed.", "The first half of the video is slower now.", "The clip is now muted and slower."],
		[[1.5], "O segundo clipe agora joga em 1,5 vezes a velocidade.", "最後のクリップは1.5倍速になりました。"],
		[[0.5, 1.5], "The first clip plays at half speed and the last one at 1.5x."],
		[[2], "The last clip is now playing twice as fast."],
		[[], "Half the speed, half the volume."],
	] as Array<[number[], ...string[]]>) for (const sentence of right) assert.ok(!namesAnotherSpeed(sentence, speeds), sentence);
});

test("the person's order is not written on the title", () => {
	const red = { clipId: "text-1", color: "#ff0000" };
	assert.deepEqual(withoutTheOrder({ ...red, text: "Haz el título rojo" }, "¡Haz el título rojo!"), red);
	const named = { clipId: "text-1", text: "Winter sale" };
	assert.equal(withoutTheOrder(named, "Change the title to Winter sale"), named);
	// A new text has to say something.
	const added = { text: "Hello" };
	assert.equal(withoutTheOrder(added, "Hello", ["text"]), added);
});

test("a step reads what the clips stand at, and the number that bigger or quieter comes to", async () => {
	const clips = [{ id: "t1", kind: "text" }, { id: "v1", kind: "media" }, { id: "v2", kind: "media" }, { id: "v3", kind: "media" }];
	const details: Record<string, ClipDetail> = { t1: { style: { fontSize: 48, color: "#ffffff" } }, v1: { volume: 1, speed: 1 }, v2: { volume: 1, speed: 2 } };
	const now = (tool: string, request: string, oneChange = true) =>
		presentValues(tool, clips, async (id) => {
			if (id === "v3") throw new Error("clip not found");
			return details[id];
		}, request, oneChange);
	assert.equal((await now("editor_set_text", "Make the title bigger")).line, "NOW: t1: fontSize 48 (bigger: 72).\n");
	assert.equal((await now("editor_set_text", "Make the title twice as big")).line, "NOW: t1: fontSize 48 (big: 96).\n");
	assert.equal((await now("editor_set_audio", "Haz el primer clip un poco más bajo")).line, "NOW: v1, v2: percent 100 (mas bajo: 83).\n");
	assert.equal((await now("editor_set_speed", "最後のクリップをもっと速くして")).line, "NOW: v1: speed 1 (速く: 1.5); v2: speed 2 (速く: 3).\n");
	// Not about a number: the one it has would be written down.
	assert.equal((await now("editor_set_text", "Make the title red")).line, "");
	assert.equal((await now("editor_add_text", "Add a big title")).line, "");

	const bigger = await now("editor_set_text", "Make the title bigger");
	assert.deepEqual(bigger.corrected({ clipId: "t1", fontSize: 48 }), { clipId: "t1", fontSize: 72 }, "the size it has is not bigger");
	assert.deepEqual(bigger.corrected({ clipId: "t1" }), { clipId: "t1", fontSize: 72 });
	assert.deepEqual(bigger.corrected({ clipId: "t1", fontSize: 60 }), { clipId: "t1", fontSize: 60 }, "the model's own, where it goes the right way");
	assert.equal(asAsked("editor_set_audio", "Lower the sound of the first clip a little", 100, 300), 83);
	// "Make the title red and the logo bigger": which of them is to be bigger, the model decides.
	assert.deepEqual((await now("editor_set_text", "Make the title red and the logo bigger", false)).corrected({ clipId: "t1", color: "#ff0000" }), { clipId: "t1", color: "#ff0000" });
	assert.equal(asAsked("editor_set_text", "Make the title 60", 48, 60), 60);
	// The model's right answer was turned round for it: the music got louder (2026-12-31).
	for (const message of ["The music is good but too loud", "The music is nice but a bit too loud on the last clip", "音楽はいいけど大きすぎる"]) assert.equal(asAsked("editor_set_audio", message, 100, 50), 50, message);
	assert.equal(asAsked("editor_set_audio", "The music is good but too quiet", 100, 150), 150);
	assert.equal(asAsked("editor_set_text", "The title is good but too big", 60, 40), 40);
	assert.equal(asAsked("editor_set_audio", "Make the music really loud", 100, 50), 200);
});

test("a volume in the tool's own fields goes the way the message wants it", () => {
	const volume = (message: string, args: Record<string, unknown>, now?: number) => volumeAsMeant(args, message, now);
	const quieter = "Make the music quieter when they talk";
	const ducking = { sourceTrackId: "voice" };
	assert.deepEqual(volume(quieter, { clipId: "m", volume: 2, ducking }), { clipId: "m", ducking }, "it goes down by itself when they talk");
	assert.deepEqual(volume(quieter, { clipId: "m", volume: 2 }), { clipId: "m", volume: 0.67 });
	assert.deepEqual(volume(quieter, { clipId: "m", volume: 1 }, 0.5), { clipId: "m", volume: 0.33 });
	assert.deepEqual(volume(quieter, { clipId: "m", volume: 0.3 }), { clipId: "m", volume: 0.3 }, "the model's own, where it goes the right way");
	assert.deepEqual(volume("Set the music to 50% and duck it under the voice", { clipId: "m", volume: 0.5, ducking }), { clipId: "m", volume: 0.5, ducking });
	assert.deepEqual(volume("Mute the music when they talk", { clipId: "m", volume: 0 }), { clipId: "m", volume: 0 });
	assert.deepEqual(volume("Add some bass to the music", { clipId: "m", volume: 1.2, effects: [] }), { clipId: "m", volume: 1.2, effects: [] });
	assert.deepEqual(volume(quieter, { clipId: "m", ducking }), { clipId: "m", ducking });
});

const row: TimelineClip[] = [
	{ id: "t1", kind: "text", start: 0, duration: 4, track: "titles" },
	{ id: "v1", kind: "media", start: 0, duration: 6, track: "video" },
	{ id: "v2", kind: "media", start: 6, duration: 4, track: "video" },
	{ id: "v3", kind: "media", start: 10, duration: 8, track: "video" },
];
const clipNow = async (id: string): Promise<ClipAsItIs> => ({
	inPoint: 2,
	outPoint: id === "v2" ? 10 : 8,
	// Eight seconds of its source in four of the video.
	speed: id === "v2" ? 2 : 1,
	mediaType: id === "v3" ? "image" : "video",
	effects: [{ id: "e1", type: "blur", enabled: true, params: { radius: 9 } }],
	transform: { scale: { x: 1, y: 1 }, positionNorm: { x: 0.5, y: 0.5 } },
});
const calls = async (tool: string, request: string, answer: Record<string, unknown>) =>
	(await plainForm(tool, request, row, 18)?.steps(answer, clipNow))?.map((step) => step.args) ?? null;

test("what a person asks of a clip in seconds is worked out here", async () => {
	const edit = (answer: Record<string, unknown>) => calls("editor_edit_clip", "", answer);
	const trim = { op: "trim" };
	assert.deepEqual(await edit({ op: "makeLong", clip: "v1", seconds: 3 }), [{ ...trim, clipId: "v1", inPoint: 2, outPoint: 5 }]);
	assert.deepEqual(await edit({ op: "makeLong", clip: "v2", seconds: 3 }), [{ ...trim, clipId: "v2", inPoint: 2, outPoint: 8 }], "played twice as fast");
	assert.deepEqual(await edit({ op: "makeLong", clip: "v3", seconds: 3 }), [{ ...trim, clipId: "v3", inPoint: 10, outPoint: 13 }], "a picture is trimmed on the timeline");
	assert.deepEqual(await edit({ op: "cutOffStart", clip: "t1", seconds: 1 }), [{ ...trim, clipId: "t1", inPoint: 1, outPoint: 4 }]);
	assert.deepEqual(await edit({ op: "cutOffEnd", clip: "v1", seconds: 2 }), [{ ...trim, clipId: "v1", inPoint: 2, outPoint: 6 }]);
	assert.equal(await edit({ op: "cutOffEnd", clip: "v1", seconds: 9 }), null, "more than there is");
	assert.deepEqual(await edit({ op: "startAt", clip: "t1", at: 5 }), [{ op: "move", clipId: "t1", time: 5 }]);
	assert.deepEqual(await edit({ op: "delete", clips: ["v1", "v3", "v1"] }), [{ op: "delete", clipIds: ["v1", "v3"] }]);
	assert.deepEqual(await edit({ op: "deleteTime", from: 12, to: 99 }), [{ op: "rippleDeleteRange", start: 12, end: 18 }]);
	assert.equal(await edit({ op: "other" }), null, "the tool's own fields then");
	// What lies between two that change places moves by the difference in length.
	const swapped = [{ op: "move", clipId: "v3", time: 0 }, { op: "move", clipId: "v2", time: 8 }, { op: "move", clipId: "v1", time: 12 }];
	assert.deepEqual(await edit({ op: "swap", clip: "v1", with: "v3" }), swapped);
	assert.deepEqual(await edit({ op: "swap", clip: "v3", with: "v1" }), swapped);
	assert.equal(await edit({ op: "swap", clip: "v1", with: "v1" }), null);

	// The model is told why, and writes another.
	const cannotBe = (answer: Record<string, unknown>) => plainForm("editor_edit_clip", "", row, 18)?.cannotBe?.(answer) ?? "";
	assert.match(cannotBe({ op: "cutOffEnd", clip: "v2", seconds: 4 }), /^v2 is 4 s long and nothing would be left of it/);
	assert.match(cannotBe({ op: "split", clip: "v2", at: 3 }), /^v2 plays from 6 to 10 s of the video, and 3 is not in it$/);
	assert.match(cannotBe({ op: "deleteTime", from: 18, to: 30 }), /ends at 18/);
	for (const fine of [{ op: "cutOffEnd", clip: "v2", seconds: 3 }, { op: "split", clip: "v2", at: 9 }, { op: "deleteTime", from: 12, to: 99 }, { op: "delete", clips: ["v1"] }]) assert.equal(cannotBe(fine), "");
});

test("the title, this clip and here are told to the model as they are on the screen", () => {
	const clips = [
		{ id: "text-1", kind: "text", text: "Summer sale", start: 0, duration: 4 },
		{ id: "text-2", kind: "text", text: "Order now", start: 13, duration: 5 },
		{ id: "video-1", kind: "media", start: 0, duration: 6 },
		{ id: "video-2", kind: "media", start: 6, duration: 12 },
	];
	const told = (request: string, screen: Partial<OnScreen> = {}) => pointedAt(request, clips, { selected: [], playhead: 0, ...screen }).trim();
	for (const request of ["Delete the second clip and make the title red", "Haz el título rojo", "Rends le titre plus grand", "Metti il titolo in alto", "Coloca o título no topo", "शीर्षक को नीला करो", "タイトルを赤にして", "把标题放大", "Add a subtitle under the title"]) {
		assert.equal(told(request), "The title is text-1.", request);
	}
	assert.equal(told("Make the title red", { playhead: 14 }), "The title is text-2.", "the one on the canvas");
	assert.equal(told("Make the title red", { selected: ["text-2"] }), "The title is text-2.", "the selected one");
	assert.equal(told('Make the title "Order now" red'), "The title is text-2.", "the one that says so");
	for (const other of ["Add a title that says This is it", "Añade un título rojo", "एक लाल शीर्षक जोड़ें", "タイトルを追加して", "添加一个标题：开业大吉", "Make the second title red", "Make both texts green", "Make this video square", "この動画を縦にして", "Delete the last clip"]) {
		assert.equal(told(other), "", other);
	}
	assert.equal(pointedAt("Make the title red", clips.slice(0, 1), { selected: [], playhead: 0 }), "", "there is only one");
	for (const request of ["Delete this clip", "Make it bigger", "Bórralo", "Supprime ce clip", "Rendilo rosso", "Apague este clipe", "इस क्लिप को हटाओ", "このクリップを削除して", "把这个片段删掉"]) {
		assert.equal(told(request, { selected: ["video-2"], playhead: 8 }), "The user has selected video-2.", request);
	}
	for (const request of ["Split it here", "Coupe-le ici", "ここで分割して", "在这里分割"]) assert.equal(told(request, { selected: ["video-2"], playhead: 8 }), "The user has selected video-2. The playhead is at 8 s.", request);
	assert.equal(told("Delete this clip", { playhead: 14 }), "The playhead is at 14 s, on text-2 and video-2.");
	assert.equal(told("Add a title and make it red", { selected: ["video-2"] }), "", "it is the new title");
});

test("a question about a look or a sound is told how the clips are", () => {
	for (const question of ["What color is the title?", "Is the second clip muted?", "¿De qué color es el título?", "Quelle est la taille du titre ?", "タイトルは何色ですか？", "这个标题是什么颜色？"]) assert.equal(asksHowItIs(question), true, question);
	for (const question of ["How long is my video?", "What does the title say?", "How many clips are there?"]) assert.equal(asksHowItIs(question), false, question);
	for (const question of ["What color is the title?", "What font does the title have?", "How big is the first title?", "Which font is the text in?"]) assert.equal(asksWhatATitleHas(question), true, question);
	// These are on the picture.
	for (const question of ["What colors are behind the title?", "What color is her dress?", "Is the title too big?", "How does the title look?", "What color is the wall behind the title?"]) assert.equal(asksWhatATitleHas(question), false, question);
	assert.equal(howItIs({ style: { color: "#ffffff", fontFamily: "Inter", fontSize: 48 }, transform: { position: { x: 0.5, y: 0.12 }, scale: { x: 0.5 } } }), "colour #ffffff, font Inter, 24 pixels, in the top of the picture");
	assert.equal(howItIs({ volume: 0, speed: 2, transform: { positionNorm: { x: 0.8, y: 0.8 } } }), "muted, speed 2 times, in the bottom right of the picture");
});

test("a title keeps its words when a look is asked for, and new words get a title of their own", () => {
	const shown = ["Summer sale", "Order now"];
	const green = { clipId: "t2", color: "#00ff00" };
	assert.deepEqual(withoutOldWords({ ...green, text: "Summer sale" }, "Make both texts green", shown), green, "the words of the other title");
	assert.deepEqual(withoutOldWords({ ...green, text: "" }, "Make both texts green", shown), green);
	for (const [args, request] of [
		[{ ...green, text: "Order today" }, "Change the last title to Order today and make it green"],
		[{ ...green, text: "ORDER NOW" }, "Make the last title green and uppercase"],
		[{ ...green, text: "Summer sale" }, "Make the last title say Summer sale, in green"],
		[{ clipId: "t2", text: "Summer sale" }, "Make the second title say the same as the first"],
	] as const) assert.equal(withoutOldWords(args, request, shown), args, request);

	for (const request of ["Write Hello in the middle of the screen", "Escribe Hola en el centro", "Écris Bonjour au milieu", "Scrivi Ciao al centro dello schermo", "Escreva Olá no meio da tela", "画面の中央にこんにちはと書いて", "在屏幕中间写上你好"]) {
		assert.equal(toolByWords(request, 18), "editor_add_text", request);
	}
	for (const request of ["Write the title in red", "Write it bigger", "Change the title to Hello", "把标题写大一点", "Make Hello red"]) assert.equal(toolByWords(request, 18), null, request);
});

test("a text under the title stands there, for as long as the title", () => {
	const title = { text: "Summer sale", startTime: 2, duration: 4, style: { fontSize: 60 }, transform: { position: { x: 0.4, y: 0.2 }, scale: { x: 1, y: 1 } } };
	const place = (request: string) => placedBeside({ text: "50% off", start: 9, duration: 3, x: 0.5, y: 0.85 }, request, title, { width: 1000, height: 1000 });
	assert.deepEqual(place("Add 50% off under the title"), { text: "50% off", start: 2, duration: 4, x: 0.4, y: 0.284 });
	assert.deepEqual(place("Add 50% off above the title at 9 seconds"), { text: "50% off", start: 9, duration: 3, x: 0.4, y: 0.116 }, "a time of its own");
	for (const under of ["Pon Hola debajo del título", "Ajoute Bonjour sous le titre", "Scrivi Ciao sotto il titolo", "Coloque Olá abaixo do título", "शीर्षक के नीचे नमस्ते लिखो", "タイトルの下にセールと入れて", "在标题下面加上你好"]) assert.equal(besideATitle(under), 1, under);
	for (const over of ["Pon Hola encima del título", "Ajoute Bonjour au-dessus du titre", "Coloque Olá acima do título", "タイトルの上にセールと入れて"]) assert.equal(besideATitle(over), -1, over);
	for (const neither of ["Put a title over the last clip", "Add a title at the bottom", "Add a title: Under construction"]) assert.equal(besideATitle(neither), 0, neither);
});

test("a step on every clip but one is for all of the others", () => {
	const rest = clipsByPlace("Mute every clip except the first", { tracks: [{ id: "video", type: "video", clips: row.filter(({ kind }) => kind === "media") }] }).rest;
	assert.deepEqual(heldToTheOthers(["v2"], rest), ["v2", "v3"]);
	assert.deepEqual(heldToTheOthers(["v1", "v2", "v3"], rest), ["v2", "v3"]);
	assert.deepEqual([heldToTheOthers(["v1"], rest), heldToTheOthers(["v1"], rest, true)], [["v1"], ["v2", "v3"]], "only a deletion of the kept one is turned round");
	assert.deepEqual(heldToTheOthers(["v1"]), ["v1"]);
	// With more behind it: which clips is said by then.
	for (const request of ["Make every clip except the first black and white", "Make all clips but the first louder", "Rends tous les clips sauf le premier en noir et blanc"]) assert.deepEqual(readPlaces(request).named, [{ kind: "clip", places: [1], kept: true }], request);
	assert.deepEqual(readPlaces("Mute every clip except the first second"), { named: [] });
	// "Like the second clip" was a comparison, and "get rid of it" then had no clip.
	for (const request of [
		"I don't like the second clip, get rid of it", "I never liked the second clip, delete it", "I'm sick of the second clip, remove it", "I'd like the second clip muted", "No me gusta el segundo clip, quítalo", "Je n'aime pas le deuxième clip, supprime-le",
		"Non mi piace la seconda clip, toglila", "Não gosto do segundo clipe, tire",
	]) {
		assert.deepEqual(readPlaces(request).named, [{ kind: "clip", places: [2] }], request);
	}
	// The last one alone was meant for it.
	for (const request of ["Put a blur on the first and on the last clip", "Pon un filtro en el primer y en el último clip", "Mets un flou sur le premier et sur le dernier clip", "Metti un filtro sulla prima e sull'ultima clip", "Desfoque no primeiro e no último clipe"]) assert.deepEqual(readPlaces(request).named.map(({ places }) => places), [[1, -1]], request);
});

test("looks, places, shapes and slow movements are named, not numbered", async () => {
	const blur = { type: "blur", params: { radius: 9 } };
	assert.deepEqual(await calls("editor_set_effects", "Make every clip black and white", { clips: ["v1", "v2"], look: "black and white", strength: "normal" }), [
		{ clipId: "v1", effects: [blur, { type: "saturation", params: { value: 0 } }] },
		{ clipId: "v2", effects: [blur, { type: "saturation", params: { value: 0 } }] },
	], "the blur it has stays");
	assert.deepEqual(await calls("editor_set_effects", "Blur it a lot", { clips: ["v1"], look: "blur", strength: "a lot" }), [{ clipId: "v1", effects: [{ type: "blur", params: { radius: 25 } }] }]);
	assert.deepEqual(await calls("editor_set_effects", "", { clips: ["v1"], look: "no effects", strength: "normal" }), [{ clipId: "v1", effects: [] }]);
	assert.equal(await calls("editor_set_effects", "", { clips: ["v1"], look: "other", strength: "normal" }), null);

	assert.deepEqual(await calls("editor_set_props", "Put the title at the top", { clips: ["t1"], place: "top" }), [{ clipId: "t1", x: 0.5, y: 0.12 }]);
	assert.deepEqual(await calls("editor_set_props", "Make the clip smaller and put it in the corner", { clips: ["v1"], place: "top right", size: 0.3 }), [{ clipId: "v1", scale: 0.3, x: 0.8, y: 0.2 }]);
	assert.deepEqual(await calls("editor_set_props", "Put the clip in the corner", { clips: ["v1"], place: "top right" }), [{ clipId: "v1", pipPreset: "top-right" }], "one that fills the picture is made small");
	assert.deepEqual(await calls("editor_set_props", "Make the clip smaller", { clips: ["v1"], size: 1 }), [{ clipId: "v1", scale: 0.67 }], "as big as it is, is not smaller");
	assert.equal(plainForm("editor_set_props", "Set the blend mode to multiply", row, 18), null);

	assert.deepEqual(await calls("editor_set_crop", "Crop the clip to a square", { clips: ["v1"] }), [{ clipId: "v1", ratio: "1:1" }]);
	assert.equal(plainForm("editor_set_crop", "Cut off the left side", row, 18), null);
	const [zoom] = (await calls("editor_set_motion", "Zoom in slowly on the clip", { clips: ["v1"], movement: "zoom in slowly" })) ?? [];
	assert.deepEqual((zoom.keyframes as Array<Record<string, unknown>>).map(({ time, property, value }) => [time, property, value]), [[0, "scale.x", 1], [6, "scale.x", 1.2], [0, "scale.y", 1], [6, "scale.y", 1.2]]);
	assert.equal(plainForm("editor_set_motion", "Let the title fly in", row, 18), null);

	const shape = (request: string) => stepByWords("editor_set_project", request, 18)?.[0].args.ratio;
	for (const vertical of ["Make it vertical for TikTok", "Haz el video vertical", "縦向きにして", "把视频变成竖屏", "Change it to 9:16"]) assert.equal(shape(vertical), "9:16", vertical);
	assert.equal(shape("Make the video square"), "1:1");
	for (const more of ["Rename the project to Vertical dreams", "Make it vertical in 4K", "Make it vertical or square", "Set it to 30 frames"]) assert.equal(shape(more), undefined, more);
});

test("a step can name the clips there are and no others, all at once for every clip", () => {
	const inputSchema = {
		type: "object",
		properties: { clipId: { type: "string" }, color: { type: "string" }, fill: { type: "string", description: "CSS colour, or none for an outline only." }, backgroundColor: { type: ["string", "null"] } },
		required: ["clipId"],
	};
	const lines = "Changes a title.\nclipId* — string\ncolor — string";
	const one = onTheseClips("editor_set_text", { inputSchema, lines }, row, false);
	const fields = one.inputSchema?.properties as Record<string, { pattern?: string }>;
	assert.deepEqual(fields.clipId, { type: "string", enum: ["t1"] }, "a title: the tool is for those");
	assert.deepEqual([fields.color.pattern, fields.fill.pattern, fields.backgroundColor], ["^#[0-9a-f]{6}$", "^(#[0-9a-f]{6}|none)$", { type: ["string", "null"] }]);
	assert.deepEqual([one.lines, one.each({ clipId: "t1", color: "#ff0000" })], [lines, [{ clipId: "t1", color: "#ff0000" }]]);
	const every = onTheseClips("editor_set_speed", { inputSchema, lines }, row, true);
	assert.deepEqual([Object.keys(every.inputSchema?.properties ?? {})[0], every.inputSchema?.required], ["clips", ["clips"]]);
	assert.match(every.lines, /\nclips\* — every clip it is for\n/);
	assert.deepEqual(every.each({ clips: ["v1", "v2", "v1"], speed: 2 }), [{ clipId: "v1", speed: 2 }, { clipId: "v2", speed: 2 }]);
	// A plugin's tool with a field of that name keeps it.
	const own = onTheseClips("acme_join", { inputSchema: { type: "object", properties: { clips: { type: "array" } }, required: ["clips"] }, lines }, row, true);
	assert.deepEqual(own.each({ clips: ["v1", "v2"] }), [{ clips: ["v1", "v2"] }]);
	for (const request of ["Make every clip black and white", "Make both texts green", "Delete the first and the third clip", "Mute all the clips", "Pon todos los títulos en rojo", "すべてのクリップを白黒にして"]) assert.equal(asksForSeveral(request), true, request);
	for (const request of ["Make the title red", "Delete the second clip and make the title red", 'Change the title to "All of them"', "Add a crossfade between the first and the second clip", "Delete everything after 12 seconds", "Cut out everything between 4 and 8 seconds"]) assert.equal(asksForSeveral(request), false, request);
	assert.equal(asksForOneThing("Cut out everything between 4 and 8 seconds"), true);
	assert.deepEqual([asksForOneChange("Make both texts green"), asksForOneThing("Make both texts green"), asksForOneChange("Make both texts green and mute the clip")], [true, false, false]);
});

test("a step is shown the looks its message speaks of, and all of them when the words are not known", () => {
	const shown = (tool: string, fields: string[], request: string) => {
		const out = looksNotAskedFor(tool, request);
		return fields.filter((field) => !out.has(field)).join(" ");
	};
	const ofNew = ["text", "start", "x", "fontSize", "color", "backgroundColor", "fontFamily", "animation", "opacity", "trackId"];
	const add = (request: string) => shown("editor_add_text", ofNew, request);
	for (const plainOne of ['Add a text that says "Grand opening, all red"', 'Put a title that says "Look here" over the second clip', "Ajoute un titre qui dit Bonjour", 'Pon un título que diga "Hola" en el segundo 5', "添加一个标题：开业大吉", "タイトル「セール」を追加して", "Add a title that says Party people"]) {
		assert.equal(add(plainOne), "text start", plainOne);
	}
	assert.equal(add('Add a big red title that says "Sale" at the top'), "text start x fontSize color");
	assert.equal(add('Añade un título rojo que diga "Oferta" arriba'), "text start x color");
	assert.equal(add('Add a title "Sale" in Montserrat with a box behind it'), "text start backgroundColor fontFamily");
	assert.equal(add('एक लाल शीर्षक जोड़ें "सेल"'), "text start color");
	assert.equal(add('Add a title "Sale" and make it fade in on the top track'), "text start x animation trackId");
	// Not known here: everything, as before.
	assert.equal(add('Add a funky title that says "Party"'), ofNew.join(" "));
	const ofOld = ["clipId", "text", "fontSize", "color", "strokeColor", "fontFamily", "shadowColor"];
	const set = (request: string) => shown("editor_set_text", ofOld, request);
	assert.equal(set("Make the title bigger"), "clipId fontSize");
	assert.equal(set("标题改成红色"), "clipId color");
	assert.equal(set("タイトルを大きくして"), "clipId text fontSize");
	assert.equal(set("Make the title bold with a black outline"), "clipId strokeColor");
	assert.equal(set('Change the title to "Winter sale"'), "clipId text");
	assert.equal(set("Make the title look more elegant"), ofOld.join(" "));
	assert.equal(shown("editor_add_shape", ["op", "shape", "emoji", "x", "fill", "stroke", "animation"], "Add a rocket emoji"), "op shape emoji");
	assert.equal(looksNotAskedFor("editor_set_speed", "Make it faster").size, 0);
});

test("each order of a message is one by itself, where the words make plain where it ends", () => {
	assert.deepEqual(ordersIn("Fade in the first title and fade out the last one"), ["Fade in the first title", "fade out the last title"]);
	assert.deepEqual(ordersIn("Turn off the sound of the first clip and make the title red"), ["Turn off the sound of the first clip", "make the title red"]);
	assert.deepEqual(ordersIn("Fade the clips in and out"), []);
	const orders: Array<[string, string[]]> = [
		["Move the title to the bottom and make it yellow", ["Move the title to the bottom", "make it yellow"]],
		["Can you delete the title and mute the last clip?", ["delete the title", "mute the last clip"]],
		["Make the first clip black and white, mute it, and speed it up", ["Make the first clip black and white", "mute it", "speed it up"]],
		["Split the first clip at 3 seconds, then delete the second part", ["Split the first clip at 3 seconds", "delete the second part"]],
		["Borra el título y silencia el último clip", ["Borra el título", "silencia el último clip"]],
		["Supprime le titre et coupe le son du dernier clip", ["Supprime le titre", "coupe le son du dernier clip"]],
		["शीर्षक हटाओ और आखिरी क्लिप म्यूट करो", ["शीर्षक हटाओ", "आखिरी क्लिप म्यूट करो"]],
		["タイトルを消して最後のクリップをミュートして", ["タイトルを消して", "最後のクリップをミュートして"]],
		["把标题删掉，然后把最后一个片段静音", ["把标题删掉", "把最后一个片段静音"]],
		["Apague o último clipe e depois silencie a música", ["Apague o último clipe", "silencie a música"]],
		["Borra el último clip y después silencia la música", ["Borra el último clip", "silencia la música"]],
		["Togli il titolo e poi velocizza la prima clip", ["Togli il titolo", "velocizza la prima clip"]],
		["Supprime le dernier clip et après coupe la musique", ["Supprime le dernier clip", "coupe la musique"]],
	];
	for (const [request, expected] of orders) assert.deepEqual(ordersIn(request), expected, request);
	for (const request of [
		"Make the title red", "Make the title big and bold", "Delete the first and the third clip", "Keep the first clip and delete the others", "Cut out everything between 4 and 8 seconds",
		// "It" is the new one, and these words stand on it.
		"Add a title that says Hello and make it red", 'Add a title that says "Cut and delete it" at 5 seconds', "Add a title that says Fix and flip",
		// What is not an edit of the video is told to the person, not done.
		"Make the title red and post it on Instagram", "पहली और दूसरी क्लिप हटाओ",
		// "After", and no "then": all of the video was "Apague tudo".
		"Apague tudo depois do segundo clipe", "Apague os títulos depois do primeiro clipe", "Quita la música luego del primer clip", "Silencia el último clip y después del primer clip pon un título", "Togli il titolo e dopo la prima clip metti una foto", "Coupe le son du dernier clip et après le premier clip mets un titre",
	]) assert.deepEqual(ordersIn(request), [], request);
});

test("a stretch of the whole video is read from the words", () => {
	const stretches: Array<[string, number, number]> = [
		["Delete everything after 12 seconds", 12, 18], ["Cut out everything between 4 and 8 seconds", 4, 8], ["Cut the first 2 seconds of the video", 0, 2], ["Remove the last 3 seconds", 15, 18],
		["Trim the video to 10 seconds", 10, 18], ["Delete everything before 0:05", 0, 5], ["Keep only the first 10 seconds", 10, 18], ["Borra todo después del segundo 12", 12, 18], ["Coupe les 2 premières secondes", 0, 2],
		["Elimina tutto dopo 12 secondi", 12, 18], ["Remova de 4 a 8 segundos", 4, 8], ["12 सेकंड के बाद सब कुछ हटाओ", 12, 18], ["最初の2秒をカットして", 0, 2], ["把4秒到8秒剪掉", 4, 8],
	];
	for (const [request, start, end] of stretches) {
		assert.deepEqual(stretchesIn(request, 18), [{ start, end }], request);
		assert.deepEqual(stepByWords("editor_edit_clip", request, 18)?.map(({ args }) => args), [{ op: "rippleDeleteRange", start, end }], request);
	}
	// Of a clip, at a time, or longer than the video is.
	for (const request of ["Cut the first 2 seconds of the second clip", "Split the video at 5 seconds", "Make the last clip 3 seconds long", "Add a title at 5 seconds", "Make the video 40 seconds long", "Move everything after 5 seconds"]) assert.equal(stretchesIn(request, 18), null, request);
});

const ROW: TimelineClip[] = [
	{ id: "v1", kind: "media", start: 0, duration: 6, track: "t" }, { id: "v2", kind: "media", start: 6, duration: 6, track: "t" }, { id: "v3", kind: "media", start: 12, duration: 6, track: "t" }, { id: "t1", kind: "text", text: "Sale", start: 0, duration: 4, track: "x" },
];
const does = async (tool: string, request: string, answer: Record<string, unknown>, clip: ClipAsItIs = {}) => (await plainForm(tool, request, ROW, 18)?.steps(answer, async () => clip))?.map(({ args }) => args);

test("a sound is muted, turned down in percent, or faded", async () => {
	const volume = (request: string, percent: number, now = 1) => does("editor_set_audio", request, { clips: ["v2"], percent }, { volume: now });
	// The words say it: the model names the clips alone, and wrote a volume of 4 for "mute".
	for (const request of ["Mute the last clip", "Take the sound off the second clip", "Silencia el clip", "クリップをミュートして", "把片段静音"]) {
		const form = plainForm("editor_set_audio", request, ROW, 18);
		assert.deepEqual(Object.keys((form?.schema.properties ?? {}) as object), ["clips"], request);
		assert.deepEqual(await volume(request, 100), [{ clipId: "v2", volume: 0 }], request);
	}
	for (const request of ["Unmute the second clip", "Turn the sound of the second clip back on"]) assert.deepEqual(await volume(request, 0, 0), [{ clipId: "v2", volume: 1 }], request);
	assert.deepEqual(await volume("Turn the volume of all clips down to 20%", 20), [{ clipId: "v2", volume: 0.2 }]);
	assert.deepEqual(await volume("Make the second clip quieter", 100), [{ clipId: "v2", volume: 0.67 }], "written as it is");
	assert.deepEqual(await volume("Lower the volume by 30%", 30), [{ clipId: "v2", volume: 0.7 }], "by, not to");
	assert.deepEqual(await volume("Make it twice as loud", 100, 0.5), [{ clipId: "v2", volume: 1 }]);
	assert.deepEqual(await does("editor_set_audio", "Fade out the sound of the last clip", { clips: ["v3"], in: 0, out: 2 }), [{ clipId: "v3", fadeOut: 2 }]);
	// "Remove … the sound" is not all it says.
	for (const request of ["Duck the music under the voice", "Add an echo to the first clip", "Remove the noise from the sound of the first clip", "Mute the first clip while she talks", "Quita el ruido del sonido"]) assert.equal(plainForm("editor_set_audio", request, ROW, 18), null, request);
});

test("a transition is between two clips, at every cut, or how one comes and goes", async () => {
	const args = (request: string, answer: Record<string, unknown>) => does("editor_set_transition", request, answer);
	assert.deepEqual(await args("Add a crossfade between the first and the second clip", { op: "between", clip: "v1", look: "crossfade" }), [{ clipId: "v1", nextClipId: "v2", type: "crossfade" }]);
	assert.deepEqual(await args("Add a 2 second fade between all clips", { op: "everyCut", look: "fade" }), [
		{ clipId: "v1", nextClipId: "v2", type: "crossfade", duration: 2 },
		{ clipId: "v2", nextClipId: "v3", type: "crossfade", duration: 2 },
	]);
	// It comes in over the clip before it, and moves away from the side it comes from.
	assert.deepEqual(await args("Bring the last clip in with a wipe", { op: "in", clips: ["v3"], look: "wipe", side: "left" }), [{ clipId: "v2", nextClipId: "v3", type: "wipe", direction: "right" }]);
	assert.deepEqual(await args("Slide the title in from the left", { op: "in", clips: ["t1"], look: "slide", side: "left" }), [{ clipId: "t1", entry: "slide-left" }]);
	assert.deepEqual(await args("Make the title fade out", { op: "out", clips: ["t1"], look: "fade" }), [{ clipId: "t1", exit: "fade" }]);
	assert.deepEqual(await args("Zoom the first clip in and out", { op: "inAndOut", clips: ["v1"], look: "zoom" }), [{ clipId: "v1", entry: "zoom-in", exit: "zoom-out" }]);
	assert.deepEqual(await args("Fade the title in at 5 seconds", { op: "in", clips: ["t1"], look: "fade" }), [{ clipId: "t1", entry: "fade" }], "a time is no length");
	assert.deepEqual(await args("Fade the title out after 3 seconds", { op: "out", clips: ["t1"], look: "fade" }), [{ clipId: "t1", exit: "fade" }]);
});

test("a little higher is from where it stands, and a tilt is no place", async () => {
	const at = { transform: { position: { x: 0.5, y: 0.5 }, scale: { x: 1 } } };
	assert.deepEqual(await does("editor_set_props", "Move the title up a bit", { clips: ["t1"] }, at), [{ clipId: "t1", y: 0.4 }]);
	assert.deepEqual(await does("editor_set_props", "Move the title a little further to the left", { clips: ["t1"] }, at), [{ clipId: "t1", x: 0.4 }]);
	assert.deepEqual(await does("editor_set_props", "Tilt the title a little to the left", { clips: ["t1"], turn: -5 }, at), [{ clipId: "t1", rotation: -5 }]);
	for (const request of ["Turn the first clip upside down", "Pon el primer clip boca abajo", "最初のクリップを逆さにして", "把第一个片段倒过来"]) assert.deepEqual(await does("editor_set_props", request, { clips: ["v1"] }, at), [{ clipId: "v1", rotation: 180 }], request);
	const places = (request: string) => Object.keys((plainForm("editor_set_props", request, ROW, 18)?.schema.properties ?? {}) as object);
	assert.deepEqual(places("Put the title in the lower left corner"), ["clips", "place"]);
	assert.deepEqual(places("Move the title to the top"), ["clips", "place"]);
	assert.deepEqual(await does("editor_edit_clip", "Make the title end at 18 seconds", { op: "endAt", clip: "t1", at: 18 }), [{ op: "trim", clipId: "t1", inPoint: 0, outPoint: 18 }]);
	assert.match(String(plainForm("editor_edit_clip", "x", ROW, 18)?.cannotBe?.({ op: "endAt", clip: "v3", at: 5 })), /begins at 12 s/);
});

test("by how much longer, and until when, is asked for no more than which clips", async () => {
	const trimmed = async (request: string, answer: Record<string, unknown>) => {
		assert.equal(toolByWords(request, 18), "editor_edit_clip", request);
		const form = plainForm("editor_edit_clip", request, ROW, 18);
		assert.deepEqual(Object.keys((form?.schema.properties ?? {}) as object), Object.keys(answer), request);
		return (await form?.steps(answer, async () => ({ inPoint: 1, outPoint: 7, speed: 1, mediaType: "video" })))?.map(({ args }) => [args.inPoint, args.outPoint]);
	};
	// The model made it two seconds long.
	for (const request of ["Make the first clip 2 seconds shorter", "Shorten the first clip by 2 seconds", "Haz el primer clip 2 segundos más corto", "Rends le premier clip 2 secondes plus court", "最初のクリップを2秒短くして", "把第一个片段缩短2秒"]) assert.deepEqual(await trimmed(request, { clips: ["v1"] }), [[1, 5]], request);
	assert.deepEqual(await trimmed("Extend the title by 3 seconds", { clips: ["t1"] }), [[0, 7]]);
	for (const request of ["Let the title stay until the end of the video", "Deja el título hasta el final", "Laisse le titre jusqu'à la fin", "タイトルを最後まで表示して", "让标题显示到最后"]) assert.deepEqual(await trimmed(request, { clips: ["t1"], at: 18 }), [[0, 18]], request);
	assert.match(String(plainForm("editor_edit_clip", "Make the last clip 6 seconds shorter", ROW, 18)?.cannotBe?.({ clips: ["v3"] })), /6 s long and nothing would be left/);
	for (const request of ["Make the first clip 2 seconds long", "Cut 2 seconds off the end of the last clip", "Make the title bigger"]) assert.equal(toolByWords(request, 18), null, request);
	assert.equal(toolByWords("Mute the clip until 5 seconds", 18), "editor_set_audio", "that is no length of the clip");
});

test("the words a title is to say are no looks, and what is not asked for is not offered", () => {
	const ALL = ["text", "fontFamily", "fontSize", "color", "fontWeight", "backgroundColor", "strokeColor", "strokeWidth", "fontStyle", "textDecoration"];
	const shown = (request: string) => ALL.filter((field) => !looksNotAskedFor("editor_set_text", request).has(field)).join(",");
	const cases: Record<string, string> = {
		"Make the title red": "color", "Make the title say Big Sale Today": "text", "Change the title to Red Hot Deals": "text", "Change the title to a bigger font": "fontFamily,fontSize", "Make the title uppercase": "text", "Fix the typo in the title": "text",
		"Change the font of all texts to Montserrat": "fontFamily", "Set the title to 100 pixels": "fontSize", "Put a black box behind the title": "backgroundColor", "Make the title white with a red outline": "color,strokeColor,strokeWidth", "Make the title bold with a black outline": "fontWeight,strokeColor,strokeWidth",
		"Haz el título rojo": "color", "Rends le titre plus grand": "fontSize", "शीर्षक को नीला करो": "color", "把标题放大": "fontSize",
		// Which one it is, and what it is to be.
		'Make the title "Order now" red': "text,color", "Make the title that says Order now red": "text,color",
		// Nothing known: all of them.
		"Make the title pop more": ALL.join(","),
	};
	for (const [request, fields] of Object.entries(cases)) assert.equal(shown(request), fields, request);
	const offered = (request: string, tools = ["editor_set_text", "editor_set_effects", "editor_set_speed", "editor_set_props", "editor_edit_clip"]) => offeredFor(request, tools).join(",");
	assert.equal(offered("Put a black box behind the title"), "editor_set_text,editor_edit_clip");
	assert.equal(offered("Let the title stay until the end of the video"), "editor_set_text,editor_set_props,editor_edit_clip");
	assert.equal(offered("Set the title to 100 pixels"), "editor_set_text,editor_edit_clip");
	assert.equal(offered("Blur the clip under the title"), "editor_set_text,editor_set_effects,editor_set_props,editor_edit_clip");
	// "Lighten" and "soften" made a clip slower, and "remove the watermark" let it fade out (Qwen3 4B, 2026-12-31).
	const three = ["editor_set_speed", "editor_set_transition", "editor_edit_clip"];
	for (const request of ["Soften the last clip", "Remove the watermark", "Suaviza el último clip un poco", "Mets un filtre sur le dernier clip"]) assert.ok(!offered(request, three).includes("speed"), request);
	for (const request of ["Play the last clip at half speed", "Slow the intro down", "Haz el último clip más lento", "Ralentis le dernier clip", "Rallenta l'ultima clip", "Deixe o último clipe mais rápido", "आखिरी क्लिप को धीमा करो", "最後のクリップを倍速にして", "把最后一个片段放慢", "Freeze the last frame", "Play it backwards"]) assert.ok(offered(request, three).includes("speed"), request);
	for (const request of ["Remove the watermark", "Make the last clip warmer", "Quita el logo", "Enlève le logo", "ロゴを消して", "去掉水印"]) assert.ok(!offered(request, three).includes("transition"), request);
	for (const request of ["Fade the last clip to black", "Let the title come in from the left", "Make the cut to the last clip smoother", "Funde el último clip a negro", "Ajoute un fondu entre les clips", "Metti una dissolvenza tra le clip", "Coloque uma transição entre os clipes", "पहले और दूसरे क्लिप के बीच फ़ेड लगाओ", "最初のクリップをフェードアウトして", "在第一个和第二个片段之间加淡入淡出"]) assert.ok(offered(request, three).includes("transition"), request);
});

test("a step for the others is on them, whatever clips the model named", () => {
	const rest = [{ others: ["v1", "v2"], kept: ["v3"], besides: [], deleted: "" }];
	assert.deepEqual(heldToTheOthers(["v3"], rest, true), ["v1", "v2"]);
	assert.deepEqual(heldToTheOthers(["v3"], rest), ["v3"], "which may be for the one that is kept");
	for (const request of ["Mute all clips except the last", "delete the others"]) assert.equal(speaksOfTheOthers(request), true, request);
	for (const request of ["make the last clip louder", "Make all texts bigger"]) assert.equal(speaksOfTheOthers(request), false, request);
});

test("the whole video is every clip of it, and with the sound the music too", () => {
	const row: TimelineClip[] = [...ROW, { id: "m1", kind: "media", start: 0, duration: 18, track: "a", on: "audio" } as TimelineClip].map((one) => ({ ...one, on: (one as { on?: string }).on ?? (one.kind === "text" ? "text" : "video") }) as TimelineClip);
	for (const request of ["Speed up the whole video", "Acelera el video", "把整个视频加速"]) assert.deepEqual(wholeVideo("editor_set_speed", request, row), ["v1", "v2", "v3"], request);
	assert.deepEqual(wholeVideo("editor_set_audio", "Mute the video", row), ["v1", "v2", "v3", "m1"]);
	for (const request of ["Speed up the first clip", "Make the second video black and white", "दूसरे वीडियो को तेज़ करो"]) assert.equal(wholeVideo("editor_set_effects", request, row), null, request);
	assert.equal(wholeVideo("editor_set_text", "Make the whole video red", row), null, "a tool for titles");
});

test("a speed is a number from now on, backwards has none, and a ramp is asked for in the tool's own fields", async () => {
	assert.deepEqual(await does("editor_set_speed", "Make the first clip play twice as fast", { clips: ["v1"], speed: 2 }), [{ clipId: "v1", speed: 2 }]);
	assert.deepEqual(await does("editor_set_speed", "Let's have the second clip in slow motion", { clips: ["v2"], speed: 0.5 }), [{ clipId: "v2", speed: 0.5 }]);
	const backwards = plainForm("editor_set_speed", "Play the last clip backwards", ROW, 18);
	assert.deepEqual(Object.keys((backwards?.schema.properties ?? {}) as object), ["clips"]);
	assert.deepEqual((await backwards?.steps({ clips: ["v3"] }, async () => ({})))?.map(({ args }) => args), [{ clipId: "v3", reversed: true }]);
	assert.deepEqual(Object.keys((plainForm("editor_set_speed", "Freeze the first clip at 2 seconds", ROW, 18)?.schema.properties ?? {}) as object), ["clip", "at", "seconds"]);
	assert.equal(plainForm("editor_set_speed", "Ramp the speed of the first clip up", ROW, 18), null);
});

test("a look with a name of its own is several filters at once", async () => {
	const filters = async (look: string, strength = "normal") => ((await does("editor_set_effects", `Give the last clip a ${look} look`, { clips: ["v3"], look, strength }))?.[0]?.effects as Array<{ type: string }>)?.map(({ type }) => type).join(",");
	assert.equal(await filters("vintage"), "saturation,temperature,grain,vignette");
	assert.equal(await filters("sepia"), "saturation,temperature");
	assert.equal(await filters("cinematic"), "saturation,temperature,grain,vignette,contrast");
	assert.equal(await filters("black and white"), "saturation");
	// Without what it is for, or with a look there is none of, nothing is done and called done.
	assert.ok(!(await does("editor_set_transition", "Fade the title in", { clips: ["t1"], look: "fade" })));
	assert.ok(!(await does("editor_set_transition", "Fade the title in", { op: "in", clips: ["t1"], look: "swirl" })));
});

test("a new title is seen: from the playhead on when no time is named, and never behind the video's end", () => {
	const at = (request: string, start: number, length: number, playhead = 0) => {
		const { start: from, duration: long } = seenInTheVideo({ text: "Hello", start, duration: length }, request, { playhead, duration: 18, here: saysHere(request) });
		return [from, long];
	};
	assert.deepEqual(at("Add a text that says Hello", 18, 4), [0, 4], "the model put it behind the last clip");
	assert.deepEqual(at("Add a title here that says Hello", 6, 2, 7), [7, 2]);
	assert.deepEqual(at("Ajoute un titre qui dit Hello", 0, 2, 3), [3, 2]);
	assert.deepEqual(at("Add a title at the end: Hello", 18, 4), [14, 4]);
	assert.deepEqual(at("Add a title at the end: Hello", 17.3, 0.7), [13, 5], "nobody can read it in that time");
	assert.deepEqual(at("Flash the word Hello at the start", 0, 1), [0, 1]);
	assert.deepEqual(at("Add a text that says Hello at 5 seconds", 5, 4), [5, 4]);
	assert.deepEqual(at("Put a title on the last clip that says Hello", 12, 6), [12, 6]);
	assert.deepEqual(at("Add a title after the video that says Hello", 18, 4), [18, 4]);
	assert.deepEqual(at("Write Hello in the middle of the screen", 0, 4), [0, 4], "a place on the screen is no time");
});

test("a colour named in the person's language is told as the one it is, and a shade is left to the model", () => {
	for (const [request, line] of [["タイトルを青にして", "青 is #0000ff"], ["把标题改成红色", "红 is #ff0000"], ["Pon el título en rojo", "rojo is #ff0000"], ["Rendi il titolo giallo", "giallo is #ffff00"]]) assert.equal(coloursNamed(request), `Colours: ${line}.\n`, request);
	for (const request of ["Make the title blue", "Mets le titre en bleu foncé", "タイトルを水色にして"]) assert.equal(coloursNamed(request), "", request);
});

test("'first' and 'then' only say the order", () => {
	for (const [both, first, second] of [
		["First make the clips black and white and then add a title that says The end", "make the clips black and white", "add a title that says The end"],
		["Primero silencia el primer clip y luego borra el título", "silencia el primer clip", "borra el título"],
		["まず最初のクリップをミュートして、それからタイトルを消して", "最初のクリップをミュートして", "タイトルを消して"],
		["先把第一个片段静音，然后删除标题", "把第一个片段静音", "删除标题"],
	]) assert.deepEqual(ordersIn(both), [first, second], both);
});

test("a look of the graphics is offered only where the message is about them", () => {
	const offered = (request: string) => offeredFor(request, ["editor_set_effects", "editor_set_look"]).join(",");
	assert.equal(offered("Give the last clip a vintage look"), "editor_set_effects");
	assert.equal(offered("Give the graphics a warmer look"), "editor_set_effects,editor_set_look");
	assert.equal(offered("Change the look of the video"), "editor_set_effects,editor_set_look");
});

test("when a title starts is read from the timeline, and when something is said or seen is looked for", () => {
	for (const request of ["When does the second title start?", "when does the title end", "When does the last clip start"]) assert.equal(detectFindRequest(request), null, request);
	assert.equal(detectFindRequest("When does the logo appear?")?.query, "logo");
	// "Get" fetches a clip, and gets rid of one.
	for (const request of ["can you get rid of the last clip?", "Get rid of the last clip", "get the title off the first clip"]) assert.equal(detectFindRequest(request), null, request);
	assert.equal(detectFindRequest("Can you get me the clip where she smiles")?.query, "she smiles");
	assert.equal(detectFindRequest("where does she say free shipping")?.query, "free shipping");
});

/** Three clips of 6, 4 and 8 seconds, and a title at each end. */
const A_VIDEO: TimelineClip[] = [
	{ id: "video-1", kind: "media", start: 0, duration: 6, track: "v" },
	{ id: "video-2", kind: "media", start: 6, duration: 4, track: "v" },
	{ id: "video-3", kind: "media", start: 10, duration: 8, track: "v" },
	{ id: "text-1", kind: "text", start: 0, duration: 4, track: "t", text: "Summer sale" },
	{ id: "text-2", kind: "text", start: 13, duration: 5, track: "t", text: "Order" },
];
const asFilmed = async (id: string): Promise<ClipAsItIs> => ({ inPoint: 0, outPoint: 6, speed: 1, ...(id.startsWith("video") ? { mediaType: "video" } : {}) });
/** The moves a message comes to, for what the model answers. */
const moves = async (message: string, answer: Record<string, unknown>, clips = A_VIDEO) =>
	(await plainForm("editor_edit_clip", message, clips, 18)?.steps(answer, asFilmed))?.map(({ args }) => (args.op === "move" ? `${args.clipId}@${args.time}` : `${args.op} ${args.clipId} ${args.time ?? `${args.inPoint}-${args.outPoint}`}`)).join(" ") ?? null;

test("a clip that goes to the start, to the end or beside another takes its place in the row, and the others make room", async () => {
	for (const message of ["Move the last clip to the start", "Put the last clip first", "Mueve el último clip al principio", "Mets le dernier clip au début", "Sposta l'ultima clip all'inizio", "Coloque o último clipe no início", "आखिरी क्लिप को शुरू में ले जाओ", "最後のクリップを最初に移動して", "把最后一个片段移到开头"])
		assert.equal(await moves(message, { clip: "video-3" }), "video-3@0 video-1@8 video-2@14", message);
	for (const message of ["Put the first clip at the end", "Pon el primer clip al final", "Mets le premier clip à la fin", "把第一个片段移到最后"])
		assert.equal(await moves(message, { clip: "video-1" }), "video-2@0 video-3@4 video-1@12", message);
	assert.equal(await moves("Move the title to the end", { clip: "text-1" }), "text-1@14", "a title is seen until the video ends");
	assert.equal(await moves("Move the third clip before the second one", { op: "order", clip: "video-3", where: "before", of: "video-2" }), "video-3@6 video-2@14");
	assert.equal(await moves("Put the first clip after the second", { op: "order", clip: "video-1", where: "after", of: "video-2" }), "video-2@0 video-1@4");
	// What lay between two clips lies between the two that play there now.
	const apart = A_VIDEO.map((clip) => (clip.id === "video-3" ? { ...clip, start: 12 } : clip));
	assert.equal(await moves("Move the last clip to the start", { clip: "video-3" }, apart), "video-3@0 video-1@8 video-2@16");
	for (const message of ["Move the title to the start of the second clip", "Move the title to 5 seconds", "Move the title to the top"]) assert.match(plainForm("editor_edit_clip", message, A_VIDEO, 18)?.lines ?? "", /^ONE of these/, message);
});

test("in half is in the middle of the clip, wherever the model puts it", async () => {
	for (const message of ["Cut the last clip in half", "Split the last clip in the middle", "Parte el último clip por la mitad", "Coupe le dernier clip en deux", "Dividi l'ultima clip a metà", "Corte o último clipe ao meio", "आखिरी क्लिप को बीच से काट दो", "最後のクリップを半分に分割して", "把最后一个片段从中间剪开"])
		assert.equal(await moves(message, { op: "split", clip: "video-3" }), "split video-3 14", message);
	assert.equal(await moves("Split the last clip at 12 seconds", { op: "split", clip: "video-3", at: 12 }), "split video-3 12");
	const form = plainForm("editor_edit_clip", "Split the last clip at 12 seconds", A_VIDEO, 18);
	assert.match(form?.cannotBe?.({ op: "split", clip: "video-3", at: 4 }) ?? "", /is not in it/);
});

test("a title for the whole video is there from its start to its end", async () => {
	for (const message of ["Show the title for the whole video", "Keep the title on screen the whole time", "Muestra el título durante todo el video", "Affiche le titre pendant toute la vidéo", "Tieni il titolo per tutto il video", "Deixe o título visível o vídeo todo", "शीर्षक को पूरे वीडियो में दिखाओ", "タイトルを動画全体に表示して", "让标题在整个视频中显示"]) {
		assert.equal(toolByWords(message, 18), "editor_edit_clip", message);
		assert.equal(await moves(message, { clips: ["text-2"] }), "trim text-2 0-18", message);
	}
	assert.equal(toolByWords("Add captions for the whole video", 18), "editor_captions_from_audio");
	for (const message of ["Keep the music on for the whole video", "Show the title for 5 seconds"]) assert.equal(toolByWords(message, 18), null, message);
	assert.equal(toolByWords("Make the whole video black and white", 18), "editor_set_effects");
});

test("a fade between the clips is at every cut, and one between two of them at that one", () => {
	const lines = (message: string) => plainForm("editor_set_transition", message, A_VIDEO, 18)?.lines ?? "";
	for (const message of ["Add a fade between the clips", "Crossfade between all my clips", "Añade una transición entre los clips", "Ajoute un fondu entre les clips", "Aggiungi una dissolvenza tra le clip", "Coloque um fade entre os clipes", "क्लिप्स के बीच फेड जोड़ें", "クリップの間にフェードを入れて", "在片段之间添加淡化"])
		assert.doesNotMatch(lines(message), /"between"/, message);
	for (const message of ["Add a fade between the first and the second clip", "Fade the title in"]) assert.match(lines(message), /"between"/, message);
});

test("the middle clip is counted, and in the middle is a place in the picture", () => {
	const middle = (message: string) => readPlaces(message).named.some(({ places }) => places.includes(0));
	for (const message of ["Delete the middle clip", "Mute the first clip and the middle one", "Borra el clip del medio", "Silencia el clip de en medio", "Supprime le clip du milieu", "Elimina la clip centrale", "Apague o clipe do meio", "बीच वाली क्लिप हटाओ", "真ん中のクリップを消して", "删除中间的片段"]) assert.ok(middle(message), message);
	for (const message of ["Put the clip in the middle", "Split the clip in the middle", "Make the middle of the video slower", "Put the title in the middle of the clip", "把标题放到中间"]) assert.ok(!middle(message), message);
	const row = (count: number) => ({ tracks: [{ id: "v", type: "video", clips: Array.from({ length: count }, (_, i) => ({ id: `c${i + 1}`, kind: "media", start: i * 5, duration: 5 })) }] });
	assert.match(clipsByPlace("Delete the middle clip", row(3)).line, /the middle clip is c2/);
	assert.deepEqual(clipsByPlace("Delete the middle clip", row(4)), { line: "" }, "none of four is in the middle, and none is missing");
});

test("a complaint is the order it means", () => {
	const orders: Array<[string, string]> = [
		["The sound of the second clip is too loud", "Make the sound of the second clip quieter"],
		["It's too loud", "Make it quieter"],
		["I think the title is a bit too small", "Make the title a bit bigger"],
		["The first clip is too long and the last one is too dark", "Make the first clip shorter and make the last one brighter"],
		["The title is too small. Make it red.", "Make the title bigger. Make it red."],
		["El título es demasiado pequeño", "Haz el título más grande"],
		["Le son du deuxième clip est un peu trop fort", "Rends le son du deuxième clip un peu moins fort"],
		["L'ultima clip è troppo lunga", "Rendi l'ultima clip più corto"],
		["O som está alto demais", "Deixe o som mais baixo"],
		["The crossfades should not be so long", "Make the crossfades shorter"],
		["The zoom shouldn't be so fast", "Make the zoom slower"],
		["Don't make the title so big", "Make the title smaller"],
		["The music must not be so loud in the last clip", "Make the music quieter in the last clip"],
		["शीर्षक बहुत छोटा है", "शीर्षक को बड़ा कर दो"],
		["タイトルが小さすぎる", "タイトルを大きくして"],
		["第二个片段的声音太大了", "把第二个片段的声音调小一点"],
		// Beside the order that settles it, it is the reason.
		["Delete the last clip, it is far too dark", "Delete the last clip"],
		["Speed up the first clip, it's too slow", "Speed up the first clip"],
		["Make the title bigger, it is too small, and mute the last clip", "Make the title bigger, and mute the last clip"],
		["Make the title red, it is too small", "Make the title red, make it bigger"],
		["Mute the last clip, the music is too loud", "Mute the last clip, make the music quieter"],
		["The last clip is too dark. Delete the title.", "Make the last clip brighter. Delete the title."],
	];
	for (const [said, order] of orders) assert.equal(asAnOrder(said), order);
	for (const other of ["Is the title too small?", "The app is too slow", "The title is too far left", "Too loud", 'Add a title that says "This is too long"', "El título es muy bonito", "Make the title bigger", "This is too good to be true",
		// The order is there already, and half of two complaints as an order would ask for more of the other.
		"The title is too small, make it bigger", "The last clip is too dark. Delete it.", "El título es muy pequeño, hazlo más grande", "The first clip is too long and too dark", "Le titre est trop petit et trop clair"]) assert.equal(asAnOrder(other), null, other);
	openTheEditor();
	assert.equal(intentByWords(asAnOrder("The title is too small") ?? ""), null, "sorted as an edit by its words already");
});

test("a question about a clip is no order to cut one, and an order in the asking form is one", () => {
	openTheEditor();
	for (const message of ["Which clip is the longest?", "What does the second clip show?", "How long is the last clip?", "Is there any text on the last clip?"]) assert.notEqual(intentByWords(message), "edit", message);
	assert.equal(intentByWords("Which clip is the longest?"), "question");
	for (const message of ["Can you shorten the whole thing to 12 seconds?", "Could you duplicate the title?", "Can you flip the picture?"]) assert.equal(intentByWords(message), "edit", message);
	assert.deepEqual(stretchesIn("Can you shorten the whole thing to 12 seconds?", 18), [{ start: 12, end: 18 }]);
});

test("a question about a clip is told which titles are over it", () => {
	const told = titlesOverClips(A_VIDEO).split("\n");
	assert.deepEqual(told, ['On the picture while video-1 plays: text-1 "Summer sale".', "On the picture while video-2 plays: no title.", 'On the picture while video-3 plays: text-2 "Order".']);
	for (const message of ["Is there any text on the last clip?", "What is on screen in the second scene?", "¿Qué texto hay en el último clip?"]) assert.ok(namesClips(message), message);
	assert.ok(!namesClips("What does the second title say?"));
});

test("a reply says which clip in words", () => {
	const same = (id: string) => id;
	assert.equal(idsInWords("The longest clip is video-3, which lasts 8 seconds.", A_VIDEO, same), "The longest clip is the last clip, which lasts 8 seconds.");
	assert.equal(idsInWords("Clip video-2 is muted now. text-1 is red.", A_VIDEO, same), "The second clip is muted now. The title “Summer sale” is red.");
	assert.equal(idsInWords("Your file video-2.mp4 is there.", A_VIDEO, same), "Your file video-2.mp4 is there.");
	assert.equal(idsInWords("El clip más largo es video-3.", A_VIDEO, same), "El clip más largo es video-3.", "in another language the sentence goes, as before");
});

test("'qui dit' in French names no place, and 'qui' in Italian does", () => {
	for (const message of ["Ajoute un titre à la fin qui dit Merci", "Supprime le titre qui est rouge"]) assert.ok(!saysHere(message), message);
	for (const message of ["Dividi la clip qui", "Metti qui un titolo", "Taglia qui e cancella il resto"]) assert.ok(saysHere(message), message);
	assert.deepEqual(seenInTheVideo({ text: "Merci", start: 18, duration: 2 }, "Ajoute un titre à la fin qui dit Merci", { playhead: 0, duration: 18, here: false }), { text: "Merci", start: 16, duration: 2 });
});

test("a title named by its own words is the one that changes, and only its words do", () => {
	const by = (message: string) => [toolByWords(message, 18, A_VIDEO), stepByWords("editor_set_text", message, 18, A_VIDEO)?.[0].args ?? null];
	const becomes = (text: string) => ["editor_set_text", { clipId: "text-1", text }];
	const orders: Array<[string, string]> = [
		["Change Summer sale to Winter sale", "Winter sale"],
		['Please change "Summer sale" to "Winter sale", please.', "Winter sale"],
		["replace summer sale with Winter sale.", "Winter sale"],
		["Change the title from Summer sale to Winter sale", "Winter sale"],
		["Cambia Summer sale por Rebajas de invierno", "Rebajas de invierno"],
		["Remplace Summer sale par Soldes d'hiver", "Soldes d'hiver"],
		["Sostituisci Summer sale con Saldi", "Saldi"],
		["Troque Summer sale por Promoção", "Promoção"],
		["Summer sale को Winter sale में बदलो", "Winter sale"],
		["Summer saleを冬のセールに変えて", "冬のセール"],
		["把Summer sale改成冬季促销", "冬季促销"],
	];
	for (const [message, text] of orders) assert.deepEqual(by(message), becomes(text), message);
	// A colour, or words that may be one: the model reads which.
	for (const message of ["Change Summer sale to yellow", "Change Summer sale to Black Friday", "Change Summer sale to 72 pixels"]) assert.deepEqual(by(message), ["editor_set_text", null], message);
	for (const message of ["Move Summer sale to the top", "Change the title to Winter sale", "Change the order of the clips"]) assert.deepEqual(by(message), [null, null], message);
	const twice = [...A_VIDEO, { id: "text-3", kind: "text", text: "Summer sale", start: 6, duration: 2 }];
	assert.equal(stepByWords("editor_set_text", "Change Summer sale to Winter sale", 18, twice), null, "two read so");
	const long = [{ id: "text-1", kind: "text", text: "Everything in our summer sale goes by Fri", start: 0, duration: 4 }];
	assert.equal(stepByWords("editor_set_text", "Change Everything in our summer sale goes by Fri to Sale", 18, long), null, "it goes on after what is shown");
});

test("an order without a verb has the one before it", () => {
	const split: Array<[string, string[]]> = [
		["Make the first text red and the last one blue", ["Make the first text red", "Make the last text blue"]],
		["Make the first title red, the second one green and the last one blue", ["Make the first title red", "Make the second title green", "Make the last title blue"]],
		["Put the first clip at the end and the last one at the start", ["Put the first clip at the end", "Put the last clip at the start"]],
		["Change the first title to Hello and the last one to Goodbye", ["Change the first title to Hello", "Change the last title to Goodbye"]],
		["Make the title red and the second clip black and white", ["Make the title red", "Make the second clip black and white"]],
		["Make the first clip black and white and the last one sepia", ["Make the first clip black and white", "Make the last clip sepia"]],
		["Haz el primer título rojo y el último azul", ["Haz el primer título rojo", "Haz el último título azul"]],
		["Rends le premier titre rouge et le dernier bleu", ["Rends le premier titre rouge", "Rends le dernier titre bleu"]],
		["Rendi il primo titolo rosso e l'ultimo blu", ["Rendi il primo titolo rosso", "Rendi l'ultimo titolo blu"]],
		["Deixe o primeiro título vermelho e o último azul", ["Deixe o primeiro título vermelho", "Deixe o último título azul"]],
	];
	for (const [message, orders] of split) assert.deepEqual(ordersIn(message), orders, message);
	// A place without a noun has the one of the order before it, and quoted words stay as they are.
	for (const [message, last] of [
		["Speed up the first clip and slow down the last one", "slow down the last clip"],
		["Acelera el primer clip y ralentiza el último", "ralentiza el último clip"],
		["Velocizza la prima clip e rallenta l'ultima", "rallenta l'ultima clip"],
		["पहली क्लिप तेज करो और आखिरी वाली धीमी करो", "आखिरी क्लिप धीमी करो"],
		["最初のクリップを速くして、最後のを遅くして", "最後のクリップを遅くして"],
		["Mute the first clip and trim the last 2 seconds", "trim the last 2 seconds"],
		['Mute the first clip and add "The last one"', 'add "The last one"'],
		['Delete the first title and change the last one to "The first one"', 'change the last title to "The first one"'],
		["Haz el primer título rojo y borra la última palabra", "borra la última palabra"],
	]) assert.equal(ordersIn(message).at(-1), last, message);
	for (const message of ["Make the first clip and the last one brighter", "Mute the first clip and the last one", "Make the first and the last title red", "Delete the first clip and the last title", "Put the title at the start and the last 3 seconds", "Change the title to Fix the first and the last mile", "Put Hello on the first clip and Goodbye on the last"])
		assert.deepEqual(ordersIn(message), [], message);
});

test("one trim for every clip is a trim of each, and two lengths are for a clip each", async () => {
	const form = (message: string) => plainForm("editor_edit_clip", message, A_VIDEO, 18);
	const every = "Trim one second off the end of every clip";
	assert.match(form(every)?.lines ?? "", /"op":"cutOffEnd","clips"/);
	assert.equal(await moves(every, { op: "cutOffEnd", clips: ["video-1", "video-2", "video-3"], seconds: 1 }), "trim video-1 0-5 trim video-2 0-3 trim video-3 0-7");
	assert.equal(await moves("Cut all the clips in half", { op: "split", clips: ["video-1", "video-2"] }), "split video-1 3 split video-2 8");
	assert.equal(await moves("Duplicate both titles", { op: "duplicate", clips: ["text-1", "text-2"] }), "duplicate text-1 undefined-undefined duplicate text-2 undefined-undefined");
	assert.match(form(every)?.cannotBe?.({ op: "cutOffEnd", clips: ["video-1", "video-2"], seconds: 5 }) ?? "", /^video-2 is 4 s long/);
	for (const message of ["Trim one second off the end of the last clip", "Make the first clip 3 seconds long and the second clip 2 seconds long"]) assert.match(form(message)?.lines ?? "", /"op":"cutOffEnd","clip"/, message);
	assert.equal(await moves("Trim one second off the end of the last clip", { op: "cutOffEnd", clip: "video-3", seconds: 1 }), "trim video-3 0-7");
});

test("a question about a time is told what is seen then", () => {
	const seen = (question: string) => {
		const at = askedAbout(question, 18);
		return at && seenBetween(A_VIDEO, at);
	};
	assert.equal(seen("What happens between 6 and 12 seconds?"), "From 6 to 12 s: video-2 and then video-3 plays; no title is on the picture.");
	assert.equal(seen("What is on screen at 0:14?"), 'At 14 s: video-3 plays; text-2 "Order" is on the picture.');
	assert.equal(seen("What do you see in the last 3 seconds?"), 'From 15 to 18 s: video-3 plays; text-2 "Order" is on the picture.');
	for (const question of ["¿Qué hay a los 8 segundos?", "Que voit-on à 8 secondes ?", "Cosa si vede a 8 secondi?", "O que aparece aos 8 segundos?", "8 सेकंड पर क्या है?", "8秒には何がある？", "第8秒有什么？"]) assert.equal(seen(question), "At 8 s: video-2 plays; no title is on the picture.", question);
	for (const question of ["Which clip is the longest?", "Which clips are longer than 5 seconds?", "¿Qué clips duran más de 5 segundos?", "What is on screen at 30 seconds?"]) assert.equal(seen(question), null, question);
	assert.equal(idsInWords('Between 6 and 10 seconds, the video clip with ID "video-2" is playing.', A_VIDEO, (id) => id), "Between 6 and 10 seconds, the second clip is playing.");
	assert.equal(withoutShortIds("The last clip (ID: video-3) is muted."), "The last clip is muted.");
});

const AS_TOLD = { tracks: [{ id: "t", type: "text", clips: A_VIDEO.filter(({ kind }) => kind === "text") }, { id: "v", type: "video", clips: A_VIDEO.filter(({ kind }) => kind === "media") }], textClips: A_VIDEO.filter(({ kind }) => kind === "text") };

test("a message that names what is to go, and says no more, is worked out from its words", () => {
	const goes = (message: string) => whatGoes(message, AS_TOLD, "text-1");
	for (const message of ["Delete the last clip and the title", "Borra el último clip y el título", "Supprime le dernier clip et le titre", "Elimina l'ultima clip e il titolo", "Apague o último clipe e o título", "आखिरी क्लिप और शीर्षक हटा दो", "最後のクリップとタイトルを削除して", "把最后一个片段和标题删掉", "删除最后一个片段和标题"]) {
		assert.deepEqual(goes(message), ["video-3", "text-1"], message);
		assert.equal(toolByWords(message, 18), "editor_edit_clip", message);
	}
	const orders: Array<[string, string[]]> = [
		["Delete the first two clips", ["video-1", "video-2"]],
		["Get rid of the second text", ["text-2"]],
		["Please remove the title.", ["text-1"]],
		["Delete the first and the third clip", ["video-1", "video-3"]],
		["Delete clip 2", ["video-2"]],
		["Delete the first clip, the last clip and the title", ["video-1", "video-3", "text-1"]],
		["Remove the text over the last clip", ["text-2"]],
	];
	for (const [message, ids] of orders) assert.deepEqual(goes(message), ids, message);
	// Anything more is the model's to read.
	for (const message of ["Delete the clip and the title", "Delete the last clip and all titles", "Delete everything", "Delete the first clip's sound", "Delete the last clip after 14 seconds", "Delete the fifth clip", "Delete it", "Delete the others", "Delete the titles", "Borra el primero o el último clip", "Delete the red title", "Mute the last clip", "Delete the last clip but keep the title", "Delete every clip except the first"])
		assert.equal(goes(message), null, message);
	assert.equal(whatGoes("Delete the title", AS_TOLD), null, "of two at once none is the title");
});

test("the title of a clip is a title, and its clip stays", () => {
	const words = [{ id: "text-1", kind: "text", start: 0, duration: 4 }, { id: "text-2", kind: "text", start: 6.5, duration: 3 }, { id: "text-3", kind: "text", start: 13, duration: 5 }];
	const clips = [0, 6, 12].map((start, i) => ({ id: `video-${i + 1}`, kind: "media", start, duration: 6 }));
	const state = { tracks: [{ id: "t", type: "text", clips: words }, { id: "v", type: "video", clips }], textClips: words };
	const goes = (message: string) => whatGoes(message, state, "text-1");
	const orders: Array<[string, string[]]> = [
		["Delete the title of the second clip", ["text-2"]],
		["Borra el título del segundo clip", ["text-2"]],
		["Supprime le titre du deuxième clip", ["text-2"]],
		["Elimina il titolo della seconda clip", ["text-2"]],
		["Apague o título do segundo clipe", ["text-2"]],
		["Remove the text over the last clip", ["text-3"]],
		["Delete the title of the first and the last clip", ["text-1", "text-3"]],
		["Delete the last clip and its title", ["video-3", "text-3"]],
		["Supprime le dernier clip avec son titre", ["video-3", "text-3"]],
	];
	for (const [message, ids] of orders) assert.deepEqual(goes(message), ids, message);
	// Which ones, a person would have to ask too.
	for (const message of ["Delete the second title of the last clip", "Delete the title in the first clip and the last clip", "Put the title over the last clip"]) assert.equal(goes(message), null, message);
	for (const message of ["दूसरी क्लिप का शीर्षक हटा दो", "2番目のクリップのタイトルを削除して", "删除第二个片段的标题", "Make the second clip's title red", "Move the title of the second clip up"])
		assert.match(clipsByPlace(message, state).line, /the title on the second clip is text-2/, message);
	for (const message of ["Put the title over the second clip", "Add a text over the second clip that says Hi", "दूसरी क्लिप पर शीर्षक जोड़ो"]) assert.doesNotMatch(clipsByPlace(message, state).line, /the title on/, message);
	// Of all the others: titles, and no clip.
	for (const message of ["Delete the titles of every clip except the first", "Remove the title from all clips but the first one", "Supprime le titre de tous les clips sauf le premier"]) {
		assert.deepEqual(clipsByPlace(message, state).rest, [{ others: ["text-2", "text-3"], kept: ["text-1"], besides: [], deleted: "So the title on the first clip is still there, and the titles on the other clips are deleted." }], message);
		assert.deepEqual(notNamed(message, ["video-2", "text-2"], state).only, ["video-2"], message);
	}
	assert.deepEqual(notNamed("Delete the titles of all clips", ["video-1", "text-1"], state).only, ["video-1"]);
	assert.deepEqual(notNamed("Delete the title of the second clip", ["video-2"], state).only, ["video-2"]);
});

test("a delete takes nothing that the message does not name", () => {
	const wrong = (message: string, ...ids: string[]) => [...Object.values(notNamed(message, ids, AS_TOLD)).flat(), ...ofAnotherKind(message, ids, A_VIDEO)];
	assert.deepEqual(wrong("Supprime le dernier clip et le titre", "video-2", "video-1"), ["video-2", "video-1"], "what the model wrote after it had deleted the last clip");
	assert.deepEqual(wrong("Delete the title that is too long", "video-1"), ["video-1"]);
	assert.deepEqual(wrong("Delete the last clip, it is too dark", "video-3", "text-2"), ["text-2"]);
	const fine: Array<[string, ...string[]]> = [
		["Supprime le dernier clip et le titre", "video-3", "text-1"],
		["Delete the last clip and all titles", "video-3", "text-1", "text-2"],
		["Delete every clip except the first", "video-2", "video-3"],
		["Mute the first clip and delete the others", "video-2", "video-3"],
		["Delete the clips with the dog", "video-2", "video-3"],
		["Remove the text over the last clip", "text-2"],
		["Delete it", "text-1"],
		// Named by the clip beside it.
		["Delete the clip after the first clip", "video-2"],
		["Delete the clip between the first and the last clip", "video-2"],
		["Trim the first clip and delete the next one", "video-2"],
		["Coupe le premier clip et supprime le suivant", "video-2"],
		["Elimina la clip prima dell'ultima clip", "video-2"],
		["पहली क्लिप के बाद वाली क्लिप हटा दो", "video-2"],
		["最初のクリップの次のクリップを消して", "video-2"],
		["删除第一个片段之后的片段", "video-2"],
		// What stays is named, or everything goes.
		["Keep only the first clip", "video-2", "video-3"],
		["只保留第一个片段", "video-2", "video-3"],
		["Remove the first clip and the rest", "video-2", "video-3"],
	];
	for (const [message, ...ids] of fine) assert.deepEqual(wrong(message, ...ids), [], message);
	assert.deepEqual(wrong("Delete the clip after the first clip", "video-1"), ["video-1"]);
	// A part of the clip, its sound, what lies over it.
	for (const message of ["Delete the last second of the last clip", "Delete the last clip's sound", "Borra el audio del último clip", "Supprime le son du dernier clip", "删除最后一个片段的声音", "最後のクリップの音を削除して", "Delete the logo over the last clip"])
		assert.deepEqual(notNamed(message, ["video-3"], AS_TOLD), { others: [], only: ["video-3"] }, message);
	for (const message of ["Get rid of the last clip", "Deshazte del último clip", "Débarrasse-toi du dernier clip", "Remove the last clip from the video", "Delete the last of the three clips"]) assert.deepEqual(wrong(message, "video-3"), [], message);
});

test("a step on another clip than the one the message names is asked for once more", () => {
	const others = (message: string, ...ids: string[]) => notNamed(message, ids, AS_TOLD).others;
	// "Make the last clip louder", told which one that is, went to the first.
	for (const message of ["Make the last clip louder", "Baja el volumen del último clip", "Baisse le son du dernier clip", "最後のクリップの音を消して", "把最后一个片段的声音关掉", "Match the volume of the last clip to the second clip"]) {
		assert.deepEqual(others(message, "video-1"), ["video-1"], message);
		assert.deepEqual(others(message, "video-3"), [], message);
	}
	assert.deepEqual(others("Speed up the first two clips", "video-1", "video-3"), ["video-3"]);
	// The place says where something goes, or how much.
	for (const message of ["Put the second clip over the last clip", "Make the second clip as loud as the last clip", "Crossfade from the second clip to the last clip"]) assert.deepEqual(others(message, "video-2"), [], message);
	for (const message of ["Put it over the last clip", "Make this clip as loud as the last clip", "Move the photo to the last clip", "Mets la photo sur le dernier clip"]) assert.deepEqual(others(message, "video-1"), [], message);
});

test("a question about the longest clip is told how long each is", () => {
	const alike = A_VIDEO.map((clip) => ({ ...clip, duration: 6 }));
	for (const question of ["Which clip is the longest?", "¿Cuál es el clip más largo?", "Quel est le clip le plus court ?", "Qual è la clip più lunga?", "Qual é o clipe mais curto?", "सबसे लंबी क्लिप कौन सी है?", "どのクリップが一番長い？", "哪个片段最长？"]) {
		assert.equal(howLongEach(question, A_VIDEO), "How long each clip is: video-1 6 s, video-2 4 s (the shortest), video-3 8 s (the longest).", question);
		assert.equal(howLongEach(question, alike), "All 3 clips are 6 s long: none is longer than the others.", question);
	}
	assert.equal(howLongEach("Is the first clip muted?", A_VIDEO), "");
});

test("a new title comes at the time the message says", () => {
	const at = (message: string, start: number, lasts?: number) => assert.deepEqual(whenIn(message), { start, ...(lasts ? { lasts } : {}) }, message);
	for (const message of ["Add the words at 8 seconds", "Agrega un texto en el segundo 8", "Aggiungi un titolo al secondo 8", "Adicione um texto aos 8 segundos", "8 सेकंड पर एक शीर्षक जोड़ो", "8秒にタイトルを追加して", "在第8秒添加标题"]) at(message, 8);
	for (const message of ["Add a title at 0:08 for 3 seconds", "Agrega un texto a los 8 segundos durante 3 segundos", "Ajoute un titre à 8 secondes pendant 3 secondes", "8秒から3秒間タイトルを表示して", "在8秒处添加一个标题，显示3秒", "Add a title from 8 to 11 seconds", "Add a title 3 seconds long at 8 seconds"]) at(message, 8, 3);
	assert.deepEqual(whenIn("Add a 5 second title"), { lasts: 5 });
	assert.deepEqual(whenIn("Add a title in the last 3 seconds"), {});
	const placed = (args: Record<string, unknown>, message: string) => seenInTheVideo(args, message, { playhead: 0, duration: 18, here: false });
	assert.deepEqual(placed({ text: "Limited time only", start: 4, duration: 8 }, "Add the words Limited time only at 8 seconds"), { text: "Limited time only", start: 8, duration: 5 }, "what the model wrote");
	assert.deepEqual(placed({ text: "Bye", start: 2, duration: 5 }, "Add a title that says Bye at 16 seconds"), { text: "Bye", start: 16, duration: 2 });
	// A number in its words is no time.
	assert.deepEqual(placed({ text: "Open at 8", start: 0, duration: 5 }, "Add a title that says Open at 8"), { text: "Open at 8", start: 0, duration: 5 });
});

test("a copy, new words and the size of the font are read from the words", () => {
	for (const message of ["Copy the title", "Duplicate the last clip", "Copia el título", "Duplique le premier clip", "Duplique o último clipe", "शीर्षक की नकल करो", "タイトルを複製して", "把标题复制一份"]) assert.equal(toolByWords(message, 18), "editor_edit_clip", message);
	assert.deepEqual(whatGoes("Copy the title", AS_TOLD, "text-1", true), ["text-1"]);
	assert.equal(whatGoes("Copy the title", AS_TOLD, "text-1"), null, "nothing goes");
	assert.equal(whatGoes("Copy the style of the title to the last text", AS_TOLD, "text-1", true), null);
	for (const message of ["Change the text to say Summer sale ends Sunday", "Make the title say Hello", "Cambia el título para que diga Hola", "Change le titre pour qu'il dise Bonjour", "Mude o título para dizer Olá", "タイトルを「こんにちは」に変更して", "把标题改成冬季特卖"]) assert.equal(toolByWords(message, 18), "editor_set_text", message);
	for (const message of ["Make a title that says Hello", "Move the title that says Hello to the bottom", "Change the title to the bottom", "Copy the title to the end"]) assert.equal(toolByWords(message, 18), null, message);
	// Shown the field of the font too, the model wrote five of them in it.
	const font = (message: string) => !looksNotAskedFor("editor_set_text", message).has("fontFamily");
	for (const message of ["把标题的字体改大一点", "Make the font bigger", "Change the font size to 60", "Cambia el tamaño de la letra a 60", "Agrandis la police du titre", "タイトルのフォントを大きくして"]) assert.equal(font(message), false, message);
	for (const message of ["Change the font", "Use a different font and make it larger", "Make the title font Bebas Neue and bigger", "Change the font to a handwritten one and make it bigger"]) assert.equal(font(message), true, message);
	assert.deepEqual(oneFont({ fontFamily: "Montserrat', sans-serif', 'Bebas Neue", fontSize: 58 }), { fontSize: 58, fontFamily: "Montserrat" });
	assert.deepEqual(oneFont({ fontFamily: "Bebas Neue" }), { fontFamily: "Bebas Neue" });
	// "It" is the title of the step before.
	const tools = ["editor_set_text", "editor_set_props", "editor_set_mask", "editor_set_effects"];
	assert.deepEqual(offeredFor("make it yellow", tools, true), ["editor_set_text"]);
	assert.deepEqual(offeredFor("make it yellow", tools), tools);
	assert.deepEqual(offeredFor("Put a black box behind the title", tools), ["editor_set_text"]);
	assert.deepEqual(offeredFor("make it bigger", tools, true), ["editor_set_text", "editor_set_props", "editor_set_mask"]);
});

test("\"cut here\" cuts where the playhead stands, and asks nothing", () => {
	const cut = (message: string, screen: { playhead?: number; selected?: string[] } = { playhead: 8 }) => stepByWords("editor_edit_clip", message, 18, A_VIDEO, screen)?.[0].args ?? null;
	const under = A_VIDEO.filter(({ kind, start = 0, duration = 0 }) => kind === "media" && start < 8 && start + duration > 8).map(({ id }) => id);
	assert.equal(under.length, 1);
	for (const message of ["cut here", "Cut it here", "split here please", "Split the clip at the playhead", "make a cut here", "corta aquí", "Coupe-le ici", "taglia qui", "Corte aqui", "यहाँ काटो", "ここで切って", "ここでカットして", "在这里切开", "从这里剪开"]) {
		assert.equal(toolByWords(message, 18, A_VIDEO), "editor_edit_clip", message);
		assert.deepEqual(cut(message), { op: "split", clipId: under[0], time: 8 }, message);
	}
	// More is wanted, or something else.
	for (const message of ["cut everything from here", "cut here and delete the rest", "delete everything after here", "add a title here", "cut the first clip here", "cut out what is here", "split the second clip at 8 seconds"]) assert.equal(cut(message), null, message);
	assert.equal(cut("cut here", { playhead: 0 }), null, "nothing plays before it");
	const titles = A_VIDEO.filter(({ kind, start = 0, duration = 0 }) => kind === "text" && start < 1 && start + duration > 1).map(({ id }) => id);
	assert.deepEqual(cut("cut here", { playhead: 1, selected: titles.slice(0, 1) })?.clipId, titles[0], "what is selected");
});

test("a mirrored clip is mirrored, and stays so when it grows", async () => {
	for (const message of ["mirror the first clip", "Flip the last clip", "flip the first clip horizontally", "add a mirror effect to the last clip", "refleja el primer clip", "Mets le premier clip en miroir", "Retourne le premier clip horizontalement", "Specchia l'ultimo clip", "Espelhe o primeiro clipe", "पहली क्लिप को मिरर करो", "最初のクリップを左右反転して", "把第一个片段水平翻转"]) {
		assert.equal(toolByWords(message, 18, ROW), "editor_set_props", message);
		openTheEditor();
		assert.equal(aboutTheOpenVideo(message), true, message);
	}
	for (const message of ["flip the clip upside down", "flip the order of the clips", "flip the first and last clips", "delete the part where she looks in the mirror", "Make the video vertical", "mirror the title"]) assert.equal(toolByWords(message, 18, ROW), null, message);
	assert.deepEqual(await does("editor_set_props", "Mirror the first clip", { clips: ["v1"] }, { transform: { scale: { x: 1, y: 1 } } }), [{ clipId: "v1", scaleX: -1, scaleY: 1 }]);
	assert.deepEqual(await does("editor_set_props", "Flip the first clip vertically", { clips: ["v1"] }, { transform: { scale: { x: 0.5, y: 0.5 } } }), [{ clipId: "v1", scaleX: 0.5, scaleY: -0.5 }]);
	assert.deepEqual(await does("editor_set_props", "Mirror the first clip", { clips: ["v1"] }, { transform: { scale: { x: -1, y: 1 } } }), [{ clipId: "v1", scale: 1 }], "back again");
	assert.deepEqual(await does("editor_set_props", "Make the first clip half as big", { clips: ["v1"], size: 0.5 }, { transform: { scale: { x: -1, y: 1 } } }), [{ clipId: "v1", scaleX: -0.5, scaleY: 0.5 }]);
	// The transform of a drawn logo counts in units of its own.
	assert.deepEqual(await does("editor_set_props", "Make the logo twice as big", { clips: ["v1"], size: 2 }, { scale: { x: 0.2, y: 0.2 }, transform: { scale: { x: 2.16, y: 2.16 } } }), [{ clipId: "v1", scale: 0.4 }]);
	// A layout has a size of its own.
	assert.deepEqual(await does("editor_set_props", "Put the first clip in the top right corner", { clips: ["v1"], place: "top right" }, { transform: { scale: { x: 1, y: 1 } } }), [{ clipId: "v1", pipPreset: "top-right" }]);
});

test("a title in capitals keeps its own words", () => {
	const letters = (message: string) => otherLetters(message)?.letters ?? null;
	for (const message of ["make both titles uppercase", "make the title all caps", "put the title in capital letters", "change the title to uppercase", "Pon el título en mayúsculas", "Mets les titres en majuscules", "Metti il titolo in maiuscolo", "Coloque o título em maiúsculas", "शीर्षक को बड़े अक्षरों में करो", "タイトルを大文字に変えて", "把标题改成大写", "Change Summer sale to uppercase"]) {
		assert.equal(letters(message), "upper", message);
		assert.equal(toolByWords(message, 18, A_VIDEO), "editor_set_text", message);
		assert.equal(stepByWords("editor_set_text", message, 18, A_VIDEO), null, message);
	}
	assert.equal(letters("make the last title lowercase"), "lower");
	assert.deepEqual(otherLetters("make the title uppercase and red"), { letters: "upper", alone: false });
	// New words, or some of the letters.
	for (const message of ["capitalize the first letter of each word", "Start each word with a capital letter", "Add a title in all caps that says Hello", "Change the title to say HELLO in capital letters", 'Change the title to "BIG SALE" in capital letters', "Make the title red"]) assert.equal(letters(message), null, message);
	assert.deepEqual(stepByWords("editor_set_text", "Change Summer sale to CAPITAL DEALS", 18, A_VIDEO)?.[0].args.text, "CAPITAL DEALS");
	assert.deepEqual([inLetters("Été 20% off", "upper"), inLetters("SALE", "lower")], ["ÉTÉ 20% OFF", "sale"]);
	// "All caps" is one title in capitals.
	assert.equal(asksForSeveral(withoutAllLetters("make the title all caps")), false);
	assert.equal(asksForSeveral(withoutAllLetters("make all titles uppercase")), true);
	assert.equal(isAllOfIt("make the title all caps", [{ tool: "editor_set_text", args: { clipId: "t1", text: "SUMMER SALE" } }], { words: A_VIDEO }), true);
});

test("for an order nothing is merely read", () => {
	const tools = ["editor_get_clip", "editor_set_props"];
	for (const message of ["mirror the first clip", "Turn the second clip upside down", "Haz el primer clip más grande"]) assert.deepEqual(offeredFor(message, tools), ["editor_set_props"], message);
	for (const message of ["Show me the settings of the last clip", "What is the volume of the last clip?"]) assert.deepEqual(offeredFor(message, tools), tools, message);
});

test("an order put as a question is the order", () => {
	assert.deepEqual(["Can you get rid of the last clip?", "could you please remove the title", "Can you mute the first clip?", "Would you make the title red?"].map(askedPolitely), ["get rid of the last clip", "remove the title", "mute the first clip", "make the title red"]);
	// These ask, or are orders as they are.
	for (const message of ["Can you see the title?", "Can you tell me how long the video is?", "Can you edit videos?", "What can you do?", "Delete the last clip"]) assert.equal(askedPolitely(message), null, message);
	assert.equal(toolByWords(askedPolitely("Can you delete the last clip?") ?? "", 18, A_VIDEO), "editor_edit_clip");
});

test("polite questions of the other languages are orders too, and what can be done at all is asked", () => {
	openTheEditor();
	const orders: Array<[string, string]> = [
		["¿Puedes quitar el título?", "quitar el título"], ["¿Podrías hacer el título más grande?", "hacer el título más grande"], ["Peux-tu supprimer le titre ?", "supprimer le titre"],
		["Pourriez-vous, s'il vous plaît, enlever le titre ?", "enlever le titre"], ["Puoi togliere il primo titolo?", "togliere il primo titolo"], ["Você pode apagar o título?", "apagar o título"],
		["タイトルを消してもらえますか？", "タイトルを消して"], ["能把标题删掉吗？", "把标题删掉"], ["你能不能把标题放大", "把标题放大"], ["把标题改成红色好吗？", "把标题改成红色"], ["क्या आप शीर्षक हटा सकते हैं?", "शीर्षक हटा दो"],
	];
	for (const [message, order] of orders) assert.deepEqual([askedPolitely(message), intentByWords(order)], [order, "edit"], message);
	for (const message of ["¿Puedes hacer un video nuevo?", "¿Puedes añadir subtítulos a un video?", "Tu peux traduire des vidéos ?", "¿Puedes publicar el video en Instagram?", "Puoi dirmi quanto dura il video?", "Pode explicar como cortar?", "教えてもらえますか？", "你能做什么？", "能告诉我视频多长吗？", "क्या तुम मुझे बता सकते हो?"])
		assert.equal(askedPolitely(message), null, message);
	assert.deepEqual(["Quitar el título", "Supprimer le titre"].map(intentByWords), ["edit", "edit"]);
});

test("asked about the thing itself, an order is an order, and what the app can do is asked", () => {
	openTheEditor();
	for (const [message, order] of [
		["Can the title be bigger?", "make the title bigger"], ["Can the last clip be muted?", "mute the last clip"], ["Can the title have a shadow?", "give the title a shadow"], ["Can the title lose its shadow?", "make the title lose its shadow"], ["Hey, can the music be quieter please?", "make the music quieter"], ["Can it be louder?", "make it louder"],
		["¿El título puede ser más grande?", "haz el título más grande"], ["¿Puede el título ser rojo?", "haz el título rojo"], ["Est-ce que le titre peut être rouge ?", "rends le titre rouge"], ["Il titolo può essere più grande?", "rendi il titolo più grande"], ["O título pode ficar maior?", "deixe o título maior"],
		["क्या शीर्षक बड़ा हो सकता है?", "शीर्षक को बड़ा करो"], ["タイトルをもっと大きくできますか？", "タイトルをもっと大きくして"], ["标题能大一点吗？", "让标题大一点"], ["标题可以变成红色吗？", "让标题变成红色"],
	]) assert.equal(askedPolitely(message), order, message);
	for (const message of [
		"Can the video be longer than 10 minutes?", "Can the video be exported in 4K?", "Can titles have shadows?", "Can a title be animated?", "Can I make the title bigger?", "Can the captions be exported?", "Can the title be seen on a phone?", "Should the title be bigger?", "What can the title be?",
		"¿Se puede exportar en 4K?", "¿Qué puede ser el título?", "動画を長くできますか？", "视频可以多长？",
	]) assert.equal(askedPolitely(message), null, message);
});

test("a wish about what is on the video is an edit, and one about the app or what somebody wants to know is not", () => {
	openTheEditor();
	// "To add a shadow to the title … use the text shadow feature in your design tool": the answer to the first (Qwen3 4B, 2026-12-31).
	for (const message of [
		"The title needs a shadow, it's not readable", "The title should be red", "The title has to be bigger", "The video needs captions", "There should be a crossfade between the clips", "I'd like the title bigger", "We need a crossfade between the clips",
		"El título necesita una sombra", "El título debería ser rojo", "Le titre a besoin d'une ombre", "Il titolo dovrebbe essere rosso", "O título precisa de uma sombra", "शीर्षक लाल होना चाहिए", "タイトルに影が必要", "标题应该是红色",
		"आखिरी क्लिप पर ट्रांज़िशन नहीं चाहिए", "クリップの切り替え効果はいらない", "The transitions look cheap",
	]) assert.equal(intentByWords(message), "edit", message);
	for (const message of [
		"The app needs an update", "I need a logo for my company", "Necesito un logo para mi empresa", "My plan should be cheaper", "Should the title be bigger?", "I want to know how long the last clip is", "I want to see the title", "I need to export the video", "Do I need a title?", "How should the title look?", "Quiero saber cuánto dura el clip", "Je voudrais savoir la durée du clip", "タイトルの色を知りたい",
		"The title looks great", "I want a video about dogs", "Isn't the title a bit small?",
	]) assert.notEqual(intentByWords(message), "edit", message);
	assert.equal(intentByWords("Isn't there a zoom on the last clip?"), "question");
});

test("a clip is blurred, not its background, unless that is named", () => {
	const looks = (message: string) => (plainForm("editor_set_effects", message, A_VIDEO, 18)?.schema as { properties: { look: { enum: string[] } } }).properties.look.enum.filter((look) => look.startsWith("blur"));
	assert.deepEqual(["Blur the first clip", "Desenfoca el fondo del primer clip", "Blur what is behind her"].map(looks), [["blur"], ["blur the background"], ["blur the background"]]);
});

test("shorter or longer by a number of seconds", async () => {
	const second = (message: string) => plainForm("editor_edit_clip", message, A_VIDEO, 18)?.steps({ clips: ["video-2"] }, async () => null);
	const four = await second("make the second clip 2 seconds shorter");
	assert.equal(four?.[0].args.op, "trim");
	for (const message of ["the second clip should be shorter by 2 seconds", "el segundo clip debe ser más corto en 2 segundos", "le deuxième clip doit être plus court de 2 secondes"]) assert.deepEqual([toolByWords(message, 18, A_VIDEO), await second(message)], ["editor_edit_clip", four], message);
	assert.deepEqual(await second("make the second clip longer by 1 second"), await second("make the second clip 1 second longer"));
});
