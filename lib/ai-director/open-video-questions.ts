/**
 * What a model in this browser is asked about a signed-in person's open video (open-video.ts), for agent-loop.ts.
 *
 * Every question of a message begins with the same words: what each tool is for, the timeline, the message. The
 * engine in the tab goes on from the first word it has not read yet, and reading is most of the wait there.
 */

import { looksIn } from "./asked-looks";
import { inWords } from "./clip-places";
import { namesALook } from "./edit-words";
import { joinsPlaces } from "./place-words";
import { otherLength, takenOff, toolForIt } from "./taken-off";
import { A_TEXT, NO_TEXT } from "./text-or-clip";
import type { TimelineState } from "./timeline-since";
import { anyOf, list, plain } from "./translate-request";
import { ordersAnEdit, said } from "./phrasing";

export const OPEN_VIDEO_SYSTEM = "You are the AI Director inside Action Editor, beside the user's open video. You change it with the editor's tools, one question at a time.";

/**
 * What each tool is for, in the words people ask with. With the first sentence of its description, which is written
 * for an AI app, Qwen3 4B picked the right tool for 43 of 53 requests; with these for 48, from half the text, and
 * with the tools a message can mean (offeredFor) for 68 of 71 (2026-12-30).
 */
export const TOOL_IN_WORDS: Readonly<Record<string, string>> = {
	editor_set_text: "change a title or text that is there: its words, colour, size, font, outline, box",
	editor_add_text: "add or put in a NEW title or text, anywhere in the video",
	editor_edit_clip: "delete, split, trim, swap, copy or duplicate a clip or title that is there; change when it starts or how long it lasts",
	editor_set_props: "move a clip or title that is there to another place in the picture (top, corner, centre), resize, rotate or tilt it, turn it upside down; see-through; picture in picture",
	editor_set_project: "change the shape of the whole video (square, vertical, 16:9), its resolution, its name",
	editor_set_speed: "play a clip faster, slower or backwards; freeze a frame",
	editor_set_transition: "crossfade or wipe from one clip to the next; fade a clip or title in or out",
	editor_set_audio: "make a clip louder or quieter, mute it, fade its sound; lower music under a voice",
	editor_add_sound: "add music or a sound effect from the built-in library: no file is needed",
	editor_add_voiceover: "add a voice that reads words",
	editor_captions_from_audio: "add captions of what is said in the video",
	editor_add_captions: "add captions from words you have",
	editor_captions_io: "change the captions that are there: their size, colour, box, font, place; take them off; read or replace them as SRT text",
	translate: "put titles, texts or captions into another language",
	editor_set_effects: "the look of a clip: black and white, vintage, blur, brightness, colours; remove its background; green screen",
	editor_set_look: "the style of the motion graphics: clean, punchy, playful, corporate, cinematic",
	editor_set_motion: "zoom or pan a clip slowly, or let it come in and leave with a movement",
	editor_animate_text: "animate how a title comes in: bounce, typewriter, word by word",
	editor_set_keyframes: "write animation values at exact times",
	editor_set_motion_path: "move a clip along a path",
	editor_set_crop: "cut off the edges of a clip, or crop it to another shape",
	editor_set_mask: "show a clip through a shape",
	editor_add_media: "put a picture, logo, video or sound FILE on the timeline",
	editor_add_svg: "draw something there is no shape for: a picture, an icon, a logo",
	editor_add_shape: "add a rectangle, circle, triangle, arrow, star, line or emoji",
	editor_add_particle: "add confetti, snow, sparkles or dust to a clip",
	editor_add_lottie: "add a Lottie animation file",
	template_component_insert: "add a ready-made graphic: lower third, phone frame, quote, chart",
	editor_add_scene3d: "add an empty 3D scene",
	editor_add_object3d: "put an object or avatar in a 3D scene",
	editor_edit_track: "hide, lock, mute, reorder or delete a WHOLE track with everything on it",
	editor_add_track: "add an empty track",
	editor_add_marker: "put markers on the timeline",
	editor_history: "undo or redo",
	editor_get_clip: "read every setting of one clip",
	editor_export_video: "make the finished video file",
	editor_export_audio: "make a file of the sound alone",
	editor_render_gif: "make a GIF of the video",
	editor_render_preview: "make a still picture of the video at a time",
	editor_save_template: "save the project",
	editor_open: "open another saved video",
	editor_begin: "start a new, empty video",
	ai_list_voices: "list the voices there are",
	clip_generate_ideas: "find the best moments of a recording",
	clip_list_ideas: "list the clip ideas there are",
	clip_choose_ideas: "like or reject clip ideas",
	clip_add_idea: "keep a moment as a clip idea",
	media_search: "find a moment or a thing in the person's files",
	media_find_similar: "find files that look like one",
	source_cards: "read what is known about a source",
	source_add_website: "add a website to the sources",
	source_add_rss_feed: "add an RSS feed to the sources",
	generate_videos_from_clips: "make videos of the liked clip ideas",
	generate_run: "make the pipeline's videos",
	pipeline_generate_ai_content: "make AI pictures or footage for the pipeline",
	queue_list: "list what is waiting for review, approved or posted",
	queue_qc_render: "check a finished video for faults",
	queue_approve: "approve a finished video",
	queue_schedule: "give a finished video its posting time",
	generate_social_meta: "write a post: title, text, hashtags",
	social_accounts_list: "list the connected social accounts",
	content_plan_get: "read the plan of what to post",
};

/** What every question of the turn begins with. `plugins`: the note about tools that plugins added. */
export function openVideoDesk(tools: readonly string[], plugins = ""): string {
	const lines = tools.map((name) => (TOOL_IN_WORDS[name] ? `- ${name}: ${TOOL_IN_WORDS[name]}` : `- ${name}`));
	return `TOOLS:\n${lines.join("\n")}\n${plugins}\n`;
}

export const WHICH_TOOL =
	'Pick the one tool that does this, or set tool to null and ask one short question when a file or the exact edit is missing (the video never is: it is the one in TIMELINE). Reply with JSON only: {"tool":"<one name from TOOLS>","question":null}';

/** Asked where a message names such a thing beside a word for "no" or "stop" (taken-off.ts, `perhapsOff`). */
export const whetherItGoes = (thing: string): string =>
	`The user speaks of the ${thing}. What do they want? "none": it should not be there. "other": one should be there, a new one or a different one. "same": it should stay as it is.\nReply with JSON only: {"wants":"none, other or same"}`;

/** Asked where a message orders nothing, but tells how a clip looks: "The last clip came out dark" (look-direction.ts, `lookMissed`). */
export const whetherItLooksSo = (look: string): string =>
	`The user speaks of how a clip looks. What do they want? "change": it should get ${look}. "same": it is fine as it is. "other": something else.\nReply with JSON only: {"wants":"change, same or other"}`;

/** One of the orders of a message (orders.ts), for the questions about it. */
export const onlyThisPart = (part: string): string => `Now do ONLY this part of it: ${JSON.stringify(part)}\n`;

/** Asked for a tool's arguments, a small model fills in every field it is shown: a new title came in Arial on a black box. */
export function whichArguments(tool: string, fields: string, notes = ""): string {
	return `TOOL: ${tool}\nFIELDS:\n${fields}\n${notes}Write the arguments as one JSON object: the fields marked * and the ones the user's words ask for. Leave out every other field: the editor has good values for them. Use ids from TIMELINE and NOTES; never invent one. Reply with JSON only.`;
}

/** The same for a step asked in plain words (plain-steps.ts), where every field shown is needed. */
export function whichPlainArguments(tool: string, lines: string): string {
	return `TOOL: ${tool}\n${lines}\nWrite the one JSON object that does what the user asked for. Take ids and times from TIMELINE and NOTES; never invent one. Reply with JSON only.`;
}

/** Joins two requests. */
const JOINS = list(
	`and then also any
	y e luego despues tambien
	et puis ensuite aussi
	poi anche
	depois tambem
	और फिर भी
	und dann auch ook och också og oraz и dan và`,
);
/** "The title plus the last clip". In French "plus sombre" is "darker". */
const JOINS_WITH_PLUS = /\bplus (?:the|an?|my|some|another)\b/;
const JOINS_UNSPACED = /[、。，；]|て(?!くださ|下さ|ほし|欲し|くれ|もら|お|$)|それ|また|和|跟|及|然后|然後|再(?!生)|并|並/u;
/** Means more than one clip. */
const EVERY = list(
	`both all every each others other them these those rest remaining everything
	ambos ambas todo todos toda todas cada otros otras demas
	tout tous toute toutes chaque autres
	entrambi entrambe tutto tutti tutta tutte ogni altri altre
	tudo outros outras
	सभी सब हर दोनों बाकी
	alle`,
);
const EVERY_UNSPACED = /と.{1,12}を|すべて|全|各|両|都|所有|每/u;
/** Clips by their plural; "captions" are made in one step and changed in several. */
const SEVERAL = /^(?:clips|clipes|videos|titles|texts|headings|pictures|photos|images|tracks|layers|scenes|shots|captions|subtitles|words|titulos|textos|fotos|imagenes|imagens|titres|textes|titoli|testi|immagini|pistas|pistes|tracce|faixas|legendas|subtitulos|sottotitoli|क्लिप्स|क्लिपों)$/;
/** One thing that reads like several: a crossfade "between the first and the second clip", "black and white", "everything after 12 seconds", "another font, like Arial". */
export const ONE_LIKE_SEVERAL =
	/(?:\b(?:everything|todo|tout|tutto|tudo) )?\b(?:between|entre|fra|tra)\b.{1,60}?\b(?:and|y|et|e)\b|\bblack (?:and|&|n) white\b|\bblanco y negro\b|\bnoir et blanc\b|\bbianco e nero\b|\bpreto e branco\b|\b(?:everything|todo|tout|tutto|tudo) (?:after|before|from|until|past|(?:lo )?(?:que|despues|antes|desde|hasta)|ce qui|apres|avant|dopo|prima|quello|depois|ate)\b|, (?:like|such as|for example|por ejemplo|como|comme|par exemple|come|ad esempio|per esempio|por exemplo)\b/g;
/** Longer messages have more than one part more often than not. */
const MOST_WORDS = 14;

/** The message asks for one change, of one clip or of `several`: "the first and the third clip" are two of them. */
export function asksForOneChange(request: string, several = true): boolean {
	const text = plain(said(request.normalize("NFKC"))).replace(/[\s.!?。！？]+$/u, "").replace(ONE_LIKE_SEVERAL, " ");
	if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(text)) return text.length <= 24 && !JOINS_UNSPACED.test(several ? text.replace(/(第.{1,4}?)[和跟及]第/gu, "$1第") : text) && (several || !EVERY_UNSPACED.test(text));
	const words = text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
	return words.length <= MOST_WORDS && !/[,.;:!?\n]\s/.test(text) && !JOINS_WITH_PLUS.test(text) && !words.some((word, i) => (JOINS.includes(word) && !(several && joinsPlaces(words, i))) || (!several && (EVERY.includes(word) || SEVERAL.test(word))));
}

/** The same with what is wrong in front of it: "I don't like red outlines, make it blue". */
export function asksOneThingOfIt(request: string): boolean {
	if (asksForOneChange(request)) return true;
	const [, first = "", second = ""] = /^(.+?)(?:[,.;:!、，。；！]+\s*(?:(?:so|and|but|please|just|y|pero|et|mais|e|ma|mas) )*|\s(?:so|but|and|pero|mais|ma|mas)\s)(.+)$/su.exec(request.trim()) ?? [];
	return second !== "" && !ordersAnEdit(first) && asksForOneChange(second);
}

/** One step on one clip: what is left after it need not be asked. When in doubt, it is. */
export const asksForOneThing = (request: string): boolean => asksForOneChange(request, false);

/** A track by its name, or what is done to one: hidden, locked, muted, brought in front of another. */
const ON_A_TRACK = new RegExp(
	`\\b(?:${[
		"tracks?|layers?|rows?|lanes?|(?:un)?hide|hidden|show|(?:un)?lock(?:ed)?|(?:un)?mute|solo|front|behind|forward|back",
		"pistas?|capas?|filas?|(?:des)?bloque\\w*|ocult\\w*|escond\\w*|mu?e?o?str\\w*|silenci\\w*|delante|detras|frente",
		"pistes?|calques?|masqu\\w*|cach\\w*|affich\\w*|(?:de)?verrouill\\w*|muet\\w*|devant|derriere",
		"tracc\\w*|livell[oi]|nascond\\w*|s?blocc\\w*|silenzi\\w*|davanti|dietro",
		"faixas?|camadas?|atras",
	].join("|")})\\b|ट्रैक|परत|लेयर|छिपा|छुपा|दिखा|लॉक|म्यूट|आगे|पीछे|सामने|トラック|レイヤー|隠|表示|ロック|ミュート|消音|前面|背面|手前|後ろ|轨|軌|图层|圖層|隐藏|隱藏|显示|顯示|锁|鎖|静音|靜音|后面|後面|置顶|置頂`,
);

/**
 * Tools a small model takes for others, and the words that ask for them. For "Delete the first and the third clip" it
 * deleted the whole track; "Blur the first clip" went to the keyframes, "Use Montserrat for all the text" to the look
 * of the motion graphics (Qwen3 4B, 2026-12-30).
 */
const ONLY_WHEN_NAMED: Readonly<Record<string, RegExp>> = {
	editor_edit_track: ON_A_TRACK,
	editor_set_keyframes: /key ?-?frame|fotogramas? clave|images? cles?|fotogramm\w* chiave|quadros?[- ]chave|कीफ|कीफ्रेम|キーフレーム|关键帧|關鍵(?:幀|影格)/,
	editor_set_look: /\b(?:look|style|vibe|estilo|aspecto|stile|aspetto|visual|clean|punchy|playful|corporate|cinematic)\b|लुक|स्टाइल|शैली|スタイル|雰囲気|风格|風格/,
	// "Lighten the last clip" and "Soften the last clip" made it slower, and "Remove the watermark" let it fade out (2026-12-31).
	editor_set_speed: new RegExp(
		`\\b(?:${[
			"speed\\w*|slow\\w*|slo-?mo\\w*|fast\\w*|quick\\w*|rapid\\w*|accelerat\\w*|decelerat\\w*|backwards?|revers\\w*|rewind\\w*|fr(?:ee|o)z\\w*|still|hold|pause\\w*|time-?lapse|hyper-?lapse|ramp\\w*|pace|tempo|motion|hurry|drag\\w*|half|twice|double|triple|times|normal|original|rate",
			"aceler\\w*|desaceler\\w*|ralenti\\w*|lent\\w*|velocidad\\w*|veloc\\w*|camara|reves|atras|congel\\w*|inver\\w*|ritmo|mitad|doble|triple|veces",
			"acceler\\w*|ralent\\w*|vite\\w*|vitess\\w*|envers|arriere|gel\\w*|figer?|figee?|arret\\w*|rythme|moitie|fois",
			"rallent\\w*|contrario|indietro|blocc\\w*|ferm\\w*|meta|doppi\\w*|volte|inverti\\w*",
			"devagar|vagaros\\w*|depressa|tras|metade|dobro|vezes|\\d+(?:[.,]\\d+)? ?x",
		].join("|")})\\b|तेज|धीम|धीर|स्पीड|गति|रफ्तार|मोशन|उल्ट|उलट|रिवर्स|फ्रीज|फ्रेम|गुन|आध|速|早|遅|ゆっくり|スロー|倍|逆|リバース|止|フリーズ|テンポ|スピード|快|慢|倒|反向|定格|冻结|凍結|暂停|暫停`,
	),
	editor_set_transition: new RegExp(
		`\\b(?:${[
			"transition\\w*|fad(?:e|es|ed|ing)|cross\\w*|dissolv\\w*|wip(?:e|es|ed|ing)|swip\\w*|slid(?:e|es|ing)|push\\w*|blend\\w*|morph\\w*|appear\\w*|disappear\\w*|reveal\\w*|com(?:e|es|ing)|bring\\w*|enter\\w*|entranc\\w*|exit\\w*|leav\\w*|go(?:es|ing)?|fl(?:y|ies|ying)|pop(?:s|ping)?|bounc\\w*|drops?|zoom\\w*|typ(?:e|es|ed|ing|ewriter)|animat\\w*|between|black|white|smooth\\w*|soft\\w*|gentl\\w*|eas(?:e|es|ing)|cuts?",
			"transicion\\w*|fundid\\w*|funde\\w*|fundir\\w*|desvan\\w*|disolv\\w*|disolvenc\\w*|cortinill\\w*|barrid\\w*|desliz\\w*|empuj\\w*|apare[cz]\\w*|aparic\\w*|desapare[cz]\\w*|entr\\w*|sal(?:e|en|ga|gan|ir|ida)|suav\\w*|mezcl\\w*|anim\\w*|negro|blanco|cortes?",
			"fondu\\w*|enchain\\w*|volets?|gliss\\w*|pouss\\w*|appar\\w*|dispar\\w*|sort\\w*|douc\\w*|doux|noir|blanc|coupes?",
			"transizion\\w*|dissolv\\w*|sfum\\w*|tendin\\w*|scorr\\w*|scivol\\w*|sping\\w*|compa\\w*|scompa\\w*|spari\\w*|esc(?:e|a|ono|ano)|usc\\w*|morbid\\w*|nero|bianco|tagli\\w*",
			"transic\\w*|fades?|esmaec\\w*|desvanec\\w*|empurr\\w*|sai\\w*|sair|preto|branco|surg\\w*",
		].join("|")})\\b|फेड|ट्रांजिशन|ट्रांसिशन|स्लाइड|वाइप|बीच|आए|आना|आने|आता|जाए|गायब|दिख|प्रकट|एनिमे|काल|कट|フェード|トランジション|ワイプ|スライド|ディゾルブ|切り替|現れ|登場|消え|出て|入って|浮かび|暗転|黒|白|つな|繋|の間|アニメ|カット|淡|渐|漸|转场|轉場|过场|過場|过渡|過渡|溶解|擦除|滑|推|出现|出現|消失|进入|進入|退出|飞入|飛入|切换|切換|叠化|疊化|黑|白|之间|之間|中间|中間|动画|動畫`,
	),
};

/** Kinds a tool can be used on, where it is not all of them. */
export const ONLY_ON: Readonly<Record<string, string>> = {
	editor_set_text: "text", editor_animate_text: "text", editor_set_audio: "media", editor_set_speed: "media", editor_set_effects: "media", editor_set_crop: "media",
};
const OF_THE_GRAPHICS = /graphi|grafi|motion|animat|animaz|animac|ग्राफ|グラフ|モーション|图形|圖形|动效|動效/;
const IN_PIXELS = /\d ?(?:px|pixels?|pt|points?|pixeles|puntos|pixel|punti|pontos)\b|ピクセル|ポイント|像素|पिक्सेल/;

/** Tools that change no letter. "Put a black box behind the title" went to a mask. */
const NOT_OF_LETTERS = /^editor_set_(?:props|mask|motion|motion_path)$/;
/** For "タイトルに影が必要" the project was renamed "Summer promo with shadow" (Qwen3 4B, 2026-12-31). */
const OF_THE_PROJECT = /\b(?:project|proyecto|projet|progetto|projeto|template|file)\b|प्रोजेक्ट|プロジェクト|项目|專案|工程|模板/;

/** "Show me the settings of the last clip" is put like an order, and asks. */
const ASKS_TO_SEE = /\b(?:show me|tell me|read|check|list|settings?|details?)\b/;

/** "The last clip has no contrast" was given to the sound (Qwen3 4B, 2026-12-31): with a look named, only where this is said as well. */
const OF_THE_SOUND = anyOf(
	"sounds?|audio|volume|(?:un-?)?mut(?:e|es|ed|ing)|silen\\w*|loud\\w*|quiet\\w*|nois\\w*|music|songs?|voices?|voice-?overs?|narrat\\w*|speech|hear\\w*|echo|reverb|bass|treble|duck\\w*|hiss|hum|beats?",
	"sonid\\w*|volumen|silenci\\w*|ruid\\w*|music\\w*|cancion\\w*|voz|voces|narracion|oi\\w*|escuch\\w*|son|bruit|musiques?|chansons?|voix|muet\\w*|sourdine|enten\\w*",
	"suon\\w*|rumor\\w*|musica|canzon\\w*|voc[ei]|silenzi\\w*|muto|sent\\w*|som|sons|barulh\\w*|musicas?|cancoes|voz(?:es)?|mudo|ouv\\w*|escut\\w*",
	"आवाज|साउंड|ऑडियो|वॉल्यूम|म्यूट|संगीत|गान|शोर|音|声|曲|ミュート|無音|ボリューム|オーディオ|聲|静音|靜音|歌|噪",
);

/** The tools a message, or one order of it, may be given to. `afterAText`: the step before it was on a title, which is "it" in "make it yellow". */
export function offeredFor(request: string, tools: readonly string[], afterAText = false): readonly string[] {
	const words = plain(said(request));
	// "Remove the zoom" went to a tool that only marks the clip, "Remove the mirror" to a mask (Qwen3 4B, 2026-12-31).
	const off = takenOff(request) ?? otherLength(request);
	const takes = off ? tools.filter((name) => name === toolForIt(off) || name === "editor_edit_clip") : [];
	if (takes.length > 1) return takes;
	// "Put a black box behind the title" went to the effects, and "Let the title stay until the end" to the speed.
	const onTexts = (afterAText || A_TEXT.test(words)) && !NO_TEXT.test(words);
	const looks = [...looksIn(request)];
	const ofTheLetters = IN_PIXELS.test(words) || (looks.length > 0 && !looks.some((look) => /^(?:place|size|movement|opacity)$/.test(look)));
	return tools.filter((name) => {
		// For "mirror the first clip" its settings were read, and the reply said that it is mirrored (Qwen 3.5 4B, 2026-12-30).
		if (name === "editor_get_clip" && ordersAnEdit(request) && !ASKS_TO_SEE.test(words)) return false;
		if (name === "editor_set_audio" && namesALook(request) && !OF_THE_SOUND.test(words)) return false;
		if (onTexts && (ONLY_ON[name] === "media" || (ofTheLetters && (NOT_OF_LETTERS.test(name) || (name === "editor_set_project" && !OF_THE_PROJECT.test(words)))))) return false;
		// "Give the last clip a vintage look" set the style of the graphics.
		if (name === "editor_set_look" && NO_TEXT.test(words) && !OF_THE_GRAPHICS.test(words)) return false;
		return ONLY_WHEN_NAMED[name]?.test(words) ?? true;
	});
}

/** A short id as shortIds gives them, in a reply. Not a part of a file's name: "my-video-2.mp4", "video-2.mp4". */
const SHORT_ID = "(?<![\\w.-])(?:track|clip|video|audio|image|text|graphics|captions|presenter|scene3d|object3d|background)-\\d+(?![\\w-]|[.\u2024]\\w)";
export const NAMES_AN_ID = new RegExp(SHORT_ID, "i");

/** "The second clip (video-2)" without it. */
export function withoutShortIds(reply: string): string {
	return reply.replace(new RegExp(`\\s*[([](?:ids?:? ?)?${SHORT_ID}(?:, ${SHORT_ID})*[)\\]]`, "gi"), "");
}

interface Called {
	id: string;
	kind?: string;
	text?: string;
	start?: number;
	on?: string;
}
/**
 * A reply with its short ids in words: "The longest clip is video-3" was taken out as talk of ids, and "Done." answered
 * which clip it is (2026-12-30). In English: other languages would have to say it in theirs.
 */
export function idsInWords(reply: string, clips: readonly Called[], shorten: (id: string) => string): string {
	if (!NAMES_AN_ID.test(reply) || !/\b(?:the|is|are|was|were|has|have|and)\b/i.test(reply)) return reply;
	const footage = clips.filter(({ kind, on }) => kind === "media" && on !== "audio").sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
	const names = new Map([
		...clips.flatMap(({ id, kind, text }): Array<[string, string]> => (kind === "text" && text ? [[shorten(id), `the title “${text}”`]] : [])),
		...footage.map(({ id }, i): [string, string] => [shorten(id), `the ${inWords(i > 0 && i === footage.length - 1 ? -1 : i + 1)} clip`]),
	]);
	const named = new RegExp(`(?:(?:the|a) )?(?:(?:video |media |text )?(?:clip|title|text|video|image|picture) )?(?:(?:with (?:the )?)?ids?:? )?["“'\`]?(${SHORT_ID})["”'\`]?`, "gi");
	return reply.replace(named, (all, id: string, at: number) => {
		const name = names.get(id.toLowerCase());
		if (!name) return all;
		return /(?:^|[.!?]\s+|\n)$/.test(reply.slice(0, at)) ? `${name[0].toUpperCase()}${name.slice(1)}` : name;
	});
}

/**
 * Short ids for what a model reads and writes: "video-2" for "clip-1766739874186-z1p6s8f3e", which the tab takes two
 * seconds to write and half of one to read, each time it stands there. Numbered by when the clips begin.
 */
export function shortIds(request: string) {
	const short = new Map<string, string>();
	const counts = new Map<string, number>();
	const shorten = (text: string) => [...short].sort(([a], [b]) => b.length - a.length).reduce((out, [id, name]) => out.replaceAll(id, name), text);
	return {
		/** What is on the timeline now. What was there before keeps its name. */
		learn({ tracks = [], textClips = [] }: TimelineState): void {
			const clips = tracks.flatMap(({ type, clips = [] }) => clips.map(({ id, start = 0 }) => ({ id, start, type })));
			const here = new Set([...tracks, ...clips, ...textClips].map(({ id }) => id));
			for (const [id, name] of short) if (here.has(name)) short.delete(id);
			const add = (id: string, kind = "clip") => {
				// One that is a word ("title", "main") stands in the sentences too.
				if (short.has(id) || id.length < 12 || !/\d/.test(id)) return;
				let name: string;
				do {
					counts.set(kind, (counts.get(kind) ?? 0) + 1);
					name = `${kind}-${counts.get(kind)}`;
					// Another clip's own id, or words the person wants in a title.
				} while (here.has(name) || request.includes(name));
				short.set(id, name);
			};
			for (const { id } of tracks) add(id, "track");
			for (const { id, type } of clips.sort((a, b) => a.start - b.start)) add(id, type);
			for (const { id } of textClips) add(id, "text");
		},
		/** The longest first: one id can begin like another. */
		shorten,
		/** A question, and the ids its answer may name. A schema without any stays the same object: the engines keep its grammar. */
		question: ({ prompt, schema }: { prompt: string; schema?: Record<string, unknown> }) => {
			const text = schema ? JSON.stringify(schema) : "";
			const named = shorten(text);
			return { prompt: shorten(prompt), ...(schema ? { schema: named === text ? schema : (JSON.parse(named) as Record<string, unknown>) } : {}) };
		},
		restore: (answer: string) => [...short].reduce((out, [id, name]) => out.replaceAll(`"${name}"`, () => JSON.stringify(id)), answer),
	};
}
export type ShortIds = ReturnType<typeof shortIds>;
