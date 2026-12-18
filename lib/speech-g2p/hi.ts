/**
 * Hindi (Devanagari) text → Kokoro v1.0 phonemes, without eSpeak NG.
 *
 * Kokoro's Hindi voices were trained on eSpeak NG's Hindi (misaki's
 * EspeakG2P), so this aims at its conventions: long vowels aː iː uː eː oː ɛː
 * ɔː, short ɪ ʊ ə (ʌ when stressed), aspirates kʰ…bʰ, retroflex ʈ ɖ ɳ ʂ and ड़
 * as "r.", र → ɾ, व → ʋ, ज → ɟ, च → c.
 *
 * Schwa deletion follows Ohala's rule (right to left, a schwa between a
 * vowel + consonant and a consonant + vowel goes; a final schwa goes unless
 * the word ends in a cluster closed by a sonorant). Stress falls on the
 * heaviest syllable, as in eSpeak's Hindi. Latin-script words go to `english`.
 */

// ── Numbers ──────────────────────────────────────────────────────────────────
const UPTO99 =
	"शून्य एक दो तीन चार पाँच छह सात आठ नौ दस ग्यारह बारह तेरह चौदह पंद्रह सोलह सत्रह अठारह उन्नीस बीस इक्कीस बाईस तेईस चौबीस पच्चीस छब्बीस सत्ताईस अट्ठाईस उनतीस तीस इकतीस बत्तीस तैंतीस चौंतीस पैंतीस छत्तीस सैंतीस अड़तीस उनतालीस चालीस इकतालीस बयालीस तैंतालीस चवालीस पैंतालीस छियालीस सैंतालीस अड़तालीस उनचास पचास इक्यावन बावन तिरपन चौवन पचपन छप्पन सत्तावन अट्ठावन उनसठ साठ इकसठ बासठ तिरसठ चौंसठ पैंसठ छियासठ सड़सठ अड़सठ उनहत्तर सत्तर इकहत्तर बहत्तर तिहत्तर चौहत्तर पचहत्तर छिहत्तर सतहत्तर अठहत्तर उन्यासी अस्सी इक्यासी बयासी तिरासी चौरासी पचासी छियासी सत्तासी अट्ठासी नवासी नब्बे इक्यानबे बानबे तिरानबे चौरानबे पचानबे छियानबे सत्तानबे अट्ठानबे निन्यानबे".split(
		" ",
	);

/** Indian grouping: करोड़ (10⁷), लाख (10⁵), हज़ार, सौ. */
export function hindiNumber(n: number): string {
	if (!Number.isFinite(n) || n < 0) return String(n);
	if (n < 100) return UPTO99[n];
	const out: string[] = [];
	const parts: Array<[number, string]> = [
		[1e7, "करोड़"],
		[1e5, "लाख"],
		[1e3, "हज़ार"],
		[100, "सौ"],
	];
	for (const [size, name] of parts) {
		if (n >= size) {
			out.push(`${hindiNumber(Math.floor(n / size))} ${name}`);
			n %= size;
		}
	}
	if (n) out.push(UPTO99[n]);
	return out.join(" ");
}

export function normalizeHindi(text: string): string {
	let s = text.replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966));
	s = s.replace(/(?:₹|Rs\.?)\s?(\d[\d,]*)/g, (_, n) => `${n} रुपये`);
	s = s.replace(/(\d)\s?%/g, "$1 प्रतिशत");
	s = s.replace(/\b(\d{1,2}):(\d{2})\b/g, (_, h, m) => `${+h} बजकर ${+m} मिनट`);
	s = s.replace(/(\d),(?=\d)/g, "$1");
	s = s.replace(/(\d+)\.(\d+)/g, (_, a, b: string) => `${hindiNumber(+a)} दशमलव ${[...b].map((d) => UPTO99[+d]).join(" ")}`);
	s = s.replace(/\d+/g, (m) => (m.length > 9 ? [...m].map((d) => UPTO99[+d]).join(" ") : hindiNumber(+m)));
	return s.replace(/\s+/g, " ").trim();
}

// ── Letters ──────────────────────────────────────────────────────────────────
const CONS: Record<string, string> = {
	क: "k", ख: "kʰ", ग: "ɡ", घ: "ɡʰ", ङ: "ŋ",
	च: "c", छ: "cʰ", ज: "ɟ", झ: "ɟʰ", ञ: "ɲ",
	ट: "ʈ", ठ: "ʈʰ", ड: "ɖ", ढ: "ɖʰ", ण: "ɳ",
	त: "t", थ: "tʰ", द: "d", ध: "dʰ", न: "n",
	प: "p", फ: "pʰ", ब: "b", भ: "bʰ", म: "m",
	य: "j", र: "ɾ", ल: "l", व: "ʋ", श: "ʃ", ष: "ʂ", स: "s", ह: "h", ळ: "ɭ",
};
/** Consonant + nukta. */
const NUKTA: Record<string, string> = { क: "q", ख: "x", ग: "ɣ", ज: "z", फ: "f", ड: "r.", ढ: "r.h", य: "j" };
const PRECOMPOSED: Record<string, string> = { "क़": "क़", "ख़": "ख़", "ग़": "ग़", "ज़": "ज़", "ड़": "ड़", "ढ़": "ढ़", "फ़": "फ़", "य़": "य़" };
/** Vowel letters and signs → [short/long kind, phoneme]. */
const VOWEL_LETTER: Record<string, string> = { अ: "ə", आ: "aː", इ: "ɪ", ई: "iː", उ: "ʊ", ऊ: "uː", ऋ: "ɾɪ", ए: "eː", ऐ: "ɛː", ओ: "oː", औ: "ɔː", ऑ: "ɔ", ऍ: "ɛː", ॲ: "ɛː" };
const VOWEL_SIGN: Record<string, string> = { "ा": "aː", "ि": "ɪ", "ी": "iː", "ु": "ʊ", "ू": "uː", "ृ": "ɾɪ", "े": "eː", "ै": "ɛː", "ो": "oː", "ौ": "ɔː", "ॉ": "ɔ", "ॅ": "ɛː" };
const VIRAMA = "्";
const NUKTA_SIGN = "़";
const ANUSVARA = "ं";
const CHANDRABINDU = "ँ";
const VISARGA = "ः";

type VSeg = { v: string; nasal?: boolean; schwa?: boolean; light?: boolean };
type Seg = { c: string } | VSeg;
const isVowelSeg = (s: Seg | undefined): s is VSeg => !!s && "v" in s;
const SONORANT = /^(?:m|n|ɾ|l|j|ʋ|ɳ)$/;

/** Devanagari word → segments with inherent schwas marked, before deletion. */
function segments(word: string): Seg[] {
	const w = word.normalize("NFD").replace(/[क़ख़ग़ज़ड़ढ़फ़य़]/g, (c) => PRECOMPOSED[c] ?? c);
	const out: Seg[] = [];
	const chars = [...w];
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i];
		if (CONS[ch]) {
			let c = CONS[ch];
			if (chars[i + 1] === NUKTA_SIGN) {
				c = NUKTA[ch] ?? c;
				i++;
			}
			// क्ष is kʃ in eSpeak's Hindi.
			const prevC = out[out.length - 1];
			if (c === "ʂ" && prevC && !isVowelSeg(prevC) && prevC.c === "k") c = "ʃ";
			out.push({ c });
			const next = chars[i + 1];
			if (next === VIRAMA) {
				i++;
				continue;
			}
			if (next && VOWEL_SIGN[next]) {
				out.push({ v: VOWEL_SIGN[next] });
				i++;
			} else out.push({ v: "ə", schwa: true });
			continue;
		}
		if (VOWEL_LETTER[ch]) {
			out.push({ v: VOWEL_LETTER[ch] });
			continue;
		}
		if (ch === ANUSVARA || ch === CHANDRABINDU) {
			const last = out[out.length - 1];
			if (isVowelSeg(last)) {
				last.nasal = true;
				last.schwa = false; // a nasalised inherent vowel is never deleted
			}
			continue;
		}
		if (ch === VISARGA) out.push({ c: "h" });
	}
	return out;
}

/** Ohala's schwa deletion, right to left. */
function deleteSchwas(segs: Seg[]): Seg[] {
	const s = [...segs];
	const last = s[s.length - 1];
	if (isVowelSeg(last) && last.schwa) {
		// Keep a final schwa after a cluster closed by a sonorant (फ़िल्म, चंद्र, मुख्य).
		const c1 = s[s.length - 2];
		const c0 = s[s.length - 3];
		const cluster = c1 && !isVowelSeg(c1) && c0 && !isVowelSeg(c0) && SONORANT.test(c1.c);
		if (!cluster && s.length > 2) s.pop();
	}
	for (let i = s.length - 2; i >= 2; i--) {
		const seg = s[i];
		if (!isVowelSeg(seg) || !seg.schwa) continue;
		const c = s[i - 1];
		const v = s[i - 2];
		const c2 = s[i + 1];
		const v2 = s[i + 2];
		if (!isVowelSeg(c) && isVowelSeg(v) && c2 && !isVowelSeg(c2) && isVowelSeg(v2)) {
			// eSpeak keeps a schwa after h but counts h with the syllable before it (रहती → ɾˈʌhəti).
			if (c.c === "h") seg.light = true;
			else s.splice(i, 1);
		}
	}
	return s;
}

type Syl = { onset: string[]; v: string; nasal: boolean; coda: string[]; schwa: boolean; light?: boolean };

function syllables(segs: Seg[]): Syl[] {
	const out: Syl[] = [];
	let cons: string[] = [];
	for (const seg of segs) {
		if (!isVowelSeg(seg)) {
			cons.push(seg.c);
			continue;
		}
		if (out.length) {
			// One consonant goes to the next syllable; the rest close the previous one.
			const keep = cons.length <= 1 ? 0 : cons.length - 1;
			out[out.length - 1].coda.push(...cons.slice(0, keep));
			cons = cons.slice(keep);
		}
		out.push({ onset: cons, v: seg.v, nasal: !!seg.nasal, coda: [], schwa: seg.v === "ə", light: seg.light });
		cons = [];
	}
	if (out.length) out[out.length - 1].coda.push(...cons);
	return out;
}

const LONG = /ː$/;
function weight(s: Syl, next?: Syl): number {
	const long = LONG.test(s.v) || s.v === "ɛː" || s.v === "ɔː";
	const coda = s.coda.length + (s.nasal && !long ? 1 : 0) + (next?.light ? 1 : 0);
	const n = (long ? 2 : 1) + Math.min(coda, long ? 1 : 2);
	return Math.min(n, 3);
}

/** Unstressed function words and the ones with a secondary stress, as written. */
const UNSTRESSED = new Set("का की के को से में है हैं और मैं हो तो था थे थी न हूँ हूं".split(" "));
const LEXICON: Record<string, string> = { क्या: "kːjaː", क्यों: "kːjˈõ", क्योंकि: "kːjˈõkɪ" };
const SECONDARY = new Set("आप हम यह वह मेरा मेरी मेरे हमारा हमारी हमारे आपका आपकी आपके आपको मुझे तुम".split(" "));

function wordPhonemes(word: string): string {
	if (LEXICON[word]) return LEXICON[word];
	const segs = deleteSchwas(segments(word));
	const syl = syllables(segs);
	if (!syl.length) return segs.map((s) => ("c" in s ? s.c : "")).join("");
	const mark = UNSTRESSED.has(word) ? "" : SECONDARY.has(word) ? "ˌ" : "ˈ";
	// Stress: the rightmost heaviest non-final syllable; a superheavy final one wins ties.
	let stressed = 0;
	if (syl.length > 1) {
		let best = -1;
		for (let i = 0; i < syl.length - 1; i++) if (!syl[i].light && weight(syl[i], syl[i + 1]) >= best) [best, stressed] = [weight(syl[i], syl[i + 1]), i];
		const lastW = weight(syl[syl.length - 1]);
		if (lastW === 3 && lastW >= best) stressed = syl.length - 1;
	}
	const lastIdx = syl.length - 1;
	for (let i = 0; i < lastIdx; i++) {
		const c = syl[i].coda[syl[i].coda.length - 1];
		const o = syl[i + 1].onset[0];
		if (c && o && /^[tcd]$/.test(c) && o.replace("ʰ", "") === c) {
			syl[i].coda.pop();
			syl[i + 1].onset[0] = `${o}ː`;
		}
	}
	const firstHeavy = syl.length > 1 && weight(syl[0], syl[1]) >= 2;
	return syl
		.map((s, i) => {
			let v = s.v;
			// Word-final ई/इ is short i.
			if (i === lastIdx && !s.coda.length && (v === "iː" || v === "ɪ")) v = "i";
			if (i === stressed && mark === "ˈ" && v === "ə") v = "ʌ";
			if (i === 0 && v === "ə" && !s.onset.length) v = "ʌ";
			if (s.nasal) {
				const next = syl[i + 1];
				const nextC = s.coda[0] ?? next?.onset[0];
				// ं after a short a before a stop becomes that stop's nasal; elsewhere the vowel is nasal.
				if ((v === "ə" || v === "ʌ") && nextC && /^[kɡcɟʈɖtdpb]/.test(nextC)) {
					const NASAL: Record<string, string> = { k: "ŋ", ɡ: "ŋ", c: "ɲ", ɟ: "n", ʈ: "ɳ", ɖ: "ɳ", t: "n", d: "n", p: "m", b: "m" };
					v += NASAL[nextC[0]] ?? "n";
				} else {
					// Nasal vowels: ẽː keeps its length, the others are written short (hɛ̃, hũ, ɟʌhã).
					const base = v.replace("ː", "").replace("ʊ", "u").replace("ɪ", "i");
					v = `${base}\u0303${base === "e" ? "ː" : ""}`;
				}
			}
			let m = "";
			if (i === stressed) m = mark;
			else if (mark === "ˈ" && i === 0 && (stressed >= 2 || (stressed >= 1 && firstHeavy && s.onset.length > 0))) m = "ˌ";
			else if (
				mark === "ˈ" &&
				i === lastIdx &&
				i > stressed &&
				!s.coda.length &&
				LONG.test(s.v) &&
				(i - stressed >= 2 || (syl[i - 1].coda.length > 0 && syl[i - 1].coda[syl[i - 1].coda.length - 1] !== s.onset[0]) || !!syl[i - 1].light || !!syl[stressed + 1]?.light)
			)
				m = "ˌ";
			// ɪ before o/a vowels gets a j glide (वीडियो, भाइयों).
			const glide = i > 0 && !s.onset.length && /^[ɪi]/.test(syl[i - 1].v) && /^[oaʊ]/.test(s.v) ? "j" : "";
			// Doubled t and c are written long (कुत्ता → kʊtːaː).
			const onset = s.onset.join("");
			let coda = s.coda.join("");
			const nxt = syl[i + 1]?.onset[0];
			if (coda && nxt && coda === nxt && (coda === "t" || coda === "c")) coda = "ː";
			return glide + (coda === "ː" ? "" : "") + onset + m + v + coda;
		})
		.join("")
		.replace(/əj$/, "ˌɛj"); // समय → sˈʌmˌɛj
}

/** Hindi text → phonemes; `english` reads Latin-script words. */
export function hindiPhonemes(text: string, english?: (t: string) => string): string {
	const clean = normalizeHindi(text);
	const toks = clean.match(/[ऀ-ॣ॰-ॿ]+|[A-Za-z][A-Za-z'’-]*|[.,!?;:—…"“”()।॥]/g) || [];
	const out: string[] = [];
	for (const [k, t] of toks.entries()) {
		// eSpeak drops the danda; between sentences it becomes "." so the voice pauses there.
		if (/^[।॥]$/.test(t)) {
			if (k < toks.length - 1) out.push(".");
			continue;
		}
		if (/^[.,!?;:—…"“”()]$/.test(t)) out.push(t);
		else if (/^[A-Za-z]/.test(t)) out.push(english ? english(t) : t.toLowerCase());
		else out.push(wordPhonemes(t));
	}
	return out
		.join(" ")
		.replace(/ ([.,!?;:…”)])/g, "$1")
		.replace(/([“(]) /g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}
