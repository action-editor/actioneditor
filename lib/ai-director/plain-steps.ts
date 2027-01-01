/**
 * Steps a small model gets wrong in the editor's own terms, asked in the words of the person, for a signed-in
 * person's open video (open-video.ts): the model names the clip and what is wanted, the app works out the call.
 *
 * "Make the last clip 3 seconds long" is a trim between two points of the source, "black and white" a filter with a
 * saturation of 0, "vertical for TikTok" a ratio. Qwen3 4B trimmed to seconds of the timeline, keyed out a green that
 * was not there and set 16:9, and said each time that it was done (2026-12-30).
 *
 * Pure. agent-loop.ts asks the question and runs the calls. What none of this covers is asked with the tool's own
 * fields, as before.
 */

import { cutByWords, cutsAsSaid, IN_HALF } from "./a-cut";
import { looksIn } from "./asked-looks";
import { captionsForm, changesTheCaptions, wantsCaptions } from "./caption-steps";
import { titlesOff } from "./title-times";
import type { RunOfClips } from "./clip-places";
import { clipsOn, saysThisClip } from "./clips-on";
import type { Stretch } from "./closing-up";
import { coloursNamed } from "./colour-words";
import { addsASound, asksForASound } from "./add-sound";
import { type Emphasis, emphasisAsked } from "./emphasis";
import { A_BACKGROUND, lookTakenOff, looksNamed, looksNotWanted, namesALook, saysMoreOfIt, strengthsSaid, toolOfTheEdit } from "./edit-words";
import { looksMeant } from "./look-direction";
import { type Filter, LOOK_NAMES, STRENGTHS, withLook } from "./looks";
import { ONE_LIKE_SEVERAL, ONLY_ON } from "./open-video-questions";
import { PLEASE } from "./phrasing";
import { saysHere, saysThis } from "./pointed-at";
import { doneToTheRest, partOf, restOfAClip, saysATime, shareIn, timeIsUnclear, withoutItsTime } from "./part-of-time";
import { namesWhatGoes, readPlaces, saysEvery, saysOnly } from "./place-words";
import { asAsked, lengthAsked, louderOrQuieter, secondsMore } from "./present-values";
import { A_NEW_VIDEO, BESIDE_ANOTHER, cutsSilences, FADES, isASoundTrack, LOUDNESS, MORE_OF_THE_SOUND, MUSIC, mutesByName, NARRATION, oneSound, SOUND_WORDS, soundTracksNamed, soundWanted, wantsNoSound, withoutTheMute } from "./sound-words";
import { effectStays, sparedOn } from "./spared";
import { DELETES, stretchesIn } from "./stretch-of-time";
import { isOnLetters, otherLength, type TakenOff, takenOff, toolForIt, withoutIt } from "./taken-off";
import { A_TEXT } from "./text-or-clip";
import { changesItsWords, namedByItsWords, namesATypo, otherLetters, writesNewWords } from "./title-words";
import { anyOf, plain, saidWords } from "./translate-request";
import { turnedRound, whatToDo } from "./turned-round";

export interface Step {
	tool: string;
	args: Record<string, unknown>;
	/** What it does, for the questions after it: the call itself says "saturation 0". */
	says?: string;
	/** For a part of the time alone: a cut, or the edit of what plays on that track at `at` once the cuts are made (part-in-time.ts). */
	ofAPart?: boolean;
	at?: { time: number; track?: string };
	/** It makes room for a longer clip or a new one: the message did not move it (closing-up.ts). */
	room?: Room;
}
/** Time that is put in: what starts there or later moves back, but not the clip that needs the room (`under`). */
export type Room = ReadonlyArray<{ at: number; by: number; under?: string }>;

/** A clip on the timeline, with the track it is on. */
export interface TimelineClip {
	id: string;
	kind?: string;
	text?: string;
	start?: number;
	duration?: number;
	track?: string;
	/** The kind of its track, and the file on a track for sound. */
	on?: string;
	name?: string;
}

/** The parts of what `editor_get_clip` answers that are read here. */
export interface ClipAsItIs {
	inPoint?: unknown;
	outPoint?: unknown;
	speed?: unknown;
	mediaType?: unknown;
	volume?: unknown;
	effects?: unknown;
	transform?: Record<string, unknown>;
	/** Of an SVG clip: its size as editor_set_props takes it, which its transform is not. */
	scale?: unknown;
}

type ReadClip = (clipId: string) => Promise<ClipAsItIs | null>;

export interface PlainForm {
	/** In the question, in place of the tool's fields. */
	lines: string;
	schema: Record<string, unknown>;
	/** "Louder" is from the present number: it goes with the question (present-values.ts). */
	fromNow?: boolean;
	/** What is wrong with an answer that cannot be done. The model is told, and writes another. */
	cannotBe?: (answer: Record<string, unknown>) => string | undefined;
	/** The app's own text to answer with where nothing is to be done. */
	asksBack?: (answer: Record<string, unknown>) => "director.noSuchSound" | "director.failed" | undefined;
	/** The calls it comes to. Null: this needs the tool's own fields. */
	steps: (answer: Record<string, unknown>, read: ReadClip) => Promise<Step[] | null>;
}

/** "Every clip", "both titles", "all of them", "the first and the third". */
const SEVERAL = anyOf(
	"all|every|each|both|everything|them|these|those|others?|clips|titles|texts|captions|pictures|images|photos|videos|scenes|shots|headings",
	"tod[oa]s?|cada|amb[oa]s|otr[oa]s|titulos|textos|fotos|imagenes",
	"tou(?:te)?s|chaque|les deux|autres|titres|textes",
	"tutt[ie]|ogni|entramb[ie]|altr[ie]|titoli|testi|immagini",
	"clipes|imagens|outr[oa]s",
	"सभी|सब|हर|दोनों|すべて|全|各|両|どちらも|每|所有|都|两个|兩個",
);
const PLACES_NAMED = /\b(?:first|second|third|fourth|fifth|last|\d+(?:st|nd|rd|th)?)\b.*\b(?:and|&)\b.*\b(?:first|second|third|fourth|fifth|last|\d+(?:st|nd|rd|th)?)\b/;
export const asksForSeveral = (request: string): boolean => {
	const words = saidWords(request).replace(ONE_LIKE_SEVERAL, " ");
	return SEVERAL.test(words) || PLACES_NAMED.test(words);
};

/** Of no clip in particular: "Speed up the whole video", "Mute the video". */
const THE_VIDEO = anyOf(
	"(?:the|this|my|our) (?:whole |entire |full )?(?:video|movie|film)|everything",
	"(?:el|este|mi) video|todo",
	"(?:la|cette|ma) video|tout",
	"(?:il|questo|mio) video|tutto",
	"(?:o|este|meu) video|tudo",
	"(?:पूरे|पूरा|सारे|सारा) वीडियो|(?:動画|ビデオ)全体|全体の?(?:動画|ビデオ)|(?:整个|整個|全部|整段)(?:视频|視頻|影片)",
);
const A_CLIP = anyOf("clips?|clipes?|pictures?|photos?|images?|shots?|scenes?|footage|foto(?:s|grafias?)?|imagen(?:es)?|imagem|imagens|immagin[ie]|escenas?|scen[ae]|cenas?", "क्लिप|फोटो|तस्वीर|クリップ|写真|画像|片段|剪辑|剪輯|图片|圖片|照片");
const ANY_VIDEO = anyOf("videos?|movies?|films?|reels?|filme?s?|peliculas?", "वीडियो|動画|ビデオ|视频|視頻|影片");
/** Something in the video, or a part of it: "Lower the music in the video", "Slow down the end of the video" were done to all of it (2026-12-30). */
const NOT_ALL_OF_IT = anyOf(
	"music|songs?|soundtrack|voices?|voice ?overs?|narrat\\w*|speech|titles?|texts?|headings?|captions?|subtitles?|logos?|stickers?|watermarks?|faces?|person|people|sky|ends?|ending|beginning|start|opening|intro|outro|half|halves|middle|parts?|section|bit|seconds?|secs?|minutes?|first|last|second|rest",
	"musica|canci?on(?:es)?|voz|narracion|titulos?|textos?|subtitulos?|caras?|personas?|final|fin|principio|inicio|comienzo|mitad|medio|partes?|segundos?|minutos?|primer\\w*|ultim\\w*|resto",
	"musique|chansons?|voix|titres?|textes?|sous titres?|visages?|debut|commencement|moitie|milieu|parties?|secondes?|minutes?|premier\\w*|dernier\\w*|reste",
	"canzon[ei]|voc[ei]|narrazione|titol[oi]|test[oi]|sottotitoli|volt[oi]|fine|meta|mezzo|part[ei]|second[oi]|minut[oi]|prim[oaie]|musicas?|cancao|legendas?|rostos?|fim|comeco|metade|meio|primeir\\w*",
	"संगीत|गाना|आवाज के|शीर्षक|टाइटल|कैप्शन|चेहर|अंत|शुरु|आध|हिस्स|भाग|सेकंड|मिनट|पहल|आखिर|音楽|曲|BGM|bgm|ナレーション|声(?!音)|タイトル|字幕|テロップ|顔|最後|最初|冒頭|末尾|半分|前半|後半|部分|秒|音乐|音樂|歌|配音|旁白|标题|標題|人脸|脸|臉|开头|開頭|结尾|結尾|最后|前半|后半|後半|一半",
);
/** "The volume of the video" is all of it, "the faces in the video" are not. */
const IN_IT = /(?<what>[\p{L}\p{M}\p{N}]+) (?:of|in|from|at|on|within|inside|del?|de la|du|dans(?: la)?|en|della?|nel|do|da|no|na)(?: (?:the|el|la|il|o|l))?$/u;
const ALL_HAS_IT = /^(?:volume|sound|audio|noise|speed|pace|tempo|brightness|contrast|saturation|colou?rs?|look|quality|opacity|background|all|whole|out|off|volumen|sonido|ruido|velocidad|brillo|contraste|saturacion|color(?:es)?|fondo|son|bruit|vitesse|luminosite|couleurs?|fond|suono|rumore|velocita|luminosita|contrasto|saturazione|colori?|sfondo|som|barulho|velocidade|brilho|saturacao|cor(?:es)?|fundo|todo|todos|tout|tutto|tudo)$/;
const BEHIND_IT = /^ ?(?:の|的|के|का|की) ?(?!(?:音(?!楽|乐|樂)|ボリューム|速|スピード|色|明る|コントラスト|彩度|背景|ノイズ|声音|聲音|噪|亮度|对比|對比|饱和|颜色|顏色|रंग|गति|स्पीड|आवाज|ब्राइटनेस|चमक|बैकग्राउंड))/u;
/**
 * The clips of "the whole video" for a tool that is used on clips. Asked to speed it up, the model named the first
 * (2026-12-30). Null: the message names a clip or another part of it, or the tool is not for clips.
 */
export function wholeVideo(tool: string, request: string, clips: ReadonlyArray<TimelineClip & { on?: string }>): string[] | null {
	const words = saidWords(request);
	const found = ONLY_ON[tool] === "media" || (tool === "editor_set_props" && mirrors(request)) ? THE_VIDEO.exec(words) : null;
	if (!found || turnedRound(request) || A_CLIP.test(words) || NOT_ALL_OF_IT.test(words) || readPlaces(request).named.length > 0) return null;
	const inIt = IN_IT.exec(words.slice(0, found.index).trimEnd())?.groups?.what;
	if ((inIt && !ALL_HAS_IT.test(inIt)) || BEHIND_IT.test(words.slice(found.index + found[0].length))) return null;
	// Its sound is that of the music too. Music that is played faster is another matter.
	const ids = clips.filter(({ kind, on }) => kind === "media" && (tool === "editor_set_audio" || on !== "audio")).map(({ id }) => id);
	return ids.length ? ids : null;
}

/** "The picture is too dark" is no photo, where none is there. */
const ITS_PICTURE = anyOf("(?:the |my |our |this )?(?:footage|picture|image)|la (?:imagen|image)|l (?:image|immagine)|a imagem", "画面|画質|画质|畫面|画像");
/**
 * A look for no clip in particular is for the selected one, and else for all of the footage. "The colors look washed
 * out" was put right in the first clip alone, and that told of the video (Qwen 3.5 4B, 2026-12-31). `before`: what was
 * said before it, for "it". Null: the model says for which.
 */
export function lookOfTheVideo(tool: string, request: string, clips: ReadonlyArray<TimelineClip & { on?: string }>, { selected = [], playhead = 0 }: { selected?: readonly string[]; playhead?: number }, before = ""): string[] | null {
	const moves = tool === "editor_set_props" && emphasisAsked(request) !== null;
	if (!(moves || (tool === "editor_set_effects" && !turnedRound(request))) || saysHere(request)) return null;
	const words = clips.some(({ on }) => on === "image") ? saidWords(request) : saidWords(request).replace(ITS_PICTURE, " ");
	if (A_CLIP.test(words) || NOT_ALL_OF_IT.test(words) || A_BACKGROUND.test(words) || [request, before].some((one) => readPlaces(one).named.length > 0 || saysThisClip(one))) return null;
	const footage = clips.filter(({ kind, on }) => kind === "media" && on !== "audio" && on !== "background").map(({ id }) => id);
	const chosen = footage.filter((id) => selected.includes(id));
	if (chosen.length) return chosen;
	// "It" can be the title that is selected.
	return footage.length > 0 && !(saysThis(request) && (playhead > 0 || selected.length > 0)) ? footage : null;
}

/** Those of `ids` that are clips where the message names titles alone, or titles where it names clips alone. */
export function ofAnotherKind(request: string, ids: readonly string[], clips: readonly TimelineClip[]): string[] {
	const words = saidWords(request);
	const [titles, footage] = [A_TEXT.test(words), namesClips(request)];
	const wrong = titles === footage ? "" : titles ? "media" : "text";
	return ids.filter((id) => clips.find((one) => one.id === id)?.kind === wrong);
}

/** The message is about clips, and not about titles alone. */
export const namesClips = (request: string): boolean => A_CLIP.test(saidWords(request)) || readPlaces(request).named.some(({ kind }) => kind !== "title");

export const namesATitle = (request: string): boolean => A_TEXT.test(saidWords(request));
/** It names a clip, a title, the music: not all that is there. */
export const namesSomethingInIt = (request: string): boolean => A_CLIP.test(saidWords(request)) || NOT_ALL_OF_IT.test(saidWords(request));

/** "Mute all the clips", "make the clips quieter": all of them, and nothing else is said but what their sound is to do. */
export const meansTheirSound = (request: string): boolean =>
	A_CLIP.test(saidWords(request)) && asksForSeveral(request) && !readPlaces(request).named.length && (saysOnly(request, SOUND_WORDS) || toolOfTheEdit(request) === "editor_set_audio");

/** More than this would push the question itself out of what the model can read: any id then, as before. */
const MOST_NAMED = 60;

function clipField(clips: readonly TimelineClip[]): Record<string, unknown> {
	return { type: "string", ...(clips.length && clips.length <= MOST_NAMED ? { enum: clips.map(({ id }) => id) } : {}) };
}
const clipsField = (clips: readonly TimelineClip[], several: boolean) => ({ type: "array", items: clipField(clips), minItems: 1, maxItems: several ? Math.max(1, Math.min(MOST_NAMED, clips.length)) : 1 });
const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const listOf = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === "string" && !!id))];
const number = (value: unknown, otherwise = 0) => (typeof value === "number" && Number.isFinite(value) ? value : otherwise);
const rounded = (value: number) => Math.round(value * 1000) / 1000;

/** The shape a message wants the picture in, as a ratio. */
export function shapeIn(request: string): string | null {
	const words = saidWords(request);
	const ratio = /(?<!\d)(9|16|1|4|3|2|21) ?[:：x/] ?(16|9|1|5|4|3|2)(?!\d)/.exec(words);
	if (ratio) return `${ratio[1]}:${ratio[2]}`;
	const shapes: Array<[string, RegExp]> = [
		["9:16", anyOf("vertical\\w*|portrait|upright|tik ?tok|reels?|shorts|stor(?:y|ies)|retrato|verticale?s?|historias?", "वर्टिकल|खड़ा|खडा|लंबवत|縦|竖|豎|直式|纵向|縱向")],
		["1:1", anyOf("square[ds]?|cuadrad\\w*|carree?s?|quadrat\\w*|quadrad\\w*", "चौकोर|वर्गाकार|स्क्वायर|正方|スクエア|方形")],
		["16:9", anyOf("horizontal\\w*|landscape|wide ?screen|apaisad\\w*|paysage|orizzontal\\w*|paisagem", "हॉरिजॉन्टल|横|橫")],
	];
	const named = shapes.filter(([, pattern]) => pattern.test(words));
	return named.length === 1 ? named[0][0] : null;
}

/** A name for the video, or a resolution beside the shape. */
const MORE_THAN_A_SHAPE = anyOf("(?:re)?nam(?:e|ed|ing)|call(?:ed)?|title[ds]?|\\d{3,}p?|[248]k|fps|frames?|resolution|resolucion|risoluzione|resolucao|nombre|nom|nome|renomm\\w*|rinomin\\w*|renome\\w*", "\\d{3}|नाम|名前|解像度|名称|名稱|命名|分辨率|解析度");

/** "Delete the second half", "cut the last third of the video": nothing else is said. */
const TAKES_IT_OUT = new RegExp(`^(?:(?:please|now|just|por favor|per favore|de|do|da|du|del) )*(?:${"delete|cut(?: (?:out|off|away))?|remove|trim(?: off)?|erase|chop(?: off)?|drop|get rid of|take (?:out|off|away)|borra|elimina|quita|corta|recorta|supprime[zr]?|coupe[zr]?|enleve[zr]?|retire[zr]?|taglia|togli|rimuovi|cancella|apague|remova|corte|exclua|tire"})$|^(?:को |का |を|は|把|将|將)?(?:(?:हटा|काट|मिटा|डिलीट|निकाल)\\S*(?: (?:कर|दो|दे|दें|दीजिए|देना|डालो))*|(?:を|は)?(?:削除|カット|消去)(?:して)?(?:ください|下さい)?|(?:を|は)?(?:消して|切って|切り取って|取り除いて)(?:ください|下さい)?|(?:删除|刪除|删掉|刪掉|剪掉|去掉|切掉|剪去|裁掉)(?:了|吧|一下)?)$`, "u");
const stretchThatGoes = (request: string, duration: number) => {
	const share = shareIn(request);
	return stretchesIn(request, duration) ?? (share && duration > 0 && TAKES_IT_OUT.test(share.rest) ? share.within({ start: 0, end: duration }).reverse() : null);
};
/** "Delete everything after the second clip". */
export const takesThemOut = (run: Pick<RunOfClips, "rest"> | null | undefined): boolean => TAKES_IT_OUT.test(run?.rest ?? "-");
function runThatGoes(run: RunOfClips | null | undefined): Step | null {
	if (!run || !takesThemOut(run)) return null;
	if (!run.stretch) return run.ids.length ? { tool: "editor_edit_clip", args: { op: "delete", clipIds: run.ids }, says: `deleted ${run.ids.join(", ")}` } : null;
	const [start, end] = [run.stretch.start, run.stretch.end].map(rounded);
	return end > start ? { tool: "editor_edit_clip", args: { op: "rippleDeleteRange", start, end }, says: `cut out ${start} s to ${end} s of the video` } : null;
}
/** "Remove 5 seconds from the video", "delete the first few seconds": which ones is not said. */
export const deletesSomeTime = (request: string): boolean => timeIsUnclear(request, false) && TAKES_IT_OUT.test(withoutItsTime(request) || "-");
/** Whole clips would go for a time that is not understood: "Cut the boring 5 seconds out of it". */
export const deletesForATime = (request: string, steps: readonly Step[], clips: readonly TimelineClip[]): boolean =>
	DELETES.test(saidWords(request)) && saysATime(request) && steps.some(({ args }) => args.op === "delete" && [args.clipIds, args.clipId].flat().some((id) => clips.find((one) => one.id === id)?.kind === "media"));

const NO_THING = "parts?|sections?|bits?|pieces?|segments?|moments?|clips?|video|footage|scenes?|with|where|under|behind|after|before|partes?|trozos?|clipes?|escenas?|con|donde|parties?|passages?|avec|ou|pezz[oi]|scen[ae]|dove|pedacos?|cenas?|com|onde";
/** "Get rid of the titles", "remove the background music". */
const TAKES_A_THING = new RegExp(
	`(?<!\\p{L})(?:delete|cut(?: out)?|remove|get rid of|take (?:out|off|away)|drop|erase|lose|clear|quita|borra|elimina|saca|supprime[rz]?|coupe[rz]?|enleve[rz]?|retire[rz]?|efface[rz]?|togli|rimuovi|cancella|leva|apague|remova|exclua|tire)(?: (?!(?:${NO_THING})(?!\\p{L}))\\p{L}+){0,4}? (?:titles?|headings?|headlines?|texts?|subtitles?|captions?|titul\\w*|subtitul\\w*|texto?s?|testi|testo|titre\\w*|sous titres|textes?|titol\\w*|legendas?|${MUSIC}|${NARRATION})(?!\\p{L})|(?:शीर्षक|टाइटल|टेक्स्ट|कैप्शन|संगीत|म्यूजिक)(?: (?:को|सब|सभी))* (?:हटा|मिटा|निकाल)|(?:タイトル|テキスト|見出し|字幕|音楽|BGM|曲)(?:を|は)?(?:全部|すべて|全て)?(?:削除|消|取り除|外)|(?:删除|刪除|删掉|刪掉|去掉|移除)[^，。,.]{0,14}(?:标题|標題|文本|文字|字幕|音[乐樂])$`,
	"iu",
);
/** "Drop the text behind the first clip": all of the video there was cut out for it (Qwen 3.5 4B, 2026-12-31). */
export const cutsTimeForAThing = (request: string, steps: readonly Step[]): boolean => steps.some(({ args }) => args.op === "rippleDeleteRange") && TAKES_A_THING.test(saidWords(request));

/** The words say it all, and no question is needed for the arguments: "Make it vertical", "Delete everything after 12 seconds". */
export function stepByWords(tool: string, request: string, duration: number, clips: ReadonlyArray<TimelineClip & { on?: string }> = [], screen: { playhead?: number; selected?: readonly string[]; runOf?: (request: string) => RunOfClips | null } = {}): Step[] | null {
	if (tool === "editor_set_text") {
		const title = namedByItsWords(request, clips);
		// "Change Summer sale to yellow" is a colour, and "to Black Friday" may be one: the model reads that.
		return title?.toRead && !looksIn(title.words).size && !coloursNamed(title.words) ? [{ tool, args: { clipId: title.id, text: title.words }, says: `${title.id} reads ${JSON.stringify(title.words)} now` }] : null;
	}
	if (tool === "editor_edit_clip") {
		const here = runThatGoes(screen.runOf?.(request)) ?? cutByWords(request, clips, { ...screen, duration });
		return stretchThatGoes(request, duration)?.map((one) => ({ tool, args: { op: "rippleDeleteRange", ...one }, says: `cut out ${one.start} s to ${one.end} s of the video` })) ?? (here && [here]);
	}
	const shape = tool === "editor_set_project" && !MORE_THAN_A_SHAPE.test(saidWords(request)) ? shapeIn(request) : null;
	return shape ? [{ tool, args: { op: "updateSettings", ratio: shape }, says: `the video is ${shape} now` }] : null;
}

/** The tool, where the words leave no other: "Write Hello in the middle of the screen" moved the title there. */
export function toolByWords(request: string, duration: number, clips: readonly TimelineClip[] = []): string | null {
	const title = namedByItsWords(request, clips);
	// "Change Summer sale to yellow": its words or its colour, both are a change of the title.
	if (title && (title.toRead || coloursNamed(title.words) || (["colour", "size", "font", "weight"] as const).some((look) => looksIn(title.words).has(look)))) return "editor_set_text";
	if (changesTheCaptions(request, duration)) return "editor_captions_io";
	if (wantsCaptions(request, duration)) return "editor_captions_from_audio";
	if (titlesOff(request, duration)) return "editor_edit_clip";
	if (namesWhatGoes(request) || namesWhatGoes(request, true)) return "editor_edit_clip";
	if (writesNewWords(request)) return "editor_add_text";
	if (asksForASound(request)) return "editor_add_sound";
	const off = takenOff(request) ?? otherLength(request);
	if (off?.plain && clips.some(({ kind }) => (isOnLetters(off) ? kind === "text" : kind !== "caption"))) return toolForIt(off);
	if (changesItsWords(request) || (otherLetters(request, clips.map(({ text = "" }) => text))?.alone && clips.some(({ kind }) => kind === "text"))) return "editor_set_text";
	// In a caption it may be as well: then the model says where.
	if (namesATypo(request) && clips.some(({ kind }) => kind === "text") && !clips.some(({ kind }) => kind === "caption")) return "editor_set_text";
	// "Mirror the video from 6 to 12 seconds": the other words say what is done then.
	// Agent-loop.ts asks which.
	if (deletesSomeTime(request)) return "editor_edit_clip";
	if (emphasisAsked(editOf(request))) return "editor_set_props";
	const alone = editAlone(editOf(request), clips);
	if (alone) return alone.tool;
	// "Show our logo for the whole video" puts one there where none is.
	const stays = (staysUntil(request) || staysAllThrough(request)) && (!A_DRAWING.test(saidWords(request)) || clips.some(({ kind }) => /^(?:svg|sticker|shape)$/.test(kind ?? "")));
	return stays || stretchThatGoes(request, duration) || takesThemOut(clipsOn(request)) || cutsAsSaid(request) || longerBy(request) ? "editor_edit_clip" : null;
}
/** What is to be done, without the part of the time or the run of clips it is for. */
const editOf = (request: string): string => partOf(request)?.rest ?? clipsOn(request)?.rest ?? restOfAClip(request) ?? doneToTheRest(request) ?? ((timeIsUnclear(request, false) && withoutItsTime(request)) || request);

/** An edit that is said with nothing else, and which one: "slower", "in black and white", "mute", "mirror the last clip". */
export function editAlone(edit: string, clips: readonly TimelineClip[] = []): { tool: string; what: string } | null {
	if (mirrors(edit) === "on" && saysOnly(edit, MIRROR_WORDS)) return { tool: "editor_set_props", what: "mirror" };
	if (soundAlone(edit, clips)) return { tool: "editor_set_audio", what: `sound ${soundWanted(edit)}` };
	const tool = toolOfTheEdit(edit);
	return tool ? { tool, what: [tool, ...looksNamed(edit)].join(" ") } : null;
}

/** "Slower", "धीमा करो", "放慢": an edit that does not say what it is for. */
export const saysNotOnWhat = (order: string): boolean =>
	editAlone(order) !== null && oneSound(order) === null && !saysATime(order) && !saysEvery(order) && !clipsOn(order) && !readPlaces(order).named.length && ![A_CLIP, ANY_VIDEO].some((one) => one.test(saidWords(order)));
/** "Make the last clip black and white" is one change, whatever its "and" says. */
export const isOneEdit = (order: string): boolean => editAlone(editOf(order)) !== null && looksNamed(editOf(order)).length < 2;

/** Not "flip the video to vertical": that is its shape. */
const ONE_OF_ITS_SIDES = "(?: \\S+){0,6} (?:(?:horizontal|vertical)(?:ly|mente|ement)|orizzontalmente|sideways|left to right|top to bottom)\\b";
/** "Mirror the clip", "flip it": its settings were read, or it was given a movement, and that it is mirrored was told (Qwen 3.5 4B and Qwen3 4B, 2026-12-30). */
const MIRRORS = new RegExp(
	[
		`${PLEASE}(?:mirror(?! (?:on|in|at)\\b)|flip${ONE_OF_ITS_SIDES}|flip (?:(?:the|this|that|my) )?(?:(?:\\w+ )?(?:clip|video|picture|photo|image|logo|footage|shot)|it|this|that)\\W*$|flip\\W*$)`,
		"\\b(?:mirrored|mirror (?:image|effect)|(?:horizontal|vertical)(?:ly)? flip\\w*)\\b",
		`${PLEASE}(?:refleja\\w*|(?:voltea|invierte)\\w*${ONE_OF_ITS_SIDES})|\\b(?:efecto|en|modo) espejo\\b`,
		`${PLEASE}(?:retourne|inverse)\\w*${ONE_OF_ITS_SIDES}|\\b(?:effet|en) miroir\\b`,
		`${PLEASE}(?:specchia\\w*|rifletti\\w*|(?:capovolgi|ribalta)\\w*${ONE_OF_ITS_SIDES})|\\beffetto specchio\\b`,
		`${PLEASE}(?:espelh[ae]\\w*|(?:vir[ae]|invert[ae])\\w*${ONE_OF_ITS_SIDES})|\\b(?:efeito|modo) espelho\\b`,
		"मिरर|दर्पण|फ्लिप|(?:左右|上下|水平|垂直)(?:方向)?[にを]?(?:反転|反轉|反转|翻转|翻轉)|ミラー|鏡(?:写|映|像)|镜像|鏡像",
	].join("|"),
	"u",
);
const TOP_TO_BOTTOM = /\bvertical\w*|\btop to bottom\b|上下|垂直|लंबवत|वर्टिकल/u;
const TAKEN_OFF = anyOf(
	"remove|delete|take (?:off|away|out)|turn off|switch off|stop|get rid of|quita|elimina|enleve\\w*|supprime\\w*|retire\\w*|togli|rimuovi|elimina|remova|tire|apague",
	"हटा|बंद|外し|解除|消し|なくし|取消|去掉|关闭|關閉|移除|删除|刪除",
);
/** "The video is mirrored" says how it is: more of it is not what they want. */
const IS_MIRRORED = new RegExp(
	[
		"\\b(?:is|are|looks?|seems?|came out|got|gets) (?:\\w+ ){0,3}(?:mirrored|flipped|a mirror image)\\b",
		"\\b(?:esta[ns]?|se ven?|sale|quedo|aparece|fic(?:a|ou)|e|sono|sembra|est|sont|parait) (?:\\w+ ){0,2}(?:(?:en|em|a) (?:(?:modo|efecto|efeito|effetto|effet) )?(?:espejo|espelho|specchio|miroir)|(?:reflejad|espelhad|specchiat|invertid|ribaltat|capovolt)[oaie]s?|(?:retourne|inverse)e?s?)\\b",
		"(?:मिरर|फ्लिप|उल्ट)\\S*(?: (?:हो गया|हो गई|हुआ|हुई|में|इफेक्ट))* (?:है|हैं)$",
		"(?:反転|反轉|ミラー(?:リング)?|鏡(?:写し|映し|像)?)(?:に|が|と)?(?:して|なって|されて|かかって)い?(?:る|ます|た|ました)",
		"^(?!.*[把将將]).*(?:是(?:左右|水平)?(?:镜像|鏡像|翻转|翻轉|反)的?|(?:镜像|鏡像|翻转|翻轉)了)[。.!]*$",
	].join("|"),
	"u",
);
/** A clip that is to be seen as in a mirror, or "off": no longer. Letters are not mirrored by words alone. */
function mirrors(request: string): "on" | "off" | null {
	const order = whatToDo(request);
	if (!order || !MIRRORS.test(order) || A_TEXT.test(order) || UPSIDE_DOWN.test(order)) return null;
	return TAKEN_OFF.test(order) || IS_MIRRORED.test(order) ? "off" : "on";
}
/** Beside the names of clips, all that such an order says: "Mirror the logo on the first clip" is not about the clip. */
const MIRROR_WORDS = new RegExp(
	`\\b(?:${[
		"mirror(?:ed|ing|s)?|flip(?:ped|s)?|horizontal(?:ly)?|vertical(?:ly)?|sideways|left to right|top to bottom|effect|make|turn|put|set|add|apply|give|remove|take off|from|footage|shot|logo",
		"refleja\\w*|voltea\\w*|invierte\\w*|horizontalmente|verticalmente|efecto|espejo|modo|pon|haz|aplica|anade|agrega|quita",
		"retourne\\w*|inverse\\w*|horizontalement|verticalement|effet|miroir|mets|rends|applique\\w*|ajoute\\w*|enleve\\w*",
		"specchia\\w*|rifletti\\w*|capovolgi\\w*|ribalta\\w*|orizzontalmente|effetto|specchio|metti|applica|aggiungi|togli",
		"espelh\\w*|vir[ae]|invert[ae]\\w*|efeito|coloque|aplique|adicione|deixe|remova",
	].join("|")})\\b|मिरर|दर्पण|फ्लिप|इफेक्ट|(?:कर|बना|लगा|हटा)\\S*|(?:दो|दें|दीजिए)(?![\\p{L}\\p{M}])|左右|上下|水平|垂直|方向|反転|反轉|反转|翻转|翻轉|ミラー(?:リング)?|鏡(?:写し|映し|像)?|镜像|効果|效果|做成?|成`,
	"gu",
);

const LENGTH_WORDS = new RegExp(
	`\\d+(?:[.,]\\d+)?|\\b(?:${[
		"make|get|have|let|should|must|needs? to|has to|shorten|extend|lengthen|trim|shorter|longer|less|more|by|for|about|another|extra|last|play|run|be|s|secs?|seconds?|logo",
		"haz\\w*|pon|acort\\w*|alarg\\w*|extiende|cort[oa]s?|larg[oa]s?|mas|menos|en|por|unos|segundos?|deb(?:e|eria)|tiene que|ser",
		"rends|fais|raccourci\\w*|r?allong\\w*|prolonge\\w*|plus|court\\w*|long\\w*|moins|secondes?|doit|devrait|etre",
		"rendi|fai|accorci\\w*|allung\\w*|piu|cort[oaie]|lung[oaie]|meno|second[oi]|deve|dovrebbe|essere",
		"deixe|faca|encurt\\w*|along\\w*|estend\\w*|mais|curt[oa]s?|long[oa]s?|deveria|precisa|tem que",
	].join("|")})\\b|(?:छोट|लंब|कर|बना|बढा|घटा)\\S*|(?:कम|ज्यादा|और|दो|दें|दीजिए|सेकंड)(?![\\p{L}\\p{M}])|短く|短縮|長く|延長|伸ばし|縮め|秒|だけ|ほど|もう|あと|缩短|縮短|延长|加长|加長|[短长長再了更变變掉]|一?[点點]`,
	"gu",
);
/** Not "Make the crossfade 1 second longer", nor a video of several clips, of which it does not say where. */
function longerBy(request: string): number {
	const words = saidWords(request);
	if (turnedRound(request) || !saysOnly(request, LENGTH_WORDS) || (THE_VIDEO.test(words) && !A_CLIP.test(words))) return 0;
	return secondsMore(words);
}

const STAYS =
	"stays?|staying|remains?|lasts?|keep|leave|show|shown|visible|extend|hold|on screen|on the screen|quede|permanezca|dure|deja|manten\\w*|muestra|visible|reste\\w*|garde\\w*|laisse\\w*|affiche\\w*|montre\\w*|rest[ia]\\w*|duri|lascia\\w*|mantieni|mostra|fique|permaneca|deixe|mantenha|mostre|exiba|tieni\\w*";
/** "Let the title stay until the end": it went to the title's looks. */
const STAYS_UNTIL = new RegExp(`\\b(?:${STAYS})\\b.*\\b(?:until|till|til|hasta|jusqu\\w*|fino|ate)\\b|तक (?:रख|रह|दिख|चल)|まで(?:表示|残|出|続|見せ)|(?:显示|顯示|保留|持续|持續|停留|留|播放)到`);
/** "Show the title for the whole video", "keep the logo on screen the whole time": it went to the name of the video. */
const ALL_THROUGH = new RegExp(
	[
		`\\b(?:${STAYS})\\b.*\\b(?:${[
			"(?:whole|entire|full|complete) (?:video|time|thing|length|duration|reel|short|movie|film)|throughout|all the (?:time|way through)|(?:start|beginning) to (?:the )?(?:end|finish)",
			"todo el (?:video|tiempo)|(?:principio|inicio|comienzo) (?:a|hasta el) fin(?:al)?",
			"toute la (?:video|duree)|tout le temps|tout au long|debut a la fin",
			"tutt[oa] (?:il|la) (?:video|tempo|durata)|inizio alla fine",
			"todo o (?:video|tempo)|(?:video|tempo) (?:todo|inteiro)|(?:inicio|comeco) ao fim",
		].join("|")})\\b`,
		"(?:पूरे (?:वीडियो|समय)|शुरू से (?:अंत|आखिर) तक).*(?:रख|रह|दिख|चल)|(?:(?:動画|ビデオ)(?:の)?(?:全体|間)|最初から最後まで|ずっと).*(?:表示|残|出し|続|見せ)|(?:(?:整个|整個)(?:视频|視頻|影片)|全程|一直|从头到尾|從頭到尾|自始至[终終]).*(?:显示|顯示|保留|停留|出现|出現)|(?:显示|顯示|保留|停留)(?:在)?(?:整个|整個|全程)",
	].join("|"),
	"u",
);
/** Beside the names of clips and titles. "Hidden until 5 seconds" and "the same font throughout the video" ask for something else. */
const STAY_WORDS = new RegExp(
	`\\d+(?:[.,:]\\d+)*|\\b(?:${STAYS}|${[
		"let|make|have|should|must|needs? to|has to|be|until|till|til|up to|through(?:out)?|very|end(?:ing)?|finish|start|beginning|whole|entire|full|complete|time|thing|length|duration|way|screen|up|there|from|for|during|s|secs?|seconds?|logo|sticker|watermark|banner|shape|reel|short|movie|film",
		"hasta|final|fin|todo|tiempo|principio|inicio|comienzo|durante|pantalla|que|haz|segundos?|debe",
		"jusqu\\w*|toute?|duree|temps|long|au|debut|pendant|ecran|fais|que|visible|secondes?|doit",
		"fino|fine|tutt[oa]|tempo|durata|inizio|per|durante|schermo|sullo|fai|che|visibile|second[oi]|deve",
		"ate|fim|tempo|comeco|tela|faca|visivel|inteiro|ao|segundos?",
	].join("|")})\\b|(?:रख|रह|दिख|चल)\\S*|(?:तक|अंत|आखिर|पूरे|पूरा|समय|शुरू|स्क्रीन|सेकंड|दो|दें|दीजिए|होने|के लिए)(?![\\p{L}\\p{M}])|し?続け|表示|残し?|出し?|見せ|最後|最初|終わり|全体|ずっと|画面|まま|おい|間|秒|显示|顯示|保留|持续|持續|停留|播放|出现|出現|最后|结束|結束|结尾|結尾|整个|整個|全程|一直|从头到尾|從頭到尾|自始至[终終]|屏幕|螢幕|[留到在上中里裡直]`,
	"gu",
);
const A_DRAWING = /\b(?:logos?|stickers?|watermarks?|banners?|shapes?)\b/;
/** "The title stays on screen the whole time" says how it is. */
const SAYS_HOW_IT_IS = /^\W*(?:the|my|our|this|that|it|el|la|los|las|mi|este|esta|le|l|mon|ma|ce|cette|il|lo|mio|mia|questo|questa|o|a|os|as|meu|minha) (?!.*\b(?:should|must|has to|have to|needs? to|ought to|debe\w*|tiene que|doit|devrait|deve|dovrebbe|deveria|tem que|precisa)\b)/;
const staysOnly = (request: string): boolean => !turnedRound(request) && !SAYS_HOW_IT_IS.test(saidWords(request)) && saysOnly(request, STAY_WORDS);
const staysUntil = (request: string): boolean => STAYS_UNTIL.test(saidWords(request)) && staysOnly(request);
/** Those have tools of their own, or go on already. */
const IS_HEARD_OR_READ = anyOf("captions?|subtitles?|music|songs?|sounds?|audio|voice\\w*|narrat\\w*|musica|sonido|voz|legendas?|subtitulos?|musique|son|voix|sous titres?|suono|voce|sottotitoli|som", "कैप्शन|संगीत|आवाज|字幕|音|声|聲");
const staysAllThrough = (request: string): boolean => ALL_THROUGH.test(saidWords(request)) && !IS_HEARD_OR_READ.test(saidWords(request)) && staysOnly(request);

/** `one`, lasting `lasts` seconds from now on, without `without` seconds of its beginning. */
async function lasting(one: TimelineClip, lasts: number, read: ReadClip, without = 0): Promise<Step | null> {
	if (lasts <= 0) return null;
	// Footage is trimmed to points of its source, which plays `speed` seconds in each second of the video;
	// a title or picture to points of the video.
	const source = one.kind === "media" ? await read(one.id) : null;
	const [begins, plays] = typeof source?.inPoint === "number" && source.mediaType !== "image" ? [source.inPoint, number(source.speed, 1) || 1] : [number(one.start), 1];
	const from = begins + without * plays;
	const args = { op: "trim", clipId: one.id, inPoint: rounded(from), outPoint: rounded(from + lasts * plays) };
	return { tool: "editor_edit_clip", args, says: `${one.id} is ${rounded(lasts)} s long now${without ? `, without its first ${without} s` : ""}` };
}

/** Longer or shorter by, or until: for which clips is all there is to ask. */
function howLong(clips: readonly TimelineClip[], request: string, duration: number): PlainForm | null {
	const by = longerBy(request);
	const row = new Map(clips.map((one) => [one.id, one]));
	const named = (answer: Record<string, unknown>) => listOf(answer.clips).flatMap((id) => row.get(id) ?? []);
	if (staysAllThrough(request)) {
		return {
			lines: "clips* — the titles or pictures that are to be seen from the start of the video to its end",
			schema: object({ clips: clipsField(clips, asksForSeveral(request)) }),
			steps: async (answer, read) => {
				const steps = await Promise.all(
					named(answer).map(async (one): Promise<Step[]> => {
						// Footage has no more seconds than were filmed.
						const footage = one.kind === "media" && (await read(one.id))?.mediaType !== "image";
						return footage ? [] : [{ tool: "editor_edit_clip", args: { op: "trim", clipId: one.id, inPoint: 0, outPoint: rounded(duration) }, says: `${one.id} is seen for the whole video now, from 0 to ${rounded(duration)} s` }];
					}),
				);
				return steps.flat();
			},
		};
	}
	if (!by && !staysUntil(request)) return null;
	const lasts = (one: TimelineClip, answer: Record<string, unknown>) => (by ? number(one.duration) + by : number(answer.at) - number(one.start));
	return {
		lines: `clips* — the clips or titles it is for${by ? "" : `\nat* — the second of the video until which they stay; it ends at ${rounded(duration)}`}`,
		schema: object({ clips: clipsField(clips, asksForSeveral(request)), ...(by ? {} : { at: { type: "number", minimum: 0 } }) }),
		cannotBe: (answer) => {
			const none = named(answer).find((one) => lasts(one, answer) <= 0);
			return none && (by ? `${none.id} is ${rounded(number(none.duration))} s long and nothing would be left of it` : `${none.id} begins at ${rounded(number(none.start))} s, and "at" is before that`);
		},
		steps: async (answer, read) => (await Promise.all(named(answer).map((one) => lasting(one, lasts(one, answer), read)))).flatMap((step) => step ?? []),
	};
}

const HOW_LONG_IT_IS = anyOf("length|duration|long|duracion|duree|durata|duracao", "लंबाई|長さ|長度|长度|时长|時長");

/** Which end of the video: "Move the last clip to the start", "put the intro at the end". */
const TO_THE_START = anyOf(
	"(?:to|at) the (?:very )?(?:start|beginning)(?! of (?!(?:the |my |this )?(?:\\w+ )?(?:video|timeline|project|reel)\\b))|first(?=\\W*$)",
	"(?:al|en el) (?:principio|inicio|comienzo)|primero(?=\\W*$)",
	"au (?:tout )?(?:debut|commencement)|en premier",
	"all inizio|per prim[ao]",
	"(?:ao|no|para o) (?:inicio|comeco)|em primeiro",
	"(?:शुरू|शुरुआत) में|सबसे पहले|(?:最初|先頭|冒頭)[にへ]|(?:最?前面?|开头|開頭|开始|開始)(?=[。！!]?$)",
);
const TO_THE_END = anyOf(
	"(?:to|at) the (?:very )?end(?! of (?!(?:the |my |this )?(?:\\w+ )?(?:video|timeline|project|reel)\\b))|last(?=\\W*$)",
	"al final",
	"a la (?:toute )?fin|en dernier",
	"alla fine|per ultim[ao]",
	"(?:ao|no|para o) (?:fim|final)|por ultimo",
	"(?:अंत|आखिर) में|(?:最後|末尾)[にへ]|(?:最[后後]面?|结尾|結尾|末尾)(?=[。！!]?$)",
);
const PUTS = anyOf(
	"move|put|place|bring|shift|drag|play|mueve|pon|lleva|pasa|coloca|deplace[rz]?|mets|mettez|place[rz]?|sposta|metti|porta|mova|coloque|ponha|leve|passe",
	"ले जा|रख|कर|लगा|डाल|移動|動か|移[しすさせ]|置[いか]|持って|[移放挪搬]",
);
function toAnEnd(request: string): "start" | "end" | null {
	const words = saidWords(request);
	const [start, end] = [TO_THE_START.test(words), TO_THE_END.test(words)];
	return PUTS.test(words) && !turnedRound(request) && start !== end ? (start ? "start" : "end") : null;
}

/** The clips of the row `one` plays in, or none for what lies over the clips. */
const rowOf = (one: TimelineClip, clips: readonly TimelineClip[]) => clips.filter(({ kind, track }) => one.kind === "media" && kind === "media" && track === one.track).sort((a, b) => number(a.start) - number(b.start));

/** Where the clips of a row begin once `one` plays at another place of it: "at" is its number among the others. */
function inNewOrder(one: TimelineClip, at: number, row: readonly TimelineClip[]): Array<{ id: string; time: number }> {
	const order = row.filter(({ id }) => id !== one.id);
	order.splice(at, 0, one);
	let time = number(row[0].start);
	return order.flatMap((clip, i) => {
		const begins = rounded(time);
		// What lay between two clips stays between the two that play there now.
		const gap = i + 1 < row.length ? number(row[i + 1].start) - number(row[i].start) - number(row[i].duration) : 0;
		time += number(clip.duration) + gap;
		return Math.abs(begins - number(clip.start)) > 0.001 ? [{ id: clip.id, time: begins }] : [];
	});
}

function editClip(clips: readonly TimelineClip[], request: string, duration: number): PlainForm {
	const only = howLong(clips, request, duration) ?? toOneEnd(clips, request, duration);
	if (only) return only;
	const half = IN_HALF.test(saidWords(request)) && !HOW_LONG_IT_IS.test(saidWords(request)) && !/\d ?(?:s|sec|秒|सेकंड)/.test(saidWords(request));
	const rows = clips.some((one) => rowOf(one, clips).length > 1);
	// "Trim one second off the end of every clip": the model wrote the first clip three times (2026-12-30). With two
	// numbers each may be for a clip of its own.
	const each = asksForSeveral(request) && (saidWords(request).match(/\d+(?:[.,]\d+)?/g) ?? []).length < 2;
	const clip = clipField(clips);
	const which = each ? { clips: clipsField(clips, true) } : { clip };
	const named = each ? '"clips":["<id>", …]' : '"clip":"<id>"';
	const second = { type: "number", minimum: 0 };
	const op = (name: string, fields: Record<string, unknown>) => object({ op: { const: name }, ...fields });
	const forms: Array<[string, Record<string, unknown>, string]> = [
		["delete", { clips: clipsField(clips, true) }, '{"op":"delete","clips":["<id>"]}: take clips or titles off the timeline'],
		["deleteTime", { from: second, to: second }, `{"op":"deleteTime","from":<second>,"to":<second>}: cut a stretch of time out of the whole video ("everything after 5 seconds" is from 5 to ${rounded(duration)}, its end)`],
		half ? ["split", which, `{"op":"split",${named}}: cut ${each ? "each" : "it"} in two halves`] : ["split", { clip, at: second }, '{"op":"split","clip":"<id>","at":<second of the video>}: cut it in two there'],
		["startAt", { clip, at: second }, '{"op":"startAt","clip":"<id>","at":<second of the video>}: move it so that it begins there'],
		["makeLong", { ...which, seconds: second }, `{"op":"makeLong",${named},"seconds":<how long ${each ? "each" : "it"} lasts from now on>}: shorter or longer`],
		["endAt", { ...which, at: second }, `{"op":"endAt",${named},"at":<second of the video>}: let ${each ? "them" : "it"} stay until then (the video ends at ${rounded(duration)})`],
		["cutOffStart", { ...which, seconds: second }, `{"op":"cutOffStart",${named},"seconds":<how much>}: take the beginning ${each ? "of each " : ""}away`],
		["cutOffEnd", { ...which, seconds: second }, `{"op":"cutOffEnd",${named},"seconds":<how much>}: take the end ${each ? "of each " : ""}away`],
		["duplicate", which, `{"op":"duplicate",${named}}`],
		["swap", { clip, with: clip }, '{"op":"swap","clip":"<id>","with":"<id>"}: the two change places'],
		...((rows ? [["order", { clip, where: { type: "string", enum: ["before", "after"] }, of: clip }, '{"op":"order","clip":"<id>","where":"before" or "after","of":"<id>"}: play it right before or after that one, and the others make room']] : []) as Array<[string, Record<string, unknown>, string]>),
		["other", {}, '{"op":"other"}: anything else, such as copy, group, slip or taking the sound off'],
	];
	const row = new Map(clips.map((one) => [one.id, one]));
	const edit = (args: Record<string, unknown>, says: string): Step => ({ tool: "editor_edit_clip", args, says });
	return {
		lines: `ONE of these:\n${forms.map(([, , line]) => line).join("\n")}`,
		schema: { anyOf: forms.map(([name, fields]) => op(name, fields)) },
		cannotBe: ({ op: name, clip: id, clips: ids, at, seconds, from, to, of }) => {
			const { start = 0, duration: long = 0 } = row.get(String(id)) ?? {};
			for (const one of [id, ids].flat().flatMap((each) => row.get(String(each)) ?? [])) {
				if (/^cutOff/.test(String(name)) && number(seconds) >= number(one.duration)) return `${one.id} is ${rounded(number(one.duration))} s long and nothing would be left of it: "delete" takes it away, "deleteTime" a stretch of the video`;
				if (name === "endAt" && number(at) <= number(one.start)) return `${one.id} begins at ${rounded(number(one.start))} s, and "at" is before that`;
			}
			if (name === "order" && id === of) return `${id} cannot play before or after itself`;
			if (name === "split" && !half && (number(at) <= start || number(at) >= start + long)) return `${id} plays from ${rounded(start)} to ${rounded(start + long)} s of the video, and ${number(at)} is not in it`;
			return name === "deleteTime" && Math.min(number(to), duration) <= number(from) ? `the video ends at ${rounded(duration)}, and "from" comes before "to"` : undefined;
		},
		steps: async (answer, read) => {
			const id = String(answer.clip ?? "");
			const one = row.get(id);
			const seconds = number(answer.seconds, Number.NaN);
			if (answer.op === "delete") {
				const ids = listOf(answer.clips);
				return ids.length ? [edit({ op: "delete", clipIds: ids }, `deleted ${ids.join(", ")}`)] : null;
			}
			if (answer.op === "deleteTime") {
				const [start, end] = [number(answer.from), Math.min(number(answer.to), duration)];
				return end > start ? [edit({ op: "rippleDeleteRange", start, end }, `cut out ${start} s to ${end} s of the video`)] : null;
			}
			const all = listOf(answer.clips ?? id).flatMap((each) => row.get(each) ?? []);
			if (!all.length) return null;
			if (answer.op === "duplicate") return all.map((each) => edit({ op: "duplicate", clipId: each.id }, `duplicated ${each.id}`));
			if (answer.op === "split") {
				return all.map((each) => {
					const time = half ? rounded(number(each.start) + number(each.duration) / 2) : number(answer.at);
					return edit({ op: "split", clipId: each.id, time }, `split ${each.id} ${half ? "in two halves, " : ""}at ${time} s`);
				});
			}
			if (/^(?:makeLong|endAt|cutOff\w+)$/.test(String(answer.op)) && (answer.op === "endAt" || seconds > 0)) {
				const lasts = (each: TimelineClip) => (answer.op === "makeLong" ? seconds : answer.op === "endAt" ? number(answer.at) - number(each.start) : number(each.duration) - seconds);
				const steps = await Promise.all(all.map((each) => lasting(each, lasts(each), read, answer.op === "cutOffStart" ? seconds : 0)));
				return steps.some((step) => step) ? steps.flatMap((step) => step ?? []) : null;
			}
			if (!one) return null;
			if (answer.op === "order") {
				const line = rowOf(one, clips);
				const at = line.filter((other) => other.id !== id).findIndex((other) => other.id === answer.of);
				return at < 0 ? null : moved(inNewOrder(one, answer.where === "after" ? at + 1 : at, line));
			}
			if (answer.op === "startAt") return [edit({ op: "move", clipId: id, time: number(answer.at) }, `${id} begins at ${number(answer.at)} s now`)];
			return answer.op === "swap" ? moved(swapped(one, row.get(String(answer.with ?? "")), clips) ?? []) : null;
		},
	};
}

const moved = (places: ReadonlyArray<{ id: string; time: number }>): Step[] | null => (places.length ? places.map(({ id, time }) => ({ tool: "editor_edit_clip", args: { op: "move", clipId: id, time }, says: `${id} begins at ${time} s now` })) : null);

/** "Move the last clip to the start": it changed places with the first one, and the order of the three was another. */
function toOneEnd(clips: readonly TimelineClip[], request: string, duration: number): PlainForm | null {
	const end = toAnEnd(request);
	if (!end) return null;
	// Italian "all'inizio" is not "all".
	const several = asksForSeveral(request.replace(/\ball['’]/gi, " "));
	const row = new Map(clips.map((one) => [one.id, one]));
	return several
		? null
		: {
				lines: `clip* — the clip or title that goes to the ${end} of the video`,
				schema: object({ clip: clipField(clips) }),
				steps: async ({ clip }) => {
					const one = row.get(String(clip ?? ""));
					if (!one) return null;
					const line = rowOf(one, clips);
					if (line.length > 1) return moved(inNewOrder(one, end === "start" ? 0 : line.length - 1, line));
					return moved([{ id: one.id, time: end === "start" ? 0 : Math.max(0, rounded(duration - number(one.duration))) }]);
				},
			};
}

/** Where clips begin once two have changed places. What lies between them moves by the difference in length. */
function swapped(a: TimelineClip, b: TimelineClip | undefined, clips: readonly TimelineClip[]): Array<{ id: string; time: number }> | null {
	if (!b || a.id === b.id) return null;
	if (a.track !== b.track) return [{ id: a.id, time: number(b.start) }, { id: b.id, time: number(a.start) }];
	const [first, last] = number(a.start) <= number(b.start) ? [a, b] : [b, a];
	const by = number(last.duration) - number(first.duration);
	const between = clips.filter((c) => c.track === a.track && number(c.start) > number(first.start) && number(c.start) < number(last.start));
	return [
		{ id: last.id, time: number(first.start) },
		...(by ? between.map((c) => ({ id: c.id, time: rounded(number(c.start) + by) })) : []),
		{ id: first.id, time: rounded(number(last.start) + by) },
	];
}

/** Looks that are switched on. */
const SWITCHED: Readonly<Record<string, Record<string, unknown>>> = {
	"remove the background": { backgroundRemoval: { enabled: true, mode: "transparent" } },
	"blur the background": { backgroundRemoval: { enabled: true, mode: "blur" } },
	"green screen": { chromaKey: { enabled: true } },
	"the background as it was": { backgroundRemoval: { enabled: false } },
};

/**
 * "Blur the first clip" is no "blur the background", which Qwen3 4B took it for (2026-12-30), and the other way round.
 * "Escureça" was "warmer", and with "take the blur off the last clip" its background went (2026-12-31).
 */
const looksFor = (request: string): string[] => {
	const edit = editOf(request);
	const named = looksNamed(edit);
	if (named.length) return named;
	const behind = A_BACKGROUND.test(saidWords(request));
	const meant = behind || lookTakenOff(edit) ? [] : looksMeant(edit);
	if (meant.length) return meant;
	if (!behind && !lookTakenOff(edit) && POPS.test(saidWords(request))) return ["stronger colours", "more contrast"];
	// "Remove the background blur" took the background away.
	if (behind && lookTakenOff(edit)?.look === "blur") return ["the background as it was"];
	// "Remove the logo from the last clip" took its background away.
	const not = behind ? ["blur"] : ["blur the background", "the background as it was", "remove the background", ...(namesALook(edit) || !KEYED.test(saidWords(request)) ? ["green screen"] : [])];
	return [...LOOK_NAMES, ...Object.keys(SWITCHED), "no effects", "other"].filter((look) => ![...not, ...looksNotWanted(edit)].includes(look));
};
/** "Make it pop more" got "cinematic", with less colour than before (Qwen 3.5 4B, 2026-12-31). */
const POPS = anyOf(
	"pop(?:s|ping)?|punch(?:y|ier)?|live(?:ly|lier)|stand(?:s)? out|eye ?-?catching|more life|resalt\\w*|destac\\w*|destaqu\\w*|llamativ\\w*|(?:mas|mais) vida|ressort\\w*|peps|plus de vie|risalt\\w*|spicc\\w*|piu vita|(?:faz|faca|fazer) .* saltar\\w*|impact\\w*|impatto",
	"उभा?र|जानदार|जीवंत|映え|目立|インパクト|生き生き|突出|醒目|亮眼|[冲衝][击擊]力|生[动動]|[抢搶]眼",
);
const KEYED = anyOf("green ?-?screens?|blue ?-?screens?|chroma\\w*|key(?:ed|ing)?|pantalla verde|croma|ecran vert|fond vert|incrustation|schermo verde|tela verde|fundo verde", "ग्रीन ?स्क्रीन|グリーンバック|クロマキー|绿幕|綠幕|抠像|摳像");
const hasStrength = (look: string) => look !== "black and white" && !look.startsWith("no ") && !SWITCHED[look];

function setEffects(clips: readonly TimelineClip[], request: string): PlainForm {
	const looks = looksFor(request);
	const edit = editOf(request);
	const strengths = looks.some(hasStrength) ? strengthsSaid(edit, looks.length === 1) : ["normal"];
	// "Remove all the effects but keep the blur".
	const spared = sparedOn(request);
	const much = strengths.length > 1 || strengths[0] !== "normal";
	// "Give it a glitch look" got film grain, and that was told as what had been asked for (2026-12-31).
	const closest = (look: string) => looks.includes("other") && LOOK_NAMES.includes(look) && !looksNamed(plain(request)).includes(look);
	return {
		lines: `clips* — the clips it is for\nlook* — one of: ${looks.join(", ")}${much ? `\nstrength* — ${strengths.join(", ")}` : ""}`,
		schema: object({ clips: clipsField(clips, asksForSeveral(request)), look: { type: "string", enum: looks }, ...(much ? { strength: { type: "string", enum: strengths } } : {}) }),
		steps: async (answer, read) => {
			const look = String(answer.look);
			const strength = String(answer.strength ?? "normal");
			const steps = await Promise.all(
				listOf(answer.clips).map(async (clipId): Promise<Step | null> => {
					const step = (args: Record<string, unknown>, beside = ""): Step => ({ tool: "editor_set_effects", args: { clipId, ...args }, says: `${clipId}: ${look}${hasStrength(look) && strength !== "normal" ? `, ${strength}` : ""}${closest(look) ? " (of the looks there are, the closest to what they asked for: say that)" : ""}${beside}` });
					if (SWITCHED[look]) return step(SWITCHED[look]);
					const effects = (await read(clipId))?.effects;
					const has = (Array.isArray(effects) ? effects : []).flatMap((one: Partial<Filter>): Filter[] => (one?.type ? [{ type: one.type, params: one.params ?? {}, ...(one.enabled === false ? { enabled: false } : {}) }] : []));
					const filters = withLook(look, Math.max(0, STRENGTHS.indexOf(strength)), has, saysMoreOfIt(edit));
					const kept = filters && spared ? has.filter(({ type }) => effectStays(spared.stays, type) && !filters.some((one) => one.type === type)) : [];
					return filters && step({ effects: [...kept, ...filters] }, kept.length ? `, and its ${kept.map(({ type }) => type).join(" and ")} stays` : "");
				}),
			);
			return steps.every((step) => step !== null) ? steps : null;
		},
	};
}

const PLACES = ["top left", "top", "top right", "left", "center", "right", "bottom left", "bottom", "bottom right"];
const UPSIDE_DOWN = anyOf("upside down|on its head|boca abajo|de cabeza|cabeza abajo|a l envers|tete en bas|sottosopra|a testa in giu|de cabeca para baixo|de ponta cabeca", "उल्टा|उलटा|逆さ|上下逆|倒过来|倒過來|颠倒|顛倒|倒置");
const TURNS = anyOf("rotat\\w*|turn(?:ed)?|tilt\\w*|degrees?|gir[aeo]\\w*|grados?|tourn\\w*|pivot\\w*|inclin\\w*|degres?|ruot\\w*|grad[oi]|graus?|rotacion\\w*", "°|घुम|डिग्री|回転|傾|度|旋转|旋轉|倾斜|傾斜");
const SEE_THROUGH = anyOf("opaci\\w*|transparen\\w*|see-?through|translucen\\w*|faint|trasparen\\w*", "पारदर्शी|透明|薄く");

/** "A little higher", "further to the left": from where it is, and which way. */
const WAYS: ReadonlyArray<["x" | "y", 1 | -1, RegExp]> = [
	["y", -1, anyOf("up|upwards?|higher|raise|arriba|haut|alto|su|cima", "ऊपर|上")],
	["y", 1, anyOf("down|downwards?|lower|abajo|bas|basso|giu|baixo", "नीचे|下")],
	["x", -1, anyOf("left|izquierda|gauche|sinistra|esquerda", "बाए|बाई|左")],
	["x", 1, anyOf("right|derecha|droite|destra|direita", "दाए|दाई|右")],
];
const SOMEWHAT = anyOf("bit|little|tad|touch|slightly|somewhat|more|further|up|down|upwards?|downwards?|higher|lower|raise|poco|poquito|mas|peu|plus|po|piu|pouco|mais", "थोड|और|少し|ちょっと|もう少し|もっと|[点點些]|稍|再");
/** A place of its own: "in the lower left corner". */
const AT_A_PLACE = anyOf("top|bottom|cent(?:er|re)(?:ed)?|middle|corners?|third|edge|centro|esquina|medio|milieu|centre|coin|mezzo|angolo|meio|canto", "कोने|बीच|केंद्र|隅|端|角|中央|真ん中|中間|中间|居中");

function wayIn(words: string): Array<["x" | "y", number]> {
	if (!SOMEWHAT.test(words) || AT_A_PLACE.test(words)) return [];
	const ways = WAYS.filter(([, , pattern]) => pattern.test(words)).map(([axis, way]): ["x" | "y", number] => [axis, way * 0.1]);
	return new Set(ways.map(([axis]) => axis)).size === ways.length ? ways : [];
}

function setEmphasis(clips: readonly TimelineClip[], request: string, { kind, intensity }: Emphasis): PlainForm {
	const footage = clips.filter(({ kind: on }) => on === "media");
	return {
		lines: "clips* — the clips it is for",
		schema: object({ clips: clipsField(footage.length ? footage : clips, asksForSeveral(request)) }),
		steps: async (answer) => listOf(answer.clips).map((clipId) => ({ tool: "editor_set_props", args: { clipId, emphasis: kind, ...(kind === "none" ? {} : { emphasisIntensity: intensity }) }, says: `${clipId}: ${kind === "none" ? "that movement is gone" : `${kind}, all the time it is seen`}` })),
	};
}

function setProps(clips: readonly TimelineClip[], request: string): PlainForm | null {
	const moves = emphasisAsked(request);
	if (moves) return setEmphasis(clips, request, moves);
	const asked = looksIn(request);
	const words = saidWords(request);
	const over = UPSIDE_DOWN.test(whatToDo(request) ?? "");
	const mirror = mirrors(request);
	const mirrored = mirror !== null;
	const [sideways, upright] = mirror !== "on" ? [1, 1] : TOP_TO_BOTTOM.test(words) ? [1, -1] : [-1, 1];
	const turns = !over && TURNS.test(words);
	// "Tilt it to the left" is no place.
	const ways = turns || over ? [] : wayIn(words);
	const place = asked.has("place") && !ways.length && !((turns || over) && !AT_A_PLACE.test(words));
	const fields: Record<string, unknown> = {
		...(place ? { place: { type: "string", enum: PLACES } } : {}),
		...(asked.has("size") ? { size: { type: "number", minimum: 0.1, maximum: 5 } } : {}),
		...(turns ? { turn: { type: "number", minimum: -360, maximum: 360 } } : {}),
		...(SEE_THROUGH.test(words) ? { opacity: { type: "number", minimum: 0, maximum: 1 } } : {}),
	};
	if (!Object.keys(fields).length && !ways.length && !over && !mirrored) return null;
	const lines = [
		"clips* — the clips or titles it is for",
		fields.place && `place* — where in the picture: ${PLACES.join(", ")}`,
		fields.size && "size* — how big from now on: 1 is as big as now, 0.5 half as big, 1.5 bigger, 2 twice as big",
		fields.turn && "turn* — degrees to the right; to the left is below 0",
		fields.opacity && "opacity* — from 0, not to be seen, to 1",
	];
	const row = new Map(clips.map((one) => [one.id, one]));
	return {
		lines: lines.filter(Boolean).join("\n"),
		schema: object({ clips: clipsField(clips, asksForSeveral(request)), ...fields }),
		steps: async (answer, read) => {
			const found = await Promise.all(
				listOf(answer.clips).map(async (clipId) => {
					const clip = await read(clipId);
					const has = clip?.scale ?? clip?.transform?.scale;
					const [wide, high] = has && typeof has === "object" ? [number((has as { x?: unknown }).x, 1), number((has as { y?: unknown }).y, 1)] : [number(has, 1), number(has, 1)];
					return { clipId, now: clip?.transform, wide, high };
				}),
			);
			// All of them mirrored are turned back. Of some that are, "Mirror the first 8 seconds" turned the first back, and mirrored the second (2026-12-31).
			const back = mirror === "off" || (mirror === "on" && found.every(({ wide, high }) => (upright < 0 ? high : wide) < 0));
			const turned = (value: number, way: number) => rounded(mirror === "off" || (back && way < 0) ? Math.abs(value) : way < 0 ? -Math.abs(value) : value);
			return found.map(({ clipId, now, wide, high }): Step => {
				const at = (now?.positionNorm ?? now?.position ?? {}) as Record<string, unknown>;
				const size = fields.size ? asAsked("editor_set_props", request, 1, answer.size) : 1;
				// A clip that is mirrored or stretched stays so when it grows.
				const [x, y] = [turned(wide * size, sideways), turned(high * size, upright)];
				const place = fields.place ? placed(String(answer.place), row.get(clipId)?.kind, Math.abs(x)) : {};
				const args = {
					clipId,
					// A layout has a size of its own.
					...(place.pipPreset || (!fields.size && !mirrored) ? {} : x === y ? { scale: x } : { scaleX: x, scaleY: y }),
					...place,
					...Object.fromEntries(ways.map(([axis, by]) => [axis, rounded(Math.min(1, Math.max(0, number(at[axis], 0.5) + by)))])),
					...(fields.turn || over ? { rotation: over ? 180 : number(answer.turn) } : {}),
					...(fields.opacity ? { opacity: number(answer.opacity, 1) } : {}),
				};
				const says = [
					fields.place && `at the ${answer.place}`,
					ways.length && `moved ${ways.map(([axis, by]) => (axis === "y" ? (by < 0 ? "up" : "down") : by < 0 ? "to the left" : "to the right")).join(" and ")}`,
					fields.size && `${size} times the size`,
					mirrored && (back ? "no longer mirrored" : upright < 0 ? "mirrored from top to bottom" : "mirrored from left to right"),
					(fields.turn || over) && (over ? "upside down" : `turned to ${answer.turn} degrees`),
					fields.opacity && `opacity ${answer.opacity}`,
				];
				return { tool: "editor_set_props", args, says: `${clipId}: ${says.filter(Boolean).join(", ")}` };
			});
		},
	};
}

/** Room for a title of two or three words, whose place is that of its middle. */
const TITLE_AT = { left: 0.3, right: 0.7, top: 0.12, bottom: 0.85 };

/** A place in the picture as editor_set_props takes it. */
function placed(place: string, kind: string | undefined, scale: number): Record<string, unknown> {
	const [v, h] = [/top|bottom/.exec(place)?.[0], /left|right/.exec(place)?.[0]] as ["top" | "bottom" | undefined, "left" | "right" | undefined];
	// Footage that fills the picture is in no corner unless it is made small, and beside nothing unless it is halved.
	if (kind === "media" && scale > 0.6) return v && h ? { pipPreset: `${v}-${h}` } : v || h ? { pipPreset: `split-${v ?? h}` } : { x: 0.5, y: 0.5 };
	const edge = Math.min(0.5, scale / 2 + 0.05);
	const at = kind === "media" ? { left: edge, right: 1 - edge, top: edge, bottom: 1 - edge } : TITLE_AT;
	return { x: h ? rounded(at[h]) : 0.5, y: v ? rounded(at[v]) : 0.5 };
}

const CROPS = ["1:1", "9:16", "4:5", "16:9", "4:3"];
function setCrop(clips: readonly TimelineClip[], request: string): PlainForm | null {
	const shape = shapeIn(request);
	if (!shape || !CROPS.includes(shape)) return null;
	return {
		lines: "clips* — the clips it is for",
		schema: object({ clips: clipsField(clips, asksForSeveral(request)) }),
		steps: async (answer) => listOf(answer.clips).map((clipId) => ({ tool: "editor_set_crop", args: { clipId, ratio: shape }, says: `${clipId}: cropped to ${shape}` })),
	};
}

/** How far a slow movement goes, over the whole clip. */
const MOVES: Readonly<Record<string, Array<{ property: string; from: number; to: number }>>> = {
	"zoom in slowly": grow(1, 1.2),
	"zoom out slowly": grow(1.2, 1),
	"pan to the left": [...grow(1.15, 1.15), { property: "position.x", from: 0.07, to: -0.07 }],
	"pan to the right": [...grow(1.15, 1.15), { property: "position.x", from: -0.07, to: 0.07 }],
};
function grow(from: number, to: number) {
	return ["scale.x", "scale.y"].map((property) => ({ property, from, to }));
}
const ZOOMS = anyOf("zoom\\w*|pan(?:s|ned|ning)?|ken burns|push in|pull (?:out|back)|acerc\\w*|alej\\w*|avvicin\\w*|allontan\\w*|aproxim\\w*|afast\\w*", "ज़ूम|जूम|ズーム|パン|推近|拉远|拉遠|缩放|縮放|放大|镜头|鏡頭");

/** "Zoom in slowly": a movement over the whole of a clip, or over the part of it that is named. */
export const movesSlowly = (request: string): boolean => ZOOMS.test(saidWords(request));

function setMotion(clips: readonly TimelineClip[], request: string): PlainForm | null {
	const footage = clips.filter(({ kind }) => kind === "media");
	if (!footage.length || !movesSlowly(request)) return null;
	const movements = [...Object.keys(MOVES), "other"];
	const row = new Map(footage.map((one) => [one.id, one]));
	return {
		lines: `clips* — the clips it is for\nmovement* — one of: ${movements.join(", ")}`,
		schema: object({ clips: clipsField(footage, asksForSeveral(request)), movement: { type: "string", enum: movements } }),
		steps: async (answer, read) => {
			const moves = MOVES[String(answer.movement)];
			if (!moves) return null;
			return Promise.all(
				listOf(answer.clips).map(async (clipId) => {
					const seen = await read(clipId);
					const now = seen?.transform as { scale?: { x?: unknown }; positionPx?: { x?: unknown }; positionNorm?: { x?: unknown } } | undefined;
					const there = ((seen as { keyframes?: unknown } | null | undefined)?.keyframes ?? []) as Array<{ time?: number; property?: string; value?: number; easing?: string }>;
					const has = number(now?.scale?.x, 1);
					const keyframes = moves.flatMap(({ property, from, to }) => {
						const at = (value: number) => rounded(property.startsWith("scale") ? has * value : number(now?.positionNorm?.x, 0.5) + value);
						// The zoom it has is not made anew, and told as done.
						const key = (time: number, value: number) => ({ time, property, value, easing: there.find((one) => one.property === property && Math.abs((one.time ?? 0) - time) < 0.01 && Math.abs((one.value ?? 0) - value) < 0.001)?.easing ?? "linear" });
						return [key(0, at(from)), key(number(row.get(clipId)?.duration, 5), at(to))];
					});
					return { tool: "editor_set_keyframes", args: { clipId, keyframes, units: "fraction" }, says: `${clipId}: ${answer.movement}` };
				}),
			);
		},
	};
}

const BACKWARDS = anyOf("backwards?|revers\\w*|rewind\\w*|al reves|hacia atras|a l envers|marche arriere|al contrario|all indietro|de tras para frente|ao contrario|para tras", "उल्ट|उलट|रिवर्स|逆再生|逆回し|リバース|倒放|倒着|倒著|反向");
/** What the tool's own fields are for: a held frame, a speed that changes, the pitch. */
const MORE_OF_THE_SPEED = anyOf("fr(?:ee|o)z\\w*|hold|still|pause|ramp\\w*|gradual\\w*|slowly get\\w*|until|between|then|pitch|voice|congela\\w*|gele\\w*|figer|blocca\\w*|forwards?|normally", "फ्रीज|फ़्रीज|静止|フリーズ|徐々|だんだん|定格|冻结|凍結|逐渐|逐漸");

const HOLDS_A_FRAME = anyOf(
	"freez\\w*|froze\\w*|pause|(?:hold|stop)(?: (?:it|the|on|that|this|my|very|a|an|first|last|final|opening|closing))* (?:frame|still|picture|image|shot)|still frame",
	"congel\\w*|gele[rz]?|gel de l image|arret sur image|fige[rz]?|blocca\\w*|fermo immagine|ferma(?:re)? (?:l |il )?(?:ultim[oa] |prim[oa] )?(?:immagine|fotogramma)",
	"फ्रीज|फ़्रीज|स्थिर|フリーズ|静止|止めて|定格|冻结|凍結|静帧|靜幀|停[在住]",
);
/** One frame that stays for a while: the clip is longer by that, and what follows moves back. */
function heldFrame(clips: readonly TimelineClip[]): PlainForm {
	const row = new Map(clips.map((one) => [one.id, one]));
	const place = ({ clip, at }: Record<string, unknown>) => ((one) => one && { one, into: number(at) - number(one.start) })(row.get(String(clip ?? "")));
	return {
		lines: "clip* — the clip with the picture that is to stand still\nat* — the second of the video at which it is seen: the first picture of a clip is at its start, the last one at its end\nseconds* — for how many seconds it stands still: 2 unless they say",
		schema: object({ clip: clipField(clips), at: { type: "number", minimum: 0 }, seconds: { type: "number", minimum: 0.1, maximum: 60 } }),
		cannotBe: (answer) => {
			const told = place(answer);
			return told && (told.into < -0.05 || told.into > number(told.one.duration) + 0.05) ? `${told.one.id} is seen from ${rounded(number(told.one.start))} s to ${rounded(number(told.one.start) + number(told.one.duration))} s, and "at" is not in that time` : undefined;
		},
		steps: async (answer, read) => {
			const told = place(answer);
			const seconds = number(answer.seconds);
			if (!told || seconds <= 0) return null;
			const { one } = told;
			const lasts = number(one.duration);
			const longer = await lasting(one, lasts + seconds, read);
			if (!longer) return null;
			// A photo stands still anyway.
			if ((await read(one.id))?.mediaType === "image") return [longer];
			// Of its end the last frame, and that until the clip is over.
			const into = Math.min(Math.max(0, told.into), Math.max(0, lasts - ONE_FRAME));
			const held = { time: rounded(into), duration: rounded(into >= lasts - ONE_FRAME ? lasts + seconds - into : seconds) };
			return [longer, { tool: "editor_set_speed", args: { clipId: one.id, freezeFrames: [held] }, says: `the picture of ${one.id} at ${rounded(number(one.start) + told.into)} s stands still for ${rounded(seconds)} s` }];
		},
	};
}
const ONE_FRAME = 1 / 30;

/** With the tool's own fields the model wrote all of them, and the sound of a clip was not to follow its picture. */
function setSpeed(clips: readonly TimelineClip[], request: string): PlainForm | null {
	const words = saidWords(request);
	const reversed = BACKWARDS.test(whatToDo(request) ?? "");
	// "Pause the music for 2 seconds" is no picture that stands still.
	if (HOLDS_A_FRAME.test(words) && !turnedRound(request) && !DELETES.test(words) && !/\bunfreez/.test(words) && !soundTracksNamed(request).length) return heldFrame(clips);
	// "Don't play it backwards".
	if (MORE_OF_THE_SPEED.test(words) || (BACKWARDS.test(words) && !reversed)) return null;
	const call = (clipId: string, args: Record<string, unknown>, says: string): Step => ({ tool: "editor_set_speed", args: { clipId, ...args }, says: `${clipId}: ${says}` });
	return {
		lines: `clips* — the clips it is for${reversed ? "" : "\nspeed* — how fast from now on: 1 is as it was recorded, 2 twice as fast, 0.5 half as fast"}`,
		schema: object({ clips: clipsField(clips, asksForSeveral(request)), ...(reversed ? {} : { speed: { type: "number", minimum: 0.1, maximum: 20 } }) }),
		fromNow: !reversed,
		steps: async (answer, read) =>
			Promise.all(
				listOf(answer.clips).map(async (id) => {
					if (reversed) return call(id, { reversed }, "plays backwards");
					const now = number((await read(id))?.speed, 1);
					const speed = asAsked("editor_set_speed", request, now, answer.speed);
					// "Plays at 0.67 times its speed" was told as "half speed" (Qwen 3.5 4B, 2026-12-31).
					return call(id, { speed }, speed === 1 ? "plays at its normal speed" : `plays ${speed === now ? "" : speed < now ? "slower than before, " : "faster than before, "}at ${rounded(speed)}x`);
				}),
			),
	};
}

/**
 * "Mute the last clip", "आवाज़ बंद करो", and nothing more. For that one in Hindi the speed was changed (Qwen3 4B,
 * 2026-12-31). A sound on a track of its own may be meant to go: "Remove the audio".
 */
function soundAlone(request: string, clips: ReadonlyArray<TimelineClip & { on?: string }>): boolean {
	const [order, wanted] = [saidWords(request), soundWanted(request)];
	if (cutsSilences(request)) return true;
	if (wanted === undefined || (wanted === 0 && ((turnedRound(request) && !wantsNoSound(request)) || (!mutesByName(request) && clips.some(({ on }) => on === "audio"))))) return false;
	if (A_NEW_VIDEO.test(order) || A_TEXT.test(order) || MORE_OF_THE_SOUND.test(order) || BESIDE_ANOTHER.test(order)) return false;
	const others = wanted ? withoutTheMute(request) : request;
	return oneSound(request) !== null || saysOnly(others, SOUND_WORDS) || (wanted === 1 && clips.some(({ on }) => on === "audio") && isASoundTrack(others));
}

function setAudio(clips: readonly TimelineClip[], request: string): PlainForm | null {
	const words = saidWords(request);
	const volume = soundWanted(request);
	if (MORE_OF_THE_SOUND.test(words) || (volume === undefined && BESIDE_ANOTHER.test(words))) return null;
	const fades = volume === undefined && FADES.test(words);
	if (volume === undefined && !fades && !louderOrQuieter(request) && !LOUDNESS.test(words)) return null;
	const second = { type: "number", minimum: 0, maximum: 20 };
	const lines = [
		"clips* — the clips it is for",
		fades && "in* — over how many seconds the sound comes in at the start: 0 if not asked for, else 1 unless they say\nout* — the same for how it goes away at the end",
		volume === undefined && !fades && "percent* — how loud from now on: 100 is as it was recorded, 50 half as loud, 200 twice as loud, 0 silent",
	];
	const call = (clipId: string, args: Record<string, unknown>, says: string): Step => ({ tool: "editor_set_audio", args: { clipId, ...args }, says: `${clipId}: ${says}` });
	return {
		lines: lines.filter(Boolean).join("\n"),
		schema: object({ clips: clipsField(clips, asksForSeveral(request)), ...(fades ? { in: second, out: second } : volume === undefined ? { percent: { type: "number", minimum: 0, maximum: 400 } } : {}) }),
		fromNow: volume === undefined && !fades,
		steps: async (answer, read) => {
			const ids = listOf(answer.clips);
			if (volume === 0) return ids.map((id) => call(id, { volume }, "muted"));
			// One that is heard stays as loud as it is.
			if (volume) return Promise.all(ids.map(async (id) => call(id, { volume: number((await read(id))?.volume, 1) || 1 }, "its sound is on")));
			if (fades) {
				const [fadeIn, fadeOut] = [number(answer.in), number(answer.out)];
				const says = [fadeIn > 0 && `the sound fades in over ${fadeIn} s`, fadeOut > 0 && `the sound fades out over ${fadeOut} s`].filter(Boolean).join(", ");
				return says ? ids.map((id) => call(id, { ...(fadeIn > 0 ? { fadeIn } : {}), ...(fadeOut > 0 ? { fadeOut } : {}) }, says)) : null;
			}
			return Promise.all(
				ids.map(async (id) => {
					const percent = asAsked("editor_set_audio", request, number((await read(id))?.volume, 1) * 100, answer.percent);
					return call(id, { volume: rounded(percent / 100) }, `volume ${Math.round(percent)}%`);
				}),
			);
		},
	};
}

/** The edit has times of its own: a fade, a ramp, music that is quieter while someone speaks. */
export const movesInTime = (tool: string, request: string): boolean => {
	const words = saidWords(request);
	return tool === "editor_set_audio" ? FADES.test(words) || MORE_OF_THE_SOUND.test(words) : tool === "editor_set_speed" ? MORE_OF_THE_SPEED.test(words) : FADES.test(words);
};

/** Looks of a cut from one clip to the next, as editor_set_transition calls them. */
const CUTS: Readonly<Record<string, string>> = { crossfade: "crossfade", "through black": "dipToBlack", "through white": "dipToWhite", wipe: "wipe", push: "push" };
/** How a title comes in or goes away, beside a fade and a slide. */
const TITLE_MOVES: Readonly<Record<string, string>> = { zoom: "scale", pop: "pop", bounce: "bounce", blur: "blur", typewriter: "typewriter" };
const SIDES = ["left", "right", "top", "bottom"];
const FROM_A_SIDE = anyOf("slid\\w*|wip\\w*|push\\w*|fl(?:y|ies|ying)|left|right|top|bottom|up|down|desliz\\w*|gliss\\w*|scorr\\w*|izquierda|derecha|arriba|abajo|gauche|droite|haut|bas|sinistra|destra|alto|basso|esquerda|direita|cima|baixo", "स्लाइड|बाए|दाए|ऊपर|नीचे|スライド|ワイプ|左|右|上|下|滑|推");

/** "A fade between the clips", "crossfade every cut". Asked for one clip at a time, the model did the first of two cuts three times. */
const AT_EVERY_CUT = anyOf(
	"between (?:(?:all|each|every|both|the|my|our|these|those|of) )*(?:clips?|videos|shots|scenes|pictures|photos|images|cuts)|(?:at|on|to|for) (?:(?:all|every|each|the) )+(?:cuts?|transitions?)",
	"entre (?:(?:todos|todas|cada|los|las|les|tous|toutes|chaque|os|as|mis|mes|meus) )*(?:clips?|clipes?|videos?|escenas|cenas|scenes|plans|fotos|photos|imagenes|images|imagens)",
	"(?:tra|fra) (?:(?:tutte|tutti|ogni|le|i|gli) )*(?:clip|video|scene|foto|immagini)",
	"क्लिप(?:्स|ों|ें)? के बीच|(?:クリップ|写真|シーン)(?:と(?:クリップ|写真|シーン))?の?間|(?:片段|剪辑|剪輯|视频|視頻|照片|镜头|鏡頭|场景|場景)(?:之间|之間|[间間])",
);

/** Each clip that another one follows without a gap, with that one. */
const cutsOf = (clips: readonly TimelineClip[]): Array<[TimelineClip, TimelineClip]> =>
	clips.flatMap((a): Array<[TimelineClip, TimelineClip]> => {
		const next = a.kind === "media" ? clips.find((b) => b.kind === "media" && b.track === a.track && b.id !== a.id && Math.abs((b.start ?? 0) - (a.start ?? 0) - (a.duration ?? 0)) < 0.1) : undefined;
		return next ? [[a, next]] : [];
	});
export const isForEveryCut = (request: string): boolean => AT_EVERY_CUT.test(saidWords(request)) && !readPlaces(request).named.length;

function setTransition(clips: readonly TimelineClip[], request: string): PlainForm | null {
	const fitting = clips.filter(({ kind }) => kind === "media" || kind === "text");
	if (!fitting.length) return null;
	const row = new Map(fitting.map((one) => [one.id, one]));
	const ends = ({ start = 0, duration = 0 }: TimelineClip) => start + duration;
	const cuts = cutsOf(fitting);
	const looks = ["fade", "slide", ...Object.keys(CUTS), ...Object.keys(TITLE_MOVES), "other"];
	const sided = FROM_A_SIDE.test(saidWords(request));
	const look = { look: { type: "string", enum: looks }, ...(sided ? { side: { type: "string", enum: SIDES } } : {}) };
	const written = `"look":"<look>"${sided ? ',"side":"<side>"' : ""}`;
	const op = (name: string, fields: Record<string, unknown>) => object({ op: { const: name }, ...fields, ...look });
	const some = clipsField(fitting, true);
	const everywhere = cuts.length > 0 && isForEveryCut(request);
	const forms: Array<[Record<string, unknown>, string]> = everywhere ? [[op("everyCut", {}), `{"op":"everyCut",${written}}: between all the clips`]] : [
		...(cuts.length ? ([[op("between", { clip: { type: "string", enum: cuts.map(([a]) => a.id) } }), `{"op":"between","clip":"<id>",${written}}: from this clip into the one after it`], [op("everyCut", {}), `{"op":"everyCut",${written}}: between all the clips`]] as Array<[Record<string, unknown>, string]>) : []),
		[op("in", { clips: some }), `{"op":"in","clips":["<id>"],${written}}: how clips or titles come in`],
		[op("out", { clips: some }), `{"op":"out","clips":["<id>"],${written}}: how they go away`],
		[op("inAndOut", { clips: some }), `{"op":"inAndOut","clips":["<id>"],${written}}: both`],
	];
	// "A 2 second crossfade". Not "at 5 seconds".
	const long = /(?<!\b(?:at|after|los|dopo|apres|despues de|depois de) )(?<!\d)(\d+(?:[.,]\d+)?)[ -]?(?:s|secs?|seconds?|segundos?|secondes?|secondi|सेकंड|秒)(?![a-z])/.exec(saidWords(request))?.[1];
	const lasts = lengthAsked(request);
	/** "A slow fade" is longer than one is without a word for it. */
	const takes = (usual: number) => (long ? { duration: Number(long.replace(",", ".")) } : lasts ? { duration: lasts(usual) } : {});
	return {
		lines: `ONE of these:\n${forms.map(([, line]) => line).join("\n")}\n<look> is one of: ${looks.join(", ")}${sided ? `\n<side> is one of: ${SIDES.join(", ")}` : ""}`,
		schema: { anyOf: forms.map(([form]) => form) },
		steps: async ({ op: name, clip, clips: named, look: wanted, side }, read) => {
			if (lasts) {
				// "The crossfade into the beach clip should be longer": it is there, and takes another time.
				const cut = name === "between" ? cuts.find(([a]) => a.id === clip) : undefined;
				const [what, ids] = cut || name === "everyCut" ? (["transition", cut?.map(({ id }) => id) ?? null] as const) : (["fade", listOf(named)] as const);
				const one = name === "in" ? "entry" : name === "out" ? "exit" : null;
				const there = await withoutIt({ what, side: one, rest: "", names: false, between: Boolean(cut), from: null, plain: true, several: true, nth: null, lasts }, ids, clips, read);
				if (there && !there[0]?.nothing) return there;
			}
			const [kind, from] = [String(wanted), SIDES.includes(String(side)) ? String(side) : "left"];
			if (kind === "other" || !looks.includes(kind)) return null;
			const says = kind === "slide" || kind === "wipe" || kind === "push" ? `${kind} (${from})` : kind;
			const way = { left: "right", right: "left", top: "down", bottom: "up" }[from] ?? "right";
			const cut = ([a, b]: [TimelineClip, TimelineClip]): Step => ({
				tool: "editor_set_transition",
				args: { clipId: a.id, nextClipId: b.id, type: CUTS[kind] ?? (kind === "slide" || kind === "zoom" ? kind : "crossfade"), ...(/slide|wipe|push/.test(kind) && sided ? { direction: way } : {}), ...takes(1) },
				says: `from ${a.id} into ${b.id}: ${CUTS[kind] || kind === "slide" || kind === "zoom" ? says : "crossfade"}`,
			});
			if (name === "everyCut") return cuts.length ? cuts.map(cut) : null;
			if (name === "between") {
				const at = cuts.find(([a]) => a.id === clip);
				return at ? [cut(at)] : null;
			}
			if (name !== "in" && name !== "out" && name !== "inAndOut") return null;
			const slide = `slide-${{ top: "up", bottom: "down" }[from] ?? from}`;
			return listOf(named).flatMap((id): Step[] => {
				const one = row.get(id);
				if (!one) return [];
				// A clip of footage comes in "with a wipe" over the one before it.
				const over = one.kind === "media" && CUTS[kind] ? cuts.find(([a, b]) => (name === "out" ? a.id : b.id) === id) : undefined;
				if (over) return [cut(over)];
				const preset = kind === "slide" || kind === "wipe" || kind === "push" ? slide : one.kind === "text" ? (TITLE_MOVES[kind] ?? "fade") : kind === "zoom" ? "zoom-in" : "fade";
				const sides = { ...(name === "out" ? {} : { entry: preset }), ...(name === "in" ? {} : { exit: preset === "zoom-in" ? "zoom-out" : preset }) };
				return [{ tool: "editor_set_transition", args: { clipId: id, ...sides, ...takes(one.kind === "text" ? 0.6 : 0.8) }, says: `${id} ${{ in: "comes in", out: "goes away", inAndOut: "comes in and goes away" }[name]}: ${says}` }];
			});
		},
	};
}

/**
 * A step's schema with `ids` as the only clips it can be on, where the message names them by their place. Told that
 * the last clip is video-3, and that the user did not name video-1, Qwen 3.5 4B still wrote video-1 (2026-12-30).
 */
export function onlyOn(schema: Record<string, unknown>, ids: readonly string[] | null | undefined): Record<string, unknown> {
	if (!ids?.length) return schema;
	const held = (field: unknown): unknown => {
		const { enum: all, items, maxItems = 0 } = (field ?? {}) as { enum?: unknown; items?: unknown; maxItems?: number };
		if (items) {
			const its = held(items) as { enum?: unknown[] };
			// "El primer y el tercer clip" are two, in any language.
			return { ...(field as object), items: its, ...(its === items ? {} : { maxItems: Math.max(maxItems, its.enum?.length ?? 0) }) };
		}
		const left = Array.isArray(all) ? all.filter((id) => ids.includes(id)) : [];
		return left.length ? { ...(field as object), enum: left } : field;
	};
	const { anyOf, properties } = schema as { anyOf?: Array<Record<string, unknown>>; properties?: Record<string, unknown> };
	return {
		...schema,
		...(Array.isArray(anyOf) ? { anyOf: anyOf.map((one) => onlyOn(one, ids)) } : {}),
		...(properties ? { properties: Object.fromEntries(Object.entries(properties).map(([name, field]) => [name, /^(?:clips?|clipId)$/.test(name) ? held(field) : field])) } : {}),
	};
}

/** The one answer that is left where the clips are all a step leaves open, and the message names them: "Mute the last clip", "make it black and white" need no question. */
export function onlyAnswer(schema: Record<string, unknown>, ids: readonly string[] | null | undefined): Record<string, unknown> | null {
	const [[name, field] = [], ...others] = Object.entries((schema.properties ?? {}) as Record<string, { enum?: string[]; items?: { enum?: string[] } }>);
	const told = others.flatMap(([other, { enum: values }]) => (values?.length === 1 ? [[other, values[0]]] : []));
	// No clip to choose, and one value for each field: a sound that the library does not have.
	if (name && !/^clips?$/.test(name) && field?.enum?.length === 1 && told.length === others.length) return { [name]: field.enum[0], ...Object.fromEntries(told) };
	const left = (name === "clips" ? field?.items?.enum : name === "clip" ? field?.enum : undefined) ?? [];
	if (told.length < others.length || !left.length || !ids || !left.every((id) => ids.includes(id))) return null;
	const rest = Object.fromEntries(told);
	return name === "clips" ? { clips: left, ...rest } : left.length === 1 ? { clip: left[0], ...rest } : null;
}

/** Of what is said in the clips that are named, each in turn. */
function captionsOf(clips: readonly TimelineClip[]): PlainForm | null {
	const footage = clips.filter(({ kind }) => kind === "media");
	if (!footage.length) return null;
	return {
		lines: "clips* — the clips whose words are wanted",
		schema: object({ clips: clipsField(footage, true) }),
		steps: async (answer) => listOf(answer.clips).map((clipId) => ({ tool: "editor_captions_from_audio", args: { clipId } })),
	};
}

/**
 * What a tool can work on. No caption is among it, but in a deletion (caption-steps.ts): for "The title covers the
 * captions, move it up" the model named all four of them as well, and each was refused (Qwen 3.5 4B, 2026-12-31).
 */
const fits = (tool: string) => ({ kind }: TimelineClip): boolean => (ONLY_ON[tool] ? kind === ONLY_ON[tool] : kind !== "caption" || tool === "editor_edit_clip");

/** How `tool` is asked for in plain words. Null: with its own fields. */
export function plainForm(tool: string, request: string, clips: readonly TimelineClip[], duration: number, goes: TakenOff | null = null, when: readonly Stretch[] | "unclear" | null = null): PlainForm | null {
	const fitting = clips.filter(fits(tool));
	if (!clips.length || (!fitting.length && !/^editor_(?:captions_io|add_sound)$/.test(tool))) return null;
	const off = goes ?? takenOff(request) ?? otherLength(request);
	if (off && toolForIt(off) === tool) {
		const those = isOnLetters(off) ? fitting.filter(({ kind }) => kind === "text") : fitting;
		if (those.length) return { lines: "clips* — the clips it is for", schema: object({ clips: clipsField(those, true) }), steps: (answer, read) => withoutIt(off, listOf(answer.clips), clips, read) };
	}
	if (tool === "editor_edit_clip") return editClip(fitting, request, duration);
	if (tool === "editor_set_effects") return setEffects(fitting, request);
	if (tool === "editor_set_props") return setProps(fitting, request);
	if (tool === "editor_set_crop") return setCrop(fitting, request);
	if (tool === "editor_set_motion") return setMotion(fitting, request);
	if (tool === "editor_set_audio") return setAudio(fitting, request);
	if (tool === "editor_set_speed") return setSpeed(fitting, request);
	if (tool === "editor_set_transition") return setTransition(fitting, request);
	if (tool === "editor_captions_from_audio") return captionsOf(fitting);
	if (tool === "editor_captions_io") return captionsForm(request);
	if (tool === "editor_add_sound") {
		const cuts = isForEveryCut(request) ? cutsOf(clips.filter(({ on }) => on !== "audio")).map(([, next]) => number(next.start)) : [];
		return addsASound(request, clips, duration, cuts.length ? cuts : null, when);
	}
	return null;
}

/** `#00ff00', ` was written as a colour, and taken. "none" is one where the tool says so. */
function colour(name: string, field: unknown): unknown {
	const { type, description } = (field ?? {}) as { type?: unknown; description?: unknown };
	if (type !== "string" || !/colou?r$|^fill$|^stroke$/i.test(name)) return field;
	return { type, pattern: /\bnone\b/.test(String(description)) ? "^(#[0-9a-f]{6}|none)$" : "^#[0-9a-f]{6}$" };
}

export interface ToolFields {
	inputSchema: Record<string, unknown> | null;
	/** The same for a model to read. */
	lines: string;
}

/**
 * A tool's own fields for the clips there are: a small model can make none up, and names all of them at once for
 * "every clip". `clips` stands for `clipId` then, and `each` gives the arguments for one clip after the other.
 */
export function onTheseClips(tool: string, { inputSchema, lines }: ToolFields, clips: readonly TimelineClip[], several: boolean): ToolFields & { each: (args: Record<string, unknown>) => Array<Record<string, unknown>> } {
	const alone = (args: Record<string, unknown>) => [args];
	if (!inputSchema) return { inputSchema, lines, each: alone };
	const properties = Object.fromEntries(Object.entries((inputSchema.properties ?? {}) as Record<string, unknown>).map(([name, field]) => [name, colour(name, field)]));
	const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
	const fitting = clips.filter(fits(tool));
	if (!("clipId" in properties) || !fitting.length) return { inputSchema: { ...inputSchema, properties }, lines, each: alone };
	if (!several || !required.includes("clipId")) return { inputSchema: { ...inputSchema, properties: { ...properties, clipId: clipField(fitting) } }, lines, each: alone };
	const { clipId: _, ...rest } = properties;
	return {
		inputSchema: { ...inputSchema, properties: { clips: clipsField(fitting, true), ...rest }, required: ["clips", ...required.filter((name) => name !== "clipId")] },
		lines: lines.replace(/^clipId\*.*$/m, "clips* — every clip it is for"),
		each: ({ clips: named, ...args }) => listOf(named).map((clipId) => ({ clipId, ...args })),
	};
}
