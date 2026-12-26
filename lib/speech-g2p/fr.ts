/**
 * French text → Kokoro v1.0 phonemes, without eSpeak NG.
 *
 * Kokoro's French voice was trained on eSpeak NG's French (misaki's
 * EspeakG2P), so this aims at its conventions: ʁ, nasal vowels ɑ̃ ɛ̃ ɔ̃ œ̃, a
 * stress mark on each content word's last syllable, schwa dropped after a
 * vowel + one consonant (samedi → samdˈi), and eSpeak's liaisons (s/x/z → z,
 * t, n before a vowel).
 *
 * French spelling is read by rules plus a short list of exceptions written
 * here; no pronunciation dictionary is used (eSpeak's is GPL, and the open
 * word lists we found do not say where their French data came from).
 */

import { byLetterNames, splitStuckDigits, unitWords } from "./stuck-digits";

// ── Numbers ──────────────────────────────────────────────────────────────────
const UNITS = ["zéro", "un", "deux", "trois", "quatre", "cinq", "six", "sept", "huit", "neuf", "dix", "onze", "douze", "treize", "quatorze", "quinze", "seize", "dix-sept", "dix-huit", "dix-neuf"];
const TENS = ["", "", "vingt", "trente", "quarante", "cinquante", "soixante", "soixante", "quatre-vingt", "quatre-vingt"];

function under100(n: number): string {
	if (n < 20) return UNITS[n];
	const t = Math.floor(n / 10);
	let u = n % 10;
	if (t === 7 || t === 9) u += 10;
	const tens = TENS[t];
	if (u === 0) return t === 8 ? "quatre-vingts" : tens;
	if ((u === 1 || u === 11) && t < 8) return `${tens} et ${UNITS[u]}`;
	return `${tens}-${UNITS[u]}`;
}
function under1000(n: number): string {
	const h = Math.floor(n / 100);
	const r = n % 100;
	const out: string[] = [];
	if (h) out.push(h === 1 ? "cent" : `${UNITS[h]} cent${r === 0 ? "s" : ""}`);
	if (r) out.push(under100(r));
	return out.join(" ");
}
export function frenchNumber(n: number): string {
	if (!Number.isFinite(n) || n < 0) return String(n);
	if (n === 0) return "zéro";
	const out: string[] = [];
	const millions = Math.floor(n / 1e6);
	const thousands = Math.floor((n % 1e6) / 1000);
	const rest = n % 1000;
	if (millions) out.push(millions === 1 ? "un million" : `${under1000(millions)} millions`);
	if (thousands) out.push(thousands === 1 ? "mille" : `${under1000(thousands)} mille`);
	if (rest) out.push(under1000(rest));
	return out.join(" ");
}
const digits = (b: string) => [...b].map((d) => UNITS[+d]).join(" ");

const sayUnits = unitWords({ kg: ["un kilo", "kilos"], km: ["un kilomètre", "kilomètres"], cm: ["un centimètre", "centimètres"], h: ["une heure", "heures"], min: ["une minute", "minutes"] });
const sayLetters = byLetterNames("a, bé, cé, dé, e, effe, gé, hache, i, ji, ka, elle, ème, ène, o, pé, ku, erre, esse, té, u, vé, double vé, ixe, i grec, zède");
/** 1er, 2e, 21ème, 2nd. */
const ORDINAL = /\b(\d{1,4})(er|re|ère|nde?|e|eme|ème)(?![A-Za-zÀ-ÖØ-öø-ÿ0-9])/gi;
function frenchOrdinal(n: number, end: string): string {
	if (n === 1) return end === "er" ? "premier" : "première";
	if (end === "nd") return "second";
	if (end === "nde") return "seconde";
	const words = frenchNumber(n);
	if (words.endsWith("cinq")) return `${words}uième`;
	if (words.endsWith("neuf")) return `${words.slice(0, -1)}vième`;
	return `${/(?:e|cents|vingts)$/.test(words) ? words.slice(0, -1) : words}ième`;
}

export function normalizeFrench(text: string): string {
	let s = ` ${text} `;
	s = s.replace(/\b(\d{1,2}) ?[h:] ?(\d{2})\b/g, (_, h, m) => `${h} heure${+h > 1 ? "s" : ""} ${m === "00" ? "" : +m}`);
	const money = (n: string, one: string, many: string) => {
		const [whole, frac] = n.split(/,(?=\d{1,2}$)/);
		let out = `${whole} ${whole.replace(/[.\s]/g, "") === "1" ? one : many}`;
		if (frac && +frac) out += ` ${+frac}`;
		return out;
	};
	s = s.replace(/(\d[\d.\s]*(?:,\d{1,2})?)\s?€|€\s?(\d[\d.\s]*(?:,\d{1,2})?)/g, (_, a, b) => money((a ?? b).trim(), "euro", "euros"));
	s = s.replace(/(\d[\d.\s]*(?:,\d{1,2})?)\s?\$|\$\s?(\d[\d.\s]*(?:,\d{1,2})?)/g, (_, a, b) => money((a ?? b).trim(), "dollar", "dollars"));
	s = s.replace(/(\d)\s?%/g, "$1 pour cent");
	s = splitStuckDigits(sayUnits(s).replace(ORDINAL, (_, n: string, end: string) => frenchOrdinal(+n, end.toLowerCase())), sayLetters);
	s = s.replace(/\b(\d{1,3}(?:[.\s ]\d{3})+)\b(?![,.]\d)/g, (m) => m.replace(/[.\s ]/g, ""));
	s = s.replace(/\b(\d+),(\d+)\b/g, (_, a, b: string) => `${frenchNumber(+a)} virgule ${b.length <= 2 && b[0] !== "0" ? frenchNumber(+b) : digits(b)}`);
	s = s.replace(/\b(\d+)\.(\d+)\b/g, (_, a, b: string) => `${frenchNumber(+a)} point ${digits(b)}`);
	s = s.replace(/\b\d+\b/g, (m) => (m.length > 9 ? digits(m) : frenchNumber(+m)));
	s = s.replace(/&/g, " et ").replace(/@/g, " arobase ").replace(/\+/g, " plus ");
	return s.trim().replace(/\s+/g, " ");
}

// ── Word lists (our own) ─────────────────────────────────────────────────────
/** Whole-word readings that the rules get wrong (no stress marks; added later). */
const LEXICON: Record<string, string> = {
	est: "ɛ", et: "e", les: "le", des: "de", mes: "me", tes: "te", ses: "se", ces: "se", "c'est": "sɛ",
	ai: "e", "j'ai": "ʒe", as: "a", a: "a", eu: "y", ont: "ɔ̃", sont: "sɔ̃", font: "fɔ̃", vont: "vɔ̃",
	monsieur: "məsjø", messieurs: "mesjø", femme: "fam", femmes: "fam", fils: "fis", os: "ɔs",
	oignon: "ɔɲɔ̃", oignons: "ɔɲɔ̃", second: "səɡɔ̃", seconde: "səɡɔ̃d", août: "ut", sept: "sɛt", huit: "ɥit",
	cinq: "sɛ̃k", six: "sis", dix: "dis", neuf: "nœf", vingt: "vɛ̃", cent: "sɑ̃", mille: "mil", ville: "vil", villes: "vil",
	village: "vilaʒ", villages: "vilaʒ", tranquille: "tʁɑ̃kil", tranquillement: "tʁɑ̃kilmɑ̃", million: "miljɔ̃", millions: "miljɔ̃",
	mer: "mɛʁ", fer: "fɛʁ", cher: "ʃɛʁ", chère: "ʃɛʁ", fier: "fjɛʁ", hier: "jɛʁ", hiver: "ivɛʁ", ver: "vɛʁ", vers: "vɛʁ", super: "sypɛʁ",
	enfer: "ɑ̃fɛʁ", amer: "amɛʁ", hamburger: "ɑ̃buʁɡœʁ", ennui: "ɑ̃nɥi", ennuyer: "ɑ̃nɥije", emmener: "ɑ̃mne",
	tous: "tu", plus: "ply", fait: "fɛ", faisons: "fəzɔ̃", monsieur_: "", oui: "wi", ouest: "wɛst", sud: "syd", est_: "ɛst",
	bus: "bys", but: "byt", net: "nɛt", ours: "uʁs", mars: "maʁs", hélas: "elas", tennis: "tenis", parfum: "paʁfœ̃",
	aujourd: "oʒuʁd", "aujourd'hui": "oʒuʁdyi", examen: "ɛɡzamɛ̃", album: "albɔm", maximum: "maksimɔm", minimum: "minimɔm",
	club: "klœb", week: "wik", football: "futbol", internet: "ɛ̃tɛʁnɛt", film: "film", films: "film", sandwich: "sɑ̃dwitʃ",
	pays: "pei", paysage: "peizaʒ", abbaye: "abei", second_: "", chorale: "kɔʁal", orchestre: "ɔʁkɛstʁ", chœur: "kœʁ",
	christ: "kʁist", technique: "tɛknik", écho: "eko", psychologie: "psikɔlɔʒi", question: "kɛstjɔ̃", questions: "kɛstjɔ̃",
	gentil: "ʒɑ̃ti", fusil: "fyzi", outil: "uti", outils: "uti", sourcil: "suʁsi", persil: "pɛʁsi", juillet: "ʒyijɛ",
	femme_: "", moi: "mwa", toi: "twa", soi: "swa", œil: "œj", yeux: "jø", œuf: "œf", œufs: "ø", bœuf: "bœf", bœufs: "bø",
	solennel: "sɔlanɛl", automne: "otɔn", condamner: "kɔ̃dane", baptême: "batɛm", sculpture: "skyltyʁ", compter: "kɔ̃te",
	vidéo: "video", test: "tɛst", tests: "tɛst", comment: "kɔmɑ̃", jean: "ʒɑ̃", longtemps: "lɔ̃tɑ̃", temps: "tɑ̃", juillet_: "",
	vient: "vjɛ̃", tient: "tjɛ̃", devient: "dəvjɛ̃", revient: "ʁəvjɛ̃", obtient: "ɔptjɛ̃", contient: "kɔ̃tjɛ̃", convient: "kɔ̃vjɛ̃", souvient: "suvjɛ̃", vidéos: "video", radio: "ʁadjo", piano: "pjano", stade: "stad", clés: "kle", clé: "kle", clef: "kle",
};
/** Unstressed function words. */
const UNSTRESSED = new Set(
	"le la les l de d du des un une et ou à au aux en dans sur sous pour par je j tu il elle nous vous ils elles on me m te t se s ne n y lui leur ce c cet cette ces mon ton son ma ta sa mes tes ses notre votre nos vos qui que qu quand si mais plus très pas est a ai as sont ne où tout toute tous toutes quel quelle quels quelles chaque comme ça faut parce sans".split(" "),
);
const SECONDARY_WORDS = new Set("avec depuis comment alors beaucoup moi toi toujours jamais avant après chez entre contre quoi".split(" "));
/** Words whose h blocks liaison and elision. */
const H_ASPIRE = /^(?:haut|haute|hauts|hautes|hasard|haricot|héros|honte|hibou|hache|hall|hamac|hangar|hanche|handicap|hareng|haricots|harpe|hausse|héron|hêtre|hockey|homard|hors|hotte|houx|huit|huitième|hurler|hutte|hamster|hamburger|hippie)/;
/** Verbs in -ent read as silent after these (ils parlent). */
const PLURAL_SUBJECT = new Set("ils elles qui".split(" "));

const VOWEL_LETTERS = "aàâäeéèêëiîïoôöuùûüyÿœæ";
const isV = (c: string | undefined) => !!c && VOWEL_LETTERS.includes(c);
const FRONT = (c: string | undefined) => !!c && "eéèêëiîïyÿ".includes(c);
const PH_VOWEL = /[aɑeɛiouyøœəɔƆ]/;

/** French spelling → phonemes for one word (no stress, no liaison). */
function spell(w: string, verb3pl: boolean): string {
	if (LEXICON[w] !== undefined) return LEXICON[w];
	let word = w;
	let tail = "";
	// -ment adverbs and nouns; 3rd-person-plural -ent after ils/elles is silent.
	if (/[^e]ment$/.test(word) && word.length > 5 && !verb3pl) {
		tail = "mɑ̃";
		word = word.slice(0, -4);
	} else if (/[^i]ent$/.test(word) && word.length > 4 && verb3pl) word = word.slice(0, -3);
	else if (/ent$/.test(word) && word.length > 4 && /(?:ient)$/.test(word) && verb3pl) word = word.slice(0, -2);
	const out: string[] = [];
	const n = word.length;
	const at = (k: number) => word[k];
	const rest = (k: number) => word.slice(k);
	for (let i = 0; i < n; i++) {
		const c = word[i];
		const nx = word[i + 1];
		const nx2 = word[i + 2];
		const prev = word[i - 1];
		const last = i === n - 1;
		const r = rest(i);
		// Nasal: vowel group + n/m not followed by a vowel or n/m.
		const nasalAfter = (len: number) => {
			const m = word[i + len];
			const after = word[i + len + 1];
			return (m === "n" || m === "m") && !isV(after) && after !== "n" && after !== "m" && !(m === "m" && after === "n" && false);
		};
		// ── Vowels ──
		if (r.startsWith("eau")) {
			out.push("o");
			i += 2;
			continue;
		}
		if (r.startsWith("ien") && nasalAfter(2) && !(word.slice(i + 3) === "ne" || word.slice(i + 3) === "nes")) {
			out.push(/^ien[tc]/.test(r) && i > 0 ? "jɑ̃" : "jɛ̃");
			i += 2;
			continue;
		}
		if ((r.startsWith("ain") || r.startsWith("aim") || r.startsWith("ein")) && nasalAfter(2)) {
			out.push("ɛ̃");
			i += 2;
			continue;
		}
		if (r.startsWith("oin") && nasalAfter(2)) {
			out.push("wɛ̃");
			i += 2;
			continue;
		}
		if (r.startsWith("oi") || r.startsWith("oî")) {
			out.push("wa");
			i++;
			continue;
		}
		if (r.startsWith("oy") && isV(nx2)) {
			out.push("waj");
			i++;
			continue;
		}
		if (r.startsWith("ay") && isV(nx2)) {
			out.push("ɛj");
			i++;
			continue;
		}
		if (r.startsWith("ou") || r.startsWith("où") || r.startsWith("oû")) {
			const afterOu = word.slice(i + 2);
			out.push(isV(nx2) && !/^(?:e|es|ent|ill)/.test(afterOu) ? "w" : "u");
			i++;
			continue;
		}
		if (r.startsWith("ai") || r.startsWith("aî") || r.startsWith("ei") || r.startsWith("eî")) {
			// -aille, -ail, -eil(le): aj/ɛj
			if (/^(?:ail|aill)/.test(r) && (r === "ail" || r.startsWith("aill"))) {
				out.push("aj");
				i += r.startsWith("aill") ? 3 : 2;
				if (word.slice(i + 1) === "e" || word.slice(i + 1) === "es") i = n;
				continue;
			}
			if (/^(?:eil|eill)/.test(r) && (r === "eil" || r.startsWith("eill"))) {
				out.push("ɛj");
				i += r.startsWith("eill") ? 3 : 2;
				if (word.slice(i + 1) === "e" || word.slice(i + 1) === "es") i = n;
				continue;
			}
			out.push(r === "ai" && i > 0 ? "e" : "ɛ");
			i++;
			continue;
		}
		if (r.startsWith("au")) {
			out.push("o");
			i++;
			continue;
		}
		if (r.startsWith("œu") || r.startsWith("eu")) {
			const after = word.slice(i + 2);
			// Closed ø at the end or before a silent consonant / -se; open œ before a sounded consonant.
			const laterVowel = /[aiouyéèêàâôûî]|e(?!s?$)/.test(after);
			out.push(laterVowel || /^(?:$|s$|x$|t$|z$|se|ses|tre|ble)/.test(after) ? "ø" : "œ");
			i++;
			continue;
		}
		if (c === "œ") {
			out.push("œ");
			continue;
		}
		if (c === "a" || c === "à" || c === "â" || c === "ä") {
			if ((nx === "n" || nx === "m") && nasalAfter(1) && c === "a") {
				out.push("ɑ̃");
				i++;
				continue;
			}
			out.push("a");
			continue;
		}
		if (c === "o" || c === "ô" || c === "ö") {
			if ((nx === "n" || nx === "m") && nasalAfter(1) && c === "o") {
				out.push("ɔ̃");
				i++;
				continue;
			}
			// o is closed at the end of a word or before a silent final consonant or z-sound, open elsewhere.
			const after = word.slice(i + 1);
			// A final ô (tôt, bientôt) is long in eSpeak.
			out.push(c === "ô" && /^[stx]*$/.test(after) ? "oː" : c === "ô" || /^(?:$|s$|t$|x$|z|se$|ses$|tion)/.test(after) ? "o" : "Ɔ");
			continue;
		}
		if (c === "u" || c === "ù" || c === "û" || c === "ü") {
			if ((nx === "n" || nx === "m") && nasalAfter(1) && c === "u") {
				out.push("œ̃");
				i++;
				continue;
			}
			out.push("y");
			continue;
		}
		if (c === "i" || c === "î" || c === "ï" || c === "y" || c === "ÿ") {
			if ((nx === "n" || nx === "m") && nasalAfter(1) && (c === "i" || c === "y")) {
				out.push("ɛ̃");
				i++;
				continue;
			}
			// -ill- → ij (fille, juillet) except ville/mille/tranquille (lexicon).
			if (c === "i" && nx === "l" && nx2 === "l" && i > 0) {
				out.push(/[aɑeɛiouyøœɔ]$/.test(out[out.length - 1] ?? "") ? "j" : "ij");
				i += 2;
				if (word.slice(i + 1) === "e" || word.slice(i + 1) === "es" || word.slice(i + 1) === "ent") i = n;
				continue;
			}
			if (c === "y" && (i === 0 || !isV(prev)) && isV(nx)) out.push("j");
			else if (isV(nx) && i > 0 && !/^(?:e|es|ent)$/.test(word.slice(i + 1)) && !/[^aɑeɛiouyøœɔ][ʁl]$/.test(out.join(""))) out.push("j");
			else out.push("i");
			continue;
		}
		if (c === "é") {
			out.push("e");
			continue;
		}
		if (c === "è" || c === "ê" || c === "ë") {
			out.push("ɛ");
			continue;
		}
		if (c === "e") {
			const after = word.slice(i + 1);
			if ((nx === "n" || nx === "m") && nasalAfter(1)) {
				// -en after i/y/é is ɛ̃ (bien, européen); -ent/-ens elsewhere ɑ̃.
				out.push(/[iyé]/.test(prev ?? "") ? "ɛ̃" : "ɑ̃");
				i++;
				continue;
			}
			if (i === 0 && (r.startsWith("enn") || r.startsWith("emm"))) {
				out.push("ɑ̃");
				i++;
				continue;
			}
			if (after === "" || after === "s") {
				// Final -e/-es: silent, but sounded in one-syllable words (le, de, je).
				if (!out.some((p) => PH_VOWEL.test(p))) out.push("ə");
				i = n;
				continue;
			}
			if (after === "nt" && verb3pl) {
				i = n;
				continue;
			}
			if (/^(?:r|rs|z|d|ds)$/.test(after) && out.some((p) => PH_VOWEL.test(p))) {
				out.push("e");
				i = n;
				continue;
			}
			if (/^(?:t|ts)$/.test(after)) {
				out.push("ɛ");
				i = n;
				continue;
			}
			if (after.startsWith("x")) {
				out.push("ɛ");
				continue;
			}
			// e before two consonants or a final sounded consonant is ɛ; in an open syllable ə.
			const c1 = word[i + 1];
			const c2 = word[i + 2];
			const doubled = c1 && c1 === c2 && !isV(c1);
			const closedCluster = c1 && c2 && !isV(c1) && !isV(c2) && !/^(?:[bcdfgptv][rl]|ch|ph|th|gn)$/.test(c1 + c2);
			const finalSounded = after.length === 1 && /[clfr]/.test(after);
			out.push(doubled || closedCluster || finalSounded ? "ɛ" : "ə");
			continue;
		}
		// ── Consonants ──
		const finalSilent = (last && !/[cfrlq]/.test(c)) || (/^[dgpstxz]+$/.test(word.slice(i)) && i > 0 && /[aeiouyéèêàâôûî]/.test(word.slice(0, i)));
		if (finalSilent && !(c === "s" && n <= 2)) continue;
		switch (c) {
			case "c":
				if (nx === "h") {
					out.push(/^chr/.test(r) ? "k" : "ʃ");
					i++;
				} else if (nx === "c" && FRONT(nx2)) {
					out.push("ks");
					i++;
				} else if (FRONT(nx)) out.push("s");
				else if (last && /(?:anc|onc|orc|ac)$/.test(word) && /(?:blanc|franc|tronc|porc|estomac|tabac)$/.test(word)) {
					/* silent */
				} else out.push("k");
				if (nx === "c" && !FRONT(nx2)) i++;
				break;
			case "ç":
				out.push("s");
				break;
			case "g":
				if (nx === "n") {
					out.push("ɲ");
					i++;
				} else if (nx === "u" && FRONT(nx2)) {
					out.push("ɡ");
					i++;
				} else if (FRONT(nx)) {
					out.push("ʒ");
					if (nx === "e" && isV(nx2) && nx2 !== "e") i++;
				} else out.push("ɡ");
				if (nx === "g") i++;
				break;
			case "h":
				break;
			case "j":
				out.push("ʒ");
				break;
			case "l":
				out.push("l");
				if (nx === "l") i++;
				break;
			case "p":
				if (nx === "h") {
					out.push("f");
					i++;
				} else {
					out.push("p");
					if (nx === "p") i++;
				}
				break;
			case "q":
				out.push("k");
				if (nx === "u") i++;
				break;
			case "r":
				out.push("ʁ");
				if (nx === "r") i++;
				break;
			case "s":
				if (nx === "s") {
					out.push("s");
					i++;
				} else if (nx === "c" && FRONT(nx2)) {
					out.push("s");
					i++;
				} else if (nx === "c" && nx2 === "h") {
					out.push("ʃ");
					i += 2;
				} else if (i > 0 && isV(prev) && isV(nx)) out.push("z");
				else out.push("s");
				break;
			case "t":
				if (nx === "h") {
					out.push("t");
					i++;
				} else if (nx === "i" && /^ti(?:on|el|elle|ence|ent[^s]|ents?$|eux|euse|al|aux)/.test(r) && prev !== "s" && i > 0 && !/^tient$/.test(r)) out.push("s");
				else {
					out.push("t");
					if (nx === "t") i++;
				}
				break;
			case "x":
				if (i === 1 && word[0] === "e" && isV(nx)) out.push("ɡz");
				else if (i === 1 && word[0] === "e") out.push("ks");
				else out.push("ks");
				break;
			case "w":
				out.push("w");
				break;
			case "z":
				out.push("z");
				break;
			default:
				if (/[bdfkmnv]/.test(c)) {
					out.push(c);
					if (nx === c) i++;
				}
		}
	}
	// Plain o: open before ʁ or a nasal consonant, or when it closes the last syllable; closed elsewhere.
	const ph = out.join("") + tail;
	return ph.replace(/Ɔ(?=([^aɑeɛiouyøœɔəƆ]*)([aɑeɛiouyøœɔəƆ]?))/g, (_m, cons: string, vowelAfter: string) => {
		if (vowelAfter) return /^[ʁnm]/.test(cons) ? "ɔ" : "o";
		return cons && !/^z/.test(cons) ? "ɔ" : "o";
	});
}

/** Drop ə after a full vowel + one consonant when a consonant follows (samedi, maintenant). */
function dropSchwas(p: string): string {
	const chars = [...p];
	const vowelAt = (k: number) => k >= 0 && /[aɑeɛiouyøœɔ]/.test(chars[k]);
	for (let k = 2; k < chars.length - 1; k++) {
		if (chars[k] !== "ə") continue;
		let j = k - 1;
		if (chars[j] === "̃") continue;
		const cons = chars[j];
		let before = j - 1;
		if (chars[before] === "̃") before--;
		const nextIsCons = chars[k + 1] && !/[aɑeɛiouyøœɔəj]/.test(chars[k + 1]) && chars[k + 1] !== "̃";
		if (cons && cons !== "̃" && !/[aɑeɛiouyøœɔə]/.test(cons) && vowelAt(before) && nextIsCons) {
			chars.splice(k, 1);
			k--;
		}
		j = 0;
	}
	return chars.join("");
}

const LAST_VOWEL = /([aɑeɛiouyøœɔ]̃?)([^aɑeɛiouyøœɔ]*)$/;
function addStress(p: string, mark: string): string {
	if (!mark) return p;
	return p.replace(LAST_VOWEL, `${mark}$1$2`);
}

const PUNCT = /^[.,!?;:—…"“”«»()]$/;
const VOWEL_START = /^[ˈˌ]?[aɑeɛiouyøœɔ]/;

/** French text → phonemes. */
export function frenchPhonemes(text: string): string {
	const clean = normalizeFrench(text).replace(/’/g, "'");
	const toks = clean.match(/[A-Za-zÀ-ÖØ-öø-ÿœŒæÆ]+(?:['-][A-Za-zÀ-ÖØ-öø-ÿœŒæÆ]+)*|[.,!?;:—…"“”«»()]/g) || [];
	type W = { text: string; ph: string; liaison?: string; hAspire?: boolean; punct?: boolean };
	const words: W[] = [];
	toks.forEach((tok, idx) => {
		if (PUNCT.test(tok)) {
			words.push({ text: tok, ph: tok.replace(/[«»]/g, "\""), punct: true });
			return;
		}
		const lower = tok.toLowerCase();
		const prevWord = idx > 0 ? toks[idx - 1].toLowerCase() : "";
		// Elisions (l', d', j', qu', c'est) and hyphenated words join without a space.
		const pieces = lower.split(/(?<=')|-/).filter(Boolean);
		const parts: string[] = [];
		let liaison: string | undefined;
		pieces.forEach((piece, k) => {
			const elided = piece.endsWith("'");
			const bare = piece.replace(/'$/, "");
			if (elided) {
				const ELIDED: Record<string, string> = { l: "l", d: "d", j: "ʒ", qu: "k", c: "s", n: "n", s: "s", m: "m", t: "t", jusqu: "ʒysk", lorsqu: "lɔʁsk", puisqu: "pɥisk" };
				parts.push(ELIDED[bare] ?? spell(bare, false));
				return;
			}
			const lexKey = pieces.slice(0, k + 1).join("");
			// -ent is a silent verb ending after a subject (ils, a plural noun, a clitic) or in -aient/-nnent.
			const DETERMINERS = /^(?:les|des|mes|tes|ses|ces|nos|vos|leurs|aux|quelques|plusieurs|deux|trois)$/;
			const pluralSubject = PLURAL_SUBJECT.has(prevWord) || (/[sx]$/.test(prevWord) && !DETERMINERS.test(prevWord) && !/^(?:dans|sous|vers|chez|sans|après|depuis|plus|très|pas|mais|alors|toujours|jamais|vous|nous)$/.test(prevWord));
			const verb3pl = /ent$/.test(bare) && (pluralSubject || /^(?:se|s'en|s'|en|y|leur|lui|ne|n'|nous|vous)$/.test(prevWord) || /(?:nnent|aient|ssent|llent|ttent|oient|uient)$/.test(bare));
			let ph = lexKey !== piece && LEXICON[lexKey] !== undefined ? LEXICON[lexKey] : spell(bare, verb3pl);
			if (lexKey !== piece && LEXICON[lexKey] !== undefined) parts.length = 0;
			ph = dropSchwas(ph);
			if (k > 0 && bare === "je") ph = "ʒ"; // puis-je
			const pronounAfterHyphen = k > 0 && /^(?:vous|nous|tu|je|il|elle|ils|elles|on|moi|toi|le|la|les|lui|leur|y|en|ce)$/.test(bare);
			const fullPieces = pieces.filter((p) => !p.endsWith("'")).length;
			const mark = pronounAfterHyphen || (UNSTRESSED.has(bare) && fullPieces === 1) ? "" : SECONDARY_WORDS.has(bare) ? "ˌ" : "ˈ";
			parts.push(addStress(ph, mark));
			// Liaison consonant from the written ending.
			if (k === pieces.length - 1) {
				const properNoun = /^[A-ZÀ-Ö]/.test(tok) && idx > 0 && !PUNCT.test(toks[idx - 1]);
				if (/[sxz]$/.test(bare) && !properNoun) liaison = "z";
				else if (/^(?:est|sont|ont|font|vont|petit|grand|quand|tout|maintenant|était|avait|fait|doit|peut|veut|vient|soit)$/.test(bare) || /(?:aient|nnent|ssent)$/.test(bare) || (verb3pl && /ent$/.test(bare)))
					liaison = "t";
				else if (/^(?:un|mon|ton|son|on|en|bien|rien|aucun|bon)$/.test(bare)) liaison = "n";
			}
		});
		words.push({ text: lower, ph: parts.join(""), liaison, hAspire: H_ASPIRE.test(lower) });
	});
	// Liaisons and numbers before consonants.
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		const next = words[i + 1];
		if (w.punct) continue;
		const nextVowel = next && !next.punct && !next.hAspire && (VOWEL_START.test(next.ph) || /^h/.test(next.text));
		if (/^(?:six|dix)$/.test(w.text)) {
			if (nextVowel) w.ph = w.ph.replace(/s$/, "z");
			else if (next && !next.punct) w.ph = w.ph.replace(/s$/, "");
			continue;
		}
		if (/^(?:huit|vingt)$/.test(w.text) && next && !next.punct && !nextVowel && w.text === "huit") w.ph = w.ph.replace(/t$/, "");
		if (!nextVowel || !w.liaison || w.text === "et") continue;
		if (w.liaison === "n" && /n$/.test(w.ph)) continue;
		if (w.liaison === "t" && /t$/.test(w.ph)) continue;
		if (w.liaison === "z" && /[sz]$/.test(w.ph)) {
			w.ph = w.ph.replace(/s$/, "z");
			continue;
		}
		w.ph += w.liaison;
	}
	return words
		.map((w) => w.ph)
		.join(" ")
		.replace(/ ([.,!?;:…”)])/g, " $1")
		.replace(/ ([,.…”)])/g, "$1")
		.replace(/([“(]) /g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}
