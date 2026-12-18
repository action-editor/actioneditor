/**
 * Which model translates a Kokoro language pair, and how a script is cut up
 * for it: the box's copy of lib/browser-ai/translate-models.ts (the app's
 * in-browser translation), so a fleet box, the vision server and the GPU
 * panel translate as the app's tab does (translate-local.mjs).
 * test/browser-translate.test.ts holds the two in lockstep.
 *
 * Helsinki opus-mt (int8, CC-BY-4.0) where Xenova published the pair;
 * M2M100 418M (int8, MIT) for the rest, and for the pairs where it read
 * better on the 2026-11-24 set: English → Portuguese (opus-mt-en-ROMANCE
 * ignored its >>pt<< token and wrote a French/Spanish mix), English ↔ Hindi
 * and Chinese → English. Eleven pairs between two non-English languages go
 * through English, each step with its best model. One sentence at a time:
 * opus-mt drops sentences when given several.
 */

export const TRANSLATE_LANGS = ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"];

export function isTranslateLang(code) {
	return typeof code === "string" && TRANSLATE_LANGS.includes(code);
}

/** Xenova opus-mt pairs that exist on the hub for our languages. */
export const OPUS_PAIRS = Object.freeze({
	"en-es": "opus-mt-en-es",
	"es-en": "opus-mt-es-en",
	"en-fr": "opus-mt-en-fr",
	"fr-en": "opus-mt-fr-en",
	"en-it": "opus-mt-en-it",
	"it-en": "opus-mt-it-en",
	"en-zh": "opus-mt-en-zh",
	"ja-en": "opus-mt-ja-en",
	"es-fr": "opus-mt-es-fr",
	"fr-es": "opus-mt-fr-es",
	"es-it": "opus-mt-es-it",
	"it-es": "opus-mt-it-es",
	"it-fr": "opus-mt-it-fr",
	"pt-en": "opus-mt-ROMANCE-en",
});

export const M2M_VARIANT = "m2m100_418M";

/** Pairs that read better in two steps through English than in one. */
const PIVOT_VIA_EN = new Set(["es-fr", "fr-ja", "pt-it", "pt-ja", "ja-es", "ja-fr", "ja-it", "zh-es", "zh-fr", "zh-it", "zh-ja"]);

/** The steps a translation takes: one pair, or two through English. Null when there is nothing to do. */
export function translationRoute(source, target) {
	if (!isTranslateLang(source) || !isTranslateLang(target) || source === target) return null;
	if (PIVOT_VIA_EN.has(`${source}-${target}`)) {
		return [
			{ source, target: "en" },
			{ source: "en", target },
		];
	}
	return [{ source, target }];
}

export function modelForVariant(variant) {
	return `Xenova/${variant}`;
}

/** The one model for a direct pair, or null. */
export function planTranslation(source, target) {
	if (!isTranslateLang(source) || !isTranslateLang(target) || source === target) return null;
	const opus = OPUS_PAIRS[`${source}-${target}`];
	if (opus) {
		return {
			variant: opus,
			model: modelForVariant(opus),
			kind: "opus-mt",
			...(opus === "opus-mt-en-ROMANCE" ? { prefix: ">>pt<< " } : {}),
		};
	}
	return {
		variant: M2M_VARIANT,
		model: modelForVariant(M2M_VARIANT),
		kind: "m2m100",
		srcLang: source,
		tgtLang: target,
	};
}

/** Every model any pair of the eight languages uses: what a machine keeps on disk. */
export function translateModels() {
	const out = new Set();
	for (const source of TRANSLATE_LANGS) {
		for (const target of TRANSLATE_LANGS) {
			for (const leg of translationRoute(source, target) ?? []) out.add(planTranslation(leg.source, leg.target).model);
		}
	}
	return [...out].sort();
}

/** Marian models take about 512 tokens; this keeps a chunk well under that. */
export const TRANSLATE_CHUNK_CHARS = 400;

/** Short words with a full stop that do not end a sentence ("Mr. Smith"), and a single initial. */
const ABBREVIATION = /(?:^|\s)(?:mr|mrs|ms|dr|st|sr|sra|srta|jr|prof|ing|sig|dott|mme|mlle|vs|etc|e\.g|i\.e|ej|ca|nº|n°|[a-z])\.$/i;

function sentencesOf(paragraph) {
	const out = [];
	const re = /[.!?]+["'”’»)\]]*(\s+|$)|[。！？]+["'”’」』）]*(\s*)/g;
	let from = 0;
	let m;
	// biome-ignore lint/suspicious/noAssignInExpressions: the usual exec loop
	while ((m = re.exec(paragraph))) {
		const end = m.index + m[0].length;
		const gap = m[1] ?? m[2] ?? "";
		const text = paragraph.slice(from, end - gap.length);
		if (m[0].startsWith(".") && ABBREVIATION.test(text) && end < paragraph.length) continue;
		if (text.trim()) out.push({ text: text.trim(), gap });
		from = end;
		if (m[0].length === 0) re.lastIndex++;
	}
	const rest = paragraph.slice(from);
	if (rest.trim()) out.push({ text: rest.trim(), gap: "" });
	return out;
}

/** One sentence per chunk, with the whitespace between them; a sentence longer than `max` is cut at a space. */
export function splitForTranslation(text, max = TRANSLATE_CHUNK_CHARS) {
	const out = [];
	const parts = text.split(/(\n+)/);
	for (let i = 0; i < parts.length; i += 2) {
		const paragraph = parts[i];
		const breakAfter = parts[i + 1] ?? "";
		const sentences = sentencesOf(paragraph);
		if (!sentences.length) {
			if (out.length) out[out.length - 1].gap += breakAfter;
			continue;
		}
		for (const sentence of sentences) {
			let rest = sentence.text;
			while (rest.length > max) {
				let cut = rest.lastIndexOf(" ", max);
				if (cut <= 0) cut = max;
				out.push({ text: rest.slice(0, cut).trim(), gap: " " });
				rest = rest.slice(cut).trim();
			}
			if (rest) out.push({ text: rest, gap: sentence.gap });
		}
		out[out.length - 1].gap = breakAfter || (i + 2 < parts.length ? "" : out[out.length - 1].gap);
	}
	if (out.length) out[out.length - 1].gap = "";
	return out;
}

/** Scripts written without spaces between words (packages/openreel-core caption-layout UNSPACED). */
const UNSPACED = /[　-〿぀-ヿㇰ-ㇿ㐀-䶿一-鿿豈-﫿＀-￯฀-໿က-႟ក-៿]/u;

function wordsSpaced(before, after) {
	const last = Array.from(before.trimEnd()).pop() ?? "";
	const first = Array.from(after.trimStart())[0] ?? "";
	return !(UNSPACED.test(last) || UNSPACED.test(first));
}

/** Translated chunks back with the source's whitespace; no space between two sentences next to Chinese or Japanese. */
export function joinTranslated(chunks, translated) {
	let out = "";
	chunks.forEach((c, i) => {
		const text = (translated[i] ?? "").trim();
		const next = (translated[i + 1] ?? "").trim();
		const gap = /^[ \t]+$/.test(c.gap) && next && !wordsSpaced(text, next) ? "" : c.gap;
		out += `${text}${gap}`;
	});
	return out.trim();
}
