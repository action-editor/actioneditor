/**
 * What each link the app makes is about (its subject) and what it was made
 * from (its evidence), for clip_links.subject and .evidence. The vocabulary
 * is lib/linking/stored.ts; the links worked out from words and looks take
 * theirs from relate() (lib/linking/relate.ts), so a kept link names the
 * same subject the clip_links tool's op why finds for it.
 *
 * Pure: no server imports.
 */

import { signpostKey } from "@/lib/cards/types";
import { type LinkKind, SIGNPOST_KINDS, type SignpostKind } from "@/lib/linking/registry";
import { type RelatableCard, rarityOf, relate } from "@/lib/linking/relate";
import { LOOK_SUBJECT, MODEL_EVIDENCE, NO_SUBJECT, signpostSubject, speakerSubject, VOICE_SUBJECT } from "@/lib/linking/stored";
import { namedSpeaker } from "./score";
import type { ClipLink, LinkNoteInfo } from "./types";
import { noteKey } from "./types";

export interface LinkFacts {
	subject: string;
	evidence: Record<string, unknown> | null;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const lower = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** A note as relate() reads it: its title is its summary, read before its text as looseLinks reads the two. */
export function relatableNote(n: LinkNoteInfo): RelatableCard {
	return {
		provider: n.provider,
		fileId: n.fileId,
		t0: n.t0,
		t1: n.t1,
		...(n.title ? { summary: n.title } : {}),
		...(n.text ? { text: n.text } : {}),
		...(n.embedding ? { embedding: n.embedding } : {}),
	};
}

/**
 * A tag as a subject: the signpost a card seen with it is filed under
 * ("logo:acme") when its kind is a signpost kind, else "tag:" and the label
 * as written, case aside.
 */
export function tagSubject(label: string, kind?: string): string {
	if (kind && (SIGNPOST_KINDS as readonly string[]).includes(kind)) return signpostSubject(kind, signpostKey(kind as SignpostKind, label));
	return signpostSubject("tag", lower(label));
}

/** The people, logos and products both notes were tagged with, as looseLinks matched them: in a's order, case aside. */
function sharedTags(a: LinkNoteInfo, b: LinkNoteInfo): Array<{ label: string; kind?: string }> {
	const inB = new Set((b.entities ?? []).map(lower));
	const out: Array<{ label: string; kind?: string }> = [];
	const seen = new Set<string>();
	for (const label of a.entities ?? []) {
		const key = lower(label);
		if (!inB.has(key) || seen.has(key)) continue;
		seen.add(key);
		const kind = a.entityKinds?.[key] ?? b.entityKinds?.[key];
		out.push(kind ? { label, kind } : { label });
	}
	return out;
}

/** Facts for an entity link made from tags both stretches carry. Several tags shared make one link, so its subject names them all. */
export function tagFacts(tags: ReadonlyArray<{ label: string; kind?: string }>, more: Record<string, unknown> = {}): LinkFacts {
	if (tags.length === 0) return { subject: NO_SUBJECT, evidence: null };
	const subject = [...new Set(tags.map((t) => tagSubject(t.label, t.kind)))].sort().join(" + ");
	return { subject, evidence: { tags: tags.map((t) => (t.kind ? { kind: t.kind, label: t.label } : { label: t.label })), ...more } };
}

/** Facts for a look link found by searching another file's windows: the window and how alike it is. */
export function windowLookFacts(hit: { score: number; t0: number; t1: number }): LinkFacts {
	return { subject: LOOK_SUBJECT, evidence: { cosine: r3(hit.score), window: [r3(hit.t0), r3(hit.t1)] } };
}

/** Facts for a speaker link made by matching two voices' faces: which voice in each file, and how alike. */
export function voiceFacts(own: number, other: number, match: number): LinkFacts {
	return { subject: VOICE_SUBJECT, evidence: { voices: [own, other], match: r3(match) } };
}

/** Facts for a link a model typed (question and answer, claim and proof…): the only one of its kind between the two. */
export function typedFacts(): LinkFacts {
	return { subject: NO_SUBJECT, evidence: { ...MODEL_EVIDENCE } };
}

/** Facts for a link of the talk's order between two speech cards: who spoke each, and the pause between. */
export function sequenceFacts(a: { t1: number; speaker?: number | null }, b: { t0: number; speaker?: number | null }): LinkFacts {
	const speakers = a.speaker != null && b.speaker != null ? { speakers: [a.speaker, b.speaker] } : {};
	return { subject: NO_SUBJECT, evidence: { ...speakers, gap: r3(Math.max(0, b.t0 - a.t1)) } };
}

/** The relation of this kind relate() finds between the two, as facts; null when it finds none. */
function relatedFacts(kind: LinkKind, a: LinkNoteInfo, b: LinkNoteInfo, rarity?: (word: string) => number): LinkFacts | null {
	const found = relate(relatableNote(a), relatableNote(b), rarity ? { rarity } : {}).find((r) => r.kind === kind);
	return found ? { subject: found.subject, evidence: found.evidence } : null;
}

/**
 * Facts for one link looseLinks made between `a` and `b`. Shared words and a
 * look come from relate(), with word rarity over the set looseLinks weighed,
 * so the words named are the ones that scored; shared tags and a named
 * speaker from what looseLinks matched on.
 */
export function looseFacts(link: Pick<ClipLink, "kind">, a: LinkNoteInfo, b: LinkNoteInfo, rarity?: (word: string) => number): LinkFacts {
	switch (link.kind) {
		case "topic":
		case "same_point":
		case "look":
			return relatedFacts(link.kind, a, b, rarity) ?? { subject: link.kind === "look" ? LOOK_SUBJECT : NO_SUBJECT, evidence: null };
		case "entity":
			return tagFacts(sharedTags(a, b));
		case "speaker": {
			const name = namedSpeaker(a.speaker) ?? namedSpeaker(b.speaker);
			return name ? { subject: speakerSubject(name), evidence: { speaker: name } } : { subject: NO_SUBJECT, evidence: null };
		}
		default:
			return { subject: NO_SUBJECT, evidence: null };
	}
}

/**
 * Give the links looseLinks made among `set` (the notes and the others it
 * was given, in that order) their subject and evidence, in place. Which
 * links there are, their strengths and their sentences do not change.
 */
export function addLooseFacts(links: readonly ClipLink[], set: readonly LinkNoteInfo[]): void {
	if (links.length === 0) return;
	const byKey = new Map<string, LinkNoteInfo>();
	for (const n of set) if (!byKey.has(noteKey(n))) byKey.set(noteKey(n), n);
	// looseLinks weighs a word by how many of the set use it; relate() is given the same weights.
	const rarity = rarityOf(set.map(relatableNote));
	for (const link of links) {
		const a = byKey.get(noteKey(link.a));
		const b = byKey.get(noteKey(link.b));
		if (!a || !b) continue;
		const facts = looseFacts(link, a, b, rarity);
		link.subject = facts.subject;
		link.evidence = facts.evidence;
	}
}
