/**
 * Spanish text → Kokoro v1.0 phonemes, without eSpeak NG.
 *
 * Kokoro's Spanish voices were trained on eSpeak NG's Spanish (misaki's
 * EspeakG2P, Castilian: θ for c/z), so this aims at the same phoneme
 * conventions, written from Spanish spelling rules and checked against
 * eSpeak's output in tests only; no eSpeak code or data is used or shipped.
 *
 * Spelling → sounds, syllables and stress word by word; then, across the
 * whole phrase, b/d/g soften to β/ð/ɣ except after a pause or a nasal, and n
 * takes the place of the next consonant (un banco → um bˈanko).
 */

import { byLetterNames, splitStuckDigits, unitWords } from "./stuck-digits";

// ── Numbers ──────────────────────────────────────────────────────────────────
const UNITS = ["cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece", "catorce", "quince", "dieciséis", "diecisiete", "dieciocho", "diecinueve", "veinte", "veintiuno", "veintidós", "veintitrés", "veinticuatro", "veinticinco", "veintiséis", "veintisiete", "veintiocho", "veintinueve"];
const TENS = ["", "", "", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
const HUNDREDS = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos", "seiscientos", "setecientos", "ochocientos", "novecientos"];

function under1000(n: number): string {
	if (n === 100) return "cien";
	const out: string[] = [];
	if (n >= 100) {
		out.push(HUNDREDS[Math.floor(n / 100)]);
		n %= 100;
	}
	if (n >= 30) out.push(TENS[Math.floor(n / 10)] + (n % 10 ? ` y ${UNITS[n % 10]}` : ""));
	else if (n > 0) out.push(UNITS[n]);
	return out.join(" ");
}
/** Cardinal number in words ("uno" before a noun is left to the caller). */
export function spanishNumber(n: number): string {
	if (!Number.isFinite(n) || n < 0) return String(n);
	if (n === 0) return "cero";
	const out: string[] = [];
	const millions = Math.floor(n / 1e6);
	const thousands = Math.floor((n % 1e6) / 1000);
	const rest = n % 1000;
	if (millions) out.push(millions === 1 ? "un millón" : `${under1000(millions).replace(/uno$/, "un")} millones`);
	if (thousands) out.push(thousands === 1 ? "mil" : `${under1000(thousands).replace(/uno$/, "un")} mil`);
	if (rest) out.push(under1000(rest));
	return out.join(" ");
}

const CURRENCY: Record<string, [string, string]> = { "€": ["euro", "euros"], $: ["dólar", "dólares"], "£": ["libra", "libras"] };

const sayUnits = unitWords({ kg: ["un kilo", "kilos"], km: ["un kilómetro", "kilómetros"], cm: ["un centímetro", "centímetros"], h: ["una hora", "horas"], min: ["un minuto", "minutos"] });
const sayLetters = byLetterNames("a, be, ce, de, e, efe, ge, hache, i, jota, ka, ele, eme, ene, o, pe, cu, erre, ese, te, u, uve, uve doble, equis, i griega, zeta");

export function normalizeSpanish(text: string): string {
	let s = ` ${text} `;
	// 10:30, 10h30 → 10 y 30
	s = s.replace(/\b(\d{1,2})[:h](\d{2})\b/g, (_, h, m) => (m === "00" ? `${+h} en punto` : `${+h} y ${+m}`));
	// Money before or after the number: 25 €, $25, 4,99 €
	const money = (n: string, c: string) => {
		const [one, many] = CURRENCY[c];
		const [whole, frac] = n.split(/[,.](?=\d{1,2}$)/);
		let out = `${whole} ${whole.replace(/\./g, "") === "1" ? one : many}`;
		if (frac && +frac) out += ` con ${+frac}`;
		return out;
	};
	s = s.replace(/([$€£])\s?(\d[\d.]*(?:,\d{1,2})?)/g, (_, c, n) => money(n, c));
	s = s.replace(/(\d[\d.]*(?:,\d{1,2})?)\s?([$€£])/g, (_, n, c) => money(n, c));
	s = s.replace(/(\d)\s?%/g, "$1 por ciento");
	s = splitStuckDigits(sayUnits(s), sayLetters);
	// Thousands with a dot (1.500) or a space; decimals with a comma (4,5)
	s = s.replace(/\b(\d{1,3}(?:[.\s]\d{3})+)\b(?![,.]\d)/g, (m) => m.replace(/[.\s]/g, ""));
	s = s.replace(/\b(\d+),(\d+)\b/g, (_, a, b: string) => `${spanishNumber(+a)} coma ${b.length <= 2 ? spanishNumber(+b) : [...b].map((d) => UNITS[+d]).join(" ")}`);
	s = s.replace(/\b(\d+)\.(\d+)\b/g, (_, a, b: string) => `${spanishNumber(+a)} punto ${[...b].map((d) => UNITS[+d]).join(" ")}`);
	s = s.replace(/\b\d+\b/g, (m) => (m.length > 9 ? [...m].map((d) => UNITS[+d]).join(" ") : spanishNumber(+m)));
	s = s.replace(/&/g, " y ").replace(/@/g, " arroba ").replace(/\+/g, " más ");
	return s.trim().replace(/\s+/g, " ");
}

// ── Words ────────────────────────────────────────────────────────────────────
const PRIMARY = "ˈ";
const SECONDARY = "ˌ";
const STRONG = new Set("aeoáéóíú");
const ACCENTED: Record<string, string> = { á: "a", é: "e", í: "i", ó: "o", ú: "u" };
const PLAIN_VOWEL = new Set("aeiouáéíóúü");
/** Consonant pairs that begin a syllable together. */
const ONSET_PAIRS = new Set(["pɾ", "bɾ", "tɾ", "dɾ", "kɾ", "ɡɾ", "fɾ", "pl", "bl", "kl", "ɡl", "fl"]);

/** Unstressed in eSpeak's Spanish: articles, clitics, most prepositions and conjunctions. */
const UNSTRESSED = new Set([
	"el", "la", "los", "las", "lo", "le", "les", "me", "te", "se", "nos", "os", "mi", "mis", "tu", "tus", "su", "sus",
	"de", "del", "a", "al", "en", "con", "por", "sin", "y", "e", "o", "u", "ni", "que", "si",
]);
/** Function words eSpeak gives a secondary stress. */
const SECONDARY_WORDS = new Set([
	"pero", "donde", "cuando", "como", "nuestro", "nuestra", "nuestros", "nuestras", "vuestro", "vuestra", "para", "porque",
	"desde", "hasta", "entre", "sobre", "hacia", "según", "mientras", "aunque", "cuanto", "cuanta",
]);
/** Words whose spelling misleads the rules. */
const LEXICON: Record<string, string> = {
	méxico: "mˈɛxiko",
	mexicano: "mexikˈano",
	mexicana: "mexikˈana",
	texas: "tˈexas",
	oaxaca: "waxˈaka",
	hay: "ˈI",
	muy: "mˈuj",
};

type Seg = { p: string; vowel: boolean; strong?: boolean; accent?: boolean; letter?: string };

/** Spelling → sound segments (vowels kept as letters for the syllable pass). */
function spell(word: string): Seg[] {
	const w = word.toLowerCase();
	const out: Seg[] = [];
	const C = (p: string) => out.push({ p, vowel: false });
	for (let i = 0; i < w.length; i++) {
		const c = w[i];
		const n = w[i + 1] ?? "";
		const prev = w[i - 1] ?? "";
		if (PLAIN_VOWEL.has(c)) {
			const base = ACCENTED[c] ?? (c === "ü" ? "u" : c);
			out.push({ p: base, vowel: true, strong: STRONG.has(c), accent: c in ACCENTED, letter: c });
			continue;
		}
		switch (c) {
			case "b":
			case "v":
				C("b");
				break;
			case "c":
				if (n === "h") {
					C("ʧ");
					i++;
				} else if ("eéií".includes(n)) C("θ");
				else C("k");
				break;
			case "z":
				C("θ");
				break;
			case "d":
				C("d");
				break;
			case "f":
				C("f");
				break;
			case "g":
				if (n === "u" && "eéií".includes(w[i + 2] ?? "")) {
					C("ɡ");
					i++; // gue, gui: silent u
				} else if ("eéií".includes(n)) C("x");
				else C("ɡ");
				break;
			case "h":
				break;
			case "j":
				C("x");
				break;
			case "k":
				C("k");
				break;
			case "l":
				if (n === "l") {
					C("ʎ");
					i++;
				} else C("l");
				break;
			case "m":
				C("m");
				break;
			case "n":
				C("n");
				break;
			case "ñ":
				C("ɲ");
				break;
			case "p":
				C("p");
				break;
			case "q":
				C("k");
				if (n === "u") i++; // que, qui
				break;
			case "r":
				if (n === "r") {
					C("r");
					i++;
				} else if (i === 0 || "nls".includes(prev)) C("r");
				else C("ɾ");
				break;
			case "s":
				C("s");
				break;
			case "t":
				C("t");
				break;
			case "w":
				C("w");
				break;
			case "x":
				if (i === 0) C("s");
				else {
					C("k");
					C("s");
				}
				break;
			case "y":
				// y is a vowel at the end of a word after a vowel (rey, hoy) and alone
				if (w.length === 1 || (i === w.length - 1 && PLAIN_VOWEL.has(prev))) out.push({ p: "i", vowel: true, strong: false, letter: "y" });
				else C("ʝ");
				break;
			default:
				break;
		}
	}
	return out;
}

type Syllable = { onset: string[]; nucleus: Seg[]; coda: string[] };

/** Group vowels into nuclei (diphthongs unless two strong vowels meet), then split consonants. */
function syllabify(segs: Seg[]): Syllable[] {
	const groups: Array<{ cons: string[]; nucleus: Seg[] }> = [];
	let cons: string[] = [];
	let nucleus: Seg[] = [];
	const flush = () => {
		if (nucleus.length) groups.push({ cons, nucleus });
		cons = [];
		nucleus = [];
	};
	for (const s of segs) {
		if (!s.vowel) {
			if (nucleus.length) flush();
			cons.push(s.p);
			continue;
		}
		const last = nucleus.at(-1);
		// Hiatus: two strong vowels, or an accented i/u next to another vowel.
		const weakAccent = (v: Seg) => v.accent && (v.p === "i" || v.p === "u");
		// eSpeak also splits i/u + vowel after a consonant + r/l onset (clientes, prueba).
		const afterCluster = nucleus.length === 1 && last && !last.strong && s.strong && cons.length >= 2 && "ɾl".includes(cons.at(-1) ?? "");
		if (last && ((last.strong && s.strong) || weakAccent(s) || weakAccent(last) || last.p === s.p || last.letter === "ü" || afterCluster)) {
			flush();
		}
		nucleus.push(s);
	}
	// Consonants after the last vowel close the word; before it they were its onset.
	const tail = nucleus.length ? [] : cons;
	flush();
	const syl: Syllable[] = groups.map((g) => ({ onset: [], nucleus: g.nucleus, coda: [] }));
	// Distribute each run of consonants before a nucleus between the syllables.
	groups.forEach((g, k) => {
		const run = g.cons;
		if (k === 0) {
			syl[0].onset = run;
			return;
		}
		let split: number;
		if (run.length <= 1) split = 0;
		else if (ONSET_PAIRS.has(run.slice(-2).join(""))) split = run.length - 2;
		else split = run.length - 1;
		syl[k - 1].coda.push(...run.slice(0, split));
		syl[k].onset = run.slice(split);
	});
	if (syl.length) syl[syl.length - 1].coda.push(...tail);
	else if (tail.length) syl.push({ onset: tail, nucleus: [], coda: [] });
	return syl;
}

function stressIndex(syl: Syllable[], word: string): number {
	const accented = syl.findIndex((s) => s.nucleus.some((v) => v.accent));
	if (accented >= 0) return accented;
	if (syl.length < 2) return 0;
	return /[aeiouns]$/.test(word.toLowerCase()) ? syl.length - 2 : syl.length - 1;
}

/** Vowel group of one syllable, with the stress mark before its peak. */
function nucleusPhonemes(nuc: Seg[], mark: string, openE: boolean): string {
	if (!nuc.length) return mark;
	const v = nuc.map((s) => s.p).join("");
	const FALLING: Record<string, string> = { ai: "I", ei: "A", au: "W", oi: "oɪ", eu: "eʊ", ou: "O" };
	if (FALLING[v]) return mark + FALLING[v];
	if (nuc.length === 1) return mark + (openE && v === "e" ? "ɛ" : v);
	// Rising (ia, ue…) or weak + weak (ui, iu: the second is the peak); muy-style final ui → uj
	const out: string[] = [];
	let peak = nuc.findIndex((s) => s.strong);
	if (peak < 0) peak = nuc.length - 1;
	nuc.forEach((s, k) => {
		if (k === peak) out.push(mark + (openE && s.p === "e" ? "ɛ" : s.p));
		else out.push(s.p === "i" ? (k < peak ? "j" : "j") : s.p === "u" ? (k < peak ? "w" : "ʊ") : s.p);
	});
	return out.join("");
}

function wordPhonemes(word: string): string {
	const lw = word.toLowerCase();
	if (LEXICON[lw]) return LEXICON[lw];
	// Adverbs in -mente keep the adjective's stress and add their own.
	const mente = /^(.{3,})mente$/.exec(lw);
	if (mente) return `${wordPhonemes(mente[1])}mˈente`;
	const syl = syllabify(spell(lw));
	if (!syl.length) return "";
	const stressed = stressIndex(syl, lw);
	const unstressed = UNSTRESSED.has(lw);
	const secondaryOnly = SECONDARY_WORDS.has(lw);
	return syl
		.map((s, k) => {
			let mark = "";
			if (!unstressed && syl.length > 0) {
				if (k === stressed) mark = secondaryOnly ? SECONDARY : PRIMARY;
				// Long words: secondary stress on the first syllable and every second one
				// after it, up to two before the main stress (ˌuniβˌeɾsiðˈad).
				else if (!secondaryOnly && k % 2 === 0 && k <= stressed - 2) mark = SECONDARY;
			}
			// A stressed e closed by n before another consonant opens (tengo, mente).
			const next = syl[k + 1];
			const openE = mark === PRIMARY && s.coda[0] === "n" && (s.coda.length > 1 || !!next?.onset.length);
			return s.onset.join("") + nucleusPhonemes(s.nucleus, mark, openE) + s.coda.join("");
		})
		.join("");
}

// ── Phrase ───────────────────────────────────────────────────────────────────
const FRICATIVE: Record<string, string> = { b: "β", d: "ð", ɡ: "ɣ" };
const NASAL = new Set("mnɲŋ");

/** Allophones across the phrase: β ð ɣ after anything but a pause or a nasal; n assimilates. */
function connect(ps: string): string {
	const chars = [...ps];
	const PAUSE = /[.,!?;:¿¡—…"“”()]/;
	const look = (i: number, step: 1 | -1): { c: string | null; crossed: boolean } => {
		let crossed = false;
		for (let j = i + step; j >= 0 && j < chars.length; j += step) {
			const c = chars[j];
			if (c === " ") {
				crossed = true;
				continue;
			}
			if (c === PRIMARY || c === SECONDARY) continue;
			if (PAUSE.test(c)) return { c: null, crossed: true };
			return { c, crossed };
		}
		return { c: null, crossed: true };
	};
	const SOFT_BEFORE = new Set("aeiouɛAIOWYɾlrjwʊɪ");
	for (let i = 0; i < chars.length; i++) {
		const c = chars[i];
		if (FRICATIVE[c]) {
			const p = look(i, -1);
			const n = look(i, 1);
			if (!p.c || NASAL.has(p.c)) continue;
			// A coda b/d/g before another consonant stays a stop (subtítulo).
			if (n.c && !n.crossed && !SOFT_BEFORE.has(n.c)) continue;
			// Word-final d before a pause stays d (Madrid.).
			if (c === "d" && n.c === null) continue;
			chars[i] = FRICATIVE[c];
		} else if (c === "n") {
			const n = look(i, 1);
			if (!n.c) continue;
			if (n.c === "b" || n.c === "p") chars[i] = "m";
			else if (n.c === "ɡ" || (!n.crossed && n.c === "x")) chars[i] = "ŋ"; // banco keeps n
		}
	}
	return chars.join("");
}

/** Spanish text → phonemes. Foreign words are read with Spanish spelling, as eSpeak does. */
export function spanishPhonemes(text: string): string {
	const clean = normalizeSpanish(text);
	const toks = clean.match(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]+|[¿¡.,!?;:—…"“”()]/g) || [];
	const out: string[] = [];
	for (const t of toks) {
		if (/^[¿¡.,!?;:—…"“”()]$/.test(t)) out.push(t);
		else out.push(wordPhonemes(t));
	}
	const joined = out
		.join(" ")
		.replace(/ ([.,!?;:…”)])/g, "$1")
		.replace(/([¿¡“(]) /g, "$1")
		.replace(/\s+/g, " ")
		.trim();
	return connect(joined);
}
