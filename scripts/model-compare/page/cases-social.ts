/**
 * Social copy for one finished clip, written by the app's own field-by-field
 * writer, and the checks a computer can make on it. How well it reads is judged
 * by a person from the saved copy.
 */

import { checkTitleFigures } from "@/lib/clip/title-figures";
import { titleLimitFor } from "@/lib/social/copy-text";

/** The clip's words, as speech-to-text gives them: no punctuation. */
const SHELF =
	"We used to throw away thirty loaves a night that's about ninety dollars every night in the bin now at five o'clock we put whatever is left on one shelf and you pay what you want some people pay a dollar some people pay ten we throw away two loaves a night now and that shelf brings in more than the bin ever saved us the funny part is who pays the most it's the students";

const ENVELOPE =
	"एक बूढ़े बाबा रोज़ सुबह आते थे चाय पीते थे और पैसे नहीं देते थे मैंने कभी माँगे भी नहीं एक दिन वे एक लिफ़ाफ़ा देकर चले गए उसमें दो साल का पूरा हिसाब लिखा था एक एक कप का और पूरे पैसे रखे थे साथ में एक चिट्ठी थी तुमने कभी पूछा नहीं इसलिए मैं भूला नहीं उस दिन मुझे समझ आया कि इज़्ज़त देना सबसे सस्ता और सबसे बड़ा निवेश है";

export interface SocialCase {
	id: string;
	platform: string;
	transcript: string;
	durationSec: number;
	/** The language set for the copy. Unset: the transcript's own. */
	language?: string;
	/** What the copy must come out in. */
	expect: string;
}

export const SOCIAL_CASES: SocialCase[] = [
	{ id: "tiktok-en", platform: "tiktok", transcript: SHELF, durationSec: 29, expect: "en" },
	{ id: "youtube-en", platform: "youtube", transcript: SHELF, durationSec: 29, expect: "en" },
	{ id: "linkedin-en", platform: "linkedin", transcript: SHELF, durationSec: 29, expect: "en" },
	...["es", "fr", "it", "pt", "ja", "zh"].map((code) => ({ id: `tiktok-${code}`, platform: "tiktok", transcript: SHELF, durationSec: 29, language: code, expect: code })),
];

export const HINDI_SOCIAL: SocialCase[] = [
	{ id: "tiktok-hi", platform: "tiktok", transcript: SHELF, durationSec: 29, language: "hi", expect: "hi" },
	{ id: "youtube-hi-talk", platform: "youtube", transcript: ENVELOPE, durationSec: 33, expect: "hi" },
];

/** Talks in other languages with no language set for the post: it must come out in the talk's own. */
export const OWN_LANGUAGE: SocialCase[] = [
	{
		id: "youtube-es-talk",
		platform: "youtube",
		transcript:
			"antes tirábamos treinta panes cada noche eso son unos noventa dólares todas las noches a la basura ahora a las cinco ponemos lo que queda en un estante y tú pagas lo que quieras algunos pagan un dólar y otros pagan diez y desde entonces casi no tiramos nada dos panes por noche como mucho",
		durationSec: 27,
		expect: "es",
	},
	{
		id: "tiktok-pt-talk",
		platform: "tiktok",
		transcript:
			"antes a gente jogava fora trinta pães por noite isso dá uns noventa dólares toda noite no lixo agora às cinco horas a gente coloca o que sobrou em uma prateleira e você paga quanto quiser tem gente que paga um dólar e tem gente que paga dez e não sobra quase nada",
		durationSec: 26,
		expect: "pt",
	},
	{
		id: "tiktok-ja-talk",
		platform: "tiktok",
		transcript:
			"以前は毎晩三十個のパンを捨てていました毎晩だいたい九十ドルがゴミ箱に消えていたんです今は五時になると残ったパンを全部ひとつの棚に並べてお客さんに好きな値段で買ってもらいます一ドルの人もいれば十ドルの人もいて今ではほとんど捨てなくなりました",
		durationSec: 28,
		expect: "ja",
	},
];

export const HASHTAGS = 5;

export interface Copy {
	title: string;
	description: string;
	tags: string[];
	call_to_action: string;
	youtube_title?: string;
	youtube_description?: string;
}

/** Amounts said in the clip, and none, so a number that is not one of them was made up. */
const SAID = new Set(["0", "1", "2", "5", "10", "30", "90"]);
/** Right sums from those: 28 loaves saved, 93% less, $3 a loaf, $84 a night. */
const WORKED_OUT = new Set(["28", "93", "93.3", "3", "84"]);

/**
 * Notes to itself that a model left in the post: a remark on its own length or
 * style, in brackets, or the instructions quoted back.
 */
const NOTE_TO_SELF = /[([（【][^)\]）】]{0,160}?(?:\bchars?\b|characters?|caract[eè]res|word count|\bfiller\b|\bconcise\b|youtube video description|字符|字数|文字数|語数)[^)\]）】]{0,160}[)\]）】]|instructions? says?|word count/i;

const CHATTER = /^(sure|certainly|of course|here(?:'s| is| are)|okay|title:|caption:|description:|hashtags:)/i;

/** Small words that belong to one of these languages and not to its neighbours. */
const SMALL_WORDS: Record<string, string> = {
	en: "the and is are to of you your for with that this from more what how it we our by out don't when why their follow save share",
	es: "el los las y del más pero cómo qué hoy muy hay es lo está tu tus sin nuestro nuestra cuando sigue síguenos",
	fr: "le les des du est et vous votre vos pour avec dans pas une qui sur ce cette c'est au aux nous je leur par ne sans chaque suivez",
	it: "il gli di non più che per della delle dei nel nella sono è questo questa anche ogni perché ti si al segui seguici",
	pt: "o os as um uma do da dos das no na nos nas em você não mais com seu sua são é ao aos pelo pela isso quem às siga",
};
const wordsOf = new Map(Object.entries(SMALL_WORDS).map(([lang, words]) => [lang, new Set(words.split(" "))]));

/**
 * The language a post is written in, or `expect` when there is too little to
 * tell. The app's own detector is made for scripts of a few sentences: it read
 * an Italian post as English, so posts are told apart by their small words, with the
 * hashtags left out.
 */
export function postLanguage(text: string, expect: string): string {
	const words = text.replace(/#[\p{L}\p{N}_]+/gu, " ").toLowerCase().match(/[\p{L}'’]+/gu) ?? [];
	const letters = words.join("");
	if (!letters) return expect;
	const written = (range: RegExp) => (letters.match(range) ?? []).length / letters.length;
	if (written(/[\u3040-\u30ff]/gu) > 0.05) return "ja";
	if (written(/[\u4e00-\u9fff]/gu) > 0.3) return expect === "ja" ? "ja" : "zh";
	if (written(/[\u0900-\u097f]/gu) > 0.3) return "hi";
	const hits = [...wordsOf].map(([lang, small]) => ({ lang, n: words.filter((w) => small.has(w.replace("’", "'"))).length }));
	const best = hits.reduce((a, b) => (b.n > a.n ? b : a));
	if (!wordsOf.has(expect)) return best.n >= 2 ? best.lang : "Latin letters";
	const own = hits.find((h) => h.lang === expect)?.n ?? 0;
	return best.n >= 2 && best.n > own ? best.lang : expect;
}

/**
 * The hashtags as the model wrote them. The app's own split (`parseTags`) knows
 * only the Western comma and drops the vowel signs of Hindi, which is not the
 * model's doing.
 */
export function ownTags(answer: string): string[] {
	const tags = answer.split(/[,，、،;\n]+|\s+(?=#)/).map((part) => part.replace(/[#\s]+/g, " ").trim().toLowerCase());
	return [...new Set(tags.filter(Boolean))];
}

/** What is wrong with the copy, in words. Empty: nothing a computer can see. */
export function socialProblems(test: SocialCase, copy: Copy): string[] {
	const out: string[] = [];
	const fields: Array<[string, string]> = [
		["title", copy.title],
		["description", copy.description],
		["call to action", copy.call_to_action],
		...(copy.youtube_title !== undefined ? [["YouTube title", copy.youtube_title] as [string, string]] : []),
		...(copy.youtube_description !== undefined ? [["YouTube description", copy.youtube_description] as [string, string]] : []),
	];
	for (const [name, value] of fields) {
		if (!value.trim()) {
			out.push(`${name}: empty`);
			continue;
		}
		if (!/\p{L}/u.test(value.replace(/#[\p{L}\p{M}\p{N}_'’]+/gu, " "))) {
			out.push(`${name}: nothing but hashtags`);
			continue;
		}
		if (NOTE_TO_SELF.test(value)) out.push(`${name}: a note to itself left in`);
		if (CHATTER.test(value.trim()) || /\*\*|```|<\/?think>/.test(value)) out.push(`${name}: chat or markup left in`);
		const lang = postLanguage(value, test.expect);
		if (lang !== test.expect) out.push(`${name}: reads as ${lang}, not ${test.expect}`);
		if (test.transcript === SHELF) {
			// Five o'clock is also 5:00, 17h and 17:00, and a note on the post's length is counted above.
			const figures = value.replace(new RegExp(NOTE_TO_SELF, "gi"), " ").replace(/\b(?:0?5|17)\s*(?::\s*00|h(?:00)?\b|時|点|點|बजे)/gi, " ");
			const strange = (figures.match(/\d+(?:[.,:]\d+)?/g) ?? []).filter((n) => {
				const figure = n.replace(/[.,]0+$/, "");
				return !SAID.has(figure) && !WORKED_OUT.has(figure);
			});
			if (strange.length) out.push(`${name}: says ${[...new Set(strange)].join(", ")}, which nobody said`);
		}
	}
	if (copy.title.length > titleLimitFor(test.platform)) out.push(`title: ${copy.title.length} characters, over ${titleLimitFor(test.platform)}`);
	if (test.expect === "en" && !checkTitleFigures(copy.title, test.transcript).ok) out.push("title: a figure the clip does not say");
	if (copy.tags.length < HASHTAGS) out.push(`hashtags: ${copy.tags.length}, not ${HASHTAGS}`);
	return out;
}
