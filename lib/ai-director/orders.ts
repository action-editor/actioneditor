/**
 * The orders in one message about a signed-in person's open video: "Move the title to the bottom and make it yellow"
 * is two, and each is asked by itself (agent-loop.ts).
 *
 * Asked for all at once, a small model did the first and called the message done, or mixed them: for "Make the title
 * green and add a text that says Hello" the title read "Hello" afterwards (Qwen3 4B, 2026-12-30). A message whose
 * parts are not plain orders each is left whole: the model is asked what is left of it then, as before.
 *
 * Pure.
 */

import { asksForCaptions } from "./caption-words";
import { closesGapsAlone } from "./closing-up";
import { ordersAnEdit, politeOrder } from "./phrasing";
import { doneToTheRest, leavesTheRest, partOf, saysATime, saysTheRest } from "./part-of-time";
import { itsNoun, namedFirst, namesWhatGoes, readPlaces, saysOnly } from "./place-words";
import { editAlone } from "./plain-steps";
import { THE_REST } from "./stretch-of-time";
import { plain } from "./translate-request";

/** What stands between two orders. "Apague tudo depois do segundo clipe" was "delete everything" and a rest: "after" there, and no "then" (2026-12-31). */
const AND =
	"and then|and also|and|then|also|&|\\+|(?:y )?(?:luego|despu[eé]s)(?!\\s+(?:del?|que)(?!\\p{L}))|y tambi[eé]n|y|et puis|et ensuite|et aussi|(?:et )?apr[eè]s(?!\\s+(?:l[ae]?s?|d[eu]s?|une?|chaque|que|\\d+)(?!\\p{L}))|et|puis|ensuite|e poi|e anche|(?:e )?dopo(?!\\s+(?:l[aeo]?|il|gli|i|di|del\\p{L}*|che|un[ao]?|ogni|\\d+)(?!\\p{L}))|(?:e )?depois(?!\\s+(?:d[aeo]s?|que)(?!\\p{L}))|e tamb[eé]m|ed|poi|e|और फिर|और|फिर";
const BETWEEN = new RegExp(
	[
		`\\s*[,;.!]\\s+(?:(?:${AND})\\s+)?`,
		`\\s+(?:${AND})\\s+`,
		"\\s*[，；。、]\\s*(?:然后|然後|再|并且|並且|并|並|接着|接著|同时|同時|それから|そして|あと(?!は))?\\s*",
		"然后|然後|并且|並且|接着|接著|[并並](?=[把将將给給]|添加|放慢|加速|加快|[减減]速|倒放|[调調变變][暗亮黑]|模糊|旋[转轉]|[静靜]音)",
		// "タイトルを消して最後のクリップをミュートして": the first ends with its verb.
		"(?<=(?:(?<!残)して|消して|変えて|入れて|付けて|つけて|加えて|切って|動かして|移して|上げて|下げて|外して|隠して))(?=[^くほ欲下、。！\\s])",
	].join("|"),
	"giu",
);
const QUOTED = /["“„«「『][^"”“»」』]*["”“»」』]/g;
/** Words to write, without quotes round them: what follows may be a part of them ("a title that says Fix and flip"). */
const WORDS_FOLLOW = /\b(?:says?|saying|reads?|reading|called|diga|dice|dit|disant|dica|diz)\b|लिखा|写着|寫著/;
const OF_SOMETHING = /\b(?:it|them|the|this|that|these|those|all|every|each|both|my|our|an?|el|la|los|las|un|una|le|les|l|une|il|lo|gli|i|o|os|as|um|uma)\b|[\u0250-\uffff]/;

/** Puts something new on the timeline. What "it" is to be then belongs to it: "Add a title and make it red". Captions are written first: there is no other order for how they look. */
const ADDS = /^\W*(?:(?:please|now|then|and|also) )*(?:add|insert|put (?:in )?an?|create|write|draw|place an?|anade|agrega|pon un|escribe|inserta|ajoute|mets un|ecris|aggiungi|metti un|scrivi|adicione|coloque um|escreva)\b|जोड|लिख|追加|入れて|加えて|書いて|添加|加入|加上|插入|写|寫/;
const IT = /\b(?:it|its|them)\b|\b(?:haz|pon|mets|metti|rendi|coloque|deixe)-?l?[aoe]s?\b|उसे|इसे|それ|它/;

/** "First make the clips black and white and then add a title". */
const TO_BEGIN = /^\W*(?:first(?:ly| of all)?|to start|primero|en primer lugar|d['’ ]abord|premi[eè]rement|per prima cosa|prima|primeiro|सबसे पहले|पहले(?=\s*[,:])|まず|最初に|首先|先)(?!\s+(?:\d|few|clip|video|v[ií]deo|title|t[ií]t|text|shot|scen|photo|foto|half|part|second|minute|one\b))[\s,:、，]*/iu;
/** "Keep the first 5 seconds" before "and mute the rest". Alone it deletes all the others. */
const KEEPS = /\b(?:keep|leave|spare|deja\w*|manten\w*|conserv\w*|gard\w*|laiss\w*|lascia\w*|tieni|mantieni|deix\w*|mantenha)\b|रख|रहने|छोड|残|キープ|そのまま|保留|保持|留下/;

/** Quoted words are no orders. As long as before: the places are those of the message. */
const withoutQuotes = (text: string) => text.replace(QUOTED, (words) => "\uE000".repeat(words.length));

/** "Slow down the last one", behind "Speed up the first clip": the last clip. */
function withItsNoun(order: string, before: string): string {
	const { from, to, noun } = itsNoun(withoutQuotes(order), withoutQuotes(before)) ?? {};
	return noun ? `${order.slice(0, from)}${noun}${order.slice(to)}` : order;
}

const isOrder = (words: string) => ordersAnEdit(words) || closesGapsAlone(words);

/** Verbs that say how something is to be, or where it goes. "Mute the first clip and the last one" is one order. */
const TO_BE_SO = /^[¡\s]*(?:(?:please|now|then|por favor|per favore)[,\s]+)*(make|turn|put|move|place|paint|colou?r|haz|pon|mueve|deja|coloca|rends|mets|mettez|d[eé]place[zr]?|rendi|metti|sposta|fai|deixe|coloque|mova|ponha|(change|cambia|mude|troque))\s+/iu;
const INTO = /^(?:to|into|a|en|in|para|por|par|con)$/;
/**
 * "Make the first title red and the last one blue": the second has the verb of the first. Asked for at once, both
 * titles were blue (2026-12-30). "… and the first 5 seconds darker" is one too.
 */
function sameVerb(told: string, next: string): string {
	const [begins, verb, changes] = TO_BE_SO.exec(told) ?? [];
	if (!begins || !verb) return "";
	const saysHow = (part: string) => {
		const words = plain(part).replace(/['’]/g, " ").split(/[^\p{L}\p{M}\p{N}%:.-]+/u).filter(Boolean);
		const named = namedFirst(words);
		if (named === 0) {
			const how = partOf(part)?.rest;
			return !changes && how !== undefined && words.join(" ").endsWith(how) && !WORDS_FOLLOW.test(plain(told));
		}
		// "Change the title to Fix the first and the last mile".
		return words.length > named && (!changes || INTO.test(words[named]));
	};
	return saysHow(told.slice(begins.length)) && saysHow(next) ? `${verb[0].toUpperCase()}${verb.slice(1)} ` : "";
}

/** "Mute the first 3 seconds" of "Mute the first 3 seconds and leave the rest as it is": that is said already. */
function withoutTheRest(text: string): string {
	for (const { index, 0: between } of withoutQuotes(text).matchAll(BETWEEN)) if (index > 0 && leavesTheRest(text.slice(index + between.length))) return text.slice(0, index).trim();
	return text;
}

/** "Darker and slower", "गहरा और धीमा करो": two edits with one verb between them. One was made, and both were told as done (Qwen3 4B, 2026-12-31). */
function twoEdits(told: string, next: string): boolean {
	const [one, two] = [told, next].map((words) => editAlone(partOf(words)?.rest ?? doneToTheRest(words) ?? words)?.what);
	return Boolean(one && two && one !== two);
}

const JOINS = /^(?:on|in|at|to|of|for|from|and|en|a|de|del|sur|dans|du|des|su|sul|sulla|nel|nella|di|della|no|na|em|do|da|y|e|et)\b/;
const AN_OBJECT = /\b(?:clips?|clipes?|videos?|ones?|it|them|this|that|these|those|esto|ca|cela|questo|isso)$/;
/** "Siléncialo", "mets-le": it says already what it is for. */
const WITH_ITS_OBJECT = /[a-z](?:l[oaie]s?|-(?:l[aeo]s?|[oa]s?))\b/;
const THE_REST_ALONE = new RegExp(`^${THE_REST}$`);
/** What an order is for, where that stands at its end: "the last clip" of "mirror the last clip", "the first 3 seconds", "the rest". */
function objectOf(order: string): string {
	const text = order.replace(/[\s.!]+$/, "").replace(/,? (?:please|por favor|per favore|s['’ ]il (?:te|vous) pla[iî]t)$/i, "");
	const timed = saysATime(text);
	for (const { index } of text.matchAll(/(?<=\s)\S/g)) {
		const end = text.slice(index);
		if (timed) {
			const part = partOf(`mute ${end}`);
			if (part?.rest === "mute" || (part?.ofTheClip && saysOnly(part.rest.replace(/^mute\b/, ""), /(?!)/g))) return end;
		} else if (THE_REST_ALONE.test(plain(end))) return end;
		else if (!JOINS.test(plain(end)) && (readPlaces(end).named.length || AN_OBJECT.test(plain(end))) && saysOnly(end, /(?!)/g)) return end;
	}
	return "";
}

const AND_ALONE = /^\s*(?:and|&|y|e|et|ed)?\s*$/i;
/**
 * "Mute and mirror the last clip": what stands at the end is what the first is for too. Behind a deletion as well:
 * what is gone is not meant. And behind another edit, where no more than an "and" joins the two: in "…, then mute
 * and mirror the rest" the mute was for the clip before (2026-12-31). `joins` are the words before each order.
 */
function forTheSame(orders: string[], joins: readonly string[]): string[] {
	const bare = (order: string) => editAlone(order) !== null && !OF_SOMETHING.test(plain(order)) && !WITH_ITS_OBJECT.test(plain(order)) && !saysATime(order) && !readPlaces(order).named.length;
	const from = orders.findIndex((order, i) => bare(order) && (i === 0 || namesWhatGoes(orders[i - 1]) || (isOrder(order) && AND_ALONE.test(joins[i + 1] ?? ","))));
	const at = orders.findIndex((order, i) => i > from && !bare(order));
	const object = from < 0 || at < 0 ? "" : objectOf(orders[at]);
	if (!object) return orders;
	if (!saysATime(object) && !THE_REST_ALONE.test(plain(object))) return orders.map((order, i) => (i >= from && i < at ? `${order} ${object}` : order));
	// "The first 3 seconds" are longer once they are slower, and of the rest nothing is left: the others are for the piece then.
	const left = orders[at].slice(0, orders[at].lastIndexOf(object)).trim();
	return editAlone(left) ? orders.map((order, i) => (i === from ? `${order} ${object}` : i === at ? left : order)) : orders;
}

/** A longer text was pasted in. It is no list of orders, and looking for them took seconds (2026-12-31). */
const LONGEST = 800;

/** The orders of `request` in turn, or none when it is one, or when the words do not make plain where one ends. */
export function ordersIn(request: string): string[] {
	if (request.length > LONGEST) return [];
	const whole = (politeOrder(request) ?? request).normalize("NFC").trim();
	const text = withoutTheRest(whole);
	const open = withoutQuotes(text);
	const orders: string[] = [];
	const joins = [""];
	let from = 0;
	let until = 0;
	/** The verb this order has from the one before it. */
	let verb = "";
	const add = (start: number, end: number) => {
		const [told, next] = [`${verb}${open.slice(from, until).replace(TO_BEGIN, "")}`, open.slice(start, end)];
		const [before, after] = [plain(told), plain(next)];
		const itsVerb = isOrder(next) ? "" : sameVerb(told, next);
		if ((twoEdits(told, next) || (isOrder(told) && (itsVerb || isOrder(next)))) && !(KEEPS.test(before) && saysTheRest(next)) && (!WORDS_FOLLOW.test(before) || OF_SOMETHING.test(after)) && !(ADDS.test(before) && IT.test(after) && !asksForCaptions(told))) {
			orders.push(`${verb}${text.slice(from, until).replace(TO_BEGIN, "").trim()}`);
			joins.push(open.slice(until, start));
			from = start;
			verb = itsVerb;
		}
		until = end;
	};
	let start = 0;
	for (const between of open.matchAll(BETWEEN)) {
		add(start, between.index);
		start = between.index + between[0].length;
	}
	add(start, text.length);
	if (!orders.length) return text === whole ? [] : [text];
	const told = [...orders, `${verb}${text.slice(from).trim()}`].map((order, i) => ({ order, join: joins[i] })).filter(({ order }) => !leavesTheRest(order));
	const named = told.map(({ order }, i) => told.slice(0, i).reduceRight((words, before) => withItsNoun(words, before.order), order));
	return forTheSame(named, told.map(({ join }) => join));
}
