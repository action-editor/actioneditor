/**
 * A pre-score for unscored clip picks, from signals that cost no model call.
 *
 * The pick stage returns far more clips than get scored (241 picks on a 62-min
 * webinar, 10 scored), and every pick carried the same stand-in score, so
 * which ones reached the model was decided by transcript order and then by
 * "one per stretch of the video". This ranks them first, so the overlap dedup
 * keeps the better of two picks and the spread takes the best pick in each
 * stretch.
 *
 * Signals, each 0-1:
 *  - opening: the first words. A question, a figure, "you" or a strong claim
 *    lift it; a connective ("and", "so"), a filler or call housekeeping
 *    ("can you hear me") lower it.
 *  - edges: a pause or a sentence end before the first word and after the last.
 *  - agreement: other picks of the same moment (most of the longer one
 *    shared). The two window sets overlap, so a moment both windows chose was
 *    chosen twice, independently.
 *  - length: inside the band short video usually runs.
 *  - pace: words per second; dead air scores low.
 *
 * Three more join in when the caller has them (PrescoreContext), each with
 * its own weight; the total is divided by the weights present, so a run
 * without them scores exactly as before:
 *  - speaker: the who-is-talking turns. A clip that opens where a voice starts
 *    talking is a natural cut; one made of crosstalk is not.
 *  - vision: the scene lines inside the clip. A person on screen beats a
 *    slide, and a slide beats a blank or holding screen.
 *  - centrality: how close the clip's indexed windows sit to the mean of the
 *    file's own window embeddings (source_segment_embeddings, what the
 *    windows look like). A holding screen, a title card or a stretch unlike
 *    the rest of the file sits far from it.
 *
 * Pure: no engine, no DOM, no network.
 */

import type { SttWord } from "./segment-detection";
import { shareOfLonger } from "../linking/spans";

export interface PrescorePick {
	start_sec: number;
	end_sec: number;
	text: string;
	startWordIdx?: number;
	endWordIdx?: number;
}

export interface PrescoreSignals {
	opening: number;
	edges: number;
	agreement: number;
	length: number;
	pace: number;
	/** Present only when the caller passed that signal's data. */
	speaker?: number;
	vision?: number;
	centrality?: number;
}

/** A voice talking from `start` to `end` (lib/source/vision/speaker-shots.ts SpeakerTurn). */
export interface PrescoreTurn {
	voice: number;
	start: number;
	end: number;
}

/** One scene line: what a still at `t` seconds shows. */
export interface PrescoreFrame {
	t: number;
	description: string;
}

/** An indexed window and how typical it is of the file, 0-1 (1 is the most typical). */
export interface PrescoreCentrality {
	t0: number;
	t1: number;
	centrality: number;
}

/** What the caller knows about the file beyond its words. Every field is optional. */
export interface PrescoreContext {
	speakerTurns?: readonly PrescoreTurn[];
	frames?: readonly PrescoreFrame[];
	centrality?: readonly PrescoreCentrality[];
}

export const PRESCORE_WEIGHTS: Readonly<Required<PrescoreSignals>> = Object.freeze({
	opening: 0.3,
	edges: 0.2,
	agreement: 0.25,
	length: 0.1,
	pace: 0.15,
	speaker: 0.12,
	vision: 0.1,
	centrality: 0.08,
});

/** How many opening words the opening signal reads. */
const OPENING_WORDS = 14;

const QUESTION_START =
	/^(who|what|when|where|why|how|which|do|does|did|is|are|was|were|can|could|should|would|will|have|has|ever)\b/;
const CONNECTIVE_START =
	/^(and|but|so|because|cause|then|also|or|which|anyway|anyways|plus|though|although|whereas)\b/;
const FILLER_START = /^(um+|uh+|er+|ah+|hmm+|okay|ok|alright|all right|yeah|yep|right|well|like|i mean|you know)\b/;
const BACK_REFERENCE =
	/\b(as i (said|mentioned)|like i (said|mentioned)|as we (said|discussed|saw)|going back to|back to (what|the)|the previous (slide|point|question)|what (he|she|they) (just )?said)\b/;
const HOUSEKEEPING =
	/\b(can (you|everyone|everybody|you guys|you all) (hear|see)|hear me (ok|okay|alright)|mic check|testing testing|test(ing)? (one|1) (two|2)|share my screen|sharing my screen|see my screen|welcome (everyone|everybody|back|to)|(hi|hello|hey) (everyone|everybody|guys|folks)|thanks? (you )?(so much )?for (joining|coming|being here|having me)|get(ting)? started|give it (a|another) (minute|second|sec)|wait(ing)? for (people|everyone|folks)|(mute|unmute) (yourself|your)|in the chat|drop (it|that|a|your) .{0,20}chat|housekeeping|before we (begin|start|dive)|next slide|let me (pull|bring) (up|that))\b/;
const FIGURE =
	/(\d|[$%£€])|\b(one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred|thousand|million|billion|percent|half|double|triple)\b/;
const DIRECT_ADDRESS = /\b(you|your|you're|youre|yourself)\b/;
const STRONG_CLAIM =
	/\b(never|always|nobody|no one|everyone|everybody|most people|biggest|worst|best|secret|mistake|mistakes|truth|wrong|myth|stop|reason|problem|nothing|everything|first thing|number one|the key|here's|heres|imagine|the difference)\b/;
const SENTENCE_END = /[.!?]["')]?$/;

function clamp01(n: number): number {
	return Math.max(0, Math.min(1, n));
}

function normalise(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s$%£€'?]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** The opening words as a hook: 0.5 is a neutral start. */
export function openingSignal(text: string): number {
	const words = normalise(text).split(" ").filter(Boolean);
	if (words.length === 0) return 0;
	const opening = words.slice(0, OPENING_WORDS).join(" ");
	const bare = opening.replace(/\?/g, "");
	let score = 0.5;
	if (QUESTION_START.test(bare) || opening.includes("?")) score += 0.2;
	if (FIGURE.test(bare)) score += 0.15;
	if (DIRECT_ADDRESS.test(bare)) score += 0.1;
	if (STRONG_CLAIM.test(bare)) score += 0.15;
	if (CONNECTIVE_START.test(bare)) score -= 0.25;
	if (FILLER_START.test(bare)) score -= 0.15;
	if (BACK_REFERENCE.test(bare)) score -= 0.25;
	if (HOUSEKEEPING.test(bare)) score -= 0.45;
	return clamp01(score);
}

/** A gap this long before or after a clip is a clean edge. */
const CLEAN_EDGE_GAP_SEC = 0.6;

function edgeFromGap(gap: number): number {
	// Words that run together score 0.2; a clear pause scores 1.
	return clamp01(0.2 + 0.8 * (gap / CLEAN_EDGE_GAP_SEC));
}

/** A pause or a sentence end on both sides of the clip. 0.5 when the word range is unknown. */
export function edgeSignal(pick: PrescorePick, words: readonly SttWord[]): number {
	const from = pick.startWordIdx;
	const to = pick.endWordIdx;
	if (from == null || to == null || to <= from || from < 0 || to > words.length) return 0.5;
	const first = words[from];
	const last = words[to - 1];
	const before = words[from - 1];
	const after = words[to];
	const head = !before ? 1 : SENTENCE_END.test(before.text) ? 1 : edgeFromGap(first.start - before.end);
	const tail = !after ? 1 : SENTENCE_END.test(last.text) ? 1 : edgeFromGap(after.start - last.end);
	return (head + tail) / 2;
}

/** The shared time as a share of the longer pick, so a long pick does not "agree" with each short one inside it. */
function overlapShare(a: PrescorePick, b: PrescorePick): number {
	return shareOfLonger({ t0: a.start_sec, t1: a.end_sec }, { t0: b.start_sec, t1: b.end_sec });
}

/** Other picks of the same moment (more than half of the longer one shared): none 0, one 0.7, two or more 1. */
export function agreementSignal(pick: PrescorePick, all: readonly PrescorePick[]): number {
	let others = 0;
	for (const other of all) {
		if (other === pick) continue;
		if (overlapShare(pick, other) > 0.5) others++;
		if (others >= 2) return 1;
	}
	return others === 1 ? 0.7 : 0;
}

/** 15 to 60 seconds scores 1; shorter and longer fall away. */
export function lengthSignal(durationSec: number): number {
	if (!(durationSec > 0)) return 0;
	if (durationSec < 15) return clamp01(0.3 + 0.7 * (durationSec / 15));
	if (durationSec <= 60) return 1;
	return clamp01(1 - 0.5 * ((durationSec - 60) / 60));
}

/** Words per second: 1 or slower scores 0, 2.2 or faster scores 1. */
export function paceSignal(pick: PrescorePick): number {
	const duration = pick.end_sec - pick.start_sec;
	if (!(duration > 0)) return 0;
	const count =
		pick.startWordIdx != null && pick.endWordIdx != null && pick.endWordIdx > pick.startWordIdx
			? pick.endWordIdx - pick.startWordIdx
			: pick.text.trim().split(/\s+/).filter(Boolean).length;
	return clamp01((count / duration - 1) / 1.2);
}

// ─── Signals from the vision index ───────────────────────────────────────────

/** A turn shorter than this is an interjection ("yeah", "right"), not a change of speaker. */
const TURN_MIN_SEC = 1.5;
/** A clip opening within this of a turn's start opens on that voice. */
const TURN_START_SLACK_SEC = 1;
/** More changes of voice than this per 30 s is crosstalk. */
const CROSSTALK_CHANGES_PER_30S = 4;

/**
 * Where the clip sits in the voices' turns: 1 when it opens where a voice
 * starts talking, 0.5 mid-turn, lower when the voices keep cutting across
 * each other inside it. Undefined when the file has no turns near the clip.
 */
export function speakerSignal(pick: PrescorePick, turns: readonly PrescoreTurn[]): number | undefined {
	const real = turns.filter((t) => t.end - t.start >= TURN_MIN_SEC);
	const inside = real.filter((t) => t.end > pick.start_sec && t.start < pick.end_sec);
	if (inside.length === 0) return undefined;
	const opensOnTurn = real.some((t) => Math.abs(t.start - pick.start_sec) <= TURN_START_SLACK_SEC);
	let changes = 0;
	for (let i = 1; i < inside.length; i++) if (inside[i].voice !== inside[i - 1].voice) changes++;
	const per30 = changes / Math.max(1, (pick.end_sec - pick.start_sec) / 30);
	let score = opensOnTurn ? 1 : 0.5;
	if (per30 > CROSSTALK_CHANGES_PER_30S) score -= 0.4;
	return clamp01(score);
}

const PERSON_ON_SCREEN =
	/\b(man|woman|person|people|speaker|host|guest|presenter|interviewer|someone|face|he|she|they|guy|girl|lady|gentleman|crowd|audience)\b/i;
const WORDS_ON_SCREEN = /\b(text|slide|title|caption|headline|chart|graph|diagram|screen ?share|screenshot|logo|reads|says)\b/i;
const HOLDING_SCREEN = /\b(black screen|blank screen|blank|loading|waiting room|starting soon|will begin|countdown|test pattern)\b/i;

/**
 * What is on screen during the clip, from its scene lines: a person in at
 * least half of them 1, in some 0.75, only words 0.5, a blank or holding
 * screen 0.15. Undefined when no line falls inside the clip.
 */
export function visionSignal(pick: PrescorePick, frames: readonly PrescoreFrame[]): number | undefined {
	const inside = frames.filter((f) => f.t >= pick.start_sec - 1 && f.t <= pick.end_sec + 1 && f.description.trim());
	if (inside.length === 0) return undefined;
	const people = inside.filter((f) => PERSON_ON_SCREEN.test(f.description)).length;
	const holding = inside.filter((f) => HOLDING_SCREEN.test(f.description) && !PERSON_ON_SCREEN.test(f.description)).length;
	if (holding >= Math.ceil(inside.length / 2)) return 0.15;
	if (people >= inside.length / 2) return 1;
	if (people > 0) return 0.75;
	return inside.some((f) => WORDS_ON_SCREEN.test(f.description)) ? 0.5 : 0.4;
}

/** The mean centrality of the sentence windows the clip covers, weighted by the time shared. Undefined when none overlap. */
export function centralitySignal(pick: PrescorePick, windows: readonly PrescoreCentrality[]): number | undefined {
	let weight = 0;
	let total = 0;
	for (const w of windows) {
		const shared = Math.min(pick.end_sec, w.t1) - Math.max(pick.start_sec, w.t0);
		if (!(shared > 0) || !Number.isFinite(w.centrality)) continue;
		weight += shared;
		total += shared * clamp01(w.centrality);
	}
	return weight > 0 ? total / weight : undefined;
}

/**
 * Raw cosine likenesses to the file's centroid, spread over 0-1 by rank, so
 * the signal says where a window stands in its own file (every talk's
 * likenesses bunch in a narrow band of their own).
 */
export function rankCentrality(
	rows: ReadonlyArray<{ t0: number; t1: number; likeness: number }>,
): PrescoreCentrality[] {
	const usable = rows.filter((r) => Number.isFinite(r.likeness) && r.t1 > r.t0);
	if (usable.length === 0) return [];
	const order = usable.map((_, i) => i).sort((a, b) => usable[a].likeness - usable[b].likeness);
	const rank = new Array<number>(usable.length).fill(0.5);
	order.forEach((idx, place) => {
		rank[idx] = usable.length === 1 ? 0.5 : place / (usable.length - 1);
	});
	return usable.map((r, i) => ({ t0: r.t0, t1: r.t1, centrality: rank[i] }));
}

export function prescoreSignals(
	pick: PrescorePick,
	all: readonly PrescorePick[],
	words: readonly SttWord[],
	context: PrescoreContext = {},
): PrescoreSignals {
	const signals: PrescoreSignals = {
		opening: openingSignal(pick.text),
		edges: edgeSignal(pick, words),
		agreement: agreementSignal(pick, all),
		length: lengthSignal(pick.end_sec - pick.start_sec),
		pace: paceSignal(pick),
	};
	const speaker = context.speakerTurns?.length ? speakerSignal(pick, context.speakerTurns) : undefined;
	const vision = context.frames?.length ? visionSignal(pick, context.frames) : undefined;
	const centrality = context.centrality?.length ? centralitySignal(pick, context.centrality) : undefined;
	if (speaker !== undefined) signals.speaker = speaker;
	if (vision !== undefined) signals.vision = vision;
	if (centrality !== undefined) signals.centrality = centrality;
	return signals;
}

/** The weighted pre-score, 0-1, over the signals present. */
export function prescoreFromSignals(signals: PrescoreSignals): number {
	let total = 0;
	let weight = 0;
	for (const key of Object.keys(PRESCORE_WEIGHTS) as Array<keyof PrescoreSignals>) {
		const value = signals[key];
		if (value === undefined) continue;
		total += PRESCORE_WEIGHTS[key] * value;
		weight += PRESCORE_WEIGHTS[key];
	}
	return weight > 0 ? clamp01(total / weight) : 0;
}

/**
 * Pre-scores for a run's unscored picks, in the same order. `all` is every
 * pick of the run (duplicates included), so agreement can be counted before
 * dedup removes them.
 */
export function prescorePicks<T extends PrescorePick>(
	picks: readonly T[],
	words: readonly SttWord[],
	context: PrescoreContext = {},
): number[] {
	return picks.map((pick) => prescoreFromSignals(prescoreSignals(pick, picks, words, context)));
}
