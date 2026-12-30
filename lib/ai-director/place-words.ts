/**
 * Reads which clips a message names by their place: "the first and the third
 * clip", "the last two photos", "clip 2", "every clip except the first", in the
 * languages the app speaks.
 *
 * A place counts with its noun: a clip, a video, a picture or a title. "The
 * second slide" and "the first 5 seconds" are not about clips, and "a second
 * title" is a new one. What is not read here goes to the model as before.
 *
 * Pure. clip-places.ts finds the clips on the timeline.
 */

import { said } from "./phrasing";
import { list, plain } from "./translate-request";

export type Kind = "clip" | "video" | "picture" | "title";

export interface Named {
	kind: Kind;
	/** 1 is the first, -1 the last. */
	places: number[];
	/** Read from a number behind the noun, which can mean something else: "clip 3". */
	numbered?: boolean;
	/** Behind something else the message asks for, which may make it: "split it and delete the second clip". */
	later?: boolean;
	/** "All but the last", "keep only the first": what the message does is for the others. */
	kept?: boolean;
}

export interface Places {
	named: Named[];
	/** "Mute the first clip and delete the others": what the others are called, when it says. */
	others?: Kind | "any";
}

const NOUNS: Record<Kind, string[]> = {
	clip: list("clip clips clipe clipes क्लिप क्लिप्स क्लिपें क्लिपों クリップ 片段 剪辑 剪輯"),
	video: list("video videos वीडियो 動画 ビデオ 映像 视频 視頻 影片"),
	picture: list(
		`picture pictures photo photos image images pic pics foto fotos imagen imagenes immagine immagini imagem imagens
		फोटो तस्वीर तस्वीरें तस्वीरों चित्र 画像 写真 图片 圖片 照片 图像 圖像`,
	),
	title: list(
		`title titles heading headings headline headlines text texts titulo titulos texto textos titre titres texte textes titolo titoli testo testi
		शीर्षक टाइटल टेक्स्ट タイトル 見出し テキスト 标题 標題 文本`,
	),
};
const kindOf = (word = ""): Kind | undefined => (Object.keys(NOUNS) as Kind[]).find((kind) => NOUNS[kind].includes(word));

/** "The first" to "the tenth". Without the plurals of the second: those are seconds. */
const PLACES = [
	"first primer primero primera primeros primeras premier premiere premiers premieres primo prima primi prime primeiro primeira primeiros primeiras पहला पहली पहले",
	"second segundo segunda deuxieme seconde secondo seconda दूसरा दूसरी दूसरे",
	"third tercer tercero tercera troisieme terzo terza terceiro terceira तीसरा तीसरी तीसरे",
	"fourth cuarto cuarta quatrieme quarto quarta चौथा चौथी चौथे",
	"fifth quinto quinta cinquieme पांचवां पांचवीं पांचवें पाँचवाँ पाँचवीं पाँचवें",
	"sixth sexto sexta sixieme sesto sesta छठा छठी छठे",
	"seventh septimo septima septieme settimo settima setimo setima सातवां सातवाँ सातवीं सातवें",
	"eighth octavo octava huitieme ottavo ottava oitavo oitava आठवां आठवाँ आठवीं आठवें",
	"ninth noveno novena neuvieme nono nona नौवां नौवाँ नौवीं नौवें",
	"tenth decimo decima dixieme दसवां दसवाँ दसवीं दसवें",
].map(list);
const LAST = list("last dernier derniere derniers dernieres ultimo ultima ultimos ultimas ultimi ultime आखिरी अंतिम");
const LAST_BUT_ONE = list("penultimate penultimo penultima");
/** From two on: "the first two clips". */
const COUNTS = [
	"two dos deux due dois duas दो",
	"three tres trois tre तीन",
	"four cuatro quatre quattro quatro चार",
	"five cinco cinq cinque पांच पाँच",
	"six seis sei छह छः",
	"seven siete sept sette sete सात",
	"eight ocho huit otto oito आठ",
	"nine nueve neuf nove नौ",
	"ten diez dix dieci dez दस",
].map(list);

const AND = [",", ...list("and or y e o et ou ed और व या")];
const THE = list("the my our very el la los las le les l il lo i gli o os a as");
const OF = list("of de des dei degli delle dos das वाला वाली वाले");
const THEN = list("then afterwards so luego despues puis ensuite poi depois फिर");
/** "Clips 2 to 4", "the second through the fourth clip". */
const TO = list("to through thru until al alla au ao ate से");
/** Before a word that names no place then: "une deuxième photo" is a new one, "every second clip" are many. */
const NO_PLACE = list("an un una une uno um uma another otro otra autre altro altra outro outra एक every each cada chaque ogni हर");
const NUMBER = list("number no nr numero num n नंबर");
/** "Move the clip 2 seconds", "make the title 3 times bigger". */
const MEASURES = list(
	`s sec secs second seconds segundo segundos seconde secondes secondo secondi min mins minute minutes minuto minutos minuti
	frame frames fps ms px pt point points puntos pontos punti pixel pixels pixeles pixeis x by times veces vezes fois volte
	degree degrees deg grado grados degre degres gradi grau graus db decibel decibels सेकंड सेकेंड मिनट बार गुना डिग्री`,
);
/** "interview-2.mp4", "16:9", "2.5 seconds", "50%". */
const NO_COUNTS = /\S+\.[a-z][a-z0-9]{1,3}\b|\d+(?:[.,:]\d+)+|\d+\s*(?:[%×°]|percent|por ?cien(?:to)?|por ?cento|per ?cento|pour ?cent)/g;

/** "Every clip except the first", and in Hindi behind it. */
const EXCEPT = list("except excluding besides excepto salvo sauf excepte hormis tranne eccetto exceto");
const EXCEPT_BEHIND = list("छोड़कर अलावा सिवा सिवाय");
const EXCEPT_IN_TWO = /^(other than|apart from|aside from|aparte del?|a parte?)$/;
/** "Todos menos el primero", "tutti meno il primo": with an article, or it is "less". */
const LESS = list("menos meno");
const EVERY = list("all every any none todo todos todas tout tous toutes tutto tutti tutte tudo सभी");
const EVERYTHING = list("everything anything nothing सब");
/** "Keep the first clip and delete the others." */
const KEEP = list("keep keeping conserva conservar manten mantener garde garder gardez tieni tenere mantieni mantenha manter");
const KEEP_BEHIND = list("रखो रखें रखना रखिए रहने मत");
/** "Don't touch the others", "rien d'autre". With "keep the first clip and nothing else" they go. */
const UNTOUCHED = list("nothing touch touching toques tocar rien toucher touche nient toccare toccate mexa mexer");
/** Only with "only": "leave the first clip as it is". */
const LEAVE = list("leave deja dejar laisse laisser laissez lascia lasciare deixe deixar");
const ONLY = list("only just solo solamente seulement uniquement soltanto apenas somente só ही सिर्फ केवल");
const NOT = list("not pas non não");
const OTHERS = list("other remaining demas otros otras autres altri altre restanti outros outras restantes");
const POLITE = list("please now too por per s");
/** Alone: "the rest of the first clip" is a part of it. */
const REST = list("rest resto reste बाकी");
const PART_OF = [...OF, ...list("del della dello dell du do da")];

/** 0 for a word that is no place. "3rd", "2e" and "1º" are. */
function placeOf(word = ""): number {
	return PLACES.findIndex((words) => words.includes(word)) + 1 || Number(/^(\d{1,2})(?:st|nd|rd|th|er|ere|re|e|eme|[rdt]?[oa])$/.exec(word)?.[1] ?? 0);
}

/** 0 for a word that is no number above one. */
function countOf(word = ""): number {
	const count = /^\d{1,2}$/.test(word) ? Number(word) : COUNTS.findIndex((words) => words.includes(word)) + 2;
	return count > 1 && (/\d/.test(word) || COUNTS[count - 2]?.includes(word)) ? count : 0;
}

const first = (count: number) => Array.from({ length: count }, (_, i) => i + 1);
/** The places behind `from` up to `to`, both counted from the start. */
const upTo = (from: number, to: number) => (from > 0 && to > from ? first(to).slice(from) : []);
const last = (count: number) => first(count).map((i) => i - count - 1);
/** What a number beside the word counts: "the first two", "les deux premiers". */
const run = (word = "") => (LAST.includes(word) ? last : placeOf(word) === 1 ? first : null);

/** The place, or the places, that begin at word `i`, and where the message goes on. */
function readPlace(words: readonly string[], i: number): { places: number[]; next: number } | null {
	const [word, after] = [words[i], words[i + 1]];
	const place = placeOf(word);
	const before = words[i - 1] ?? "";
	const isPlace = (near = "") => LAST.includes(near) || placeOf(near) > 0;
	// "A 5 second clip", "the last second of the clips": a time. "The first second and third clip" are places.
	const listed = AND.includes(after) && (isPlace(words[i + 2]) || isPlace(words[i + 3]));
	if (place === 2 && (countOf(before) || /^(1|one|un|half|split)$/.test(before) || (isPlace(before) && !listed))) return null;
	// "क्लिप से पहले": before it.
	if (word === "पहले" && /^(से|के)$/.test(before)) return null;
	if (LAST_BUT_ONE.includes(word)) return { places: [-2], next: i + 1 };
	// "The second to last", "the next to last"; "the third last", "l'avant-dernier".
	const fromEnd = word === "next" || word === "avant" ? 2 : place;
	if (fromEnd > 1 && after === "to" && LAST.includes(words[i + 2])) return { places: [-fromEnd], next: i + 3 };
	if (fromEnd > 1 && word !== "next" && LAST.includes(after)) return { places: [-fromEnd], next: i + 2 };
	// Portuguese "dos" is "of the": "o primeiro dos clipes".
	const count = after === "dos" && !word.endsWith("s") ? 0 : countOf(after);
	if (run(word)) return { places: run(word)?.(count || 1) ?? [], next: i + (count ? 2 : 1) };
	if (run(after) && countOf(word)) return { places: run(after)?.(countOf(word)) ?? [], next: i + 2 };
	return place ? { places: [place], next: i + 1 } : null;
}

/** Whether what is named from word `start` to `end` stays out of what the message does. "Maybe" when that takes others to do it to. */
function keptOut(words: readonly string[], start: number, end: number): "surely" | "maybe" | "" {
	// "Keep the first clip only", not "just as it is".
	let only = ONLY.includes(words[end]) && words[end] !== "just";
	let at = start - 1;
	// "Ne garde que le premier clip."
	for (; THE.includes(words[at]) || ONLY.includes(words[at]) || /^(for|que)$/.test(words[at] ?? ""); at--) only ||= ONLY.includes(words[at]) || (words[at] === "que" && words.includes("ne"));
	const word = words[at] ?? "";
	const earlier = words[at - 1] ?? "";
	const every = (before: string) => EVERY.includes(before) || EVERYTHING.includes(before);
	if (EXCEPT.includes(word) || EXCEPT_IN_TWO.test(`${earlier} ${word}`)) return "surely";
	if ((LESS.includes(word) && at < start - 1) || (word === "but" && words.slice(0, at).some(every))) return "surely";
	if (KEEP.includes(word)) return only || ONLY.includes(earlier) ? "surely" : "maybe";
	if (LEAVE.includes(word)) return only || (ONLY.includes(earlier) && earlier !== "just") ? "surely" : "";
	if (NOT.includes(word)) return "maybe";
	let behind = end;
	while (/^(को|के|ही)$/.test(words[behind] ?? "")) behind++;
	if (EXCEPT_BEHIND.includes(words[behind])) return "surely";
	return KEEP_BEHIND.includes(words[behind]) ? (only ? "surely" : "maybe") : "";
}

function readWords(text: string): Places {
	const words = text.match(/[\p{L}\p{M}\p{N}]+|[,.;:!?]/gu) ?? [];
	const skip = (at: number, ...sets: ReadonlyArray<readonly string[]>) => {
		let next = at;
		while (sets.some((set) => set.includes(words[next]))) next++;
		return next;
	};

	/** What "all" or "the other" in front of word `i` is said of: "any" where nothing is named, none for "all the silence". */
	const saidOf = (i: number): Kind | "any" | undefined => {
		const word = words[skip(i, THE, OF, COUNTS.flat())] ?? ".";
		const none = /^(ones|them|but|[,.;:!?])$/.test(word) || [AND, THEN, EXCEPT, LESS, KEEP, OTHERS, POLITE].some((set) => set.includes(word));
		return kindOf(word) ?? (none ? "any" : undefined);
	};
	let others: Places["others"];
	const every: Array<Kind | "any" | undefined> = [];
	words.forEach((word, i) => {
		const next = words[i + 1] ?? "";
		if (EVERYTHING.includes(word) && next !== "else") every.push("any");
		if (EVERY.includes(word)) every.push(saidOf(i + 1));
		// "Delete the first clip and keep the others", "and nothing else".
		const untouched = words.slice(Math.max(0, i - 3), i).some((near) => UNTOUCHED.includes(near));
		if (untouched && !words.slice(0, i).some((earlier) => KEEP.includes(earlier))) return;
		let before = i - 1;
		while ([THE, EVERY, EVERYTHING].some((set) => set.includes(words[before]))) before--;
		if (KEEP.includes(words[before]) || LEAVE.includes(words[before]) || words.slice(i + 1, i + 4).some((after) => KEEP_BEHIND.includes(after))) return;
		// "The rest of the clip" is a part of it, and "the other clip" is one.
		if (/^(others|else)$/.test(word) || (untouched && /^(autre|altro)$/.test(word)) || (REST.includes(word) && !PART_OF.includes(next))) others ??= "any";
		else if (OTHERS.includes(word) && (word !== "other" || /s$/.test(next) || countOf(next))) others ??= saidOf(i + 1);
	});

	const named: Named[] = [];
	let end = 0;
	const add = (start: number, next: number, one: Named) => {
		// "Keep the first clip and the last clip."
		const joined = named.at(-1)?.kept && words.slice(end, start).every((word) => AND.includes(word) || THE.includes(word));
		end = next;
		while (kindOf(words[end]) || OF.includes(words[end])) end++;
		const out = joined ? "surely" : keptOut(words, start, end);
		const ofAll = every.some((kind) => kind && (kind === "any" || (kind === "title") === (one.kind === "title")));
		named.push(out === "surely" || (out && (others || ofAll)) ? { ...one, kept: true } : one);
	};
	/** The noun the message used before this place. */
	let noun: { kind: Kind; at: number } | undefined;
	for (let i = 0; i < words.length; i++) {
		const kind = kindOf(words[i]);
		if (kind) {
			noun = { kind, at: i };
			// "Clip 3", "clips 1, 2 and 4", "clip number 2".
			const places: number[] = [];
			let at = skip(i + 1, NUMBER);
			let next = at;
			const number = (word = "") => (/^\d{1,2}$/.test(word) ? Number(word) : 0);
			while (number(words[at])) {
				const range = TO.includes(words[at + 1]) || words[at + 1] === "a" ? upTo(number(words[at]), number(words[at + 2])) : [];
				const behind = at + (range.length ? 3 : 1);
				if (MEASURES.includes(words[behind])) break;
				places.push(number(words[at]), ...range);
				next = behind;
				if (!AND.includes(words[next])) break;
				at = skip(next, AND);
			}
			// "Make the title 48" is a size.
			if (places.length && kind !== "title") add(i, next, { kind, places, numbered: true });
			continue;
		}
		const start = readPlace(words, i);
		if (!start) continue;
		const { places } = start;
		let next = start.next;
		// "The first, the second and the third clip", "the second to the fourth clip"; spoken, "the first second and third clip".
		while (AND.includes(words[next]) || TO.includes(words[next]) || placeOf(words[next])) {
			const more = readPlace(words, skip(next, AND, TO, THE));
			const range = more && TO.includes(words[next]) ? upTo(places.at(-1) ?? 0, more.places[0]) : undefined;
			if (!more || range?.length === 0) break;
			places.push(...(range ?? more.places));
			next = more.next;
		}
		const before = words[i - 1] ?? "";
		const noPlace = NO_PLACE.includes(before) || (before === "a" && /^(first|second|third|\w+th|\d+(st|nd|rd)|last)$/.test(words[i]));
		// "The last of the three clips". "The exact second of the clip" is a time.
		const at = OF.includes(words[next]) ? skip(next, OF, THE, COUNTS.flat()) : next;
		const ofOne = words[next] === "of" && !/s$/.test(words[at] ?? "") && !kindOf(words[at + 1]);
		// A clip idea is not on the timeline.
		const direct = ofOne || /^ideas?$/.test(words[at + 1] ?? "") ? undefined : kindOf(words[at]);
		// "The third video clip", "le troisième clip vidéo", "el primer clip de video".
		const beside = kindOf(words[skip(at + 1, OF)]);
		const videoClip = (direct === "clip" && beside === "video") || (direct === "video" && beside === "clip");
		// "Every clip except the first one", "todos los clips menos el primero", "the first clip and the last".
		const ends = /^(ones?|[,.;:!?])$/.test(words[next] ?? ".") || AND.includes(words[next]);
		const same = noun && ends && THE.includes(before) && (/^(clip|video)$/.test(noun.kind) || skip(noun.at + 1, AND, THE, EXCEPT, LESS, ["but", "for"]) >= i) ? noun.kind : undefined;
		const meant = videoClip ? "video" : (direct ?? same);
		const later = words.slice(0, Math.max(0, i - 1)).some((word) => AND.includes(word) || THEN.includes(word) || /^[.;:!?]$/.test(word));
		if (meant && !noPlace) add(i, direct ? at + 1 : next, { kind: meant, places, ...(later ? { later } : {}) });
		i = next - 1;
	}
	return { named, ...(others ? { others } : {}) };
}

const UNSPACED = /[\u3040-\u30ff\u4e00-\u9fff]/;
const NUMERALS = "一二三四五六七八九十";
const N = `(?:\\d{1,2}|[${NUMERALS}两兩])`;
const PIECES = "(?:つ|個|本|枚|个|張|张|段)";
/** Japanese and Chinese are written without spaces. In this order: "最後の2つ" is not "最後". */
const UNSPACED_PLACE = [
	`(?:最後から|後ろから|倒数第|倒數第)${N}(?:番目|${PIECES}目?)?`,
	`(?:最初|前|最後|最后|后|後)の?${N}${PIECES}`,
	`第?${N}(?:番目|${PIECES}目)`,
	`第${N}${PIECES}?`,
	"最初|最後|最后",
].join("|");
const UNSPACED_NOUN = Object.values(NOUNS)
	.flat()
	.filter((word) => UNSPACED.test(word))
	.join("|");
const UNSPACED_GROUP = new RegExp(`(?<places>(?:${UNSPACED_PLACE})(?:(?:[と、,や和及与與跟]+|から|到|至)(?:${UNSPACED_PLACE}))*)(?:まで)?(?:の|的)?(?<nouns>(?:${UNSPACED_NOUN})+)`, "gu");
/** "残りを削除", "其他都删除". Not what is kept: "残りは残して", "他はそのまま", "保留其他", "其他不变". */
const UNSPACED_OTHERS = new RegExp(
	`(?:残り|他|ほか)(?:の(?<ja>${UNSPACED_NOUN}))?(?=[はを全すも])(?![^、。,]*(?:残[しす]|そのまま|触))|(?<!保留|留下|保留所有)(?:其他|其它|其余|其餘|剩下)(?![^、。,，;；]*(?:保留|留下|不变|不變|不动|不動|别动|別動|不要))(?:的)?(?<zh>${UNSPACED_NOUN})?`,
	"u",
);

function readUnspaced(text: string): Places {
	const joined = text.replace(/\s+/g, "");
	const rest = UNSPACED_OTHERS.exec(joined);
	const others = rest ? (kindOf(rest.groups?.ja ?? rest.groups?.zh) ?? "any") : undefined;
	const named = [...joined.matchAll(UNSPACED_GROUP)].map(({ 0: whole, groups, index }): Named => {
		const kinds = [...(groups?.nouns.matchAll(new RegExp(UNSPACED_NOUN, "gu")) ?? [])].map(([word]) => kindOf(word) ?? "clip");
		const places: number[] = [];
		for (const { 0: place, index: at } of groups?.places.matchAll(new RegExp(UNSPACED_PLACE, "gu")) ?? []) {
			const written = new RegExp(N, "u").exec(place)?.[0].replace(/[两兩]/, "二") ?? "一";
			const count = Number(written) || NUMERALS.indexOf(written) + 1;
			if (/から|^倒/.test(place)) places.push(-count);
			else if (/^(最初|前)/.test(place)) places.push(...first(count));
			else if (/^(最|后|後)/.test(place)) places.push(...last(count));
			// "2番目から4番目", "第二到第四个".
			else places.push(...(/(?:から|到|至)$/.test(groups?.places.slice(0, at) ?? "") ? upTo(places.at(-1) ?? 0, count) : [count]));
		}
		const [before, after] = [joined.slice(0, index), joined.slice(index + whole.length)];
		// 删除了 is "deleted", not 除了, "except".
		const surely = /(?<![删刪移清去消解])除了?$|[只仅僅](?:保留|留下?)$/.test(before) || /^(?:だけ|のみ)?(?:以外|を除|之外)|^(?:だけ|のみ)を?残/.test(after);
		const maybe = /(?:保留|留下)$/.test(before) || /^[をは]残/.test(after);
		const kept = surely || (maybe && (others !== undefined || /全部|全て|すべて|所有/.test(joined)));
		const later = /[、。，,;；]|て|然后|然後/.test(before);
		return { kind: kinds.includes("video") ? "video" : kinds[0], places, ...(later ? { later } : {}), ...(kept ? { kept } : {}) };
	});
	return { named, ...(others ? { others } : {}) };
}

/** The places a message names, outside of quotes, by what it calls them. */
export function readPlaces(message: string): Places {
	const text = plain(said(message.normalize("NFKC")))
		.replace(NO_COUNTS, " ")
		.replace(/(\d)\s*[-–—~〜]\s*(?=\d)/g, "$1 to ");
	return UNSPACED.test(text) ? readUnspaced(text) : readWords(text);
}
