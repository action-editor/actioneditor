/**
 * What a file talks about, read from its transcript alone: the names said
 * and the subjects that come back. These are the topic signposts a file has
 * the moment it is transcribed, before any model has read it; the labelling
 * call adds its own later and reuses these where they fit.
 *
 * A subject is worth a signpost when more than one card says it (so it
 * leads somewhere) and most cards do not (so it says something). A name is
 * worth one the first time it is said.
 *
 * No model and no I/O.
 */

import { contentWords } from "@/lib/clip/links/score";
import { signpostKey } from "./types";

/** Topics one card is filed under from its words. */
export const MENTIONS_PER_CARD = 4;
/** Topics one file gets from its words. */
export const MENTIONS_PER_FILE = 48;

/** Words that are said in every talk and name no subject. */
const PLAIN = new Set(
	`able absolutely across again ago ahead almost alone along already amazing another anybody anymore anyway apparently around ask asked away awesome
bad basically beautiful became become began begin behind believe best better big bigger biggest bit bought bring brought bunch call called came
care case certain certainly change changed chance clear clearly close completely couple course crazy cool deal decided definitely different difficult
doing done easy either else end ended enough entire especially essentially even ever exactly example excited fact fair far fast feel feeling felt few
figure final finally find fine five follow found four front full fun funny gave give given gives goes gone good great guy guys half hand happen
happened happening happens hard hear heard hello help here high honestly hope huge idea important incredible instead interesting kept keep knew large
later least leave left less let life line listen live lived long longer looked looking lots love low main matter mean means meant mind minute minutes
moment month months more morning move moved myself name near nearly needed needs nice night nobody normal nothing number numbers obviously often open
order part past perfect person place play please point possible pretty probably problem put question questions quick quickly quite rather read ready
real reason remember rest run said saw second seconds seen send sense set several short show side simple simply single six small someone sometimes
soon sorry sound sounds speak spend spent stand start started starting starts stay stop story straight super suppose sure taken takes taking ten
thank thanks thought thousand three together tomorrow took top totally tried true truly try trying turn turned two type understand usually wait
walk wanted wants watch week weeks whole word words work worked working works world worth wrong yesterday young hundred million billion percent
everybody welcome video videos episode channel today tonight cause hell learn buying putting showing operate escape bend discover degree kinds anyone everyone someone`.split(/\s+/),
);

/** Capitalised words that are not names. */
const NOT_NAMES = new Set(
	`i i'm i'll i've i'd ok okay yeah yes no oh well so and but the a an it it's this that these those there here we you he she they what when where why
how who if as at in on of to for from by with not now then just also because or my our your his her their mr mrs ms dr monday tuesday wednesday
thursday friday saturday sunday january february march april may june july august september october november december god gosh wow hey hi hello
thanks thank please let's that's there's what's he's she's we're they're you're don't can't won't didn't doesn't isn't wasn't`.split(/\s+/),
);

interface Token {
	raw: string;
	lower: string;
	/** First word of a sentence: its capital says nothing. */
	opens: boolean;
	/** A comma, a full stop or the like follows it. */
	closes: boolean;
}

function tokens(text: string): Token[] {
	const out: Token[] = [];
	let opens = true;
	for (const piece of text.split(/\s+/)) {
		const raw = piece.replace(/^[^A-Za-z0-9$]+|[^A-Za-z0-9%]+$/g, "");
		const stop = /[.?!…]["')\]]*$/.test(piece);
		const closes = stop || /[,;:)\]–—]["')\]]*$/.test(piece);
		if (raw) out.push({ raw, lower: raw.toLowerCase().replace(/'s$/, ""), opens, closes });
		opens = stop;
	}
	return out;
}

/** "you're", "doesn't", "we've": a contraction is grammar, whatever its length. */
const contraction = (t: Token) => /'(re|ve|ll|d|m|t|s)$/i.test(t.raw) && !/'s$/i.test(t.raw) ? true : /n't$/i.test(t.raw);

const capital = (t: Token) => /^[A-Z][A-Za-z0-9'&.-]*$/.test(t.raw) && t.lower.length > 1 && !contraction(t) && !NOT_NAMES.has(t.lower) && !NOT_NAMES.has(t.raw.toLowerCase());

/** "Like", "Anyone" after a comma or a mis-heard stop: a plain word with a capital is not a name by itself. */
const plainWord = (t: Token) => PLAIN.has(t.lower) || (contentWords(t.lower).length === 0 && !/^[A-Z0-9&]{2,6}s?$/.test(t.raw));

/** The names said: one or more capitalised words in a row, not counting a capital that only opens a sentence. */
function namesIn(list: readonly Token[]): string[] {
	const out: string[] = [];
	let run: Token[] = [];
	const flush = () => {
		// A run that is one sentence-opening word is a sentence, not a name.
		if (run.length > 0 && !(run.length === 1 && (run[0].opens || plainWord(run[0]))) && run.length <= 4) {
			out.push(run.map((t) => t.raw.replace(/'s$/, "")).join(" "));
		}
		run = [];
	};
	for (const t of list) {
		if (capital(t)) {
			run.push(t);
			if (t.closes) flush();
		} else flush();
	}
	flush();
	return out;
}

/** A word that can be part of a subject: long enough, not filler, and it stems to something. */
function subjectWord(t: Token): boolean {
	if (contraction(t) || PLAIN.has(t.lower)) return false;
	// "putting", "showing": a word in -ing alone is what someone does, not what the talk is about.
	return contentWords(t.lower).length === 1;
}

/** Two subject words said together ("interest rates", "factory tour"), and the subject words alone. */
function subjectsIn(list: readonly Token[]): { pairs: string[]; singles: string[] } {
	const pairs: string[] = [];
	const singles: string[] = [];
	for (let i = 0; i < list.length; i++) {
		const t = list[i];
		if (!subjectWord(t) || /\d/.test(t.lower)) continue;
		if (!/ing$/.test(t.lower)) singles.push(t.lower);
		const next = list[i + 1];
		if (next && !t.closes && subjectWord(next) && !/\d/.test(next.lower)) pairs.push(`${t.lower} ${next.lower}`);
	}
	return { pairs, singles };
}

interface Candidate {
	key: string;
	/** How it was written, each way counted, so the commonest is shown. */
	shown: Map<string, number>;
	cards: Set<number>;
	weight: number;
}

/** The commonest way it was written; a name said in lower case too keeps its capitals. */
function most(shown: Map<string, number>, name: boolean): string {
	let best = "";
	let n = 0;
	for (const [label, count] of shown) {
		if (count > n) {
			best = label;
			n = count;
		}
	}
	if (!name) return best;
	let cased = "";
	let m = 0;
	for (const [label, count] of shown) {
		if (label !== best && label.toLowerCase() === best.toLowerCase() && /[A-Z]/.test(label) && count > m) {
			cased = label;
			m = count;
		}
	}
	return cased || best;
}

export interface Mention {
	label: string;
	key: string;
	/** Index of each card that says it. */
	cards: number[];
	score: number;
}

/**
 * The topics a set of cards say, and which cards say each. `texts` is one
 * entry per card, in order.
 */
export function mentionsOf(texts: ReadonlyArray<string | undefined | null>): Mention[] {
	const lists = texts.map((t) => tokens(t ?? ""));
	const total = lists.length;
	if (total === 0) return [];

	// A transcript written in capitals throughout has no names to read off it.
	let mid = 0;
	let caps = 0;
	for (const list of lists) {
		for (const t of list) {
			if (t.opens) continue;
			mid += 1;
			if (/^[A-Z]/.test(t.raw)) caps += 1;
		}
	}
	const readNames = mid > 0 && caps / mid < 0.35;

	const found = new Map<string, Candidate>();
	const note = (label: string, card: number, weight: number) => {
		const key = signpostKey("topic", label);
		if (!key) return;
		const had = found.get(key);
		if (had) {
			had.shown.set(label, (had.shown.get(label) ?? 0) + 1);
			had.cards.add(card);
			had.weight = Math.max(had.weight, weight);
		} else found.set(key, { key, shown: new Map([[label, 1]]), cards: new Set([card]), weight });
	};

	lists.forEach((list, card) => {
		if (readNames) for (const name of namesIn(list)) note(name, card, 3);
		const { pairs, singles } = subjectsIn(list);
		for (const pair of pairs) note(pair, card, 2);
		for (const single of singles) note(single, card, 1);
	});

	// A name is kept the first time it is said; a subject has to come back, and not in most of the file.
	const most_cards = total >= 8 ? Math.max(3, Math.floor(total * 0.45)) : total;
	// In a short file two cards sharing a common word is chance; a single word has to be in a third of them.
	const needed = total < 12 ? Math.max(2, Math.ceil(total * 0.34)) : 2;
	const kept: Candidate[] = [];
	for (const c of found.values()) {
		const n = c.cards.size;
		if (c.weight === 3) {
			if (n <= most_cards || total < 8) kept.push(c);
		} else if (n >= (c.key.includes(" ") ? 2 : needed) && n <= most_cards) kept.push(c);
	}

	// "rates" alone adds nothing where "interest rates" already covers the cards that say it.
	const wider = kept.filter((c) => c.key.includes(" "));
	const covered = (c: Candidate) => {
		// A name stands whatever it is said beside.
		if (c.key.includes(" ") || c.weight === 3) return false;
		let inside = 0;
		for (const card of c.cards) {
			if (wider.some((w) => w.cards.has(card) && w.key.split(" ").includes(c.key))) inside += 1;
		}
		return inside / c.cards.size >= 0.6;
	};

	const out: Mention[] = [];
	for (const c of kept) {
		if (covered(c)) continue;
		const n = c.cards.size;
		const rarity = Math.log(1 + total / n);
		out.push({ label: most(c.shown, c.weight === 3), key: c.key, cards: [...c.cards].sort((a, b) => a - b), score: c.weight * Math.sqrt(n) * rarity });
	}
	out.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
	return out.slice(0, MENTIONS_PER_FILE);
}

/** Per card, the topics it says, strongest first. */
export function cardMentions(texts: ReadonlyArray<string | undefined | null>, perCard = MENTIONS_PER_CARD): string[][] {
	const out: string[][] = texts.map(() => []);
	for (const m of mentionsOf(texts)) {
		for (const card of m.cards) if (out[card].length < perCard) out[card].push(m.label);
	}
	return out;
}
