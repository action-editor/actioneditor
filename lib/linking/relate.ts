/**
 * linking/relate.ts: every way two cards are related, one link per reason.
 *
 * `relate(a, b)` looks only at the two cards given (and, for word rarity, at
 * numbers the caller hands in), so it gives the same answer on the server, in
 * the tab and on a box. Two cards can have many links: one for each signpost
 * they share, one for the words they share, one for how they look. A link
 * always says why, in a sentence a person can read, and carries the evidence
 * it was made from; a reason that cannot be put in a sentence is not a link.
 *
 * Links that need more than the pair are made elsewhere and are not repeated
 * here: what a model reads into two cards (clip-links/typed.ts) and how one
 * card follows another in the talk (cards/chunk.ts).
 *
 * No server imports.
 */

import { isUnnamedVoice, type LinkKind, SIGNPOSTS, type SignpostKind } from "./registry";
import { cosine } from "./similarity";
import { shareOfShorter } from "./spans";
import { LOOK_SUBJECT, signpostSubject, wordsSubject } from "./stored";
import { contentWords } from "./text";

/** A card as far as relating it goes. A clip idea or any stretch of a file fits the same shape. */
export interface RelatableCard {
	provider: string;
	fileId: string;
	/** Seconds on the file's clock. */
	t0: number;
	t1: number;
	text?: string;
	summary?: string;
	signposts?: ReadonlyArray<{ kind: SignpostKind; key: string; label: string }>;
	/** The card's meaning or look as a vector, when it has one. */
	embedding?: ArrayLike<number> | null;
}

/** One reason two cards are related. */
export interface Relation {
	kind: LinkKind;
	/** What the link is about; two links of one kind between the same cards differ here. */
	subject: string;
	/** 0..1. */
	strength: number;
	/** Why, for a person or a model to read. Never empty. */
	sentence: string;
	/** What the link was made from. */
	evidence: Record<string, unknown>;
	/** True when the cards are in the same file. */
	sameFile: boolean;
}

export interface RelateOptions {
	/**
	 * How rare a content word is among the cards being compared, higher for
	 * rarer (an inverse document frequency). Without it every word counts the
	 * same, which is right for two cards on their own.
	 */
	rarity?: (word: string) => number;
	/** Least shared-word score for a topic link. */
	topicFloor?: number;
	/** At or above this shared-word score the two make the same point. */
	samePointFloor?: number;
	/** Least cosine between the two vectors for a look link. */
	lookFloor?: number;
	/** Same-file cards sharing more than this of the shorter one are one moment, not two. */
	maxOverlap?: number;
}

/** lookFloor is for CLIP vectors: see LOOK_FLOOR in lib/clip/links/score.ts for the measurement. */
export const RELATE_DEFAULTS = { topicFloor: 0.2, samePointFloor: 0.62, lookFloor: 0.9, maxOverlap: 0.3 } as const;

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const quoted = (words: readonly string[]) => words.slice(0, 3).map((w) => `"${w}"`).join(", ");
const r3 = (n: number) => Math.round(n * 1000) / 1000;

function cardWords(card: RelatableCard): string[] {
	return [...new Set(contentWords([card.summary, card.text].filter(Boolean).join(". ")))];
}

/**
 * Every link between the two cards, strongest first; empty when they are the
 * same stretch, overlap too much to be two moments, or share nothing.
 */
export function relate(a: RelatableCard, b: RelatableCard, opts: RelateOptions = {}): Relation[] {
	const sameFile = a.provider === b.provider && a.fileId === b.fileId;
	if (sameFile && shareOfShorter(a, b) > (opts.maxOverlap ?? RELATE_DEFAULTS.maxOverlap)) return [];
	if (sameFile && a.t0 === b.t0 && a.t1 === b.t1) return [];
	const out: Relation[] = [];
	const add = (kind: LinkKind, subject: string, strength: number, sentence: string, evidence: Record<string, unknown>) => {
		if (!sentence.trim() || !subject) return;
		out.push({ kind, subject, strength: r3(clamp01(strength)), sentence, evidence, sameFile });
	};

	// One link per signpost both are filed under. A topic is a topic link; a person, product or logo is an entity link.
	const inB = new Map((b.signposts ?? []).map((s) => [`${s.kind}\u0000${s.key}`, s]));
	const seen = new Set<string>();
	for (const post of a.signposts ?? []) {
		const id = `${post.kind}\u0000${post.key}`;
		if (seen.has(id) || !inB.has(id)) continue;
		seen.add(id);
		if (!SIGNPOSTS[post.kind].relates || isUnnamedVoice(post)) continue;
		const topic = post.kind === "topic";
		add(
			topic ? "topic" : "entity",
			signpostSubject(post.kind, post.key),
			topic ? 0.6 : 0.55,
			topic ? `Both are about "${post.label}".` : `Both are filed under "${post.label}" (${post.kind}).`,
			{ signpost: { kind: post.kind, key: post.key, label: post.label } },
		);
	}

	// The words both use, rare ones counting most. A topic already linked by its signpost is not said twice.
	const wordsA = cardWords(a);
	const wordsB = new Set(cardWords(b));
	const shared = wordsA.filter((w) => wordsB.has(w));
	if (shared.length >= 2) {
		const weight = (w: string) => (opts.rarity ? opts.rarity(w) : 1) ** 2;
		const norm = (ws: Iterable<string>) => Math.sqrt([...ws].reduce((s, w) => s + weight(w), 0));
		const na = norm(wordsA);
		const nb = norm(wordsB);
		const score = na > 0 && nb > 0 ? shared.reduce((s, w) => s + weight(w), 0) / (na * nb) : 0;
		if (score >= (opts.topicFloor ?? RELATE_DEFAULTS.topicFloor)) {
			const top = [...shared].sort((x, y) => weight(y) - weight(x) || x.localeCompare(y));
			const same = score >= (opts.samePointFloor ?? RELATE_DEFAULTS.samePointFloor);
			const subject = wordsSubject(top);
			const covered = out.some((r) => r.kind === "topic" && top.slice(0, 3).every((w) => r.subject.includes(w)));
			if (same || !covered) {
				add(
					same ? "same_point" : "topic",
					subject,
					score,
					same ? `Says much the same: ${quoted(top)}.` : `Both about ${quoted(top)}.`,
					{ words: top.slice(0, 8), score: r3(score) },
				);
			}
		}
	}

	// How the two look or what they mean, as vectors.
	const lookFloor = opts.lookFloor ?? RELATE_DEFAULTS.lookFloor;
	const look = cosine(a.embedding, b.embedding);
	if (look >= lookFloor) {
		add("look", LOOK_SUBJECT, ((look - lookFloor) / (1 - lookFloor)) * 0.5 + 0.5, "The two stretches look alike.", { cosine: r3(look) });
	}

	return out.sort((x, y) => y.strength - x.strength || x.kind.localeCompare(y.kind) || x.subject.localeCompare(y.subject));
}

/** The links between two cards as one line: every reason, strongest first; "" when there is none. */
export function explainLink(a: RelatableCard, b: RelatableCard, opts: RelateOptions = {}): string {
	return relate(a, b, opts)
		.map((r) => r.sentence)
		.join(" ");
}

/**
 * Word rarity over a set of cards, for `RelateOptions.rarity`: a word every
 * card uses counts for little, a word two of them share counts for much.
 */
export function rarityOf(cards: readonly RelatableCard[]): (word: string) => number {
	const df = new Map<string, number>();
	for (const card of cards) for (const w of cardWords(card)) df.set(w, (df.get(w) ?? 0) + 1);
	return (word) => Math.log(1 + cards.length / (df.get(word) ?? 1));
}
