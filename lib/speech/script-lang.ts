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
