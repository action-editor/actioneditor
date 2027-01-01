/**
 * "Can the title be bigger?", "¿El título puede ser rojo?", "标题能大一点吗？": an order put as a question about the thing
 * itself. A model in the browser answered that yes, it can, and changed nothing (Qwen3 4B, 2026-12-31).
 *
 * Only for what is on the timeline and named as the one it is. "Can titles have shadows?" and "Can the video be longer
 * than 10 minutes?" ask what the app can do. Pure.
 */

/** English participles, and the order each is. Any other says how the thing is to be: "make the title animated". */
const DONE_TO_IT: Readonly<Record<string, string>> = {
	removed: "remove", deleted: "delete", muted: "mute", unmuted: "unmute", moved: "move", translated: "translate", blurred: "blur", mirrored: "mirror", flipped: "flip", cropped: "crop",
	shortened: "shorten", trimmed: "trim", split: "split", cut: "cut", duplicated: "duplicate", copied: "copy", reversed: "reverse", rotated: "rotate", hidden: "hide", replaced: "replace",
	brightened: "brighten", darkened: "darken", centered: "center", centred: "center", swapped: "swap", straightened: "straighten",
};
const NOT_AN_EDIT = /\b(?:export|download|shar|post|publish|upload|sav|us|seen?|sold|print|import|record|schedul|approv|render)(?:e?d|n|ing)?\b|\blonger than\b|\bmore than\b|\bup to\b|\bstill\b|\bin (?:4k|hd|full hd)\b|\bevery (?:day|week)\b/i;
const LEAD_IN = "(?:(?:hey|hi|hello|ok|okay|so|and|but|then|now|also|please)\\b[,!]?\\s+)*";
const ENGLISH = new RegExp(
	`^\\W*${LEAD_IN}(?:can|could|may|might)\\s+((?:the|my|this|that|its|both|all(?: (?:the|of the))?)\\s+(?:[\\w'’-]+\\s+){0,5}?(?:titles?|texts?|headings?|headlines?|captions?|subtitles?|clips?|shots?|scenes?|photos?|pictures?|images?|logos?|music|songs?|sounds?|voice(?: ?over)?|narration|transitions?|ones?)|it|they|this|that)\\s+(?:(?:please|also|just|maybe|possibly)\\s+)*(be|have|lose|get|come|go|start|begin|end|fade|zoom|slide|appear|disappear|stay|move|play|last|look|sit|stand|turn|say|read)\\b\\s*(.*?)(?:,?\\s*please)?\\s*[?.]*\\s*$`,
	"i",
);

function inEnglish(text: string): string | null {
	const [, what, does, how] = ENGLISH.exec(text) ?? [];
	if (!what || NOT_AN_EDIT.test(how)) return null;
	const verb = does.toLowerCase();
	if (verb !== "be") return verb === "have" ? (how ? `give ${what} ${how}` : null) : `make ${what} ${verb} ${how}`.trim();
	const [, slightly = "", done = "", rest = ""] = /^((?:a (?:bit|little)|slightly) )?(\S+)(.*)$/.exec(how) ?? [];
	const order = DONE_TO_IT[done.toLowerCase()];
	return !how ? null : order ? `${order} ${what}${rest}${slightly && ` ${slightly.trim()}`}` : `make ${what} ${how}`;
}

const L = "[\\p{L}\\p{M}\\p{N}'’-]";
/** The thing in the four Romance languages: its article, and up to five words with one of these nouns among them. */
const thing = (article: string, nouns: string) => `((?:${article})\\s?(?:${L}+ ){0,3}?(?:${nouns})(?: (?:d[aeiou]l?|du|de la|de l['’]|dell['’]|della|dello|do|da)? ?${L}+){0,3}?)`;
interface Asks {
	/** The thing, and what it is to be. */
	pattern: RegExp;
	order: (what: string, how: string) => string;
}
const asks = (can: string, what: string, be: string, order: Asks["order"], lead = ""): Asks[] => [
	{ pattern: new RegExp(`^[¿¡\\s]*${lead}${what} (?:${can}) (?:${be}) (.+?)\\s*[?.]*\\s*$`, "iu"), order },
	{ pattern: new RegExp(`^[¿¡\\s]*${lead}(?:${can}) ${what} (?:${be}) (.+?)\\s*[?.]*\\s*$`, "iu"), order },
];
const ELSEWHERE: readonly Asks[] = [
	...asks("puede|podr[ií]a|pueden|podr[ií]an", thing("el|la|los|las|mi|este|esta", "t[ií]tulos?|textos?|clips?|tomas?|escenas?|fotos?|im[aá]gen(?:es)?|logo|m[uú]sica|sonido|voz|subt[ií]tulos"), "ser|estar|verse|quedar|ir|aparecer", (what, how) => `haz ${what} ${how}`),
	...asks("peut|pourrait|peuvent|pourraient", thing("le|la|les|l['’]|mon|ma|ce|cette", "titres?|textes?|clips?|plans?|sc[eè]nes?|photos?|images?|logo|musique|son|voix|sous-titres"), "[eê]tre|devenir|para[iî]tre", (what, how) => `rends ${what} ${how}`, "(?:est-ce que )?"),
	...asks("pu[oò]['’]?|potrebbe|possono|potrebbero", thing("il|lo|la|i|gli|le|l['’]|questo|questa", "titol[oi]|test[oi]|clip|scen[ae]|foto|immagin[ei]|logo|musica|suono|voce|sottotitoli"), "essere|diventare|stare|apparire", (what, how) => `rendi ${what} ${how}`),
	...asks("pode|poderia|podem|poderiam", thing("o|a|os|as|meu|minha|este|esta", "t[ií]tulos?|textos?|clipes?|cenas?|fotos?|imagen?s?|logo|m[uú]sica|som|voz|legendas"), "ser|ficar|estar|aparecer", (what, how) => `deixe ${what} ${how}`),
	{ pattern: /^(?:क्या\s+)?((?:\S+\s+){0,3}?(?:शीर्षक|टाइटल|टेक्स्ट|क्लिप|शॉट|सीन|फोटो|लोगो|संगीत|आवाज़?))\s+(.+?)\s+(?:हो|बन)\s+सक(?:ता|ती|ते)(?:\s+(?:है|हैं))?\s*[?।]*$/u, order: (what, how) => `${what} को ${how} करो` },
	{ pattern: /^(.*(?:タイトル|テキスト|文字|見出し|クリップ|シーン|ショット|写真|ロゴ|音楽|音|声|字幕).*?)(く|に)(?:でき|なり|なら|なれ)(?:る|ます|ない|ません)?(?:の|ん)?(?:です|でしょう)?か?(?:な|ね)?\s*[?？。]*$/u, order: (what, how) => `${what.replace(/(?:は|が|って)(?=[^はが]*$)/u, "を")}${how}して` },
	{ pattern: /^((?:.{0,8}?)(?:标题|標題|文字|文本|片段|镜头|鏡頭|场景|場景|照片|图片|圖片|标志|標誌|音乐|音樂|声音|聲音|字幕))(?:能不能|可不可以|能否|可否|能|可以)(?:再|更|变得|變得|弄)?(.+?)(?:[吗嗎么]|[呢吧])?\s*[?？。]*$/u, order: (what, how) => `让${what}${how}` },
];

/** The order such a question is, or null. */
export function couldItBe(text: string): string | null {
	const asked = text.normalize("NFC").trim();
	const order = inEnglish(asked);
	if (order) return order;
	for (const { pattern, order: written } of ELSEWHERE) {
		const [, what, how] = pattern.exec(asked) ?? [];
		if (what && how) return written(`${what[0].toLowerCase()}${what.slice(1)}`.trim(), how.trim());
	}
	return null;
}
