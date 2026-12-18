/**
 * A hook-body-payoff clip from a brand's own footage, through the beat board
 * (beat-board.ts).
 *
 * A brand pipeline has no Clip Spec, so this file supplies a built-in three-beat one
 * and builds each beat's candidates from the transcript alone: the hook can
 * come from anywhere in the video, the body is one uncut stretch, the payoff
 * is a closing line after it. The same one-integer-per-beat model call picks.
 *
 * Joining moments can make a claim the speaker never made, so code holds the
 * rules, before and after the pick:
 *  - every span is whole transcript lines (a line ends at a pause or a
 *    sentence end), so no sentence is split;
 *  - a beat is one contiguous span, so claims inside it keep their order;
 *  - the payoff comes from after the body, and a hook that sits inside the
 *    body is not played twice;
 *  - the hook line and caption are figure-checked against the joined words
 *    (groundBeatPick);
 *  - at claim strength 1-2, footage that states financial figures is never
 *    joined: the clip is the body alone.
 *
 * What else the caller knows sharpens the candidates (BrandBoardOptions):
 * clip ideas already found for the file become body candidates ahead of the
 * transcript's own; moment-search hits for a topic the user named lift the
 * lines on that topic; and the who-is-talking turns pair a host's question
 * with the guest's answer, which is the cleanest joined form an interview
 * has. Choosing a paired question fixes the body to its answer.
 *
 * Pure apart from the completion function passed in.
 */

import { CLIP_SPEC_VERSION, type ClipSpec, emptyClipSpec } from "../clip/clip-spec";
import { edgeSignal, openingSignal, paceSignal, type PrescorePick, type PrescoreTurn } from "../clip/prescore";
import type { SlidePlanItem } from "../template/components/slide-plan";
import { extractFigures } from "../clip/title-figures";
import {
	BEAT_PICK_SYSTEM,
	type BeatCandidate,
	type BeatPick,
	beatPickSchema,
	buildBeatPickPrompt,
	type CandidatesByBeat,
	type EvidenceSource,
	groundBeatPick,
	heuristicBeatPick,
	storyboardFromBeatPicks,
	validateBeatPick,
} from "./beat-board";
import { type ClipLine, clipLinesFromWords, clock } from "./clip-board";
import { completeStructuredWith, type StructuredCompleteFn, StructuredOutputError } from "./structured";

export const BRAND_CLIP_DEFAULT_SECONDS = 45;
const BRAND_CLIP_MIN_SECONDS = 25;
const BRAND_CLIP_MAX_SECONDS = 60;
const HOOK_SECONDS = 5;
const PAYOFF_SECONDS = 8;
/** A hook line may run a second over its beat rather than be cut mid-sentence. */
const HOOK_MAX_SECONDS = 6;
const MIN_SPAN_SECONDS = 1.5;
const BODY_MIN_SECONDS = 12;
const BODY_MAX_SECONDS = 40;
const MAX_PER_BEAT = 6;

export const BRAND_BEATS = { hook: "hook", body: "body", payoff: "payoff" } as const;

function clipSeconds(targetSeconds?: number | null): number {
	const t = typeof targetSeconds === "number" && Number.isFinite(targetSeconds) ? targetSeconds : BRAND_CLIP_DEFAULT_SECONDS;
	return Math.max(BRAND_CLIP_MIN_SECONDS, Math.min(BRAND_CLIP_MAX_SECONDS, Math.round(t)));
}

/** The built-in spec: hook under 5 s, one whole thought, a payoff or call to action under 8 s. */
export function defaultBrandClipSpec(targetSeconds?: number | null): ClipSpec {
	const total = clipSeconds(targetSeconds);
	return {
		...emptyClipSpec(),
		version: CLIP_SPEC_VERSION,
		beats: [
			{ id: BRAND_BEATS.hook, label: "Hook: the line that stops the scroll", startSec: 0, endSec: HOOK_SECONDS, requires: {} },
			{ id: BRAND_BEATS.body, label: "Body: one whole thought, uncut", startSec: HOOK_SECONDS, endSec: total - PAYOFF_SECONDS, requires: {} },
			{ id: BRAND_BEATS.payoff, label: "Payoff: the conclusion or the ask", startSec: total - PAYOFF_SECONDS, endSec: null, requires: {} },
		],
	};
}

/** How long the body runs for a clip of this length. */
export function brandBodySeconds(targetSeconds?: number | null): number {
	return Math.max(BODY_MIN_SECONDS, Math.min(BODY_MAX_SECONDS, clipSeconds(targetSeconds) - HOOK_SECONDS - PAYOFF_SECONDS));
}

// ─── Candidates ──────────────────────────────────────────────────────────────

const CONCLUSION =
	/\b(that'?s (why|how|what|the)|which (means|is why)|so (the|that|if|when|what)|the (point|lesson|takeaway|bottom line|truth|answer|key) is|in the end|at the end of the day|remember|the moral|what (this|that) means|long story short|and that changed)\b/i;
const CALL_TO_ACTION =
	/\b(follow (me|us|for)|subscribe|link in|check (it |us |this )?out|sign up|join (us|me|the)|comment|dm (me|us)|learn more|visit|download|book a|try it|reach out|let (me|us) know|share this)\b/i;

function raw(source: number, lines: ClipLine[], from: number, to: number, why: string, score: number, text: string) {
	return { source, fromSec: lines[from].start, toSec: lines[to].end, why, score, excerpt: text };
}

type RawBrand = ReturnType<typeof raw>;

function asPick(lines: ClipLine[], from: number, to: number): PrescorePick {
	return {
		start_sec: lines[from].start,
		end_sec: lines[to].end,
		text: lines.slice(from, to + 1).map((l) => l.text).join(" "),
		startWordIdx: lines[from].startWordIdx,
		endWordIdx: lines[to].endWordIdx,
	};
}

/** A clip idea already saved for one of the sources. */
export interface BrandIdea {
	/** Index into the sources list; the first source when omitted. */
	source?: number;
	startSec: number;
	endSec: number;
	/** The idea's composite score, 0-1. */
	score?: number;
	title?: string;
}

/** A moment-search hit for the topic the user named. */
export interface BrandTopicHit {
	source?: number;
	t0: number;
	t1: number;
	score: number;
}

export interface BrandBoardOptions {
	targetSeconds?: number | null;
	maxPerBeat?: number;
	ideas?: readonly BrandIdea[];
	topicHits?: readonly BrandTopicHit[];
	/** Voice turns per source, in sources order; a source without them is left out or empty. */
	speakerTurns?: ReadonlyArray<readonly PrescoreTurn[] | undefined>;
}

/** A question and the answer that follows it, as candidate ids of the hook and body beats. */
export interface BrandPair {
	hook: number;
	body: number;
}

export interface BrandBoard {
	candidates: CandidatesByBeat;
	pairs: BrandPair[];
}

/** A question may run longer than a hook line: it is what the answer hangs on. */
const QUESTION_MAX_SECONDS = 9;
/** The answer starts within this long of the question's end. */
const ANSWER_WITHIN_SECONDS = 120;
/** A turn shorter than this is an interjection, not an answer. */
const ANSWER_TURN_MIN_SECONDS = 4;
const QUESTION_WORDS = /^(who|what|when|where|why|how|which|tell me|talk about|walk me through)\b/i;

/**
 * A line that asks: it ends in a question mark, or opens on an asking word.
 * "Was", "have", "is" and the like open as many statements as questions
 * ("was able to really pace myself." read as one on a live file, 2026-11-11),
 * so they count only with the mark.
 */
function looksLikeQuestion(text: string): boolean {
	const t = text.trim();
	return /\?["')]?$/.test(t) || QUESTION_WORDS.test(t.replace(/^(so|and|but|okay|ok|well|now)[, ]+/i, ""));
}

function voiceOver(turns: readonly PrescoreTurn[], from: number, to: number): number | null {
	const talk = new Map<number, number>();
	for (const t of turns) {
		const shared = Math.min(to, t.end) - Math.max(from, t.start);
		if (shared > 0) talk.set(t.voice, (talk.get(t.voice) ?? 0) + shared);
	}
	let best: number | null = null;
	let most = 0;
	for (const [voice, sec] of talk) {
		if (sec > most) {
			most = sec;
			best = voice;
		}
	}
	return best;
}

/**
 * Questions one voice asks and the stretch another voice answers with, as
 * line ranges. The answer is the first real turn by a different voice after
 * the question, before the asker's next question, so it is that question's
 * answer and no other's. It runs whole lines while the answerer keeps
 * talking, up to the body length.
 */
export function questionAnswerLines(
	lines: readonly ClipLine[],
	turns: readonly PrescoreTurn[],
	bodyTarget: number,
): Array<{ question: number; answerFrom: number; answerTo: number }> {
	if (new Set(turns.map((t) => t.voice)).size < 2) return [];
	const voices = lines.map((l) => voiceOver(turns, l.start, l.end));
	const out: Array<{ question: number; answerFrom: number; answerTo: number }> = [];
	for (let q = 0; q < lines.length; q++) {
		const line = lines[q];
		const asker = voices[q];
		const length = line.end - line.start;
		if (asker == null || length < MIN_SPAN_SECONDS || length > QUESTION_MAX_SECONDS || !looksLikeQuestion(line.text)) continue;
		let from = -1;
		for (let j = q + 1; j < lines.length; j++) {
			if (lines[j].start - line.end > ANSWER_WITHIN_SECONDS) break;
			if (voices[j] === asker) {
				if (looksLikeQuestion(lines[j].text)) break;
				continue;
			}
			if (voices[j] == null) continue;
			const turn = turns.find((t) => t.voice === voices[j] && t.end > lines[j].start && t.start < lines[j].end);
			if (!turn || turn.end - Math.max(turn.start, lines[j].start) < ANSWER_TURN_MIN_SECONDS) continue;
			from = j;
			break;
		}
		if (from < 0) continue;
		const answerer = voices[from];
		let to = from;
		while (
			to + 1 < lines.length &&
			(voices[to + 1] === answerer || voices[to + 1] == null) &&
			lines[to + 1].end - lines[from].start <= Math.min(BODY_MAX_SECONDS, bodyTarget * 1.25)
		) {
			to++;
		}
		if (lines[to].end - lines[from].start < BODY_MIN_SECONDS) continue;
		out.push({ question: q, answerFrom: from, answerTo: to });
	}
	return out;
}

/** Strongest first, none overlapping another from the same file, numbered from 1. */
function keepBest(raws: RawBrand[], max: number): BeatCandidate[] {
	const kept: BeatCandidate[] = [];
	for (const r of [...raws].sort((a, b) => b.score - a.score || a.fromSec - b.fromSec)) {
		if (kept.some((c) => c.source === r.source && c.fromSec < r.toSec && r.fromSec < c.toSec)) continue;
		kept.push({
			id: kept.length + 1,
			source: r.source,
			fromSec: Math.round(r.fromSec * 10) / 10,
			toSec: Math.round(r.toSec * 10) / 10,
			why: r.why,
			score: Math.round(r.score * 100) / 100,
			excerpt: r.excerpt,
		});
		if (kept.length >= max) break;
	}
	return kept;
}

function firstWords(text: string, n: number): string {
	return text.split(/\s+/).filter(Boolean).slice(0, n).join(" ");
}

function lastWords(text: string, n: number): string {
	return text.split(/\s+/).filter(Boolean).slice(-n).join(" ");
}

/** How much a topic hit lifts a candidate on it, and what one off the topic loses when the topic has hits. */
const TOPIC_LIFT = 0.25;
const OFF_TOPIC_COST = 0.2;

/**
 * Candidates for the three built-in beats, from whole transcript lines, plus
 * the question-answer pairs among them. A file with no transcript offers
 * nothing.
 */
export function brandBoard(sources: EvidenceSource[], opts: BrandBoardOptions = {}): BrandBoard {
	const max = opts.maxPerBeat ?? MAX_PER_BEAT;
	const bodyTarget = brandBodySeconds(opts.targetSeconds);
	const hooks: RawBrand[] = [];
	const bodies: RawBrand[] = [];
	const payoffs: RawBrand[] = [];
	const rawPairs: Array<{ hook: RawBrand; body: RawBrand }> = [];
	const hitsFor = (sourceIndex: number) => (opts.topicHits ?? []).filter((h) => (h.source ?? 0) === sourceIndex);
	const anyTopic = (opts.topicHits ?? []).length > 0;
	/** The candidate's score with the topic applied, and whether it is on it. */
	const onTopic = (sourceIndex: number, from: number, to: number, score: number): { score: number; on: boolean } => {
		if (!anyTopic) return { score, on: false };
		let best = 0;
		for (const h of hitsFor(sourceIndex)) {
			if (h.t1 > from && h.t0 < to) best = Math.max(best, Math.max(0, Math.min(1, h.score)));
		}
		return best > 0 ? { score: score + TOPIC_LIFT * best, on: true } : { score: score - OFF_TOPIC_COST, on: false };
	};
	sources.forEach((source, sourceIndex) => {
		const words = source.words.map((w) => ({ text: w.text, start: w.start, end: w.end }));
		const lines = clipLinesFromWords(words);
		const add = (list: RawBrand[], from: number, to: number, why: string, score: number, text: string): RawBrand => {
			const topic = onTopic(sourceIndex, lines[from].start, lines[to].end, score);
			const item = raw(sourceIndex, lines, from, to, topic.on ? `on topic, ${why}` : why, topic.score, text);
			list.push(item);
			return item;
		};
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const length = line.end - line.start;
			const pick = asPick(lines, i, i);
			const edges = edgeSignal(pick, words);
			const pace = paceSignal(pick);
			if (length >= MIN_SPAN_SECONDS && length <= HOOK_MAX_SECONDS) {
				const opening = openingSignal(line.text);
				add(hooks, i, i, `opens "${firstWords(line.text, 7)}"`, 0.6 * opening + 0.25 * edges + 0.15 * pace, line.text);
			}
			if (length >= MIN_SPAN_SECONDS && length <= PAYOFF_SECONDS) {
				const concludes = CONCLUSION.test(line.text);
				const asks = CALL_TO_ACTION.test(line.text);
				const cue = Math.min(1, 0.3 + (concludes ? 0.4 : 0) + (asks ? 0.4 : 0));
				const why = asks ? "asks the viewer to act" : concludes ? "states the conclusion" : `closes on "${lastWords(line.text, 6)}"`;
				add(payoffs, i, i, why, 0.55 * cue + 0.3 * edges + 0.15 * pace, line.text);
			}
			// A body starting here: whole lines up to the length nearest the target.
			let best = -1;
			for (let j = i; j < lines.length; j++) {
				const run = lines[j].end - line.start;
				if (run > BODY_MAX_SECONDS) break;
				if (run < Math.max(BODY_MIN_SECONDS, bodyTarget * 0.6)) continue;
				if (best < 0 || Math.abs(run - bodyTarget) < Math.abs(lines[best].end - line.start - bodyTarget)) best = j;
			}
			if (best >= 0) {
				const body = asPick(lines, i, best);
				const run = body.end_sec - body.start_sec;
				const fit = 1 - Math.min(1, Math.abs(run - bodyTarget) / bodyTarget);
				const score =
					0.4 * openingSignal(body.text) + 0.25 * edgeSignal(body, words) + 0.2 * paceSignal(body) + 0.15 * fit;
				add(bodies, i, best, `${Math.round(run)} s, ends "${lastWords(body.text, 8)}"`, score, body.text);
			}
		}
		// Clip ideas already found for this file: bodies that were scored by the model, ahead of the transcript's own.
		for (const idea of opts.ideas ?? []) {
			if ((idea.source ?? 0) !== sourceIndex) continue;
			const from = lines.findIndex((l) => l.start >= idea.startSec - 0.5);
			if (from < 0) continue;
			let to = from;
			while (to + 1 < lines.length && lines[to + 1].end <= idea.endSec + 0.5 && lines[to + 1].end - lines[from].start <= BODY_MAX_SECONDS) to++;
			const run = lines[to].end - lines[from].start;
			if (run < BODY_MIN_SECONDS || lines[from].start > idea.endSec) continue;
			const body = asPick(lines, from, to);
			const scored = Math.max(0, Math.min(1, idea.score ?? 0.5));
			const title = idea.title?.trim() ? ` "${idea.title.trim().slice(0, 50)}"` : "";
			add(bodies, from, to, `clip idea${title} (${Math.round(scored * 100)}%), ${Math.round(run)} s`, 0.8 + 0.2 * scored, body.text);
		}
		// An interview: the host's question, joined to the guest's answer.
		const turns = opts.speakerTurns?.[sourceIndex];
		if (turns?.length) {
			for (const pair of questionAnswerLines(lines, turns, bodyTarget)) {
				const question = lines[pair.question];
				const answer = asPick(lines, pair.answerFrom, pair.answerTo);
				const run = answer.end_sec - answer.start_sec;
				const hook = add(
					hooks,
					pair.question,
					pair.question,
					`question, answered at ${clock(lines[pair.answerFrom].start)}: "${firstWords(question.text, 8)}"`,
					0.85 + 0.1 * openingSignal(question.text),
					question.text,
				);
				const body = add(
					bodies,
					pair.answerFrom,
					pair.answerTo,
					`the answer to "${firstWords(question.text, 6)}", ${Math.round(run)} s`,
					0.85 + 0.1 * paceSignal(answer),
					answer.text,
				);
				rawPairs.push({ hook, body });
			}
		}
	});
	const candidates: CandidatesByBeat = {
		[BRAND_BEATS.hook]: keepBest(hooks, max),
		[BRAND_BEATS.body]: keepBest(bodies, max),
		[BRAND_BEATS.payoff]: keepBest(payoffs, max),
	};
	const idOf = (list: BeatCandidate[], r: RawBrand) =>
		list.find((c) => c.source === r.source && c.fromSec === Math.round(r.fromSec * 10) / 10 && c.toSec === Math.round(r.toSec * 10) / 10)?.id;
	const pairs: BrandPair[] = [];
	for (const pair of rawPairs) {
		const hook = idOf(candidates[BRAND_BEATS.hook], pair.hook);
		const body = idOf(candidates[BRAND_BEATS.body], pair.body);
		if (hook != null && body != null) pairs.push({ hook, body });
	}
	return { candidates, pairs };
}

/** The candidates alone (brandBoard without the pairs). */
export function brandCandidates(sources: EvidenceSource[], opts: BrandBoardOptions = {}): CandidatesByBeat {
	return brandBoard(sources, opts).candidates;
}

// ─── Guards ──────────────────────────────────────────────────────────────────

const FINANCIAL_PROMISE = /\b(guarantee[ds]?|risk[- ]free|get rich|double your|passive income|financial freedom)\b/i;

/** A percentage, a sum of money, a multiple, or a promise word: what must not be re-cut into a new claim. */
export function statesFinancialClaim(text: string): boolean {
	if (FINANCIAL_PROMISE.test(text)) return true;
	return extractFigures(text).some((f) => f.unit === "percent" || f.unit === "money" || f.unit === "multiple");
}

function chosen(pick: BeatPick, candidates: CandidatesByBeat, beat: string): BeatCandidate | undefined {
	const n = pick.picks.find((p) => p.beat === beat)?.candidate;
	return n == null ? undefined : candidates[beat]?.find((c) => c.id === n);
}

function withPick(pick: BeatPick, beat: string, candidate: number | null): BeatPick {
	return { ...pick, picks: pick.picks.map((p) => (p.beat === beat ? { ...p, candidate } : p)) };
}

function overlap(a: BeatCandidate, b: BeatCandidate): boolean {
	return a.source === b.source && a.fromSec < b.toSec && b.fromSec < a.toSec;
}

/** Words that say nothing about the subject. */
const PLAIN_WORDS = new Set(
	"about actually after again also always another around basically because been before being both could does doing done down each even every from going gonna have here into just kind know like literally little look made make many maybe mean more most much need never only other over really right said same should some something than that that's their them then there these they thing things think this those through today very want were what when where which while will with would yeah your you're it's i'm don't".split(
		" ",
	),
);

function subjectWords(text: string): Set<string> {
	const out = new Set<string>();
	for (const raw of text.toLowerCase().split(/[^a-z0-9'$%]+/)) {
		if (raw.length < 4 || PLAIN_WORDS.has(raw)) continue;
		out.add(raw.replace(/(ing|ed|es|s)$/, ""));
	}
	return out;
}

/** Whether two stretches name at least one thing in common. */
export function sharesSubject(a: string, b: string): boolean {
	const words = subjectWords(a);
	for (const w of subjectWords(b)) if (words.has(w)) return true;
	return false;
}

/** A payoff further than this after the body is closing some other point. */
const PAYOFF_WITHIN_SECONDS = 180;

export interface GuardedBrandPick {
	pick: BeatPick;
	/** What the rules changed, in words for the reply. */
	notes: string[];
}

/**
 * The pick with the joining rules applied. A beat set to null is left out of
 * the clip; the body always stays.
 */
export function guardBrandPick(
	pickIn: BeatPick,
	candidates: CandidatesByBeat,
	opts: { claimStrength?: number; pairs?: readonly BrandPair[] } = {},
): GuardedBrandPick {
	let pick = pickIn;
	const notes: string[] = [];
	// A question plays with its own answer, whatever body was picked beside it.
	const hookId = pick.picks.find((p) => p.beat === BRAND_BEATS.hook)?.candidate;
	const paired = hookId == null ? undefined : opts.pairs?.find((p) => p.hook === hookId);
	if (paired && pick.picks.find((p) => p.beat === BRAND_BEATS.body)?.candidate !== paired.body) {
		pick = withPick(pick, BRAND_BEATS.body, paired.body);
		notes.push("The hook is a question, so the body is the answer that follows it.");
	}
	const body = chosen(pick, candidates, BRAND_BEATS.body);
	if (!body) return { pick, notes };

	const careful = (opts.claimStrength ?? 3) <= 2;
	const picked = [BRAND_BEATS.hook, BRAND_BEATS.body, BRAND_BEATS.payoff]
		.map((beat) => chosen(pick, candidates, beat))
		.filter((c): c is BeatCandidate => !!c);
	if (careful && picked.length > 1 && picked.some((c) => statesFinancialClaim(c.excerpt))) {
		pick = withPick(withPick(pick, BRAND_BEATS.hook, null), BRAND_BEATS.payoff, null);
		notes.push(
			"This footage states financial figures and the pipeline's claim strength is careful, so the clip is one uncut stretch: joining separate moments could make a claim the speaker did not.",
		);
		return { pick, notes };
	}

	const hook = chosen(pick, candidates, BRAND_BEATS.hook);
	if (hook && overlap(hook, body)) {
		pick = withPick(pick, BRAND_BEATS.hook, null);
		notes.push("The strongest hook is inside the body, so the clip opens on the body instead of playing the line twice.");
	}
	const payoff = chosen(pick, candidates, BRAND_BEATS.payoff);
	if (payoff) {
		const keptHook = chosen(pick, candidates, BRAND_BEATS.hook);
		const fits = (c: BeatCandidate) =>
			!overlap(c, body) && !(keptHook && overlap(c, keptHook)) && (c.source !== body.source || c.fromSec >= body.toSec);
		if (!fits(payoff)) {
			const later = (candidates[BRAND_BEATS.payoff] ?? []).find(fits);
			pick = withPick(pick, BRAND_BEATS.payoff, later ? later.id : null);
			notes.push(
				later
					? "The payoff was taken from after the body, so the conclusion follows what it concludes."
					: "No closing line comes after the body, so the clip ends on the body.",
			);
		}
	}
	// Joined moments have to be about the same thing: a line that names nothing
	// the body names is swapped for one that does, or left out. A question that
	// was paired with this body is its subject by construction.
	const isPair = opts.pairs?.some(
		(p) => p.hook === chosen(pick, candidates, BRAND_BEATS.hook)?.id && p.body === body.id,
	);
	const hookNow = chosen(pick, candidates, BRAND_BEATS.hook);
	if (hookNow && !isPair && !sharesSubject(hookNow.excerpt, body.excerpt)) {
		const other = (candidates[BRAND_BEATS.hook] ?? []).find(
			(c) => !overlap(c, body) && sharesSubject(c.excerpt, body.excerpt) && !opts.pairs?.some((p) => p.hook === c.id && p.body !== body.id),
		);
		pick = withPick(pick, BRAND_BEATS.hook, other ? other.id : null);
		notes.push(
			other
				? "The hook was swapped for a line about the same subject as the body."
				: "No hook line is about the body's subject, so the clip opens on the body.",
		);
	}
	const payoffNow = chosen(pick, candidates, BRAND_BEATS.payoff);
	if (payoffNow) {
		const hookKept = chosen(pick, candidates, BRAND_BEATS.hook);
		const closes = (c: BeatCandidate) =>
			c.source === body.source &&
			c.fromSec >= body.toSec &&
			c.fromSec - body.toSec <= PAYOFF_WITHIN_SECONDS &&
			!(hookKept && overlap(c, hookKept)) &&
			sharesSubject(c.excerpt, body.excerpt);
		if (!closes(payoffNow)) {
			const other = (candidates[BRAND_BEATS.payoff] ?? []).find(closes);
			pick = withPick(pick, BRAND_BEATS.payoff, other ? other.id : null);
			notes.push(
				other
					? "The payoff was swapped for a closing line about the body's subject, soon after it."
					: "No closing line soon after the body is about its subject, so the clip ends on the body.",
			);
		}
	}
	return { pick, notes };
}

// ─── The plan ────────────────────────────────────────────────────────────────

export interface BrandClipPlan {
	slides: SlidePlanItem[];
	/** Beat labels the footage had no line for. */
	missing: string[];
	caption: string;
	notes: string[];
	review: "model" | "heuristic";
	/** How many separate spans the clip joins. */
	spans: number;
	/** The chosen stretches in play order, in source seconds. */
	parts: BrandClipPart[];
}

export interface BrandClipPart {
	beat: "hook" | "body" | "payoff";
	/** Index into the sources list. */
	source: number;
	fromSec: number;
	toSec: number;
	text: string;
	/** Other moments of the same file that could play this beat with the rest of the clip as it is. */
	alternates?: BrandPartAlternate[];
}

export interface BrandPartAlternate {
	fromSec: number;
	toSec: number;
	text: string;
	why: string;
}

/** Alternates kept per beat. */
const MAX_ALTERNATES = 3;

/**
 * The other candidates that could take a chosen beat's place without breaking
 * a joining rule: the same subject as the body, clear of the other beats, a
 * payoff still after the body and near it, a body still before the payoff.
 */
export function beatAlternates(
	beat: "hook" | "body" | "payoff",
	chosenBy: Partial<Record<"hook" | "body" | "payoff", BeatCandidate>>,
	candidates: CandidatesByBeat,
	opts: { claimStrength?: number } = {},
): BrandPartAlternate[] {
	const now = chosenBy[beat];
	const body = chosenBy.body;
	if (!now || !body) return [];
	const careful = (opts.claimStrength ?? 3) <= 2;
	const others = (["hook", "body", "payoff"] as const).filter((b) => b !== beat).map((b) => chosenBy[b]);
	const out: BrandPartAlternate[] = [];
	for (const c of candidates[BRAND_BEATS[beat]] ?? []) {
		if (c.id === now.id || c.source !== now.source) continue;
		if (overlap(c, now)) continue;
		if (others.some((o) => o && overlap(c, o))) continue;
		if (careful && statesFinancialClaim(c.excerpt)) continue;
		if (beat === "body") {
			if (!sharesSubject(c.excerpt, body.excerpt)) continue;
			const payoff = chosenBy.payoff;
			if (payoff && (payoff.fromSec < c.toSec || payoff.fromSec - c.toSec > PAYOFF_WITHIN_SECONDS)) continue;
		} else {
			if (!sharesSubject(c.excerpt, body.excerpt)) continue;
			if (beat === "payoff" && (c.fromSec < body.toSec || c.fromSec - body.toSec > PAYOFF_WITHIN_SECONDS)) continue;
		}
		out.push({ fromSec: c.fromSec, toSec: c.toSec, text: c.excerpt, why: c.why });
		if (out.length >= MAX_ALTERNATES) break;
	}
	return out;
}

/** How long the hook line stays over a first shot that is the long body. */
const HOOK_OVERLAY_SECONDS = 4;

/**
 * One schema-held pick per beat, the joining rules, then the storyboard.
 * Throws when the footage has no stretch long enough to be a body.
 */
export async function planBrandClip(opts: {
	sources: EvidenceSource[];
	targetSeconds?: number | null;
	complete: StructuredCompleteFn;
	claimTone?: string;
	claimStrength?: number;
	/** Clip ideas, topic hits and voice turns the caller already has (BrandBoardOptions). */
	ideas?: BrandBoardOptions["ideas"];
	topicHits?: BrandBoardOptions["topicHits"];
	speakerTurns?: BrandBoardOptions["speakerTurns"];
	/** The topic the user named, for the prompt. */
	topic?: string;
	onStatus?: (text: string) => void;
	signal?: AbortSignal;
}): Promise<BrandClipPlan> {
	const spec = defaultBrandClipSpec(opts.targetSeconds);
	const { candidates, pairs } = brandBoard(opts.sources, {
		targetSeconds: opts.targetSeconds,
		ideas: opts.ideas,
		topicHits: opts.topicHits,
		speakerTurns: opts.speakerTurns,
	});
	if ((candidates[BRAND_BEATS.body]?.length ?? 0) === 0) {
		throw new Error(
			"I couldn't find a stretch of speech long enough for the body. Transcribe the file (source_transcribe), or pick a longer one, then ask again.",
		);
	}
	opts.onStatus?.("Choosing a hook, a body and a payoff…");
	let pick: BeatPick;
	let review: BrandClipPlan["review"] = "model";
	try {
		pick = await completeStructuredWith(opts.complete, {
			prompt: `${buildBeatPickPrompt(spec, candidates, opts.sources, opts.claimTone ?? "")}\nThe hook may come from anywhere in the video. The payoff comes from after the body. Pick moments that are about the same subject, so the joined clip says what the speaker said.${
				pairs.length ? " A hook marked as a question plays with its own answer as the body." : ""
			}${opts.topic?.trim() ? ` The clip is about: ${opts.topic.trim().slice(0, 120)}.` : ""}`,
			systemPrompt: BEAT_PICK_SYSTEM,
			maxTokens: 320,
			temperature: 0.2,
			schema: beatPickSchema(spec, candidates),
			validate: (raw) => {
				const parsed = validateBeatPick(raw, spec, candidates);
				if (parsed.picks.find((p) => p.beat === BRAND_BEATS.body)?.candidate == null) throw new Error("the body beat needs a candidate");
				return parsed;
			},
		});
	} catch (err) {
		if (opts.signal?.aborted || !(err instanceof StructuredOutputError)) throw err;
		pick = heuristicBeatPick(spec, candidates);
		review = "heuristic";
	}
	const guarded = guardBrandPick(pick, candidates, { claimStrength: opts.claimStrength, pairs });
	pick = groundBeatPick(guarded.pick, spec, candidates);
	// Beats the rules or the model left out are not played; the first one left carries the hook line.
	const played = { ...spec, beats: spec.beats.filter((b) => pick.picks.find((p) => p.beat === b.id)?.candidate != null) };
	const board = storyboardFromBeatPicks(played, candidates, pick, opts.sources);
	const slides = board.slides.map((slide, i) => {
		if (i !== 0 || slide.format !== "lower_third" || slide.overlayAt) return slide;
		const length = (slide.toSec ?? 0) - (slide.fromSec ?? 0);
		return length > HOOK_MAX_SECONDS ? { ...slide, overlayAt: { startSec: 0, endSec: HOOK_OVERLAY_SECONDS } } : slide;
	});
	const parts: BrandClipPart[] = [];
	const chosenBy: Partial<Record<"hook" | "body" | "payoff", BeatCandidate>> = {};
	for (const beat of ["hook", "body", "payoff"] as const) chosenBy[beat] = chosen(pick, candidates, BRAND_BEATS[beat]);
	for (const beat of ["hook", "body", "payoff"] as const) {
		const got = chosenBy[beat];
		if (!got) continue;
		// A question's body is its own answer, so neither end of the pair is swapped alone.
		const pairedBeat = pairs.some((p) => p.hook === chosenBy.hook?.id && p.body === chosenBy.body?.id) && beat !== "payoff";
		const alternates = pairedBeat ? [] : beatAlternates(beat, chosenBy, candidates, { claimStrength: opts.claimStrength });
		parts.push({
			beat,
			source: got.source,
			fromSec: got.fromSec,
			toSec: got.toSec,
			text: got.excerpt,
			...(alternates.length ? { alternates } : {}),
		});
	}
	return {
		slides,
		parts,
		missing: spec.beats.filter((b) => (candidates[b.id]?.length ?? 0) === 0).map((b) => b.label),
		caption: board.caption,
		notes: guarded.notes,
		review,
		spans: slides.length,
	};
}

// ─── The request ─────────────────────────────────────────────────────────────

const TOPIC = /\b(?:about|on the (?:topic|subject) of|covering|focused on|on how|on why)\s+([^.?!\n]{3,80})/i;

/** The subject a request names ("a hook-body-payoff clip about pricing"), or "". */
export function brandClipTopic(request: string): string {
	const m = TOPIC.exec(request.replace(/https?:\/\/\S+/g, " "));
	if (!m) return "";
	const topic = m[1]
		.replace(/\b(from|in|out of|using|with)\s+(this|the|my|these|those)\b.*$/i, "")
		.replace(/[,;:]\s*(please|thanks).*$/i, "")
		.trim();
	return /^(this|the|my|that|these)\s+(video|file|clip|footage|interview|podcast)s?$/i.test(topic) || topic.length < 3 ? "" : topic;
}

const COMPOUND_REQUEST =
	/\b(hook[\s,/-]+(then |and )?(a |the )?body[\s,/-]+(then |and )?(a |the )?(payoff|cta|call to action)|hook[\s-]+body[\s-]+payoff|compound clip|(clip|video|short|reel) (made |built |cut )?from (several|different|multiple|separate) (parts|moments|places|sections)|(pull|pulling|pulls|take|taking|join|joining|stitch|stitching|combine|combining) (\w+ ){0,4}(from|across) (several|different|multiple|separate|all over) (\w+ )?(parts|moments|places|sections|the video)|highlight (reel|clip) (from|of) (this|the|my))\b/i;

/** "Make a hook-body-payoff clip", "one clip pulling from different parts of this video". */
export function wantsBrandCompoundClip(request: string): boolean {
	const text = request.toLowerCase().replace(/https?:\/\/\S+/g, " ");
	return COMPOUND_REQUEST.test(text);
}

/** The lead sentence over the storyboard card. */
export function describeBrandClipLead(fileName: string, plan: BrandClipPlan): string {
	const shape =
		plan.spans <= 1
			? `One uncut stretch of ${fileName}.`
			: `A clip joined from ${plan.spans} moments in ${fileName}: ${plan.slides.map((s) => String(s.beat ?? "").split(":")[0].toLowerCase()).filter(Boolean).join(", ")}.`;
	const missing = plan.missing.length ? ` No line fit: ${plan.missing.map((m) => m.split(":")[0].toLowerCase()).join(", ")}.` : "";
	const review = plan.review === "heuristic" ? " The model's pick could not be read, so these are the top-ranked moments." : "";
	return [shape, ...plan.notes].join(" ") + missing + review;
}
