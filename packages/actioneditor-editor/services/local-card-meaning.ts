/**
 * Card meaning vectors for the files on This computer
 * (lib/cards/meaning.ts; "Card
 * meaning vectors in the browser"). The same button as for a file in an
 * account, but nothing leaves the browser: the vectors are made here
 * (./browser-text-embed) and kept in the local sources database beside the
 * file's other vectors (./local-sources.ts), so they go where the file's
 * data goes: an Account Data export, a file's data zip, the desktop app.
 *
 * A search reads them with the search's own vector, made here too. It
 * never asks to download the model: with no model on this computer it
 * answers nothing, and the words still match.
 */

import { type MeaningBlock, type MeaningHit, type MeaningText, meaningKey, meaningTexts, meaningTextsWaiting, mergeMeaningBlock, pickMeaningHits, scoreMeaning } from "@/lib/cards/meaning";
import { bytesToFloats, floatsToBytes } from "@/lib/source/bundle/format";
import { EMBED_CARDS_MODEL } from "@/lib/text-embed/cards-job";
/** The provider of a file kept in this browser (./local-vision.ts LOCAL_PROVIDER; named here to keep that module out of this one). */
const LOCAL_PROVIDER = "Local";
import { type LocalCardMeaningRecord, listLocalCardMeaning, readLocalCardMeaning, readLocalSource, subscribeLocalSourceChanges, writeLocalCardMeaning } from "./local-sources";

/** Card texts embedded in one go; each batch is saved as it lands. */
const BATCH = 32;

export const blockOf = (r: LocalCardMeaningRecord | null): MeaningBlock | null => (r ? { model: r.model, dim: r.dim, rows: r.rows, vectors: bytesToFloats(r.bytes) } : null);

async function textsOf(fileId: string): Promise<MeaningText[] | null> {
	const row = await readLocalSource(fileId);
	if (!row) return null;
	const { readLocalCardsOf } = await import("./cards-work");
	const set = await readLocalCardsOf(row);
	return meaningTexts({ provider: LOCAL_PROVIDER, fileId }, set.cards);
}

/** How many of a local file's cards have words, and how many lack a current vector. */
export async function localMeaningState(fileId: string): Promise<{ on: boolean; cards: number; waiting: number }> {
	const texts = await textsOf(fileId);
	if (!texts) return { on: true, cards: 0, waiting: 0 };
	const block = blockOf(await readLocalCardMeaning(fileId));
	// Counted as cards: a spoken card's two vectors are one card, waiting while either is missing.
	const ids = (list: readonly MeaningText[]) => new Set(list.map((t) => t.id)).size;
	return { on: true, cards: ids(texts), waiting: ids(meaningTextsWaiting(texts, block, EMBED_CARDS_MODEL)) };
}

// What a search reads, kept until a file or its vectors change.
let all: Promise<Array<{ fileId: string; block: MeaningBlock }>> | null = null;
let listening = false;
/** Listeners of the vectors store other than this module's own cache (./account-card-meaning.ts). */
const alsoForget = new Set<() => void>();
export function onMeaningWritten(fn: () => void): void {
	alsoForget.add(fn);
}
function forget(): void {
	all = null;
	for (const fn of alsoForget) fn();
}
function everyBlock(): Promise<Array<{ fileId: string; block: MeaningBlock }>> {
	if (!listening) {
		listening = true;
		subscribeLocalSourceChanges(forget);
	}
	all ??= listLocalCardMeaning().then((list) => list.filter((r) => r.model === EMBED_CARDS_MODEL).flatMap((r) => {
		const block = blockOf(r);
		return block ? [{ fileId: r.fileId, block }] : [];
	}));
	return all;
}

/** Make and keep the vectors a local file's cards lack. A stop returns what was kept; a second run picks up there. */
export async function makeLocalMeaning(
	fileId: string,
	opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; onModelProgress?: (fraction: number) => void } = {},
): Promise<{ stored: number; cards: number; waiting: number; stopped: boolean }> {
	const texts = await textsOf(fileId);
	if (!texts) return { stored: 0, cards: 0, waiting: 0, stopped: false };
	return makeMeaningAt(fileId, texts, opts);
}

/**
 * The same work for any key of the vectors store: make the vectors `texts`
 * lack and keep them under `fileId` (a file on This computer, or an account
 * file's key from ./account-card-meaning.ts).
 */
export async function makeMeaningAt(
	fileId: string,
	texts: MeaningText[],
	opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; onModelProgress?: (fraction: number) => void } = {},
): Promise<{ stored: number; cards: number; waiting: number; stopped: boolean }> {
	const { signal } = opts;
	// The cards the stored vectors belong to: both of a card's vectors are one card on the screen.
	const madeCards = new Set<string>();
	let block = blockOf(await readLocalCardMeaning(fileId));
	const waiting = meaningTextsWaiting(texts, block, EMBED_CARDS_MODEL);
	const total = waiting.length;
	let stored = 0;
	opts.onProgress?.(0, total);
	for (let i = 0; i < waiting.length; i += BATCH) {
		if (signal?.aborted) return { stored, cards: madeCards.size, waiting: total - stored, stopped: true };
		const batch = waiting.slice(i, i + BATCH);
		const { embedTexts } = await import("./browser-text-embed/client");
		let made: Awaited<ReturnType<typeof embedTexts>>;
		try {
			made = await embedTexts(
				batch.map((t) => t.text),
				{ kind: "passage", signal, onModelProgress: opts.onModelProgress },
			);
		} catch (err) {
			if (signal?.aborted) return { stored, cards: madeCards.size, waiting: total - stored, stopped: true };
			throw err;
		}
		if (made.model !== EMBED_CARDS_MODEL) throw new Error("This page is out of date. Reload it and try again.");
		block = mergeMeaningBlock(texts, block, { model: made.model, dim: made.dim, ids: batch.map(meaningKey), vectors: made.vectors });
		if (!block || !(await writeLocalCardMeaning(fileId, { model: block.model, dim: block.dim, rows: block.rows, bytes: floatsToBytes(block.vectors) }))) {
			throw new Error("Couldn't save to this browser's storage");
		}
		forget();
		stored += batch.length;
		for (const t of batch) madeCards.add(t.id);
		opts.onProgress?.(stored, total);
	}
	// A card that is gone or changed since leaves no old vector behind, even when nothing new was made.
	if (!waiting.length && block && block.rows.length !== texts.length) {
		const kept = mergeMeaningBlock(texts, block, { model: block.model, dim: block.dim, ids: [], vectors: new Float32Array(0) });
		await writeLocalCardMeaning(fileId, kept ? { model: kept.model, dim: kept.dim, rows: kept.rows, bytes: floatsToBytes(kept.vectors) } : null);
		forget();
	}
	return { stored, cards: madeCards.size, waiting: 0, stopped: false };
}

/** A card on This computer found by what it means. */
export interface LocalMeaningHit extends MeaningHit {
	fileId: string;
}

/** Whether any file on this computer has card meaning vectors to search. */
export async function localMeaningAny(): Promise<boolean> {
	return (await everyBlock().catch(() => [])).length > 0;
}

/** The cards on This computer closest to a search's vector, best first. `fileIds` narrows it to those files. */
export async function searchLocalMeaning(
	query: ArrayLike<number>,
	opts: { limit?: number; fileIds?: readonly string[]; floor?: number; within?: number; possible?: boolean } = {},
): Promise<Array<LocalMeaningHit & { possible?: true }>> {
	const blocks = await everyBlock().catch(() => []);
	const only = opts.fileIds ? new Set(opts.fileIds) : null;
	const scored: LocalMeaningHit[] = [];
	for (const { fileId, block } of blocks) {
		if (only && !only.has(fileId)) continue;
		for (const hit of scoreMeaning(query, block)) scored.push({ ...hit, fileId });
	}
	return pickMeaningHits(scored, opts);
}

/**
 * The cards on This computer that mean what `words` mean, or none: when no
 * file has vectors, when the model is not on this computer (it is never
 * asked for here), or when it cannot run. Never throws.
 */
export async function searchLocalMeaningByWords(
	words: string,
	opts: { limit?: number; fileIds?: readonly string[]; signal?: AbortSignal; possible?: boolean } = {},
): Promise<{ hits: Array<LocalMeaningHit & { possible?: true }>; used: boolean }> {
	try {
		if (!words.trim() || !(await localMeaningAny())) return { hits: [], used: false };
		const { embedMeaningQueryQuietly } = await import("./browser-text-embed/cards");
		const got = await embedMeaningQueryQuietly(words, { signal: opts.signal });
		if (!got.ok || opts.signal?.aborted) return { hits: [], used: false };
		return { hits: await searchLocalMeaning(got.vector, opts), used: true };
	} catch {
		return { hits: [], used: false };
	}
}
