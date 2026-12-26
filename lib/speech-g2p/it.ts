/**
 * Italian text → Kokoro v1.0 phonemes, without eSpeak NG.
 *
 * Kokoro's Italian voices were trained on eSpeak NG's Italian (misaki's
 * EspeakG2P), so this aims at its phoneme conventions: geminates as tː kː pː
 * (ss → S, rr → rɾ), unstressed u → ʊ, a final unstressed i → ɪ, s voiced
 * between vowels and before voiced consonants, initial z → ʣ.
 *
 * Italian spelling does not show which syllable is stressed or whether a
 * stressed e/o is open, so those come from suffix rules and short word lists
 * written here (eSpeak's own dictionary is GPL and is not used).
 */

import { byLetterNames, splitStuckDigits, unitWords } from "./stuck-digits";

// ── Numbers ──────────────────────────────────────────────────────────────────
const UNITS = ["zero", "uno", "due", "tre", "quattro", "cinque", "sei", "sette", "otto", "nove", "dieci", "undici", "dodici", "tredici", "quattordici", "quindici", "sedici", "diciassette", "diciotto", "diciannove"];
const TENS = ["", "", "venti", "trenta", "quaranta", "cinquanta", "sessanta", "settanta", "ottanta", "novanta"];

function under1000(n: number): string {
	let out = "";
	if (n >= 100) {
		const h = Math.floor(n / 100);
		out += h === 1 ? "cento" : `${UNITS[h]}cento`;
		n %= 100;
	}
	if (n >= 20) {
		let t = TENS[Math.floor(n / 10)];
		const u = n % 10;
		if (u === 1 || u === 8) t = t.slice(0, -1); // ventuno, ventotto
		out += t + (u === 0 ? "" : u === 3 ? "tré" : UNITS[u]);
	} else if (n > 0) out += UNITS[n];
	return out;
}
export function italianNumber(n: number): string {
	if (!Number.isFinite(n) || n < 0) return String(n);
	if (n === 0) return "zero";
	const out: string[] = [];
	const millions = Math.floor(n / 1e6);
	const thousands = Math.floor((n % 1e6) / 1000);
	const rest = n % 1000;
	if (millions) out.push(millions === 1 ? "un milione" : `${under1000(millions)} milioni`);
	let tail = "";
	if (thousands) tail += thousands === 1 ? "mille" : `${under1000(thousands)}mila`;
	if (rest) tail += under1000(rest);
	if (tail) out.push(tail);
	return out.join(" ");
}

const CURRENCY: Record<string, [string, string]> = { "€": ["euro", "euro"], $: ["dollaro", "dollari"], "£": ["sterlina", "sterline"] };
const digits = (b: string) => [...b].map((d) => UNITS[+d]).join(" ");

const sayUnits = unitWords({ kg: ["un chilo", "chili"], km: ["un chilometro", "chilometri"], cm: ["un centimetro", "centimetri"], h: ["un'ora", "ore"], min: ["un minuto", "minuti"] });
const sayLetters = byLetterNames("a, bi, ci, di, e, effe, gi, acca, i, i lunga, cappa, elle, emme, enne, o, pi, cu, erre, esse, ti, u, vu, doppia vu, ics, ipsilon, zeta");

export function normalizeItalian(text: string): string {
	let s = ` ${text} `;
	s = s.replace(/\b(\d{1,2})[:.](\d{2})\b(?=\s*(?:$|[^\d.,]))/g, (_, h, m) => (m === "00" ? `${+h}` : `${+h} e ${+m}`));
	const money = (n: string, c: string) => {
		const [one, many] = CURRENCY[c];
		const [whole, frac] = n.split(/,(?=\d{1,2}$)/);
		let out = `${whole} ${whole.replace(/\./g, "") === "1" ? one : many}`;
		if (frac && +frac) out += ` e ${+frac}`;
		return out;
	};
	s = s.replace(/([$€£])\s?(\d[\d.]*(?:,\d{1,2})?)/g, (_, c, n) => money(n, c));
	s = s.replace(/(\d[\d.]*(?:,\d{1,2})?)\s?([$€£])/g, (_, n, c) => money(n, c));
	s = s.replace(/(\d)\s?%/g, "$1 per cento");
	s = splitStuckDigits(sayUnits(s), sayLetters);
	s = s.replace(/\b(\d{1,3}(?:[.\s]\d{3})+)\b(?![,.]\d)/g, (m) => m.replace(/[.\s]/g, ""));
	s = s.replace(/\b(\d+),(\d+)\b/g, (_, a, b: string) => `${italianNumber(+a)} virgola ${b.length <= 2 && b[0] !== "0" ? italianNumber(+b) : digits(b)}`);
	s = s.replace(/\b(\d+)\.(\d+)\b/g, (_, a, b: string) => `${italianNumber(+a)} punto ${digits(b)}`);
	s = s.replace(/\b\d+\b/g, (m) => (m.length > 9 ? digits(m) : italianNumber(+m)));
	s = s.replace(/&/g, " e ").replace(/@/g, " chiocciola ").replace(/\+/g, " più ");
	return s.trim().replace(/\s+/g, " ");
}

// ── Word lists (our own) ─────────────────────────────────────────────────────
/** Stems (word minus its final vowel) stressed on the third-last syllable. */
const ANTEPENULT = new Set(
	"sabat macchin camer numer pagin music medic giovan util facil difficil subit ultim ottim minim massim prossim simil tavol popol alber zuccher telefon ospit termin ordin origin immagin margin unic pratic tecnic comod rapid solit stupid timid umid valid liquid polver lacrim anim attim epoc oper regol isol cinem sedic undic dodic tredic quattordic quindic vide aere vendit credit debit merit limit metod period secol articol capitol titol pericol veicol spettacol ostacol miracol angol piccol cellul formul domenic americ afric napol genov pubblic polit economic fisic chimic logic magic tragic comic critic classic elettric fantastic specific scientific automatic matematic fotografic grafic tipic etic lettere carattere essere mettere smettere prendere vendere scrivere leggere chiedere credere chiudere vivere ridere decidere muovere piangere conoscere crescere nascere perdere correre scegliere spendere rispondere ricevere vincere rompere spingere dipingere accendere"
		.split(" "),
);
const ANTEPENULT_ERE = [...ANTEPENULT].filter((w) => w.endsWith("ere"));
/** Words ending in -ere stressed on -ère, and other second-last exceptions. */
const PENULT = new Set("amic antic nemic avere sapere potere volere dovere tenere vedere cadere piacere rimanere sedere valere godere temere parere bere ottenere mantenere sostenere prevedere dispiacere parol pistol scuol".split(" "));
/** Words ending in an unwritten stressed -ìa / -ìe. */
const STRESSED_IA = /(?:eria|erie|logia|logie|grafia|grafie|sofia|sofie|nomia|patia|fobia|crazia|crazie|archia|ss?ia)$|^(?:maria|bugia|magia|allegria|energia|fantasia|follia|compagnia|galleria|poesia|poesie|malattia|malattie|sinfonia|polizia|zia|via|vie|mia|mie|tua|tue|sua|sue|scia|nostalgia|gelosia|cortesia|garanzia|abbazia|frenesia|ironia|armonia|melodia|agonia|anarchia|monarchia|batteria|lotteria|pizzeria|gelateria|libreria|segreteria|farmacia|chirurgia|terapia|strategia|ideologia|tecnologia|biologia|psicologia)$/;
/** Stressed e that is closed (otherwise open ɛ). */
const CLOSED_E = /(?:mente|menti|etto|etta|etti|ette|ezza|ezze|ese|esi|essa|mento|menti|esse|esco|esca|eschi|esche|eno|ena|eni|ene|ezzo|ezza|eggio)$|^(?:quest|quell|stess|dett|verd|ferm|ser|ver|pen|ret|cen|vel|fed|set|mett|smett|nero|ner|perch|tre|che|tempo|fresc|venti|dent|vent|ment|vend|domenic|nient|bere|vede|vedere|crede|credere|deve)/;
const CLOSED_O = /(?:ore|ori|one|oni|ona|ozzo|ognia|ogni|ombr|ondo|onda|onde|ondi|onto|onta|onti|onte|olto|olta|olti|olte|olpo|olpa)$|^(?:dove|sole|soli|voce|voci|ora|ore|sott|rott|cort|ross|bocc|come|nome|nomi|roma|mondo|conto|giorno|giorni|forno|ognuno|lungo|sono|loro|molto|tutto|solo|sola|soli|sole|noi|voi|poi|dopo|ott|nov|prodott|vogli|gnocch|sopr|enorm)/;

/** Unstressed in eSpeak's Italian sentences. */
const UNSTRESSED = new Set("il lo la i gli le l un di a da in con su per tra fra e ed o od ma se che non mi ti ci si vi ne al del nel sul col dal ai dei nei sui coi dai ho ha hai è più".split(" "));
/** Function words with a secondary stress. */
const SECONDARY_WORDS = new Set(
	"come perché nessuno nessuna nessun abbiamo una uno nostro nostra nostri nostre vostro vostra vostri vostre mio mia miei mie tuo tua tuoi tue suo sua suoi sue questo questa questi queste quello quella quelli quelle alla alle allo agli dalla dalle dallo dagli della delle dello degli nella nelle nello negli sulla sulle sullo sugli ogni sono siamo siete hanno era erano lei lui loro".split(" "),
);
const WEAK = new Set(["i", "u"]);
const STRONG = new Set(["a", "e", "o"]);
const ACCENT: Record<string, string> = { à: "a", è: "e", é: "e", ì: "i", í: "i", ò: "o", ó: "o", ù: "u", ú: "u" };
const VOWEL_RE = /[aeiouàèéìíòóùú]/;
const isVowel = (c: string | undefined) => !!c && VOWEL_RE.test(c);

type V = { v: string; accent?: "open" | "closed" | "plain"; glide?: "w"; silent?: boolean };
type Tok = { c: string } | V;
const isV = (t: Tok): t is V => "v" in t;

/** Spelling → consonant sounds and vowel letters. */
function spell(w: string): Tok[] {
	const out: Tok[] = [];
	const C = (c: string) => out.push({ c });
	const front = (c: string | undefined) => !!c && /[eiéèìí]/.test(c);
	for (let i = 0; i < w.length; i++) {
		const c = w[i];
		const n = w[i + 1];
		const n2 = w[i + 2];
		if (isVowel(c)) {
			const base = ACCENT[c] ?? c;
			const accent = c in ACCENT ? (c === "è" || c === "ò" ? "open" : c === "é" || c === "ó" ? "closed" : "plain") : undefined;
			out.push({ v: base, accent });
			continue;
		}
		const double = n === c;
		const afterVowel = isVowel(w[i - 1]);
		// i after c/g/sc/gl before another vowel only softens the consonant.
		const silentI = (k: number) => w[k] === "i" && isVowel(w[k + 1]);
		switch (c) {
			case "c": {
				if (n === "q") {
					C("kː");
					i++; // cq → kː, then u
					out.push({ v: "u", glide: "w" });
					if (w[i + 1] === "u") i++;
					break;
				}
				const k = double ? i + 2 : i + 1;
				const len = double ? "ː" : "";
				if (w[k] === "h") {
					C(`k${len}`);
					i = k;
				} else if (front(w[k])) {
					C(`ʧ${len}`);
					i = k - 1;
					if (silentI(k)) i = k;
				} else {
					C(`k${len}`);
					i = k - 1;
				}
				break;
			}
			case "g": {
				if (n === "n") {
					C(afterVowel ? "ɲɲ" : "ɲ");
					i++;
					break;
				}
				if (n === "l" && n2 === "i") {
					C("ʎ");
					i += 1;
					if (isVowel(w[i + 2])) i++; // gli + vowel: i silent
					break;
				}
				const k = double ? i + 2 : i + 1;
				const len = double ? "ː" : "";
				if (w[k] === "h") {
					C(`ɡ${len}`);
					i = k;
				} else if (front(w[k])) {
					C(`ʤ${len}`);
					i = k - 1;
					if (silentI(k)) i = k;
				} else if (w[k] === "u" && isVowel(w[k + 1])) {
					C(`ɡ${len}`);
					out.push({ v: "u", glide: "w" });
					i = k;
				} else {
					C(`ɡ${len}`);
					i = k - 1;
				}
				break;
			}
			case "s": {
				if (n === "c" && front(n2)) {
					C("ʃ");
					i += 1;
					if (silentI(i + 1)) i++;
					break;
				}
				if (n === "c" && n2 === "h") {
					C("s");
					C("k");
					i += 2;
					break;
				}
				if (double) {
					C("S");
					i++;
					break;
				}
				const voicedNext = !!n && /[bdglmnrv]/.test(n);
				C((afterVowel && isVowel(n)) || voicedNext ? "z" : "s");
				break;
			}
			case "z":
				if (double) {
					C(/^(?:mezz|azzurr|razz|rozz|gazz)/.test(w) ? "ʣː" : "ʦː");
					i++;
				} else C(i === 0 ? "ʣ" : /^(?:azienda|aziende|zero)/.test(w) ? "ʣ" : "ʦ");
				break;
			case "q":
				C(double ? "kː" : "k");
				if (double) i++;
				if (w[i + 1] === "u") {
					out.push({ v: "u", glide: "w" });
					i++;
				}
				break;
			case "h":
				break;
			case "r":
				if (double) {
					C("rɾ");
					i++;
				} else C("r");
				break;
			case "x":
				C("k");
				C("s");
				break;
			case "j":
			case "y":
				if (isVowel(n)) C("j");
				else out.push({ v: "i" });
				break;
			case "w":
				C("w");
				break;
			case "k":
				C("k");
				break;
			case "n":
				if (double) {
					C("nn");
					i++;
				} else C(n === "g" && n2 !== "n" && !/[eiéèìí]/.test(n2 ?? "") ? "ŋ" : "n");
				break;
			default:
				if (!/[a-z]/.test(c)) break;
				if (double) {
					const LONG: Record<string, string> = { b: "bː", d: "dː", p: "pː", t: "tː", f: "ff", l: "ll", m: "mm", v: "vv" };
					C(LONG[c] ?? c + c);
					i++;
				} else C(c);
		}
	}
	return out;
}

/** Nuclei: runs of vowels, split between strong vowels and before an i/u that leads into another vowel. */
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
		const next = toks[k + 1];
		const split =
			prev &&
			((STRONG.has(prev.v) && STRONG.has(t.v)) ||
				(t.accent && WEAK.has(t.v) && !prev.glide) ||
				(prev.accent && WEAK.has(prev.v)) ||
				(WEAK.has(t.v) && !t.glide && next && isV(next) && STRONG.has(prev.v)));
		if (split) {
			groups.push(cur);
			cur = [];
		}
		cur.push(k);
	});
	if (cur.length) groups.push(cur);
	return groups;
}

function peakOf(toks: Tok[], g: number[]): number {
	const vs = g.map((k) => toks[k] as V);
	const acc = vs.findIndex((v) => v.accent);
	if (acc >= 0) return g[acc];
	const strong = vs.findIndex((v) => STRONG.has(v.v) && !v.glide);
	if (strong >= 0) return g[strong];
	const u = vs.findIndex((v) => v.v === "u" && !v.glide);
	return g[u >= 0 ? u : vs.length - 1];
}

function stressFromEnd(word: string, groups: number[][], toks: Tok[]): number {
	const stem = word.replace(/[aeiou]$/, "");
	const n = groups.length;
	if (n <= 1) return 0;
	if (PENULT.has(stem) || PENULT.has(word)) return 1;
	if (ANTEPENULT.has(stem) || ANTEPENULT.has(word)) return Math.min(2, n - 1);
	// Native words ending in a consonant are cut short (aver, amor): stress on the last vowel.
	if (/[^aeiouàèéìíòóùú]$/.test(word) && /^[a-z]+$/.test(word) && /[aeiou][lnr]$/.test(word)) return 0;
	if (n >= 3) {
		if (/ere$/.test(word) && ANTEPENULT_ERE.some((v) => word.endsWith(v))) return 2;
		if (/[aei]vano$/.test(word)) return 2;
		if (/issim[aoie]$/.test(word)) return 2;
		if (/(?:[bcg]ile|[bcg]ili|abile|ibile|evole|evoli)$/.test(word)) return 2;
		if (/[^aeiour]ol[aoie]$/.test(word) && !/uol[aoie]$/.test(word)) return 2;
		if (/[^aeiou]ul[aoie]$/.test(word)) return 2;
		if (/(?:ic[aoi]|iche|esim[aoie])$/.test(word) && n >= 4) return 2;
		if (/[^aeiou]ono$/.test(word) && !/(?:buono|suono|tuono|abbandono|perdono)$/.test(word)) return 2;
	}
	// A final group with i/u + vowel after another syllable: studio, storia.
	void toks;
	return 1;
}

function wordPhonemes(raw: string, mark: "" | "ˈ" | "ˌ", prefix = ""): string {
	let word = raw.toLowerCase();
	if (STRESSED_IA.test(word) && word.length > 3) word = word.replace(/i([ae])$/, "ì$1");
	const full = prefix + word;
	const toks = spell(full);
	const groups = nuclei(toks);
	if (!groups.length) return toks.map((t) => (isV(t) ? t.v : t.c)).join("");
	// One nucleus of i/u + vowel (mio, zio, due): the i/u carries the stress.
	if (groups.length === 1 && groups[0].length === 2) {
		const [a, b] = groups[0].map((k) => toks[k] as V);
		if (WEAK.has(a.v) && !a.glide && STRONG.has(b.v) && !b.accent && full === word) {
			a.accent = "plain";
			groups.splice(0, 1, [groups[0][0]], [groups[0][1]]);
		}
	}
	let stressed: number;
	const accented = groups.findIndex((g) => g.some((k) => (toks[k] as V).accent));
	if (accented >= 0) stressed = accented;
	else stressed = groups.length - 1 - Math.min(stressFromEnd(word, groups, toks), groups.length - 1);
	const peak = peakOf(toks, groups[stressed]);
	const pv = toks[peak] as V;
	// Open or closed stressed e/o.
	let quality = pv.v;
	if (mark && (pv.v === "e" || pv.v === "o")) {
		const prevTok = toks[peak - 1];
		const afterGlide = prevTok && isV(prevTok) && (prevTok.v === "i" || (prevTok.v === "u" && !prevTok.glide));
		if (pv.accent === "open") quality = pv.v === "e" ? "ɛ" : "ɔ";
		else if (pv.accent === "closed") quality = pv.v;
		else if (afterGlide && pv.v === "o" && prevTok && (prevTok as V).v === "u") quality = "ɔ";
		else if (afterGlide && pv.v === "e" && prevTok && (prevTok as V).v === "i") quality = "ɛ";
		else if (pv.v === "e") quality = CLOSED_E.test(word) || (PENULT.has(word) && word.endsWith("ere")) ? "e" : "ɛ";
		else {
			const nextTok = toks[peak + 1];
			const nasal = nextTok && !isV(nextTok) && /^[mnŋ]$/.test(nextTok.c);
			quality = CLOSED_O.test(word) || nasal ? "o" : "ɔ";
		}
	}
	const lastVowel = (() => {
		for (let k = toks.length - 1; k >= 0; k--) if (isV(toks[k])) return k;
		return -1;
	})();
	const out: string[] = [];
	toks.forEach((t, k) => {
		if (!isV(t)) {
			out.push(t.c);
			return;
		}
		if (k === peak) {
			let q = quality;
			if (mark !== "ˈ" && q === "u") q = "ʊ";
			else if (mark !== "ˈ" && q === "i" && k === toks.length - 1 && full.length > 1) q = "ɪ";
			out.push(mark + q);
			return;
		}
		const next = toks[k + 1];
		const prev = toks[k - 1];
		if (t.v === "u") {
			if (t.glide) out.push("w");
			else if (k === 0 && next && isV(next) && full.length > 1) out.push("w");
			else out.push("ʊ");
			return;
		}
		if (t.v === "i") {
			const nextIsPeak = next && isV(next) && k + 1 === peak;
			const glideable = next && isV(next) && (k + 1 === peak || (STRONG.has(next.v) && k < peak)) && !(prev && isV(prev));
			const prev2 = toks[k - 2];
			const afterCluster = prev && !isV(prev) && /^[lr]$/.test(prev.c) && prev2 && !isV(prev2);
			if (prev && isV(prev) && !prev.glide && next && isV(next)) out.push("j"); // aiuto
			else if (nextIsPeak && (/zi[oa]n/.test(full.slice(Math.max(0, full.length - 6))) || afterCluster)) out.push("i");
			else if (glideable) out.push("j");
			else if (prev && isV(prev) && !prev.glide && (prev.v === "a" || prev.v === "u") && !(next && isV(next))) out.push("j");
			else if (full === "grazie" && next && isV(next)) out.push("j");
			else if (k === lastVowel && k === toks.length - 1 && full.length > 1 && !(prev && isV(prev))) out.push("ɪ");
			else out.push("i");
			return;
		}
		out.push(t.v);
	});
	return out.join("");
}

/** Italian text → phonemes. Foreign words are read with Italian spelling, as eSpeak does. */
export function italianPhonemes(text: string): string {
	const clean = normalizeItalian(text);
	const toks = clean.match(/[A-Za-zÀ-ÖØ-öø-ÿ]+(?:['’][A-Za-zÀ-ÖØ-öø-ÿ]+)*|[.,!?;:—…"“”«»()]/g) || [];
	const out: string[] = [];
	for (const t of toks) {
		if (/^[.,!?;:—…"“”«»()]$/.test(t)) {
			out.push(t.replace(/[«»]/g, "\""));
			continue;
		}
		// Elided clitics join the next word: l'acqua, dov'è, all'università.
		const parts = t.toLowerCase().split(/['’]/);
		const main = parts.pop() ?? "";
		const prefix = parts.join("");
		const mark = UNSTRESSED.has(main) && !prefix ? "" : SECONDARY_WORDS.has(main) && !prefix ? "ˌ" : "ˈ";
		if (UNSTRESSED.has(main) && !prefix) {
			// Unstressed clitics: è/ho/ha lose their accent and h.
			const plain = main === "è" ? "e" : main === "ho" ? "o" : main === "ha" ? "a" : main === "hai" ? "ai" : main;
			out.push(plain === "i" ? "i" : wordPhonemes(plain.replace(/[ù]/, "u"), "").replace(/^ʊ$/, "u"));
			continue;
		}
		out.push(wordPhonemes(main, mark, prefix));
	}
	return out
		.join(" ")
		.replace(/ɲɲ([ˈˌ])/g, "ɲ$1") // gn before the stress is short (ingegnere)
		.replace(/ ([.,!?;:…”)])/g, "$1")
		.replace(/([“(]) /g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}
