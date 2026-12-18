/**
 * What both stores write: records and card meaning vectors as the rows the
 * store holds, each with its content digest, checked against the shape
 * rules and the store's limits before anything is sent. Pure.
 */

import { cardMeaningRow, toStoreRow } from "../records/namespaces";
import type { SourceRecord } from "../records/types";
import { assertRecords } from "../records/validate";
import { withDigest } from "./query";
import { CARD_MEANING_DIM, type CardVectorIn, StoreWriteError } from "./types";

export type StoreRow = Record<string, unknown> & { id: string; digest: string };

/** Records as text rows, refusing the whole write when one record is refused (records/validate.ts). */
export function recordRows(records: readonly SourceRecord[]): StoreRow[] {
	try {
		assertRecords(records);
	} catch (e) {
		throw new StoreWriteError(e instanceof Error ? e.message : String(e));
	}
	return records.map((r) => withDigest(toStoreRow(r)));
}

/** A card text's hash as `text_hash` keeps it: 16 hex (query.ts hash64). */
const TEXT_HASH_RE = /^[0-9a-f]{16}$/;

/**
 * Card meaning vectors as rows of the card namespace: CARD_MEANING_DIM
 * finite numbers each, each card once, with the hash of the text each was
 * made from (`text_hash`) when the caller gives it.
 */
export function vectorRows(rows: readonly CardVectorIn[], model: string): StoreRow[] {
	if (!String(model ?? "").trim()) throw new StoreWriteError("card meaning vectors name the model that made them");
	const seen = new Set<string>();
	return rows.map(({ card, vector, textHash }) => {
		if (vector.length !== CARD_MEANING_DIM) throw new StoreWriteError(`card ${card.id}: a meaning vector has ${CARD_MEANING_DIM} numbers, not ${vector.length}`);
		if (seen.has(card.id)) throw new StoreWriteError(`card ${card.id} is named twice in one write`);
		if (textHash !== undefined && !TEXT_HASH_RE.test(textHash)) throw new StoreWriteError(`card ${card.id}: a text hash is 16 hex, not ${String(textHash).slice(0, 40)}`);
		seen.add(card.id);
		try {
			const row = cardMeaningRow(card, vector, model);
			return withDigest(textHash === undefined ? row : { ...row, text_hash: textHash });
		} catch (e) {
			throw new StoreWriteError(`card ${card.id}: ${e instanceof Error ? e.message : String(e)}`);
		}
	});
}

/** A query vector of the card namespace's dimension, or a RangeError. */
export function assertQueryVector(vector: readonly number[]): void {
	if (vector.length !== CARD_MEANING_DIM || !vector.every(Number.isFinite)) {
		throw new RangeError(`a card meaning query is ${CARD_MEANING_DIM} finite numbers, not ${vector.length}`);
	}
}
