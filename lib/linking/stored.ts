/**
 * linking/stored.ts: a link as the app keeps it, and every link between two
 * moments as one answer.
 *
 * A link is two ends, a kind, a subject, a strength, a sentence, evidence
 * and an origin. The
 * subject says what the link is about, so two links of one kind between the
 * same two moments differ there: two products both show, or the words they
 * share beside a topic they are both filed under. The sentence says why, for
 * a person or a model to read; a link without one is not kept. The evidence
 * is what the link was made from.
 *
 * No server imports.
 */

import { LINKS, type LinkKind } from "./registry";
import type { Relation } from "./relate";

/**
 * The subject of a link that is the only one of its kind between two
 * moments (a model's reading, a reply in the talk, a pin), and of every link
 * kept before links had subjects (clip_links.subject defaults to it).
 */
export const NO_SUBJECT = "";

/** Two moments filed under one signpost: its kind and key ("topic:pricing", "logo:acme"). */
export function signpostSubject(kind: string, key: string): string {
	return `${kind}:${key}`;
}

/** The words two moments share: the three that count most, in that order. */
export function wordsSubject(words: readonly string[]): string {
	return `words:${words.slice(0, 3).join(" ")}`;
}

/** The two look alike. */
export const LOOK_SUBJECT = "look";

/** The same voice talks in both, matched by the face whose mouth moves while it talks. */
export const VOICE_SUBJECT = "voice";

/** The same named person talks in both. */
export function speakerSubject(name: string): string {
	return `speaker:${name.toLowerCase().replace(/\s+/g, " ").trim()}`;
}

/** What a model's reading of the two moments rests on. */
export const MODEL_EVIDENCE: Readonly<Record<string, unknown>> = Object.freeze({ model: true });

/** True when a link says why. A link with no sentence is never kept. */
export function hasSentence(why: unknown): why is string {
	return typeof why === "string" && why.trim().length > 0;
}

/** What the app says of a link of this kind, for one kept before every link had to say why. */
export function kindSentence(kind: LinkKind): string {
	const spec = LINKS[kind];
	return spec.ofBoth ?? `${spec.label}.`;
}

/** Who says a link holds. */
export type ReasonOrigin = "live" | "built" | "pinned" | "hidden";

/** One reason two moments are linked, as the clip_links tool's op why answers it. */
export interface LinkReason {
	kind: LinkKind;
	/** What the link is about (NO_SUBJECT: the only one of its kind). */
	subject: string;
	/** Why, in a sentence. Never empty. */
	sentence: string;
	/** What it was made from; null when it was kept before links said. */
	evidence: Record<string, unknown> | null;
	/** 0..1. */
	strength: number;
	/** live: worked out now from the two (relate); built: kept by a build; pinned or hidden: a person's say. */
	origin: ReasonOrigin;
	/** A kind that leads (a question to its answer): which of the two asked about comes first in it. */
	leads?: "from" | "to";
	/** A kept link: between clip ideas or between cards. */
	basis?: "idea" | "card";
}

/** A relation relate() found, as a reason. */
export function liveReason(r: Relation): LinkReason {
	return { kind: r.kind, subject: r.subject, sentence: r.sentence, evidence: r.evidence, strength: r.strength, origin: "live" };
}

const WORD_KINDS: ReadonlySet<LinkKind> = new Set<LinkKind>(["topic", "same_point"]);

/**
 * A link made from the words two moments share. Which words are named
 * depends on the set their rarity was taken over (a build weighs a library,
 * the op weighs two files), and so does whether the score reached
 * same_point, so every such link is one reason. A build's word link kept
 * before links had subjects is one too; a model's reading (evidence
 * `model`), a pin and a hide are not.
 */
function isWords(r: LinkReason): boolean {
	if (!WORD_KINDS.has(r.kind)) return false;
	if (r.subject.startsWith("words:")) return true;
	return r.subject === NO_SUBJECT && r.origin === "built" && r.evidence?.model !== true;
}

/** Both give the same reason. */
function sameReason(x: LinkReason, y: LinkReason): boolean {
	return (isWords(x) && isWords(y)) || (x.kind === y.kind && x.subject === y.subject && x.leads === y.leads);
}

const SAY: Record<ReasonOrigin, number> = { hidden: 0, pinned: 1, built: 2, live: 3 };

/**
 * Every link between two moments, one per reason: the kept ones and what
 * relate() finds now. What is kept wins over what is worked out now for the
 * same reason (it is what the app shows and ranks by), and a word link kept
 * before links had subjects takes the subject and evidence worked out now.
 * A pin or a hide is a person's say, its own reason beside the rest; of two
 * kept links that give one reason, the stronger. A person's say first, then
 * strongest first. `kind` narrows them to one kind; a hide is always given.
 */
export function linkReasons(kept: readonly LinkReason[], live: readonly LinkReason[], opts: { kind?: LinkKind } = {}): LinkReason[] {
	const wanted = (r: LinkReason) => !opts.kind || r.kind === opts.kind || r.origin === "hidden";
	const out: LinkReason[] = [];
	for (const r of [...kept].sort((x, y) => SAY[x.origin] - SAY[y.origin] || y.strength - x.strength)) {
		if (!wanted(r) || out.some((o) => o.origin === r.origin && (r.origin === "hidden" || sameReason(o, r)))) continue;
		const now = isWords(r) && r.subject === NO_SUBJECT ? live.find(isWords) : undefined;
		out.push(now ? { ...r, subject: now.subject, evidence: r.evidence ?? now.evidence } : r);
	}
	for (const r of live) {
		if (!wanted(r) || out.some((o) => o.origin !== "hidden" && o.origin !== "pinned" && sameReason(o, r))) continue;
		out.push(r);
	}
	return out.sort(
		(x, y) =>
			Number(SAY[x.origin] > SAY.pinned) - Number(SAY[y.origin] > SAY.pinned) ||
			y.strength - x.strength ||
			x.kind.localeCompare(y.kind) ||
			x.subject.localeCompare(y.subject),
	);
}

/** The reasons as one line, a person's say and the strongest first; "" when there is none. */
export function reasonsSentence(reasons: readonly LinkReason[]): string {
	return reasons.map((r) => r.sentence).join(" ");
}
