/**
 * Learned help facts: answers the
 * team gave in "Ask our team" that the site owner approved in admin → Questions.
 * The AI Director answers a question with one when every match word starts a
 * word in it, after the built-in facts in ./knowledge.ts.
 *
 * Pure and browser-safe. Guest pages carry the approved facts in a JSON script
 * tag (guests never ask our server); signed-in editors read GET /api/help/facts.
 */

export interface LearnedHelpFact {
	id: string;
	question: string;
	answer: string;
	matchWords: string[];
}

export const HELP_FACT_QUESTION_MAX = 300;
/** The Director clamps its replies to this length too (lib/ai-director/answer.ts). */
export const HELP_FACT_ANSWER_MAX = 700;
export const HELP_FACT_MATCH_WORDS_MAX = 6;
export const LEARNED_FACTS_SCRIPT_ID = "ae-help-facts";
export const LEARNED_FACTS_URL = "/api/help/facts";

const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;

// Words that say nothing about what a question is about.
const STOP = new Set(
	`a an the and or but if then so of to in on at by for with from into onto about as is are was were be been being am
	do does did done have has had having can could would should will shall may might must not no yes it its it's this that
	these those there here what which who whom whose when where why how i me my mine we us our you your yours he him his she
	her they them their one ones some any all each every more most much many very just also only than too out up down over
	again get got make made want need like please thanks thank hi hello hey use using used way ways know let lets i'm i've
	don't doesn't can't won't isn't aren't something anything thing things help`
		.split(/\s+/)
		.filter(Boolean),
);

/** Lowercased, trimmed, deduplicated words of letters or digits, two characters or more. */
export function normalizeMatchWords(words: readonly string[]): string[] {
	const out: string[] = [];
	for (const raw of words) {
		const w = raw.trim().toLowerCase();
		if (w.length < 2 || !/^[\p{L}\p{N}][\p{L}\p{N}'’-]*$/u.test(w) || out.includes(w)) continue;
		out.push(w);
		if (out.length >= HELP_FACT_MATCH_WORDS_MAX) break;
	}
	return out;
}

/** Match words proposed for a question: its longest content words, at most three, in question order. */
export function suggestMatchWords(question: string): string[] {
	const words = normalizeMatchWords(
		(question.toLowerCase().match(WORD) ?? []).filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)),
	);
	const keep = new Set([...words].sort((a, b) => b.length - a.length).slice(0, 3));
	return words.filter((w) => keep.has(w));
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether every match word starts a word in the question. A fact with no words never matches. */
export function learnedFactMatches(fact: Pick<LearnedHelpFact, "matchWords">, query: string): boolean {
	if (fact.matchWords.length === 0) return false;
	const q = query.toLowerCase();
	return fact.matchWords.every((w) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(w.toLowerCase())}`, "u").test(q));
}

/** The first approved fact that matches the question, if any (loaded with {@link loadLearnedHelpFacts}). */
export function matchLearnedFact(query: string): LearnedHelpFact | null {
	return learned.find((fact) => learnedFactMatches(fact, query)) ?? null;
}

/** A list from the page or the server, with anything malformed left out. */
export function parseLearnedFacts(raw: unknown): LearnedHelpFact[] {
	const list = Array.isArray(raw) ? raw : Array.isArray((raw as { facts?: unknown })?.facts) ? (raw as { facts: unknown[] }).facts : [];
	const out: LearnedHelpFact[] = [];
	for (const item of list) {
		const f = item as Partial<LearnedHelpFact> | null;
		if (!f || typeof f.id !== "string" || typeof f.answer !== "string" || !f.answer.trim() || !Array.isArray(f.matchWords)) continue;
		const matchWords = normalizeMatchWords(f.matchWords.filter((w): w is string => typeof w === "string"));
		if (matchWords.length === 0) continue;
		out.push({
			id: f.id,
			question: typeof f.question === "string" ? f.question : "",
			answer: f.answer.slice(0, HELP_FACT_ANSWER_MAX),
			matchWords,
		});
	}
	return out;
}

let learned: LearnedHelpFact[] = [];
let loading: Promise<void> | null = null;

export function learnedHelpFacts(): readonly LearnedHelpFact[] {
	return learned;
}

export function setLearnedHelpFacts(facts: readonly LearnedHelpFact[]): void {
	learned = [...facts];
}

/** Browser: the facts the page carries, or null when it carries none (a signed-in page). */
export function learnedFactsFromPage(): LearnedHelpFact[] | null {
	if (typeof document === "undefined") return null;
	const el = document.getElementById(LEARNED_FACTS_SCRIPT_ID);
	if (!el?.textContent) return null;
	try {
		return parseLearnedFacts(JSON.parse(el.textContent));
	} catch {
		return null;
	}
}

/**
 * Browser, once per page: the page's facts, else (signed in only) the server's.
 * Failing leaves the list empty: the built-in facts and the model still answer.
 */
export function loadLearnedHelpFacts(opts: { signedIn: boolean }): Promise<void> {
	if (loading) return loading;
	loading = (async () => {
		const fromPage = learnedFactsFromPage();
		if (fromPage) {
			setLearnedHelpFacts(fromPage);
			return;
		}
		if (!opts.signedIn) return;
		try {
			const res = await fetch(LEARNED_FACTS_URL, { credentials: "include" });
			if (res.ok) setLearnedHelpFacts(parseLearnedFacts(await res.json()));
		} catch {
			/* no learned facts this time */
		}
	})();
	return loading;
}
