/**
 * lib/source/store/card-vectors-own.ts — card meaning vectors made on a
 * person's own machine, from a button.
 *
 * Two steps, the shape of the cut check (lib/cards/store.ts fileSeams and
 * applyFileSeamAnswers): the tab asks which of a file's cards need a vector
 * and is given their texts; it makes the vectors
 * (packages/actioneditor-editor/services/browser-text-embed) and sends them
 * back. The server makes none. A vector is stored only when it is whole
 * (CARD_MEANING_DIM finite numbers, unit length), named by this model, and
 * for a card the store still holds with the same text, so a card that
 * changed while the tab worked waits for a vector of its own words.
 *
 * Nothing here runs by itself: no mark, no wait, no job. A file whose cards
 * are not in the store yet has nothing to embed, and says so. Behind
 * SOURCE_CARD_VECTORS, as the search that reads the vectors is. Server only.
 */

import { storeAccountForProcess, storeAccountKey, withStoreAccountKey } from "./account";
import { fanOut } from "./fan-out";
import { holdersOf } from "./holders";
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { addressKey, canonicalOfMany } from "@/lib/source/identity";
import { EMBED_CARDS_MODEL } from "@/lib/text-embed/cards-job";
import { cardsNeedingVectors, cardText, cardVectorParts, vectorsNeeded } from "./card-vectors";
import type { CardRecord } from "./records/types";
import { turbopufferStore } from "./store/tpuf";
import { CARD_MEANING_DIM, type CardVectorIn, type SourceStore } from "./store/types";
import type { StoreFetch } from "./turbopuffer";

type Db = Pick<SupabaseClient, "from" | "rpc">;
type Address = { provider: string; fileId: string };

/** Card texts handed out in one answer: a tab asks again for the rest, so a long file is never one large reply. */
export const OWN_VECTORS_PER_ASK = 64;
/** Vectors taken in one save. */
export const OWN_VECTORS_PER_SAVE = 128;
/** How far from 1 a vector's length may be (./card-vectors.ts allows a job's result the same). */
const UNIT_TOLERANCE = 0.05;

export interface OwnVectorOptions {
	env?: Record<string, string | undefined>;
	fetch?: StoreFetch;
	store?: SourceStore;
	/** Writes the file's text records for its holders (a test's stand-in for ./write.ts writeFileRecords). */
	writeRecords?: (db: Db, at: Address) => Promise<unknown>;
}

export interface CardsToEmbed {
	/** The name every vector must carry. */
	model: string;
	/** The next cards to embed, at most OWN_VECTORS_PER_ASK. */
	texts: Array<{ id: string; text: string; textHash: string }>;
	/** Cards of the file with words, and how many still lack a current vector (the ones in `texts` included). */
	cards: number;
	waiting: number;
	/** Why there is nothing to embed when the file has no cards in the store. */
	why?: string;
}

async function fileCards(db: Db, at: Address, opts: OwnVectorOptions): Promise<{ canonicalId: string; cards: CardRecord[]; store: SourceStore } | { why: string }> {
	const ref = (await canonicalOfMany(db as Parameters<typeof canonicalOfMany>[0], [at], { create: false })).get(addressKey(at));
	if (!ref) return { why: "This file is not in the search store yet." };
	const store = opts.store ?? turbopufferStore({ env: opts.env, fetch: opts.fetch });
	const held = await store.fileRecords(ref.canonicalId, { internal: true, kinds: ["card"] });
	if (!held.complete) throw new Error(`the file's cards could not be read (${held.why ?? "the store did not answer"})`);
	return { canonicalId: ref.canonicalId, cards: held.items.filter((r): r is CardRecord => r.kind === "card"), store };
}

/** The cards of a file that need a vector of this model, with the text each is made from. */
export async function ownCardsToEmbed(db: Db, at: Address, opts: OwnVectorOptions = {}): Promise<CardsToEmbed> {
	const file = await fileCards(db, at, opts);
	if ("why" in file) return { model: EMBED_CARDS_MODEL, texts: [], cards: 0, waiting: 0, why: file.why };
	const withWords = file.cards.filter((c) => cardText(c).trim());
	const stamps = await file.store.cardVectorStamps(file.canonicalId);
	// A spoken card with something around it is two texts: its ready text, and its sentence alone.
	const need = vectorsNeeded(file.cards, stamps);
	return {
		model: EMBED_CARDS_MODEL,
		texts: need.slice(0, OWN_VECTORS_PER_ASK).map((n) => ({ id: n.id, text: n.text, textHash: n.textHash })),
		cards: withWords.length,
		waiting: cardsNeedingVectors(file.cards, stamps).length,
		...(withWords.length ? {} : { why: "This file has no cards in the search store yet." }),
	};
}

/**
 * How many cards with words another account keeps for a file: what a press
 * of the button copies into the namespaces of a person who has none of them
 * (`joinFileCards`), with nothing made again. 0 when nobody else holds the
 * file, or when the other copy cannot be read.
 */
export async function cardsToCopy(db: Db, at: Address, userId: string, opts: OwnVectorOptions = {}): Promise<number> {
	// A script or a test working for one account throughout has nobody to copy from (./fan-out.ts).
	if (storeAccountForProcess()) return 0;
	const ref = (await canonicalOfMany(db as Parameters<typeof canonicalOfMany>[0], [at], { create: false })).get(addressKey(at));
	if (!ref) return 0;
	const keys = await holdersOf(db, ref.canonicalId);
	const mine = storeAccountKey(userId);
	const other = keys.find((k) => k !== mine);
	if (!other) return 0;
	const store = opts.store ?? turbopufferStore({ env: opts.env, fetch: opts.fetch });
	const held = await withStoreAccountKey(other, () => store.fileRecords(ref.canonicalId, { internal: true, kinds: ["card"] })).catch(() => null);
	if (!held?.complete) return 0;
	return held.items.filter((r): r is CardRecord => r.kind === "card").filter((c) => cardText(c).trim()).length;
}

/**
 * The button pressed on a file someone else already made searchable: the
 * person starts holding it, with a copy of what the other holder keeps
 * (./holder-copy.ts joinHolders: the vectors, then the text records from
 * the file's rows). Answers what is still to embed afterwards: nothing,
 * when every card came with its vector.
 *
 * A person who held the file already and has none of its cards (their text
 * records were never written) is given them from the file's rows here.
 * Throws when the cards are still not there, so the press can be tried again
 * and never reports cards it did not bring.
 */
export async function joinFileCards(db: Db, at: Address, opts: OwnVectorOptions = {}): Promise<CardsToEmbed> {
	const { joinHolders } = await import("./holder-copy");
	await joinHolders(db, at, { env: opts.env, fetch: opts.fetch });
	let out = await ownCardsToEmbed(db, at, opts);
	if (out.cards === 0) {
		if (opts.writeRecords) await opts.writeRecords(db, at);
		else {
			const { sourceStoreWriteOn } = await import("./turbopuffer");
			if (sourceStoreWriteOn(opts.env)) await (await import("./write")).writeFileRecords(db as Parameters<typeof import("./write").writeFileRecords>[0], at, { env: opts.env, fetch: opts.fetch });
		}
		out = await ownCardsToEmbed(db, at, opts);
	}
	if (out.cards === 0) throw new Error("The cards could not be copied yet. Try again in a minute.");
	return out;
}

/** One vector as a tab sends it: 768 float32 numbers, little-endian, in base64, or the numbers themselves. */
export function readOwnVector(raw: unknown): Float32Array | null {
	let values: Float32Array | null = null;
	if (typeof raw === "string") {
		if (raw.length > CARD_MEANING_DIM * 8) return null;
		const bytes = Buffer.from(raw, "base64");
		if (bytes.byteLength !== CARD_MEANING_DIM * 4) return null;
		values = new Float32Array(CARD_MEANING_DIM);
		for (let i = 0; i < CARD_MEANING_DIM; i++) values[i] = bytes.readFloatLE(i * 4);
	} else if (Array.isArray(raw) && raw.length === CARD_MEANING_DIM) {
		values = Float32Array.from(raw as number[], Number);
	}
	if (!values) return null;
	let sum = 0;
	for (const x of values) {
		if (!Number.isFinite(x)) return null;
		sum += x * x;
	}
	return Math.abs(Math.sqrt(sum) - 1) > UNIT_TOLERANCE ? null : values;
}

export interface OwnVectorsSaved {
	stored: number;
	/** Sent but not kept: not whole, or for a card that is gone or whose words changed. */
	refused: number;
	/** Cards of the file still without a current vector after this save. */
	waiting: number;
}

/** Keep the vectors a tab made for a file's cards. Throws on another model's name; a bad vector is counted, never stored. */
export async function saveOwnCardVectors(
	db: Db,
	at: Address,
	sent: { model?: unknown; vectors?: unknown },
	opts: OwnVectorOptions = {},
): Promise<OwnVectorsSaved> {
	if (sent.model !== EMBED_CARDS_MODEL) throw new RangeError(`these vectors are named ${String(sent.model)}; this site keeps ${EMBED_CARDS_MODEL}. Reload the page and try again.`);
	const list = (Array.isArray(sent.vectors) ? sent.vectors : []).slice(0, OWN_VECTORS_PER_SAVE) as Array<Record<string, unknown>>;
	const file = await fileCards(db, at, opts);
	if ("why" in file) return { stored: 0, refused: list.length, waiting: 0 };
	const byId = new Map(file.cards.flatMap(cardVectorParts).map((part) => [part.id, part]));
	const rows: CardVectorIn[] = [];
	const seen = new Set<string>();
	for (const item of list) {
		const id = typeof item?.id === "string" ? item.id : "";
		const part = byId.get(id);
		const vector = readOwnVector(item?.vector);
		// The hash is of the text the tab was given: a card whose words changed since keeps waiting.
		if (!part || !vector || seen.has(id) || item?.textHash !== part.textHash) continue;
		seen.add(id);
		rows.push({ card: part.card, ...(part.part ? { part: part.part } : {}), vector: Array.from(vector), textHash: part.textHash });
	}
	// To every account that holds the file: the person who pressed the button holds it from now on (./fan-out.ts).
	if (rows.length) await fanOut(at, async () => void (await file.store.putCardVectors(rows, EMBED_CARDS_MODEL)));
	const waiting = cardsNeedingVectors(file.cards, await file.store.cardVectorStamps(file.canonicalId)).length;
	return { stored: rows.length, refused: list.length - rows.length, waiting };
}

/**
 * The name a browser files an account's vectors under: the same for every
 * browser of one account, different for each account, and not the account's
 * id, so two people who share a browser never search each other's cards.
 */
export function cardMeaningOwner(userId: string): string {
	return createHash("sha256").update(`ae:card-meaning-owner:${userId}`).digest("hex").slice(0, 24);
}
