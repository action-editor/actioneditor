/** Kokoro language codes, and a light guess of which language a script is in. */

export const LANG_NAME: Record<string, string> = {
	en: "English",
	ja: "Japanese",
	zh: "Chinese",
	es: "Spanish",
	fr: "French",
	hi: "Hindi",
	it: "Italian",
	pt: "Portuguese",
};

const ID_LANG: Record<string, string> = {
	a: "en",
	b: "en",
	e: "es",
	f: "fr",
	h: "hi",
	i: "it",
	j: "ja",
	p: "pt",
	z: "zh",
};

const STOP: Record<string, string[]> = {
	en: [
		"the",
		"and",
		"is",
		"to",
		"of",
		"hello",
		"this",
		"you",
		"for",
		"with",
		"that",
		"a",
	],
	es: [
		"el",
		"la",
		"los",
		"las",
		"que",
		"hola",
		"una",
		"es",
		"por",
		"para",
		"con",
		"del",
	],
	fr: [
		"le",
		"les",
		"des",
		"une",
		"est",
		"bonjour",
		"je",
		"vous",
		"dans",
		"pour",
		"avec",
		"pas",
	],
	it: [
		"il",
		"che",
		"non",
		"ciao",
		"una",
		"sono",
		"questo",
		"per",
		"con",
		"della",
	],
	pt: [
		"não",
		"nao",
		"uma",
		"olá",
		"ola",
		"você",
		"voce",
		"para",
		"com",
		"dos",
		"das",
		"este",
	],
};

/** Kokoro ids start with the language letter. A clone has no Kokoro language. */
export function kokoroVoiceLang(voiceId: string | null | undefined): string {
	const id = String(voiceId || "").trim();
	if (!id || id.startsWith("clone:") || id.includes("://")) return "";
	if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(id)) return "";
	return ID_LANG[id.charAt(0).toLowerCase()] || "";
}

/** Empty when there is nothing to read. Latin text with no clear language is English. */
export function detectScriptLang(text: string | null | undefined): string {
	const value = String(text || "").trim();
	if (!value) return "";
	if (/[\u3040-\u30ff]/.test(value)) return "ja";
	if (/[\u4e00-\u9fff]/.test(value)) return "zh";
	if (/[\u0900-\u097f]/.test(value)) return "hi";
	const words = value
		.toLowerCase()
		.split(/[^a-zà-öø-ÿ']+/i)
		.filter(Boolean);
	if (!words.length) return "";
	let best = "";
	let bestScore = 0;
	let second = 0;
	for (const [code, list] of Object.entries(STOP)) {
		const score = words.filter((word) => list.includes(word)).length;
		if (score > bestScore) {
			second = bestScore;
			bestScore = score;
			best = code;
		} else if (score > second) second = score;
	}
	if (bestScore >= 1 && bestScore > second) return best;
	return "en";
}

/** Words a language is full of and its neighbours lack: Spanish and Portuguese share "que" and "para", so neither is here. */
const OWN_WORDS: Record<string, ReadonlySet<string>> = {
	en: new Set("the and you that this with they was what your there would are have it we".split(" ")),
	es: new Set("y los las el es pero muy más está también porque cuando hay eso así aquí qué".split(" ")),
	fr: new Set("et les des est une dans pour pas vous nous avec je sur qui mais cette du".split(" ")),
	it: new Set("il che è di gli della sono non per anche più questo nel ma perché ho".split(" ")),
	pt: new Set("não uma você com em um isso são muito também então é ele mas os seu".split(" ")),
	hi: new Set("है हैं और में का की के को से था थे थी नहीं ने मैं भी".split(" ")),
};

/**
 * The language a transcript is in, or "" when it is not clearly one of ours.
 * Unlike detectScriptLang it never guesses: to name the wrong language is worse
 * than to name none.
 */
export function clearScriptLang(text: string | null | undefined): string {
	const value = String(text || "").normalize("NFC").toLowerCase();
	const kana = value.match(/[\u3040-\u30ff]/g)?.length ?? 0;
	const han = value.match(/[\u4e00-\u9fff]/g)?.length ?? 0;
	const words = value.match(/[\p{L}\p{M}]+/gu)?.filter((word) => !/[\u3040-\u30ff\u4e00-\u9fff]/.test(word)) ?? [];
	// Japanese is written with both, Chinese with none of the first.
	if (kana + han > words.length * 2) return kana * 10 > han ? "ja" : "zh";
	let best = "";
	let most = 0;
	let second = 0;
	for (const [code, own] of Object.entries(OWN_WORDS)) {
		const found = words.filter((word) => own.has(word)).length;
		if (found > most) {
			second = most;
			most = found;
			best = code;
		} else if (found > second) second = found;
	}
	return most >= 4 && most * 10 >= words.length && most >= second * 2 ? best : "";
}

/**
 * Set when the script and the Kokoro voice are different languages.
 * The voice should read a translation, which the user can edit.
 */
export function translationPair(
	script: string | null | undefined,
	voiceId: string | null | undefined,
): { source: string; target: string } | null {
	const source = detectScriptLang(script);
	const target = kokoroVoiceLang(voiceId);
	if (!source || !target || source === target) return null;
	return { source, target };
}
