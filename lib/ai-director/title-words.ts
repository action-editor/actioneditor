/**
 * The words on the titles of a signed-in person's open video, where a small model gets them wrong (Qwen3 4B,
 * 2026-12-30). For "Make both texts green" it wrote the words of the first on the second as well; for "Write Hello in
 * the middle" it wrote over the title; what was to stand "under the title" came when the title had gone.
 *
 * Pure. agent-loop.ts asks.
 */

import { looksIn } from "./asked-looks";
import { said } from "./phrasing";
import { saysOnly } from "./place-words";
import { whenIn } from "./stretch-of-time";
import { anyOf, languageCode, plain } from "./translate-request";
import { turnedRound } from "./turned-round";

const wordsOf = (request: string) => plain(said(request)).replace(/['’]/g, " ");

const number = (value: unknown, otherwise: number) => (typeof value === "number" && Number.isFinite(value) ? value : otherwise);
const rounded = (value: number) => Math.round(value * 1000) / 1000;

/** How much of a title's words the timeline shows (editor_state). */
export const SHOWN_LETTERS = 40;

const PLEASE = "[¡\\s]*(?:(?:please|now|then|ok(?:ay)?|can you|could you|por favor|s['’]il (?:te|vous) pla[iî]t|per favore)[,\\s]+)*";
const CHANGE = "change[zr]?|replace|swap|switch|rewrite|update|correct|cambia|reemplaza|sustituye|remplace[zr]?|sostituisci|mude|troque|substitua|altere";
/** What it is called before its words: "the title", "the text from". */
const CALLED = "(?:(?:the|my|el|la|le|il|o|a) )?(?:title|text|heading|headline|words?|line|t[ií]tulo|texto|titre|texte|titolo|testo)(?: (?:from|de|da))? ";
/** "Change X to Y", with X as `TITLE`, in each order of words. */
const CHANGES_IT = [
	`^${PLEASE}(?:${CHANGE})\\s+(?:${CALLED})?TITLE\\s+(?:to|with|into|for|by|a|por|con|en|par|avec|in|para|com)\\s+(?<words>.+)$`,
	"^\\s*TITLE\\s*(?:को|की जगह|के बजाय)\\s+(?<words>.+?)\\s*(?:में|से|कर|लिख)?\\s*(?:बदल|लिख|कर)\\S*(?: (?:दो|दें|दीजिए))?\\s*[।.!]*$",
	"^\\s*TITLEを\\s*(?<words>.+?)に(?:変え|変更し|直し|書き換え|し)て.{0,6}$",
	"^(?:请|請|帮我|幫我)?(?:把|将|將)\\s*TITLE\\s*(?:改成|改为|改為|换成|換成|替换成|替換成|替换为|替換為|变成|變成)\\s*(?<words>.+)$",
];

/** "Something shorter", "our website address", "more exciting". Written with a capital, "The" begins a title. */
const ABOUT_WORDS =
	/^(?:an?|the|some\w*|any\w*|our|my|your|his|her|their|one|more|less|un[ae]?|el|la|los|las|les?|algo|mis?|nuestr[oa]s?|más|menos|quelque|notre|mon|ma|plus|moins|uno|il|lo|qualcosa|nostr[oa]|mio|mia|più|meno|umas?|o|a|os|as|algum\w*|noss[oa]|meu|minha|mais|to|be|say|read)(?![\p{L}\p{M}])/u;
/** Of "72" nobody knows whether it is a size. */
const A_STYLE = /^(?:(?:title|sentence|upper|lower|camel)[ -]?case\b|\d+$)/i;
/** "もっと短いもの", "别的": Japanese and Chinese have no capital that tells the words from words about them. */
const ABOUT_WORDS_UNSPACED = /もっと|もう少し|何か|なにか|別の|違う|他の|より|みたい|大文字|小文字|太字|文字|更|別的|别的|其他|其它|一[些点點]|什么|什麼|大写|大寫|小写|小寫|粗体|粗體|[短长長]一?[い点點些的]/;
const UNSPACED = /^[\u3040-\u30ff\u4e00-\u9fff]/;
/**
 * Whether these are the words a title is to read, and not words about them: the title said "something shorter",
 * "Spanish" and "title case" (2026-12-30). When in doubt the model reads the message.
 */
function areTheWords(words: string, old: string): boolean {
	const parts = words.split(/\s+/);
	if (ABOUT_WORDS.test(words) || A_STYLE.test(words) || languageCode(words)) return false;
	// "Brazilian Portuguese".
	if (parts.length < 4 && parts.some((part) => part.length > 3 && languageCode(part))) return false;
	// "Winter sale, not the second one".
	if (/[,;.!?]\s+\p{Ll}/u.test(words)) return false;
	const longer = (text: string): string[] => plain(text).match(/[\p{L}\p{M}]{4,}|[\u3040-\u30ff\u4e00-\u9fff]{2}/gu) ?? [];
	if (UNSPACED.test(words)) return !ABOUT_WORDS_UNSPACED.test(words);
	return /^[\p{Lu}\p{N}$€£¥#@¡¿]/u.test(words) || longer(words).some((part) => longer(old).includes(part));
}

/**
 * "Change Summer sale to Winter sale", where one title reads "Summer sale": which one that is, and what it is to read.
 * Without the word "title" in it, that went to when the title begins (2026-12-30).
 */
export function namedByItsWords(request: string, titles: ReadonlyArray<{ id: string; kind?: string; text?: string }>): { id: string; words: string; toRead: boolean } | null {
	const said = request.normalize("NFC").trim();
	for (const { id, kind, text = "" } of titles) {
		const reads = text.normalize("NFC").trim();
		// Longer ones are not shown to their end.
		if (kind !== "text" || reads.length < 3 || text.length >= SHOWN_LETTERS || !said.toLowerCase().includes(reads.toLowerCase())) continue;
		if (titles.some((other) => other.id !== id && other.kind === "text" && other.text?.trim().toLowerCase() === reads.toLowerCase())) continue;
		const title = `["“„«「『'‘]?${reads.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")}["”“»」』'’]?`;
		const words = CHANGES_IT.map((form) => new RegExp(form.replace("TITLE", () => title), "iu").exec(said)?.groups?.words).find(Boolean);
		if (!words) continue;
		const bare = words.replace(/[,\s]+(?:please|por favor|per favore|s['’]il (?:te|vous) pla[iî]t)\s*[.!]*$/iu, "").trim();
		const quoted = /^["“„«「『'‘](.+)["”“»」』'’][.。!]?$/u.exec(bare)?.[1];
		if (!quoted && ONLY_LETTERS.test(plain(bare))) continue;
		// "Don't change Summer sale to Winter sale."
		if (turnedRound(said.slice(0, said.toLowerCase().indexOf(reads.toLowerCase())))) continue;
		return { id, words: quoted ?? (/[.。]$/.test(reads) ? bare : bare.replace(/(?<![.])[.。]$/, "")), toRead: quoted !== undefined || areTheWords(bare, reads) };
	}
	return null;
}

/**
 * The arguments of a change to a title without the words that stand on the timeline as it is: beside a colour or a
 * size they were copied, not asked for, and from a longer title only its beginning.
 */
export function withoutOldWords(args: Record<string, unknown>, request: string, onScreen: readonly string[]): Record<string, unknown> {
	const { text, ...rest } = args;
	if (typeof text !== "string" || Object.keys(rest).every((field) => field === "clipId")) return args;
	const words = text.trim();
	return !words || (onScreen.some((shown) => shown.trim() === words) && !request.includes(words)) ? rest : args;
}

const WRITES = new RegExp(
	[
		"^\\W*(?:(?:please|now|then|and|also|ok|can you|could you) )*(?:write|type)\\b",
		"^\\W*(?:(?:por favor|per favore|s il (?:te|vous) plait) )*(?:escrib[ea]\\w*|ecris|ecrivez|scriv[ia]\\w*|escrev[ae]\\w*)\\b",
		"लिख|書いて|書き込|入力して|^(?:请|請|帮我|幫我)?(?:在.*)?[写寫]",
	].join("|"),
	"u",
);
/** "Write a description", "write me a script", "write about the sale": what is to be written is told of, and not given. */
const TELLS_OF_THEM = new RegExp(
	`(?:write|type|escrib[ea]\\w*|ecris|ecrivez|scriv[ia]\\w*|escrev[ae]\\w*) (?:(?:me|us|it|down|up|out|about|an?|the|some\\w*|any\\w*|another|my|our|more|un|una|uno|une|um|uma|el|la|los|las|le|les|il|lo|gli|o|os|as|des?|du|del|algo|quelque|qualcosa|sobre|sur|su|nos|moi|mi|hashtags?|captions?|subtitles?)\\b|(?:in|at|on|over|under|en|sur|dans|au|a|nel\\w*|sul\\w*|no|na|em)\\b(?! \\p{L}+ (?:in|at|on)\\b))|[写寫](?:一|个|個|段|篇|点|點|些|出)`,
	"u",
);
const CHANGES_WORDS = new RegExp(
	[
		"\\b(?:change|make|edit|update|set|rewrite|have|let|get)\\b.*\\b(?:the|my|our|this|that|first|second|last)(?: \\w+)? (?:title|heading|headline|text)(?: to| so (?:that )?it)? (?:say|says|read|reads)\\b",
		"\\b(?:cambia|haz|pon|edita|actualiza)\\b.*\\b(?:el|mi|este)(?: \\w+)? (?:titulo|texto|encabezado)(?: para)? que diga\\b",
		"\\b(?:change[rz]?|fais|faites|modifie[rz]?|mets)\\b.*\\b(?:le|mon|ce)(?: \\w+)? (?:titre|texte) (?:pour qu il|afin qu il|qu il) dise\\b",
		"\\b(?:cambia|fai|modifica)\\b.*\\b(?:il|mio|questo)(?: \\w+)? (?:titolo|testo)(?: in modo)? (?:che|perche) dica\\b",
		"\\b(?:mude|faca|altere|troque)\\b.*\\b(?:o|meu|este)(?: \\w+)? (?:titulo|texto) (?:para dizer|para que diga|dizer)\\b",
		"(?:शीर्षक|टाइटल|टेक्स्ट) (?:को|में) .*(?:लिख|बदल)|(?:タイトル|見出し|テキスト)を.*に(?:変え|変更|書き換え|直し)|(?:标题|標題|文字|文本)(?:改成|改为|改為|换成|換成)",
	].join("|"),
	"u",
);
/** "Change the text to say Winter sale": it went to how long the title lasts. Not "make a title that says …". */
export const changesItsWords = (request: string): boolean => CHANGES_WORDS.test(wordsOf(request)) && !turnedRound(request);

const CAPITALS = "upper ?case|(?:in |to )?(?:caps|capitals?)(?: letters)?|block letters|mayusculas?|majuscules?|maiuscol[oaei]|maiuscul[ao]s?|caixa alta";
const SMALL = "lower ?case|small letters|minusculas?|minuscules?|minuscol[oaei]|minuscul[ao]s?|caixa baixa";
const UPPER = new RegExp(`\\b(?:${CAPITALS})\\b|बडे अक्षर|कैपिटल|अपरकेस|大文字|大写|大寫`, "gu");
const LOWER = new RegExp(`\\b(?:${SMALL})\\b|छोटे अक्षर|लोअरकेस|小文字|小写|小寫`, "gu");
/** "All caps" is one title in capitals, and not all titles. */
const ALL_LETTERS = new RegExp(`\\b(?:all|completely|entirely|tod[oa]s?|tout|tutt[oaie]|tudo)(?= (?:(?:in|en|em) )?(?:${CAPITALS}|${SMALL})\\b)`, "gu");
/** "Start each word with a capital". */
const SOME_LETTERS =
	/\b(?:first|each|every|primera?|cada|premiere|chaque|prima|ogni|primeira) (?:letters?|words?|letras?|palabras?|lettres?|mots?|letter[ae]|parol[ae]|palavras?)\b|\b(?:initials?|iniciales?|initiales?|inizial[ei]|iniciais|start|begin)\b|शब्द|पहल\p{M} अक्षर|頭文字|先頭|単語|首字母|单词|單詞/u;
const ADDS_A_TEXT =
	/\b(?:add|insert|create|new|another|an?ad[ei]\w*|agrega\w*|inserta|crea|nuev[oa]|ajoute\w*|insere\w*|cree|nouveau|aggiungi|inserisci|nuov[oa]|adicione|insira|crie|nov[oa])\b|जोड|नया|डाल|追加|新しい|入れて|添加|加入|插入|新/u;

const A_TYPO = anyOf(
	"typos?|mis ?spel\\w*|spell(?:ed|ing)|should (?:say|read)|supposed to (?:say|read)|errata|(?:error|falta) (?:de ortografia|ortografic[oa])|deberia decir|tendria que decir|fautes? (?:d orthographe|de frappe)|coquille|devrait dire|error[ei] di (?:battitura|ortografia)|refus[oi]|dovrebbe dire|erros? de (?:digitacao|ortografia)|deveria dizer",
	"टाइपो|स्पेलिंग|वर्तनी|誤字|スペル|つづり|错别字|錯別字|[打写寫拼]错|[打寫拼]錯|拼写|拼寫",
);
/** "Don't fix the typo", "the voiceover should say hello". */
const LEAVES_IT = /^[^\p{L}]*(?:please )?(?:do ?n ?t|do not|never|leave|ignore|no|ne|non|nao) |voice|narra|speaker|presenter|avatar|caption|subti|sous ?tit|sottotit|legend|\b(?:voz|voix|voce|locu\w*)\b|आवाज|कैप्शन|声|聲|ナレ|字幕|キャプション|配音|旁白/u;
/** "There's a typo, it should say Thursday not Friday": the title was moved to second 0 (Qwen 3.5 4B, 2026-12-31). */
export function namesATypo(request: string): boolean {
	const words = wordsOf(request);
	return A_TYPO.test(words) && !LEAVES_IT.test(words) && !ADDS_A_TEXT.test(words);
}

/** "把标题改成大写": what it is changed into are no new words. */
const INTO_LETTERS = /(?:改成|改为|改為|换成|換成|变成|變成|用)(?:全部?|都)?[大小][写寫](?:字母)?\W*$|[大小]文字に(?:変え|変更|直し|書き換え)|(?:बडे|छोटे) अक्षर\S* मे/u;
/** The same of "Change Summer sale to uppercase". */
const ONLY_LETTERS = new RegExp(`^(?:all )?(?:${CAPITALS}|${SMALL}|[大小][写寫](?:字母)?|[大小]文字|(?:बडे|छोटे) अक्षर\\S*)$`, "u");
/** A message as it reads without "all" in "all caps". */
export const withoutAllLetters = (request: string): string => plain(request).replace(ALL_LETTERS, " ");

/** "Remove the capital letters", "why is it in capitals" and "check the uppercase words" ask for none. */
const INTO_THEM = new RegExp(
	[
		`\\b(?:${[
			"make|turn|put|set|change|write|convert|switch|have|show|display|use|get|be|should",
			"haz|pon|poner|cambia\\w*|convierte|escribe|pasa|muestra|usa",
			"rends|mets|mettez|mettre|change[rz]?|converti[st]?|ecris|passe[rz]?|transforme[rz]?|affiche[rz]?",
			"rendi|metti|scrivi|trasforma|mostra|cambia",
			"deixe|coloque|mude|escreva|transforme|converta|passe|ponha|use|troque",
		].join("|")})\\b`,
		"अक्षर\\S* मे|[大小]文字[にで]|(?:成|为|為|用|全部?|都)[大小][写寫]|[大小][写寫](?:显示|顯示)",
	].join("|"),
	"u",
);
const LETTERS_ALONE = new RegExp(
	`(?:बडे|छोटे) अक्षर\\S*|${UPPER.source}|${LOWER.source}|${INTO_THEM.source}|\\b(?:letters?|letras?|lettres?|lettere|completely|entirely|into?|as|text ?box)\\b|(?:कर|बदल|लिख|बना|दिखा)\\S*|(?:दो|दें|दीजिए|मे|में)(?![\\p{L}\\p{M}])|変え|変更|直し|書き?|表示|改|变|變|换|換|写|寫|显示|顯示|字母`,
	"gu",
);

/**
 * "Make both titles uppercase": which letters, and whether that is all it asks. Each title keeps its own words: the
 * model wrote those of both on each of them (Qwen 3.5 4B and Qwen3 4B, 2026-12-30). Null where new words are written.
 * `shown`: what the titles read, for "Change Summer sale to uppercase".
 */
export function otherLetters(request: string, shown: readonly string[] = []): { letters: "upper" | "lower"; alone: boolean } | null {
	const words = wordsOf(request);
	const [upper, lower] = [UPPER, LOWER].map((pattern) => words.search(pattern) >= 0);
	if (upper === lower || SOME_LETTERS.test(words) || ADDS_A_TEXT.test(words) || said(request) !== request.trim() || (changesItsWords(request) && !INTO_LETTERS.test(words)) || writesNewWords(request)) return null;
	if (turnedRound(request) || !INTO_THEM.test(words)) return null;
	const order = shown.reduce((left, text) => (text.trim().length > 2 ? left.replace(plain(text.trim()), " title ") : left), plain(request));
	return { letters: upper ? "upper" : "lower", alone: saysOnly(order, LETTERS_ALONE) };
}

export const inLetters = (text: string, letters: "upper" | "lower"): string => (letters === "upper" ? text.toUpperCase() : text.toLowerCase());

const A_TEXT_THERE =
	/\b(?:titles?|headings?|headlines?|texts?|captions?|subtitles?|words?|letters?|it|again|instead|titul\w*|text[oie]s?|testi|encabezado\w*|titre\w*|titol\w*|palabras?|letras?|mots?|lettres?|parol[ae]|lettere|palavras?)\b|शीर्षक|टाइटल|टेक्स्ट|कैप्शन|タイトル|見出し|テキスト|字幕|文字|标题|標題|文本/u;

const GIVEN = /["“„«「『]|(?:[Ww]rite|[Tt]ype|[Ee]scrib[ea]|[ÉEée]cri[st]|[ÉEée]crivez|[Ss]crivi|[Ss]criva|[Ee]screv[ae])\s+(?:[\p{Lu}\p{N}$€£¥#@¡¿])/u;
/**
 * "Write Hello in the middle of the screen": new words, with no title named that they could be for. They are in quotes,
 * begin with a capital, or have their place in the picture: "Write a description for this video" is another matter.
 */
export function writesNewWords(request: string): boolean {
	const words = wordsOf(request);
	const quoted = said(request) !== request.trim();
	return WRITES.test(words) && !A_TEXT_THERE.test(words) && !turnedRound(request) && (quoted || !TELLS_OF_THEM.test(words)) && (GIVEN.test(request) || looksIn(request).has("place"));
}

const UNDER = new RegExp(
	[
		"\\b(?:under(?:neath)?|below|beneath) (?:(?:the|my|our|this|that) )?(?:\\w+ )?(?:title|heading|headline|text|it)\\b",
		"\\b(?:debajo|abajo) del? (?:\\w+ )?(?:titulo|texto|encabezado)\\b",
		"\\b(?:sous|dessous) (?:(?:le|du|la|de) )?(?:\\w+ )?(?:titre|texte)\\b",
		"\\bsotto (?:(?:il|al|lo) )?(?:\\w+ )?(?:titolo|testo)\\b",
		"\\b(?:abaixo|embaixo|debaixo) d[oa] (?:\\w+ )?(?:titulo|texto)\\b",
		"(?:शीर्षक|टाइटल|टेक्स्ट) के नीचे|(?:タイトル|見出し|テキスト|文字)の(?:すぐ)?下|(?:标题|標題|文字|文本)的?正?(?:下|底下)",
	].join("|"),
	"u",
);
const OVER = new RegExp(
	UNDER.source
		.replace("under(?:neath)?|below|beneath", "above|over|on top of")
		.replace("debajo|abajo", "encima|arriba")
		.replace("sous|dessous", "dessus")
		.replace("sotto", "sopra")
		.replace("abaixo|embaixo|debaixo", "acima|cima")
		.replace("के नीचे", "के ऊपर")
		.replace("の(?:すぐ)?下", "の(?:すぐ)?上")
		.replace("(?:下|底下)", "上"),
	"u",
);

/** When something is to be seen, in any way: "at 5 seconds", "at the end", "on the last clip", "after the logo". */
const SAYS_WHEN = new RegExp(
	[
		`\\d|\\b(?:${[
			"start(?:s|ing)?|begin(?:s|ning)?|open(?:s|ing)|end(?:s|ing)?|intro|outro|clos(?:e|es|ing)|first|last|second|third|fourth|fifth|before|after|during|while|when|once|until|till|from|throughout|whole|entire|all|every|clips?|videos?|photos?|pictures?|images?|shots?|scenes?|slides?|logo|then|next|later|halfway",
			"principio|inicio|comienzo|final|fin|primer[oa]?|ultim[oa]|segund[oa]|tercer[oa]?|antes|despues|durante|mientras|cuando|hasta|desde|todo|toda|escenas?|fotos?|imagen(?:es)?",
			"debut|fin|premier|premiere|derniere?|deuxieme|troisieme|avant|apres|pendant|quand|jusqu|des|depuis|tout|toute|plans?",
			"inizio|fine|prim[oa]|second[oa]|terz[oa]|prima|dopo|durante|mentre|quando|fino|tutt[oa]|scen[ae]|immagin[ie]",
			"comeco|fim|primeir[oa]|terceir[oa]|depois|enquanto|ate|tod[oa]|cenas?|clipes?|imagem|imagens",
		].join("|")})\\b`,
		"शुरू|आखिर|अंत|पहल|दूसर|तीसर|बाद|दौरान|जब|तक|पूरे|क्लिप|वीडियो|फोटो|最初|最後|始め|はじめ|終わり|前|後|間|まで|から|全体|クリップ|動画|写真|画像|开头|開頭|结尾|結尾|开始|開始|结束|結束|第|最后|最後|之前|之后|之後|期间|直到|全程|整个|整個|片段|视频|視頻|影片|图片|圖片|照片",
	].join("|"),
	"u",
);
/** "Add it after the video", "on a black screen at the end": behind the last clip then. */
const BEHIND_IT = /\b(?:after|black|blank|empty|despues|negr[oa]|apres|noire?|dopo|ner[oa]|depois|pret[oa]|extra|own)\b|बाद|काल|後に|黒|之后|之後|黑/;

/**
 * The arguments of a new text, at the time the message says. Where it says none: from where the playhead stands, as
 * with the editor's own button, and no longer than the video. The model wrote the end of the video or 14 seconds of 18,
 * and five seconds from there; for "at 8 seconds" eight seconds from the fourth on (Qwen3 4B, 2026-12-30). A length that
 * nobody named and nobody can read is none: "at the end" came with 0.7 seconds (live, 2026-12-31).
 */
export function seenInTheVideo(args: Record<string, unknown>, request: string, { playhead, duration, here }: { playhead: number; duration: number; here: boolean }): Record<string, unknown> {
	if (!(duration > 0)) return args;
	const order = request.replace(String(args.text ?? ""), " ");
	const words = wordsOf(order);
	const { start: at, lasts } = whenIn(order);
	if (at !== undefined && at < duration) {
		const written = number(args.duration, 5);
		// The one number of the message, written down as how long.
		return { ...args, start: at, duration: rounded(lasts ?? Math.min(written === at ? 5 : written, duration - at)) };
	}
	if (/\d/.test(words)) return args;
	const written = number(args.duration, 5);
	const long = Math.min(written < 1 ? 5 : written, duration);
	let start = here || !SAYS_WHEN.test(words) ? playhead : number(args.start, playhead);
	// Nothing is left of the video there, and the text would stand on black.
	if (start > duration - 1 && !BEHIND_IT.test(words)) start = Math.max(0, duration - long);
	return { ...args, start: rounded(start), duration: start < duration ? rounded(Math.min(long, duration - start)) : long };
}

/** The parts of what `editor_get_clip` answers for a title that are read here. */
export interface TitleNow {
	text?: unknown;
	startTime?: unknown;
	duration?: unknown;
	style?: { fontSize?: unknown };
	transform?: { position?: { x?: unknown; y?: unknown }; scale?: unknown };
}

/** 1 under a title, -1 over it, 0 when the message puts the new text beside none. */
export function besideATitle(request: string): 1 | -1 | 0 {
	const words = wordsOf(request);
	return UNDER.test(words) ? 1 : OVER.test(words) ? -1 : 0;
}

const LINE = 1.2;

/** The arguments of a new text that stands under or over a title: there, and for as long as the title is seen. */
export function placedBeside(args: Record<string, unknown>, request: string, title: TitleNow, frame: { width: number; height: number }): Record<string, unknown> {
	const side = besideATitle(request);
	if (!side) return args;
	const { position, scale } = title.transform ?? {};
	const times = typeof scale === "object" ? number((scale as { x?: unknown } | null)?.x, 1) : number(scale, 1);
	const size = number(title.style?.fontSize, 48) * times;
	const words = String(title.text ?? "");
	const lines = words.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil((line.length * size * 0.55) / (frame.width * 0.9))), 0);
	// The size editor_add_text gives a text of its own.
	const own = Math.min(frame.width, frame.height) * 0.056;
	const y = number(position?.y, 0.5) + (side * ((lines * size * LINE) / 2 + (own * LINE) / 2 + own * 0.25)) / frame.height;
	// "… under the title at 5 seconds": the time is the person's own.
	const timed = /\d/.test(said(request).replace(String(args.text ?? ""), " "));
	return {
		...args,
		x: number(position?.x, 0.5),
		y: Math.round(Math.min(0.96, Math.max(0.04, y)) * 1000) / 1000,
		...(timed ? {} : { start: number(title.startTime, 0), duration: number(title.duration, 5) }),
	};
}
