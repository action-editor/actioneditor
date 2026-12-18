/**
 * Which browser model translates a Kokoro language pair, and how a script is
 * cut up for it. Pure; the worker and the family adapter read this table.
 *
 * Helsinki opus-mt (int8, 75–110 MB a pair) where Xenova published the pair;
 * M2M100 418M (int8, ~610 MB, MIT) for the rest, which today means
 * English → Japanese (the only opus-mt en→ja is bible-trained) and pairs
 * between two non-English languages opus-mt does not cover. It replaced
 * NLLB-200 distilled 600M, whose CC-BY-NC-4.0 license rules out commercial
 * use; on the same 14 sentences the two were about as good and as fast.
 *
 * Measured 2026-11-24 (10 script-style sentences in all 8 languages, chrF
 * against human references, q8 as the tab runs them): M2M100 beats opus-mt
 * for English → Portuguese (75 vs 44: opus-mt-en-ROMANCE ignored its >>pt<<
 * token in transformers.js and wrote a French/Spanish mix), English → Hindi
 * (60 vs 45), Hindi → English (76 vs 69) and Chinese → English (73 vs 68),
 * so those pairs moved to M2M100. Some pairs between two non-English
 * languages read better through English with the best model for each step
 * (PIVOT_VIA_EN, `translationRoute`); a pair moved only for a gain of 2 or
 * more. Portuguese → English still rides opus-mt-ROMANCE-en. Weights come from the Hugging Face
 * hub over CORS and are kept in Cache Storage by transformers.js, so the first
 * use of a pair downloads it once per browser partition.
 */

import { captionWordsSpaced } from "../../packages/actioneditor-core/src/text/caption-layout";

export const TRANSLATE_LANGS = ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"] as const;
export type TranslateLang = (typeof TRANSLATE_LANGS)[number];

export function isTranslateLang(code: unknown): code is TranslateLang {
	return typeof code === "string" && (TRANSLATE_LANGS as readonly string[]).includes(code);
}

/** Xenova opus-mt pairs that exist on the hub for our languages. */
const OPUS_PAIRS: Record<string, string> = {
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
};

export const M2M_VARIANT = "m2m100_418M";

/**
 * Pairs that read better in two steps through English than in one (chrF on
 * the 2026-11-24 set, one step → two): es→fr 81→85, fr→ja 35→38, pt→it
 * 74→79, pt→ja 35→37, ja→es 63→72, ja→fr 63→75, ja→it 58→71, zh→es 60→65,
 * zh→fr 58→67, zh→it 57→66, zh→ja 31→34.
 */
const PIVOT_VIA_EN = new Set(["es-fr", "fr-ja", "pt-it", "pt-ja", "ja-es", "ja-fr", "ja-it", "zh-es", "zh-fr", "zh-it", "zh-ja"]);

/**
 * The steps a translation takes: one pair, or two through English. Each step
 * is a direct pair for `planTranslation`. Null when there is nothing to do.
 */
export function translationRoute(source: string, target: string): Array<{ source: TranslateLang; target: TranslateLang }> | null {
	if (!isTranslateLang(source) || !isTranslateLang(target) || source === target) return null;
	if (PIVOT_VIA_EN.has(`${source}-${target}`)) {
		return [
			{ source, target: "en" },
			{ source: "en", target },
		];
	}
	return [{ source, target }];
}

export interface TranslatePlan {
	/** The ledger variant (lib/browser-ai/model-sizes.ts matches "opus-mt" / "m2m100" by prefix). */
	variant: string;
	/** Hub id. */
	model: string;
	kind: "opus-mt" | "m2m100";
	/** Prepended to every chunk (the ROMANCE models pick the target this way). */
	prefix?: string;
	/** M2M100 language codes: our own two-letter codes. */
	srcLang?: string;
	tgtLang?: string;
}

export function modelForVariant(variant: string): string {
	return `Xenova/${variant}`;
}

/**
 * The one model for a direct pair. Null when a language is not one Kokoro
 * speaks, or source equals target. Callers that translate go through
 * `translationRoute` first, which may split the pair in two.
 */
export function planTranslation(source: string, target: string): TranslatePlan | null {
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

/** The plan a ledger variant stands for, with the M2M100 codes filled from the pair. */
export function planForVariant(variant: string, source?: string, target?: string): TranslatePlan {
	const kind = variant.startsWith("m2m100") ? "m2m100" : "opus-mt";
	return {
		variant,
		model: modelForVariant(variant),
		kind,
		...(variant === "opus-mt-en-ROMANCE" ? { prefix: ">>pt<< " } : {}),
		...(kind === "m2m100" && isTranslateLang(source) && isTranslateLang(target)
			? { srcLang: source, tgtLang: target }
			: {}),
	};
}

/** Marian models take about 512 tokens; this keeps a chunk well under that. */
export const TRANSLATE_CHUNK_CHARS = 400;

export interface TranslateChunk {
	text: string;
	/** Whitespace that followed this chunk in the source, put back on join. */
	gap: string;
}

/**
 * Short words with a full stop that do not end a sentence ("Mr. Smith"), in
 * the eight languages. A single capital with a stop ("J. Smith") counts too.
 */
const ABBREVIATION = /(?:^|\s)(?:mr|mrs|ms|dr|st|sr|sra|srta|jr|prof|ing|sig|dott|mme|mlle|vs|etc|e\.g|i\.e|ej|ca|nº|n°|[a-z])\.$/i;

/**
 * The sentences of one paragraph, each with the whitespace after it. A
 * sentence ends at . ! ? followed by a space or the end (so "3.5" and
 * "actioneditor.com" stay whole), and at a Chinese or Japanese 。！？ anywhere.
 * A stop after an abbreviation does not end one.
 */
function sentencesOf(paragraph: string): TranslateChunk[] {
	const out: TranslateChunk[] = [];
	const re = /[.!?]+["'”’»)\]]*(\s+|$)|[。！？]+["'”’」』）]*(\s*)/g;
	let from = 0;
	let m: RegExpExecArray | null;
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

/**
 * Cut a script into one sentence per chunk, keeping the whitespace between
 * them so the translation keeps the script's shape. A sentence longer than
 * `max` is cut at a space.
 *
 * One sentence at a time because opus-mt drops sentences when given several:
 * on five three-sentence scripts (2026-11-24) Spanish → Italian lost 5 of 15
 * sentences sent together and none sent one by one (chrF 68.5 → 81.7), and
 * every other pair tried lost some too (en→it 77.2 → 87.5, it→es 77.3 →
 * 81.4, en→es 85.5 → 86.1, es→en 84.7 → 87.1).
 */
export function splitForTranslation(text: string, max = TRANSLATE_CHUNK_CHARS): TranslateChunk[] {
	const out: TranslateChunk[] = [];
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
			// One very long sentence: cut at spaces.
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

/**
 * Put translated chunks back with the source's whitespace. A space between
 * two sentences is dropped next to Chinese or Japanese (an English script
 * translated into them reads 今天。明天, not 今天。 明天), and added where a
 * Chinese or Japanese script had none (こんにちは。元気？ into French reads
 * "Bonjour. Ça va ?", not "Bonjour.Ça va ?").
 */
export function joinTranslated(chunks: TranslateChunk[], translated: string[]): string {
	let out = "";
	chunks.forEach((c, i) => {
		const text = (translated[i] ?? "").trim();
		const next = (translated[i + 1] ?? "").trim();
		const spaced = Boolean(next) && captionWordsSpaced(text, next);
		const gap = c.gap === "" && spaced ? " " : /^[ \t]+$/.test(c.gap) && next && !spaced ? "" : c.gap;
		out += `${text}${gap}`;
	});
	return out.trim();
}
