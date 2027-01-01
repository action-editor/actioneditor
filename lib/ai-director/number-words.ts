/**
 * Numbers written as words before a unit of time, as digits: "the first five seconds", "half a minute", "最初の五秒".
 * Everything that looks for a time in a message looks for digits, and "Delete the last three seconds" had none.
 *
 * Pure, for words as `plain` gives them.
 */

const NUMBERS: Readonly<Record<string, number>> = Object.fromEntries(
	(
		[
			[1, "one un uno una une um uma एक"],
			[2, "two dos deux due dois duas दो"],
			[3, "three tres trois tre तीन"],
			[4, "four cuatro quatre quattro quatro चार"],
			[5, "five cinco cinq cinque पाच पांच पाँच"],
			[6, "six seis sei छह छः छ"],
			[7, "seven siete sept sette sete सात"],
			[8, "eight ocho huit otto oito आठ"],
			[9, "nine nueve neuf nove नौ"],
			[10, "ten diez dix dieci dez दस"],
			[11, "eleven once onze undici ग्यारह"],
			[12, "twelve doce douze dodici doze बारह"],
			[13, "thirteen trece treize tredici treze तेरह"],
			[14, "fourteen catorce quatorze quattordici catorze चौदह"],
			[15, "fifteen quince quinze quindici पंद्रह पन्द्रह"],
			[16, "sixteen dieciseis seize sedici dezesseis सोलह"],
			[17, "seventeen diecisiete dix-sept diciassette dezessete सत्रह"],
			[18, "eighteen dieciocho dix-huit diciotto dezoito अठारह"],
			[19, "nineteen diecinueve dix-neuf diciannove dezenove उन्नीस"],
			[20, "twenty veinte vingt venti vinte बीस"],
			[25, "twenty-five veinticinco venticinque पच्चीस"],
			[30, "thirty treinta trente trenta trinta तीस"],
			[40, "forty cuarenta quarante quaranta quarenta चालीस"],
			[45, "forty-five"],
			[50, "fifty cincuenta cinquante cinquanta cinquenta पचास"],
			[60, "sixty sesenta soixante sessanta sessenta साठ"],
		] as const
	).flatMap(([value, words]) => words.split(" ").map((word) => [word, value])),
);
const WORD = Object.keys(NUMBERS)
	.sort((a, b) => b.length - a.length)
	.join("|");
const TIME = "(?:seconds?|secs?|segundos?|secondes?|second[oi]|minutes?|mins?|minutos?|minut[oi])(?![a-z])|सेकंड|सेकेंड|मिनट";
/** "The first two and the last three seconds": the first is of seconds too. */
const AND_ANOTHER = `(?: (?:and|or|to|y|o|a|et|ou|e|और|या|से)(?: [\\p{L}\\p{M}]+){0,2} (?:${WORD}|\\d+))?`;
/** Not "the second one": that is a clip. */
const BEFORE_A_TIME = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}-])(?<!second |segundo |seconde |secondo )(${WORD})(?=(?: and a half)?${AND_ANOTHER}(?: (?:premier|dernier|primer|ultim|prim|primeir)[a-z]*)?[ -](?:${TIME}))`, "gu");
const HALF_A = [
	[/\bhalf a minute\b|\bmedio minuto\b|\bune demi[ -]minute\b|\bmezzo minuto\b|\bmeio minuto\b|आधा मिनट|आधे मिनट/gu, "30 seconds"],
	[/\bhalf (?:an? )?(?:second|sec)\b|\bmedio segundo\b|\b(?:une )?demi[ -]seconde\b|\bmezzo secondo\b|\bmeio segundo\b|आधा सेकंड|आधे सेकंड/gu, "0.5 seconds"],
	[/(\d+) and a half(?=[ -](?:seconds?|secs?|minutes?|mins?)\b)/g, "$1.5"],
	[/डेढ(?= (?:सेकंड|सेकेंड|मिनट))/gu, "1.5"],
	[/ढाई(?= (?:सेकंड|सेकेंड|मिनट))/gu, "2.5"],
	[/साढे (\d+)(?= (?:सेकंड|सेकेंड|मिनट))/gu, "$1.5"],
	[/(\d+)(秒|分)(?:钟|鐘)?半/gu, "$1.5$2"],
	[/半秒/gu, "0.5秒"],
] as const;
/** "The last second and a half", "2 segundos y medio". */
const AND_A_HALF = /\b(?:(\d+) |an? |one |une? |um )?(seconds?|secs?|minutes?|mins?|segundos?|secondes?|second[oi]|minutos?|minut[oi]) (?:and a half|y medi[oa]|et demie?|e mezzo|e mei[oa])\b/g;
/** "After 1 minute 30 seconds", "1m30s", "1分30秒", "après 1 minute 30": one time, not two. */
const MINUTE = "(?:minutes?|mins?|minutos?|minut[oi]|mn|m)|मिनट|分(?:钟|鐘)?";
const AND_SECONDS = new RegExp(`(?<![a-z\\d.,:])(\\d+) ?(?:${MINUTE}) ?(?:(?:and|y|et|e|और) )?(\\d+(?:[.,]\\d+)?) ?(seconds?|secs?|s|segundos?|secondes?|second[oi]|सेकंड|सेकेंड|秒)(?![a-z])`, "gu");
const AND_SO_MANY = new RegExp(`(?<![a-z\\d.,:])(\\d+) ?(?:${MINUTE}) ?([0-5]?\\d)(?![\\d:.,%])(?! ?(?:times|x|veces|fois|volte|vezes|${MINUTE}|clips?|titles?)(?![a-z]))`, "gu");
/** "The fifth second", "dal quinto secondo": which second it is. "The first" is one second long instead. */
const NTHS: Readonly<Record<string, number>> = Object.fromEntries(
	(
		[
			[2, "second segundo deuxieme seconde secondo दूसरा दूसरे"],
			[3, "third tercer tercero troisieme terzo terceiro तीसरा तीसरे"],
			[4, "fourth cuarto quatrieme quarto चौथा चौथे"],
			[5, "fifth quinto cinquieme"],
			[6, "sixth sexto sixieme sesto छठा छठे"],
			[7, "seventh septimo septieme settimo setimo"],
			[8, "eighth octavo huitieme ottavo oitavo"],
			[9, "ninth noveno neuvieme nono"],
			[10, "tenth decimo dixieme"],
			[11, "eleventh undecimo onzieme undicesimo"],
			[12, "twelfth duodecimo douzieme dodicesimo"],
			[13, "thirteenth decimotercer treizieme tredicesimo"],
			[14, "fourteenth decimocuarto quatorzieme quattordicesimo"],
			[15, "fifteenth decimoquinto quinzieme quindicesimo"],
			[16, "sixteenth decimosexto seizieme sedicesimo"],
			[17, "seventeenth decimoseptimo dix-septieme diciassettesimo"],
			[18, "eighteenth decimoctavo dix-huitieme diciottesimo"],
			[19, "nineteenth decimonoveno dix-neuvieme diciannovesimo"],
			[20, "twentieth vigesimo vingtieme ventesimo"],
			[30, "thirtieth trigesimo trentieme trentesimo"],
		] as const
	)
		.flatMap(([value, words]) => words.split(" ").map((word): [string, number] => [word, value]))
		// पांचवें, सातवां.
		.concat(Object.entries(NUMBERS).flatMap(([word, value]) => (/^[\u0900-\u097f]/.test(word) ? ["वां", "वाँ", "वा", "वें", "वे", "वीं", "वी"].map((end): [string, number] => [word + end, value]) : []))),
);
const NTH = Object.keys(NTHS)
	.sort((a, b) => b.length - a.length)
	.join("|");
const ONE_TIME = "(?:second|sec|segundo|seconde|secondo|minute|minuto)(?![a-z])|सेकंड|सेकेंड|मिनट";
const TO = "to|until|till|through|a|all?|hasta(?: el)?|jusqu a|fino al?|ate|ao|से";
const TO_WHICH = `(?:${TO}|and|or|y|o|et|ou|e|और) (?:(?:the|el|la|le|il|o) )?(?:${NTH}|\\d+[\\p{L}\\p{M}]*)`;
const THE_FIRST = "first|primero?|premiere?|primo|primeiro|पहले";
/** "From the third to the sixth second". Not "the second clip", nor the second word of "the fourth second to the eighth second". */
const WHICH_ONE = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}-])(?<!(?:${NTH}|${THE_FIRST}|last|ultimo|\\d+[\\p{L}\\p{M}]*) )(${NTH})(?=(?: ${TO_WHICH})? (?:${ONE_TIME}))`, "gu");
/** "From the first to the fifth second": from where the video begins. */
const FROM_THE_FIRST = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}-])(?:${THE_FIRST})(?= (?:(?:${ONE_TIME}) )?(?:${TO}) (?:(?:the|el|la|le|il|o) )?\\d+[\\p{L}\\p{M}]* (?:${ONE_TIME}))`, "gu");
/** "From second five to second eight", "desde el segundo cinco". Not "the second one", "the second two clips". */
const BEHIND_ITS_UNIT = new RegExp(`(?<![\\p{L}\\p{M}])(second|segundo|seconde|secondo|minute|minuto) (${WORD})(?=[ ,.;!?]*(?:$|(?:${TO}|and|y|et|e|on|onwards?|en adelante|in poi|em diante)(?![\\p{L}])))`, "gu");
const A_THOUSANDTH = /(\d+(?:[.,]\d+)?) ?(?:ms|msecs?|milliseconds?|milisegundos?|millisecondes?|millisecondi|milissegundos?|मिलीसेकंड|ミリ秒|毫秒)(?![a-z])/g;

/** "The last second", "पहला मिनट", "第一秒": one of them. */
const ONE_OF_THEM = /\b(first|last|final|primer|ultimo|premiere|derniere|primo|primeiro) (second|segundo|seconde|secondo|minuto?|minute)\b(?= (?:of|in|from|de|del|du|di|da|do|a|black|darker|brighter|louder|quieter)\b|\W*$)/g;
const ONE_OF_THEM_HI = /(?<![\p{L}\p{M}])(पहला|पहले|पहली|आखिरी|अंतिम) (सेकंड|सेकेंड|मिनट)(?! से)/gu;
const FROM_THE_FIRST_ZH = /第[1一]个?(秒|分(?:钟|鐘))(?=到|至)/g;
const ONE_OF_THEM_ZH = /(?<![从從到至在])第[1一]个?(秒|分(?:钟|鐘))(?!到|至|开始|開始|起|处|處)/g;

const SIGNS = "一二三四五六七八九";
const signValue = (sign: string) => (/[两兩]/.test(sign) ? 2 : SIGNS.indexOf(sign) + 1);
/** 五, 十, 十五, 二十, 三十五. */
const IN_SIGNS = new RegExp(`(?<![${SIGNS}十百两兩])(?:([${SIGNS}])?(十)([${SIGNS}])?|([${SIGNS}两兩]))(?=(?:秒|分(?:钟|鐘|間)))`, "gu");

export function withDigits(words: string): string {
	const which = words
		.replace(WHICH_ONE, (word) => `${NTHS[word]}th`)
		.replace(FROM_THE_FIRST, "0th")
		.replace(FROM_THE_FIRST_ZH, "0$1")
		.replace(BEHIND_ITS_UNIT, (all, unit, word) => (unit === "second" && word === "one" ? all : `${unit} ${NUMBERS[word]}`))
		.replace(ONE_OF_THEM, "$1 1 $2")
		.replace(ONE_OF_THEM_HI, "$1 1 $2")
		.replace(ONE_OF_THEM_ZH, "前1$1");
	return HALF_A.reduce<string>(
		(text, [pattern, digits]) => text.replace(pattern, digits),
		which.replace(BEFORE_A_TIME, (word) => String(NUMBERS[word])).replace(IN_SIGNS, (_, tens, ten, ones, one) => String(ten ? (tens ? signValue(tens) : 1) * 10 + (ones ? signValue(ones) : 0) : signValue(one))),
	)
		.replace(AND_SECONDS, (_, minutes, seconds, unit) => `${Number(minutes) * 60 + Number(seconds.replace(",", "."))} ${unit}`)
		.replace(AND_SO_MANY, (_, minutes, seconds) => `${Number(minutes) * 60 + Number(seconds)} s`)
		.replace(AND_A_HALF, (_, count = "1", unit) => `${count}.5 ${unit}`)
		.replace(A_THOUSANDTH, (_, count) => `${Number(String(count).replace(",", ".")) / 1000} s`);
}
