/**
 * lib/source/store/card-vectors.ts — which of a file's cards need a meaning
 * vector.
 *
 * A card's vector is made from its ready text and kept in the card
 * namespace beside the name of the model that made it and a hash of that
 * text. A card needs one when none is stored, another model made it, or its
 * words changed since. Nothing here makes or queues a vector: a person's own
 * machine does, from a button (./card-vectors-own.ts). The writer that
 * queued jobs for our boxes after every records write, and its sweep, were
 * removed on 2026-12-18 (owner: nothing automatic, own machines only).
 */

import { EMBED_CARDS_MAX_TEXT_CHARS, EMBED_CARDS_MODEL } from "@/lib/text-embed/cards-job";
import { clean } from "./records/input";
import type { CardRecord } from "./records/types";
import { hash64 } from "./store/query";
import { type CardVectorStamp, OWN_VECTOR_SUFFIX } from "./store/types";

/** The text a card's vector is made from: its ready text, as a job carries it. */
export function cardText(card: Pick<CardRecord, "ready">): string {
	return String(card.ready ?? "").slice(0, EMBED_CARDS_MAX_TEXT_CHARS);
}

/** The hash kept beside a card's vector (`text_hash`). */
export function cardTextHash(card: Pick<CardRecord, "ready">): string {
	return hash64(String(card.ready ?? ""));
}

/**
 * A spoken card's sentence alone, as its second vector is made from it, or
 * "" when the card gets no second vector: it is not speech, says nothing, or
 * its ready text is that sentence and no more. The line is the ready text's
 * own first line (records/cards.ts readyText).
 */
export function cardOwnText(card: Pick<CardRecord, "ready" | "card_kind" | "content">): string {
	if (card.card_kind !== "speech") return "";
	const said = clean(card.content, 900);
	if (!said) return "";
	const own = `Said: ${said}`;
	return own === String(card.ready ?? "").trim() ? "" : own;
}

/** One vector a card should have: its ready text's, or (part "own") its sentence's. `id` is the vector row's. */
export interface CardVectorNeed {
	card: CardRecord;
	part?: "own";
	id: string;
	text: string;
	textHash: string;
}

/** Every vector a card with words should have: one, or two for a spoken card with something around it. */
export function cardVectorParts(card: CardRecord): CardVectorNeed[] {
	const text = cardText(card);
	if (!text.trim()) return [];
	const parts: CardVectorNeed[] = [{ card, id: card.id, text, textHash: cardTextHash(card) }];
	const own = cardOwnText(card);
	if (own) parts.push({ card, part: "own", id: `${card.id}${OWN_VECTOR_SUFFIX}`, text: own, textHash: hash64(own) });
	return parts;
}

/** The vectors to make: none stored, another model's, or one made from other words. */
export function vectorsNeeded(cards: readonly CardRecord[], stamps: ReadonlyMap<string, CardVectorStamp>): CardVectorNeed[] {
	return cards.flatMap(cardVectorParts).filter((need) => {
		const stamp = stamps.get(need.id);
		return !stamp || stamp.model !== EMBED_CARDS_MODEL || stamp.textHash !== need.textHash;
	});
}

/** The cards that need a vector (either of a spoken card's two). A card with no words gets none. */
export function cardsNeedingVectors(cards: readonly CardRecord[], stamps: ReadonlyMap<string, CardVectorStamp>): CardRecord[] {
	const waiting = new Set(vectorsNeeded(cards, stamps).map((need) => need.card.id));
	return cards.filter((card) => waiting.has(card.id));
}
