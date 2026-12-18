/**
 * Text → Kokoro v1.0 phonemes for every Kokoro voice language we can speak
 * without eSpeak NG: American and British English, Mandarin, Japanese,
 * Spanish, Italian, Brazilian Portuguese, Hindi, French: every language Kokoro
 * v1.0 has voices for. The voice id's first letter is its language code
 * (a/b/z/j/e/i/p/h/f).
 *
 * Data files are read through `io`, so the same code runs in the speech
 * worker (fetch) and in Node tests (fs).
 */
import { Language } from "@met4citizen/headtts/modules/language-en-us.mjs";
import { createEnglishG2P, type Lexicon } from "./en";
import { spanishPhonemes } from "./es";
import { italianPhonemes } from "./it";
import { frenchPhonemes } from "./fr";
import { hindiPhonemes } from "./hi";
import { portuguesePhonemes } from "./pt";
import { japanesePhonemes, type KuromojiTokenizer } from "./ja";
import { buildKuromojiTokenizer } from "./kuromoji-dictionary";
import { chinesePhonemes } from "./zh";

export type G2PLanguage = "en-us" | "en-gb" | "zh" | "ja" | "es" | "it" | "pt-br" | "hi" | "fr";

export type G2PIo = {
	/** UTF-8 text of a data file, by path relative to the data root. */
	text(path: string): Promise<string>;
	/** Decompressed bytes of a kuromoji dictionary file (`kuromoji/<name>.dat.gz`). */
	gzipBytes(path: string): Promise<ArrayBuffer>;
};

/** Data files, relative to the data root (scripts/build-speech-g2p.mjs writes them). */
export const G2P_DATA = {
	lexicon: (loc: "us" | "gb", kind: "gold" | "silver") => `misaki/${loc}_${kind}.json`,
	cmudict: "headtts/en-us.txt",
	kuromoji: (file: string) => `kuromoji/${file}`,
} as const;

export function voiceLanguage(voice: string): G2PLanguage | null {
	const m = /^([a-z])[fm]_/.exec(String(voice || ""));
	switch (m?.[1]) {
		case "a":
			return "en-us";
		case "b":
			return "en-gb";
		case "z":
			return "zh";
		case "j":
			return "ja";
		case "e":
			return "es";
		case "i":
			return "it";
		case "p":
			return "pt-br";
		case "h":
			return "hi";
		case "f":
			return "fr";
		default:
			return null;
	}
}

export type Phonemizer = {
	/** Loads what `lang` needs (lexicons, dictionaries). Safe to call repeatedly. */
	prepare(lang: G2PLanguage, text?: string): Promise<void>;
	phonemize(text: string, lang: G2PLanguage): Promise<string>;
};

export function createPhonemizer(io: G2PIo): Phonemizer {
	let fallback: Promise<InstanceType<typeof Language>> | null = null;
	const english = new Map<"us" | "gb", Promise<(t: string) => string>>();
	let kuromoji: Promise<KuromojiTokenizer> | null = null;

	function loadFallback() {
		fallback ??= io.text(G2P_DATA.cmudict).then((dict) => {
			const lang = new Language();
			lang.dictionary = {};
			for (const line of dict.split("\n")) if (line && !line.startsWith(";")) lang.addToDictionary(line);
			return lang;
		});
		return fallback;
	}
	function loadEnglish(loc: "us" | "gb") {
		let p = english.get(loc);
		if (!p) {
			p = Promise.all([
				io.text(G2P_DATA.lexicon(loc, "gold")).then((t) => JSON.parse(t) as Lexicon),
				io.text(G2P_DATA.lexicon(loc, "silver")).then((t) => JSON.parse(t) as Lexicon),
				loadFallback(),
			]).then(([gold, silver, fb]) => createEnglishG2P({ british: loc === "gb", gold, silver, fallback: fb }));
			p.catch(() => english.delete(loc));
			english.set(loc, p);
		}
		return p;
	}
	function loadKuromoji() {
		if (!kuromoji) {
			kuromoji = buildKuromojiTokenizer((f) => io.gzipBytes(G2P_DATA.kuromoji(f)));
			kuromoji.catch(() => {
				kuromoji = null;
			});
		}
		return kuromoji;
	}
	// Latin words inside Chinese, Japanese or Hindi text are read as American English.
	const needsEnglish = (text?: string) => text == null || /[A-Za-z]/.test(text);

	return {
		async prepare(lang, text) {
			if (lang === "es" || lang === "it" || lang === "pt-br" || lang === "fr") return;
			if (lang === "en-us" || lang === "en-gb") await loadEnglish(lang === "en-gb" ? "gb" : "us");
			else if (lang === "ja") await Promise.all([loadKuromoji(), needsEnglish(text) ? loadEnglish("us") : null]);
			else if (needsEnglish(text)) await loadEnglish("us");
		},
		async phonemize(text, lang) {
			if (lang === "es") return spanishPhonemes(text);
			if (lang === "it") return italianPhonemes(text);
			if (lang === "pt-br") return portuguesePhonemes(text);
			if (lang === "fr") return frenchPhonemes(text);
			if (lang === "en-us" || lang === "en-gb") return (await loadEnglish(lang === "en-gb" ? "gb" : "us"))(text);
			const en = needsEnglish(text) ? await loadEnglish("us") : undefined;
			if (lang === "zh") return chinesePhonemes(text, en);
			if (lang === "hi") return hindiPhonemes(text, en);
			return japanesePhonemes(await loadKuromoji(), text, en);
		},
	};
}
