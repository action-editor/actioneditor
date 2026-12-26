/**
 * English text → Kokoro v1.0 phonemes without eSpeak NG (GPL).
 *
 * Words come from misaki's own lexicons (Apache-2.0: the us_/gb_ gold and
 * silver files Kokoro's English was labelled with), looked up with misaki's
 * rules (misaki/en.py: special cases, -s/-ed/-ing stems, stress). A word in
 * neither lexicon falls back to HeadTTS's en-us module (MIT): its CMUdict
 * dictionary, then its letter-to-sound rules. There is no part-of-speech
 * tagger, so a word with several readings ("read", "live") takes misaki's
 * DEFAULT reading.
 */

import { splitStuckDigits, unitWords } from "./stuck-digits";

export type Lexicon = Record<string, string | Record<string, string | null> | null>;

/** HeadTTS `Language` instance (en-us), dictionary loaded or empty. */
export type FallbackLanguage = { generate(word: string): { phonemes: string[] } };

const PRIMARY = "ˈ";
const SECONDARY = "ˌ";
const VOWELS = new Set("AIOQWYaiuæɑɒɔəɛɜɪʊʌᵻ");
const US_TAUS = new Set("AIOWYiuæɑəɛɪɹʊʌ");

/** misaki Lexicon.grow_dictionary: add the capitalised / lower-case twin. */
export function growLexicon(d: Lexicon): Lexicon {
	const e: Lexicon = {};
	for (const [k, v] of Object.entries(d)) {
		if (k.length < 2) continue;
		const cap = k[0].toUpperCase() + k.slice(1).toLowerCase();
		if (k === k.toLowerCase()) {
			if (k !== cap) e[cap] = v;
		} else if (k === cap) e[k.toLowerCase()] = v;
	}
	return { ...e, ...d };
}

function restress(ps: string): string {
	const chars = [...ps];
	const ips: Array<[number, string]> = chars.map((p, i) => [i, p]);
	for (let i = 0; i < chars.length; i++) {
		if (chars[i] !== PRIMARY && chars[i] !== SECONDARY) continue;
		const j = chars.findIndex((v, k) => k >= i && VOWELS.has(v));
		if (j >= 0) ips[i] = [j - 0.5, chars[i]];
	}
	return ips
		.sort((a, b) => a[0] - b[0])
		.map(([, p]) => p)
		.join("");
}

/** misaki apply_stress. */
function applyStress(ps: string | null, stress?: number): string | null {
	if (ps == null || stress == null) return ps;
	const hasP = ps.includes(PRIMARY);
	const hasS = ps.includes(SECONDARY);
	const anyVowel = [...ps].some((c) => VOWELS.has(c));
	if (stress < -1) return ps.replaceAll(PRIMARY, "").replaceAll(SECONDARY, "");
	if (stress === -1 || ((stress === 0 || stress === -0.5) && hasP)) {
		return ps.replaceAll(SECONDARY, "").replaceAll(PRIMARY, SECONDARY);
	}
	if ((stress === 0 || stress === 0.5 || stress === 1) && !hasP && !hasS) return anyVowel ? restress(SECONDARY + ps) : ps;
	if (stress >= 1 && !hasP && hasS) return ps.replaceAll(SECONDARY, PRIMARY);
	if (stress > 1 && !hasP && !hasS) return anyVowel ? restress(PRIMARY + ps) : ps;
	return ps;
}

const NOT_VOWEL_AHEAD = "(?![aeiouæɑɒɔəɛɜɪʊʌAIOQWYᵻ])";
/** CMUdict (American) phonemes → misaki's British conventions. */
function usToGb(ps: string): string {
	let s = ps.replace(/O/g, "Q").replace(/ɾ/g, "t");
	for (const [from, to] of [
		["ɜɹ", "ɜː"],
		["əɹ", "ə"],
		["ɑɹ", "ɑː"],
		["ɔɹ", "ɔː"],
		["ɪɹ", "ɪə"],
		["ɛɹ", "ɛə"],
		["ʊɹ", "ʊə"],
	]) {
		s = s.replace(new RegExp(from + NOT_VOWEL_AHEAD, "g"), to);
	}
	return s;
}

// ── Text clean-up ───────────────────────────────────────────────────────────
const ABBREV: Record<string, string> = {
	"dr.": "doctor",
	"mr.": "mister",
	"mrs.": "missus",
	"ms.": "miz",
	"st.": "street",
	"ave.": "avenue",
	"jr.": "junior",
	"sr.": "senior",
	"vs.": "versus",
	"etc.": "et cetera",
	"e.g.": "for example",
	"i.e.": "that is",
	"no.": "number",
	"approx.": "approximately",
};
const CURRENCY: Record<string, [string, string, string, string]> = {
	$: ["dollar", "dollars", "cent", "cents"],
	"£": ["pound", "pounds", "penny", "pence"],
	"€": ["euro", "euros", "cent", "cents"],
};
const SCALE: Record<string, string> = { k: "thousand", m: "million", mm: "million", b: "billion", bn: "billion", t: "trillion", tn: "trillion" };
const sayUnits = unitWords({
	kg: ["one kilogram", "kilograms"],
	mg: ["one milligram", "milligrams"],
	km: ["one kilometer", "kilometers"],
	cm: ["one centimeter", "centimeters"],
	mm: ["one millimeter", "millimeters"],
	ml: ["one milliliter", "milliliters"],
	ft: ["one foot", "feet"],
	lb: ["one pound", "pounds"],
	lbs: ["one pound", "pounds"],
	oz: ["one ounce", "ounces"],
	px: ["one pixel", "pixels"],
	ms: ["one millisecond", "milliseconds"],
	sec: ["one second", "seconds"],
	secs: ["one second", "seconds"],
	min: ["one minute", "minutes"],
	mins: ["one minute", "minutes"],
	h: ["one hour", "hours"],
	hr: ["one hour", "hours"],
	hrs: ["one hour", "hours"],
	fps: ["one frame per second", "frames per second"],
	mph: ["one mile per hour", "miles per hour"],
	"km/h": ["one kilometer per hour", "kilometers per hour"],
	hz: ["one hertz", "hertz"],
	khz: ["one kilohertz", "kilohertz"],
	mhz: ["one megahertz", "megahertz"],
	ghz: ["one gigahertz", "gigahertz"],
});
const ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const DIGIT_WORD = ["oh", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

function under1000(n: number): string {
	const out: string[] = [];
	if (n >= 100) {
		out.push(ONES[Math.floor(n / 100)], "hundred");
		n %= 100;
		if (n) out.push("and");
	}
	if (n >= 20) out.push(TENS[Math.floor(n / 10)] + (n % 10 ? `-${ONES[n % 10]}` : ""));
	else if (n > 0 || !out.length) out.push(ONES[n]);
	return out.join(" ");
}
export function numberWords(n: number): string {
	if (n === 0) return "zero";
	const out: string[] = [];
	for (const [v, name] of [
		[1e12, "trillion"],
		[1e9, "billion"],
		[1e6, "million"],
		[1e3, "thousand"],
	] as const) {
		if (n >= v) {
			out.push(under1000(Math.floor(n / v)), name);
			n %= v;
		}
	}
	if (n) out.push(n < 100 && out.length ? `and ${under1000(n)}` : under1000(n));
	return out.join(" ");
}
function yearWords(n: number): string {
	if (n >= 2000 && n < 2010) return numberWords(n);
	const hi = Math.floor(n / 100);
	const lo = n % 100;
	if (lo === 0) return `${under1000(hi)} hundred`;
	return `${under1000(hi)} ${lo < 10 ? `oh ${ONES[lo]}` : under1000(lo)}`;
}
const ORDINAL: Record<string, string> = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };
function ordinalWords(n: number): string {
	const parts = numberWords(n).split(/([ -])/);
	let last = parts.pop() ?? "";
	last = ORDINAL[last] ?? (last.endsWith("y") ? `${last.slice(0, -1)}ieth` : `${last}th`);
	return [...parts, last].join("");
}
function pluralWords(w: string): string {
	return w.replace(/(\w+)$/, (x) => (x.endsWith("y") ? `${x.slice(0, -1)}ies` : `${x}s`));
}

/** A picture's or a screen's number in pairs, as a year is read: 1080 → ten eighty, 720 → seven twenty. */
function pairWords(digits: string): string {
	return digits.length > 2 && +digits % 100 ? yearWords(+digits) : numberWords(+digits);
}
/** 3D, 4K, MP4, 1920x1080, 60fps, $10k: numbers with letters against them, each written so that the rules below read it. */
function numbersInWords(text: string): string {
	return splitStuckDigits(
		sayUnits(text)
			.replace(/([$£€]\d+(?:\.\d+)?)([kmbt]|\s?(?:mm|bn|tn))\b/gi, (_, money: string, scale: string) => `${money} ${SCALE[scale.trim().toLowerCase()]}`)
			.replace(/\b\d{1,5}(?:\s?[x×]\s?\d{1,5})+(?!\d)/g, (m) =>
				m
					.split(/\s?[x×]\s?/)
					.map((d) => (d.length > 2 ? `${pairWords(d)} ` : d))
					.join(" by "),
			)
			.replace(/\b(\d{3,4})([pi])\b/gi, (_, n: string, scan: string) => `${pairWords(n)} ${scan.toUpperCase()}`),
		// Written small or alone, A is the article; CO is the word "co".
		(letters) => (/^a$/i.test(letters) ? "[[ˈA]]" : /^[CNS]O$/.test(letters) ? [...letters].join(" ") : letters.toUpperCase()),
		/^\d+(?:st|nd|rd|th|ers)$|^\d{2,4}s$/i,
	);
}

/** Times, money, decimals, abbreviations, numbers → words. */
export function normalizeEnglish(text: string): string {
	let s = ` ${text} `;
	// 5pm, 10 AM → p.m. and a.m., which are letters below
	s = s.replace(/(\d)\s?([ap])m\b/gi, "$1 $2.m.");
	// 10:30 → 10 30, 9:05 → 9 oh 5, 10:00 → 10 o'clock
	s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => (m === "00" ? `${h} o'clock` : m.startsWith("0") ? `${h} oh ${m[1]}` : `${h} ${m}`));
	// a.m. / p.m. as letters (an inline phoneme token)
	s = s.replace(/\b([ap])\.?\s?m\.(?=\W)/gi, (_, x: string) => (x.toLowerCase() === "a" ? " [[ˌAˈɛm]] " : " [[pˌiˈɛm]] "));
	s = numbersInWords(s);
	// $4.5 million → 4.5 million dollars
	s = s.replace(/([$£€])(\d+(?:\.\d+)?)\s?(thousand|million|billion|trillion)\b/gi, (_, c: string, n, scale) => `${n} ${scale} ${CURRENCY[c][1]}`);
	// $19.99 → 19 dollars and 99 cents
	s = s.replace(/([$£€])(\d+(?:,\d{3})*)(?:\.(\d{2}))?\b/g, (_, c: string, whole: string, frac?: string) => {
		const [one, many, sub1, subN] = CURRENCY[c];
		const n = whole.replace(/,/g, "");
		let out = `${n} ${n === "1" ? one : many}`;
		if (frac && frac !== "00") out += ` and ${+frac} ${+frac === 1 ? sub1 : subN}`;
		return out;
	});
	// 4.5 → 4 point five (each fractional digit)
	s = s.replace(/\b(\d+)\.(\d+)\b/g, (_, a, b: string) => `${a} point ${[...b].map((d) => DIGIT_WORD[+d]).join(" ")}`);
	s = s.replace(/%/g, " percent").replace(/&/g, " and ").replace(/\+/g, " plus ").replace(/@/g, " at ");
	s = s.replace(/(^|\s)([A-Za-z]{1,6}\.(?:[A-Za-z]\.)?)(?=\s|,)/g, (m, pre, tok: string) => {
		const full = ABBREV[tok.toLowerCase()];
		return full ? pre + full : m;
	});
	// 49ers → 49 ers
	s = s.replace(/\b(\d+)(ers)\b/g, "$1 $2");
	// 1990s / 90's → nineteen nineties
	s = s.replace(/\b(\d{2,4})['’]?s\b/g, (_, n: string) => pluralWords(+n >= 1000 ? yearWords(+n) : numberWords(+n)));
	s = s.replace(/\b(\d+)(st|nd|rd|th)\b/gi, (_, n) => ordinalWords(+n));
	s = s.replace(/\b(\d{1,3}(?:,\d{3})+|\d+)\b/g, (m: string, _x, off: number, str: string) => {
		const n = +m.replace(/,/g, "");
		const next = str.slice(off + m.length).match(/^\s*([a-z]+)/i)?.[1]?.toLowerCase();
		if (m.length === 4 && n >= 1100 && n < 2100 && next !== "dollars" && next !== "people") return yearWords(n);
		if (m.length > 15) return [...m.replace(/,/g, "")].map((d) => ONES[+d]).join(" ");
		return numberWords(n);
	});
	return s.trim().replace(/\s+/g, " ");
}

// ── Lookup ──────────────────────────────────────────────────────────────────
export type EnglishG2POptions = {
	british?: boolean;
	gold: Lexicon;
	silver: Lexicon;
	/** HeadTTS en-us Language: CMUdict then letter-to-sound rules. */
	fallback: FallbackLanguage;
};

export function createEnglishG2P(opts: EnglishG2POptions): (text: string) => string {
	const british = !!opts.british;
	const golds = growLexicon(opts.gold);
	const silvers = growLexicon(opts.silver);
	const has = (w: string) => Object.hasOwn(golds, w) || Object.hasOwn(silvers, w);

	const isKnown = (w: string) => has(w) || (w.length === 1 && /^[A-Za-z]$/.test(w)) || (w === w.toUpperCase() && Object.hasOwn(golds, w.toLowerCase()));
	function lookup(word: string, stress?: number): string | null {
		let w = word;
		if (w === w.toUpperCase() && !Object.hasOwn(golds, w)) w = w.toLowerCase();
		let ps = Object.hasOwn(golds, w) ? golds[w] : Object.hasOwn(silvers, w) ? silvers[w] : null;
		if (ps && typeof ps === "object") ps = ps.DEFAULT ?? null;
		return applyStress(typeof ps === "string" ? ps : null, stress);
	}
	const plural = (stem: string | null) => {
		if (!stem) return null;
		const l = stem.at(-1) ?? "";
		if ("ptkfθ".includes(l)) return `${stem}s`;
		if ("szʃʒʧʤ".includes(l)) return `${stem}${british ? "ɪ" : "ᵻ"}z`;
		return `${stem}z`;
	};
	const past = (stem: string | null) => {
		if (!stem) return null;
		const l = stem.at(-1) ?? "";
		if ("pkfθʃsʧ".includes(l)) return `${stem}t`;
		if (l === "d") return `${stem}${british ? "ɪ" : "ᵻ"}d`;
		if (l !== "t") return `${stem}d`;
		if (british || stem.length < 2) return `${stem}ɪd`;
		if (US_TAUS.has(stem.at(-2) ?? "")) return `${stem.slice(0, -1)}ɾᵻd`;
		return `${stem}ᵻd`;
	};
	const gerund = (stem: string | null) => {
		if (!stem) return null;
		if (british) {
			if ("əː".includes(stem.at(-1) ?? "")) return null;
		} else if (stem.length > 1 && stem.at(-1) === "t" && US_TAUS.has(stem.at(-2) ?? "")) return `${stem.slice(0, -1)}ɾɪŋ`;
		return `${stem}ɪŋ`;
	};
	function stems(w: string): string | null {
		if (w.length >= 3 && w.endsWith("s")) {
			let stem: string | null = null;
			if (!w.endsWith("ss") && isKnown(w.slice(0, -1))) stem = w.slice(0, -1);
			else if ((w.endsWith("'s") || (w.length > 4 && w.endsWith("es") && !w.endsWith("ies"))) && isKnown(w.slice(0, -2))) stem = w.slice(0, -2);
			else if (w.length > 4 && w.endsWith("ies") && isKnown(`${w.slice(0, -3)}y`)) stem = `${w.slice(0, -3)}y`;
			if (stem) return plural(lookup(stem));
		}
		if (w.length >= 4 && w.endsWith("d")) {
			let stem: string | null = null;
			if (!w.endsWith("dd") && isKnown(w.slice(0, -1))) stem = w.slice(0, -1);
			else if (w.length > 4 && w.endsWith("ed") && !w.endsWith("eed") && isKnown(w.slice(0, -2))) stem = w.slice(0, -2);
			if (stem) return past(lookup(stem));
		}
		if (w.length >= 5 && w.endsWith("ing")) {
			let stem: string | null = null;
			if (w.length > 5 && isKnown(w.slice(0, -3))) stem = w.slice(0, -3);
			else if (isKnown(`${w.slice(0, -3)}e`)) stem = `${w.slice(0, -3)}e`;
			else if (w.length > 5 && /([bcdgklmnprstvxz])\1ing$|cking$/.test(w) && isKnown(w.slice(0, -4))) stem = w.slice(0, -4);
			if (stem) return gerund(lookup(stem, 0.5));
		}
		return null;
	}
	/** Acronym spelled letter by letter (misaki get_NNP). */
	function spell(w: string): string | null {
		const ps = [...w].map((c) => lookup(c.toUpperCase()));
		if (ps.some((p) => p == null)) return null;
		const joined = applyStress(ps.join(""), 0) ?? "";
		const i = joined.lastIndexOf(SECONDARY);
		return i < 0 ? joined : joined.slice(0, i) + PRIMARY + joined.slice(i + 1);
	}
	function fallbackWord(w: string): string {
		let ps = opts.fallback.generate(w).phonemes.join("").trim();
		if (!/[ˈˌ]/.test(ps)) ps = applyStress(ps, 2) ?? ps;
		return british ? usToGb(ps) : ps;
	}
	function lexical(w: string): string | null {
		const lw = w.toLowerCase();
		let ww = w;
		if (w.length > 1 && w !== lw && !has(w) && has(lw)) ww = lw;
		if (isKnown(ww)) {
			const ps = lookup(ww);
			if (ps) return ps;
		}
		if (ww.endsWith("'") && isKnown(ww.slice(0, -1))) return lookup(ww.slice(0, -1));
		return stems(ww) ?? (ww !== lw ? stems(lw) : null);
	}
	function word(w: string, nextVowel: boolean | undefined): string {
		const lw = w.toLowerCase();
		if (lw === "a") return w === "A" && nextVowel === undefined ? "ˈA" : "ɐ";
		if (lw === "an") return "ɐn";
		if (w === "I") return "ˌI";
		if (lw === "to") return nextVowel === undefined ? (lookup("to") ?? "tu") : nextVowel ? "tʊ" : "tə";
		if (lw === "in") return nextVowel === undefined ? "ˈɪn" : "ɪn";
		if (lw === "the") return nextVowel ? "ði" : "ðə";
		if (lw === "point") return lookup("point", -2) ?? "pYnt";
		// Without a tagger the lexicon's DEFAULT is the noun; the verb is far commoner.
		if (lw === "lives") return "lˈɪvz";
		const direct = lexical(w);
		if (direct) return direct;
		// Acronyms: GPT, NASA-style words the lexicon lacks are spelled out
		if (w.length >= 2 && w.length <= 5 && w === w.toUpperCase() && /^[A-Z]+$/.test(w)) {
			const sp = spell(w);
			if (sp) return sp;
		}
		// CamelCase: ChatGPT → Chat + GPT, TikTok → Tik + Tok
		const parts = w.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+(?:'[a-z]+)?/g);
		if (parts && parts.length > 1 && parts.join("") === w) return parts.map((p) => word(p, undefined)).join("");
		return fallbackWord(w);
	}

	return function phonemize(text: string): string {
		const clean = normalizeEnglish(text);
		const toks = clean.match(/\[\[[^\]]+\]\]|[A-Za-z]+(?:['’][A-Za-z]+)*'?|[,.!?;:—…"“”()]/g) || [];
		const words = toks.map((t) => t.replace(/’/g, "'"));
		const cache = new Map<number, string>();
		const phon = (i: number, nextVowel: boolean | undefined) => word(words[i], nextVowel);
		const out: string[] = [];
		for (let i = 0; i < words.length; i++) {
			const t = words[i];
			if (t.startsWith("[[")) {
				out.push(t.slice(2, -2));
				continue;
			}
			if (!/[A-Za-z]/.test(t)) {
				out.push(t);
				continue;
			}
			// Does the next word start with a vowel sound? ("the apple" → ði)
			let nextVowel: boolean | undefined;
			const j = words.findIndex((x, k) => k > i && /[A-Za-z]|^\[\[/.test(x));
			if (j > 0 && !/[.!?]/.test(words.slice(i + 1, j).join(""))) {
				let np = cache.get(j);
				if (np == null) {
					np = words[j].startsWith("[[") ? words[j].slice(2) : phon(j, undefined);
					cache.set(j, np);
				}
				const first = [...np].find((c) => c !== PRIMARY && c !== SECONDARY);
				nextVowel = first ? VOWELS.has(first) : false;
			}
			out.push(phon(i, nextVowel));
		}
		let ps = out.join(" ");
		// misaki's last step for Kokoro v1.0: flap t as T, glottal stop as t
		if (!british) ps = ps.replaceAll("ɾ", "T").replaceAll("ʔ", "t");
		return ps
			.replace(/ ([,.!?;:…”)])/g, "$1")
			.replace(/([“(]) /g, "$1")
			.replace(/\s+/g, " ")
			.trim();
	};
}
