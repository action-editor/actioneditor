import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { createEnglishG2P, normalizeEnglish } from "../lib/speech-g2p/en";
import { createPhonemizer, voiceLanguage } from "../lib/speech-g2p/index";
import { normalizeSpanish, spanishPhonemes } from "../lib/speech-g2p/es";
import { frenchPhonemes, normalizeFrench } from "../lib/speech-g2p/fr";
import { hindiNumber, hindiPhonemes } from "../lib/speech-g2p/hi";
import { italianNumber, italianPhonemes, normalizeItalian } from "../lib/speech-g2p/it";
import { normalizePortuguese, portugueseNumber, portuguesePhonemes } from "../lib/speech-g2p/pt";
import { japanesePhonemes } from "../lib/speech-g2p/ja";
import { buildKuromojiTokenizer } from "../lib/speech-g2p/kuromoji-dictionary";
import { chinesePhonemes } from "../lib/speech-g2p/zh";

// Words as misaki's us_gold has them; the fallback stands in for HeadTTS.
const GOLD = {
	hello: "həlˈO",
	there: "ðˈɛɹ",
	this: "ðˈɪs",
	is: "ˈɪz",
	voice: "vˈYs",
	test: "tˈɛst",
	apple: "ˈæpᵊl",
	cat: "kˈæt",
	walk: "wˈɔk",
	wait: "wˈAt",
	read: { DEFAULT: "ɹˈid", VBD: "ɹˈɛd" },
	G: "ʤˈi",
	P: "pˈi",
	T: "tˈi",
	twenty: "twˈɛnti",
	five: "fˈIv",
	dollars: "dˈɑləɹz",
	and: "ænd",
	cents: "sˈɛnts",
	nineteen: "nˌIntˈin",
	ninety: "nˈIndi",
	nine: "nˈIn",
};
const fallback = { generate: (w: string) => ({ phonemes: [`<${w}>`] }) };
const en = createEnglishG2P({ gold: GOLD, silver: {}, fallback });

test("Kokoro voice ids map to the languages we can phonemize", () => {
	assert.equal(voiceLanguage("af_heart"), "en-us");
	assert.equal(voiceLanguage("bm_george"), "en-gb");
	assert.equal(voiceLanguage("zf_xiaobei"), "zh");
	assert.equal(voiceLanguage("jm_kumo"), "ja");
	assert.equal(voiceLanguage("ef_dora"), "es");
	assert.equal(voiceLanguage("if_sara"), "it");
	assert.equal(voiceLanguage("pm_alex"), "pt-br");
	assert.equal(voiceLanguage("hf_alpha"), "hi");
	assert.equal(voiceLanguage("ff_siwis"), "fr");
	assert.equal(voiceLanguage("xx_nobody"), null);
	assert.equal(voiceLanguage("clone:abc"), null);
});

test("English words come from the lexicon, with misaki's rules around them", () => {
	assert.equal(en("Hello there, this is a voice test."), "həlˈO ðˈɛɹ, ðˈɪs ˈɪz ɐ vˈYs tˈɛst.");
	// the before a vowel; plurals, past tense and -ing from a known stem
	assert.equal(en("the apple"), "ði ˈæpᵊl");
	assert.equal(en("the cats walked"), "ðə kˈæts wˈɔkt");
	assert.equal(en("waiting"), "wˈATɪŋ");
	// several readings and no tagger: DEFAULT
	assert.equal(en("read"), "ɹˈid");
	// acronyms the lexicon lacks are spelled; unknown words go to the fallback
	assert.equal(en("GPT"), "ʤˌipˌitˈi");
	// (stress is added when the fallback gives none)
	assert.equal(en("Zorblax"), "<Zorblˈax>");
});

test("English numbers, money and times are read as words", () => {
	assert.equal(normalizeEnglish("$25.05"), "twenty-five dollars and five cents");
	assert.equal(normalizeEnglish("the 1990s"), "the nineteen nineties");
	assert.equal(normalizeEnglish("at 9:05 a.m."), "at nine oh five [[ˌAˈɛm]]");
	assert.equal(normalizeEnglish("in 2025"), "in twenty twenty-five");
	assert.equal(normalizeEnglish("2025 people"), "two thousand and twenty-five people");
	assert.equal(normalizeEnglish("Dr. Smith"), "doctor Smith");
});

test("a number with letters against it is read, not left out", () => {
	// "3D" was said "D", "MP4" was said "MP" and "R2D2" "R D".
	assert.equal(en("5G"), "fˈIv ʤˈi");
	assert.equal(en("GPT5"), "ʤˌipˌitˈi fˈIv");
	for (const [written, said] of [
		["a 3D model", "a three D model"],
		["4K", "four K"],
		["an mp4", "an MP four"],
		["R2D2", "R two D two"],
		["COVID19", "COVID nineteen"],
		["1.5x", "one point five X"],
		// Alone, "a" is the article; "co" is a word.
		["A4 paper", "[[ˈA]] four paper"],
		["CO2", "C O two"],
		["1080p", "ten eighty P"],
		["1920x1080", "nineteen twenty by ten eighty"],
		["16x9", "sixteen by nine"],
		["60fps", "sixty frames per second"],
		["1h or 24h", "one hour or twenty-four hours"],
		["3.5mm", "three point five millimeters"],
		["$10k", "ten thousand dollars"],
		["$2.5M", "two point five million dollars"],
		["at 5pm.", "at five [[pˌiˈɛm]] ."],
		["5:30 PM", "five thirty [[pˌiˈɛm]]"],
		// Endings that have a word of their own.
		["the 3rd of the 90s", "the third of the nineties"],
		["49ers", "forty-nine ers"],
		["2 Ms. Smiths", "two miz Smiths"],
		["$100 T-shirt", "one hundred dollars T-shirt"],
	] as const) {
		assert.equal(normalizeEnglish(written), said);
	}
	assert.equal(normalizeSpanish("un modelo 3D en 4K, 24h, 10km"), "un modelo tres de en cuatro ka, veinticuatro horas, diez kilómetros");
	assert.equal(normalizeFrench("3D, MP4, le 1er et le 21e, 24h"), "trois dé, ème pé quatre, le premier et le vingt et unième, vingt-quatre heures");
	assert.equal(normalizeItalian("3D, 4K, 1h"), "tre di, quattro cappa, un'ora");
	assert.equal(normalizePortuguese("3D, 4K, 1h"), "três dê, quatro cá, uma hora");
});

test("Mandarin follows misaki's pinyin → IPA with Kokoro's tone arrows", () => {
	assert.equal(chinesePhonemes("你好。"), "ni↓xau↓.");
	// 一 changes tone before a fourth tone (一个) but not inside a number (十一)
	assert.match(chinesePhonemes("一个"), /^i↗/);
	assert.match(chinesePhonemes("十一"), /i→$/);
	// numbers become Chinese numerals before reading
	assert.equal(chinesePhonemes("3"), "sa→n");
	// Latin text goes to the English converter
	assert.match(chinesePhonemes("用Shopify做", () => "ʃˈɑpɪfi"), / ʃˈɑpɪfi /);
});

test("Japanese reads kuromoji's pronunciations through cutlet's kana table", async () => {
	const tokenizer = await buildKuromojiTokenizer(async (f) => {
		const b = gunzipSync(readFileSync(`node_modules/kuromoji/dict/${f}`));
		return new Uint8Array(b).buffer;
	});
	assert.equal(japanesePhonemes(tokenizer, "こんにちは。"), "koɲɲiʨiβa.");
	// volitional ましょう is a long vowel
	assert.match(japanesePhonemes(tokenizer, "行きましょう。"), /maɕoː\.$/);
	// counters after numbers
	assert.match(japanesePhonemes(tokenizer, "11月24日"), /ʥɨːiʨiɡaʦɨ ɲiʥɨːjoʔka/);
	assert.match(japanesePhonemes(tokenizer, "3本"), /sambo|saɴboɴ|sambon|samboɴ/);
});

test("the phonemizer loads only the data a language needs", async () => {
	const read: string[] = [];
	const ph = createPhonemizer({
		text: async (p) => {
			read.push(p);
			throw new Error("no English data in this test");
		},
		gzipBytes: async (p) => {
			read.push(p);
			const b = gunzipSync(readFileSync(`node_modules/kuromoji/dict/${p.replace("kuromoji/", "")}`));
			return new Uint8Array(b).buffer;
		},
	});
	assert.equal(await ph.phonemize("你好", "zh"), "ni↓xau↓");
	assert.equal(read.length, 0);
	assert.equal(await ph.phonemize("こんにちは", "ja"), "koɲɲiʨiβa");
	assert.ok(read.every((p) => p.startsWith("kuromoji/")));
});

test("Spanish follows eSpeak's conventions Kokoro's Spanish voices learned", () => {
	// stress, ʎ, softened b/d/g between vowels across words, word-final d before a pause
	assert.equal(spanishPhonemes("Hola, ¿cómo estás? Me llamo Dora y vivo en Madrid."), "ˈola, ¿kˈomo estˈas? me ʎˈamo ðˈoɾa i βˈiβo en maðɾˈid.");
	// n assimilates across words; a stressed e closed by n opens
	assert.equal(spanishPhonemes("un banco, tengo"), "ˈum bˈanko, tˈɛŋɡo");
	// long words get secondary stresses; -mente keeps both stresses
	assert.equal(spanishPhonemes("universidad"), "ˌuniβˌeɾsiðˈad");
	assert.equal(spanishPhonemes("rápidamente"), "rˈapiðamˈente");
	// diphthongs and hiatus
	assert.equal(spanishPhonemes("aire, peine, país, pingüino"), "ˈIɾe, pˈAne, paˈis, pˌiŋɡuˈino");
	assert.equal(normalizeSpanish("Tengo 25 años y 1.500 €."), "Tengo veinticinco años y mil quinientos euros.");
	assert.equal(normalizeSpanish("el 21% a las 10:30"), "el veintiuno por ciento a las diez y treinta");
});

test("Italian: geminates, unstressed u/i, gn and gli, open o before rr", () => {
	assert.equal(italianPhonemes("Ciao, come stai? Il cane corre."), "ʧˈao, kˌome stˈaj? il kˈane kˈɔrɾe.");
	assert.equal(italianPhonemes("Gnocchi, sciarpa, gli occhi."), "ɲˈokːɪ, ʃˈarpa, ʎɪ ˈɔkːɪ.");
	assert.equal(italianNumber(1999), "millenovecentonovantanove");
	assert.equal(italianNumber(23), "ventitré");
});

test("Brazilian Portuguese: final vowels, rr → x, nasal endings, hyphenated words", () => {
	assert.equal(portuguesePhonemes("Olá, tudo bem? O cachorro corre muito rápido."), "olˈa, tˈudʊ bˈAŋ? ʊ kˌaʃˈoxʊ kˈɔxy mwˈiŋtʊ xˈapidʊ.");
	assert.equal(portuguesePhonemes("Bem-vindos ao nosso canal."), "bˈAŋvˈiŋdʊz W nˌɔsʊ kɐ̃nˈW.");
	assert.equal(portugueseNumber(1250), "mil duzentos e cinquenta");
});

test("Hindi: schwa deletion, weight stress, ड़ as r., nasal vowels", () => {
	assert.equal(hindiPhonemes("आप कैसे हैं?"), "ˌaːp kˈɛːseː hɛ̃?");
	assert.equal(hindiPhonemes("कमला लड़का"), "kˈʌmlˌaː lˈʌr.kˌaː");
	assert.equal(hindiPhonemes("मैं घर जा रहा हूँ। कल मिलेंगे।").includes("."), true); // a mid-text danda pauses
	assert.equal(hindiNumber(125000), "एक लाख पच्चीस हज़ार");
});

test("French: final stress, silent endings, liaison, elision", () => {
	assert.equal(frenchPhonemes("Bonjour, comment ça va ? Je m'appelle Sophie."), "bɔ̃ʒˈuʁ, kɔmˌɑ̃ sa vˈa ? ʒə mapˈɛl sofˈi.");
	assert.equal(frenchPhonemes("Les enfants ont mangé."), "lez ɑ̃fˈɑ̃z ˈɔ̃ mɑ̃ʒˈe.");
	assert.equal(normalizeFrench("Il a 91 ans."), "Il a quatre-vingt-onze ans.");
});

/** One server's `generated/speech-g2p/speech-g2p.js`, which says where it was told its dictionaries are. */
function serverWithRules(name: string): { url: string; remove: () => void } {
	const root = mkdtempSync(join(tmpdir(), "speech-rules-"));
	mkdirSync(join(root, "generated/speech-g2p"), { recursive: true });
	writeFileSync(join(root, "package.json"), '{ "type": "module" }');
	writeFileSync(
		join(root, "generated/speech-g2p/speech-g2p.js"),
		`export const voiceLanguage = () => "en";
export const createBrowserPhonemizer = (dictionaries) => ({ phonemize: async () => ${JSON.stringify(name)} + " " + dictionaries });`,
	);
	return { url: pathToFileURL(root).href, remove: () => rmSync(root, { recursive: true, force: true }) };
}

test("the pronunciation rules come with the site, their dictionaries from its storage", async () => {
	const site = serverWithRules("site");
	// The storage's copy: kept by browsers for a year, and older than the site's until somebody copies it again.
	const storage = serverWithRules("storage");
	try {
		const { createKokoroEngine } = await import(pathToFileURL(join(process.cwd(), "public/cfs-web/kokoro-engine.js")).href);
		const split = createKokoroEngine({ origin: site.url, assets: storage.url, wasmPaths: "" });
		assert.equal(await split.phonemize("3D", "af_heart"), `site ${storage.url}/generated/speech-g2p/`);
		// Everything on one address, as on every host that ships all of public/.
		const whole = createKokoroEngine({ origin: site.url, wasmPaths: "" });
		assert.equal(await whole.phonemize("3D", "af_heart"), `site ${site.url}/generated/speech-g2p/`);
	} finally {
		site.remove();
		storage.remove();
	}

	const { readSplit, splitOf } = await import("../scripts/tanstack/asset-split-check.mjs");
	assert.equal(splitOf("generated/speech-g2p/speech-g2p.js", readSplit()), "ship");
	assert.equal(splitOf("generated/speech-g2p/misaki/us_gold.json", readSplit()), "remote");
	const { files } = JSON.parse(readFileSync("scripts/tanstack/remote-assets.json", "utf8")) as { files: Array<{ path: string }> };
	assert.ok(!files.some((f) => f.path === "generated/speech-g2p/speech-g2p.js"));
});
