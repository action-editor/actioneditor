/**
 * The times in a message, and the stretch of a video they name: "the first 3 and the last 5 seconds", "from 0:04 to
 * 0:08", "from 5 seconds before the end", in the languages of the app.
 *
 * Pure. stretch-of-time.ts cuts such a stretch out of the video, part-of-time.ts finds the part of it an edit is for.
 */

import { withDigits } from "./number-words";

const SECONDS = "seconds?|secs?|s|segundos?|secondes?|second[oi]|सेकंड|सेकेंड|秒";
const MINUTES = "minutes?|mins?|min|minutos?|minut[oi]|मिनट|分钟?|分鐘?";
const UNIT = `(?:${SECONDS}|${MINUTES})(?![\\p{L}\\p{N}](?<![\\u3040-\\u30ff\\u4e00-\\u9fff]))`;
/** "4 to 8". */
const UP_TO = "to|until|till|a|all?|aos?|aux?|hasta(?: el)?|jusqu a(?:ux?)?|fino a[il]?|ate(?: os?)?|से|から|到|至|-|–|~|〜";
const AND = "and|&|n|y|et|e|ed|और|と|和";
const TO = `${UP_TO}|${AND}|et la`;
export const FIRST_WORD = "(?:first|initial|opening|primer(?:[oa]s?)?|premier(?:e)?s?|prim[ieo]|primeir[oa]s?)";
export const LAST_WORD = "(?:last|final|closing|ultim[oa]s?|dernier(?:e)?s?|ultim[ie])";
export const FIRST_SIGN = "(?:最初[のを]?|冒頭[のを]?|始め[のを]?|はじめ[のを]?|頭[のを]?|(?<![之以])前|开头的?|開頭的?|片头的?|片頭的?|पहले|पहली|पहला|शुरू(?: के| में| की| से| को)?|शुरुआत(?: के| में| की| को)?|शुरुआती)";
export const LAST_SIGN = "(?:最後[のを]?|最后的?|最後的?|末尾[のを]?|終わり[のを]?|おわり[のを]?|ラスト|结尾的?|結尾的?|末尾的?|片尾的?|(?<![之以然])后|(?<![之以然のそ])後|आखिरी|आखिर(?: के| में| की| को)?|अंतिम|अंत(?: के| में| की| को)?)";
/** "Between 4 and 8 seconds", "the first 2 and the last 3 seconds": the first is of seconds too. */
const SAME_UNIT = new RegExp(`(\\d+(?:[.,]\\d+)?)(\\s*(?:${TO}|、|及|以及|plus)\\s*(?:(?:(?:between|from|entre|desde|de|tra|fra|da) )?(?:(?:the|los|las|les|gli|i|le|os|as|el|la|il|o) )?(?:(?:${FIRST_WORD}|${LAST_WORD}) )?|${FIRST_SIGN}|${LAST_SIGN})?\\s*\\d+(?:[.,]\\d+)?\\s*(${UNIT}))`, "gu");
/** "Les 2 premières secondes", and "seconds 4 to 8", "del segundo 4 al 7". */
const NUMBER_FIRST = new RegExp(`(\\d+(?:[.,]\\d+)?) (premier\\w*|dernier\\w*|primeir\\w*|primer\\w*|ultim\\w*|prim[ie]) (?=${UNIT})`, "gu");
const NUMBERS_FIRST = new RegExp(`(\\d+) (premier\\w*|dernier\\w*|primer\\w*|ultim\\w*|prim[ie]|primeir\\w*) (et|y|e|ed) ((?:\\w+ )?)(\\d+) (premier\\w*|dernier\\w*|primer\\w*|ultim\\w*|prim[ie]|primeir\\w*) (${UNIT})`, "gu");
const UNIT_FIRST = new RegExp(`(?:seconds?|segundos?|secondes?|second[oi]) (\\d+)( ?(?:${TO}) ?)(\\d+)(?! ?(?:${UNIT}|(?:times|x|veces|fois|volte|vezes)\\b|%))`, "gu");
const MINUTE_FIRST = new RegExp(`(?:minutes?|minutos?|minut[oi]) (\\d+)( ?(?:${TO}) ?)(\\d+)(?! ?(?:${UNIT}|(?:times|x|veces|fois|volte|vezes)\\b|[%:]))`, "gu");
/** "After minute 1:30". */
const BEFORE_A_CLOCK = /(?<![\p{L}])(?:minute|min|minuto|minuta|second|segundo|seconde|secondo) (?=\d+:\d{2}(?!\d))/gu;
/** "From the 4th to the 8th second", "第4秒到第8秒", "4秒目". */
const ORDINALS: ReadonlyArray<readonly [RegExp, string]> = [
	[new RegExp(`(\\d+)(?:st|nd|rd|th|[ºª°]|eme|er?|re|n?de|[oa]|वां|वाँ|वा|वें|वे|वीं|वी) (?=(?:(?:${TO}) (?:(?:the|el|la|le|il|o|au|ao|al) )?\\d+\\S* )?${UNIT})`, "gu"), "$1 "],
	[/第 ?(\d+)(?= ?(?:秒|(?:到|至|和) ?第? ?\d+ ?秒))/gu, "$1"],
	[/(\d+ ?秒)目/gu, "$1"],
];
/** Not "9:16". */
const TIME = new RegExp(`(?<!\\d)(?!(?:9:(?:16|18|19|20|21)|1[06]:(?:09|1[06]))(?!\\d))(\\d+):(\\d{2})(?!\\d)|(\\d+(?:[.,]\\d+)?)\\s*(?:(${MINUTES})|(?:${SECONDS}))(?![a-z0-9])|(?:second|segundo|seconde|secondo|सेकंड)\\s*(\\d+)(?!\\d)|(?:minute|minuto|मिनट)\\s*(\\d+)(?![\\d:])`, "gu");
/** "Blur the beginning of the video for 2 seconds": the first two. */
const ITS_ENDS: ReadonlyArray<readonly [string, string, string]> = [
	["(?:the )?(?:very )?(?:beginning|start|opening)", "first", "(?:for|during|by)"], ["(?:the )?(?:very )?(?:end|ending)", "last", "(?:for|during|by)"],
	["(?:el )?(?:principio|inicio|comienzo)", "primeros", "(?:durante|por)"], ["(?:el )?final", "ultimos", "(?:durante|por)"],
	["(?:le )?debut", "premieres", "pendant"], ["(?:la )?fin", "dernieres", "pendant"],
	["(?:l )?inizio", "primi", "per"], ["(?:la )?fine", "ultimi", "per"],
	["(?:o )?(?:inicio|comeco)", "primeiros", "(?:por|durante)"], ["(?:o )?(?:fim|final)", "ultimos", "(?:por|durante)"],
];
const FOR_SO_LONG = ITS_ENDS.map(([end, named, long]): readonly [RegExp, string] => [new RegExp(`(?<![\\p{L}])${end}((?: (?:of|del?|della|dell|du|da|do|des) (?:\\p{L}+ ?){1,4}?)?) ${long} (?:about |only )?#0`, "u"), `${named} #0$1`]);
/** "把视频开头模糊2秒", "从5秒开始静音3秒". */
const FOR_SO_LONG_UNSPACED: ReadonlyArray<readonly [RegExp, string]> = [[/(?:开头|開頭|片头|片頭)([^\s#，。、的前后後之]{1,4})#0/u, "前#0$1"], [/(?:结尾|結尾|片尾|末尾)([^\s#，。、的前后後之]{1,4})#0/u, "最后#0$1"]];
const THEN_SO_LONG = /[从從在]?#0(?:开始|開始|起|处|處)([^\s#，。、的]{1,4})#1/u;

export const THE = "(?:(?:the|el|los|las|la|il|i|gli|le|les|l|o|os|as) )?";
/** "From 12 seconds to the end", "from the start to 5 seconds". */
const TO_THE_END = "(?:to|until|till|up to|through to|al?|hasta(?: el)?|jusqu a|a|fino alla|alla|ate o|ao) (?:the |la )?(?:very )?(?:end|final|fin|fine|fim)(?![\\p{L}])";
const FROM_THE_START = "(?:from )?(?:the )?(?:very )?(?:start|beginning)(?: up)? (?:to|until|till)|(?:desde el )(?:principio|inicio|comienzo) (?:hasta|a)(?: los)?|du debut (?:a|jusqu a)|dall inizio (?:a|ai|fino a)|do (?:inicio|comeco) (?:a|ate)(?: os)?";
const toTheEnd = `(?:after|(?:starting|beginning) (?:at|from)|from|del?|a partir del?|desde|a partir de|des|dal?|d[eo]s?) ${THE}#0(?: (?:mark|point|on|onwards?))? ${TO_THE_END}|#0 ?(?:से|から) ?(?:अंत|आखिर|最後|終わり) ?(?:तक|まで)|[从從]?#0(?:开始|開始)?(?:到|至|直到)(?:最后|最後|结尾|結尾|结束|結束|末尾)`;
const fromTheStart = `(?:${FROM_THE_START}) ${THE}#0|(?:शुरू|शुरुआत) से #0 तक|(?:最初|始め|はじめ|冒頭)から#0(?:まで)|[从從](?:开头|開頭|头|頭|开始|開始)(?:到|至)#0`;
const after = `(?:after|past|(?<!the |these |those )following|(?:starting|beginning) (?:at|from)|from|since|despues del?|tras|luego de|a partir del?|desde|apres|au bout de|a partir de|des|dopo|oltre|a partire da[il]?|dal?|depois d[eo]s?|apos|a partir d[eo]s?) ${THE}#0(?: (?:on(?:wards?)?|en adelante|in poi|em diante)(?![\\p{L}]))?|(?:starting|from) #0 in(?![\\p{L}])|#0 ?(?:के बाद|से (?:आगे|(?!पहले|ज्यादा|कम|अधिक|लंब|छोट|#))|以降|から後|より後|以后|以後|之后|之後|过后|過後|后面|後面|onwards?|on(?= |$)|en adelante|后|後|から|(?:开始|開始|起)(?:往后|往後)?)|[从從]#0`;
const before = `(?:before|until|till|up to|antes del?|hasta|avant|jusqu a(?:ux?)?|prima di|prima del?|prima dei|fino a[il]?|antes d[eo]s?|ate) ${THE}#0|#0 ?(?:से पहले|तक|以前|より前|まで|之前|前面|前)`;
/** "Mute 3 and 5 seconds" names no stretch: "and" has to be between two ends. */
const between = `(?:between|entre|tra|fra) ${THE}#0 ?(?:${TO}) ?${THE}#1|(?:(?:(?<![\\p{L}\\p{M}])(?:from|desde|del?|du|dal?|das?)|[从從在]) ?${THE})?#0 ?(?:${UP_TO}|et la) ?${THE}#1(?:まで)?|#0 ?(?:और|と|和|跟) ?#1 ?(?:के बीच|の?間|之?[间間])`;
const first = `${FIRST_WORD} #0|${FIRST_SIGN} ?#0|#0 (?:(?:right )?(?:at|from|in|of|off|on) (?:the )?(?:very )?(?:start|beginning|front|opening)|(?:del|al|desde el|en el) (?:principio|inicio|comienzo)|(?:du|au|des le) debut|(?:dell|all|dal) ?inizio|(?:do|no|desde o) (?:inicio|comeco))(?![\\p{L}])`;
const last = `${LAST_WORD} #0|${LAST_SIGN} ?#0|#0 (?:(?:right )?(?:at|from|in|of|off|on) (?:the )?(?:very )?(?:end|ending|close|finish)|(?:del|al|desde el|en el) final|(?:de|a) la fin|(?:della|alla|dalla) fine|(?:do|no) (?:fim|final))(?![\\p{L}])`;
const middle = `(?:middle|central|central[ei]?s|centra(?:ux|les?)|del medio|du milieu|di mezzo|do meio) #0|(?:真ん中の?|中央の?|中间的?|中間的?|बीच के) ?#0|#0 (?:in the middle|(?:del|en el) medio|du milieu|(?:di|nel) mezzo|(?:do|no) meio)(?![\\p{L}])`;
/** "After the first 5 seconds", "from the first 5 seconds on", "once the first 5 seconds are over": what those are not. */
const afterFirst = [
	`(?:once|when|as soon as|after) ${THE}${FIRST_WORD} #0 (?:are|is|have|has) (?:over|up|done|gone|passed|finished|through)`,
	`(?:from|dai|dalle) ${THE}${FIRST_WORD} #0 (?:on(?:wards?)?|and (?:on|after)|forwards?|in (?:poi|avanti))(?![\\p{L}])`,
	`(?:after|past|beyond|following|since|despues del?|tras|luego de|pasad[oa]s|a partir del?|apres|passee?s?|au dela des?|a partir des?|dopo|oltre|passat[ie]|a partire da[il]?|depois d[eo]s?|apos|passad[oa]s|a partir d[eo]s?) ${THE}${FIRST_WORD} #0(?: (?:en adelante|in poi|em diante|on(?:wards?)?)(?![\\p{L}]))?`,
	`${FIRST_SIGN} ?#0 ?(?:के (?:बाद|आगे)|が(?:過ぎ|終わ|経)\\S*?(?:たら|てから|(?:た|る)(?:後|あと))|(?:の|より|から)?(?:後|以降|あと)(?=[はからにでも、を]|$)|过后|過後|[过過]了?(?:之[后後]|以[后後])?|(?:结束|結束)?(?:之后|之後|以后|以後|后|後))`,
].join("|");
const beforeLast = `(?:before|until|till|up to|antes del?|hasta|avant|jusqu aux?|prima d\\S+|fino a\\S*|antes d[eo]s?|ate) ${THE}${LAST_WORD} #0|${LAST_SIGN} ?#0 ?(?:से पहले|तक|(?:の|より)?前|まで|之前|以前)`;
/** "From 5 seconds before the end", "until 5 seconds before the end". */
const SO_NEAR_THE_END = "#0 (?:(?:before|from|short of) (?:the )?(?:very )?end(?:ing)?|antes del final|avant la fin|prima della fine|antes do (?:fim|final))(?![\\p{L}])";
const THE_END_SIGN = "(?:最後|終わり|終わる|おわり|終了|ラスト)(?:の|から)?";
const upToNearTheEnd = `(?:(?:up )?(?:to|until|till)|hasta|jusqu a(?:ux)?|fino a[il]?|ate) ${THE}${SO_NEAR_THE_END}|(?:अंत|आखिर) (?:से|के) #0 पहले तक|${THE_END_SIGN}#0前まで|(?:到|至)(?:最后|最後|结尾|結尾|结束|結束)前#0`;
const nearTheEnd = `(?:(?:from|starting|beginning(?: at| from)?|desde|a partir del?|a partir des?|da[il]?|a partire da[il]?|a partir d[eo]s?) )?${THE}${SO_NEAR_THE_END}(?: on(?:wards?)?(?![\\p{L}]))?|(?:अंत|आखिर) (?:से|के) #0 पहले(?: से)?|${THE_END_SIGN}#0前から|[从從]?(?:最后|最後|结尾|結尾|结束|結束)前#0(?:开始|開始|起)?`;
/** "From second 5 for 3 seconds", "3 seconds starting at 0:05". */
const FOR = "(?:for|lasting|during|durante|por|pendant|per)(?: (?:about|around|the next|another|only|just|unos|environ|circa|cerca de))?";
const STARTING = "(?:from|after|(?:starting|beginning)(?: at| from)?|desde|a partir del?|empezando (?:en|por|a)|a partir des?|a partire da[il]?|a partir d[eo]s?|comecando (?:em|n[oa]s?|a[os]*))";
const fromSoLong = `(?:${STARTING}|at|en|a|al|da[il]?|dal|em|n[oa]s?|aos?) ${THE}#0(?: (?:mark|point|on))?,? (?:and )?${FOR} #1|#0 ?(?:से|के बाद|से शुरू (?:करके|होकर)) #1 (?:तक )?के लिए|#0(?:の(?:ところ|時点|位置))?から#1間|[从從]?#0(?:开始|開始|起|处|處)(?:的|后的?|後的?)?#1`;
const soLongFrom = `(?:${FOR} )?#0,? ${STARTING} ${THE}#1(?: (?:mark|point|on))?`;
/** "The first and last 2 seconds", "the first 3 and the last 5 seconds". */
const JOIN = "(?:,|and|&|\\+|n|plus|as well as|y|et|e|ed|और|と|、|和|跟|及|以及|,? ?and)";
const IN = "(?:(?:in|on|during|for|en|durante|dans|pendant|nei|negli|em|nos|des|del?|dei|degli|dos|das) )?";
const bothEnds = `${FIRST_WORD} ${JOIN} ${THE}${LAST_WORD} #0|${FIRST_SIGN} ?${JOIN} ?${LAST_SIGN} ?#0`;
const firstAndLast = `${FIRST_WORD} #0 ?${JOIN} ${IN}${THE}${LAST_WORD} #1|${FIRST_SIGN} ?#0 ?${JOIN} ?${LAST_SIGN} ?#1`;
const lastAndFirst = `${LAST_WORD} #0 ?${JOIN} ${IN}${THE}${FIRST_WORD} #1|${LAST_SIGN} ?#0 ?${JOIN} ?${FIRST_SIGN} ?#1`;

export type Way = "between" | "last" | "first" | "after" | "before" | "middle" | "ends" | "list";
export type Parts = Array<[number, number]>;
type Where = (long: number, one: number, two: number) => Parts;
/** The first one that a message has the words of is what it says. */
const WAYS: ReadonlyArray<readonly [Way, number, RegExp, Where]> = (
	[
		["ends", 2, firstAndLast, (long, one, two) => [[0, one], [long - two, long]]],
		["ends", 2, lastAndFirst, (long, one, two) => [[0, two], [long - one, long]]],
		["between", 2, fromSoLong, (_, one, two) => [[one, one + two]]],
		["between", 2, between, (_, one, two) => [[one, two]]],
		["between", 2, soLongFrom, (_, one, two) => [[two, two + one]]],
		["before", 1, upToNearTheEnd, (long, one) => [[0, long - one]]],
		["after", 1, nearTheEnd, (long, one) => [[long - one, long]]],
		["between", 1, toTheEnd, (long, one) => [[one, long]]],
		["between", 1, fromTheStart, (_, one) => [[0, one]]],
		["ends", 1, bothEnds, (long, one) => [[0, one], [long - one, long]]],
		["after", 1, afterFirst, (long, one) => [[one, long]]],
		["before", 1, beforeLast, (long, one) => [[0, long - one]]],
		["last", 1, last, (long, one) => [[long - one, long]]],
		["first", 1, first, (_, one) => [[0, one]]],
		["middle", 1, middle, (long, one) => [[(long - one) / 2, (long + one) / 2]]],
		["after", 1, after, (long, one) => [[one, long]]],
		["before", 1, before, (_, one) => [[0, one]]],
	] as ReadonlyArray<readonly [Way, number, string, Where]>
).map(([how, times, words, where]) => [how, times, new RegExp(words, "u"), where]);
export const BETWEEN = new RegExp(between, "u");
/** "The first 2 to 3 seconds", "the last 3 or 4 seconds": nobody knows how many. */
const SO_MANY_OR_SO = new RegExp(`(?:${FIRST_WORD} |${LAST_WORD} |${FIRST_SIGN} ?|${LAST_SIGN} ?)#0 ?(?:${TO}|or|ou|o|या|または|か|或者?)? ?#1`, "u");

export const rounded = (value: number) => Math.round(value * 1000) / 1000;
export const UNSPACED = /[\u3040-\u30ff\u4e00-\u9fff]/;

export interface TimesSaid {
	/** In seconds. */
	times: number[];
	/** The words with "#0" and "#1" in their place. */
	text: string;
}

/** The times of a message, in letters as `plain` gives them. */
export function timesIn(words: string): TimesSaid {
	const times: number[] = [];
	let told = [...ORDINALS].reduce((said, [ordinal, number]) => said.replace(ordinal, number), withDigits(words.replace(BEFORE_A_CLOCK, ""))).replace(NUMBERS_FIRST, "$2 $1 $7 $3 $4$6 $5 $7").replace(NUMBER_FIRST, "$2 $1 ").replace(UNIT_FIRST, "$1 s$2$3 s").replace(MINUTE_FIRST, "$1 min$2$3 min");
	// "2-4 and 8-10 seconds": from the last one back.
	for (let i = 0; i < 4; i++) told = told.replace(SAME_UNIT, "$1 $3$2");
	const text = told.replace(TIME, (_, m, s, number, minutes, ordinal, minute) => {
		const value = m !== undefined ? Number(m) * 60 + Number(s) : ordinal !== undefined ? Number(ordinal) : minute !== undefined ? Number(minute) * 60 : Number(String(number).replace(",", ".")) * (minutes ? 60 : 1);
		return `#${times.push(value) - 1}`;
	});
	if (times.length === 2) return { times, text: text.replace(THEN_SO_LONG, "从#0开始#1$1") };
	return { times, text: times.length === 1 ? [...FOR_SO_LONG, ...FOR_SO_LONG_UNSPACED].reduce((said, [so, named]) => said.replace(so, named), text) : text };
}

const IN_A_LIST = WAYS.map(([how, count, words, where]) => [how, count, new RegExp(words.source.replace(/#[01]/g, "#(\\d)"), "u"), where] as const);
const ONLY_JOINS = new RegExp(`^ ?${JOIN}?(?: (?:also|then|tambien|aussi|anche|tambem))? ?${IN}${THE}(?:part )?$`, "u");

/** "From 2 to 4 and from 8 to 10 seconds", "the first 2 seconds and 5 to 7 seconds". */
function listIn({ times, text }: TimesSaid, duration: number): { how: Way; parts: Parts; text: string } | null {
	const parts: Parts = [];
	let [before, left] = ["", text];
	while (/#\d/.test(left)) {
		const found = IN_A_LIST.flatMap(([, count, words, where]) => {
			const one = words.exec(left);
			const said = one?.slice(1).filter((index) => index !== undefined).map((index) => times[Number(index)]) ?? [];
			return one && said.length === count ? [{ at: one.index, long: one[0].length, parts: where(duration, said[0], said[1] ?? 0) }] : [];
		});
		// The one that begins first, and of two the one that is looked for first.
		const next = found.sort((a, b) => a.at - b.at)[0];
		if (!next) return null;
		const between = left.slice(0, next.at);
		if (!parts.length) before = between;
		else if (!ONLY_JOINS.test(between)) return null;
		parts.push(...next.parts);
		left = left.slice(next.at + next.long);
	}
	const inTurn = parts.sort(([a], [b]) => a - b);
	return parts.length > 1 && inTurn.every(([start], i) => i === 0 || start >= inTurn[i - 1][1]) ? { how: "list", parts: inTurn, text: `${before} #p ${left}` } : null;
}

/** "Between 4 and 8", "the last 3 seconds", "after 12", as from where to where; `text` with "#p" for these words. */
export function partsIn(told: TimesSaid, duration: number): { how: Way; parts: Parts; text: string } | null {
	const { times, text } = told;
	if (!times.length || times.length > 9 || !(duration > 0) || SO_MANY_OR_SO.test(text)) return null;
	const way = WAYS.find(([, count, words]) => count === times.length && words.test(text));
	return way ? { how: way[0], parts: way[3](duration, times[0], times[1] ?? 0), text: text.replace(way[2], " #p ") } : times.length > 1 ? listIn(told, duration) : null;
}
