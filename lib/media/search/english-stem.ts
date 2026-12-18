/**
 * PostgreSQL's `english_stem` dictionary in code: the Snowball English
 * stemmer (Porter2, https://snowballstem.org/algorithms/english/stemmer.html)
 * and the stop words of its `english.stop` file. search_moments matches a
 * moment's caption with `to_tsvector('english', …) @@
 * websearch_to_tsquery('english', …)`, so the records' caption matcher
 * (records.ts) roots words here to match the same captions: a stop word in a
 * query asks for nothing, and "photographs" meets "photographer".
 *
 * Checked offline against `ts_lexize('english_stem', w)` of PostgreSQL 18.6
 * (PGlite 0.5.12; production runs 17, whose Snowball stemmer is the same)
 * over every word of /usr/share/dict/words in lower case (234,462 distinct),
 * none different; test/source-store-reach-read.test.ts holds fixed cases.
 * Pure.
 */

/** english.stop (PostgreSQL's share/tsearch_data): a word here has no lexeme. */
export const ENGLISH_STOP: ReadonlySet<string> = new Set(
	(
		"i me my myself we our ours ourselves you your yours yourself yourselves he him his himself she her hers herself it its itself " +
		"they them their theirs themselves what which who whom this that these those am is are was were be been being have has had " +
		"having do does did doing a an the and but if or because as until while of at by for with about against between into through " +
		"during before after above below to from up down in out on off over under again further then once here there when where why how " +
		"all any both each few more most other some such no nor not only own same so than too very s t can will just don should now"
	).split(" "),
);

const VOWELS = "aeiouy";
const isVowel = (c: string | undefined) => c !== undefined && VOWELS.includes(c);

/** Whole words Snowball maps before any step (exception1). */
const EXCEPTIONS: Readonly<Record<string, string>> = {
	skis: "ski",
	skies: "sky",
	dying: "die",
	lying: "lie",
	tying: "tie",
	idly: "idl",
	gently: "gentl",
	ugly: "ugli",
	early: "earli",
	only: "onli",
	singly: "singl",
	sky: "sky",
	news: "news",
	howe: "howe",
	atlas: "atlas",
	cosmos: "cosmos",
	bias: "bias",
	andes: "andes",
};

/** Words left as they are after step 1a (exception2). */
const AFTER_1A = new Set(["inning", "outing", "canning", "herring", "earring", "proceed", "exceed", "succeed"]);

/** Prefixes whose end starts R1 (mark_regions). */
const R1_PREFIXES = ["gener", "commun", "arsen"];

const DOUBLES = new Set(["bb", "dd", "ff", "gg", "mm", "nn", "pp", "rr", "tt"]);
const LI_ENDINGS = "cdeghkmnrt";

/** The position after the first non-vowel that follows a vowel, from `from` on. */
function afterVowelRun(w: string, from: number): number {
	for (let i = from + 1; i < w.length; i++) if (!isVowel(w[i]) && isVowel(w[i - 1])) return i + 1;
	return w.length;
}

/** The word ends in a short syllable (shortv): non-vowel, vowel, non-vowel not w, x or Y; or a vowel then a non-vowel as the whole word. */
function endsShort(w: string): boolean {
	const n = w.length;
	if (n === 2) return isVowel(w[0]) && !isVowel(w[1]);
	return n >= 3 && !isVowel(w[n - 3]) && isVowel(w[n - 2]) && !isVowel(w[n - 1]) && !"wxY".includes(w[n - 1]);
}

/** The longest of `suffixes` the word ends with, or null. */
function longest(w: string, suffixes: readonly string[]): string | null {
	let best: string | null = null;
	for (const s of suffixes) if (w.endsWith(s) && (!best || s.length > best.length)) best = s;
	return best;
}

const STEP_2: ReadonlyArray<[string, string]> = [
	["tional", "tion"],
	["enci", "ence"],
	["anci", "ance"],
	["abli", "able"],
	["entli", "ent"],
	["izer", "ize"],
	["ization", "ize"],
	["ational", "ate"],
	["ation", "ate"],
	["ator", "ate"],
	["alism", "al"],
	["aliti", "al"],
	["alli", "al"],
	["fulness", "ful"],
	["ousli", "ous"],
	["ousness", "ous"],
	["iveness", "ive"],
	["iviti", "ive"],
	["biliti", "ble"],
	["bli", "ble"],
	["ogi", "og"],
	["fulli", "ful"],
	["lessli", "less"],
	["li", ""],
];
const STEP_2_ENDS = STEP_2.map(([s]) => s);

const STEP_3: ReadonlyArray<[string, string]> = [
	["tional", "tion"],
	["ational", "ate"],
	["alize", "al"],
	["icate", "ic"],
	["iciti", "ic"],
	["ical", "ic"],
	["ful", ""],
	["ness", ""],
	["ative", ""],
];
const STEP_3_ENDS = STEP_3.map(([s]) => s);

const STEP_4 = ["al", "ance", "ence", "er", "ic", "able", "ible", "ant", "ement", "ment", "ent", "ism", "ate", "iti", "ous", "ive", "ize", "ion"];

/** A word (lower case, no apostrophes, as PostgreSQL's parser hands it on) as english_stem roots it. A stop word is returned as is; ask isEnglishStop first. */
export function englishStem(word: string): string {
	let w = word.toLowerCase();
	if (Object.hasOwn(EXCEPTIONS, w)) return EXCEPTIONS[w];
	if (w.length <= 2) return w;
	// Prelude: an initial apostrophe goes; a y at the start or after a vowel is a consonant (Y).
	if (w.startsWith("'")) w = w.slice(1);
	let marked = "";
	for (let i = 0; i < w.length; i++) marked += w[i] === "y" && (i === 0 || isVowel(marked[i - 1])) ? "Y" : w[i];
	w = marked;
	const r1 = (() => {
		const prefix = R1_PREFIXES.find((p) => w.startsWith(p));
		return prefix ? prefix.length : afterVowelRun(w, 0);
	})();
	const r2 = afterVowelRun(w, r1);
	const inR1 = (suffix: string) => w.length - suffix.length >= r1;
	const inR2 = (suffix: string) => w.length - suffix.length >= r2;
	const cut = (suffix: string, add = "") => {
		w = w.slice(0, w.length - suffix.length) + add;
	};

	// Step 0: apostrophe endings.
	const apostrophe = longest(w, ["'s'", "'s", "'"]);
	if (apostrophe) cut(apostrophe);

	// Step 1a.
	const s1a = longest(w, ["sses", "ied", "ies", "s", "us", "ss"]);
	if (s1a === "sses") cut("sses", "ss");
	else if (s1a === "ied" || s1a === "ies") cut(s1a, w.length - 3 > 1 ? "i" : "ie");
	else if (s1a === "s" && /[aeiouy]/.test(w.slice(0, -2))) cut("s");
	if (AFTER_1A.has(w)) return w.replace(/Y/g, "y");

	// Step 1b.
	const s1b = longest(w, ["eed", "eedly", "ed", "edly", "ing", "ingly"]);
	if (s1b === "eed" || s1b === "eedly") {
		if (inR1(s1b)) cut(s1b, "ee");
	} else if (s1b && /[aeiouy]/.test(w.slice(0, -s1b.length))) {
		cut(s1b);
		if (w.endsWith("at") || w.endsWith("bl") || w.endsWith("iz")) w += "e";
		// A double is undone, but not in a three-letter word starting a, e or o: "hopping" is "hop", "upping" "up", "added" "add".
		else if (DOUBLES.has(w.slice(-2))) {
			if (!(w.length === 3 && "aeo".includes(w[0]))) w = w.slice(0, -1);
		}
		else if (r1 >= w.length && endsShort(w)) w += "e";
	}

	// Step 1c: y after a non-vowel that is not the first letter.
	if (w.length > 2 && (w.endsWith("y") || w.endsWith("Y")) && !isVowel(w[w.length - 2])) w = `${w.slice(0, -1)}i`;

	// Step 2.
	const s2 = longest(w, STEP_2_ENDS);
	if (s2 && inR1(s2)) {
		if (s2 === "ogi") {
			if (w[w.length - 4] === "l") cut("ogi", "og");
		} else if (s2 === "li") {
			if (LI_ENDINGS.includes(w[w.length - 3] ?? "")) cut("li");
		} else cut(s2, STEP_2.find(([s]) => s === s2)?.[1] ?? "");
	}

	// Step 3.
	const s3 = longest(w, STEP_3_ENDS);
	if (s3 && inR1(s3)) {
		if (s3 === "ative") {
			if (inR2(s3)) cut(s3);
		} else cut(s3, STEP_3.find(([s]) => s === s3)?.[1] ?? "");
	}

	// Step 4.
	const s4 = longest(w, STEP_4);
	if (s4 && inR2(s4)) {
		if (s4 === "ion") {
			if (w[w.length - 4] === "s" || w[w.length - 4] === "t") cut("ion");
		} else cut(s4);
	}

	// Step 5.
	if (w.endsWith("e")) {
		if (inR2("e") || (inR1("e") && !endsShort(w.slice(0, -1)))) cut("e");
	} else if (w.endsWith("l") && inR2("l") && w[w.length - 2] === "l") cut("l");

	return w.replace(/Y/g, "y");
}

/** A word english.stop leaves out: it has no lexeme, in a query or a text. */
export function isEnglishStop(word: string): boolean {
	return ENGLISH_STOP.has(word.toLowerCase());
}
