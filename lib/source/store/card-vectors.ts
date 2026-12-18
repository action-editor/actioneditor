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
import type { CardRecord } from "./records/types";
import { hash64 } from "./store/query";
import type { CardVectorStamp } from "./store/types";

/** The text a card's vector is made from: its ready text, as a job carries it. */
export function cardText(card: Pick<CardRecord, "ready">): string {
	return String(card.ready ?? "").slice(0, EMBED_CARDS_MAX_TEXT_CHARS);
}

/** The hash kept beside a card's vector (`text_hash`). */
export function cardTextHash(card: Pick<CardRecord, "ready">): string {
	return hash64(String(card.ready ?? ""));
}

/** The cards that need a vector: none stored, another model's, or one made from other words. A card with no words gets none. */
export function cardsNeedingVectors(cards: readonly CardRecord[], stamps: ReadonlyMap<string, CardVectorStamp>): CardRecord[] {
	return cards.filter((card) => {
		if (!cardText(card).trim()) return false;
		const stamp = stamps.get(card.id);
		return !stamp || stamp.model !== EMBED_CARDS_MODEL || stamp.textHash !== cardTextHash(card);
	});
}
