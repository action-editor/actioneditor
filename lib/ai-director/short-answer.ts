/**
 * Short answers to what the Director asked: "4 to 8" behind "From which second to which second?", "the last one" behind
 * "I count only 3 clips". They order nothing by themselves, and of eleven such answers a model in the browser
 * understood five (Qwen3 4B, 2026-12-31). The order they complete is put together here, with what was missing in it.
 *
 * Pure. director-runtime.ts knows what was asked.
 */

import { partSaid, withoutItsPart } from "./a-cut";
import { clipsOn } from "./clips-on";
import { ordersIn } from "./orders";
import { partOf, saysSomeSeconds, timeIsUnclear, withoutItsTime } from "./part-of-time";
import { ordersAnEdit } from "./phrasing";
import { type Kind, markedPlace } from "./place-words";
import { soundWanted } from "./sound-words";
import { stretchesIn } from "./stretch-of-time";
import { UNSPACED } from "./times-said";
import { list, plain } from "./translate-request";

/** What was asked: from when until when in a video of that length, which of the `count` clips, or where it is to be silent. */
export type Question = { about: "seconds"; length: number } | { about: "sound" } | { about: "place"; count: number };

const at = (text: string) => markedPlace(plain(text).replace(/['’]/g, " "));
const HINDI = /[\u0900-\u097f]/;
/** One word for each way of writing: Latin letters, Hindi, Japanese, Chinese. */
type Script = "latin" | "hi" | "ja" | "zh";
const scriptOf = (text: string): Script => (HINDI.test(text) ? "hi" : /[\u3040-\u30ff]/.test(text) ? "ja" : UNSPACED.test(text) ? "zh" : "latin");
const MUTE: Record<Script, string> = { latin: "mute", hi: "म्यूट करो", ja: "ミュートして", zh: "静音" };
const MUTE_IT_ALL: Record<Script, string> = { latin: "mute the whole video", hi: "पूरा वीडियो म्यूट करो", ja: "動画全体をミュートして", zh: "把整个视频静音" };
const UNITS: Record<Script, string[]> = { latin: ["seconds", "segundos", "secondes", "secondi"], hi: ["सेकंड"], ja: ["秒"], zh: ["秒"] };
const NOUNS: Record<Kind, Record<Script, string>> = {
	clip: { latin: "clip", hi: "क्लिप", ja: "クリップ", zh: "片段" },
	video: { latin: "video", hi: "वीडियो", ja: "動画", zh: "视频" },
	picture: { latin: "picture", hi: "फोटो", ja: "写真", zh: "图片" },
	title: { latin: "title", hi: "शीर्षक", ja: "タイトル", zh: "标题" },
};

const AROUND = new RegExp(
	`^(?:(?:${[
		"please|ok|okay|yes|yeah|yep|sure|well|sorry|oh|i mean|i meant|make (?:it|that)|let s say|say|just|only|maybe",
		"si|vale|claro|perdon|digamos|solo|pues|oui|d accord|pardon|disons|seulement|alors|certo|scusa|diciamo|allora|sim|desculpe|digamos|entao|हाँ|हां|जी|ठीक है|はい|ええと|えっと|じゃあ|好的?|是的?|嗯|那就",
	].join("|")})[\\s,.、，]*)+(?=\\S)|[\\s,.、，]*(?:please|pls|thanks|thank you|por favor|gracias|s il (?:te|vous) plait|merci|per favore|grazie|obrigad[oa]|कृपया|धन्यवाद|でお願いします|お願いします|です|吧|谢谢)[\\s,.!。！]*$|[\\s,.!。！]+$`,
	"gu",
);
const bareAnswer = (answer: string): string => {
	let text = plain(answer.normalize("NFKC")).replace(/['’]/g, " ").replace(/\s+/g, " ").replace(/\b(to|until|till) end\b/, "$1 the end").trim();
	for (let before = ""; before !== text; ) [before, text] = [text, text.replace(AROUND, "").trim()];
	return text;
};
const together = (order: string, time: string): string => (scriptOf(time) === "latin" ? `${order} ${time}` : `${time}${scriptOf(time) === "hi" ? " " : ""}${order}`).trim();

/** Latin letters are those of five languages: the one that the order is in, by its words. */
const SPOKEN: ReadonlyArray<readonly [RegExp, string, string]> = [
	[/\b(?:silencie|apague|exclua|coloque|deixe|faca|desacelere|o|os|do|da|dos|das|ao|em|por \d+ segundos)\b/, "segundos", "do segundo #0 ao segundo #1"],
	[/\b(?:segundos?|silencia\w*|el|los|las|pon\w*|haz\w*|durante|quita\w*|borra\w*)\b/, "segundos", "del segundo #0 al segundo #1"],
	[/\b(?:secondes?|coupe\w*|le|les|du|des|pendant|mets|rends|supprime\w*)\b/, "secondes", "de la seconde #0 a la seconde #1"],
	[/\b(?:second[oi]|silenzia\w*|il|gli|lo|metti|rendi\w*|per|togli\w*|elimina\w*)\b/, "secondi", "dal secondo #0 al secondo #1"],
];
const spokenIn = (order: string) => SPOKEN.find(([words]) => words.test(plain(order).replace(/['’]/g, " "))) ?? [null, "seconds", "from #0 to #1 seconds"];

/** The answer as the readers know a time, or null: it says something else too, or none. */
function timeSaid(answer: string, order: string): string | null {
	const script = scriptOf(answer);
	const units = script === "latin" ? [...new Set([spokenIn(order)[1], ...UNITS.latin])] : UNITS[script];
	const forms = units.flatMap((unit) => {
		const space = script === "latin" || script === "hi" ? " " : "";
		return [`${answer}${space}${unit}`, answer.replace(/(?<![\d.:])\d+(?:\.\d+)?(?![\d.:])/g, `$&${space}${unit}`)];
	});
	// "The last one" is a clip.
	if (/ ones?$/.test(answer)) return null;
	const isATime = (text: string) => {
		const read = partOf(together(MUTE[script], text));
		return read !== null && !read.ofTheClip && read.rest === MUTE[script];
	};
	// With its unit first: "Silencia el video" and "entre 4 y 7" are read as clips 4 and 7 together.
	return [...forms, answer, ...(script === "latin" ? forms.map((form) => `from ${form}`) : [])].find(isATime) ?? null;
}

const NUMBER = /\d+(?:\.\d+)?/;
const SECOND = "(?:seconds?|secs?|s|segundos?|secondes?|second[oi]|सेकंड|秒)";
const lengthIn = (order: string): number => {
	const found = [...plain(order).matchAll(new RegExp(`(${NUMBER.source}) ?${SECOND}(?![a-z])`, "gu"))];
	return found.length === 1 ? Number(found[0][1]) : 0;
};
const AT_THE_START = /\b(?:first|start|beginning|opening|intro|primer[oa]s?|principio|inicio|comienzo|premier\w*|debut|prim[ie]|inizio|primeir[oa]s?|comeco)\b|शुरू|पहले|最初|冒頭|头|頭|前/u;
const AT_THE_END = /\b(?:last|end|ending|final|outro|ultim\w*|fin|dernier\w*|fine|fim)\b|आखिर|अंत|最後|終わり|最后|结尾|結尾|末尾/u;
/** Of the time asked for: "the first ones", "at the end", with no number. */
const NO_MORE_THAN_AN_END = new RegExp(`^(?:(?:the|at|in|on|from|very|ones|seconds?|el|la|los|las|al|del?|en|le|les|au|a|du|gli|i|il|all|alla|o|os|as|no|na|ao|segundos|secondes|secondi|के|में|से|सेकंड|に|の|で|秒|的) ?)*(?:${AT_THE_START.source}|${AT_THE_END.source}) ?(?:(?:ones|seconds?|segundos|secondes|secondi|के|में|से|सेकंड|に|の|で|秒|的) ?)*$`, "u");
const FROM = /^(?:(?:(?:from|at|starting (?:at|from)|start (?:at|from)|beginning at|since|after|desde|a partir d(?:el|e|o)|empieza en|en|depuis|des|a partire dal?|dal?|a|do|de|em) |从|從) ?)?(?:(?:the|el|la|il|o) )?(?:(?:second|segundo|seconde|secondo) |第)?/u;
const from = (script: Script, start: number, end: number, order: string): string =>
	({ latin: spokenIn(order)[2].replace("#0", String(start)).replace("#1", String(end)), hi: `${start} से ${end} सेकंड तक`, ja: `${start}秒から${end}秒まで`, zh: `从${start}到${end}秒` })[script];

/** A length, or an end, with the other half in the order: "3" behind "Mute the last few seconds", "from 4" behind "for 3 seconds". */
function withTheOrder(answer: string, order: string): string | null {
	const [script, long, told] = [scriptOf(answer.replace(/[\d\s.]/g, "") ? answer : order), lengthIn(order), plain(order)];
	if (NO_MORE_THAN_AN_END.test(answer)) return long ? timeSaid(AT_THE_START.test(answer) ? `first ${long} seconds` : `last ${long} seconds`, order) : null;
	const left = answer.replace(FROM, "").replace(new RegExp(` ?${SECOND}(?:から|开始|開始)?$|(?:から|开始|開始| से)$`, "u"), "").trim();
	if (!new RegExp(`^${NUMBER.source}$`).test(left)) return null;
	const said = Number(left);
	const [start, end] = [AT_THE_START.test(told), AT_THE_END.test(told)];
	if (!long && start !== end) return said > 0 ? timeSaid(`${start ? "first" : "last"} ${said} seconds`, order) : null;
	return long && !(said === long && new RegExp(`${SECOND}$`, "u").test(answer)) ? from(script, said, said + long, order) : null;
}

const ALL_OF_IT = new RegExp(
	`^(?:${[
		"(?:all|the whole|the entire|whole|entire|everything|the full)(?: (?:of )?(?:it|the (?:video|clip|thing)|video|clip|thing|way through))?|from (?:the )?(?:start|beginning) to (?:the )?(?:end|finish)",
		"todo(?: el (?:video|clip))?|entero|completo|el video (?:entero|completo)|tout(?:e la video)?|en entier|toute|la video entiere|tutto(?: il video)?|intero|tudo|(?:todo )?o video(?: todo| inteiro)?|inteiro",
		"(?:पूरा|पूरे|सारा|सब)(?: का सारा)?(?: (?:वीडियो|क्लिप))?|全部|全体|(?:動画|ビデオ)?(?:全部|全体)|最初から最後まで|(?:整个|整個|全)(?:视频|視頻|片段)?|从头到尾|從頭到尾",
	].join("|")})$`,
	"u",
);

/** "The last one", "2": in words that name a clip, or null. */
function placeSaid(answer: string, kind: Kind, order: string): string | null {
	const number = /^(?:(?:the )?(?:number|numero|nr|no|n|nummer) ?|#)?(\d{1,2})$/.exec(answer)?.[1];
	const script = scriptOf(number ? order : answer);
	const noun = NOUNS[kind][script];
	if (number) return { latin: `${noun} ${number}`, hi: `${noun} ${number}`, ja: `${number}番目の${noun}`, zh: `第${number}个${noun}` }[script];
	const words = answer.replace(/ (?:ones?|वाला|वाली|वाले)$|(?<=[个個番目]|最後|最初|最后)(?:の|的)?$/u, "");
	const named = script === "ja" ? [`${words}の${noun}`, `${words}${noun}`] : script === "zh" ? [`${words}${noun}`, `${words}的${noun}`] : [`${words} ${noun}`, `${noun} ${words}`];
	return [answer, ...named].find((text) => at(text)?.text === "#c") ?? null;
}

const DELETES = /\b(?:delete|remove|erase|cut|trim|drop|borra\w*|elimina\w*|corta\w*|quita\w*|supprime\w*|coupe\w*|enleve\w*|taglia\w*|togli\w*|rimuovi\w*|apague|corte|remova|exclua)\b|हटा|काट|मिटा|डिलीट|削除|カット|切|消|删|刪|剪|去掉/u;
const IT = list("it this that eso esto cela ca questo quello isso esse");
const askedOf = (order: string): boolean => clipsOn(order) !== null || timeIsUnclear(order, false) || saysSomeSeconds(order) || partOf(order) !== null || lengthIn(order) > 0 || withoutItsPart(order) !== "";
/** "Of the last clip" behind "Delete the second half": the order with it, or null. */
function ofWhatItIs(order: string, answer: string): string | null {
	const half = partSaid(order);
	const what = answer.replace(/^(?:of|from|in|on|del?|de la|du|des|d|di|dell?a?|do|da|en|dans|nell?a?) (?=\S)|(?: ?(?:का|के|की)|の|的)$/gu, "");
	const place = /^(?:(?:the|this|my|el|la|il|o) )?(?:(?:whole|entire|full) )?(?:video|वीडियो|動画|ビデオ|视频|視頻)$|^(?:पूरा|पूरे) वीडियो$|^(?:動画|ビデオ)全体$|^(?:整个|整個|全部)(?:视频|視頻)$/u.test(what) ? NOUNS.video[scriptOf(order)] : placeSaid(what, "clip", order);
	if (!half || !place) return null;
	const joins = { latin: spokenIn(order)[1] === "seconds" ? " of " : spokenIn(order)[1] === "secondi" ? " di " : " de ", hi: " का ", ja: "の", zh: "的" };
	const script = scriptOf(order);
	return plain(order).replace(/['’]/g, " ").replace(/\s+/g, " ").replace(half, script === "latin" ? `${half}${joins.latin}${place === "video" ? `${joins.latin === " of " ? "the " : ""}video` : place}` : `${place}${joins[script]}${half}`);
}

interface Turn {
	role: string;
	text: string;
}
/** A text of the app, in one of the languages it is shown in. */
type AppText = (key: string, values?: Record<string, string | number>) => string;
/** The question that something the Director said ends with, when it is one of its own. */
function questionIn(said: string, texts: readonly AppText[]): Question | null {
	const last = said.trim();
	const noNumbers = (words: string) => words.replace(/\d+(?:[.,]\d+)?/g, "#");
	if (texts.some((text) => noNumbers(last).endsWith(noNumbers(text("director.whichSeconds", { length: 1 }))))) return { about: "seconds", length: Number(last.match(/\d+(?:\.\d+)?/g)?.at(-1)) };
	if (texts.some((text) => last.endsWith(text("director.oneSound")))) return { about: "sound" };
	const counts = [...new Set(last.match(/\d+/g) ?? [])].map(Number);
	const count = counts.find((one) => texts.some((text) => Object.keys(NOUNS).some((kind) => last.endsWith(text("clipPlaces.missing", { kind, count: one })))));
	return count === undefined ? null : { about: "place", count };
}
/** Behind a question of what is to be done, that it need not be. */
const NO = /^(?:no|nope|nah|no no|none|nothing|nowhere|no thanks?(?: you)?|ninguno|nada|non|rien|aucun|niente|nessuno|nao|nenhum|नही|नहीं|कुछ नहीं|いいえ|いや|ううん|不|不是|不了|不要|不用)$/;
/** `completedBy`, for a message behind a question of the Director's own. */
export function orderAnswered(message: string, history: readonly Turn[], texts: readonly AppText[]): { order: string } | "again" | "nothing" | null {
	const turns = history.at(-1)?.role === "user" ? history.slice(0, -1) : history;
	const askedAt = (at: number) => (turns[at] && turns[at].role !== "user" ? questionIn(turns[at].text, texts) : null);
	const question = askedAt(turns.length - 1);
	if (!question) return null;
	if (NO.test(bareAnswer(message))) return "nothing";
	// An answer that left it open was asked once more: "the end" stands between it and its order.
	let at = turns.length - 2;
	while (at > 1 && turns[at].role === "user" && !ordersAnEdit(turns[at].text) && askedAt(at - 1)) at -= 2;
	const order = turns[at]?.role === "user" ? completedBy(message, turns[at].text, question) : null;
	return order === null ? null : order ? { order } : "again";
}

/**
 * The order that an answer completes: "Mute it for 3 seconds" and "4 to 7" are "mute it from 4 to 7 seconds". Null: it
 * is none, and is read like any other message. Empty: it leaves open what was asked, which is asked once more.
 */
export function completedBy(answer: string, before: string, question: Question): string | null {
	const said = bareAnswer(answer);
	if (!said || said.length > 60) return null;
	const told = ordersIn(before);
	const orders = told.length ? told : [before];
	const joined = (first: string, at: number) => [first, ...orders.slice(at + 1)].join(UNSPACED.test(first) ? "、" : ", ");
	if (question.about === "place") {
		const its = orders.findIndex((order) => Math.abs(at(order)?.place ?? 0) > question.count);
		const marked = its < 0 ? null : at(orders[its]);
		const place = marked && placeSaid(said, marked.kind, orders[its]);
		return marked && place ? joined(marked.text.replace("#c", place), its) : null;
	}
	const its = question.about === "sound" ? 0 : orders.findIndex(askedOf);
	if (its < 0) return null;
	const order = question.about === "sound" ? MUTE[scriptOf(orders[0])] : (clipsOn(orders[its])?.rest ?? ((!partOf(orders[its]) && withoutItsPart(orders[its])) || withoutItsTime(orders[its])));
	if (!order) return null;
	const time = withTheOrder(said, orders[its]) ?? timeSaid(said, orders[its]);
	if (time) {
		const whole = together(order, time);
		return partOf(whole) || stretchesIn(whole, 1000) ? joined(whole, its) : null;
	}
	// "Delete the second half": "of the last clip", "of the video".
	const ofIt = question.about === "seconds" ? ofWhatItIs(orders[its], said) : null;
	if (ofIt) return joined(ofIt, its);
	if (ALL_OF_IT.test(said)) {
		if (question.about === "sound") return joined(MUTE_IT_ALL[scriptOf(order)], its);
		// Nobody deletes all of the video with one word.
		if (DELETES.test(plain(order)) && soundWanted(order) === undefined) return null;
		return joined(at(order) ? order : together(order, from(scriptOf(order), 0, question.length, orders[its])), its);
	}
	const place = placeSaid(said, "clip", order);
	if (place) return joined(scriptOf(order) === "latin" ? `${order.split(" ").filter((word) => !IT.includes(word)).join(" ")} ${place}` : `${place}${scriptOf(order) === "zh" ? "" : scriptOf(order) === "hi" ? " को " : "を"}${order}`, its);
	// "Mute it from 4 to 7": the order once more, with numbers that are seconds here.
	if (ordersAnEdit(answer)) return partOf(answer) ? null : (UNITS[scriptOf(said)].map((unit) => said.replace(/(\d+(?:\.\d+)?)(?!.*\d)/, `$1 ${unit}`)).find((text) => partOf(text) !== null) ?? null);
	return new RegExp(`^(?:${NUMBER.source}(?: ?${SECOND})?|${NO_MORE_THAN_AN_END.source})$`, "u").test(said) ? "" : null;
}
