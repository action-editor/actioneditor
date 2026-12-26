/**
 * Brazilian Portuguese text → Kokoro v1.0 phonemes, without eSpeak NG.
 *
 * Kokoro's Portuguese voices were trained on eSpeak NG's pt-br (misaki's
 * EspeakG2P), so this aims at its conventions: final -e → y, -o → ʊ, -a → æ;
 * t/d before i → ʧ/ʤ; coda l → ʊ; r → x at the start and doubled, ɾə before
 * a consonant inside a word; nasal vowels (ɐ̃ʊ̃, Aŋ, ũŋ); a secondary stress on
 * the first syllable of longer words; s → z and final e/o glide before vowels
 * across words.
 *
 * Written accents and Portuguese's default stress rule place the stress;
 * open or closed stressed e/o come from short lists written here (eSpeak's
 * own dictionary is GPL and is not used).
 */

import { byLetterNames, splitStuckDigits, unitWords } from "./stuck-digits";

// ── Numbers ──────────────────────────────────────────────────────────────────
const UNITS = ["zero", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove", "dez", "onze", "doze", "treze", "catorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove"];
const TENS = ["", "", "vinte", "trinta", "quarenta", "cinquenta", "sessenta", "setenta", "oitenta", "noventa"];
const HUNDREDS = ["", "cento", "duzentos", "trezentos", "quatrocentos", "quinhentos", "seiscentos", "setecentos", "oitocentos", "novecentos"];

function under1000(n: number): string {
	if (n === 100) return "cem";
	const out: string[] = [];
	if (n >= 100) {
		out.push(HUNDREDS[Math.floor(n / 100)]);
		n %= 100;
	}
	if (n >= 20) {
		out.push(TENS[Math.floor(n / 10)]);
		if (n % 10) out.push(UNITS[n % 10]);
	} else if (n > 0) out.push(UNITS[n]);
	return out.join(" e ");
}
export function portugueseNumber(n: number): string {
	if (!Number.isFinite(n) || n < 0) return String(n);
	if (n === 0) return "zero";
	const out: string[] = [];
	const millions = Math.floor(n / 1e6);
	const thousands = Math.floor((n % 1e6) / 1000);
	const rest = n % 1000;
	if (millions) out.push(millions === 1 ? "um milhão" : `${under1000(millions)} milhões`);
	if (thousands) out.push(thousands === 1 ? "mil" : `${under1000(thousands)} mil`);
	if (rest) out.push((out.length && (rest < 100 || rest % 100 === 0) ? "e " : "") + under1000(rest));
	return out.join(" ");
}

const digits = (b: string) => [...b].map((d) => UNITS[+d]).join(" ");

const sayUnits = unitWords({ kg: ["um quilo", "quilos"], km: ["um quilômetro", "quilômetros"], cm: ["um centímetro", "centímetros"], h: ["uma hora", "horas"], min: ["um minuto", "minutos"] });
const sayLetters = byLetterNames("á, bê, cê, dê, é, efe, gê, agá, i, jota, cá, ele, eme, ene, ó, pê, quê, erre, esse, tê, u, vê, dáblio, xis, ípsilon, zê");

export function normalizePortuguese(text: string): string {
	let s = ` ${text} `;
	s = s.replace(/\b(\d{1,2})[:h](\d{2})\b/g, (_, h, m) => (m === "00" ? `${+h} horas` : `${+h} e ${+m}`));
	const money = (n: string, one: string, many: string) => {
		const [whole, frac] = n.split(/,(?=\d{1,2}$)/);
		let out = `${whole} ${whole.replace(/\./g, "") === "1" ? one : many}`;
		if (frac && +frac) out += ` e ${+frac} centavos`;
		return out;
	};
	s = s.replace(/R\$\s?(\d[\d.]*(?:,\d{1,2})?)/g, (_, n) => money(n, "real", "reais"));
	s = s.replace(/US\$\s?(\d[\d.]*(?:,\d{1,2})?)|\$\s?(\d[\d.]*(?:,\d{1,2})?)/g, (_, a, b) => money(a ?? b, "dólar", "dólares"));
	s = s.replace(/€\s?(\d[\d.]*(?:,\d{1,2})?)|(\d[\d.]*(?:,\d{1,2})?)\s?€/g, (_, a, b) => money(a ?? b, "euro", "euros"));
	s = s.replace(/(\d)\s?%/g, "$1 por cento");
	s = splitStuckDigits(sayUnits(s), sayLetters);
	s = s.replace(/\b(\d{1,3}(?:[.\s]\d{3})+)\b(?![,.]\d)/g, (m) => m.replace(/[.\s]/g, ""));
	s = s.replace(/\b(\d+),(\d+)\b/g, (_, a, b: string) => `${portugueseNumber(+a)} vírgula ${b.length <= 2 && b[0] !== "0" ? portugueseNumber(+b) : digits(b)}`);
	s = s.replace(/\b(\d+)\.(\d+)\b/g, (_, a, b: string) => `${portugueseNumber(+a)} ponto ${digits(b)}`);
	s = s.replace(/\b\d+\b/g, (m) => (m.length > 9 ? digits(m) : portugueseNumber(+m)));
	s = s.replace(/&/g, " e ").replace(/@/g, " arroba ").replace(/\+/g, " mais ");
	return s.trim().replace(/\s+/g, " ");
}

// ── Word lists (our own) ─────────────────────────────────────────────────────
const LEXICON: Record<string, string> = {
	muito: "mwˈiŋtʊ",
	muita: "mwˈiŋtæ",
	muitos: "mwˈiŋtʊs",
	muitas: "mwˈiŋtæs",
	"à": "aː",
	"às": "aːs",
	ao: "W",
	aos: "Ws",
	e: "i",
	"é": "ɛ",
	"há": "a",
	o: "ʊ",
	os: "ʊs",
	que: "ky",
	se: "sy",
	me: "my",
	te: "ʧy",
	lhe: "ʎy",
	de: "ʤy",
	do: "dʊ",
	dos: "dʊs",
	no: "nʊ",
	nos: "nʊs",
	eu: "eʊ",
	meu: "meʊ",
	meus: "meʊs",
	seu: "seʊ",
	seus: "seʊs",
	teu: "teʊ",
	um: "ũŋ",
	uns: "ũŋs",
	com: "koŋ",
	em: "ˈAŋ",
	nem: "nˈAŋ",
	por: "por",
	mas: "mas",
	ou: "ow",
	"nós": "nɔs",
	tem: "tAŋ",
	"têm": "tAŋ",
	"está": "estˌa",
	"você": "vosˌe",
	"vocês": "vosˌes",
	"também": "tɐ̃mbˈAŋ",
	vai: "vI",
	show: "ʃˈow",
	vou: "vow",
};
const CLITICS = new Set("se me te lhe lhes o a os as lo la los las no na nos vos".split(" "));
/** Unstressed function words (read with the general rules, no stress mark). */
const UNSTRESSED = new Set("a as da das na nas num".split(" "));
/** Function words with a secondary stress. */
const SECONDARY_WORDS = new Set(
	"nosso nossa nossos nossas onde como este esta estes estas esse essa esses essas minha minhas uma umas numa ela ele elas eles estão para sempre vamos tinha tinham estava estavam".split(" "),
);
const OPEN_E = /^(?:quer|quero|prefere|guerra|certo|perto|velho|velha|leve|levo|janela|amarela|amarelas|amarelo|amarelos|ela|elas|fecha|feche|festa|festas|terra|dez|pé|café|mel|céu|hotel|papel|médico|neve|sete|ser|serra|erro|perna|resto|testa|meta|metro|época|ideia|fera|guer|mesa|tarefa|perder|reza|negro|serve)$/;
const CLOSED_E = /(?:eza|esa|er|ês|eses|elh[oa]s?|eio|eia|ejo|eja|eram|esse|essem|era|eras|êramos|eça|eço|eçam)$|^(?:del[ea]s?|pel[oa]s?|est[ea]s?|ess[ea]s?|el[ea]s?|aquel[ea]s?|verde|verdes|mesmo|mesma|mesmos|mesmas|medo|preto|preta|seco|cedo|dedo|selo|pelo|vejo|deve|devem|bebe|beber)$/;
const CLOSED_O = /^(?:todo|toda|todos|todas|hoje|sobre|cachorro|cachorros|bolo|boca|povo|novo|ovo|esposo|pessoa|pessoas|porque|sopa|sopas|gosto|fogo|jogo|almoço|moço|moça|bolso|olho|olhos|dorme|dormem|como|nome|ontem|homem|show)$|(?:or|ores|oso|osos|orro|orros|ou|sora|soras|dora|doras|tora|toras)$/;

const VOWELS = "aeiouáéíóúâêôãõàü";
const isVowelChar = (c: string | undefined) => !!c && VOWELS.includes(c);
const STRONG = new Set(["a", "e", "o"]);
type V = {
	v: string; // a e i o u
	accent?: "acute" | "circ" | "tilde" | "grave";
	nasal?: "m" | "n"; // a following m/n closing the syllable
	glide?: boolean; // u after q/g before a vowel
};
type Tok = { c: string } | V;
const isV = (t: Tok | undefined): t is V => !!t && "v" in t;
const ACC: Record<string, [string, V["accent"]]> = {
	á: ["a", "acute"],
	é: ["e", "acute"],
	í: ["i", "acute"],
	ó: ["o", "acute"],
	ú: ["u", "acute"],
	â: ["a", "circ"],
	ê: ["e", "circ"],
	ô: ["o", "circ"],
	ã: ["a", "tilde"],
	õ: ["o", "tilde"],
	à: ["a", "grave"],
	ü: ["u", undefined],
};

function spell(w: string): Tok[] {
	const out: Tok[] = [];
	const C = (c: string) => out.push({ c });
	const front = (c: string | undefined) => !!c && /[eiéêí]/.test(c);
	for (let i = 0; i < w.length; i++) {
		const c = w[i];
		const n = w[i + 1];
		const prev = w[i - 1];
		if (isVowelChar(c)) {
			const [v, accent] = ACC[c] ?? [c, undefined];
			const t: V = { v, accent };
			// m/n closing the syllable nasalises the vowel (not before a vowel or h).
			if ((n === "m" || n === "n") && !isVowelChar(w[i + 2]) && w[i + 2] !== "h") {
				t.nasal = n;
				i++;
			}
			out.push(t);
			continue;
		}
		switch (c) {
			case "c":
				if (n === "h") {
					C("ʃ");
					i++;
				} else C(front(n) ? "s" : "k");
				break;
			case "ç":
				C("s");
				break;
			case "g":
				if (n === "u" && front(w[i + 2])) {
					C("ɡ");
					i++;
				} else if (n === "u" && isVowelChar(w[i + 2])) {
					C("ɡ");
					out.push({ v: "u", glide: true });
					i++;
				} else C(front(n) ? "ʒ" : "ɡ");
				break;
			case "q":
				C("k");
				if (n === "u" && front(w[i + 2])) i++;
				else if (n === "u") {
					out.push({ v: "u", glide: true });
					i++;
				}
				break;
			case "j":
				C("ʒ");
				break;
			case "h":
				break;
			case "l":
				if (n === "h") {
					C("lj");
					i++;
				} else if (!isVowelChar(n)) C("ʊ̯");
				else C("l");
				break;
			case "n":
				if (n === "h") {
					C("ɲ");
					i++;
				} else C("n");
				break;
			case "r":
				if (n === "r") {
					C("x");
					i++;
				} else if (i === 0 || prev === "n" || prev === "l" || prev === "s") C("x");
				else if (isVowelChar(n)) C(isVowelChar(prev) ? "ɾ" : "r");
				else if (n === undefined) C("r");
				else C("ɾə");
				break;
			case "s":
				if (n === "s") {
					C("s");
					i++;
				} else if (n === "c" && front(w[i + 2])) {
					C("s");
					i++;
				} else if (n === "ç") {
					C("s");
					i++;
				} else if (i > 0 && isVowelChar(prev) && isVowelChar(n)) C("z");
				else if (n && /[bdglmnrv]/.test(n)) C("z");
				else C("s");
				break;
			case "z":
				C(n === undefined ? "s" : "z");
				break;
			case "x":
				if (i === 0) C("ʃ");
				else if (prev === "e" && n && !isVowelChar(n)) C("s"); // explicar, experiência
				else if (prev === "e" && isVowelChar(n) && i === 1) C("z");
				else if (/^(?:t[aá]xi|sexo|t[oó]xic|fixo|fixa|boxe|l[eé]xic|reflex|complex|nexo|axila|oxig)/.test(w)) {
					C("k");
					C("s");
				} else if (/^(?:pr[oó]xim|m[aá]xim|aux[ií]li|trouxe|sintaxe)/.test(w)) C("s");
				else C("ʃ");
				break;
			case "y":
				out.push({ v: "i" });
				break;
			case "w":
				C(i === 0 ? "w" : "v");
				break;
			case "k":
				C("k");
				break;
			default:
				if (/[bdfmptv]/.test(c)) {
					if (n === c) i++;
					C(c);
				}
		}
	}
	return out;
}

/** Syllable nuclei as token-index lists: rising i/u + vowel is a hiatus, falling vowel + i/u a diphthong. */
function nuclei(toks: Tok[]): number[][] {
	const groups: number[][] = [];
	let cur: number[] = [];
	toks.forEach((t, k) => {
		if (!isV(t)) {
			if (cur.length) groups.push(cur);
			cur = [];
			return;
		}
		const prev = cur.length ? (toks[cur[cur.length - 1]] as V) : null;
		let split = false;
		if (prev) {
			if (prev.glide) split = false;
			else if (prev.nasal) split = true;
			else if (STRONG.has(prev.v) && STRONG.has(t.v)) split = !(prev.accent === "tilde"); // ão, õe stay one
			else if (!STRONG.has(prev.v) && STRONG.has(t.v)) split = !(t.accent === "circ" || (t.accent === "acute" && cur.length === 1 && k > 1 && /^[sʃʒlɲ]$/.test((toks[k - 2] as { c?: string }).c ?? ""))); // dia, rio, piano; ciência
			else if (STRONG.has(prev.v) && !STRONG.has(t.v)) {
				// Falling diphthong unless the i/u is accented or closes before n/m+C or l/r/z at the end (ainda, ruim, Raul).
				const after = toks[k + 1];
				split = t.accent === "acute" || !!t.nasal || (!isV(after) && after !== undefined && k + 2 === toks.length && /^(?:ʊ̯|r)$/.test(after.c) && t.v !== "u");
			} else split = !!t.accent; // ui, iu
		}
		if (split) {
			groups.push(cur);
			cur = [];
		}
		cur.push(k);
	});
	if (cur.length) groups.push(cur);
	return groups;
}

function stressedGroup(word: string, groups: number[][], toks: Tok[]): number {
	const n = groups.length;
	const acc = groups.findIndex((g) => g.some((k) => {
		const v = toks[k] as V;
		return v.accent === "acute" || v.accent === "circ";
	}));
	if (acc >= 0) return acc;
	const tilde = groups.findIndex((g) => g.some((k) => (toks[k] as V).accent === "tilde"));
	if (tilde >= 0) return tilde;
	if (n === 1) return 0;
	// Paroxytone endings: a, e, o (+s), am, em, ens.
	if (/(?:[aeo]s?|am|em|ens)$/.test(word)) return n - 2;
	return n - 1;
}

function vowelOut(t: V, stressed: boolean, mark: string, word: string, next: Tok | undefined, final: boolean, posttonic: boolean): string {
	const nasalOnset = !!next && !isV(next) && /^[mnɲ]$/.test(next.c);
	let v = t.v;
	if (t.accent === "tilde") return mark + (t.v === "a" ? "ɐ̃" : "õ");
	if (t.nasal) {
		const base = v === "a" ? "ɐ̃" : v === "e" ? "A" : v === "u" ? "ũ" : v;
		return mark + base;
	}
	if (stressed) {
		if (v === "a") return mark + (nasalOnset ? "ɐ̃" : "a");
		if (v === "e") {
			if (t.accent === "acute") return `${mark}ɛ`;
			if (t.accent === "circ" || nasalOnset) return `${mark}e`;
			return mark + (OPEN_E.test(word) ? "ɛ" : CLOSED_E.test(word) ? "e" : "ɛ");
		}
		if (v === "o") {
			if (t.accent === "acute") return `${mark}ɔ`;
			if (t.accent === "circ" || nasalOnset) return `${mark}o`;
			return mark + (CLOSED_O.test(word) ? "o" : "ɔ");
		}
		return mark + v;
	}
	if (final) {
		if (v === "a") return `${mark}æ`;
		if (v === "e") return `${mark}y`;
		if (v === "o") return `${mark}ʊ`;
		return mark + v;
	}
	const closed = !!next && !isV(next) && next.c !== "s";
	if (posttonic && v === "a" && !closed) return `${mark}æ`;
	if (v === "a" && nasalOnset) return mark + (mark === "ˌ" || next?.c === "m" ? "æ" : "ɐ̃");
	return mark + v;
}

function wordPhonemes(raw: string, primary: "ˈ" | "ˌ" | ""): string {
	const word = raw.toLowerCase();
	const lex = LEXICON[word];
	if (lex !== undefined) return lex;
	// -mente adverbs keep the adjective's stress as a secondary one.
	const mente = /^(.{3,})mente$/.exec(word);
	if (mente && primary) return `${wordPhonemes(mente[1], "ˈ").replace(/ˈ/g, "ˌ").replace(/^(.*?ˌ.*?)ˌ/, "$1")}mˈAŋʧy`;
	const toks = spell(word);
	const groups = nuclei(toks);
	if (!groups.length) return toks.map((t) => (isV(t) ? t.v : t.c)).join("");
	const si = stressedGroup(word, groups, toks);
	const marks = new Map<number, string>();
	if (primary) marks.set(si, primary);
	if (primary === "ˈ" && groups.length >= 3 && si >= 1) {
		marks.set(0, "ˌ");
		if (si >= 4) marks.set(2, "ˌ");
	}
	// Index of the last vowel (and whether only s follows it) for final-vowel rules.
	const lastG = groups.length - 1;
	const out: string[] = [];
	groups.forEach((g, gi) => {
		// Consonants before this group.
		const start = gi === 0 ? 0 : groups[gi - 1][groups[gi - 1].length - 1] + 1;
		for (let k = start; k < g[0]; k++) out.push((toks[k] as { c: string }).c);
		const stressed = gi === si;
		const mark = marks.get(gi) ?? "";
		const vs = g.map((k) => toks[k] as V);
		const after = toks[g[g.length - 1] + 1];
		const isFinal = gi === lastG && !stressed && (after === undefined || (!isV(after) && after.c === "s" && g[g.length - 1] + 2 === toks.length));
		const posttonic = gi > si;
		// Nasal diphthongs and word-final nasal endings.
		const key = vs.map((v) => v.v + (v.accent === "tilde" ? "~" : "") + (v.nasal ? "N" : "")).join("");
		if (key === "a~o" || (key === "aN" && gi === lastG && !stressed && vs[0].nasal === "m")) {
			out.push(`${mark}ɐ̃ʊ̃`);
		} else if (key === "a~e") out.push(`${mark}ɐ̃y`);
		else if (key === "o~e") out.push(`${mark}õj`);
		else if (key === "a~") out.push(`${mark}ɐ̃`);
		else if (vs[vs.length - 1].nasal && vs.slice(0, -1).every((x) => x.glide)) {
			const v = vs[vs.length - 1];
			if (vs.length > 1) out.push("w");
			const nxt = toks[g[g.length - 1] + 1];
			const lab = nxt && !isV(nxt) && /^[pb]$/.test(nxt.c);
			const base = v.v === "a" ? "ɐ̃" : v.v === "e" ? "A" : v.v === "u" ? "ũ" : v.v;
			out.push(mark + base + (lab ? "m" : "ŋ"));
		} else if (vs.length === 2 && STRONG.has(vs[0].v) && !STRONG.has(vs[1].v) && !vs[0].glide) {
			// Falling diphthongs.
			const d = vs[0].v + vs[1].v;
			const open = vs[0].accent === "acute";
			const MAP: Record<string, string> = { ai: "I", ei: open ? "ɛɪ" : "A", oi: open ? "ɔɪ" : "oɪ", ou: "ow", au: "W", eu: open ? "ɛʊ" : "eʊ" };
			out.push(mark + (MAP[d] ?? d));
		} else {
			vs.forEach((v, j) => {
				if (v.glide) {
					out.push("w");
					return;
				}
				// The stressed vowel of the group carries the mark; others are glides or plain.
				const isPeak = j === vs.findIndex((x) => !x.glide);
				if (!isPeak) {
					out.push(v.v === "i" ? "j" : v.v === "u" ? "ʊ" : v.v);
					return;
				}
				const nxt = toks[g[j] + 1];
				out.push(vowelOut(v, stressed, mark, word, nxt, isFinal, posttonic));
			});
		}
	});
	// Consonants after the last group.
	const tailStart = groups[lastG][groups[lastG].length - 1] + 1;
	for (let k = tailStart; k < toks.length; k++) out.push((toks[k] as { c: string }).c);
	let s = out.join("");
	// Unstressed e/i before another vowel after the stress glides (vídeo → vˈiʤjʊ, férias).
	// (the nasal tilde is swapped for ~ so the character class below holds no combining mark)
	s = s.replace(/\u0303/g, "~");
	s = s.replace(/([ˈ][^ˈˌ]*?[^aeiouæɐAIOWʊyˈˌ~])[ei](?=[aoæy]|ʊ(?!̯))/g, "$1j").replace(/~/g, "\u0303");
	// Coda l: al → W, el → eʊ, il → iʊ, ul → uw, ol stays.
	s = s.replace(/aʊ̯/g, "W").replace(/([ˈˌ]?[eɛiI])ʊ̯/g, "$1ʊ").replace(/uʊ̯$/, "uw").replace(/uʊ̯/g, "ul").replace(/([oɔ])ʊ̯/g, "$1l").replace(/ʊ̯/g, "ʊ");
	// t/d before i, y, j → ʧ/ʤ.
	s = s.replace(/t(?=[ˈˌ]?[iyj])/g, "ʧ").replace(/d(?=[ˈˌ]?[iyj])/g, "ʤ");
	return s;
}

const VOWEL_START = /^[ˈˌ]?[aeiouæɐAIOWɛɔʊyũõ]/;
const VOICED_START = /^[ˈˌ]?[bdɡvzʒmnɲlʎrɾx]/;

/** Brazilian Portuguese text → phonemes. */
export function portuguesePhonemes(text: string): string {
	const clean = normalizePortuguese(text);
	const toks = clean.match(/[A-Za-zÀ-ÖØ-öø-ÿ]+(?:-[A-Za-zÀ-ÖØ-öø-ÿ]+)*|[.,!?;:—…"“”«»()]/g) || [];
	const words: string[] = [];
	for (const t of toks) {
		if (t.includes("-")) {
			// Hyphenated words and clitics are spoken as one (bem-vindos, inscreva-se).
			words.push(t.toLowerCase().split("-").map((p, k) => wordPhonemes(p, k > 0 && CLITICS.has(p) ? "" : "ˈ")).join(""));
			continue;
		}
		if (/^[.,!?;:—…"“”«»()]$/.test(t)) {
			words.push(t);
			continue;
		}
		const lw = t.toLowerCase();
		const mark = UNSTRESSED.has(lw) ? "" : SECONDARY_WORDS.has(lw) ? "ˌ" : "ˈ";
		words.push(wordPhonemes(lw, mark));
	}
	// Across words: final s → z before a vowel or voiced consonant, final e/o glide before a vowel, r → ɾ before a vowel.
	for (let i = 0; i < words.length - 1; i++) {
		const w = words[i];
		const next = words[i + 1];
		if (/^[.,!?;:—…"“”«»()]$/.test(next) || /^[.,!?;:—…"“”«»()]$/.test(w)) continue;
		if (/s$/.test(w) && (VOWEL_START.test(next) || VOICED_START.test(next))) words[i] = `${w.slice(0, -1)}z`;
		else if (VOWEL_START.test(next)) {
			if (/[rɾl]y$/.test(w)) words[i] = `${w.slice(0, -1)}i`;
			else if (/[^aeiouæɐAIOWɛɔ]y$/.test(w)) words[i] = `${w.slice(0, -1)}j`;
			else if (/[^aeiouæɐAIOWɛɔ]ʊ$/.test(w) && w.length > 2) words[i] = `${w.slice(0, -1)}w`;
			else if (/r$/.test(w)) words[i] = `${w.slice(0, -1)}ɾ`;
		}
	}
	return words
		.join(" ")
		.replace(/ ([.,!?;:…”)])/g, "$1")
		.replace(/([“(]) /g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}
