/** Voice language labels from the Kokoro list, and a light guess of the script language. */

export const LANG_NAME = {
	en: "English",
	ja: "Japanese",
	zh: "Chinese",
	es: "Spanish",
	fr: "French",
	hi: "Hindi",
	it: "Italian",
	pt: "Portuguese",
};

export function voiceLangCode(label) {
	const name = String(label || "");
	if (name.includes("English")) return "en";
	if (name === "Japanese") return "ja";
	if (name === "Chinese") return "zh";
	if (name === "Spanish") return "es";
	if (name === "French") return "fr";
	if (name === "Hindi") return "hi";
	if (name === "Italian") return "it";
	if (name === "Portuguese") return "pt";
	return "";
}

const ID_LANG = { a: "en", b: "en", e: "es", f: "fr", h: "hi", i: "it", j: "ja", p: "pt", z: "zh" };

/** Kokoro ids start with the language letter: if_sara is Italian. */
export function voiceIdLang(id) {
	const letter = String(id || "").trim().charAt(0).toLowerCase();
	return ID_LANG[letter] || "";
}

const STOP = {
	en: ["the", "and", "is", "to", "of", "hello", "this", "you", "for", "with", "that", "a"],
	es: ["el", "la", "los", "las", "que", "hola", "una", "es", "por", "para", "con", "del"],
	fr: ["le", "les", "des", "une", "est", "bonjour", "je", "vous", "dans", "pour", "avec", "pas"],
	it: ["il", "che", "non", "ciao", "una", "sono", "questo", "per", "con", "della"],
	pt: ["não", "nao", "uma", "olá", "ola", "você", "voce", "para", "com", "dos", "das", "este"],
};

/** Empty when there is nothing to read. Latin text with no clear language is English. */
export function detectScriptLang(text) {
	const value = String(text || "").trim();
	if (!value) return "";
	if (/[\u3040-\u30ff]/.test(value)) return "ja";
	if (/[\u4e00-\u9fff]/.test(value)) return "zh";
	if (/[\u0900-\u097f]/.test(value)) return "hi";
	const words = value.toLowerCase().split(/[^a-zà-öø-ÿ']+/i).filter(Boolean);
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
