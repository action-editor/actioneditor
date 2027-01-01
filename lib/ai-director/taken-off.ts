/**
 * "Remove the transitions", "take the zoom off the last clip", "the title without its shadow": what is to go is no clip,
 * but something that was put on one. With the choices the tools have for it, a model in the browser put one there:
 * "Remove the transitions" set a crossfade on every cut, "Remove the shadow from the title" let the title fade in, and
 * each of them was told as gone (Qwen3 4B, 2026-12-31).
 *
 * Pure: `withoutIt` is given how a clip is read. Looks ("no blur") are in edit-words.ts, a mute in sound-words.ts. A new
 * thing needs its words in THINGS, its tool in `toolForIt` and its calls in `withoutIt`.
 */

import { ALL_OF_IT, BRINGS_BACK } from "./all-that-is-on-it";
import { clipsOn } from "./clips-on";
import { LOOK_WORDS } from "./edit-words";
import { typesOf } from "./looks";
import { withDigits } from "./number-words";
import { asksSomething } from "./phrasing";
import { readPlaces, saysEvery, saysOnly } from "./place-words";
import { lengthAsked } from "./present-values";
import { effectStays, sparedOn } from "./spared";
import { goesInOtherScripts, ON_IT, TAKE, TAKE_AROUND } from "./take-words";
import { A_TEXT, NO_TEXT } from "./text-or-clip";
import { anyOf, saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";
import { whatStays } from "./what-stays";

/** Latin letters, then the others. The first that fits is it: a "crossfade" is no "fade". */
const THINGS = {
	transition: [
		"(?:(?:zoom|fade|slide|push|wipe|swipe|black|white) )?transitions?|cross ?-?(?:fades?|dissolves?)|dissolves?|wipes?|transicion(?:es)?|disolvencias?|cortinillas?|fundidos? encadenados?|fondus? enchaines?|volets?|transizion[ei]|dissolvenz[ae]|transic(?:ao|oes)",
		"ट्रांजिशन|ट्रांसिशन|トランジション|切り替え(?:効果)?|转场|轉場|过场|過場|过渡|過渡",
	],
	fade: [
		"fad(?:e|es|ing)(?: ?-?in(?: (?:and|or) (?:fade ?-?)?out)?| ?-?outs?)?|fundidos?|desvanecimientos?|fondus?|sfumatur[ae]|esmaecimentos?",
		"फेड(?: ?(?:इन|आउट))?|フェード(?:イン|アウト)?|淡入淡出|淡[入出]",
	],
	zoom: [
		"zoom(?:s|ing)?(?: ?-?(?:in|out))?|pan(?:ning)?|ken burns|(?:camera )?movements?|(?<!slo )(?<!slow )motion(?! graphics)|acercamiento|alejamiento|movimientos?|mouvements?|moviment[oi]s?",
		"जूम|ズーム(?:イン|アウト)?|動き|缩放|縮放|推拉|运镜|運鏡",
	],
	crop: ["crop(?:ping)?|recorte|recadrage|rognage|ritaglio", "क्रॉप|クロップ|切り抜き|トリミング|裁剪|裁切"],
	rotation: ["rotation|tilt(?:ing)?|slant|rotacion|inclinacion|giro|inclinaison|rotazione|inclinazione|rotacao|inclinacao", "रोटेशन|झुकाव|घुमाव|回転|傾き|旋转|旋轉|倾斜|傾斜"],
	mirror: ["mirror(?:ing)?|flip(?:ping)?|espejo|reflejo|miroir|specchio|riflesso|espelh(?:o|amento)", "मिरर|फ्लिप|ミラー|反転|镜像|鏡像|翻转|翻轉"],
	bars: [
		"(?:black|blank|empty) (?:side ?-?)?(?:bars?|borders?|edges?|strips?|bands?|space|areas?)|(?:letter|pillar) ?-?box(?:es|ing)?|(?:barras?|bordes?|franjas?|bandas?) negr[oa]s?|(?:bandes?|barres?|bords?) noire?s?|(?:barre|bande|bordi|strisce) ner[ei]|(?:barras?|bordas?|faixas?|tarjas?) pretas?",
		"(?:काली|काले|ब्लैक) (?:पट्टि\\S*|पट्टी|बार्?स?|किनार\\S*)|黒い?(?:帯|枠|部分|余白|縁)|レターボックス|黑[边邊条條框]",
	],
	animation: ["(?:(?:zoom|fade|slide|pop|bounce|typewriter) )?animations?|animacion(?:es)?|animazion[ei]|animac(?:ao|oes)", "एनिमेशन|アニメーション|动画|動畫"],
	shadow: ["(?:drop ?-?)?shadows?|glow|sombras?|ombres?|ombr[ae]|lueur|bagliore", "छाया|शैडो|影|シャドウ?|阴影|陰影|投影|发光|發光"],
	outline: ["outlines?|borders?|strokes?|contornos?|bordes?|contours?|bordures?|bord[oi]|bordas?", "आउटलाइन|रूपरेखा|किनार\\S*|縁取り|縁|輪郭線?|アウトライン|描边|描邊|轮廓|輪廓|边框|邊框"],
	box: ["(?:black |white |colou?red )?box(?:es)?|background|backdrop|highlight|banner|recuadro|caja|fondo|encadre|boite|fond|riquadro|sfondo|caixa|fundo", "बॉक्स|बैकग्राउंड|पृष्ठभूमि|背景|ボックス|枠|底色|框"],
	underline: ["underlin(?:e|es|ing)|subrayado|soulignement|sottolineatura|sublinhado", "अंडरलाइन|下線|アンダーライン|下划线|下劃線"],
	italics: ["italics?|cursivas?|italiques?|corsivo|italico", "इटैलिक|斜体|斜體|イタリック"],
	bold: ["bold(?:ness|ing)?|negritas?|gras|grassetto|negrito", "बोल्ड|太字|ボールド|粗体|粗體|加粗"],
} as const satisfies Readonly<Record<string, readonly [string, string]>>;
export type Thing = keyof typeof THINGS | "everything";

/** Of letters alone. "The shadow on his face" is in the picture. */
const OF_LETTERS: Partial<Readonly<Record<Thing, Record<string, unknown>>>> = {
	shadow: { shadowColor: null },
	outline: { strokeColor: null },
	box: { backgroundColor: null },
	underline: { underline: false },
	italics: { italic: false },
	bold: { bold: false },
};
const CAPTIONS = anyOf("captions?|subtitles?|subs|subtitulos?|sous titres?|sottotitoli|legendas?", "कैप्शन|सबटाइटल|字幕|キャプション");
const OF_A_SOUND = anyOf(
	"sounds?|audio|volume|music|songs?|voices?|sonido|volumen|musica|voz|son|musique|voix|suono|voce|som",
	"आवाज|संगीत|साउंड|音楽|音声|音乐|音樂|声音|聲音|音量",
);

/** Between the verb and the thing: "remove BOTH OF THE last clip's fades". Not "remove the clip AND fade …". */
const BETWEEN =
	"((?:(?!(?:and|then|with|without|from|on|after|before|until|when|while|or|to|y|con|sin|luego|desde|en|et|avec|sans|puis|sur|depuis|poi|senza|ou|com|sem|em|depois|para)\\b)[\\p{L}\\p{N}]+ ){0,5}?)";
/** "Remove the fading title" is about the title. */
const NO_NOUN = "(?! (?:clips?|videos?|titles?|texts?|headings?|headlines?|scenes?|shots?|photos?|pictures?|images?|ones?|parts?|logos?|sections?|titulos?|textos?|titres?|textes?|titol[oi]|test[oi]|clipes?)(?![\\p{L}\\p{N}]))";
const GOES = (Object.entries(THINGS) as Array<[Thing, readonly [string, string]]>).map(([what, [latin, others]]): [Thing, RegExp[], RegExp] => [
	what,
	[
		new RegExp(`(?<![\\p{L}\\p{N}])(?:${TAKE}) ${BETWEEN}(${latin})(?![\\p{L}\\p{N}])${NO_NOUN}`, "u"),
		new RegExp(`(?<![\\p{L}\\p{N}])(?:${TAKE_AROUND[0]}) ${BETWEEN}(${latin})(?: (?:effect|animation))? (?:${TAKE_AROUND[1]})(?![\\p{L}\\p{N}])`, "u"),
	],
	anyOf(latin, others),
]);
/** "Straighten the last clip" names no tilt. */
const STRAIGHTEN = anyOf(
	"straighten(?: (?:out|up))?|un ?-?(?:rotate|tilt)|enderez\\w*|redress(?:e|er|ez)|raddrizz\\w*|endireit\\w*",
	"सीध[ाीे] (?:कर|करो|करें|करना|कर दो)(?![\\p{L}\\p{M}])|(?:まっすぐ|真っ直ぐ|真っすぐ|水平)に(?:して|し|直して|直し|戻して)|[摆擺扶拉放转轉](?:正|直)",
);
/** "Make the last clip fill the frame" names no bars. */
const FILLS = anyOf(
	"(?:make |have |let )?(?:(?:it|them) )?fill(?:s|ing)? (?:up )?(?:the |my )?(?:whole |entire |full )?(?:frame|screen|picture|canvas|format)|(?:in(?:to)? |to )?full ?-?screen|edge to edge",
	"(?:que )?(?:llen(?:e|en|a|ar)|ocup(?:e|en|a|ar)|cubr(?:a|an|e|ir)) (?:toda )?(?:la )?pantalla|(?:a|en) pantalla completa",
	"(?:que )?rempli(?:s|r|t|sse|ssent)? (?:pas )?(?:tout )?(?:l ecran|le cadre|l image)|(?:en )?plein ecran",
	"(?:che )?riemp\\w+ (?:tutto )?(?:lo schermo|il quadro|l inquadratura)|a (?:tutto schermo|schermo intero)",
	"(?:que )?(?:preench|ocup|ench)\\w+ (?:toda )?a tela(?: (?:toda|inteira))?|(?:em )?tela cheia",
	"(?:फुल ?स्क्रीन|पूरी स्क्रीन(?: (?:पर|में))?)(?: (?:भर(?:ो|ें|ना| दो)|कर(?:ो|ें|ना| दो)|बना(?:ओ|एं| दो)))?|(?:全画面|フルスクリーン|画面(?:いっぱい|全体))(?:に(?:広げて|して|する)?)?(?:表示(?:して)?)?|(?:[铺鋪填撑撐充]满?滿?(?:整个|整個)?(?:屏幕|螢幕|画面|畫面))|全屏(?:显示|顯示)?",
);
const MAKES = /(?<![\p{L}\p{N}])(?:make|let|get|have|put|set|turn|should|must|needs? to|haz(?: que)?|pon(?:er|ga)?|deja|mets|mettez|fais(?: que)?|rends|metti|fai(?: in modo)?|rendi|deixe|faca(?: com)?(?: que)?|coloque|ponha)(?![\p{L}\p{N}])/gu;
const GOES_ELSEWHERE = (Object.entries(THINGS) as Array<[Thing, readonly [string, string]]>).map(([what, [, others]]): [Thing, RegExp[]] => [what, goesInOtherScripts(others)]);

/** Beside the thing and the names of clips, all that such an order says. */
const BESIDE_IT = anyOf(
	"(?<=clipe?s? )1|effects?|styles?|completely|entirely|between|whole|start|beginning|end|ending|video|title|text|heading|headline|efectos?|estilo|entre|principio|inicio|final|fin|titulo|texto|effets?|debut|titre|texte|effett[oi]|stile|tra|fra|inizio|fine|titolo|testo|efeitos?|comeco|fim",
	"इफेक्ट|प्रभाव|के बीच|बीच|शुरू|अंत|वीडियो|शीर्षक|टाइटल|टेक्स्ट|効果|エフェクト|間|最初|最後|動画|タイトル|見出し|テキスト|文字|效果|特效|之间|之間|中间|中間|开头|開頭|结尾|結尾|视频|視頻|标题|標題|文本",
);

export interface TakenOff {
	what: Thing;
	/** Of a fade: which one. Of a transition: the one into the clip, or out of it. */
	side: "entry" | "exit" | null;
	/** The message without it: "the last clip". */
	rest: string;
	/** It names clips by their place, in words that may not be read for certain. */
	names: boolean;
	/** Between them: "between the first and the second clip". */
	between: boolean;
	/** "From the titles", "from all clips". */
	from: "texts" | "clips" | null;
	/** Every word of the message is accounted for. */
	plain: boolean;
	/** "The transitions", "every fade". */
	several: boolean;
	/** "The first transition": which of them, -1 the last. */
	nth: readonly number[] | null;
	/** "Make the crossfades shorter": it stays, and takes this long, from how long it takes now. */
	lasts?: (now: number) => number;
	/** "Reset the last clip but keep the zoom": of everything, what stays, in plain words. */
	but?: string;
}

/** "Remove everything I added to the last clip", "reset it". Undefined: the message says no such thing. */
function allOfIt(request: string): TakenOff | null | undefined {
	const words = saidWords(request);
	// "Delete everything from the last clip on" is about clips.
	const all = clipsOn(request) ? null : ALL_OF_IT.exec(words);
	if (!all) return undefined;
	const read = asRead(request, words, "everything", "", without(words, all).replace(BRINGS_BACK, " ").trim().replace(ON_IT, "").replace(/^(?:all|dall|dell|sull|nell) (?=ultim|[io]n)/, "").replace(/\s+/g, " ").trim());
	return read?.plain && read.names && !read.from?.startsWith("texts") && !turnedRound(read.rest) ? read : null;
}
/** The clip that such a message names is where it goes, and not what goes. */
export const takesAllOffIt = (request: string): boolean => !clipsOn(request) && ALL_OF_IT.test(saidWords(request)) && readPlaces(request).named.length > 0;
const names = (thing: Thing, words: string): boolean => GOES.some(([what, , its]) => what === thing && its.test(words));
const ITS_SPEED = anyOf("speed|(?:slow|fast) ?-?(?:mo(?:tion)?|forward)|velocidad|camara lenta|vitesse|ralenti|velocita|rallentatore|velocidade|camera lenta", "स्पीड|गति|रफ्तार|速度|スピード|スロー|慢动作|慢動作|快进|快進");
/** Something on a clip that can stay while the rest goes, or a sound: none is touched. "But keep the logo" says more. */
const isOnAClip = (words: string): boolean => ITS_SPEED.test(words) || OF_A_SOUND.test(words) || [...GOES.map(([, , its]) => its), ...LOOK_WORDS.map(([, its]) => its)].some((its) => its.test(words)) || effectStays(words, "saturation");

/** What the message takes off, or null: it takes off nothing, or a clip, or two things. */
export function takenOff(request: string): TakenOff | null {
	const spared = sparedOn(request);
	const others = spared && allOfIt(spared.rest);
	if (spared && others) return isOnAClip(spared.stays) ? { ...others, but: spared.stays } : null;
	const words = saidWords(request);
	const behind = thenItGoes(request, words);
	if (behind) return behind;
	for (const [i, [what, patterns]] of GOES.entries()) {
		const latin = patterns.map((pattern) => pattern.exec(words)).find((match) => match !== null);
		const found = latin ?? GOES_ELSEWHERE[i][1].map((pattern) => pattern.exec(words)).find((match) => match !== null);
		if (!found) continue;
		const says = GOES[i][2].exec(found[latin ? 2 : 1]);
		// "去掉最后一个片段的缩放": the clip stands between the verb and the thing.
		const among = latin ? latin[1] : found[1].slice(0, says?.index);
		const read = asRead(request, words, what, says?.[0] ?? "", without(words, found, among));
		// "I don't like the red outline, make it blue".
		return turnedRound(read?.rest ?? "-") || (!read?.plain && ANOTHER_WAY.test(words)) ? null : read;
	}
	const upright = STRAIGHTEN.exec(words);
	if (upright) {
		const read = asRead(request, words, "rotation", "", without(words, upright));
		return turnedRound(read?.rest ?? "-") ? null : read;
	}
	const wide = FILLS.exec(words);
	if (wide) {
		// "Play it in full screen", "fill the screen with red".
		const read = asRead(request, words, "bars", "", without(words, wide).replace(MAKES, " ").replace(/\s+/g, " ").trim());
		return read?.plain && !turnedRound(read.rest) ? read : null;
	}
	// "I want hard cuts instead of the crossfades". Not "a clean cut at 5 seconds".
	const cut = PLAIN_CUT.exec(words);
	if (cut && !/\d/.test(words.replace(TWO_NUMBERS, ""))) {
		const read = asRead(request, words, "transition", "transitions", without(words, cut).replace(INSTEAD, " ").replace(MAKES, " ").replace(/\s+/g, " ").trim());
		if (read?.plain && !turnedRound(read.rest)) return { ...read, several: !read.names };
	}
	const all = allOfIt(request);
	if (all !== undefined) return all;
	// "No zoom on the last clip", "the title without its shadow": where nothing else is said.
	const none = NONE_OF_IT.map((pattern) => pattern.exec(words)).find((match) => match !== null);
	const [what] = (none && GOES.find(([, , names]) => names.exec(none[1])?.[0] === none[1])) ?? [];
	const read = none && what && asRead(request, words, what, none[1], without(words, none));
	return read && read.plain && !turnedRound(read.rest) ? read : null;
}
/** "The zoom on the second clip is annoying, get rid of it": what is named before is "it". */
const THEN_IT_GOES = new RegExp(
	`^(.+?)(?:[,.;:!、，；。！] ?| (?:and|so|y|et|e) |から|ので)(?:(?:so|and|please|just|y|asi que|por favor|et|alors|donc|e|quindi|per favore|entao) )*(?:${[
		"(?:remove|delete|drop|clear|cancel|ditch|get rid of|lose|kill) (?:it|them|that|this)|(?:take|turn|switch|get) (?:it|them|that|this) (?:off|away|out)|make (?:it|them) (?:go away|disappear|stop)",
		"(?:quita|elimina|borra|saca)(?:me)?l[oa]s?|(?:enleve|supprime|retire|vire)z?-(?:le|la|les)(?:-moi)?|(?:togli|rimuovi|elimina|leva)l[oaie]",
		"(?:tir[ae]|remov[ae]|apag(?:a|ue)) (?:isso|el[ea]s?)|(?:tire|remova|apague)-(?:o|a|os|as)",
		"(?:इसे |उसे |इसको )?(?:हटा|निकाल)(?:ओ| दो|एं| दें)|(?:それ[をは]?)?(?:消し|外し|なくし|取っ|削除し)て|(?:把它)?(?:去掉|删掉|刪掉|删除|刪除|取消|关掉|關掉|移除)它?吧?",
	].join("|")})(?: (?:please|por favor|per favore|now|entirely|completely))?[.!。！\\s]*$`,
	"u",
);
const HOW_IT_IS = /(?<![\p{L}\p{N}])(?:(?:is|are|was|do|does)n t|is|are|looks?|feels?|seems?|was|were|makes?|distracts?|annoys?|es|esta|estan|son|se ven?|quedan?|est|sont|fait|font|gene|e|sono|sembra(?:no)?|parecem?|ficam?|ficou)(?![\p{L}\p{N}]).*$/u;
function thenItGoes(request: string, words: string): TakenOff | null {
	const all = THEN_IT_GOES.exec(words)?.[1] ?? "";
	const front = all.replace(HOW_IT_IS, "");
	for (const [what, , names] of GOES) {
		const found = names.exec(front);
		if (!found) continue;
		// "ズームがうるさいから消して": how it is stands behind it.
		const told = OTHER_LETTERS.test(found[0]) ? front.slice(0, found.index + found[0].length) : front;
		return turnedRound(told) ? null : asRead(request, told, what, found[0], without(told, found).replace(/^(?:the|el|la|los|las|le|les|lo|il|gli|i|o|a|os|as|l) /, "").replace(ON_IT, ""));
	}
	return null;
}
const SOMETHING = (at: 0 | 1) => Object.values(THINGS).map((names) => names[at]).join("|");
const NONE_OF_IT = [
	new RegExp(`(?<=^|[,.;] ?|(?<![\\p{L}\\p{N}])(?:and|with|y|con|et|avec|e|com) |(?<=[\\p{L}\\p{N}]) (?=without|sin |sans |senza |sem ))(?:please |por favor )?(?:no(?: more)?|without(?: (?:an?|any|its|the|that))?|sin(?: (?:el|la|su))?|nada de|sans(?: (?:le|la|l|son|sa))?|(?:pas|plus) d(?:e|u)?|senza(?: (?:il|lo|la|l))?|niente|sem(?: (?:o|a))?|nada de) (${SOMETHING(0)})(?![\\p{L}\\p{N}])${NO_NOUN}`, "u"),
	new RegExp(`(${SOMETHING(1)})(?:効果|エフェクト)?(?:なし|無し)(?:で|に|に?して)?`, "u"),
	new RegExp(`(?:无|無|没有|沒有)(${SOMETHING(1)})`, "u"),
	new RegExp(`(?:बिना|बगैर) (${SOMETHING(1)})(?: के)?(?![\\p{L}\\p{M}])`, "u"),
	new RegExp(`(${SOMETHING(1)}) के (?:बिना|बगैर)(?![\\p{L}\\p{M}])`, "u"),
];
const INSTEAD = new RegExp(`(?<![\\p{L}\\p{N}])(?:(?:instead|in place) of|rather than|not|no|without|en (?:vez|lugar) de|sin|y no|au lieu d(?:e|es|u)|sans|et (?:pas|non)|invece (?:di|dei|delle|della)|senza|e non|em vez d(?:e|as|os)|sem|e nao) (?:(?:the|any|a|an|these|those|las?|los|les?|l|gli|i|as|os|o|a|de|des) )*(?:${THINGS.transition[0]}|${THINGS.fade[0]})(?![\\p{L}\\p{N}])`, "u");
const SAID_FIRST = /^[^\p{L}\p{M}\p{N}]*(?:(?:please|now|then|and|also|just|ok(?:ay)?|can you|could you|por favor|per favore|s il (?:te|vous) plait)(?![\p{L}\p{M}\p{N}])[, ]*)*/u;
/** "Remove THE black bars on the last clip". */
const ITS_ARTICLE = /(^| )(?:the|any|el|la|los|las|le|les|lo|il|gli|i|o|a|os|as|l) (?=(?:from|on|off?|in|at|to|del?|en|al|sur|dans|du|aux?|di|dell[oa]?|dal(?:l|la)?|su|sull?a?|nell?a?|n[oa]s?|d[oa]s?|ao) )/;
/** In "No quites el zoom" the "no" stands in front of it: read as "on the", the zoom went. */
function without(words: string, found: RegExpExecArray, among = ""): string {
	const before = words.slice(0, found.index).replace(SAID_FIRST, "").trim();
	const left = `${before} ${among} ${words.slice(found.index + found[0].length)}`.replace(/\s+/g, " ").trim().replace(ITS_ARTICLE, "$1");
	return (before ? left : left.replace(ON_IT, "")).trim();
}

/** `left`: the message without the thing, and without the words that take it off. */
function asRead(request: string, words: string, what: Thing, thing: string, left: string): TakenOff | null {
	const ofLetters = A_TEXT.test(words);
	const between = what !== "animation" && BETWEEN_THEM.test(left);
	const way = what !== "transition" || between ? null : AFTER.test(left) ? "exit" : BEFORE.test(left) ? "entry" : null;
	const rest = (between ? left.replace(BETWEEN_THEM, " ").replace(NOUN_BEFORE_AND, "").replace(TWO_NUMBERS, "$1s $2 $3 $4") : way ? left.replace(way === "exit" ? AFTER : BEFORE, " ") : left).replace(/\s+/g, " ").trim();
	if (CAPTIONS.test(words) || OF_A_SOUND.test(words)) return null;
	// "The shadow and the outline" are two.
	if (GOES.some(([other, , names]) => other !== what && names.test(rest))) return null;
	// "Make the title fill the screen".
	if (what === "bars" && ofLetters) return null;
	if (what === "animation" || what === "box" ? !ofLetters : what in OF_LETTERS && !ofLetters && NO_TEXT.test(words)) return null;
	const side = what !== "fade" ? way : /\bin\b.*\bout\b/.test(thing) ? null : /\bin$|इन$|イン$|^淡入$/.test(thing) ? "entry" : /\bouts?$|आउट$|アウト$|^淡出$/.test(thing) ? "exit" : AT_THE_END.test(rest) ? "exit" : AT_THE_START.test(rest) ? "entry" : null;
	const nth = whichOne(rest);
	return {
		what,
		side,
		rest,
		between,
		names: readPlaces(rest).named.length > 0,
		nth,
		from: ofLetters ? (NO_TEXT.test(words) ? null : "texts") : NO_TEXT.test(words) ? "clips" : null,
		plain: saysOnly(nth ? withANoun(rest) : rest, new RegExp(BESIDE_IT.source, "gu")),
		several: what === "bars" || saysEvery(request) || (ofLetters || what in OF_LETTERS ? SEVERAL_TEXTS.test(words) : OTHER_LETTERS.test(thing) || /s$|(?:transizioni|dissolvenze|animazioni|sfumature|movimenti)$/.test(thing)),
	};
}
const OTHER_LETTERS = /[\u0900-\u097f\u3040-\u30ff\u4e00-\u9fff]/;

/** "The transitions look cheap", "lose the crossfade", "the title has to go without its box". Beside these, the words that turn an order round. */
const NOT_WANTED = anyOf(
	"stop(?:s|ped)?|los(?:e|es|ing)|kill|rid|out|off|away|gone|has to go|must go|should go|unwanted|annoy\\w*|ugly|cheap\\w*|cheesy|tacky|distract\\w*|hate|dislike|too much|enough|back|prefer",
	"sin|nada|fuera|dej(?:a|ar|e|en) de|sobran?|molest\\w*|fe[oa]s?|cansa\\w*|basta|prefiero",
	"sans|plus de|rien|arret\\w*|moches?|laids?|genant\\w*|gene|enerv\\w*|assez|prefere",
	"senza|niente|basta|brutt\\w*|fastidi\\w*|troppo|preferisco",
	"sem|nada|chega|par(?:e|ar) de|fei[oa]s?|atrapalh\\w*|irrit\\w*|prefiro",
	"बंद|बेकार|खराब|ज्यादा|いら|要ら|やめ|不要|なし|無し|うるさ|邪魔|じゃま|ださ|ダサ|目障り|多すぎ|难看|難看|多余|多餘|太多|烦|煩|讨厌|討厭|无|無",
);
const ADDS = anyOf(
	"add(?:ing)?|insert\\w*|create|write|new|another|agreg\\w*|anad\\w*|crea\\w*|escrib\\w*|nuev[oa]s?|ajout\\w*|inser\\w*|creer|ecri\\w*|nouve\\w*|aggiung\\w*|scriv\\w*|nuov[oa]|adicion\\w*|escrev\\w*|nov[oa]s?",
	"जोड|लिख|नया|नई|追加|入れ|新し|加上|添加|新增|写|寫|插入",
);
/** "Not so long", "too fast", "not dark enough": less of it or more, and not none. */
const BY_DEGREES = anyOf(
	"(?:so|too|that|this|as|very|quite|less|more|a (?:bit|little)|slightly) (?:long|short|fast|slow|quick|slowly|quickly|big|small|large|huge|tiny|thick|thin|wide|narrow|dark|light|bright|strong|weak|heavy|hard|soft|subtle|high|low|early|late|far|close|visible|loud|quiet)|(?:slow|fast|long|short|bigg|small|thick|thinn|dark|light|bright|soft|strong|weak|quick|wid|narrow|high|low|earli|lat)er|(?<=(?:not|n t|never|nowhere) (?:[^ ]+ ){0,4}?)enough",
	"(?:tan|demasiado|muy|mas|menos) (?:larg|cort|rapid|lent|grand|pequen|grues|fin|oscur|clar|fuert|debil|alt|baj|tard|tempran|pront)\\w*",
	"(?:si|trop|tres|aussi|plus|moins|assez) (?:long|court|rapid|vit|lent|grand|petit|gros|epais|fin|sombr|clair|fort|faibl|haut|bas|tard|tot)\\w*",
	"(?:cosi|troppo|molto|piu|meno|abbastanza) (?:lung|cort|veloc|lent|grand|piccol|spess|sottil|scur|chiar|fort|debol|alt|bass|tard|prest)\\w*",
	"(?:tao|muito|demasiado|mais|menos) (?:long|curt|rapid|lent|grand|pequen|gross|fin|escur|clar|fort|frac|alt|baix|tard|ced)\\w*",
	"(?:इतन\\S*|बहुत|ज्यादा|कम|काफी) (?:लंब|लम्ब|छोट|तेज|धीम|बड|मोट|पतल|गहर|हल्क)|(?:大き|小さ|長|短|速|早|遅|暗|明る|濃|薄|太|細|強|弱)(?:すぎ|く)|(?:太|这么|這麼|那么|那麼|更|再|不够|不夠)(?:长|長|短|快|慢|大|小|粗|细|細|深|浅|淺|亮|暗|强|強|弱|早|晚)|(?:长|長|短|快|慢|大|小|粗|细|細|深|浅|淺|亮|暗|强|強|弱|早|晚)(?:一?[点點]|一些)",
);
/** "The outline is ugly, make it black". Not "…, make it go away", nor "…, and make the title red". */
const ANOTHER_WAY = new RegExp(
	`(?:[,.;:!、，；。！] ?|(?<![\\p{L}\\p{N}])(?:and|but|so|just|y|pero|solo|et|mais|e|ma|mas) )(?:(?:please|just|rather|better|mejor|plutot|piuttosto|melhor|so|solo) )*(?:${[
		"(?:make|turn|set|change|switch|swap|paint|colou?r|use|try|give|put|move|have)(?! (?:it|them|that|this) (?:off|out|away|gone|go|disappear|vanish|stop|not)\\b)(?! (?:off|out|away|the|my|our)\\b)",
		"hazl[oa]s?|ponl[oa]s?|cambial[oa]s?|(?:haz|pon|cambia|usa|prueba)(?! (?:el|la|los|las|mi) )|(?:rends|mets|fais|change|remplace)-(?:le|la|les)|(?:utilise|essaie)",
		"fal(?:lo|la|li|le)|mettil[oaie]|rendil[oaie]|cambial[oaie]|prova|(?:faz|faca|deix[ae]|mud[ae]|coloc[ae]|coloque|troca|troque|use|poe|ponha)(?! (?:o|os|as|meu|minha) )",
	].join("|")})(?![\\p{L}\\p{N}])|(?<!オフ|なし|無し)に(?:して|変えて|変更)|改成|改为|改為|换成|換成|变成|變成|में बदल|(?<!बंद )(?:कर (?:दो|दें)|करो)|बना(?:ओ| दो| दें)`,
	"u",
);
/** "No, make the shadow red": the "no" is about what was done before. */
const NO_RATHER = /^\W*(?:no|nope|nah|non|nao)[,.!]+ ?(?:(?:please|por favor|per favore) )?(?:make|turn|change|set|paint|colou?r|haz|pon|cambia|rends|mets|rendi|metti|fai|deix[ae]|faz|faca|mud[ae])(?![\p{L}])(?!.*(?<![\p{L}])(?:away|disappear|vanish|stop|off|gone|not|without|sin|sans|senza|sem)(?![\p{L}]))/u;
/** "Zoom out instead of in", "the other way round": the same thing, and no other clip. */
const THE_OTHER_WAY = anyOf(
	"(?:instead of|rather than|(?:and )?not) (?:in|out)(?= *$| on )|(?:in )?(?:the )?(?:other|opposite) (?:way|direction)(?: a?round)?",
	"al reves|en (?:la )?(?:otra direccion|direccion contraria)|en (?:el )?(?:otro sentido|sentido contrario)",
	"dans l (?:autre sens|autre direction)|dans le sens (?:contraire|inverse)|a l (?:envers|inverse)",
	"(?:nell|in) altr[ao] (?:direzione|senso)|(?:nella |in )?direzione opposta|al contrario",
	"n[oa] outr[oa] (?:sentido|direcao)|na direcao (?:oposta|contraria)|ao contrario",
	"दूसरी (?:तरफ|दिशा)|उल्टा|उल्टी|逆に|逆方向|反対(?:に|方向)|反过来|反過來|反方向|相反",
);
/** "The title needs a shadow, it's not readable". */
const LACKS_IT = anyOf(
	"(?<!(?:n t|not|never|no longer) )needs?(?! to )|could (?:use|do with)|missing|lacks?|should (?:have|get)|(?:has|have|got) no|there (?:is|are|s) no",
	"necesitan?|faltan?|deberian? tener|no (?:tiene|tienen|hay)",
	"besoin|manquent?|manque|il faut|n (?:a|ont) pas|il n y a pas",
	"bisogno|mancano?|serv(?:e|ono)|dovrebber?o? avere|non (?:ha|hanno|c e|ci sono)",
	"precisam?|faltam?|deveriam? ter|nao (?:tem|ha)",
	"(?<!नहीं |नही )चाहिए|की जरूरत|必要|ほしい|欲しい|足りない|需要|缺|少了|没有|沒有|应该有|應該有",
);
/** "A hard cut": what it is without a transition. */
const PLAIN_CUT = anyOf(
	"(?:hard|straight|plain|clean|simple|normal|direct) cuts?|cortes? (?:sec[oa]s?|direct[oa]s?|limpi[oa]s?|simples?)|coupes? (?:franches?|seches?|nettes?|simples?|directes?)|cuts? (?:francs?|secs?)|(?:stacch?[oi]|tagli[o]?) (?:nett[oi]|secch?[oi]|semplic[ei])",
	"(?:हार्ड|सीधा|सीधे) कट|(?:普通|ただ|単純|シンプル|ハード)(?:の|な)?カット|硬切|直切|直接切",
);

/** "Fade the last clip out": the word itself is the order. A fade that was not there was to go for it (2026-12-31). */
const MOVES_OUT = /^(?:(?:please|now|then|and|also|can you|could you|just) )*(?:fade|zoom|slide|dissolve|ease) (?:(?:the|it|this|that|them|my|our|these|those|all|both|every)(?: [\p{L}\p{N}]+){0,5} )?out(?! of)(?= |$)/u;
/**
 * The same of a message that only seems to say so: it names one such thing beside a word for "no", "stop" or "ugly". The
 * model is asked whether it is to go (open-video-questions.ts, `whetherItGoes`). Null where the order is plain, or is
 * "Don't remove the zoom".
 */
export function perhapsOff(request: string): TakenOff | null {
	const words = saidWords(request);
	if (MOVES_OUT.test(words)) return null;
	// "Don't touch the zoom", "the crossfades should not be so long", "isn't there a zoom?", "add a title without a shadow".
	if (whatStays(request) || BY_DEGREES.test(words) || ANOTHER_WAY.test(words) || THE_OTHER_WAY.test(words) || NO_RATHER.test(words) || LACKS_IT.test(words) || asksSomething(request)) return null;
	if (takenOff(request) || ADDS.test(words) || STRAIGHTEN.test(words) || GOES.some(([, patterns], i) => [...patterns, ...GOES_ELSEWHERE[i][1]].some((goes) => goes.test(words)))) return null;
	const maybe = (read: TakenOff | null) => read && { ...read, plain: false };
	// "The last clip doesn't fill the screen".
	const wide = FILLS.exec(words);
	if (wide) return turnedRound(without(words, wide)) || / pas /.test(wide[0]) ? maybe(asRead(request, words, "bars", "", without(words, wide))) : null;
	const [what, found] = GOES.map(([thing, , names]): [Thing, RegExpExecArray | null] => [thing, names.exec(words)]).find(([, match]) => match) ?? [];
	const cut = found || /\d/.test(words.replace(TWO_NUMBERS, "")) ? null : PLAIN_CUT.exec(words);
	if (cut) return maybe(asRead(request, words, "transition", cut[0], without(words, cut)));
	if (!what || !found) return null;
	const left = without(words, found);
	// "Not a wipe, a crossfade", "no bounce, just a fade".
	if (/(?:^| )(?:just|only|rather|simply)(?: an?)? $/.test(words.slice(0, found.index)) || GOES.some(([thing, , names]) => thing === what && names.test(left))) return null;
	// Nobody puts black bars there: "The last clip has black bars".
	return what === "bars" || turnedRound(left) || NOT_WANTED.test(left) ? maybe(asRead(request, words, what, found[0], left)) : null;
}
/** All that is said of a length, beside the thing itself: "a bit shorter", "take 2 seconds", "speed up". */
const SAYS_HOW_LONG = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:${[
		"(?:give|allow|leave|da(?:r|le|les)?|donnez?|laissez?|dai|de)(?=.* (?:more|less|mas|menos|plus|moins|piu|meno|mais) (?:de )?(?:time|tiempo|temps|tempo)(?: |$))|aux|alle|agli|ai|(?:(?:a (?:bit|little)|un poco|un peu|un po|um pouco) )?(?:more|less|mas|menos|plus de|moins de|piu|meno|mais) (?:time|tiempo|temps|tempo)",
		"(?:(?:much|a (?:lot|bit|little|tad|touch)|slightly|somewhat|way|far|even|(?:twice|half|double) as|as|more|less|not so|in) )*(?:longer|shorter|slower|slowly|faster|quicker|quickly|snappier|snappy|long|short|slow(?! ?down)|fast|quick|half)(?: (?:than (?:now|before|it is|they are)|as (?:now|before)))?|speed(?: ?up)?|slow ?down|(?<=(?:speed|slow) .*)(?:up|down)|lengthen|shorten|extend|stretch|prolong|reduce|increase|decrease|(?:the )?(?:length|duration|speed) of|last(?:s|ing)?(?= (?:for |only |about |just |around )*(?:\\d|longer|shorter|twice|half|as ))|takes?|taking|be|each|for|to|by|about|only|double|twice",
		"(?:(?:mucho|un poco|algo|muy|mas|menos|el doble de|la mitad de|tan) )*(?:larg[oa]s?|cort[oa]s?|lent[oa]s?|rapid[oa]s?|breves?)|alarg\\w*|acort\\w*|aceler\\w*|ralentiz\\w*|prolong\\w*|reduc\\w*|aument\\w*|(?:la )?(?:duracion|velocidad) de|dur(?:e|en|a|an|ar)|que|a la mitad|por|de|a|en|solo",
		"(?:(?:beaucoup|un peu|tres|plus|moins|deux fois|si) )*(?:longue?s?|courte?s?|lente?s?|rapides?|vite|breves?|bref)|r?allong\\w*|raccourci\\w*|acceler\\w*|ralenti\\w*|redui\\w*|augment\\w*|(?:la )?(?:duree|vitesse) d(?:e|es|u)|dur(?:e|ent|er)|que|pendant|seulement|qu",
		"(?:(?:molto|un po|un poco|piu|meno|il doppio|cosi) )*(?:lung(?:o|a|hi|he)|cort[oaie]|lent[oai]|lente|veloc[ei]|rapid[oaie]|brev[ei])|allung\\w*|accorci\\w*|rallent\\w*|riduc\\w*|(?:la )?(?:durata|velocita) d\\w+|dur(?:i|ino|a|ano|are)|che|per|di",
		"(?:(?:muito|um pouco|bem|mais|menos|tao) )*(?:long[oa]s?|curt[oa]s?|demorad[oa]s?|lent[oa]s?|rapid[oa]s?|breves?)|along\\w*|encurt\\w*|desaceler\\w*|reduz\\w*|(?:a )?(?:duracao|velocidade) d[aeo]s?|dur(?:em|ar)|pela metade",
		"(?:por |de |a |en |em |per |di )*\\d+(?:[.,]\\d+)? ?(?:s|secs?|seconds?|segundos?|secondes?|second[oi])(?: (?:longer|shorter|long|less|more|each|(?:de )?(?:mas|menos|plus|moins)|(?:in )?(?:piu|meno)|(?:a )?mais))?",
	].join("|")})(?![\\p{L}\\p{N}])|${[
		"\\d+(?:\\.\\d+)? ?(?:सेकंड(?: (?:का|की|के|तक))?|秒(?:間|钟|鐘)?(?:に|で|だけ)?)|(?:(?:थोड\\S*|बहुत|और) )*(?:लंब\\S*|लम्ब\\S*|छोट\\S*|धीम\\S*|धीर\\S*|तेज|कम|ज्यादा)|(?:की |का )?(?:अवधि|गति|स्पीड|समय)(?: को)?|(?:कर|बना|रख|चल|हो|बढ|घट)\\S*|(?:दो|दें|दीजिए)(?![\\p{L}\\p{M}])",
		"(?:もっと|もう|少し|ちょっと|だいぶ|かなり)|(?:長|短|遅|早|速)(?:く|め(?:に)?)|ゆっくり|の?(?:長さ|時間|速度|スピード)[をは]?|(?:伸ば|延ば|縮め|上げ|下げ|変え|し)て|ください|[让讓把将將给給再更]|[变變弄调調改设設]?[得成为為到]?(?:[长長短快慢](?:一?[点點些]|一些)?)|的?(?:时长|時長|时间|時間|长度|長度|速度)|(?:延长|延長|缩短|縮短|加快|放慢|减慢|減慢)(?:到|至|了|为|為|成)?(?:一?[点點些]|一些)?|[改设設调調变變](?:成|为|為|到)|持续|持續",
	].join("|")}`,
	"gu",
);
const NOUNS = "titles?|texts?|headings?|headlines?|words?|captions?|clips?|clipes?|videos?|photos?|pictures?|images?|shots?|scenes?|logos?|ones?|it|them|everything|titulos?|textos?|titres?|textes?|titol[oi]|test[oi]|fotos?|escenas?|tomas?";
/** "THE zoom", "its red outline". Not "make THE clip blurry", "put THE clip in sepia". */
const THE_ONE = new RegExp(
	`(?<![\\p{L}\\p{N}])(?:the|its|this|that|these|those|my|our|your|s|el|la|los|las|su|sus|est[ea]|es[ea]|mi|del|al|le|les|l|ce|cet|cette|ces|son|sa|mon|ma|du|au|lo|il|gli|i|quell?[oa]?|quest[oa]?|dell[oa]?|dei|degli|delle|nell?[oa]?|sull?[oa]?|o|os|as|ess[ea]|d[oa]s?|n[oa]s?|ao)(?: (?!(?:${NOUNS}|in|en|em|to|into|a|as|with|without|con|avec|com|of|de|di|on|from|and|or|y|et|e)(?![\\p{L}\\p{N}]))[\\p{L}\\p{N}]+){0,2} $`,
	"u",
);
/** "The title outline". Not "let the title zoom in". */
const OF_THE_TITLE = /(?<![\p{L}\p{N}])(?:the|this|that|my|our|both|all) (?:(?:first|second|third|last|other) )?(?:titles?|texts?|headings?|headlines?) (?:s )?$/u;
/** In Portuguese "a sombra" is the shadow, in English "a shadow" is a new one. */
const THE_ONE_IN_PORTUGUESE = /^(?:sombra|caixa|borda|animac|rotac|inclinac)/;
/** "I don't like red outlines". */
const NONE_LIKED = /(?<![\p{L}\p{N}])(?:(?:don|doesn) t (?:really )?(?:like|want|need)|hate|dislike|no me gustan?|n aime pas|non mi piac\w+|nao gosto d\w+)(?: [\p{L}\p{N}]+){0,3} $/u;
/** In Hindi, Japanese and Chinese the thing has no article, and the same word is what is done: "ズームして", "ज़ूम करो", "缩放一下". */
const DOES_IT = /^(?:イン|アウト)?(?:して|する|させ|したい)|^ ?(?:इन |आउट )?(?:कर|करो|करें|करना|किया)(?![\p{L}\p{M}])|^(?:一下|这|這|最后|最後|第)/u;
/** What a message names is something that is there: it speaks of THE zoom, and does not ask for one. `ofLetters`: a shadow, an outline. */
export function isThere(words: string, found: RegExpExecArray, ofLetters = false): boolean {
	const [before, behind] = [words.slice(0, found.index), words.slice(found.index + found[0].length)];
	if (OTHER_LETTERS.test(found[0])) return !DOES_IT.test(behind);
	if (/(?<![\p{L}\p{N}])a $/u.test(before) && THE_ONE_IN_PORTUGUESE.test(found[0])) return true;
	return !A_NEW_ONE.test(before) && (THE_ONE.test(before) || NONE_LIKED.test(before) || (ofLetters && OF_THE_TITLE.test(before)));
}

/** Something that is on a clip or a title, and the tools that change it. */
export interface ThingThere {
	what: Thing | "blur" | "film grain" | "dark edges" | "sepia";
	tools: readonly string[];
	/** "The outlines". */
	several: boolean;
}
const SET_BY: Partial<Readonly<Record<Thing, readonly string[]>>> = {
	zoom: ["editor_set_motion", "editor_set_keyframes"],
	crop: ["editor_set_crop"],
	rotation: ["editor_set_props"],
	mirror: ["editor_set_props"],
	animation: ["editor_animate_text", "editor_set_transition"],
	shadow: ["editor_set_text"],
	outline: ["editor_set_text"],
	box: ["editor_set_text"],
	underline: ["editor_set_text"],
};
const LOOKS_THERE = ["blur", "film grain", "dark edges", "sepia"] as const;
/** A box says that it is one. "The background" is the title's where a title is named. */
const A_BOX = /box|banner|highlight|recuadro|caja|encadre|boite|riquadro|caixa|बॉक्स|ボックス|枠|框/;
/** "Give the second title the same outline", "put the zoom on the other clips too": one that has none is to get it. */
const FOR_ANOTHER = anyOf(
	"same|cop(?:y|ies|ied|ying)|also|too(?= *$)|as well|like the|both|all|every|each|others?|rest|instead|move|apply|give|put|use",
	"mism[oa]s?|copi\\w*|tambien|ambos|ambas|todos|todas|cada|otr[oa]s|aplic\\w*|dale|muev\\w*",
	"memes?|copi\\w*|aussi|tous|toutes|chaque|autres|appliqu\\w*|donn\\w*|deplac\\w*",
	"stess[oaie]|copi\\w*|anche|tutt[ei]|ogni|altr[ie]|applic\\w*|dai|spost\\w*",
	"mesm[oa]s?|copi\\w*|tambem|todos|todas|cada|outr[oa]s|apliqu\\w*|mova",
	"वही|कॉपी|भी|सभी|सब|हर|दोनों|बाकी|लगा|同じ|コピー|にも|すべて|全部|両方|各|他の|つけ|付け|移|一样|一樣|相同|复制|複製|也|所有|每|其他|其它|其余|放到|用到|(?<!更)加(?![粗深快速强強重大宽寬])",
);
/** What the message speaks of that is there already, where it speaks of one such thing. Null: of none, of two, or a new one is asked for. */
export function thingThere(request: string): ThingThere | null {
	const words = saidWords(request).replace(THE_OTHER_WAY, " ");
	if (ADDS.test(words) || LACKS_IT.test(words) || FOR_ANOTHER.test(words) || CAPTIONS.test(words)) return null;
	const things = GOES.flatMap(([what, , its]): Array<ThingThere & { found: RegExpExecArray }> => {
		const found = its.exec(words);
		return found ? [{ what, tools: SET_BY[what] ?? [], several: /[^s]s$|(?:contorni|bordi)$/.test(found[0]), found }] : [];
	});
	const looks = LOOKS_THERE.flatMap((what): Array<ThingThere & { found: RegExpExecArray }> => {
		const found = LOOK_WORDS.find(([look]) => look === what)?.[1].exec(words);
		return found ? [{ what, tools: ["editor_set_effects"], several: false, found }] : [];
	});
	const [one, another] = [...things, ...looks];
	if (!one || another || !one.tools.length) return null;
	const { found, ...thing } = one;
	const ofLetters = thing.what in OF_LETTERS;
	if (thing.what === "box" && !A_BOX.test(found[0]) && !A_TEXT.test(words)) return null;
	if (thing.what === "zoom" && !A_ZOOM.test(found[0])) return null;
	// The dark parts of the picture.
	if (thing.what === "shadow" && thing.several && !A_TEXT.test(words)) return null;
	return isThere(words, found, ofLetters) ? thing : null;
}
/** Those that have it, of the clips and titles of a video. */
export async function whoHasIt({ what }: ThingThere, clips: readonly Row[], read: Read): Promise<string[]> {
	const ofLetters = what in OF_LETTERS || what === "animation";
	const fitting = clips.filter(({ kind, on }) => on !== "audio" && (ofLetters ? kind === "text" : kind !== "caption" && kind !== "text"));
	const seen = await Promise.all(fitting.map(async ({ id }): Promise<[string, AsItIs]> => [id, ((await read(id)) ?? {}) as AsItIs]));
	const types = LOOKS_THERE.some((look) => look === what) ? typesOf(what) : [];
	return seen.filter(([id, now]) => (types.length ? now.effects?.some(({ type = "" }) => types.includes(type)) : off({ what: what as Thing, side: null }, id, now, []).length > 0)).map(([id]) => id);
}
const TOLD_AS: Partial<Readonly<Record<Thing, string>>> = {
	zoom: "with a slow zoom or movement", crop: "cropped", rotation: "tilted", mirror: "mirrored", shadow: "with a shadow", underline: "underlined", italics: "in italics",
};
/** How it comes in and goes away. */
function itsWays({ keyframes = [], animation, entryAnimation, exitAnimation }: AsItIs): string[] {
	const way = (from: string, whole: unknown, fades: string, moves: string) => {
		const its = keyframes.filter(({ id = "" }) => id.startsWith(from));
		return its.length || whole ? [its.length && its.every(({ property }) => property === "opacity") ? fades : moves] : [];
	};
	const { preset } = animation ?? {};
	return [...way("kf-entry-", entryAnimation, "fades in", "comes in with a movement"), ...way("kf-exit-", exitAnimation, "fades out", "goes away with a movement"), ...(preset && preset !== "none" ? [`animation: ${preset}`] : [])];
}
/** What is on one clip or title, for a question about it: "Isn't there a zoom on the last clip?" was answered with no, and there was one (Qwen 3.5 4B, 2026-12-31). */
export function whatIsOn(clipId: string, now: object): string[] {
	const { transitionToNext: next, effects = [] } = now as AsItIs;
	return [
		...(Object.entries(TOLD_AS) as Array<[Thing, string]>).flatMap(([what, told]) => (off({ what, side: null }, clipId, now as AsItIs, []).length ? [told] : [])),
		...itsWays(now as AsItIs),
		...(effects.length ? [`effects: ${effects.map(({ type }) => type).join(", ")}`] : []),
		...(next?.nextClipId ? [`a ${next.type ?? "transition"} of ${Math.round((next.duration ?? 1) * 100) / 100} s into ${next.nextClipId}`] : []),
	];
}
/** A question that such an answer belongs to. */
export const asksOfAThing = (question: string): boolean => [...GOES.map(([, , its]) => its), ...LOOK_WORDS.map(([, its]) => its), anyOf("effects?|filters?|efectos?|filtros?|effets?|filtres?|effett[oi]|filtr[oi]|efeitos?", "इफेक्ट|फिल्टर|エフェクト|効果|フィルター|特效|效果|滤镜|濾鏡")].some((its) => its.test(saidWords(question)));

/** What is on letters is set by no tool for footage, and no other way round: the title's outline made a clip black and white (Qwen 3.5 4B, 2026-12-31). */
/** The tools that change footage, and no title. */
export const FOR_FOOTAGE = /^editor_set_(?:effects|speed|audio|motion|motion_path|crop|keyframes|mask|look)$/;
export const canSetIt = ({ what, tools }: ThingThere, tool: string): boolean => tools.includes(tool) || (what in OF_LETTERS ? !FOR_FOOTAGE.test(tool) : !/^editor_set_(?:effects|speed|audio|text)$/.test(tool));

/** "Make A slow crossfade": a new one. */
const A_NEW_ONE = /(?<![\p{L}\p{N}])(?:an?(?! (?:l[ao]s?|el) )|una?|une|um|uma|un|another|otra|otro|autre|altr[ao]|outr[ao])(?: [\p{L}\p{N}.,]+){0,4}? $/u;
const HAS_A_LENGTH: readonly Thing[] = ["transition", "fade", "animation", "zoom"];
/** "Slow down the motion" can be about the clip itself. */
const A_ZOOM = /zoom|pan|ken burns|acercamiento|alejamiento|जूम|ズーム|缩放|縮放|推拉|运镜|運鏡/;
/** "Less zoom", "reduce the zoom": how far it goes, and not how fast. */
const HOW_FAR = anyOf("reduc\\w*|redui\\w*|riduc\\w*|reduz\\w*|increas\\w*|decreas\\w*|aument\\w*|augment\\w*", "(?!)");
/** "Not so fast" is slower, and turns nothing round. */
const NOT_SO = /(?<![\p{L}\p{N}])(?:not (?:be )?(?:so|as|that|too|quite so)|no tan|pas (?:si|aussi)|non cosi|nao tao)(?= \p{L})/gu;
/** "Let the title pop in more slowly": how it comes in. */
const COMES_IN = /(?<!\p{L})(?:pop|slide|bounce|type|fly|drop|spin|zoom)s? (?:in|on)(?!\p{L})(?=.*(?:slower|faster|quicker|(?:more|less) (?:slow|quick)ly))/u;
/**
 * "Make the crossfades shorter", "the fade at the end should take 2 seconds": what is there stays, and takes less time or
 * more. Where all of it is read: a crossfade of one second was put there again, and told as shorter (Qwen3 4B, 2026-12-31).
 */
export function otherLength(request: string): TakenOff | null {
	const read = perhapsLength(request);
	return read?.plain ? read : null;
}
/** The same of a message that says more than that. */
export function perhapsLength(request: string): TakenOff | null {
	const lasts = lengthAsked(request);
	const words = withDigits(saidWords(request));
	if (!lasts || ADDS.test(words) || turnedRound(words.replace(NOT_SO, " ")) || asksSomething(request)) return null;
	const coming = COMES_IN.exec(words);
	// Not "make the zoom on the last clip faster".
	const comesIn = coming && !isThere(words, coming) ? coming : null;
	const [what, found] = comesIn ? (["animation", comesIn] as const) : (HAS_A_LENGTH.map((thing): [Thing, RegExpExecArray | null] => [thing, GOES.find(([one]) => one === thing)?.[2].exec(words) ?? null]).find(([, match]) => match) ?? []);
	const saysHow = (text: string) => text.replace(NOT_SO, " ").replace(/^have (?=the )/, "").replace(MAKES, " ").replace(SAYS_HOW_LONG, " ").replace(/\s+/g, " ").trim();
	if (!what || !found || A_NEW_ONE.test(words.slice(0, found.index).replace(/\b(?:a (?:bit|little|lot|tad|touch)|un (?:poco|peu|po)|um pouco)\b/g, " "))) return null;
	// "Make it zoom slower", "a slower zoom" and "zoom in more slowly" may ask for one.
	if (what === "zoom" && (!A_ZOOM.test(found[0]) || HOW_FAR.test(words) || !isThere(words, found))) return null;
	// "Fade out the last clip over 2 seconds" asks for one.
	if (/^(?:cross ?-?)?(?:fade|dissolve|wipe)(?!.*s$)/.test(found[0]) && !/\p{L}/u.test(words.slice(0, found.index).replace(SAID_FIRST, ""))) return null;
	const read = asRead(request, words, what, found[0], saysHow(without(words, found)));
	return read && { ...read, lasts };
}
const BETWEEN_THEM = anyOf("(?:in )?between|entre|tra|fra|d entre", "के बीच|बीच|の?間|之间|之間|中间|中間");
/** "The first CLIP and the second clip". */
const NOUN_BEFORE_AND = /(?<=\S )(?:clips?|clipes?|videos?|shots?|scenes?|ones?|escenas?|scene|scena|cenas?) (?=(?:and|y|et|ed?) )/;
/** "Clip 1 and clip 2". */
const TWO_NUMBERS = /\b(clipe?|video) (\d+) (and|y|et|ed?) \1 (\d+)\b/;
const AFTER = anyOf("after|despues d(?:e|el)|apres|dopo|depois d[aeo]", "के बाद|の?(?<!最)(?:後|あと)の?|之?(?<!最)[后後]面?的?");
const BEFORE = anyOf("before|(?:in)?to|antes d(?:el?|[ao])|avant|prima d\\w+", "(?:से|के) पहले|の?前の?|之?前面?的?");
const withANoun = (rest: string) => `${rest}${/\p{Script=Devanagari}/u.test(rest) ? " क्लिप" : /[\u3040-\u30ff]/.test(rest) ? "クリップ" : /\p{Script=Han}/u.test(rest) ? "片段" : " clip"}`;
/** "The first", with no word for a clip: the first of what goes. */
function whichOne(rest: string): readonly number[] | null {
	if (readPlaces(rest).named.length) return null;
	const { named, others } = readPlaces(withANoun(rest));
	return named.length === 1 && !others && !named[0].kept && named[0].places.length && !named[0].places.includes(0) ? named[0].places : null;
}
const SEVERAL_TEXTS = anyOf("titles|texts|headings|headlines|titulos|textos|titres|textes|titoli|testi", "(?!)");
const AT_THE_END = anyOf("(?:at|in|from) the end|al final|a la fin|alla fine|no (?:fim|final)", "अंत|最後に|終わり|结尾|結尾|末尾");
const AT_THE_START = anyOf("(?:at|in|from) the (?:start|beginning)|al (?:principio|inicio|comienzo)|au debut|all inizio|no (?:inicio|comeco)", "शुरू|最初に|冒頭|开头|開頭");

/** The tool that does it. An entrance and an exit are what `editor_set_transition` sets. */
export const toolForIt = ({ what }: TakenOff): string =>
	what in OF_LETTERS ? "editor_set_text" : what === "everything" ? "editor_set_effects" : what === "zoom" ? "editor_set_keyframes" : what === "crop" ? "editor_set_crop" : what === "mirror" || what === "rotation" || what === "bars" ? "editor_set_props" : "editor_set_transition";
export const isOnLetters = ({ what, from }: TakenOff): boolean => what in OF_LETTERS || what === "animation" || from === "texts";

interface Row {
	id: string;
	kind?: string;
	on?: string;
	track?: string;
	start?: number;
	duration?: number;
}
interface Call {
	tool: string;
	args: Record<string, unknown>;
	says: string;
	/** Nobody has it: the call changes nothing. */
	nothing?: true;
}
type Read = (clipId: string) => Promise<object | null>;
interface AsItIs {
	duration?: number;
	keyframes?: Array<{ id?: string; property?: string; time?: number; value?: number; easing?: string }>;
	animation?: { preset?: string; inDuration?: number; outDuration?: number } | null;
	entryAnimation?: { duration?: number } | null;
	exitAnimation?: { duration?: number } | null;
	transitionToNext?: { nextClipId?: string; type?: string; duration?: number };
	style?: Record<string, unknown>;
	scale?: unknown;
	transform?: { scale?: { x?: number; y?: number }; rotation?: number; crop?: unknown; fitMode?: string | null };
	mediaType?: string | null;
	effects?: Array<{ type?: string }>;
	speed?: number;
}

const MOVES = ["scale.x", "scale.y", "position.x", "position.y"];
/** How it comes in and goes away, and the keyframes that hold it on somebody's face. */
const STAYS = /^(?:kf-(?:entry|exit)-|pin:)/;
/** As `editor_set_props` takes it. Mirrored, one of them is below 0. */
function sizeOf({ scale, transform }: AsItIs): { scaleX: number; scaleY: number } {
	const { x = 1, y = x } = (typeof scale === "object" && scale ? (scale as { x?: number; y?: number }) : transform?.scale) ?? {};
	return { scaleX: x, scaleY: y };
}

/** The same movement, taking longer or less long. Where its clip ends before that, it goes less far instead: slower either way. */
function atAnotherPace(clipId: string, now: AsItIs, lasts: (now: number) => number): Call[] {
	const all = now.keyframes ?? [];
	const its = all.filter(({ id = "", property = "" }) => MOVES.includes(property) && !STAYS.test(id));
	const times = its.map(({ time = 0 }) => time);
	const [from, to] = [Math.min(...times), Math.max(...times)];
	const takes = to - from;
	if (!(takes > 0)) return [];
	const wanted = lasts(takes);
	const longest = Math.max(takes, (now.duration ?? wanted + from) - from);
	const [pace, far] = [Math.min(wanted, longest) / takes, Math.min(1, longest / wanted)];
	const its_own = sizeOf(now);
	/** From where it is measured: a zoom from the size of the clip, a move from the middle of its way. */
	const rest = (property: string): number => {
		const values = its.flatMap((key) => (key.property === property && typeof key.value === "number" ? [key.value] : []));
		const size = property === "scale.x" ? its_own.scaleX : its_own.scaleY;
		return property.startsWith("position") ? (Math.min(...values) + Math.max(...values)) / 2 : values.reduce((nearest, value) => (Math.abs(value - size) < Math.abs(nearest - size) ? value : nearest), values[0]);
	};
	const exact = (value: number, digits: number) => Math.round(value * 10 ** digits) / 10 ** digits;
	const moved = new Set(its.map(({ property }) => property));
	const keyframes = all
		.filter(({ property }) => moved.has(property))
		.map((key) => {
			if (!its.includes(key)) return key;
			const around = rest(key.property ?? "");
			return { ...key, time: exact(from + ((key.time ?? 0) - from) * pace, 3), value: exact(around + ((key.value ?? around) - around) * far, 4) };
		});
	const takesNow = exact(Math.min(wanted, longest), 2);
	return [{ tool: "editor_set_keyframes", args: { clipId, keyframes }, says: `${clipId}: its movement is ${wanted > takes ? "slower" : "faster"} now, ${far < 1 ? "it goes less far in the same time" : `over ${takesNow} s instead of ${exact(takes, 2)} s`}` }];
}

/** The calls that take it off one clip, where it has it, or let it take another time. */
function off({ what, side, lasts, but }: Pick<TakenOff, "what" | "side" | "lasts" | "but">, id: string, now: AsItIs, before: ReadonlyArray<readonly [string, AsItIs]>): Call[] {
	const letters = OF_LETTERS[what];
	if (letters) {
		const { shadowColor, strokeColor, strokeWidth, backgroundColor, textDecoration, fontStyle, fontWeight } = now.style ?? {};
		const has: Partial<Record<Thing, unknown>> = {
			shadow: shadowColor && shadowColor !== "transparent",
			outline: strokeColor && Number(strokeWidth) > 0,
			box: backgroundColor && backgroundColor !== "transparent",
			underline: textDecoration && textDecoration !== "none",
			italics: fontStyle === "italic",
			bold: fontWeight === "bold" || Number(fontWeight) >= 600,
		};
		return has[what] ? [{ tool: "editor_set_text", args: { clipId: id, ...letters }, says: `${id}: its ${what} is gone` }] : [];
	}
	if (what === "zoom") {
		if (lasts) return atAnotherPace(id, now, lasts);
		const clear = MOVES.filter((property) => now.keyframes?.some((key) => key.property === property && !STAYS.test(key.id ?? "")));
		return clear.length ? [{ tool: "editor_set_keyframes", args: { clipId: id, keyframes: [], clear }, says: `${id}: it no longer moves or zooms` }] : [];
	}
	if (what === "crop") return now.transform?.crop ? [{ tool: "editor_set_crop", args: { clipId: id, reset: true }, says: `${id}: its whole frame is shown again` }] : [];
	if (what === "everything") {
		const there = now.effects ?? [];
		const kept = there.filter(({ type = "" }) => but && effectStays(but, type));
		const looks = kept.length < there.length ? [{ tool: "editor_set_effects", args: { clipId: id, effects: kept }, says: `${id}: its ${kept.length ? "other looks are gone, and what was to stay is there" : "looks are gone"}` }] : [];
		const speed = now.speed && now.speed !== 1 && !(but && ITS_SPEED.test(but)) ? [{ tool: "editor_set_speed", args: { clipId: id, speed: 1 }, says: `${id}: normal speed again` }] : [];
		const stays = (thing: Thing) => Boolean(but && (names(thing, but) || (thing === "transition" && names("fade", but))));
		return [...looks, ...speed, ...(["transition", "zoom", "crop", "mirror", "rotation"] as const).filter((thing) => !stays(thing)).flatMap((thing) => off({ what: thing, side: null }, id, now, before))];
	}
	if (what === "bars") {
		// Footage alone is fitted to the frame. A part cut out of it is shown whole, with bars of its own.
		if (now.mediaType && now.mediaType !== "video") return [];
		const { crop, fitMode } = now.transform ?? {};
		return [
			...(crop ? [{ tool: "editor_set_crop", args: { clipId: id, reset: true }, says: `${id}: its crop is gone` }] : []),
			...(fitMode === "cover" ? [] : [{ tool: "editor_set_props", args: { clipId: id, fit: "cover" }, says: `${id}: it fills the whole frame, with no black beside it` }]),
		];
	}
	if (what === "rotation") return now.transform?.rotation ? [{ tool: "editor_set_props", args: { clipId: id, rotation: 0 }, says: `${id}: straight again` }] : [];
	if (what === "mirror") {
		const { scaleX, scaleY } = sizeOf(now);
		return scaleX < 0 || scaleY < 0 ? [{ tool: "editor_set_props", args: { clipId: id, scaleX: Math.abs(scaleX), scaleY: Math.abs(scaleY) }, says: `${id}: no longer mirrored` }] : [];
	}
	const keys = (from: string) => (now.keyframes ?? []).filter(({ id: key = "" }) => key.startsWith(from)).map(({ time = 0 }) => time);
	const [comes, leaves] = [keys("kf-entry-"), keys("kf-exit-")];
	const moves = now.animation?.preset !== "none" ? now.animation : null;
	/** How long it comes in, and how long it goes away: 0 where it does so at once. */
	const takes = {
		entry: comes.length ? Math.max(0.01, ...comes) : (now.entryAnimation?.duration ?? (Number(moves?.inDuration) || 0)),
		exit: leaves.length ? Math.max(0.01, (now.duration ?? 0) - Math.min(...leaves)) : (now.exitAnimation?.duration ?? (Number(moves?.outDuration) || 0)),
	};
	const sides = (["entry", "exit"] as const).filter((one) => takes[one] > 0 && (!side || side === one));
	const tool = "editor_set_transition";
	const does = { entry: "it comes in", exit: "it goes away" };
	const inSeconds = (value: number) => `${Math.round(value * 100) / 100} s`;
	const own: Call[] = lasts
		? sides.map((one) => ({ tool, args: { clipId: id, [one]: "same", duration: lasts(takes[one]) }, says: `${id}: ${does[one]} over ${inSeconds(lasts(takes[one]))} now, before that ${inSeconds(takes[one])}` }))
		: sides.length
			? [{ tool, args: { clipId: id, ...Object.fromEntries(sides.map((one) => [one, "none"])) }, says: `${id}: ${sides.map((one) => does[one]).join(" and ")} without a fade or movement now` }]
			: [];
	const next = now.transitionToNext;
	const cuts = [
		...(next?.nextClipId && side !== "entry" ? [[id, next.nextClipId, next.duration ?? 1] as const] : []),
		...(side !== "exit" ? before.map(([one, { transitionToNext }]) => [one, id, transitionToNext?.duration ?? 1] as const) : []),
	].map(([from, to, now]): Call =>
		lasts
			? { tool, args: { clipId: from, nextClipId: to, type: "same", duration: lasts(now) }, says: `from ${from} into ${to}: the transition takes ${inSeconds(lasts(now))} now, before that ${inSeconds(now)}` }
			: { tool, args: { clipId: from, nextClipId: to, type: "none" }, says: `from ${from} into ${to}: a plain cut now, without a transition` },
	);
	// "The fade" of a clip that has none of its own is the crossfade beside it.
	return what === "animation" ? own : what === "transition" && cuts.length ? cuts : own.length ? own : cuts;
}

/**
 * The calls that take it off the clips in `ids`, or off every clip that has it where the message names none. Null: several
 * have it, and which one is meant is not said. Where nobody has it, one call that says so: "removed" would not be true.
 */
export async function withoutIt(taken: TakenOff, ids: readonly string[] | null, clips: readonly Row[], read: Read): Promise<Call[] | null> {
	const { what, several, between, nth } = taken;
	// The parts of a graphic move as well, and are not "the zoom" where no clip is named.
	const footage = what === "transition" || what === "bars" || what === "everything" || (!ids?.length && (what === "zoom" || taken.from === "clips"));
	const fitting = clips.filter(({ kind, on }) => on !== "audio" && (isOnLetters(taken) ? kind === "text" : footage ? kind === "media" : kind !== "caption"));
	if (!fitting.length) return null;
	const seen = new Map(await Promise.all(fitting.map(async ({ id }): Promise<[string, AsItIs]> => [id, ((await read(id)) ?? {}) as AsItIs])));
	const before = (id: string) => [...seen].filter(([, { transitionToNext }]) => transitionToNext?.nextClipId === id);
	const named = ids?.filter((id) => seen.has(id)) ?? [];
	const found = (named.length ? named : [...seen.keys()]).map((id) => off(taken, id, seen.get(id) ?? {}, before(id))).filter((calls) => calls.length);
	const among = found.flat().filter(({ args }) => named.length < 2 || !between || (named.includes(String(args.clipId)) && named.includes(String(args.nextClipId))));
	const start = (id: unknown) => clips.find((clip) => clip.id === id)?.start ?? 0;
	const calls = [...new Map(among.map((call) => [JSON.stringify(call.args), call])).values()].sort((a, b) => start(a.args.clipId) - start(b.args.clipId));
	if (!calls.length) {
		const [first, second] = named.length ? named : fitting.map(({ id }) => id);
		return [{ ...nothingThere(taken, first, seen.get(first) ?? {}, second), nothing: true }];
	}
	if (nth && !named.length) {
		const those = nth.flatMap((place) => calls.at(place > 0 ? place - 1 : place) ?? []);
		return those.length === nth.length ? those : null;
	}
	return named.length || several || found.length === 1 || calls.length === 1 ? calls : null;
}

/** A call that changes nothing, and is told so. */
function nothingThere({ what, lasts }: TakenOff, clipId: string, now: AsItIs, nextClipId?: string): Call {
	const says = `${clipId}: ${lasts ? `let the ${what} take another time` : `take the ${what} off`}`;
	const as = lasts ? { duration: lasts(1) } : {};
	const way = lasts ? "same" : "none";
	const { textDecoration = "none", fontStyle = "normal", fontWeight = 400 } = now.style ?? {};
	const same: Partial<Record<Thing, Record<string, unknown>>> = { underline: { textDecoration }, italics: { fontStyle }, bold: { fontWeight } };
	if (what in OF_LETTERS) return { tool: "editor_set_text", args: { clipId, ...(same[what] ?? OF_LETTERS[what]) }, says };
	if (what === "zoom") return { tool: "editor_set_keyframes", args: { clipId, keyframes: [], clear: MOVES }, says };
	if (what === "crop") return { tool: "editor_set_crop", args: { clipId, reset: true }, says };
	if (what === "bars") return { tool: "editor_set_props", args: { clipId, fit: "cover" }, says };
	if (what === "everything") return { tool: "editor_set_effects", args: { clipId, effects: [] }, says };
	if (what === "rotation") return { tool: "editor_set_props", args: { clipId, rotation: 0 }, says };
	if (what === "mirror") return { tool: "editor_set_props", args: { clipId, ...sizeOf(now) }, says };
	return { tool: "editor_set_transition", args: what === "transition" && nextClipId ? { clipId, nextClipId, type: way, ...as } : { clipId, entry: way, exit: way, ...as }, says };
}
