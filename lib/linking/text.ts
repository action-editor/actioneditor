/**
 * linking/text.ts: the one place words are normalised, split, filtered and
 * stemmed for search, links, hubs and cards.
 *
 * It holds two word profiles, exactly as they behaved before they were moved
 * here (test/linking-golden.test.ts pins both):
 *
 *   - query words: what someone typed into a search. Light: lowercase, split
 *     on anything that is not a letter, mark, digit or apostrophe, drop words
 *     under two characters and grammar words, keep each word once.
 *   - content words: what a stretch of speech is about. Heavy: ASCII only, a
 *     long list of filler words, short words dropped, and a crude stem so
 *     "payments" meets "payment".
 *
 * Callers pick the profile; nothing outside this file should lowercase, split
 * or stem text for matching. No server imports: this runs in the tab too.
 */

/** Curly and modifier apostrophes as the plain one, so "don’t" is "don't". */
export function foldApostrophes(text: string): string {
	return text.replace(/[‘’ʼ]/g, "'");
}

/** A word as a key for comparing: lowercase, letters, digits and apostrophes only. */
export function wordKey(word: string): string {
	return foldApostrophes(word.toLowerCase()).replace(/[^\p{L}\p{N}']/gu, "");
}

/** A word without the punctuation around it, lowercase; what is inside it stays. */
export function bareWord(word: string): string {
	return foldApostrophes(word.toLowerCase()).replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/** A word and the singular forms it may be the plural of, the word itself first. */
export function singularForms(word: string): string[] {
	const out = [word];
	if (word.endsWith("ies")) out.push(`${word.slice(0, -3)}y`);
	if (word.endsWith("es")) out.push(word.slice(0, -2));
	if (word.endsWith("s")) out.push(word.slice(0, -1));
	if (word === "puppies") out.push("puppy");
	return out;
}

/** Words that carry no meaning on their own in a search for a moment. */
export const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
	"a",
	"about",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"but",
	"by",
	"do",
	"for",
	"from",
	"had",
	"has",
	"have",
	"he",
	"her",
	"his",
	"how",
	"i",
	"if",
	"in",
	"into",
	"is",
	"it",
	"it's",
	"its",
	"me",
	"my",
	"of",
	"on",
	"or",
	"our",
	"she",
	"so",
	"that",
	"the",
	"their",
	"them",
	"then",
	"there",
	"they",
	"this",
	"to",
	"was",
	"we",
	"were",
	"what",
	"when",
	"where",
	"which",
	"who",
	"with",
	"you",
	"your",
]);

/**
 * The words of a query worth matching: lowercase, punctuation stripped except
 * apostrophes inside a word, under two characters and stopwords dropped, each
 * word once, in query order.
 */
export function queryWords(q: string): string[] {
	if (typeof q !== "string") return [];
	const words = foldApostrophes(q.toLowerCase()).split(/[^\p{L}\p{M}\p{N}']+/u);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of words) {
		const word = raw.replace(/^'+|'+$/g, "");
		if (Array.from(word).length < 2) continue;
		if (QUERY_STOPWORDS.has(word) || seen.has(word)) continue;
		seen.add(word);
		out.push(word);
	}
	return out;
}

/** Filler and grammar words that say nothing about what a stretch of speech is about. */
export const CONTENT_STOPWORDS: ReadonlySet<string> = new Set(
	`about above after again against all also although always among another any anyone anything are aren around because been before
being below between both but can cannot could couldn did didn does doesn doing don done down during each either else even ever every
everyone everything for from further get gets getting going gonna got had hadn has hasn have haven having her here hers herself him
himself his how however into isn its itself just kind know known like little look lot made make makes many may maybe might mine more
most much must myself need never not now off once one only onto other others our ours ourselves out over own people really right
said same say says see seem seems she should shouldn since some someone something sort still such take than that the their theirs
them themselves then there these they thing things think this those though through too under until upon use used very want was wasn
way well were weren what whatever when where whether which while who whom whose why will with within without won would wouldn yeah
yes yet you your yours yourself actually basically literally okay sure mean guess kinda gonna wanna stuff talk talking tell told
come comes coming went back first next last year years time times day days today going able`.split(/\s+/),
);

/** A crude stem: "building" and "builds" both become "build", "companies" becomes "company". */
export function stem(word: string): string {
	if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
	if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
	if (word.length > 4 && word.endsWith("es")) return word.slice(0, -2);
	if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
	if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
	return word;
}

/** Content words of a text, stemmed, repeats kept (a count of them means something). */
export function contentWords(text: string | undefined | null): string[] {
	if (!text) return [];
	const out: string[] = [];
	for (const raw of text.toLowerCase().split(/[^a-z0-9$%']+/)) {
		const word = raw.replace(/^'+|'+$/g, "").replace(/'s$/, "");
		if (word.length < 4 && !/\d/.test(word)) continue;
		if (CONTENT_STOPWORDS.has(word)) continue;
		const stemmed = stem(word);
		if (stemmed.length < 3 || CONTENT_STOPWORDS.has(stemmed)) continue;
		out.push(stemmed);
	}
	return out;
}

/** Words that say nothing about what a caption shows. */
export const CAPTION_STOPWORDS: ReadonlySet<string> = new Set(
	"a an and are as at be been by each for from has have he her his in into is it its like likely of on one or other she that the their them they this to two was were while who with".split(
		" ",
	),
);

/**
 * A third, small profile: the distinct words of a scene description, for
 * telling whether two neighbouring captions show the same thing. Runs of
 * letters and digits, one-character words and grammar words dropped, no stem.
 */
export function captionWords(text: string): Set<string> {
	const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
	return new Set(words.filter((w) => w.length > 1 && !CAPTION_STOPWORDS.has(w)));
}

/** A spoken word as a plain ASCII key (a–z, 0–9, apostrophe), for matching typed words against a transcript's words. */
export function asciiKey(word: string): string {
	return word.toLowerCase().replace(/[^a-z0-9']/g, "");
}

/** What was typed, lowercase, split on spaces and nothing else: for "contains every word" filters. */
export function typedWords(q: string | undefined | null): string[] {
	return (q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}
