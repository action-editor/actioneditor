/**
 * "Make the captions bigger", "move the subtitles to the top", "take the captions off the last clip": what a message
 * wants of the captions that are there. No tool in the list of a model in the browser was for them, and it gave the
 * titles the new size and colour (Qwen 3.5 4B, 2026-12-31).
 *
 * Read here, without a model, only where every word is understood. Pure.
 */

import { looksIn } from "./asked-looks";
import { asksForCaptions, CAPTIONS_NAMED } from "./caption-words";
import { COLOUR_WORDS, theColour } from "./colour-words";
import { partOf } from "./part-of-time";
import { timesIn } from "./times-said";
import { asksHow, asksSomething } from "./phrasing";
import { atPlace, readPlaces, saysOnly } from "./place-words";
import { timesAsBig } from "./present-values";
import { A_TEXT, NO_TEXT } from "./text-or-clip";
import { anyOf, saidWords } from "./translate-request";
import { turnedRound } from "./turned-round";

/** "The text of the captions", "caption font": still the captions, and no title. */
const THEIR_LETTERS =
	/(?:texts?|textos?|textes?|test[oi]|letras?|lettres?|letter[ei]|fonts?) (?:of|in|de|des|del|dei|della|do|das?|dos) (?:(?:the|all|los|las|les|i|as|os) )*(?=(?:closed )?captions?|sub|sous|sotto|legend)|(?<=(?:captions?|subtitles?) )(?:texts?|fonts?|letters?)|(?<=(?:字幕|キャプション)[の的]?)(?:文字|テキスト|文本)|(?<=(?:कैप्शन|सबटाइटल) (?:का|के|की) )टेक्स्ट/gu;
/** Their name itself: "subtítulos" has the title in it. */
const THEIR_NAME = new RegExp(CAPTIONS_NAMED.source, "gu");

/** They are named, whatever is said of them. */
export const captionsNamed = (request: string): boolean => CAPTIONS_NAMED.test(saidWords(request));
/** The captions are what the message is about, and no title beside them. */
export const onTheCaptions = (request: string): boolean => {
	const words = saidWords(request);
	return CAPTIONS_NAMED.test(words) && !A_TEXT.test(words.replace(THEIR_LETTERS, " ").replace(THEIR_NAME, " "));
};
/** The clips that are named say where the captions are: "the last clip's captions". In "delete the last clip and its captions" one goes too. */
const CLIPS_SAY_WHERE = (request: string): boolean =>
	readPlaces(request).named.every(({ there, itsPart, itsTitle }) => there || itsPart || itsTitle || /(?:क्लिप|शॉट|सीन|दृश्य)[\p{L}\p{M}]* (?:के|की|का|पर|में|से|वाले|वाली)(?!\p{L}|\p{M})/u.test(saidWords(request)));
/** Something else is named, and the captions only beside it: "zoom in on the first clip but leave the captions". */
export const namesMoreThanCaptions = (request: string): boolean => {
	const words = saidWords(request)
		.replace(/\b(?:in|on|of|over|for|from|during|en|de|del|sur|dans|du|su|sul|sulla|nel|nella|di|della|no|do|em|na|da) (?:(?:the|my|this|our|whole|all|el|la|mi|este|todo|le|ma|ce|tout|il|mio|questo|tutto|o|a|meu|esse|esta) )*(?:videos?|clips?|clipes?|reel)\b/gu, " ")
		.replace(/(?:वीडियो|क्लिप)[\p{L}\p{M}]* (?:के|की|का|पर|में|से)|(?:動画|ビデオ|クリップ)(?:の|に|で)|(?:视频|視頻|片段)[里中上的裡]/gu, " ");
	return !CLIPS_SAY_WHERE(request) || NO_TEXT.test(words) || anyOf("videos?|logos?|background|fondo|sfondo|fundo|(?:l )?arriere plan", "वीडियो|動画|ビデオ|视频|視頻|ロゴ|标志").test(words.replace(new RegExp(`(?:${BOX_OF_THEIRS})`, "gu"), " "));
};
/** "The background of the captions" is a part of them. */
const BOX_OF_THEIRS = "(?:background|fondo|sfondo|fundo|arriere plan)(?: (?!(?:and|or|y|et|e|ed)(?!\\p{L}))\\p{L}+)? (?:of|behind|to|for|on|around|under|de|del|dei|das|des|dos|dietro|detras de|derriere|atras d[ao]s|al?|en|para|aux?|pour|sur|ai|agli|alle|per|sotto|nas|nos|aos) (?:(?:the|all|my|our|these|los|las|les|mes|i|gli|as|os) )*(?=captions?|sub|sous|sotto|legend|leyend)|(?:background|fondo|sfondo|fundo)(?: \\p{L}+)? (?=as legend)|(?<=(?:captions?|subtitles?) )background";
const isAnOrder = (request: string): boolean => !asksHow(request) && !asksSomething(request) && !turnedRound(request);

export const OFF = anyOf(
	"remov(?:e|ed|ing)|delet(?:e|ed)|erase|clear|drop|kill|lose|ditch|scrap|get rid of|take(?= .*\\b(?:off|out|away|down)\\b)|(?:turn|switch)(?= .*\\boff\\b)|no|without|gone|(?:don t|do not) (?:want|need|like)",
	"quit(?:a|ar|e|ame|al[oa]s?)|elimin(?:a|ar|e|al[oa]s?)|borr(?:a|ar|e|al[oa]s?)|sac(?:a|ar)|sin|no (?:quiero|necesito)",
	"supprim(?:e|er|ez)|enlev(?:e|er|ez)|retir(?:e|er|ez)|efface[rz]?|vire[rz]?|sans|(?:ne )?veux (?:pas|plus)|pas|plus",
	"togli(?:ere)?|rimuov(?:i|ere)|elimin(?:a|are)|cancell(?:a|are)|leva(?:re)?|senza|non voglio(?: piu)?",
	"tir(?:a|e|ar)|remov(?:a|e|er)|apag(?:a|ue|ar)|exclu(?:a|ir)|delet(?:a|e|ar)|sem|nao quero(?: mais)?",
	"हटा|मिटा|डिलीट|निकाल|नहीं चाहिए|消して|消す|消し|削除|外して|なくして|いらない|取って|去掉|去除|删除|删掉|刪除|刪掉|移除|取消|清除|不要|不想要",
);
/** What joins the words of such an order, and says nothing of its own. */
export const BESIDE = anyOf(
	"ahora|aun|todavia|maintenant|encore|adesso|ora|ancora|agora|ainda|अब|फिर|भी|今|さらに|では|现在|現在|再|还|還",
	"aux?|uno|ai|agli|alle|aos|nei|nelle|sui|sulle",
	"(?:now|even|still|then|off|out|away|down|make|set|change|turn|move|put|place|bring|get|have|let|be|are|is|should|want|need|i|we|my|our|all|any|every|to|at|of|on|in|for|from|during|behind|around|under|there|now|please|just|again|anymore|any more|more|a bit|a little|bit|little|much|way|screen|video|picture|frame|size|colou?rs?|text|letters|font|part|very|so|they|them|their)",
	"son|estan|sont|sono|sao|estao",
	"los|las|haz(?:me|l[oa]s)?|muevel[oa]s|cambial[oa]s|dejal[oa]s|pon(?:er|me|l[oa]s)?|cambi(?:a|ar|e)|muev(?:e|a)|mover|dej(?:a|ar)|que|sean|esten|de|del|en|la|el|los|las|a|al|durante|por|detras|pantalla|video|imagen|color|tamano|letras?|texto|un poco|poco|mas|muy|ya|quiero",
	"met(?:s|tre|tez)?|rend(?:s|re|ez)?|fai(?:s|re|tes)|chang(?:e|er|ez)|deplace[rz]?|passe[rz]?|en|de|du|des|les|la|le|l|derriere|pendant|sur|dans|ecran|video|image|couleur|taille|lettres?|texte|un peu|peu|je|tous|toutes|ne|veux",
	"mett(?:i|ere|ete)|rend(?:i|ere)|fai|fa(?:re)?|cambi(?:a|are)|spost(?:a|are)|port(?:a|are)|i|dei|dai|dal|dalla|di|in|a|al|nei|nel|dietro|durante|schermo|video|immagine|colore|dimensione|testo|lettere|un po|po|piu|tutti",
	"coloque|coloca[r]?|ponha|deix(?:e|a|ar)|fa(?:ca|z|zer)|mud(?:e|a|ar)|mov(?:a|e|er)|as|os|a|o|das|dos|de|do|da|em|no|na|nos|nas|para|pra|atras|durante|tela|video|imagem|cor|tamanho|texto|letras?|um pouco|pouco|mais|todas",
	"को|से|में|के|का|की|पर|सभी|सारे|सब|कर|करो|करें|करना|दो|दें|दीजिए|दीजिये|बना|बनाओ|बनाएं|रख|रखो|रखें|ले|जाओ|लाओ|ओ|ो|मुझे|नहीं|चाहिए|थोड़ा|थोडा|और|स्क्रीन|वीडियो|रंग|साइज|पीछे|के पीछे|を|は|が|から|の|で|に|へ|と|も|もっと|少し|ちょっと|して|する|しろ|移動|動か|画面|動画|色|サイズ|文字|後ろ|すべて|全部|全て|ください|下さい|ほしい|欲しい|て|把|将|在|的|上|里|中|所有|都|请|吧|了|我|让|变|成|改|放|移|到|一点|一些|屏幕|视频|颜色|字体|大小|后面|背后|底下",
);
const inOrder = (...words: RegExp[]) => new RegExp(words.map(({ source }) => source).join("|"), "gu");
const THAT_THEY_GO = inOrder(OFF, CAPTIONS_NAMED, BESIDE);

/** "不要删除字幕": leave them. "不要字幕" wants none. */
const LEAVES_THEM = /(?:不要|不用|不必|[别別勿])再?(?:把|将|將)?(?:所有|全部)?的?(?:字幕)?都?(?:去掉|去除|[删刪]|移除|取消|清除)/u;
export const HIDES = new RegExp(anyOf("hid(?:e|den)|oculta|ocultar|esconde|esconder|cache[rz]?|masque[rz]?|nascond(?:i|ere)|esconda", "(?:छिपा|छुपा)[\\p{L}\\p{M}]*|隠して|隠す|非表示に|隐藏|隱藏").source, "gu");
/** The captions are to go, and nothing else is said but, perhaps, of which clips: "no more captions on the last clip". */
export function captionsGo(request: string, somewhere = false): boolean {
	// "Hide them in the first 5 seconds". To hide all of them their row can be hidden, and nothing is lost.
	const words = somewhere ? saidWords(request).replace(HIDES, " no ") : saidWords(request);
	const looks = [...looksIn(request)].filter((look) => !(look === "movement" && /\bturn\b/.test(words)));
	return onTheCaptions(request) && CLIPS_SAY_WHERE(request) && OFF.test(words) && !looks.length && !LEAVES_THEM.test(words) && !asksHow(request) && !asksSomething(request) && saysOnly(words, THAT_THEY_GO);
}

const UNSPACED_OR_HINDI = /[\u0900-\u097f\u3040-\u30ff\u4e00-\u9fff]/;
/** "At 5 seconds", "a los 5 segundos", "5秒の". Not "for 5 seconds". */
const AT_A_MOMENT = /(?<!\p{L})(?:(?:at|around|near|en|a|au|aux|vers|al|ai|alle|verso|aos?|em|no|na|as) (?:(?:the|el|los|la|les|il|i|o|os) )?)#0(?: mark)?(?!\p{L})|#0 ?(?:पर|वाला|वाले|वाली|के पास)|#0(?:目)?(?:あたり|頃|ごろ)?(?:の|に(?:ある|出る))|(?:在)?第?#0(?:处|處|时|時|左右|那里|那裡)?的/u;
/** The reading of times knows a sound as something that can have a part. In the scripts of the others it needs none. */
const WITH_A_SOUND = (request: string) => (/[\u0900-\u097f\u3040-\u30ff\u4e00-\u9fff]/.test(request) ? request : saidWords(request).replace(THEIR_NAME, "sound"));
/** The part of the time that an order about captions names, and the order without it. Null: it names none that can be read. */
export function captionsPart(request: string, duration: number): { rest: string; when: Array<{ start: number; end: number }> } | null {
	// "Sound only for the first 5 seconds" came back as an order for captions.
	if (/\bsound\b/.test(saidWords(request))) return null;
	// A part of a clip cannot be red, and "make the sound red after 9 seconds" is not read. "Louder" stands there meanwhile.
	const words = WITH_A_SOUND(request);
	const colour = (UNSPACED_OR_HINDI.test(words) ? null : new RegExp(`(?<!\\p{L})(?:${COLOUR_WORDS})(?!\\p{L})`, "u").exec(words))?.[0];
	const told = partOf(words) ?? (colour ? partOf(words.replace(colour, "louder")) : null);
	if (told && !told.ofTheClip) return { rest: told.rest.replace(/\blouder\b/, colour ?? "louder").replace(/\bsound\b/g, "captions"), when: told.within({ start: 0, end: duration }) };
	// "The captions at 5 seconds": the one that is seen then.
	const { text, times } = timesIn(saidWords(request));
	const rest = times.length === 1 && AT_A_MOMENT.test(text) ? text.replace(AT_A_MOMENT, " ").replace(/\bthe (caption|subtitle)(?!s)\b/, "the $1s").trim() : "";
	return rest && (captionsGo(rest, true) || captionsToLook(rest)) ? { rest, when: [{ start: times[0], end: times[0] }] } : null;
}

const [TOP, MIDDLE, BOTTOM] = [
	anyOf("top|arriba|parte superior|haut|(?:in |l |all ?)alto|topo|(?:em|para|pra|la em) cima", "ऊपर|上(?:に|へ|の?ほう)|(?:画面の?)?上部|(?:到|在|放|移)?(?:最)?上[面方边邊]|(?:顶|頂)部?"),
	anyOf("middle|cent(?:er|re|ered|red)|centro|medio|milieu|mezzo|meio", "बीच|केंद्र|中央|真ん中|中间|中間|居中"),
	anyOf("bottom|abajo|parte inferior|(?:en |le )?bas|(?:in )?basso|(?:em|para|pra) baixo|embaixo", "नीचे|下(?:に|へ|の?ほう)|(?:画面の?)?下部|(?:到|在|放|移)?(?:最)?下[面方边邊]|底部"),
];
/** Taken away, and not only out of one place: French "plus haut" and Italian "in alto, non in basso" say no such thing. */
const TAKES_AWAY = anyOf(
	"remov(?:e|ed|ing)|delet(?:e|ed)|erase|clear|drop|lose|ditch|get rid of|take(?= .*\\b(?:off|out|away)\\b)|quit(?:a|ar|e|al[oa]s?)|elimin(?:a|ar|e|are)|borr(?:a|ar|e)",
	"supprim(?:e|er|ez)|enlev(?:e|er|ez)|retir(?:e|er|ez)|efface[rz]?|togli(?:ere)?|rimuov(?:i|ere)|cancell(?:a|are)|tir(?:e|ar)|remov(?:a|er)|apag(?:a|ue|ar)|exclu(?:a|ir)",
	"हटा|मिटा|डिलीट|निकाल|消して|消す|削除|外して|なくして|去掉|去除|删除|删掉|刪除|刪掉|移除|清除",
);
/** "A bit higher", "más arriba", "再往上一点". */
const A_BIT_OR_MORE = anyOf(
	"a bit|a little|slightly|somewhat|un poco|un pelin|un peu|legerement|un po|leggermente|um pouco|ligeiramente",
	"(?:mas|plus|piu|mais)(?: (?:hacia|vers|verso|para|pra|en|in|a|le|la|el|o))* (?:arriba|abajo|haut|bas|(?:in )?alto|(?:in )?basso|cima|baixo)",
	"थोड|ज़रा|जरा|少し|ちょっと|やや|もっと|一?[点點些]儿?|稍",
);
const BOX = anyOf("box(?:es)?|background|backdrop|recuadro|fondo|caja|fond|encadre|boite|riquadro|sfondo|caixa|fundo", "बॉक्स|पृष्ठभूमि|बैकग्राउंड|背景|ボックス|枠|框|底色");
/** "Too small", "pequeños": how big they are now, where the wish for it is not said. */
const SIZES = anyOf(
	"twice|double|half|as|times|\\d+(?:[.,]\\d+)? ?(?:x|%)|too|big(?:ger)?|larger?|huge|small(?:er)?|tiny|doble|mitad|deux fois|moitie|doppio|dobro|metade|grandes?|pequen[oa]s?|demasiado|agrand(?:a|ar)|enormes?|achic(?:a|ar)|aument(?:a|ar|e)|reduc(?:e|ir)|increase|decrease|reduce|enlarge|shrink",
	"grands?|gros(?:ses?)?|petite?s?|trop|agrandi(?:s|r|ssez)|rapetisse[rz]?|augmente[rz]?|redui(?:s|re)|piu grand[ei]|piccol[ie]|troppo|ingrandi(?:sci|re)?|rimpicciolisci|riduci|maiores|menores|muito|demais|aumente|diminu(?:a|ir)|reduz(?:a|ir)",
	"बडे|बड़े|बड़ा|बडा|छोटे|छोटा|大き(?:く|め|すぎ(?:る|ます)?)?|小さ(?:く|め|すぎ(?:る|ます)?)?|拡大|縮小|[更变變调調放]?[大小](?:一?[点點些]|了)?|太[大小]了?",
);
const COLOURS = new RegExp(`(?:${COLOUR_WORDS})[\u0900-\u0903\u093e-\u094d]*|[くい]色?|色`, "u");
const HOW_THEY_LOOK = inOrder(CAPTIONS_NAMED, SIZES, COLOURS, TOP, MIDDLE, BOTTOM, BOX, OFF, BESIDE);

/** What `editor_captions_io` takes for a look. `scale`: times the size they have. */
export interface CaptionsLook {
	scale?: number;
	color?: string;
	backgroundColor?: string | null;
	position?: "top" | "center" | "bottom";
	/** From 0 at the top of the picture to 1 at its bottom. */
	y?: number;
}
/** How the captions are to look, where the words alone say all of it: "bigger", "yellow", "at the top", "no box". */
export function captionsLook(request: string): CaptionsLook | null {
	// "加上": to put in, and no place.
	const words = saidWords(request).replace(/[加配打]上/gu, "加");
	const looks = looksIn(words);
	const places = ([["top", TOP], ["center", MIDDLE], ["bottom", BOTTOM]] as const).filter(([, said]) => said.test(words));
	const boxed = BOX.test(words);
	const unboxed = boxed && OFF.test(words);
	// "Move them to the top" is a place, and "no box" an order.
	const other = [...looks].filter((look) => !/^(?:size|colour|place|box)$/.test(look) && !(look === "movement" && places.length));
	if (!CAPTIONS_NAMED.test(words) || other.length || !(unboxed ? !asksHow(request) && !asksSomething(request) : isAnOrder(request))) return null;
	const colour = theColour(request);
	const scale = timesAsBig(request);
	const look: CaptionsLook = {
		...(scale ? { scale } : {}),
		...(unboxed ? { backgroundColor: null } : boxed ? (colour ? { backgroundColor: colour } : {}) : colour ? { color: colour } : {}),
		...(places.length === 1 ? { position: places[0][0] } : {}),
	};
	// Named and not understood, one of them is asked of the model, with the rest. "Remove the captions at the top" says which, and "a bit higher" no place.
	const missed = (places.length > 0 && !unboxed && TAKES_AWAY.test(words)) || (places.length > 0 && A_BIT_OR_MORE.test(words)) || (looks.has("size") && !scale) || (looks.has("colour") && !colour) || places.length > 1 || (looks.has("place") && !places.length) || (boxed && !("backgroundColor" in look));
	return !missed && Object.keys(look).length ? look : null;
}
const saysOnlyALook = (request: string): boolean => saysOnly(request, HOW_THEY_LOOK);
/** "Make the captions bigger and yellow": nothing else is said. */
export const captionsToLook = (request: string): CaptionsLook | null => {
	if (!onTheCaptions(request) || !CLIPS_SAY_WHERE(request)) return null;
	const words = saidWords(request);
	if (saysOnlyALook(givenToThem(words) ? words.replace(GIVES, " ") : request)) return captionsLook(request);
	// "I can't read the captions": bigger. "… make them yellow": that is what is wanted then.
	const seen = saidWords(request).replace(new RegExp(NOT_READABLE.source, "gu"), " ");
	return NOT_READABLE.test(saidWords(request)) && saysOnlyALook(seen) && !asksHow(request) && !asksSomething(request) ? (captionsLook(`captions ${seen}`) ?? (looksIn(seen).size ? null : { scale: 1.5 })) : null;
};
/** That they are hard to read. */
const NOT_READABLE = anyOf(
	"(?:i |we |you |people |nobody |no one |viewers )?(?:can|could) ?(?:not|n t| t|hardly|barely)? read|(?:are |is |too |so |very |really )*(?:hard|difficult|impossible|not easy|tough) to (?:read|see)|(?:are |is )?(?:unreadable|illegible|not (?:readable|legible)|hardly (?:readable|legible))",
	"no (?:se )?(?:leen|lee|ven|ve|puedo leer|alcanzo a leer)(?: bien)?|(?:son |muy )*(?:dificiles de leer|ilegibles)|(?:on |je )?(?:n arrive pas|n arrive pas a|ne peu[xt] pas|ne peut pas) (?:a )?lire|(?:sont |tres )*(?:difficiles? a lire|illisibles?)",
	"non (?:si leggono|si legge|riesco a leggere|si vedono)(?: bene)?|(?:sono |molto )*(?:difficili da leggere|illeggibili)|nao (?:consigo ler|da para ler|se leem?|estao legiveis)|(?:sao |estao |muito )*(?:dificeis de ler|ilegiveis)",
	"पढ़?ने में (?:मुश्किल|दिक्कत|कठिन)|पढ़?े? ?नहीं (?:जा रहे|जाते|आ रहे|पा रहा)|読めない|読みにくい|読みづらい|見えない|見えにくい|見づらい|看不清楚?|看不见|看不見|看不到|不好[读讀认認]|[读讀]不[清了]",
);
/** "The first caption", "the last two subtitles", in the words for clips, which are counted in the same way. */
const asClips = (request: string): string =>
	saidWords(request).replace(THEIR_NAME, (name, at: number, all: string) => (/[\u0900-\u097f]/.test(name) ? "क्लिप" : /[\u3040-\u30ff]/.test(all) ? "クリップ" : /[\u4e00-\u9fff]/.test(name) ? "片段" : /s$|[ie]$/.test(name) ? "clips" : "clip"));
/**
 * One or some of the captions, counted: "Delete the first caption", "make the last two subtitles red". `order` is the
 * same for all of them. Null: none is counted, or something else is said as well.
 */
export function someCaptions<T>(request: string, captions: readonly T[], seen?: T): { those: T[]; go: boolean; look: CaptionsLook | null } | null {
	if (!onTheCaptions(request) || readPlaces(request).named.length || asksHow(request) || asksSomething(request)) return null;
	const words = saidWords(request);
	const itself = THIS_CAPTION.test(words);
	const counted = itself ? words.replace(new RegExp(THIS_CAPTION.source, "u"), " captions ") : asClips(request);
	const { named, others, more } = readPlaces(counted);
	const places = named.flatMap((one) => (one.kind === "clip" && !one.kept && !one.itsTitle && !one.itsPart && !one.beside && !one.there ? one.places : [Number.NaN]));
	if (itself ? places.length > 0 : !places.length || others || more || places.some(Number.isNaN)) return null;
	const go = OFF.test(words) && !looksIn(request).size && !LEAVES_THEM.test(words) && saysOnly(counted, THAT_THEY_GO);
	const look = !go && saysOnly(counted, HOW_THEY_LOOK) ? captionsLook(request) : null;
	const those = (itself ? [seen] : places.map((place) => atPlace(captions, place))).filter((one): one is T => one !== undefined);
	return go || look ? { those, go, look } : null;
}
/** "This caption": the one that is seen now, or selected. */
export const THIS_CAPTION = anyOf("this (?:one )?(?:caption|subtitle)|(?:est[ea]|ese) (?:subtitulo|leyenda|rotulo)|ce sous titre|cette legende|quest[oa] (?:sottotitolo|didascalia)|est[ea] legenda", "(?:यह|इस|ये) (?:कैप्शन|सबटाइटल)|この(?:字幕|キャプション|テロップ)|[这這][个個条條句段]?字幕");
/** "Move the captions up a bit", "higher": where from, the model reads. */
export const movesTheCaptions = (request: string): boolean =>
	onTheCaptions(request) && anyOf("up|down|higher|lower|arriba|abajo|sub(?:e|ir)|baj(?:a|ar)|haut|bas|monte[rz]?|descend(?:s|re|ez)?|alto|basso|alza(?:re)?|abbassa(?:re)?|cima|baixo|sub(?:a|ir)|desc(?:a|er)", "ऊपर|नीचे|上|下").test(saidWords(request).replace(THEIR_NAME, " "));
/** One caption is spoken of, and not all of them: "the first caption", "this subtitle". */
export const namesSomeCaptions = (request: string): boolean =>
	onTheCaptions(request) && !readPlaces(request).named.length && (readPlaces(asClips(request)).named.length > 0 ||
		THIS_CAPTION.test(saidWords(request)) ||
		/\b(?:that|one|which|a|another) (?:caption|subtitle)\b(?! (?:text|font|colou?r|size|style|background|box|letters))|\bthe (?:caption|subtitle) (?:about|with|that|which|where|saying|reading|under|over|at|from|in|on)\b/.test(saidWords(request)));

const THEM = anyOf("them|they|those|these|elles|ils|essi|esse|elas|eles", "उन्हें|इन्हें|उनको|इनको|それら|これら|它们|它們|他们");
const THIS = /\b(?:it|this|that)\b|उसे|इसे|それ|これ|它/u;
/** "Li", "les", "as" are said beside a verb, and joined to one: "mettili", "mets-les", "deixe-as". */
const THEM_JOINED = /(?<=\p{L})-(?:les|as|os)(?!\p{L})|(?<=(?:mett|rend|fa|fal|sposta|porta|togl|cambia|ingrandisc|cancella|elimina|rimuov)i?)l[ie](?!\p{L})/giu;
/**
 * "Make the captions bigger and move them to the top", "Add captions. Now make them yellow": the second is for the
 * captions as well, and a model gave the titles that colour. `before` is what was said just before it, `sameMessage`
 * where both stand in one message: "it" is the captions only there.
 */
export function stillTheCaptions(request: string, before: string | undefined, sameMessage: boolean, there = false): string {
	// "Make the caption bigger", where there are captions. Where there are none a title may be called so.
	if (there && /\bthe (?:caption|subtitle)\b(?! (?:about|with|that|which|where|saying|reading|under|over|at|from|in|on)\b)/i.test(request)) return request.replace(/\bthe (caption|subtitle)\b/gi, "the $1s");
	const name = before && onTheCaptions(before) ? CAPTIONS_NAMED.exec(saidWords(before))?.[0] : undefined;
	if (!name || CAPTIONS_NAMED.test(saidWords(request))) return request;
	const pronoun = THEM.test(saidWords(request)) ? THEM : sameMessage && THIS.test(request) ? THIS : null;
	if (!pronoun && !sameMessage && THIS.test(request)) return request;
	const them = /[a-z]/.test(name) && /\b(?:them|they|those|these|it|this|that|make|move|put)\b/i.test(request) ? "the captions" : name;
	const bare = request.replace(THEM_JOINED, " ");
	const named = pronoun ? request.replace(new RegExp(pronoun.source, "iu"), them) : `${them} ${bare}`;
	// "Give them a red outline". Of "make it vertical" the video is meant.
	const looks = [...looksIn(named)];
	return captionsToLook(named) || captionsGo(named) || (pronoun === THEM && looks.length && looks.every((look) => /^(?:size|colour|place|box|outline|font|weight)$/.test(look))) ? named : request;
}

/** "Add big captions": beside "make the big captions red" it says which. */
const BIG = anyOf("big|large|huge|grandes?|grands?|gros(?:ses?)?|grandi|grossi", "बड[ाेी]|大き[いな]|大的?(?=字幕)");
/** "Add yellow captions" makes new ones. "Make the captions yellow" and "put the captions at the top" do not. */
const NEW_ONES = anyOf(
	"add|create|generate|insert|give|anad\\w*|agreg\\w*|crea\\w*|gener\\w*|ajout\\w*|cree\\w*|insere\\w*|aggiung\\w*|inseri\\w*|adicion\\w*|crie|criar|ger[ae]\\w*",
	"जोड|डाल|लगा|付け|つけ|追加|入れ|生成|作[っり成]|[加添配打]",
);
const THEIRS = "(?:(?:the|my|our|your|these|those|all|both|of|los|las|mis|estos|estas|todos|todas|les|mes|ces|tous|toutes|i|gli|le|miei|mie|questi|queste|tutti|tutte|as|os|minhas|essas) )*";
/** "#" stands for the captions. */
const GIVEN_TO_THEM = new RegExp(
	[
		`(?<!\\p{L})give ${THEIRS}# (?!(?:in|with|at|on|to|from|for)(?!\\p{L}))(?=\\S)`,
		`(?<!\\p{L})(?:to|behind|around|under|beneath|below|on|onto|over|for|al?|en|para|detras de|tras|alrededor de|sobre|debajo de|aux?|derriere|sur|autour de|pour|dans|ai|agli|alle|dietro|nei|nelle|sui|sugli|sulle|per|intorno (?:ai|agli|alle)|nas?|nos?|aos?|atras d[ao]s?|em) ${THEIRS}#`,
		"(?<!\\p{L})(?:fundo|caixa|contorno|borda|sombra|cor)(?!\\p{L})[^,.;]* as #",
		"#[\\p{L}\\p{M}]{0,3} (?:को|में|के पीछे|के नीचे|पर|के लिए) (?=.*(?:बॉक्स|पृष्ठभूमि|बैकग्राउंड|रंग|आउटलाइन))",
		"#(?:に|へ|の(?:後ろ|うしろ|裏|背後|下|まわり|周り))",
		"(?:给|給|为|為|在|往)(?:所有|全部|这些|那些|我)?的?#|(?<![把将將加])#(?:后面|後面|背后|背後|下面|周围|周圍)?[都再也]?[加添配](?=.*(?:背景|框|底|描[边邊]|色))",
	].join("|"),
	"u",
);
/**
 * "Give the captions a black background", "add a black box behind the captions", "字幕に黒い背景をつけて": the box is new, and
 * the captions are there. They were written a second time, without what had been corrected in them (2026-12-31).
 */
const givenToThem = (words: string): boolean => GIVEN_TO_THEM.test(words.replace(THEIR_NAME, "#"));
const GIVES = new RegExp(`${NEW_ONES.source}|(?<!\\p{L})(?:da(?:le|les|r)?|donne[rz]?|dai|de)(?!\\p{L})`, "gu");
/** "Add captions in yellow", "add captions at the top, without a box": new ones, and how they are to look. */
export function captionsMadeSo(request: string): CaptionsLook | null {
	const words = saidWords(request);
	if (!looksIn(request).size || !NEW_ONES.test(words) || !onTheCaptions(request) || givenToThem(words)) return null;
	const bare = words
		.replace(inOrder(SIZES, COLOURS, TOP, MIDDLE, BOTTOM, BOX, ...(BOX.test(words) ? [OFF] : [])), " ")
		.replace(/\b(?:screen|picture|frame|pantalla|ecran|schermo|tela)\b|画面|スクリーン|屏幕|स्क्रीन/gu, " ");
	if (!asksForCaptions(bare)) return null;
	return captionsLook(request) ?? ([...looksIn(request)].every((look) => look === "size") && BIG.test(words) ? { scale: 1.5 } : null);
}
