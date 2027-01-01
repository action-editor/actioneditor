/**
 * "Translate the title into Spanish", read without a model: which words on the
 * timeline, and into which language. Every model tried in the browser lost
 * this one (2026-12-30). Some took it for a question, some translated the title
 * and never put it there.
 *
 * Only a message made of nothing else is settled here, in the languages the app
 * speaks: every word has to be known. One that wants more ("… and make it red")
 * goes to the model, and `translateInPlace` completes the arguments it writes.
 *
 * Pure. The `translate` tool finds the clips and changes them
 * (guest-tools.ts → services/timeline-translate.ts); translate-turn.ts runs it.
 */

import { TRANSLATE_LANGS } from "../browser-ai/translate-models";
import { LOCALES } from "../i18n/locales";
import { asksHow, politeOrder, said } from "./phrasing";

/** Words of the timeline by name, as the `translate` tool takes them beside clip ids. */
export const TIMELINE_WORDS = ["title", "text", "captions", "everything"] as const;
export type TimelineWords = (typeof TIMELINE_WORDS)[number];

export interface TranslateRequest {
	/** Empty: "translate it", "translate into Spanish". */
	words: TimelineWords[];
	/** Two-letter code, also of a language that cannot be translated here: the tool says so by name. */
	target: string;
	source?: string;
}

/** Lower case, without accents and without the dot under Hindi letters: "Español" and "espanol" are one word. */
export function plain(text: string): string {
	return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f\u093c]/g, "").normalize("NFC");
}

export const list = (words: string): string[] => plain(words).split(/\s+/).filter(Boolean);
/** The words of a message, without those it quotes. */
export const saidWords = (request: string): string => plain(said(request)).replace(/['’]/g, " ");
/** One of these words. The last list is of scripts without spaces, or whose endings vary: it is found inside words. */
export const anyOf = (...lists: string[]): RegExp => new RegExp(`(?<![\\p{L}\\p{N}])(?:${lists.slice(0, -1).join("|")})(?![\\p{L}\\p{N}])|${lists.at(-1)}`, "u");

const TRANSLATE = list(
	`translate traduce traducir traduzca traduceme traduis traduire traduisez traduci tradurre traduca traduza traduzir traduz
	अनुवाद ट्रांसलेट 翻訳 訳して 訳し 翻译 翻譯 译 譯`,
);
/** They mean it beside a language: "Put the title in Spanish". */
const PUT = list(
	`put set change turn make switch convert pon poner ponga cambia cambiar cambie pasa mets mettre mettez passe metti mettere
	coloque coloca ponha poe mude muda बदलो बदलें बदल にして 変えて 変更 改成 改为 改為 换成 換成`,
);
const TITLE = list("title heading headline titulo encabezado titre titolo शीर्षक टाइटल हेडिंग हेडलाइन タイトル 見出し 标题 標題");
const TEXT = list(
	`text texts words wording titles headings headlines texto textos titulos palabras texte textes titres testo testi titoli parole palavras
	टेक्स्ट पाठ शब्द शब्दों テキスト 文字 文章 テロップ 文本 文案`,
);
const CAPTIONS = list(
	`captions subtitles subtitulos leyendas soustitres legendes sottotitoli didascalie legendas
	कैप्शन कैप्शंस सबटाइटल सबटाइटल्स उपशीर्षक 字幕 キャプション`,
);
const ALL = list("all everything todo todos todas tout tous toutes tutto tutti tutte tudo सब सभी 全部 すべて 全て 所有");
/** Before the language it is translated from; after it in Hindi and Japanese. */
const FROM = list("from del desde de dal dall du depuis do 从 從 由");
const FROM_AFTER = list("से から");
/** Where the words are. Alone ("translate the video") it may mean what is said in it. */
const PLACE = list(
	`video clip timeline project screen canvas template proyecto pantalla projet ecran progetto schermo clipe projeto tela
	वीडियो क्लिप स्क्रीन 動画 ビデオ クリップ 画面 视频 視頻 影片 画面`,
);
/** "A title in Spanish", "a Spanish title": a new one, beside the words that only put things. */
const ONE = list("a an un una une uno um uma");
/** Words that change nothing. */
const FILLER = list(
	`the a an my our your this that these those it its them of in into to on please can could would will you for me us now just also so and ok
	okay hey hi hello language version here only kindly instead whole brazilian european
	el la los las mi mis su sus un una al en este esta estos estas estan por favor puedes podrias puede podria lo y e que idioma ahora
	le les l mon ma mes ce cet cette ces au aux vers des d une s il te vous plait peux tu pouvez pourrais pourriez et langue maintenant
	gli i mio mia miei mie questo questa questi queste di dei della degli allo alla per favore puoi potresti puo lingua versione ora
	o os as meu minha meus minhas estes para pra em no na da dos das pode poderia voce versao agora
	का को के की में पर और करें करो कर कीजिए कीजिये करके दो दें दीजिए दीजिये कृपया प्लीज इस यह मेरे मेरी मेरा अपने भाषा सकते हैं हो क्या आप
	してください して下さい てください て下さい お願いします お願い してほしい てほしい できますか この その して します を に へ の は が も と で て し 上 中 版 か
	请 請 帮我 幫我 可以 能不能 能 把 将 將 成 为 為 到 的 这个 這個 里 裡 都 一下 吧 吗 嗎 你 我 给 給 和 与 及 语言`,
);

/** Languages people ask for. Only TRANSLATE_LANGS can be translated in a browser. */
const ASKED = [...TRANSLATE_LANGS, ..."de ko ar ru nl tr pl vi th id sv el he uk cs da fi no ro hu ur bn ta te mr ms fil fa ca".split(" ")];
const ALSO_CALLED: Record<string, string> = { mandarin: "zh", castellano: "es", tagalog: "fil", हिंदी: "hi", इंग्लिश: "en", 汉语: "zh", 漢語: "zh", 中国语: "zh", 简体中文: "zh" };

let names: Map<string, string> | null = null;

/** What the languages are called in every language of the app, and in their own. */
function languageNames(): Map<string, string> {
	if (names) return names;
	const found = new Map<string, string>();
	const add = (name: string | undefined, code: string) => {
		const word = plain(name ?? "");
		if (word && word !== code && !/\s/.test(word)) found.set(word, code);
	};
	for (const code of ASKED) {
		for (const locale of [...LOCALES, code]) {
			const name = new Intl.DisplayNames([locale], { type: "language" }).of(code);
			add(name, code);
			// 英语 is also written 英語 and 英文.
			if (name?.endsWith("语")) for (const end of ["語", "文"]) add(`${name.slice(0, -1)}${end}`, code);
		}
	}
	for (const [name, code] of Object.entries(ALSO_CALLED)) add(name, code);
	names = found;
	return found;
}

/** The code of a language given by code or by name ("es", "es-MX", "Spanish", "español"), as models give either. Empty when it is neither. */
const LETTERS_OF = [/[\u3040-\u30ff]/gu, /\p{Script=Han}/gu, /\p{Script=Devanagari}/gu, /\p{Script=Latin}/gu];
/** 0 Japanese, 1 Chinese, 2 Hindi, 3 the languages with Latin letters. A few words in quotes, or a file's name, are not what it is written in. */
function lettersOf(text: string): number {
	const [kana, ...others] = LETTERS_OF.map((letters) => (said(text).match(letters) ?? []).length);
	const most = Math.max(...others);
	return kana > 1 ? 0 : most ? others.indexOf(most) + 1 : -1;
}
/** "ちょっと暗いかも" was answered in Chinese (Qwen3 4B, 2026-12-31). English is what a model falls back to, and is let through. */
export function inOtherLetters(message: string, sentence: string): boolean {
	const [asked, told] = [lettersOf(message), lettersOf(sentence)];
	return told >= 0 && told < 3 && asked >= 0 && asked !== told;
}

export function languageCode(value: unknown): string {
	const said = typeof value === "string" ? value.trim() : "";
	const code = /^([a-z]{2,3})(?:[-_][a-z0-9]+)*$/i.exec(said)?.[1].toLowerCase() ?? "";
	return languageNames().get(plain(said)) ?? (ASKED.includes(code) ? code : "");
}

const NO_SPACES = /[\u3040-\u30ff\u4e00-\u9fff]/;
let cutter: RegExp | null = null;

/** The words of a message. Japanese and Chinese are cut by the words known here; null when something is left over. */
function wordsOf(text: string): string[] | null {
	const message = plain(text).replace(/sous-titre/g, "soustitre");
	if (!NO_SPACES.test(message)) return message.split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
	if (!cutter) {
		const known = [...languageNames().keys(), ...TRANSLATE, ...PUT, ...TITLE, ...TEXT, ...CAPTIONS, ...ALL, ...FROM, ...FROM_AFTER, ...PLACE, ...FILLER];
		cutter = new RegExp(known.filter((w) => NO_SPACES.test(w)).sort((a, b) => b.length - a.length).join("|"), "g");
	}
	const packed = message.replace(/[\s\p{P}\p{S}]+/gu, "");
	const cut = packed.match(cutter) ?? [];
	return cut.join("").length === packed.length ? cut : null;
}

interface Reading {
	says: "translate" | "put" | null;
	words: TimelineWords[];
	target?: string;
	source?: string;
	/** Nothing in the message is unknown, and it is about words that are there already. */
	whole: boolean;
}

function read(words: readonly string[]): Reading {
	const languages = languageNames();
	const has = (set: readonly string[]) => words.some((w) => set.includes(w));
	const spoken = words.flatMap((word, i) => {
		const code = languages.get(word);
		if (!code) return [];
		const from = FROM.includes(words[i - 1]) || (["l", "el", "lo", "o"].includes(words[i - 1]) && FROM.includes(words[i - 2])) || FROM_AFTER.includes(words[i + 1]);
		return [{ code, from }];
	});
	const known = [TRANSLATE, PUT, TITLE, TEXT, CAPTIONS, ALL, FROM, FROM_AFTER, PLACE, FILLER];
	const isNamed = (word: string | undefined) => word !== undefined && [TITLE, TEXT, CAPTIONS].some((set) => set.includes(word));
	const aNewOne = words.some((w, i) => ONE.includes(w) && (isNamed(words[i + 1]) || (languages.has(words[i + 1] ?? "") && isNamed(words[i + 2]))));
	const [target, other] = spoken.length === 2 && spoken[0].from ? [spoken[1], spoken[0]] : spoken;
	const named: TimelineWords[] = [];
	// "The title text" is the title; "the title and the text" is all of it.
	const both = has(TITLE) && has(TEXT) && has(list("and y e et und और と 和 与 及"));
	if (has(TEXT) && (!has(TITLE) || both)) named.push("text");
	else if (has(TITLE)) named.push("title");
	if (has(CAPTIONS)) named.push("captions");
	if ((named.includes("text") && named.includes("captions")) || (!named.length && has(ALL))) named.splice(0, 2, "everything");
	return {
		says: has(TRANSLATE) ? "translate" : has(PUT) ? "put" : null,
		words: named,
		...(target && (spoken.length === 1 || other.from) ? { target: target.code } : {}),
		...(spoken.length === 2 && other.from ? { source: other.code } : {}),
		whole:
			spoken.length > 0 &&
			spoken.length < 3 &&
			!(aNewOne && !has(TRANSLATE)) &&
			!(named.length === 0 && has(PLACE)) &&
			words.every((w) => languages.has(w) || known.some((set) => set.includes(w))),
	};
}

/** The words and the language of a message that is nothing but a translation of what is on the timeline, or null. */
export function detectTranslateRequest(message: string): TranslateRequest | null {
	const text = message.trim();
	// Quotes hold words of their own: "Translate "good morning" into Spanish".
	if (!text || text.length > 200 || /["“”„«»「」『』]/.test(text)) return null;
	// "Can you translate captions?" and "Can I translate the title?" ask what can be done.
	if (asksHow(text) || /^(do|does|did)\b/i.test(text) || (/^(can|could|will|would) (you|we)\b/i.test(text) && !politeOrder(text))) return null;
	const words = wordsOf(text);
	if (!words) return null;
	const said = read(words);
	if (!said.says || !said.whole || !said.target || said.source === said.target) return null;
	// "Make it Spanish" may mean anything; "translate it into Spanish" does not.
	if (said.says === "put" && !said.words.length) return null;
	return { words: said.words, target: said.target, ...(said.source ? { source: said.source } : {}) };
}

/** What a request without a model can work on: the names for the tool, or null when the timeline has no such words. */
export function wordsOnTimeline(words: readonly TimelineWords[], there: { texts: number; captions: number }): TimelineWords[] | null {
	if (!words.length) {
		if (there.texts === 1 && there.captions === 0) return ["text"];
		return there.texts === 0 && there.captions > 0 ? ["captions"] : null;
	}
	const missing = words.some((w) => (w === "captions" ? !there.captions : w === "everything" ? !there.texts && !there.captions : !there.texts));
	return missing ? null : [...words];
}

/** Text as it is compared: a clip's, which `editor_state` prints only the start of, and the one a model copied. */
const PRINTED = 40;
const compared = (text: unknown): string => (typeof text === "string" ? text.replace(/\s+/g, " ").replace(/[….]+$/, "").trim().toLowerCase() : "");

/**
 * The arguments of `translate` as a model wrote them, aimed at the timeline when
 * the message wants the words there changed. A model hands over the words of a
 * clip and then has to put the answer back itself, which none of the small ones
 * did. "What is the title in Spanish?" keeps its answer in words.
 */
export function translateInPlace(
	args: Record<string, unknown>,
	message: string,
	rows: ReadonlyArray<{ id: string; text?: string }>,
	/** The one the person means where there are several (pointed-at.ts). Without it the tool finds one by its size. */
	title?: string,
): Record<string, unknown> {
	const rowsReading = (words: string) => rows.filter((row) => compared(row.text) && compared(row.text?.slice(0, PRINTED)) === compared(words.slice(0, PRINTED)));
	const named = (Array.isArray(args.clipIds) ? args.clipIds : [args.clipIds]).filter((id): id is string => typeof id === "string" && id.trim() !== "");
	// A clip named by what it reads.
	if (named.length) return { ...args, clipIds: named.flatMap((id) => (rows.some((row) => row.id === id) ? [id] : rowsReading(id).map((row) => row.id).concat(id).slice(0, 1))) };
	if (asksHow(message)) return args;
	const words = wordsOf(message) ?? message.match(cutter ?? /$^/g) ?? [];
	const said = read(words);
	if (!said.says || (said.says === "put" && !said.target)) return args;
	const text = compared(args.text);
	const same = text ? rowsReading(text) : [];
	const { text: _text, clipIds: _none, ...rest } = args;
	if (same.length) return { ...rest, clipIds: same.map((row) => row.id) };
	// "title" is the name of a clip, not words to translate.
	const isName = (wordsOf(text) ?? [""]).every((w) => [TITLE, TEXT, CAPTIONS, ALL, FILLER].some((set) => set.includes(w)));
	// Words the person wrote themselves are theirs to have translated; any others were made up for the clip the message names.
	if (!said.words.length || (text && !isName && compared(message).includes(text))) return args;
	return { ...rest, clipIds: said.words.map((name) => (name === "title" ? (title ?? name) : name)) };
}
