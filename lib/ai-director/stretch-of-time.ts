/**
 * "Delete everything after 12 seconds", "cut out everything between 4 and 8 seconds", "trim the video to 10 seconds":
 * the stretch of the whole video that is to go, read from the words, for a signed-in person's open video.
 *
 * Asked for it, Qwen3 4B took the first four seconds off a clip for "between 4 and 8", and for "after 12" the end of
 * the clip that begins there (2026-12-30).
 *
 * Pure. plain-steps.ts makes the step.
 */

import { said } from "./phrasing";
import { BETWEEN, partsIn, rounded, THE, timesIn, UNSPACED } from "./times-said";
import { plain } from "./translate-request";

/** Takes something off the timeline. */
export const DELETES =
	/\b(?:delete|cut|remove|trim|take (?:out|off|away)|get rid of|drop|erase|chop|borra|elimina|quita|corta|recorta|supprime\w*|coupe\w*|enleve\w*|retire\w*|taglia|togli|rimuovi|cancella|apague|remova|corte|exclua|tire)\b|हटा|काट|मिटा|削除|消し|切っ|切り|カット|删|刪|去掉|剪掉|切掉/;

/** Words with which something on the timeline may be meant to go, or only a part of it to stay. */
const GOES_AWAY = [
	new RegExp(
		`(?<![\\p{L}\\p{N}])(?:${[
			"delet\\w*|remov\\w*|eras\\w*|dropp?\\w*|trash\\w*|scrap\\w*|ditch\\w*|dump\\w*|kill\\w*|los(?:e|es|ing)|cuts?|cutting|trim\\w*|chop\\w*|snip\\w*|yank\\w*|nuke|bin|clear|empty|eliminat\\w*|omit\\w*|exclud\\w*|discard\\w*|skip\\w*|rid|gone|without|replac\\w*|shorten\\w*|shorter|fewer|unnecessary|useless|pointless|redundant|superfluous|unwanted|unneeded",
			"(?:tak(?:e|es|ing)|throw\\w*|toss\\w*|leav(?:e|ing)|pull\\w*|kick\\w*|wip\\w*|get(?:ting)?) (?:[^ ]+ ){0,6}?(?:out|off|away)|(?:has|have|needs?|must|should|can|could|let) (?:[^ ]+ ){0,4}?go|go away|(?:is|are|be) out",
			"(?:[^ ]*n t|not|no longer|never) (?:really )?(?:need\\w*|want\\w*|belong\\w*)|no (?:more |last |first |second |third )?(?:clips?|titles?|texts?|shots?|scenes?)|nothing but|(?:only|just) (?:the|my|have|use|show|\\d|clip|first|last)|keep(?: (?:only|just))?(?! .*(?:as it|as is|the way|like that))|(?:end|stop|finish)\\w* (?:[^ ]+ ){0,4}?(?:after|with|at|before|there|here)",
			"borr\\w*|elimin\\w*|quit\\w*|suprim\\w*|sac(?:a|ar|o|as|ame|al[oa]s?)|cort\\w*|recort\\w*|fuera|sin|sobran?|ya no|no (?:lo |la |los |las |me )?(?:necesit|quier|hace falta|sirve)\\w*|solo|solamente|unicamente|reemplaz\\w*|sustitu\\w*|acort\\w*|descart\\w*|omit\\w*|vacia\\w*|tira(?:r|l[oa]s?)?",
			"supprim\\w*|enlev\\w*|retir\\w*|effac\\w*|coup\\w*|vir(?:e|er|ez)|jet\\w*|ot(?:e|er|ez)|sans|(?:pas|plus) (?:besoin|envie|voulu)|veux (?:pas|plus)|seulement|uniquement|gard\\w*|remplac\\w*|raccourc\\w*|en trop|inutiles?|vide(?:r|z)?|debarrass\\w*",
			"canc\\w*|togli\\w*|rimuov\\w*|leva(?:re|l[oaie])?|tagli\\w*|butt\\w*|scart\\w*|senza|non (?:lo |la |li |le |mi )?(?:voglio|serv\\w*)|soltanto|tieni|sostitui\\w*|accorci\\w*|di troppo|svuot\\w*|via",
			"apag\\w*|exclu\\w*|tir(?:e|a|ar|em)|sem|nao (?:o |a |os |as )?(?:quero|preciso)|so|somente|apenas|mantenha|substitu\\w*|encurt\\w*|desnecess\\w*|pul(?:e|ar)|fora|jog(?:ue|a|ar) fora|esvazi\\w*",
		].join("|")})(?![\\p{L}\\p{N}])`,
		"u",
	),
	/हटा|मिटा|डिलीट|निकाल|काट|बिना|बगैर|नही ?ं? चाहिए|चाहिए नही|जरूरत नही|सिर्फ|केवल|छोट|खत्म|रखो|रखें|रखना|削除|消|切っ|切り|切る|カット|取っ|取り|取る|外し|外す|除|いらな|要らな|いりません|要りません|不要|なし|無し|なくし|無くし|抜い|抜き|だけ|のみ|以外|残し|短|捨て|省|入れ替え|置き換え|删|刪|去掉|剪|切|移除|拿掉|拿走|没用|沒用|多余|多餘|只|仅|僅|保留|留下|除了|替换|替換|换成|換成|缩短|縮短|丢|丟|扔|清空|清除|清掉|跳过|跳過|省略|取消/u,
];
/**
 * The message can mean that a clip or a title goes. "Reset the last clip", "The last clip is a mess" and "Clean up the
 * last clip" say nothing of the kind, and the clip was deleted (Qwen 3.5 4B, 2026-12-31).
 */
export const mayWantItGone = (request: string): boolean => {
	const words = plain(said(request)).replace(/['’]/g, " ");
	return GOES_AWAY.some((pattern) => pattern.test(words));
};

/** "Which clips are longer than 5 seconds?": how long something is, and no place in the video. */
const A_LENGTH = /\b(?:long(?:er)?|short(?:er)?|than|lasts?|takes?|(?:mas|plus|piu|mais|menos|moins|meno) (?:larg\w*|long\w*|lung\w*|cort\w*|court\w*|curt\w*|de|di|que)|dur[aeo]\w*)\b|लंब|ज्यादा|より[長短]|[长長短][于於]|超过|超過/;

/** The part of the video a question is about: "What happens between 6 and 12 seconds?", "What is on screen at 0:08?" */
export function askedAbout(question: string, duration: number): { start: number; end: number } | null {
	const told = timesIn(plain(said(question)).replace(/['’]/g, " "));
	const parts = partsIn(told, duration)?.parts ?? [];
	const [start, end = Number.NaN] = (parts.length === 1 ? parts[0] : undefined) ?? (told.times.length === 1 && !A_LENGTH.test(told.text) ? [told.times[0], told.times[0]] : []);
	return start === undefined || start < 0 || start > duration || !(end >= start) ? null : { start: rounded(start), end: rounded(Math.min(end, duration)) };
}

/** What is left of the video when a part of it is taken. */
export const THE_REST = "(?:(?:all )?(?:the )?rest(?: of (?:it|the (?:video|clip)))?|everything else|the others|the other (?:parts?|seconds)|the remainder|the remaining (?:part|seconds|video)|(?:el|del) resto(?: del video)?|(?:todo )?lo demas|(?:tout )?le reste|du reste|(?:tutto )?(?:il|del) resto|(?:todo )?[od]o? resto)";

const NEW_ONE = "(?:titles?|texts?|headings?|headlines?)";
const AT = new RegExp(
	`(?:^|[^\\p{L}])(?:at|@|from|after|past|starting|en|a|al|desde|a partir del?|despues del?|au bout de|apres|des|dans|dopo|dal?|alle|ai|nel|aos?|em|no|depois d[eo]s?|a partir d[eo]s?|在|从|從|于|於) ?${THE}(?:第 ?)?#(\\d)(?! (?:long )?${NEW_ONE})|#(\\d) ?(?:पर|में|से|के बाद|の?(?:時点|ところ|位置)|に|から|で|以降|处|處|时|時|的时候|的時候|的地方|之后|之後|后|後|开始|開始)`,
	"u",
);
const FOR = new RegExp(`(?:for|lasting|during|durante|por|pendant|pour|per|显示|顯示|持续|持續|停留) ?(?:about |only )?${THE}#(\\d)|#(\\d) ?(?:long|${NEW_ONE}|के लिए|तक|間|钟|鐘)`, "u");
/** When a new title is to be seen, as far as the message says it: "at 8 seconds", "from 5 to 8 seconds", "at 0:05 for 3 seconds". */
export function whenIn(request: string): { start?: number; lasts?: number } {
	const { times, text } = timesIn(plain(said(request)).replace(/['’]/g, " "));
	const which = (pattern: RegExp) => pattern.exec(text)?.slice(1).find((index) => index !== undefined);
	const [lasts, start] = [which(FOR), which(AT)];
	if (lasts === undefined && times.length === 2 && BETWEEN.test(text) && times[1] > times[0]) return { start: rounded(times[0]), lasts: rounded(times[1] - times[0]) };
	return { ...(start !== undefined && start !== lasts ? { start: rounded(times[Number(start)]) } : {}), ...(lasts !== undefined ? { lasts: rounded(times[Number(lasts)]) } : {}) };
}

/**
 * Whole messages. `#p` is a stretch of time, `#0` a length. In any other word may lie another meaning: "Remove the logo
 * after 5 seconds", "Mute the last 4 seconds and leave the rest" and "Undo the cut of the last 3 seconds" cut the video
 * where the verb and the time alone were looked for (2026-12-30).
 */
const NO_OTHER = (forms: readonly string[]) => new RegExp(`^(?:${forms.join("|")})$`, "u");
const either = (...words: string[]) => `(?:${words.join("|")})`;
/** Asked nicely, before or behind it. */
const NICELY = /^(?:(?:please|now|then|and|also|ok|okay|so|can you|could you|por favor|per favore|s il (?:te|vous) plait|कृपया) )+|(?: (?:please|now|for me|por favor|per favore|s il (?:te|vous) plait|कृपया))+$/g;

const ART = "(?:(?:the|el|los|las|la|il|i|gli|le|les|l|o|os|as) )?";
const VIDEO = either(
	"(?:(?:the|this|my|our) )?(?:(?:whole|entire|full) )?(?:video|reel|movie|film|timeline|(?<=whole |entire |full )(?:thing|project|short))",
	"(?:(?:el|este|mi|il|questo|o|este|meu|la|cette|ma|toute la|todo el|tutto il|todo o) )?video(?: (?:entero|completo|intero|inteiro|entiere?))?",
);
const OF_IT = `(?: (?:of|from|in|on|off|de|del|du|da|do|dal|dans|en|no|sur) ${VIDEO})?`;
const OUT = "(?: (?:out|off|away))?";
const CUT = either("delete|cut|remove|trim|erase|chop|drop|get rid of|take(?= (?:out|off|away) )", "borra|elimina|quita|corta|recorta", "supprime[zr]?|coupe[zr]?|enleve[zr]?|retire[zr]?", "taglia|togli|rimuovi|cancella", "apague|remova|corte|exclua|tire");
const SHORTEN = either("delete|cut|remove|trim|chop|shorten|reduce|limit|bring|crop", "recorta|acorta|reduce", "raccourcis(?:sez)?|reduis(?:ez)?", "accorcia|riduci", "encurte|reduza");
const ALL = "(?:everything|anything|it all|all of it|todo|tout|tutto|tudo)";
/** "Everything that comes", "the part": what is said beside the time. */
const WHAT = either(
	`${ALL}(?: (?:that|which|lo que|ce qui|quello che|cio che|o que|que))?(?: (?:is|s|comes?|goes|plays?|hay|esta|viene|va|est|vient|fica|vem|c e))?`,
	"what (?:is|s|comes)|lo que (?:hay|esta|viene)|ce qui (?:est|vient)|quello che (?:c e|viene)|o que (?:vem|fica)",
	`${ART}(?:rest|part|bit|section|stretch|portion|segment|footage|resto|parte|tramo|trozo|partie|passage|reste|pezzo|trecho)`,
	VIDEO,
);
/** "Keep only the part between 4 and 8 seconds". */
const THE_PART = `${ART}(?:(?:part|bit|section|stretch|portion|segment|footage|parte|tramo|trozo|partie|passage|pezzo|trecho) )?`;
const ONLY = "(?:only|just|solo|solamente|seulement|uniquement|soltanto|somente|apenas|so)";
const KEEP_IT = "(?:keep|conserva|guarda|manten|garde[zr]?|conserve[zr]?|tieni|mantieni|mantenha)";
const BUT = "(?:except(?: for)?|but|apart from|aside from|other than|excluding|outside(?: of)?|excepto|salvo|menos|fuera de|sauf|excepte|hormis|en dehors de|tranne|eccetto|meno|fuori da|exceto|fora de)";
/** Not "in 5 seconds", "en 5 segundos", "coupe la vidéo à 5 secondes": that may be where it is to be cut. */
const DOWN_TO = "(?: down)? (?:to|a|aux?|ai|alle|aos|as|para)";
const CUT_DOWN_TO = `(?:${SHORTEN}${OUT} ${either("everything", VIDEO)}${DOWN_TO}|(?:corta|corte|coupe[zr]?|taglia) ${VIDEO} para)`;

const HI_CUT = "(?:हटा|काट|मिटा|डिलीट|निकाल)\\S*(?: (?:कर|दो|दे|दें|दीजिए|देना|डालो))*";
const HI_ALL = "(?:सब|सब कुछ|सारा|पूरा वीडियो|सारा वीडियो|हिस्सा|भाग|वीडियो)";
const JA_CUT = "(?:全部|すべて|全て)?(?:(?:を|は)?(?:全部|すべて|全て)?)(?:(?:削除|カット|消去|トリミング)(?:して)?|消して|切って|切り取って|取り除いて|切り落として)(?:ください|下さい|ね|よ)?";
const ZH_CUT = "(?:删除|刪除|删掉|刪掉|剪掉|去掉|切掉|剪去|裁掉|删|刪|剪)(?:了|吧|一下)?";
const ZH_PART = "的?(?:部分|内容|內容|片段|画面|畫面|视频|視頻|所有内容|全部内容|一切|全部)?";
const ZH_VIDEO = "(?:(?:这个|這個|整个|整個)?(?:视频|視頻|影片)(?:的|里的?|裡的?)?)?";
const JA_VIDEO = "(?:(?:この)?(?:動画|ビデオ|映像)(?:全体)?(?:の|から|で)?)?";

/** The stretch goes. */
const GOES = NO_OTHER([
	`${CUT}${OUT} ${ART}#p${OUT}${OF_IT}`,
	`take ${ART}#p (?:out|off|away)${OF_IT}`,
	`${CUT}${OUT} ${WHAT} #p${OUT}${OF_IT}`,
	`#p${OF_IT} ${CUT}${OUT}(?: ${WHAT})?`,
	`(?:वीडियो (?:का|के|की|से|में) )?#p(?: (?:का|के|की|वाला|वाले))?(?: ${HI_ALL})?(?: को)? ${HI_CUT}`,
	`${JA_VIDEO}#p(?:の?(?:部分|間|ところ|区間))?${JA_CUT}`,
	`(?:把|将|將)?${ZH_VIDEO}#p${ZH_PART}(?:都|全部|全)?${ZH_CUT}`,
	`${ZH_CUT}${ZH_VIDEO}#p${ZH_PART}`,
]);
/** "Cut after 5 seconds", "cut the video after 5 seconds" is a cut made there as well, "trim the video from 4 to 8" what is to stay. */
const TWO_WAYS = NO_OTHER([`${CUT}${OUT} #(?:after|before)`, `(?:cut|corta|coupe[zr]?|taglia|corte|trim|recorta) ${VIDEO} #\\w+`, `#\\w+ ${CUT}`]);
/** It stays, and the rest goes. */
const STAYS = NO_OTHER([
	`(?:${ONLY} )?${KEEP_IT}(?: ${ONLY})? ${THE_PART}#p${OF_IT}(?: ${ONLY})?(?: (?:and|y|e|et|ed)?(?: ?${CUT}${OUT})? ?${THE_REST})?`,
	`ne (?:garde[zr]?|laisse[zr]?)(?: plus)? que ${THE_PART}#p${OF_IT}`,
	`(?:leave|deja|laisse[zr]?|lascia|deixe) ${ONLY} ${THE_PART}#p${OF_IT}`,
	`${CUT}${OUT} ${either(ALL, "all", VIDEO)}${OUT} ${BUT} ${THE_PART}#p${OF_IT}`,
	`${CUT_DOWN_TO}(?: ${ONLY})? ${THE_PART}#p${OF_IT}`,
	`(?:सिर्फ |केवल |बस )?(?:वीडियो (?:का|के|की|से|में) )?#p(?: (?:ही|को))?(?: ही)? रख\\S*(?: (?:दो|दें))?(?: (?:और|बाकी|सब|को))* ?(?:${HI_CUT})?`,
	`#p (?:को )?(?:छोडकर|के अलावा|के सिवा\\S*)(?: बाकी)?(?: ${HI_ALL})?(?: को)? ${HI_CUT}`,
	`${JA_VIDEO}#p(?:の部分)?(?:だけ|のみ)(?:を|は)?残して(?:ください)?(?:(?:残り|あと|他|ほか)${JA_CUT})?`,
	`${JA_VIDEO}#pを残して(?:残り|あと|他|ほか)${JA_CUT}`,
	`${JA_VIDEO}#p(?:の部分)?以外(?:の部分)?${JA_CUT}`,
	`(?:只|仅|僅)(?:保留|留下?|要)${ZH_VIDEO}#p${ZH_PART}`,
	`(?:只|仅|僅)?保留${ZH_VIDEO}#p${ZH_PART}(?:其他|其余|其餘|剩下)的?(?:部分)?(?:都|全部|全)?${ZH_CUT}`,
	`除了?${ZH_VIDEO}#p${ZH_PART}(?:以外|之外|外)?(?:其他|其余|其餘|剩下)?的?(?:部分|内容)?(?:都|全部|全)?${ZH_CUT}`,
]);
/** "Trim the video to 10 seconds", "make the video 10 seconds long". */
const TO_LENGTH = NO_OTHER([
	`${CUT_DOWN_TO}(?: be)?(?: ${ONLY})? #0(?: (?:long|in length|in total|total|max|maximum|or less))?`,
	`(?:make|have|let|get|haz que|fais que|fai|faca|deja|rends|rendi|deixe) ${VIDEO} (?:be |last |dure |duri )?(?:${ONLY} )?#0(?: (?:long|in length|in total|total|max|or less))?`,
	`(?:पूरे )?वीडियो को #0 (?:का|तक|तक का|में) (?:कर|बना|काट|छोटा|ट्रिम)\\S*(?: (?:कर|दो|दे|दें|दीजिए))*`,
	"(?:この)?(?:動画|ビデオ)(?:全体)?を#0(?:に|まで)(?:短く|短縮|カット|トリミング|縮め|切っ|切り詰め)?(?:し|て)*(?:ください|下さい)?",
	"(?:把|将|將)?(?:这个|這個|整个|整個)?(?:视频|視頻|影片)(?:剪|缩短|縮短|裁剪|剪辑|剪短|截|控制|压缩)+(?:到|成|至|在)#0(?:以内|之内|内|长|長|左右)?(?:吧)?",
]);

/**
 * What the video is to be cut out of, the last stretch first: "Delete everything after 12 seconds", "keep only the part
 * between 4 and 8 seconds". Null when the message says anything else, or more than that.
 */
export function stretchesIn(request: string, duration: number): Array<{ start: number; end: number }> | null {
	const told = timesIn(plain(said(request)).replace(/['’]/g, " "));
	const bare = (text: string) => {
		const one = text.replace(/[^\p{L}\p{M}\p{N}#]+/gu, " ").trim();
		return (UNSPACED.test(one) ? one.replace(/ /g, "").replace(/^(?:请|請|帮我|幫我|麻烦)+/, "") : one).replace(NICELY, "").replace(NICELY, "");
	};
	const cut = (parts: ReadonlyArray<readonly [number, number]>) => {
		const there = parts.map(([start, end]) => ({ start: rounded(Math.max(0, start)), end: rounded(Math.min(end, duration)) })).filter(({ start, end }) => end - start > 0.01);
		return there.length && parts.every(([start]) => start >= 0) ? there : null;
	};
	if (!(duration > 0)) return null;
	const lastFirst = (parts: ReadonlyArray<readonly [number, number]>) => [...parts].sort(([a], [b]) => b - a);
	if (told.times.length === 1 && TO_LENGTH.test(bare(told.text))) return cut([[told.times[0], duration]]);
	const found = partsIn(told, duration);
	if (!found) return null;
	const { how, parts, text } = found;
	if (parts.some(([start, end], i) => end <= start || (i > 0 && start <= parts[i - 1][1]))) return null;
	// "Take 2 seconds off the end".
	const words = bare(/#0 off (?:the )?/.test(told.text) ? text.replace("#p", "#p off") : text);
	if (STAYS.test(words)) {
		const ends = [0, ...parts.flat(), duration];
		return parts[0][0] < duration ? cut(lastFirst(parts.concat([[0, 0]]).map((_, i): [number, number] => [ends[2 * i], ends[2 * i + 1]]).filter(([start, end]) => end > start))) : null;
	}
	return GOES.test(words) && !(/^(?:after|before|between|list)$/.test(how) && TWO_WAYS.test(words.replace("#p", `#${how}`))) ? cut(lastFirst(parts)) : null;
}
