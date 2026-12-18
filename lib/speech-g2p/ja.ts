/**
 * Japanese text → Kokoro v1.0 phonemes, matching misaki's default JAG2P
 * ("cutlet" mode: misaki/cutlet.py, Apache-2.0, adapted from polm/cutlet,
 * MIT) with kuromoji.js (Apache-2.0, IPADIC) in place of MeCab + UniDic.
 * ja-table.json is cutlet's Hepburn table as misaki ships it.
 */
import TABLE_JSON from "./ja-table.json";

const TABLE: Record<string, string> = TABLE_JSON;

/** The parts of a kuromoji token this module reads. */
export type KuromojiToken = {
	surface_form: string;
	pos: string;
	word_type: string;
	reading?: string;
	pronunciation?: string;
};
export type KuromojiTokenizer = { tokenize(text: string): KuromojiToken[] };

// ── Numbers → hiragana (misaki's num2kana for whole numbers) ─────────────────
const DIGIT: string[] = ["", "いち", "に", "さん", "よん", "ご", "ろく", "なな", "はち", "きゅう"];
const HUNDRED: Record<number, string> = { 1: "ひゃく", 3: "さんびゃく", 6: "ろっぴゃく", 8: "はっぴゃく" };
const THOUSAND: Record<number, string> = { 1: "せん", 3: "さんぜん", 8: "はっせん" };
function under10000(n: number, insideBig: boolean) {
	const th = Math.floor(n / 1000), h = Math.floor((n % 1000) / 100), t = Math.floor((n % 100) / 10), o = n % 10;
	let s = "";
	if (th) s += th === 1 && insideBig ? "いっせん" : THOUSAND[th] ?? DIGIT[th] + "せん";
	if (h) s += HUNDRED[h] ?? DIGIT[h] + "ひゃく";
	if (t) s += (t === 1 ? "" : DIGIT[t]) + "じゅう";
	if (o) s += DIGIT[o];
	return s;
}
export function numberKana(str: string): string {
	let n = Number(str.replace(/^0+(?=\d)/, ""));
	if (!Number.isFinite(n) || str.length > 9) return str;
	if (n === 0) return "ゼロ";
	const oku = Math.floor(n / 1e8), man = Math.floor((n % 1e8) / 1e4), rest = n % 1e4;
	let s = "";
	if (oku) s += under10000(oku, false) + "おく";
	if (man) s += under10000(man, true) + "まん";
	if (rest) s += under10000(rest, oku > 0 || man > 0);
	return s;
}

// ── cutlet ───────────────────────────────────────────────────────────────────
const SUTEGANA = new Set("ゃゅょぁぃぅぇぉ");
const ODORI = new Set("〃々ゝゞヽ");
const kata2hira = (s: string) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const EXT: Record<string, string> = { "ㇰ": "ク", "ㇱ": "シ", "ㇲ": "ス", "ㇳ": "ト", "ㇴ": "ヌ", "ㇵ": "ハ", "ㇶ": "ヒ", "ㇷ": "フ", "ㇸ": "ヘ", "ㇹ": "ホ", "ㇺ": "ム", "ㇻ": "ラ", "ㇼ": "リ", "ㇽ": "ル", "ㇾ": "レ", "ㇿ": "ロ" };
function addDakuten(k: string) {
	const i = "かきくけこさしすせそたちつてとはひふへほ".indexOf(k);
	return i < 0 ? null : "がぎぐげござじずぜぞだぢづでどばびぶべぼ"[i];
}

function normalize(text: string) {
	let t = text.replace(/[〜～](?=\d)/g, "から");
	for (const [k, v] of Object.entries(EXT)) t = t.replaceAll(k, v);
	t = t.normalize("NFKC"); // also full-width Latin → ASCII, half-width kana → full
	return t;
}

function singleMapping(pk: string | undefined, kk: string, nk: string | undefined): string {
	if (ODORI.has(kk)) {
		if ("ゝヽ".includes(kk)) return pk || "";
		if ("ゞヾ".includes(kk)) { if (!pk) return ""; const v = addDakuten(pk); return v ? TABLE[v] : ""; }
		return "";
	}
	if (pk && TABLE[pk + kk] !== undefined) return TABLE[pk + kk];
	if (nk && TABLE[kk + nk] !== undefined) return "";
	if (nk && SUTEGANA.has(nk)) {
		if (kk === "っ") return "";
		return (TABLE[kk] ?? "").slice(0, -1) + (TABLE[nk] ?? "");
	}
	if (SUTEGANA.has(kk)) return "";
	if (kk === "ー") return "ː";
	if (kk === "っ") return "ʔ";
	if (kk === "ん") {
		const t = nk ? TABLE[nk] : undefined;
		if (t) {
			if ("mpb".includes(t[0])) return "m";
			if ("kɡ".includes(t[0])) return "ŋ";
			if (t.startsWith("ɲ") || t.startsWith("ʨ") || t.startsWith("ʥ")) return "ɲ";
			if ("ntdɾz".includes(t[0])) return "n";
		}
		return "ɴ";
	}
	return TABLE[kk] ?? "";
}

const ROW: Record<string, string> = {};
for (const [v, row] of Object.entries({ a: "あかがさざただなはばぱまやらわゃ", i: "いきぎしじちぢにひびぴみり", u: "うくぐすずつづぬふぶぷむゆるゅ", e: "えけげせぜてでねへべぺめれ", o: "おこごそぞとどのほぼぽもよろょ" }))
	for (const k of row) ROW[k] = v;
const SAME: Record<string, string> = { a: "あ", i: "い", u: "う", e: "え", o: "お" };
function lengthen(hira: string) {
	let out = "";
	for (const c of hira) {
		const prev = out.at(-1);
		const v = prev ? ROW[prev] : undefined;
		if (v && (c === SAME[v] || (v === "e" && c === "い") || (v === "o" && c === "う"))) out += "ー";
		else out += c;
	}
	return out;
}

const isAscii = (s: string) => [...s].every((c) => c.charCodeAt(0) < 0x80);
const isKatakana = (s: string) => /^[゠-ヿー]+$/.test(s);
const isSymbol = (tok: KuromojiToken) => tok.pos === "記号" || /^[\p{P}\p{S}]+$/u.test(tok.surface_form);

// ── Counters after a number ──────────────────────────────────────────────────
const DAYS: Record<number, string> = {
	1: "ついたち", 2: "ふつか", 3: "みっか", 4: "よっか", 5: "いつか", 6: "むいか", 7: "なのか",
	8: "ようか", 9: "ここのか", 10: "とおか", 14: "じゅうよっか", 20: "はつか", 24: "にじゅうよっか",
};
const MONTH: Record<number, string> = { 4: "しがつ", 7: "しちがつ", 9: "くがつ" };
const HOUR: Record<number, string> = { 4: "よじ", 7: "しちじ", 9: "くじ" };
const PEOPLE: Record<number, string> = { 1: "ひとり", 2: "ふたり" };
/** Last digit → sound change before ふん/ほん/かい/こ/さい (1, 6, 8, 10 geminate). */
function geminate(n: number, plain: string, small: string, voiced?: string): string {
	const base = numberKana(String(n));
	const last = n % 10;
	if (n % 10 === 0 && n >= 10) return `${base.slice(0, -1)}っ${small}`; // じゅう → じゅっ
	if (last === 1) return `${base.slice(0, -1)}っ${small}`; // いち → いっ
	if (last === 6) return `${base.slice(0, -1)}っ${small}`; // ろく → ろっ
	if (last === 8) return `${base.slice(0, -1)}っ${small}`; // はち → はっ
	if (last === 3 && voiced) return base + voiced;
	return base + plain;
}
function counterReading(n: number, counter: string): string | null {
	const kana = numberKana(String(n));
	switch (counter) {
		case "月":
			return n >= 1 && n <= 12 ? (MONTH[n] ?? `${kana}がつ`) : null;
		case "日":
			return DAYS[n] ?? `${kana}にち`;
		case "時":
			return n <= 24 ? (HOUR[n] ?? `${kana}じ`) : null;
		case "人":
			return PEOPLE[n] ?? (n === 4 ? "よにん" : `${kana}にん`);
		case "分":
			return n % 10 === 3 || n % 10 === 4 ? `${kana}ぷん` : geminate(n, "ふん", "ぷん");
		case "本":
			return geminate(n, "ほん", "ぽん", "ぼん");
		case "回":
		case "階":
			return geminate(n, "かい", "かい");
		case "個":
			return geminate(n, "こ", "こ");
		case "歳":
		case "才":
			return n === 20 ? "はたち" : geminate(n, "さい", "さい");
		case "円":
			return n % 10 === 4 && n % 100 !== 14 ? `${kana.slice(0, -2)}よえん` : `${kana}えん`;
		case "年":
			return `${kana}ねん`;
		case "秒":
			return `${kana}びょう`;
		case "枚":
			return `${kana}まい`;
		case "%":
		case "％":
			return `${kana}ぱーせんと`;
		default:
			return null;
	}
}

type Word = { surface: string; hira: string; type: number; pos: string };

/**
 * @param english phonemizes embedded Latin text; misaki leaves it as raw
 *   letters, which Kokoro cannot read.
 */
export function japanesePhonemes(tokenizer: KuromojiTokenizer, text: string, english?: (latin: string) => string): string {
	if (!text) return "";
	const words: Word[] = tokenizer.tokenize(normalize(text)).map((t) => {
		const known = t.word_type === "KNOWN";
		const pron = t.pronunciation && t.pronunciation !== "*" ? t.pronunciation : t.reading && t.reading !== "*" ? t.reading : t.surface_form;
		let type = 0;
		if (/^\s+$/.test(t.surface_form)) type = 1;
		else if (isSymbol(t)) type = 3;
		else if (known || isKatakana(t.surface_form) || /^[぀-ゟ]+$/.test(t.surface_form)) type = 6;
		return { surface: t.surface_form, hira: lengthen(kata2hira(pron)), type, pos: t.pos };
	});
	// Digits → kana (after tokenizing, so the kana is never split mid-syllable);
	// adjacent digit tokens read as one number.
	for (let i = 0; i < words.length; i++) {
		if (!/^\d+$/.test(words[i].surface)) continue;
		let j = i + 1;
		while (j < words.length && /^\d+$/.test(words[j].surface)) j++;
		const digits = words.slice(i, j).map((w) => w.surface).join("");
		words.splice(i, j - i, { surface: digits, hira: lengthen(numberKana(digits)), type: 6, pos: "名詞" });
		// A counter after the number takes its counting reading (11月 がつ, not つき).
		const next = words[i + 1];
		const reading = next && counterReading(+digits, next.surface);
		if (reading != null) {
			words.splice(i, 2, { surface: digits + next.surface, hira: lengthen(reading), type: 6, pos: "名詞" });
		}
	}
	// ましょう / でしょう / だろう: the volitional う after an o-row syllable is a long vowel.
	for (let i = words.length - 1; i > 0; i--) {
		const w = words[i], prev = words[i - 1];
		if (w.surface === "う" && w.pos === "助動詞" && ROW[prev.hira.at(-1) ?? ""] === "o") {
			prev.surface += w.surface; prev.hira += "ー"; words.splice(i, 1);
		}
	}
	const out: Array<{ s: string; space: boolean }> = [];
	for (const w of words) {
		let roma: string;
		if (isAscii(w.surface) && w.type !== 6) roma = english && /[A-Za-z]/.test(w.surface) ? english(w.surface) : w.surface;
		else if (w.type === 3) roma = [...w.surface].map((c) => TABLE[c] ?? c).join("");
		else if (w.type !== 6) roma = "";
		else roma = [...w.hira].map((c, i, a) => singleMapping(a[i - 1], c, a[i + 1])).join("");
		const tok = { s: roma, space: true };
		const po = out[out.length - 1];
		if ("「『«".includes(w.surface) || (roma && "([".includes(roma))) {
			if (po) po.space = true;
		} else if ("」』»".includes(w.surface) || (roma && "]).,?!:".includes(roma))) {
			if (po) po.space = false;
		} else if (roma === " ") tok.space = false;
		out.push(tok);
	}
	let ps = out.map((t) => t.s.replaceAll("っ", "") + (t.space ? " " : "")).join("");
	ps = ps.trim().replace(/\s+/g, " ").replaceAll("(", "«").replaceAll(")", "»");
	ps = ps.replace(/(?<![!",.:;?»—…”]) (?=ʔ)|(?<=ʔ) (?!["«“])/g, "");
	return ps;
}
