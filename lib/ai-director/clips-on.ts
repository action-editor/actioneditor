/**
 * "Mute the video from the second clip on", "delete everything after the first clip": the clips from one to an end of
 * the video. Only the one that is named was muted for that (2026-12-31).
 *
 * Pure. clip-places.ts finds the clips, and part-in-time.ts cuts the music where they begin.
 */

import { said } from "./phrasing";
import { type Kind, kindOf, markedPlace, readPlaces } from "./place-words";
import { A_TEXT } from "./text-or-clip";
import { anyOf, plain } from "./translate-request";

export interface ClipsOn {
	kind: Kind;
	place: number;
	/** The one that is named is among them. */
	itself: boolean;
	way: "after" | "before";
	/** "Everything", "the video", and not "the clips": the music too. */
	whole: boolean;
	/** The message without the words for it. */
	rest: string;
}

const CLIPS = "(?:clips|clipes|videos|shots|scenes|photos|pictures|images|fotos|imagenes|imagens|foto|immagini|escenas|cenas|scene|plans|others|ones)";
const ALL_EN = `(?:(?:everything|anything|all|what(?:ever)?)(?: (?:of )?(?:the |my )?(?:other )?${CLIPS})?|(?:all )?(?:the|my) (?:other |remaining )?${CLIPS}|(?:the|my|this) (?:whole |entire )?(?:video|reel|movie|film|rest))(?: (?:that|which))?(?: (?:is|are|comes?|goes|plays?|follows?))?`;
// "Quita los títulos después del primer clip" cut out all of the video behind it: any noun was taken for the clips (2026-12-31).
const ALL_ES = "(?:todo|(?:tod[oa]s )?(?:los|las) (?:otr[oa]s |demas )?(?:clips|videos|tomas|escenas|planos|fotos|fotografias|imagenes|demas|otr[oa]s|siguientes|restantes|que)|el (?:video|resto)|lo que)(?: (?:lo )?que)?(?: (?:hay|esta|estan|viene|vienen|va|van))?";
const ALL_FR = "(?:tout|(?:tou(?:s|tes) )?les (?:autres )?(?:clips|videos|plans|scenes|sequences|photos|images|autres|suivant(?:e)?s)|la video|le reste|ce qui)(?: (?:ce )?qui)?(?: (?:est|sont|vient|viennent|suit|suivent))?";
const ALL_IT = "(?:tutto|(?:tutt[ei] )?(?:le|i|gli) (?:altr[ei] )?(?:clip|video|scene|riprese|inquadrature|foto|immagini|altr[ei]|seguenti|successiv[ei])|il (?:video|resto)|quello che|cio che)(?: (?:quello |cio )?che)?(?: (?:c e|e|sono|viene|vengono|sta|stanno))?";
const ALL_PT = "(?:tudo|(?:tod[oa]s )?[oa]s (?:outr[oa]s |demais )?(?:clipes|clips|videos|cenas|tomadas|planos|fotos|imagens|outr[oa]s|seguintes|demais|que)|o (?:video|resto)|o que)(?: (?:o )?que)?(?: (?:ha|esta|estao|vem|fica|ficam))?";
const HI_ALL = "(?:(?:का|की|के|वाला|वाले|वाली) )?(?:सब(?: कुछ)?|सारे|सारा|सभी|पूरा|बाकी)(?: (?:क्लिप|वीडियो|हिस्सा|हिस्से))?";
const JA_ALL = "(?:(?:の|にある)?(?:クリップ|部分|映像|動画|もの)?(?:を|は)?(?:全部|すべて|全て|全クリップ)|の(?:全部|すべて|全て)(?:の)?(?:クリップ|部分)?)";
const ZH_ALL = "(?:的?(?:所有|全部|一切)的?(?:片段|内容|內容|部分|视频|視頻)?|的(?:片段|内容|內容|部分)?(?=.*(?:都|全))|(?=都|全部))";

/** From that one to the end. */
const FROM_IT = new RegExp(
	[
		"\\b(?:starting|beginning) (?:with|from|at|on) #c(?: (?:onwards?|on|to the (?:very )?end))?|\\bfrom #c (?:onwards?|on(?! \\p{L})|forwards?|and on|(?:all the way |right )?(?:to|till|until|through) (?:the )?(?:very )?end|and (?:everything|all) (?:after|behind)(?: (?:it|that))?)|#c (?:onwards?|and (?:everything|all(?: the \\p{L}+)?|the (?:rest|others)|what(?:ever)? comes) (?:after|behind|following|that follows|that comes after)(?: (?:it|that))?)",
		"\\b(?:a partir|empezando|comenzando) (?:(?:del?|con|por|en) )?#c|\\b(?:desde|del?) #c (?:en adelante|hasta el (?:final|fin)|al final)|\\bdesde #c(?! (?:al?|hasta)\\b)",
		"\\b(?:a partir|en commencant|en partant) (?:(?:de|du|des|par|a) )?#c|\\bdepuis #c(?: jusqu (?:a la fin|au bout))?|\\b(?:de |du )?#c jusqu (?:a la fin|au bout)",
		"\\b(?:a partire|iniziando|partendo) (?:(?:da|dal|dalla|con) )?#c|(?:\\b(?:da|dal|dalla|dall) )?#c (?:in poi|in avanti|fino alla fine)",
		"\\b(?:a partir|comecando) (?:(?:de|do|da|com|pel[oa]) )?#c|\\b(?:do |da |desde )?#c (?:em diante|para (?:a )?frente|ate o (?:fim|final))",
		"#c (?:से|को) (?:आगे|(?:लेकर )?(?:अंत|आखिर) तक|लेकर|शुरू (?:करके|होकर))(?: (?:तक|के))?",
		"#c(?:以降|以後|から(?:最後|終わり|末尾|ラスト)まで|から(?:先|後ろ|うしろ)|から始めて)(?:の?(?:全部|すべて|全て)?(?:の)?(?:クリップ|部分)?)?",
		"[从從自]#c(?:开始|開始|起|往后|往後|以后|以後|之后|之後|直?到(?:最后|最後|结尾|結尾|末尾|结束|結束))的?(?:所有|全部)?的?(?:片段|内容|內容|部分)?|#c(?:开始|起)?(?:及|和|以及)(?:以后|以後|之后|之後|后面|後面)的?(?:所有|全部)?的?(?:片段|内容|內容|部分)?",
	].join("|"),
	"u",
);
const beside = (en: string, es: string, fr: string, it: string, pt: string, hi: string, ja: string, zh: string) =>
	new RegExp(
		[
			`\\b(?<en>${ALL_EN}) (?:${en}) #c`,
			`\\b(?<es>${ALL_ES}) (?:${es})(?: del?)? #c`,
			`\\b(?<fr>${ALL_FR}) (?:${fr}) #c`,
			`\\b(?<it>${ALL_IT}) (?:${it})(?: del(?:la)?)? #c`,
			`\\b(?<pt>${ALL_PT}) (?:${pt})(?: d[eoa])? #c`,
			`#c (?:${hi}) (?<hi>${HI_ALL})`,
			`#c(?:${ja})(?<ja>${JA_ALL})`,
			`#c(?:${zh})(?<zh>${ZH_ALL})`,
		].join("|"),
		"u",
	);
const AFTER_IT = beside("after|behind|following|past", "despues|detras|tras", "apres|derriere", "dopo", "depois|apos", "(?:के )?(?:बाद|आगे)", "(?:の|より)(?:後|あと|後ろ|うしろ)", "(?:之后|之後|以后|以後|后面|後面)");
const BEFORE_IT = beside("before|until|till", "antes", "avant", "prima", "antes", "(?:से |के )?पहले", "(?:の|より)(?:前|まえ)", "(?:之前|以前|前面)");
/** "Mute everything from the second clip on." */
const EVERYTHING = /\b(?:everything|all of it|all|(?:the|my|this) (?:whole |entire )?(?:video|reel|movie|film)|todo|tout|la video|tutto|tudo|(?:el|il|o) video)\b|(?:सब कुछ|सब|(?:पूरा |पूरे )?वीडियो(?: को)?)(?= )|(?:全部|すべて|全て|動画|映像)(?:を|は)?|所有|(?:把)?(?:视频|視頻)/gu;
/** Clips are meant then, and no other sound. */
const NAMES_CLIPS = new RegExp(`\\b${CLIPS}\\b|\\ble clip\\b|क्लिप|クリップ|片段`, "u");

/** Null for "the clip after the second one", and for all that names no place or more than one. */
export function clipsOn(message: string): ClipsOn | null {
	const marked = markedPlace(plain(said(message)).replace(/['’]/g, " "));
	if (!marked || marked.kind === "title") return null;
	const { text, kind, place } = marked;
	for (const [words, way, itself] of [[FROM_IT, "after", true], [AFTER_IT, "after", false], [BEFORE_IT, "before", false]] as const) {
		const found = words.exec(text);
		if (!found) continue;
		const about = itself ? text.replace("#c", " ") : Object.values(found.groups ?? {}).filter(Boolean).join(" ");
		const left = `${text.slice(0, found.index)} ${text.slice(found.index + found[0].length)}`;
		const rest = (itself ? left.replace(EVERYTHING, " ") : left).replace(/\s+/g, " ").trim();
		return { kind, place, itself, way, whole: !NAMES_CLIPS.test(about), rest };
	}
	return null;
}

/** Where a clip that is named lies to the time that is meant. */
export interface ByAClip {
	kind: Kind;
	place: number;
	/** "unclear": at its end, or between two of them. */
	/** "But it": "except the last clip", where no word says "on". It can be the sound of that clip that stays. */
	when: "during" | "after" | "before" | "to its end" | "from" | "except" | "but it" | "unclear";
	/** The message without the clip and the word for that. */
	rest: string;
}
const joined = (...lists: string[]) => new RegExp(lists.join("|"), "u");
/** "删除第一个片段" is no "除第一个片段". */
const NOT_DELETE = "(?<![删刪移去清消解])";
/** "From the beginning to the end of the second clip". Without "from", "to the end of it" can be a place. */
const TO_ITS_END = joined(
	"(?:\\b(?:from|since) (?:the )?(?:very )?(?:start|beginning)(?: of the (?:video|film|movie))? )?\\b(?:(?:until|till|up to|up until) (?:the )?(?:very )?end of #c|(?:until|till) #c (?:ends?|is (?:over|done|finished)|stops?|finish(?:es)?)(?!\\p{L}))|\\b(?:from|since) (?:the )?(?:very )?(?:start|beginning)(?: of the (?:video|film|movie))? (?:to|through) (?:the )?(?:very )?end of #c",
	"(?:\\b(?:desde el|del) (?:principio|inicio|comienzo)(?: del video)? )?\\bhasta (?:el (?:final|fin) (?:del? )?#c|que (?:termine|acabe) #c|que #c (?:termine|acabe))",
	"(?:\\b(?:du|depuis le|des le) debut(?: de la video)? )?\\bjusqu (?:a la (?:toute )?fin (?:de |du )?#c|a ce que #c (?:se termine|finisse|soit fini\\w*))",
	"(?:\\bdall inizio(?: del video)? )?\\b(?:fino alla fine (?:di|del|dell|della) #c|finche #c (?:non )?(?:finisce|termina))",
	"(?:\\b(?:do|desde o) (?:inicio|comeco)(?: do video)? )?\\bate (?:o (?:fim|final) d[oae] #c|que #c (?:termine|acabe)|#c (?:terminar|acabar))",
	"(?:(?:वीडियो (?:की|के) )?(?:शुरू|शुरुआत|आरंभ) से )?#c (?:के )?(?:अंत|आखिर|खत्म होने|समाप्त होने) तक",
	"(?:(?:動画の)?(?:最初|始め|はじめ|初め|冒頭)から)?#c(?:の(?:終わり|おわり|最後)|が終わる)まで",
	"(?:[从從](?:视频|視頻|影片)?的?(?:开头|開頭|开始|開始|一开始|一開始))?(?:直?到|至)#c的?(?:结束|結束|结尾|結尾|末尾|最后|最後)(?:为止|為止)?",
);
const WHEN: ReadonlyArray<readonly [RegExp, ByAClip["when"]]> = [
	[TO_ITS_END, "to its end"],
	[FROM_IT, "from"],
	[
		joined(
			"\\b(?:except|but(?: not)?|other than|apart from|besides)(?: for)? (?:on|in|during|for|while|under|over|when) #c(?: (?:plays|is (?:on|playing)))?|\\b(?:on|in|during|for) (?:all|every)(?: (?:of )?(?:the )?clips?)? (?:but|except)(?: for)? #c|\\beverywhere (?:but|except)(?: for)? #c|\\boutside(?: of)? #c",
			"\\b(?:salvo|excepto|menos|pero no)(?: (?:en|durante)) #c|\\b(?:en|durante) todos los clips (?:salvo|excepto|menos) #c|\\bfuera de(?:l)? #c",
			"\\b(?:sauf|excepte|mais pas|hormis) (?:sur|dans|pendant|durant) #c|\\b(?:sur|dans|pendant|durant) tous les clips (?:sauf|excepte|hormis) #c",
			"\\b(?:tranne|eccetto|ma non|salvo)(?: che)? (?:in|nel|nell|nella|su|sul|sull|sulla|durante) #c|\\b(?:in|su|durante) tutt[ei] (?:le|i) clip (?:tranne|eccetto|salvo) #c|\\bfuori da(?:l|ll|lla)? #c",
			"\\b(?:exceto|menos|mas nao|salvo) (?:em|n[oa]|durante) #c|\\b(?:em|durante) todos os clipes (?:exceto|menos|salvo) #c|\\bfora d[oae] #c",
			"#c (?:में|पर) (?:को )?(?:छोड\\S*|के (?:अलावा|सिवा|सिवाय))(?: कर)?(?: हर जगह)?|#c (?:को )?छोड\\S*(?: कर)? हर जगह|#c(?:の(?:間|とき|時))?以外(?:では?|に)|#cの(?:間|とき|時)以外(?:は|の)?",
			`${NOT_DELETE}除了?在#c(?:上|里|裡|中|的时候|的時候|期间|期間)?(?:以?外|之外)?|${NOT_DELETE}除了?#c(?:上|里|裡|中|的时候|的時候|期间|期間)(?:以?外|之外)?`,
		),
		"except",
	],
	[
		joined(
			"\\b(?:except(?: for)?|other than|apart from|besides) #c|\\b(?:everything|all) but #c",
			"\\b(?:salvo|excepto|menos|sauf|excepte|hormis|tranne|eccetto|exceto) #c",
			"#c (?:को )?छोड\\S*(?: कर)?|#c के (?:अलावा|सिवा|सिवाय)|#c以外(?:は|の|を)?",
			`${NOT_DELETE}除了?#c(?:以?外|之外)?`,
		),
		"but it",
	],
	[
		joined(
			"\\b(?:after|once|following|past|when|as soon as) (?:the end of )?#c(?: (?:ends?|is (?:over|done|finished)|stops?|finish(?:es)?|has (?:ended|finished)))(?! \\p{L}+ (?:starts?|begins?))|\\b(?:after|following|past) (?:the end of )?#c(?! (?:starts?|begins?))",
			"\\b(?:despues|detras|luego)(?: (?:del?|de que|del final del?))? #c(?: (?:termin[ea]|acab[ea]))?|\\btras (?:el final del? )?#c|\\bcuando (?:termin[ea]|acab[ea]) #c",
			"\\bapres (?:la fin (?:de|du) )?#c|\\b(?:quand|une fois que) #c (?:se termine|est (?:fini|termine)|finit)",
			"\\bdopo (?:(?:la fine )?(?:di|del|dell|della) )?#c|\\bquando (?:finisce|termina) #c",
			"\\b(?:depois|apos)(?: (?:o fim )?d[oae])? #c|\\bquando #c (?:termina|acaba)",
			"#c (?:के )?(?:खत्म होने (?:के बाद|पर)|बाद(?: (?:से|में|के|की|का|वाले|वाली|वाला))?)|#c(?:が終わった(?:ら|後|あと)|の(?:後|あと)(?:に|で|から|は|の)?|より(?:後|あと)(?:は|の)?)|#c(?:结束|結束|播完|放完)?(?:之后|之後|以后|以後|后面|後面|后|後)(?:的)?",
		),
		"after",
	],
	[
		joined(
			"\\b(?:before|until|till|up to|up until) (?:the (?:start|beginning) of )?#c(?: (?:starts?|begins?|comes?(?: (?:on|in|up))?|plays|is (?:on|shown)))?(?! (?:ends?|is (?:over|done|finished)|stops?|finish))",
			"\\b(?:antes|hasta)(?: (?:del?|al?|que|(?:el (?:inicio|comienzo|principio)) del?))* #c(?: (?:empie[cz][ea]|comien[cz][ea]))?(?! (?:termin|acab))|\\b(?:antes de|hasta) que (?:empiece|comience) #c",
			"\\bavant (?:le debut (?:de|du) )?#c|\\bjusqu (?:(?:a|au)(?: (?:le )?debut (?:de|du))?|a ce que) #c(?: commence)?",
			"\\bprima (?:(?:di|del|dell|della|dell inizio (?:di|del|dell|della)|che) )?#c(?: inizi)?|\\bfino (?:a|al|all|alla|all inizio (?:di|del|dell|della)) #c",
			"\\b(?:antes|ate)(?: (?:d[oae]|ao?|que|o (?:inicio|comeco) d[oae]))? #c(?: comec[ea])?",
			"#c (?:के शुरू होने )?(?:(?:से |के )?पहले(?: (?:के|की|का|वाले|वाली|वाला))?|तक(?: (?:के|की|का))?)|#c(?:が始まる)?(?:まで|前)(?:の|に|は)?|#c(?:の|より)(?:前|まえ)(?:の|に|は|まで)?|(?:在)?#c(?:开始|開始|播放)?(?:之前|以前|前面|前)(?:的)?|(?:直?到)#c(?:开始|開始)?(?:为止|為止)?",
		),
		"before",
	],
	[joined("(?<=\\b(?:stop|end|finish|cut)(?:s|ped)? .*)\\bat (?:the (?:start|beginning) of )?#c|\\b(?:when|once|as soon as|from where) #c (?:starts?|begins?|comes?(?: (?:on|in|up|along|round))?|arrives?|appears?)(?!\\p{L})|\\b(?:cuando|en cuanto) (?:(?:empie[cz][ea]|comien[cz][ea]|llegu?[ea]|entr[ea]|aparec[ea]) #c|#c (?:empie[cz][ea]|comien[cz][ea]|llegu?[ea]|entr[ea]|aparec[ea])(?!\\p{L}))|\\b(?:quand|lorsque|des que) #c (?:commence|arrive|demarre|debute|apparait)(?!\\p{L})|\\b(?:quando|appena|assim que) (?:(?:inizia|comincia|arriva|parte|comec[ae]r?|chegar?|entrar?|aparecer?) #c|#c (?:inizia|comincia|arriva|parte|comec[ae]r?|chegar?|entrar?|aparecer?)(?!\\p{L}))", "#c (?:के )?(?:शुरू होने|आने) (?:पर|के बाद)|#cが(?:始ま(?:ったら|ると)|来(?:たら|ると))|#cに(?:なったら|なると|入ったら|入ると)|#c(?:开始|開始)(?:时|時|的时候|的時候|之后|之後|后|後)"), "from"],
	[
		joined(
			"(?<=^(?:only|just|solo|solamente|seul|seulement|soltanto|so|somente|apenas) )#c|^#c(?= (?:should|shouldn|must|mustn|needs?|has|doesn|does|with|without|no|debe|deberia|necesita|sin|doit|devrait|ne|sans|deve|dovrebbe|non|senza|sem|nao|precisa)(?!\\p{L}))|\\b(?:during|throughout|while|when|as|under(?:neath)?|beneath|behind|on|in|over|for|from|off|of)(?: (?:all|the whole|the entire)(?: of)?)? #c(?: (?:plays|is (?:on|playing|shown|up)|runs|lasts))?(?! (?:starts?|begins?|ends?|stops?|comes?|is (?:over|done|finished|gone)|on|onwards?|and|to|until|till)(?!\\p{L}))|#c s(?!\\p{L})",
			"\\b(?:durante|mientras(?: (?:suena|dura|se ve|esta))?|en|sobre|bajo|debajo del?|detras del?|de|del) (?:tod[oa] )?#c(?! (?:en adelante|hasta|y)(?!\\p{L}))",
			"\\b(?:pendant(?: que)?|durant|sur|dans|sous|derriere|de|du) (?:tout[e]? )?#c(?: (?:joue|passe|est a l ecran))?(?! (?:jusqu|et(?!\\p{L})))",
			"\\b(?:durante|mentre(?: (?:c e|va|suona))?|in|nel|nell|nella|su|sul|sull|sulla|sotto|di|del|dell|della|dal|dall|dalla) (?:tutt[ao] )?#c(?! (?:in poi|in avanti|fino|e)(?!\\p{L}))",
			"\\b(?:durante|enquanto(?: (?:toca|passa))?|em|n[oa]|sob|embaixo d[oae]|atras d[oae]|d[oae]) (?:tod[oa] )?#c(?: (?:toca|passa))?(?! (?:em diante|ate|e)(?!\\p{L}))",
			"#c (?:के (?:दौरान|समय|वक्त|नीचे|पीछे|साथ)|में|पर|का|की|के|से)(?! (?:आगे|शुरू|लेकर|पहले|बाद|अंत))|#c(?:の(?:間|あいだ|最中|とき|時|ところ|部分|下|裏)(?:は|に|で|だけ)?|が流れている(?:間|とき|時)(?:は|に)?|中(?:は|に)?|では?|には?|の)(?!以外)|#c(?=だけ|のみ)|(?:在|把|给|給|将|將)?#c(?:(?:播放)?(?:的?(?:时候|時候)|期间|期間|时|時)|里面?|裡面?|中间?|上|那段|的|(?=\\p{Script=Han})(?![和及与與跟]))|在#c$",
		),
		"during",
	],
];
/** "At the end of the last clip", "until the last clip is half over". */
const A_PART_OF_IT = anyOf(
	"(?<=(?:the|its|very|s|at) )end(?:ing)?|ends? of|start|beginning|middle|(?<!(?:by|to|in) )half(?! (?:as|the volume))|halves|parts?|between|until|till|seconds?|minutes?",
	"final|fin|principio|inicio|comienzo|(?:primera|segunda|ultima) mitad|partes?|entre|hasta|segundos?|minutos?",
	"debut|milieu|(?:premiere|seconde|deuxieme|derniere) moitie|parties?|jusqu|secondes?",
	"fine|inizio|(?:prima|seconda|ultima) meta|part[ei]|tra|fra|fino|second[oi]|minut[oi]",
	"fim|comeco|(?:primeira|segunda|ultima) metade|ate",
	"अंत|शुरु|शुरू|बीच|हिस्स|सेकंड|最後|最初|始ま|終わ|途中|前半|後半|秒|开头|開頭|结尾|結尾|开始|開始|结束|結束|最后|最後|前半|后半|後半|中间|中間",
);
/** "Start the music on the last clip" moves it, and "start with no music, it should only come in with the last clip" is more than one stretch can say. */
const BEGINS = /^(?:start|begin|empieza|comienza|commence|demarre|inizia|comece|comeca|(?:let|have) .*\b(?:start|begin|come in|kick in))(?!\p{L})/u;
const FADES = /\bfad(?:e|ing)\b/;
/** "The last clip and the music", "louder than the last clip": the clip stands beside the sound, or is what that is measured by. */
const BESIDE_IT =
	/(?<![\p{L}\p{M}\p{N}])(?:and|or|y|o|et|ou|e|ed|और|या)(?: also)? #c|#c (?:and|or|y|o(?! (?:som|audio|volume|titulo|texto|brilho|zoom|video)(?!\p{L}))|et|ou|e|ed|और|या)(?![\p{L}\p{M}\p{N}])|[とや和及与與跟或]#c|#c[とや和及与與跟或]|(?<!\p{L})(?:piu|meno|mas\uE002?|menos|mais) \p{L}+ (?:di|de|del|dell|della|do|da|que|che)(?: (?:el|la|le|l|o|a))? #c/u;
const LIKE_IT = /(?<!\p{L})(?:than|as|like|que|qu|che|como|come|comme|quanto) ?$/u;
const NOT_BY_IT = anyOf(
	"but|as|than|(?<!(?:d|would|i|we|ll) )like|then|also|same|match\\w*|sync\\w*|equal\\w*|compared",
	"pero|como|tan|luego|tambien",
	// Portuguese "mais baixa" is "more", Spanish "más" as well.
	"mais(?! (?:baix|alt[oa]s?(?!\\p{L})|fort|suav|lent|rapid|grand|pequen|clar|escur|devagar|som|volume|de |o |a (?!la )))|comme|aussi|puis",
	"ma|(?<!(?:should|only|to|must|will|can|does|it|sound|audio|music) )come|quanto|poi|anche|cosi",
	"mas(?!\\uE002| (?:baj|alt[oa]s?(?!\\p{L})|fuert|suav|floj|lent|rapid|grand|pequen|clar|oscur|despacio|volumen))|tao|quanto|depois|tambem",
	"लेकिन|जितना|जैसा|फिर|भी|より|けど|それから|同じ|但|比|像|一样|一樣|然后|然後|也",
);
/** "The titles THAT COME after the first clip", "los títulos QUE HAY antes del último clip". */
const THAT_ARE_THERE =
	/(?<!\p{L})(?:(?:that|which) (?:are|is|come|comes|came|appears?|shows?(?: up)?|plays?|sits?|stands?|starts?|begins?)|que (?:hay|esta|estan|estao|ha|existem?|aparecen?|aparecem?|salen?|vienen?|vem|suenan?|ficam?|tocam?|surgem?|se (?:ven?|oyen?|muestran?))|qui (?:sont|est|vien(?:t|nent)|apparai(?:t|ssent)|passent?|jouent?|commencent?|se trouvent?)|qu il y a|che (?:ci sono|c e|sono|\uE001|appai(?:e|ono)|compai(?:e|ono)|vengono|viene|stanno|sta|si (?:vedono|vede|sentono|sente)))(?= )/gu;
/** Before the order itself. */
const LEAD = /^(?:(?:(?:(?:yo|eu|io|je|j) )?(?:quiero|quisiera|me gustaria|necesito|prefiero|haz|voglio|vorrei|preferisco|fai(?: in modo)?|quero|queria|gostaria(?: de)?|preciso|prefiro|fa[zc]a?(?: com)?|fais|veux|voudrais|aimerais|prefere) (?:que|qu|che)|and|now|ok(?:ay)?|so|then|also|but|please|y|ahora|pero|et|maintenant|mais|e|adesso|ma|agora|mas|por favor)[ ,]+)+/;
/** "The clip", "the photo", and not "the clips": one of them, and which is not said. */
export const namesOneClip = (words: string): boolean => (words.match(/[\p{L}\p{M}]+/gu) ?? []).some((word) => !/^(?:video|.*[a-z]s)$/.test(word) && kindOf(word) !== undefined && kindOf(word) !== "video");
/** Of a message with "#c" for the clip: when it means, and what is left of it. */
function whenIn(marked: string, otherwise: ByAClip["when"] = "unclear"): Pick<ByAClip, "when" | "rest"> | null {
	const text = marked.replace(LEAD, "").replace(THAT_ARE_THERE, " ").replace(/ +/g, " ");
	const [found, when] = WHEN.map(([words, one]) => [words.exec(text), one] as const).find(([match]) => match) ?? [null, otherwise];
	const left = found ? `${text.slice(0, found.index)} ${text.slice(found.index + found[0].length)}` : text.replace("#c", " ");
	const rest = left.replace(/(?<=[\u3040-\u9fff])\s+(?=[\u3040-\u9fff])/gu, "").replace(/\uE001/g, "è").replace(/\uE002/g, "").replace(/\uE003/g, "é").replace(/\s+/g, " ").trim();
	if (NOT_BY_IT.test(left) || BESIDE_IT.test(text) || LIKE_IT.test(text.slice(0, found ? found.index : text.indexOf("#c"))) || (BEGINS.test(rest) && FADES.test(rest))) return null;
	// "On the clip after the first one".
	const neighbour = /^(?:after|before|from)$/.test(when) && !A_TEXT.test(rest) && namesOneClip(rest);
	return { when: A_PART_OF_IT.test(rest) || BEGINS.test(rest) || neighbour ? "unclear" : when, rest };
}
/** "È" and "é" are "is", and not "and". "Más" is "more", and not the Portuguese "but". */
const wordsOf = (message: string) => plain(said(message).normalize("NFC").replace(/(?<![\p{L}\p{M}])[èÈ](?![\p{L}\p{M}])/gu, "\uE001").replace(/(?<![\p{L}\p{M}])[éÉ](?![\p{L}\p{M}])/gu, "\uE003").replace(/(?<![\p{L}\p{M}])m[áÁ]s(?![\p{L}\p{M}])/giu, "mas\uE002")).replace(/['’]/g, " ");
/** "Mute the music on the last clip", "after the first one", "until the last clip starts". Null: no clip is named so, or more than one. */
export function byAClip(message: string): ByAClip | null {
	const marked = markedPlace(wordsOf(message));
	const read = marked && marked.kind !== "title" ? whenIn(marked.text) : null;
	return marked && read && { kind: marked.kind, place: marked.place, ...read };
}

/** "This clip", "the selected one": no "this video", which is all of it. */
const THIS_CLIP = joined(
	"\\b(?:this|that|the (?:selected|highlighted|current)) (?:video )?(?:clip|shot|scene|photo|picture|image|part|section|one)\\b|\\b(?:these|those|the selected) (?:(?:two|three|\\d+) )?(?:clips|shots|scenes|photos|pictures|images|ones)\\b",
	"\\b(?:est|es)[ea] (?:clip|toma|escena|plano|foto|imagen|parte)\\b|\\bestos clips\\b|\\b(?:el|la|los) (?:clips?|toma|escena|foto) (?:seleccionad[oa]s?|actual)\\b",
	"\\bce(?:t|tte|s)? (?:clips?|plan|scene|photo|image|partie|passage)\\b|\\b(?:le|la|les) (?:clips?|scene|photo) (?:selectionnee?s?|actuel(?:le)?)\\b",
	"\\b(?:quest|quell?)[oae]? (?:clip|scena|ripresa|inquadratura|foto|immagine|parte)\\b|\\b(?:la|il|le) clip (?:selezionat[aoe]|attual[ei])\\b",
	"\\b(?:est|ess)[ea] (?:clipe|clip|cena|tomada|foto|imagem|parte)\\b|\\bo clipe (?:selecionado|atual)\\b",
	"(?:इस|यह|उस|चुन[ीे] (?:हुई|हुए|गई)|चयनित) (?:क्लिप|शॉट|सीन|फोटो|हिस्से)",
	"(?:この|その|選択中の|選択した|選んだ)(?:クリップ|ショット|シーン|写真|部分)|[这這那]一?[个個段]?(?:片段|镜头|鏡頭|照片|部分)|(?:选中|選中|所选|所選)的?(?:片段|镜头|鏡頭|照片)",
);
const HERE = joined(
	"\\b(?:here|this (?:point|moment|spot)|the playhead)\\b|\\b(?:aqui|est[ea] (?:punto|momento|ponto)|el cabezal)\\b|\\b(?:ici|ce (?:point|moment))\\b|\\b(?:qui(?=\\W*$| (?:in|la|il|le|i|gli) )|questo (?:punto|momento))\\b",
	"यहा[ँं]?|इस (?:जगह|समय)|ここ|再生ヘッド|[这這][里裡儿兒]|播放头|播放頭|此[处處]",
);
/** "Neste clipe" is "em este clipe". */
const APART: ReadonlyArray<readonly [RegExp, string]> = [[/\bn((?:est|ess)[ea])\b/gu, "em $1"], [/\bd((?:est|ess)[ea]|aqui)\b/gu, "de $1"], [/\bd ici\b/gu, "de ici"]];
/** "Mute it from here" is from there on, and "the music should stop here" too. "Take it out of here" is that clip. */
const TAKES = "(?:remove|take|get|delete|pull|strip|togli|leva|rimuovi|elimina)";
const FROM_HERE: ReadonlyArray<readonly [RegExp, string]> = [
	[new RegExp(`(?<!^${TAKES}(?!\\p{L}).*)\\bfrom #c(?! (?:on|onwards?|forwards?|to|until|till)(?!\\p{L}))`, "u"), "from #c on"],
	[new RegExp(`(?<!^${TAKES}(?!\\p{L}).*)\\bda #c(?! in )`, "u"), "da #c in poi"],
	[/\bda #c(?! in )/u, "dal #c"],
	[/\bde #c (?=em diante|para |pra )/u, "da #c "],
	[/#c से(?! (?:पहले|आगे|लेकर))/u, "#c से आगे"],
	[/#cから(?:先|後ろ)?は?/u, "#c以降"],
	[/[从從自]?#c(?:开始|開始|起)|[从從自]#c(?!往|以|之|到)/u, "从#c开始"],
	[/\b((?:stops?|ends?|finish(?:es)?|para|parar|pare|deten|arrete[rz]?|ferma|fermare|fermarsi)\b.*?) (?:at |en |a |em )?#c/u, "$1 from #c on"],
	[/^#c(?:で|に|は)?(?=.*(?:止め|停止|ストップ|終わ))|^[在到]?#c(?=.*停)|(?<=音[乐樂])[在到]?#c(?=.*停)/u, "从#c开始"],
	[/#c (?:पर )?(?=.*रोक)/u, "#c से आगे "],
];
/** "Cut the music here" splits it. */
const CUTS_IT = anyOf("cut|split|slice|trim|corta(?:r)?|divide|dividir|coupe[rz]?|taglia(?:re)?|dividi|corte|divida|काट\\w*", "切|カット|分割|剪|分开|分開|काट");
/** "Mute the music on this clip", "no music here", "lower it from here on". `here`: where the playhead stands. Null: it points at nothing, or names a clip. */
export function byThisClip(message: string): (Pick<ByAClip, "when" | "rest"> & { here: boolean }) | null {
	const words = APART.reduce((text, [from, to]) => text.replace(from, to), wordsOf(message));
	if (readPlaces(message).named.length) return null;
	const text = /[\u3040-\u30ff\u3400-\u9fff]/u.test(words) ? words.replace(/\s+/g, "") : words;
	const here = !THIS_CLIP.test(text);
	const marked = text.replace(here ? HERE : THIS_CLIP, "#c");
	if (marked === text) return null;
	const from = here ? (FROM_HERE.map(([words, on]) => marked.replace(words, on)).find((so) => so !== marked) ?? marked) : marked;
	const read = whenIn(from, here ? "during" : "unclear");
	return !read || (here && read.when === "during" && CUTS_IT.test(marked)) ? null : { ...read, here };
}
/** "Mute this clip": it speaks of one that is selected. */
export const saysThisClip = (message: string): boolean => THIS_CLIP.test(APART.reduce((text, [from, to]) => text.replace(from, to), wordsOf(message)).replace(/(?<=[\u3040-\u9fff])\s+(?=[\u3040-\u9fff])/gu, ""));
