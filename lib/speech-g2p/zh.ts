/**
 * Chinese text → Kokoro v1.0 phonemes, matching misaki's legacy ZHG2P
 * (misaki/zh.py + transcription.py, Apache-2.0; the table is from
 * pinyin-to-ipa, MIT) with pinyin-pro (MIT) in place of jieba + pypinyin.
 */
import { pinyin } from "pinyin-pro";

const zhSegmenter = typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter("zh", { granularity: "word" }) : null;
function zhWords(run: string): string[] {
	return zhSegmenter ? Array.from(zhSegmenter.segment(run), (x) => x.segment) : [...run];
}

// ── pinyin_to_ipa, first variant of each part (what misaki takes) ────────────
const INITIAL: Record<string, string> = {
	b: "p", c: "ʦʰ", ch: "ꭧʰ", d: "t", f: "f", g: "k", h: "x", j: "ʨ", k: "kʰ", l: "l", m: "m",
	n: "n", p: "pʰ", q: "ʨʰ", r: "ɻ", s: "s", sh: "ʂ", t: "tʰ", x: "ɕ", z: "ʦ", zh: "ꭧ",
};
const SYLLABIC: Record<string, string[]> = { hm: ["h", "m0"], hng: ["h", "ŋ0"], m: ["m0"], n: ["n0"], ng: ["ŋ0"] };
const INTERJECTION: Record<string, string[]> = { io: ["j", "ɔ0"], "ê": ["ɛ0"], er: ["ɚ0"], o: ["ɔ0"] };
const FINAL: Record<string, string[]> = {
	a: ["a0"], ai: ["ai̯0"], an: ["a0", "n"], ang: ["a0", "ŋ"], ao: ["au̯0"], e: ["ɤ0"], ei: ["ei̯0"],
	en: ["ə0", "n"], eng: ["ə0", "ŋ"], i: ["i0"], ia: ["j", "a0"], ian: ["j", "ɛ0", "n"], iang: ["j", "a0", "ŋ"],
	iao: ["j", "au̯0"], ie: ["j", "e0"], in: ["i0", "n"], iou: ["j", "ou̯0"], ing: ["i0", "ŋ"],
	iong: ["j", "ʊ0", "ŋ"], ong: ["ʊ0", "ŋ"], ou: ["ou̯0"], u: ["u0"], uei: ["w", "ei̯0"], ua: ["w", "a0"],
	uai: ["w", "ai̯0"], uan: ["w", "a0", "n"], uen: ["w", "ə0", "n"], uang: ["w", "a0", "ŋ"],
	ueng: ["w", "ə0", "ŋ"], uo: ["w", "o0"], o: ["w", "o0"], "ü": ["y0"], "üe": ["ɥ", "e0"],
	"üan": ["ɥ", "ɛ0", "n"], "ün": ["y0", "n"],
};
const AFTER_RETROFLEX: Record<string, string[]> = { i: ["ɻ̩0"] };
const AFTER_SIBILANT: Record<string, string[]> = { i: ["ɹ̩0"] };
const TONE: Record<number, string> = { 1: "˥", 2: "˧˥", 3: "˧˩˧", 4: "˥˩", 5: "" };

// pypinyin's strict initials/finals for a toneless syllable (ü written as v).
const INITIALS_BY_LENGTH = ["zh", "ch", "sh", "b", "p", "m", "f", "d", "t", "n", "l", "g", "k", "h", "j", "q", "x", "r", "z", "c", "s"];
function splitSyllable(py: string) {
	let s = py.replace(/v/g, "ü");
	let initial = "";
	for (const i of INITIALS_BY_LENGTH) if (s.startsWith(i)) { initial = i; break; }
	let fin = s.slice(initial.length);
	if (!initial) {
		// y/w spellings → strict finals
		if (s.startsWith("yu")) fin = "ü" + s.slice(2);
		else if (s.startsWith("yi")) fin = "i" + s.slice(2);
		else if (s.startsWith("y")) fin = "i" + s.slice(1);
		else if (s.startsWith("wu")) fin = "u" + s.slice(2);
		else if (s.startsWith("w")) fin = "u" + s.slice(1);
	}
	if (initial && "jqx".includes(initial) && fin.startsWith("u")) fin = "ü" + fin.slice(1);
	if (fin === "iu") fin = "iou";
	else if (fin === "ui") fin = "uei";
	else if (fin === "un") fin = "uen";
	return { initial, fin };
}

function syllableIpa(py: string): string | null {
	const m = py.match(/^([a-zü]+?)([0-5])?$/i);
	if (!m) return null;
	const normal = m[1].toLowerCase();
	const tone = TONE[m[2] && m[2] !== "0" ? +m[2] : 5];
	const tone0 = (parts: string[]) => parts.map((p) => p.replace("0", tone)).join("");
	if (INTERJECTION[normal]) return tone0(INTERJECTION[normal]);
	if (SYLLABIC[normal]) return tone0(SYLLABIC[normal]);
	const { initial, fin } = splitSyllable(normal);
	let finalParts: string[] | undefined;
	if (["zh", "ch", "sh", "r"].includes(initial) && AFTER_RETROFLEX[fin]) finalParts = AFTER_RETROFLEX[fin];
	else if (["z", "c", "s"].includes(initial) && AFTER_SIBILANT[fin]) finalParts = AFTER_SIBILANT[fin];
	else finalParts = FINAL[fin];
	if (!finalParts) return null;
	return (initial ? INITIAL[initial] : "") + tone0(finalParts);
}

function retone(p: string) {
	return p.replaceAll("˧˩˧", "↓").replaceAll("˧˥", "↗").replaceAll("˥˩", "↘").replaceAll("˥", "→")
		.replaceAll("ɻ̩", "ɨ").replaceAll("ɹ̩", "ɨ");
}

// ── cn2an.transform(text, "an2cn") for the forms speech meets ────────────────
const CN_DIGIT = "零一二三四五六七八九";
function intToCn(nStr: string) {
	const n = nStr.replace(/^0+(?=\d)/, "");
	if (n === "0") return "零";
	const units = ["", "十", "百", "千"];
	const big = ["", "万", "亿", "万亿"];
	const groups: string[] = [];
	for (let end = n.length; end > 0; end -= 4) groups.unshift(n.slice(Math.max(0, end - 4), end));
	let out = "";
	groups.forEach((g, gi) => {
		const bigUnit = big[groups.length - 1 - gi];
		let part = "", zero = false;
		const digits = g.padStart(4, "0");
		for (let i = 0; i < 4; i++) {
			const d = +digits[i];
			if (d === 0) { zero = part !== "" || out !== ""; continue; }
			if (zero) { part += "零"; zero = false; }
			part += CN_DIGIT[d] + units[3 - i];
		}
		if (part) out += part + bigUnit;
		else if (out && !out.endsWith("零")) zero = true;
	});
	// 一十 → 十 at the start (12 → 十二)
	return out.replace(/^一十/, "十");
}
const digitsCn = (s: string) => [...s].map((d) => CN_DIGIT[+d]).join("");
export function an2cn(text: string): string {
	return text
		.replace(/(\d+)(?=年)/g, (d) => digitsCn(d))
		.replace(/(\d+(?:\.\d+)?)%/g, (_, n: string) => `百分之${numCn(n)}`)
		.replace(/\d+(?:\.\d+)?/g, (n) => numCn(n));
}
function numCn(n: string) {
	const [i, f] = n.split(".");
	return intToCn(i) + (f ? "点" + digitsCn(f) : "");
}

function mapPunctuation(t: string) {
	return t.replaceAll("、", ", ").replaceAll("，", ", ").replaceAll("。", ". ").replaceAll("．", ". ")
		.replaceAll("！", "! ").replaceAll("：", ": ").replaceAll("；", "; ").replaceAll("？", "? ")
		.replaceAll("«", " “").replaceAll("»", "” ").replaceAll("《", " “").replaceAll("》", "” ")
		.replaceAll("「", " “").replaceAll("」", "” ").replaceAll("【", " “").replaceAll("】", "” ")
		.replaceAll("（", " (").replaceAll("）", ") ").trim();
}

function syllablesIpa(syl: string[]) {
	return syl.map((s) => {
		const ipa = syllableIpa(s);
		return ipa == null ? "" : retone(ipa);
	});
}

/**
 * @param english phonemizes embedded Latin text; misaki's legacy path leaves
 *   it as raw letters, which Kokoro cannot read.
 */
export function chinesePhonemes(text: string, english?: (latin: string) => string): string {
	if (!text.trim()) return "";
	const t = mapPunctuation(an2cn(text));
	let out = "";
	for (const seg of t.match(/[一-鿿]+|[^一-鿿]+/g) || []) {
		if (/[一-鿿]/.test(seg[0])) {
			// Pinyin for the whole run (polyphones read in context), then grouped into words.
			// Word boundaries from ICU (pinyin-pro's segment() only knows its
			// polyphone words and returns single characters otherwise).
			const words = zhWords(seg);
			const py = pinyin(seg, { toneType: "num", type: "array", v: true, toneSandhi: false }) as string[];
			// 一 changes tone before the next syllable (一个 yí gè, 一点 yì diǎn,
			// 一起 yì qǐ) unless it is part of a number (第一, 一月, 十一); 不 is
			// left alone, as misaki leaves it.
			const chars = [...seg];
			for (let c = 0; c < chars.length - 1; c++) {
				if (chars[c] !== "一" || py[c] !== "yi1") continue;
				if (c > 0 && /[第十百千万亿零一二三四五六七八九点]/.test(chars[c - 1])) continue;
				if (/[月日号年十百千万亿零一二三四五六七八九]/.test(chars[c + 1])) continue;
				// 一点五 is a decimal; 一点 alone is "a little"
				if (chars[c + 1] === "点" && /[零一二三四五六七八九]/.test(chars[c + 2] ?? "")) continue;
				const next = py[c + 1]?.match(/([1-5])$/)?.[1];
				if (next === "4") py[c] = "yi2";
				else if (next === "1" || next === "2" || next === "3") py[c] = "yi4";
			}
			const syl = syllablesIpa(py);
			let k = 0;
			out += words.map((w) => { const n = [...w].length; const part = syl.slice(k, k + n).join(""); k += n; return part; }).join(" ");
		} else if (english && /[A-Za-z]/.test(seg)) {
			const lead = seg.match(/^\s*/)?.[0] ?? "";
				const trail = seg.match(/\s*$/)?.[0] ?? "";
			out += `${lead || " "}${english(seg.trim())}${trail || " "}`;
		} else out += seg;
	}
	return out.replaceAll("̯", "").replace(/ +/g, " ").trim();
}
