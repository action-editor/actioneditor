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

import { coloursNamed } from "./colour-words";
import { said } from "./phrasing";
import { list, plain } from "./translate-request";

export type Kind = "clip" | "video" | "picture" | "title";

export interface Named {
	kind: Kind;
	/** 1 is the first, -1 the last, 0 the one in the middle. */
	places: number[];
	/** Read from a number behind the noun, which can mean something else: "clip 3". */
	numbered?: boolean;
	/** Behind something else the message asks for, which may make it: "split it and delete the second clip". */
	later?: boolean;
	/** "All but the last", "keep only the first": what the message does is for the others. */
	kept?: boolean;
	/** "The title of the second clip": the title is meant, and this says which. */
	itsTitle?: boolean;
	/** "The last second of the first clip", "the last clip's sound": the clip is worked on, and is not to go. */
	itsPart?: boolean;
	/** "The clip after the first one": another is meant, and this says which. */
	beside?: boolean;
	/** "Put the logo over the last clip", "as loud as the first clip": where, or how. */
	there?: boolean;
}

export interface Places {
	named: Named[];
	/** "Mute the first clip and delete the others": what the others are called, when it says. */
	others?: Kind | "any";
	/** "The titles of all the clips", "the text on the other clips": titles are meant, and no clip. */
	theirTitles?: boolean;
	/** "Delete the second clip to the end": more clips than the ones it names. */
	more?: boolean;
}

const NOUNS: Record<Kind, string[]> = {
	// "The last shot", "la última toma", "最后一个镜头": each was left to the model, which had to find out which one that is.
	clip: list(
		`clip clips clipe clipes shot shots scene scenes toma tomas escena escenas plano planos plan plans scena ripresa riprese inquadratura inquadrature
		cena cenas tomada tomadas क्लिप क्लिप्स क्लिपें क्लिपों शॉट शॉट्स सीन सीन्स दृश्य दृश्यों クリップ シーン ショット 片段 剪辑 剪輯 镜头 鏡頭 场景 場景`,
	),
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
export const kindOf = (word = ""): Kind | undefined => (Object.keys(NOUNS) as Kind[]).find((kind) => NOUNS[kind].includes(word));
/** A title or a text is spoken of, `message` in plain words. */
export const saysATitle = (message: string): boolean => NOUNS.title.some((word) => (/[\u3040-\u30ff\u4e00-\u9fff]/.test(word) ? message.includes(word) : ` ${message.replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")} `.includes(` ${word} `)));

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
/** "The middle clip". Behind its noun in "el clip del medio": "in the middle" is a place in the picture. */
const MIDDLE = list("middle central centre center");
const MIDDLE_BEHIND = /^(?:(?:del?|du|di|do) (?:en )?(?:medio|milieu|mezzo|meio)|(?:central|centrale|intermedi[oa]))$/;
/** The same where every word of an order is counted. "Acelera el clip del medio" went to a model, and "speed up the middle clip" did not (2026-12-31). */
const THE_MIDDLE_ONE = /(?<![\p{L}\p{N}])(?:(?:del?|du|di|do) (?:en )?(?:medio|milieu|mezzo|meio)|centrale|intermedi[oa])(?! ?(?:\d|segund|second|minut))(?![\p{L}\p{N}])|(?<![\p{L}\p{M}])बीच वाल[ाीे](?![\p{L}\p{M}])/gu;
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
/** No second request begins with these, and Portuguese "o" is an article. */
const OR = list("or o ou या");
const THE = list("the my our very el la los las le les l il lo i gli o os a as");
const OF = list("of de des dei degli delle dos das वाला वाली वाले");
const BOTH = list("both all each ambos ambas tous toutes entrambe entrambi tutte tutti todos todas");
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
/** "interview-2.mp4", "16:9", "2.5 seconds", "50%". "En primer plano" is in front, or close. */
const NO_COUNTS = /\b(?:primer|segundo|primeiro) plano\b|\b(?:premier|second|arriere|gros)[- ]plan\b|\S+\.[a-z][a-z0-9]{1,3}\b|\d+(?:[.,:]\d+)+|\d+\s*(?:[%×°]|percent|por ?cien(?:to)?|por ?cento|per ?cento|pour ?cent)/g;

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
/** Between a title and its clip: "the text over the last clip", "le titre du premier clip". */
const ON = list("of on over in above from during de del en sobre du sur dans di della dell dello sul sulla sopra nel nella do da no na em");
/** "The clip after the first one", "between the first and the last clip". */
const BESIDE = list("after before between following behind beside near next preceding previous despues antes entre tras junto apres avant dopo tra fra accanto depois apos");
const BESIDE_BEHIND = list("बाद पहले बीच आगे पीछे");
/** "The copy of the first clip" is another one. */
const ANOTHER_LIKE_IT = list("copy duplicate neighbour neighbor copia duplicado copie doublon duplicato");
/** "The logo over the last clip", "louder than the first clip". */
const OVER = list("over on in during above under below than like at onto into to sobre en durante encima bajo como hasta al sur dans pendant sous comme au su sul sulla sull sullo sui sugli sulle nel nella nell nello nei negli nelle sopra sotto come alla no na nos nas em sob ate ao");
/** "Take the sound off the last clip", "move the title from the first clip to the second". */
const FROM = list("from off out desde depuis dal dalla dall dallo dai dagli dalle");
/** "Take off the last clip", "start from the second", "everything from the second clip on": nothing of the clip is named between. */
const NOTHING_OF_IT = list("take taking cut turn switch start starting begin play go run empieza empezar comienza corta commence commencer coupe coupez inizia comincia taglia comeca comece corte it them this that one ones");
/** Nothing is muted "to the third clip" but what lies up to it: "Mute the first clip to the third clip". */
const DONE_TO_ALL = list(
	`mute unmute silence slow speed blur mirror flip reverse darken brighten sharpen silencia silenciar acelera ralentiza desenfoca oscurece aclara invierte refleja
	accelere accelerer ralentis ralentir floute assombris eclaircis inverse silenzia accelera rallenta sfoca scurisci schiarisci inverti specchia silencie acelere desacelere
	desfoque escureca clareie inverta espelhe म्यूट धीमा धीमी धीमे तेज धुंधला धुंधली धुंधले`,
);
/** "Get rid of the last clip", "one of the last two": the clip itself. */
const NOT_ITS = list("rid all both each any none one two three some deshazte librate deshacerse toi vous nous debarrasser sbarazzati liberati se todos todas tous toutes tutti tutte uno una un une um uma fan tired sick bored fed afraid harto harta hartos cansado cansada fanatico besoin envie marre lasse bisogno stufo stufa stufi stanco stanca gosto gosta gostei gostou gostamos gostava gostaria preciso precisa precisamos precisava cansei livrar livre");
/** "I don't like the second clip" is no comparison: who likes it, or how much, stands before it. */
const LIKES_IT = list("i we you they he she t not dont didnt doesnt never do does did d would really still");
/** Between a verb and its word: "Não preciso mais do segundo clipe". */
const ANY_MORE = list("mais mas plus piu more really muito mucho molto nada");
const NEIGHBOUR = list("siguiente siguientes anterior anteriores suivant suivante suivants suivantes precedent precedente precedents precedentes precedenti seguente seguenti successiva successivo seguinte seguintes अगला अगली अगले पिछला पिछली पिछले");
/** "Move the title of the first clip up": still the one it has. */
const BELONGS = list("of de del du di della dell dello do da");
/** "Put the title over the last clip", "add a text on it": there is none yet. */
const PUTS = list("add put write place insert move drag bring show anade agrega pon poner escribe mueve ajoute mets mettre ecris deplace aggiungi metti scrivi sposta adicione adiciona coloque ponha escreva mova");
const PUTS_BEHIND = list("जोड़ जोड़ो जोड़ें जोड़िए लिख लिखो लिखें लिखिए डाल डालो डालें डालिए रख रखो रखें रखिए लगा लगाओ लगाएं लगाइए");
const PART_OF = [...OF, ...list("del della dello dell du do da")];

/** 0 for a word that is no place. "3rd", "2e" and "1º" are. */
function placeOf(word = ""): number {
	return PLACES.findIndex((words) => words.includes(word)) + 1 || Number(/^(\d{1,2})(?:st|nd|rd|th|er|ere|re|e|eme|[rdt]?[oa])$/.exec(word)?.[1] ?? 0);
}

const ONE = list("one ones uno una un um uma");
/** How many of `words` name a clip or a title at their beginning: 3 of "the last one blue". 0 when none does, or a stretch of time: "the last 2 seconds". */
export function namedFirst(words: readonly string[]): number {
	const article = words.findIndex((word) => !THE.includes(word));
	let i = Math.max(0, article);
	if (placeOf(words[i]) > 0 || LAST.includes(words[i]) || MIDDLE.includes(words[i])) i++;
	if (/^\d/.test(words[i] ?? "") || MEASURES.includes(words[i])) return 0;
	if (kindOf(words[i]) || (i > article && ONE.includes(words[i]))) i++;
	return i > article ? i : 0;
}

const isPlace = (word = "") => placeOf(word) > 0 || LAST.includes(word) || LAST_BUT_ONE.includes(word);
const WORD = /[\p{L}\p{M}\p{N}]+/gu;
/** "The last one", "आखिरी वाली". */
const THAT_ONE = [...list("one ones"), ...list("वाला वाली वाले")];
/** Behind "el último", which needs no "one": how it is to be, or where it goes. */
const TO_BE = list("mas menos plus moins piu meno mais a al alla all ao au aux en in em no na au hacia vers verso para pour per por");
/** "最後のを", "把最后一个调暗": a place without its noun. */
const ALONE_UNSPACED = /(?:最初|最後|[0-9一二三四五六七八九十]+(?:番目|つ目|個目))の(?=[をにがはも]|$)|(?<=^|[把将將])(?:第.{1,3}?|最[后後]一?)[个個]|(?:第.{1,3}?|最[后後]一?)[个個](?=的|$)/u;

/**
 * Where an order names a place without a noun, and the noun that the order `before` it has: "Speed up the first clip"
 * and "slow down the last one", which was read as the second clip twice (Qwen 3.5 4B, 2026-12-30).
 */
export function itsNoun(order: string, before: string): { from: number; to: number; noun: string } | null {
	const nouns = Object.values(NOUNS).flat();
	if (UNSPACED.test(before)) {
		const noun = nouns.filter((word) => UNSPACED.test(word) && before.includes(word)).sort((a, b) => b.length - a.length)[0];
		const alone = noun && !nouns.some((word) => UNSPACED.test(word) && order.includes(word)) ? ALONE_UNSPACED.exec(order) : null;
		return alone ? { from: alone.index + alone[0].length, to: alone.index + alone[0].length, noun } : null;
	}
	const told = (before.match(WORD) ?? []).map((word) => ({ word, plainly: plain(word) }));
	const named = told.filter(({ plainly }) => kindOf(plainly));
	// "Make the title uppercase and the last one lowercase" changed the first title twice.
	const only = new Set(named.map(({ plainly }) => kindOf(plainly))).size === 1 ? named[0] : undefined;
	const called = (told.find(({ plainly }, i) => kindOf(plainly) && (isPlace(told[i - 1]?.plainly) || isPlace(told[i + 1]?.plainly))) ?? only)?.word;
	const noun = called && kindOf(plain(called.replace(/s$/i, ""))) ? called.replace(/s$/i, "") : called;
	const words = [...order.matchAll(WORD)].map((found) => ({ word: plain(found[0]), from: found.index, to: found.index + found[0].length }));
	if (!noun || words.some(({ word }) => kindOf(word))) return null;
	const without = (next: string) => TO_BE.includes(next) || coloursNamed(next) !== "";
	const at = words.findIndex(({ word }, i) => isPlace(word) && (i === words.length - 1 || THAT_ONE.includes(words[i + 1].word) || (words[i - 1]?.word !== "the" && without(words[i + 1].word))));
	if (at < 0) return null;
	const one = words[at + 1];
	return one && THAT_ONE.includes(one.word) ? { from: one.from, to: one.to, noun } : { from: words[at].to, to: words[at].to, noun: ` ${noun}` };
}

/** Whether the word at `at` joins two places: "the first AND the third clip". */
export function joinsPlaces(words: readonly string[], at: number): boolean {
	if (!AND.includes(words[at])) return false;
	const before = kindOf(words[at - 1]) || ONE.includes(words[at - 1]) ? at - 2 : at - 1;
	const after = words.findIndex((word, i) => i > at && !THE.includes(word));
	return isPlace(words[before]) && isPlace(words[after]);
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
	if ((MIDDLE.includes(word) && !AND.includes(after)) || (word === "बीच" && /^वाल[ाीे]$/.test(after))) return { places: [0], next: i + 1 };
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

	/** "Delete the first clip to the third clip" is "the first to the third clip". "Move the first clip to the third" names two. */
	let more = false;
	const goes = words.some((word) => [GOES, GOES_BEHIND, DONE_TO_ALL].some((set) => set.includes(word)));
	for (let i = 1; i < words.length; i++) {
		if (!kindOf(words[i]) || !isPlace(words[i - 1]) || !TO.includes(words[i + 1]) || !(goes || /^thr(?:ough|u)$/.test(words[i + 1]))) continue;
		const to = skip(i + 1, TO, THE);
		if (!isPlace(words[to]) && !/^(?:end|final|fin|fine|fim|अंत|आखिर)$/.test(words[to] ?? "")) continue;
		// How many there are up to the last is not known here.
		more = !placeOf(words[to]) || !(kindOf(words[to + 1]) || /^(?:ones?|[,.;:!?])$/.test(words[to + 1] ?? "."));
		if (more) break;
		const [noun] = words.splice(i, 1);
		if (!kindOf(words[to])) words.splice(to, /^ones?$/.test(words[to] ?? "") ? 1 : 0, noun);
	}

	/** What "all" or "the other" in front of word `i` is said of: "any" where nothing is named, none for "all the silence". */
	const saidOf = (i: number): Kind | "any" | undefined => {
		const word = words[skip(i, THE, OF, COUNTS.flat())] ?? ".";
		const none = /^(ones|them|but|[,.;:!?])$/.test(word) || [AND, THEN, EXCEPT, LESS, KEEP, OTHERS, POLITE].some((set) => set.includes(word));
		return kindOf(word) ?? (none ? "any" : undefined);
	};
	/** "The text on the clip at word `i`". */
	const titleOn = (i: number): boolean => {
		let at = i - 1;
		while (THE.includes(words[at]) || ON.includes(words[at])) at--;
		const between = words.slice(at + 1, i);
		return kindOf(words[at]) === "title" && between.some((word) => ON.includes(word)) && (between.some((word) => BELONGS.includes(word)) || !words.slice(Math.max(0, at - 3), at).some((word) => PUTS.includes(word)));
	};
	const theirTitles = words.some((word, i) => {
		const of = [EVERY, OTHERS].some((set) => set.includes(word)) && titleOn(i) ? saidOf(i + 1) : undefined;
		return of !== undefined && of !== "any" && of !== "title";
	});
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

	/** What a place is to the message, when the clip that stands there is not simply what is meant. */
	const saidWith = (start: number, next: number): Pick<Named, "itsPart" | "beside" | "there"> => {
		let at = start - 1;
		// "On both of the last two clips".
		while ([THE, OF, TO, BELONGS, BOTH].some((set) => set.includes(words[at]))) at--;
		const between = words.slice(at + 1, start);
		// Italian "prima dell'ultima clip" is before the last.
		if (BESIDE.includes(words[at]) || (words[at] === "prima" && at < start - 1) || (/^(?:के|से)$/.test(words[next] ?? "") && BESIDE_BEHIND.includes(words[next + 1]))) return { beside: true };
		if ((between.length && ANOTHER_LIKE_IT.includes(words[at])) || (words[next] === "s" && ANOTHER_LIKE_IT.includes(words[next + 1]))) return { beside: true };
		// "As loud as the first clip", where Portuguese "as" is an article.
		if ((OVER.includes(words[at]) && !(words[at] === "like" && LIKES_IT.includes(words[at - 1]))) || between.some((word, i) => OVER.includes(word) || (word === "as" && THE.includes(between[i + 1])))) return { there: true };
		// "Remove the music from the last clip" deleted the clip (2026-12-30). In "from the first clip to the last" neither is meant alone.
		const nounFrom = FROM.includes(words[at]) && /^\p{L}/u.test(words[at - 1] ?? "") && ![GOES, DONE_TO_ALL, EVERY, EVERYTHING, NOTHING_OF_IT, AND].some((set) => set.includes(words[at - 1]));
		if (nounFrom) return words.slice(0, at).some((word) => PUTS.includes(word) || COPIES.includes(word)) || TO.includes(words[next]) ? { there: true } : { itsPart: true };
		if (words[next] === "से") return words.slice(next + 2).some((word) => GOES_BEHIND.includes(word)) ? { itsPart: true } : { there: true };
		if (words[next] === "s" || (at >= 0 && /^\p{L}/u.test(words[at]) && !NOT_ITS.includes(words[ANY_MORE.includes(words[at]) ? at - 1 : at]) && between.some((word) => word === "of" || BELONGS.includes(word)))) return { itsPart: true };
		return {};
	};
	/** The same behind it: "the second clip's title", "दूसरी क्लिप का शीर्षक", not "दूसरी क्लिप पर शीर्षक जोड़ो". */
	const titleBehind = (next: number): boolean =>
		/^(?:s|का|के|की|पर|में)$/.test(words[next] ?? "") && words.slice(next + 1, next + 3).some((word) => kindOf(word) === "title") && !words.slice(next).some((word) => PUTS_BEHIND.includes(word));

	const named: Named[] = [];
	let end = 0;
	const add = (start: number, next: number, place: Named) => {
		const one = { ...place, ...(place.kind !== "title" && (titleOn(start) || titleBehind(next)) ? { itsTitle: true } : saidWith(start, next)) };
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
			const behindIt = [2, 1, 3].find((long) => MIDDLE_BEHIND.test(words.slice(i + 1, i + 1 + long).join(" ")));
			if (behindIt) {
				add(i, i + 1 + behindIt, { kind, places: [0] });
				i += behindIt;
				continue;
			}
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
			const onto = skip(next, AND, TO, THE);
			// "Nella prima e nell'ultima clip", "on the first and on the last clip".
			const more = readPlace(words, onto) ?? (AND.includes(words[next]) && (OVER.includes(words[onto]) || OF.includes(words[onto]) || FROM.includes(words[onto])) ? readPlace(words, skip(onto + 1, THE)) : undefined);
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
		// "Make every clip except the first black and white": nothing more is said of the first.
		const left = !MEASURES.includes(words[next]) && (EXCEPT.includes(words[i - 2]) || (words[i - 2] === "but" && words.slice(0, i - 2).some((word) => EVERY.includes(word))));
		// "Put the clip in the middle" is a place in the picture, "the middle one" a clip.
		const placed = places[0] === 0 && !/^ones?$/.test(words[next] ?? "");
		const same = !placed && noun && (ends || left) && THE.includes(before) && (/^(clip|video)$/.test(noun.kind) || skip(noun.at + 1, AND, THE, EXCEPT, LESS, ["but", "for"]) >= i) ? noun.kind : undefined;
		const meant = videoClip ? "video" : (direct ?? same);
		const later = words.slice(0, Math.max(0, i - 1)).some((word) => (AND.includes(word) && !OR.includes(word)) || THEN.includes(word) || /^[.;:!?]$/.test(word));
		if (meant && !noPlace) add(i, direct ? at + 1 : next, { kind: meant, places, ...(later ? { later } : {}) });
		i = next - 1;
	}
	return { named, ...(others ? { others } : {}), ...(theirTitles ? { theirTitles } : {}), ...(more ? { more } : {}) };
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
	"真ん中|真中|(?:正)?中间|(?:正)?中間",
].join("|");
const UNSPACED_NOUN = Object.values(NOUNS)
	.flat()
	.filter((word) => UNSPACED.test(word))
	.join("|");
/** "最初のクリップから3番目のクリップまで", not "…から2番目のクリップに移動". */
const UNSPACED_UNTIL = `(?:の(?:${UNSPACED_NOUN}))?から(?=(?:${UNSPACED_PLACE})(?:の(?:${UNSPACED_NOUN}))?まで)|から|(?:的?(?:${UNSPACED_NOUN}))?(?:到|至)`;
const UNSPACED_GROUP = new RegExp(`(?<places>(?:${UNSPACED_PLACE})(?:(?:[と、,や和及与與跟]+|${UNSPACED_UNTIL})(?:${UNSPACED_PLACE}))*)(?:まで)?(?:の|的)?(?<nouns>(?:${UNSPACED_NOUN})+)`, "gu");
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
			if (/^(?:真|正?中)/.test(place)) {
				places.push(0);
				continue;
			}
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
		const itsTitle = !kinds.includes("title") && /^(?:に(?:ある|出る)|の上?の?|[上里中]?的)(?:タイトル|見出し|テキスト|文字|标题|標題|文本)/.test(after);
		// "第一个片段之后的片段", "最初のクリップの次のクリップ".
		const beside = /^(?:之?[后後前间間]|[后後前]面|以[后後前]|の(?:次|後|前|あと|まえ|間))/.test(after);
		// "最後のクリップから音楽を削除", "从最后一个片段删除音乐".
		const from = (/[从從]$/.test(before) && !/[到至]/.test(groups?.places ?? "")) || /^から/.test(after);
		const takenOut = from && /削除|消[しすせ去]|外し|除い|抜い|なくし|ミュート|删|刪|去掉|去除|移除|拿掉|静音|靜音/.test(after);
		const there = /^(?:の(?:上|途中|よう)|より|[上里中](?!的))/.test(after) || (from && !takenOut);
		// 最后一个的片段 is the clip.
		const itsPart = takenOut || new RegExp(`^(?:の|的)(?!${UNSPACED_NOUN})`, "u").test(after);
		return { kind: kinds.includes("video") ? "video" : kinds[0], places, ...(later ? { later } : {}), ...(kept ? { kept } : {}), ...(itsTitle ? { itsTitle } : beside ? { beside } : there && !takenOut ? { there } : itsPart ? { itsPart } : {}) };
	});
	return { named, ...(others ? { others } : {}) };
}

/** The text with "#c" for the one place it names: "the second clip", "clip 2". Null where it names none, or several. */
export function markedPlace(text: string): { text: string; kind: Kind; place: number } | null {
	const { named } = readPlaces(text);
	const [one, another] = named;
	const place = one?.places[0];
	if (!one || another || one.places.length !== 1 || place === undefined) return null;
	if (UNSPACED.test(text)) {
		const joined = text.replace(/\s+/g, "");
		const marked = joined.replace(UNSPACED_GROUP, "#c");
		return marked === joined ? null : { text: marked, kind: one.kind, place };
	}
	const words = [...text.matchAll(WORD)];
	const begins = (withNoun: boolean) =>
		words.findIndex((_, i) => {
			const next = words.slice(i, i + 5).map(([word]) => word);
			const its = next.slice(0, namedFirst(next) + 1);
			// Italian "prima" is "before" as well.
			return namedFirst(next) > 0 && its.some((word) => isPlace(word) || MIDDLE.includes(word) || /^\d+$/.test(word)) && (!withNoun || its.some((word) => kindOf(word)));
		});
	const at = begins(true) < 0 ? begins(false) : begins(true);
	if (at < 0) return null;
	const next = words.slice(at).map(([word]) => word);
	// "Clip 2".
	const long = namedFirst(next) + (/^\d+$/.test(next[namedFirst(next)] ?? "") && !next.slice(0, namedFirst(next)).some(isPlace) ? 1 : 0);
	const last = words[at + long - 1];
	return { text: `${text.slice(0, words[at].index)}#c${text.slice(last.index + last[0].length)}`.replace(/\s+/g, " ").trim(), kind: one.kind, place };
}

const GOES = list(
	"delete remove erase drop borra borrar elimina eliminar quita quitar supprime supprimez supprimer enleve enlevez enlever retire retirez retirer togli togliere rimuovi rimuovere cancella cancellare eliminare apague apagar remova remover exclua excluir tire tirar",
);
const GOES_BEHIND = list("हटा हटाओ हटाएं हटाइए मिटा मिटाओ मिटाएं मिटाइए डिलीट");
const COPIES = list(
	"copy duplicate clone repeat copia copiar duplica duplicar clona clonar repite repetir copie copier copiez duplique dupliquer dupliquez clone copiare duplicare ripeti repita",
);
const COPIES_BEHIND = list("कॉपी डुप्लिकेट नकल");
const HELPS_IT = list("दो दें दीजिए कर करो करें को की");
/** "The last clip", "the first two video clips", "clip 2", "the last of the clips", with a letter for each word as in `ONE_THAT_GOES`. */
const A_CLIP_THAT_GOES = "(?:(?:P?P?C?|C?P)[NO]{1,2}(?:FN)?|N{1,2}P|ND|PFC?N)";
/**
 * What one part of "Delete the last clip and the title" can be: P is a place, C how many, D a number, N a clip, T a
 * title, O "one", F "of", U "on". Of "the last second of the first clip" and "the photo on the first clip" all of the
 * clip was deleted, and of "one of the last two" and "drop the last clip on the first" both (2026-12-30).
 */
const ONE_THAT_GOES = new RegExp(`^(?:${A_CLIP_THAT_GOES}|(?:P?P?C?|C?P)[TO]|T[PD]|PFC?T|T[FU]${A_CLIP_THAT_GOES}|P)$`);
const ITS = list("its their su son leur suo seu");
/** "Delete the last clip and its title". */
export const saysItsTitle = (message: string): boolean =>
	/\b(?:its|su|son|suo|seu) (?:title|text|heading|headline|titulo|texto|titre|texte|titolo|testo)\b|उस(?:का|के) (?:शीर्षक|टाइटल|टेक्स्ट)|その(?:タイトル|テキスト|見出し)|[它其]的?(?:标题|標題|文本|文字)/.test(plain(said(message)));
/** "The title", alone. */
const ONE_TITLE = list("title heading headline text titulo texto encabezado titre texte titolo testo शीर्षक टाइटल टेक्स्ट");
const PORTUGUESE = list("apague apagar remova remover exclua excluir tire tirar copie duplique clone repita");
const T = "(?:#|タイトル|見出し|标题|標題)";
const alone = (verbs: string) =>
	new RegExp(`^(?:(?:请|請|帮我|幫我)?(?:把|将|將)?(?<named>${T}(?:[と和、跟及]${T})*)[を都]?(?:${verbs})(?:して|し)?(?:ください|下さい|吧|一下|一份)?|(?:请|請|帮我|幫我)?(?:${verbs})(?:一下)?(?<after>${T}(?:[和、跟及]${T})*))[。！!]?$`, "u");
const UNSPACED_GOES = alone("削除|消去|消|删除|刪除|删掉|刪掉|去掉");
const UNSPACED_COPIES = alone("複製|コピー|复制|複製|拷贝|拷貝|克隆");

/**
 * "Delete the last clip and the title": a message that names what is to go by its place, or as "the title", and says
 * nothing else. How many parts of it name a place, and whether one is "the title" or "its title". Null for any other
 * message. With `copied`, the same for "Copy the title".
 */
export function namesWhatGoes(message: string, copied = false): { places: number; title: boolean; its?: boolean } | null {
	const text = plain(said(message)).replace(THE_MIDDLE_ONE, "central");
	const [verbs, verbsBehind] = copied ? [COPIES, COPIES_BEHIND] : [GOES, GOES_BEHIND];
	if (UNSPACED.test(text)) {
		const { named, after } = (copied ? UNSPACED_COPIES : UNSPACED_GOES).exec(text.replace(/\s+/g, "").replace(UNSPACED_GROUP, "#"))?.groups ?? {};
		const parts = (named ?? after ?? "").split(/[と和、跟及]/).filter(Boolean);
		return parts.length ? { places: parts.filter((part) => part === "#").length, title: parts.some((part) => part !== "#") } : null;
	}
	const words: string[] = text.replace(/['’]/g, " ").replace(/^[\s¡¿.,!]*(?:(?:please|now|then|ok|por favor|per favore|s il (?:te|vous) plait)[\s,]+)*/, "").replace(/[\s,]+(?:please|now|por favor|per favore|s il (?:te|vous) plait)[\s.!]*$/, "").replace(/^get rid of /, "delete ").match(/[\p{L}\p{M}\p{N}]+|,/gu) ?? [];
	const verb = words[0] ?? "";
	if (verbs.includes(verb)) words.shift();
	else {
		const behind = words.findIndex((word) => verbsBehind.includes(word));
		if (behind < 1 || !words.slice(behind).every((word) => verbsBehind.includes(word) || HELPS_IT.includes(word))) return null;
		words.splice(behind);
	}
	// Spanish and Italian "o" is "or".
	if (words.includes("o") && (!PORTUGUESE.includes(verb) || words.some((word) => /^(?:el|la|los|las)$/.test(word)))) return null;
	const parts: string[][] = [[]];
	words.forEach((word, i) => {
		const joins = /^(?:,|and|y|e|et|ed|और)$/.test(word);
		// "The title of the first and the last clip" is one part of it.
		if (joins && parts.at(-1)?.some((near) => kindOf(near) === "title") && joinsPlaces(words, i)) return;
		if (joins || (/^(?:with|con|avec|com)$/.test(word) && words.slice(i + 1, i + 3).some((next) => ITS.includes(next)))) parts.push([]);
		else parts.at(-1)?.push(word);
	});
	let [places, title, its] = [0, false, false];
	for (const part of parts.filter(({ length }) => length)) {
		// "My last video" is one that is finished. "No, the first one" is no "number one".
		if (part[0] === "my" && part.some((word) => NOUNS.video.includes(word))) return null;
		const bare = part.filter((word, i) => !THE.includes(word) && !(NUMBER.includes(word) && /^\d/.test(part[i + 1] ?? "")) && !/^(?:को|की|का)$/.test(word));
		const kinds = new Set(bare.map(kindOf).filter((kind) => kind !== undefined));
		// "The title of the second clip", not "the second title of the last clip".
		if (kinds.has("title") && kinds.size > 1 && kindOf(bare[0]) !== "title") return null;
		const isPlace = (word: string) => placeOf(word) > 0 || [LAST, LAST_BUT_ONE, MIDDLE].some((set) => set.includes(word));
		const letter = (word: string) => {
			const kind = kindOf(word);
			// "The first clip", "the last two": "two" is no place, and "last" no number.
			return kind ? (kind === "title" ? "T" : "N") : isPlace(word) ? "P" : /^\d+$/.test(word) ? "D" : countOf(word) ? "C" : ONE.includes(word) ? "O" : OF.includes(word) ? "F" : ON.includes(word) ? "U" : "?";
		};
		const shape = bare.map(letter).join("");
		// "Repeat the title over the last clip": the title of another clip may be meant to come there.
		if (copied && kinds.has("title") && bare.some((word) => ON.includes(word) && !/^(?:from|del?|du|des|da|do|dal|dalla|dall)$/.test(word))) return null;
		if (bare.length === 1 && ONE_TITLE.includes(bare[0])) {
			// "The title and the text" are two.
			if (title) return null;
			title = true;
		}
		else if (places && bare.length === 2 && ITS.includes(bare[0]) && ONE_TITLE.includes(bare[1])) its = true;
		else if (ONE_THAT_GOES.test(shape) && /P|[NT]D$/.test(shape)) places++;
		else return null;
	}
	return places || title ? { places, title, ...(its ? { its } : {}) } : null;
}

/** Joins and points, and asks for nothing. */
const NOTHING_MORE = list(
	`it its this that these those them each please now also just ok okay can could you i d want like would for me
	este esta estos estas ese esa eso lo se por favor quiero me le les ce cette ces ca je veux voudrais s te vous plait questo questa questi queste voglio vorrei per favore
	esse essa isso quero que el al del dell della nel nell nella nello sul sull sulla dal dall dalla dai no na do da ao aos em en in at on to a कृपया को का की के से में पर यह इस उस इसे उसे इन्हें उन्हें वाला वाली वाले मुझे चाहिए`,
);
/** What Japanese and Chinese put between the words of an order. */
const UNSPACED_JOINS = /[のをにはがもでとへて]|から|まで|この|その|これ|それ|全部|全て|すべて|ください|下さい|ほしい|欲しい|して|する|[的把将將给給让讓请請帮幫我这這那它了吧]|所有|[个個]|一下|都/gu;
/**
 * Whether a message is made of `known` words, the names and places of clips and titles, and what joins them. In any
 * other word may lie another meaning: "Keep the same font throughout the video", "Make the crossfade 1 second longer".
 */
export function saysOnly(message: string, known: RegExp): boolean {
	const left = plain(said(message.normalize("NFKC"))).replace(/['’]/g, " ").replace(THE_MIDDLE_ONE, " ").replace(known, " ");
	if (UNSPACED.test(left)) return !/[\p{L}\p{N}]/u.test(left.replace(/\s+/g, "").replace(UNSPACED_GROUP, "").replace(new RegExp(`${UNSPACED_NOUN}|${N}${PIECES}`, "gu"), "").replace(UNSPACED_JOINS, ""));
	const sets = [NOTHING_MORE, THE, OF, ON, ONE, AND, LAST, LAST_BUT_ONE, MIDDLE, EVERY, THAT_ONE];
	return (left.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).every((word) => sets.some((set) => set.includes(word)) || placeOf(word) > 0 || countOf(word) > 0 || kindOf(word) !== undefined || /^(?:both|ambos|ambas|entramb[ie]|दोनों)$/.test(word));
}

/** "All", "the others", "everything but": what a message means then is more than the clips it names. */
export const saysEvery = (message: string): boolean => {
	const words = plain(said(message)).match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
	return words.some((word) => [EVERY, EVERYTHING, OTHERS, REST].some((set) => set.includes(word)) || /^(?:both|each|others|else|ambos|ambas|cada|chaque|ogni|entramb[ie]|दोनों)$/.test(word)) || /全|都|所有|每|両|他|其他|其余|残り/.test(message);
};

/** "Trim the first clip and delete the next one", "the clip after it": a clip is meant that no place names. `beside`: how many places are there for such a one. */
export const saysNeighbour = (message: string, beside: number): boolean =>
	(plain(said(message)).match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((word) => BESIDE.includes(word) || NEIGHBOUR.includes(word)).length + (message.match(/次の|前の|(?<!最)後の|隣|下一|上一|下个|上个|之[后後前]|[后後前]面|以[后後前]/g) ?? []).length > beside;

/** The one of `row` at a place of `Named`. In the middle of an even number of them stands none. */
export function atPlace<T>(row: readonly T[], place: number): T | undefined {
	if (place === 0) return row.length % 2 ? row[(row.length - 1) / 2] : undefined;
	return row.at(place > 0 ? place - 1 : place);
}

/** The places a message names, outside of quotes, by what it calls them. */
export function readPlaces(message: string): Places {
	const text = plain(said(message.normalize("NFKC")))
		.replace(NO_COUNTS, " ")
		.replace(/(\d)\s*[-–—~〜]\s*(?=\d)/g, "$1 to ");
	return UNSPACED.test(text) ? readUnspaced(text) : readWords(text);
}
