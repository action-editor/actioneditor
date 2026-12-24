/**
 * Card meaning vectors for an account's files on an install with no search
 * store (lib/source/store/records-hooks.ts cardMeaningPlace "browser").
 *
 * With a store, the tab makes the vectors and the server keeps and searches
 * them (./cards-meaning.ts). Without one there is nowhere on the server to
 * keep them, so they stay here: made from the file's cards as the server
 * lists them (GET /api/cards), kept in this browser's vectors store beside
 * the files on This computer (./local-sources.ts), and searched here with
 * the search's own vector. A search sends the server no vector; it is only
 * asked to name and place the cards a search found (POST /api/cards/search
 * with `hits`), and it leaves out a file the person can no longer reach.
 * The one time vectors leave this browser is the copy for the person's own
 * folder, below: this tab sends it straight to their storage, not to the site.
 *
 * Each block is filed under the owner name the server gives the account, so
 * two people who use one browser never search each other's cards. What is
 * here is this browser's alone. When the person has chosen a folder of
 * their own (Settings: where what they make or upload is saved), each
 * file's vectors are also saved there once made, and another computer of
 * theirs loads that copy and need not make them again
 * (lib/cards/vector-copies.ts). With no folder, another computer makes its own.
 */

import { accountMeaningKey, ACCOUNT_MEANING_PREFIX, type BrowserMeaningHit, type MeaningBlock, type MeaningText, meaningTexts, meaningTextsWaiting, pickMeaningHits, readAccountMeaningKey, scoreMeaning } from "@/lib/cards/meaning";
import type { Card } from "@/lib/cards/types";
import { blockOfVectorCopy, packVectorCopy, readVectorCopy } from "@/lib/cards/vector-copy";
import { floatsToBytes } from "@/lib/source/bundle/format";
import { type DirectUploadAddress, sendDirectUpload } from "@/lib/storage/direct-upload";
import { EMBED_CARDS_MODEL } from "@/lib/text-embed/cards-job";
import { blockOf, makeMeaningAt, onMeaningWritten } from "./local-card-meaning";
import { listKeyedCardMeaning, readLocalCardMeaning, writeLocalCardMeaning } from "./local-sources";

export interface AccountMeaningFile {
	provider: string;
	fileId: string;
	sourceId?: string;
}

/** The file's cards as the server has them, as the texts their vectors are made from. */
async function textsOf(file: AccountMeaningFile, signal?: AbortSignal): Promise<MeaningText[]> {
	const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId });
	if (file.sourceId) q.set("sourceId", file.sourceId);
	const res = await fetch(`/api/cards?${q}`, { credentials: "same-origin", signal });
	const body = (await res.json().catch(() => null)) as { cards?: unknown; error?: string } | null;
	if (!res.ok) throw new Error(body?.error || "Couldn't read the cards");
	const cards = (Array.isArray(body?.cards) ? body.cards : []).map((c) => {
		const card = c as Partial<Card>;
		return { ...card, signposts: Array.isArray(card.signposts) ? card.signposts : [] } as Card;
	});
	return meaningTexts({ provider: file.provider, fileId: file.fileId }, cards);
}

/** How many of an account file's cards have words, and how many lack a current vector in this browser. */
export async function accountMeaningState(owner: string, file: AccountMeaningFile, signal?: AbortSignal): Promise<{ on: boolean; cards: number; waiting: number }> {
	const texts = await textsOf(file, signal);
	// Nothing here yet: the copy another computer of theirs saved, when there is one.
	if (!(await readLocalCardMeaning(accountMeaningKey(owner, file)))) await loadAccountMeaningCopy(owner, file, signal);
	const block = blockOf(await readLocalCardMeaning(accountMeaningKey(owner, file)));
	return { on: true, cards: texts.length, waiting: meaningTextsWaiting(texts, block, EMBED_CARDS_MODEL).length };
}

// ── A copy in the person's own storage (lib/cards/vector-copies.ts) ─────────
// The vectors go from this tab to the person's storage and back. The site is
// asked only for the address to send to or read from, and told when a file is there.

async function copyCall(file: AccountMeaningFile, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
	const res = await fetch("/api/cards/vectors/copy", {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ provider: file.provider, fileId: file.fileId, ...(file.sourceId ? { sourceId: file.sourceId } : {}), ...body }),
		signal,
	});
	const answer = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	return res.ok ? answer : null;
}

interface CopyListing {
	/** The folder's label; null when the person chose none. */
	place: string | null;
	copies: Array<{ provider: string; fileId: string }>;
}
// Asked once a page for each owner; a save adds to it.
let listing: { owner: string; got: Promise<CopyListing> } | null = null;
function copyListing(owner: string): Promise<CopyListing> {
	if (listing?.owner !== owner) {
		listing = {
			owner,
			got: fetch("/api/cards/vectors/copy", { credentials: "same-origin" })
				.then(async (res) => {
					const body = (await res.json().catch(() => null)) as { place?: unknown; copies?: unknown } | null;
					const copies = (res.ok && Array.isArray(body?.copies) ? body.copies : []).flatMap((c) => {
						const r = (c ?? {}) as { provider?: unknown; fileId?: unknown };
						return typeof r.provider === "string" && typeof r.fileId === "string" ? [{ provider: r.provider, fileId: r.fileId }] : [];
					});
					return { place: res.ok && typeof body?.place === "string" && body.place ? body.place : null, copies };
				})
				.catch(() => ({ place: null, copies: [] })),
		};
	}
	return listing.got;
}

/**
 * Save a file's vectors, as this browser has them, to the folder the person
 * chose in their own storage. Null when they chose none, there is nothing
 * to save or the save failed: the vectors here are as they were. Never throws.
 */
export async function saveAccountMeaningCopy(owner: string, file: AccountMeaningFile, signal?: AbortSignal): Promise<{ place: string } | null> {
	try {
		const list = await copyListing(owner);
		if (!list.place) return null;
		const copy = packVectorCopy(file, blockOf(await readLocalCardMeaning(accountMeaningKey(owner, file))));
		if (!copy) return null;
		const offer = await copyCall(file, { action: "offer" }, signal);
		if (offer?.offered !== true || typeof offer.upload_url !== "string" || typeof offer.ticket !== "string") return null;
		// Straight to the person's storage: the site never has the file.
		const sent = await sendDirectUpload(offer as unknown as DirectUploadAddress, new Blob([JSON.stringify(copy)], { type: "application/json" }), { name: "search.json", signal });
		if (!sent.ok) return null;
		const body = await copyCall(file, { action: "confirm", ticket: offer.ticket, cards: copy.rows.length }, signal);
		if (body?.kept !== true) return null;
		if (!list.copies.some((c) => c.provider === file.provider && c.fileId === file.fileId)) list.copies.push({ provider: file.provider, fileId: file.fileId });
		return { place: typeof body.place === "string" && body.place ? body.place : list.place };
	} catch {
		return null;
	}
}

/**
 * Load a file's copy from the person's storage into this browser, when
 * there is one and nothing of the file is here. True when it was loaded.
 * Never throws; what is read is checked before it is kept (readVectorCopy).
 */
export async function loadAccountMeaningCopy(owner: string, file: AccountMeaningFile, signal?: AbortSignal): Promise<boolean> {
	try {
		const list = await copyListing(owner);
		if (!list.copies.some((c) => c.provider === file.provider && c.fileId === file.fileId)) return false;
		const key = accountMeaningKey(owner, file);
		if (await readLocalCardMeaning(key)) return false;
		const q = new URLSearchParams({ provider: file.provider, fileId: file.fileId });
		if (file.sourceId) q.set("sourceId", file.sourceId);
		const res = await fetch(`/api/cards/vectors/copy?${q}`, { credentials: "same-origin", signal });
		const body = (await res.json().catch(() => null)) as { read?: { url?: unknown } | null } | null;
		const from = res.ok && typeof body?.read?.url === "string" ? body.read.url : "";
		if (!from) return false;
		// Fetched from the person's storage by this tab (or, for a provider that gives a browser no address, streamed by the site).
		const got = await fetch(from, { signal });
		const copy = got.ok ? readVectorCopy(await got.json().catch(() => null)) : null;
		const block = copy && copy.model === EMBED_CARDS_MODEL && copy.provider === file.provider && copy.fileId === file.fileId ? blockOfVectorCopy(copy) : null;
		if (!block) return false;
		// Made here meanwhile: what this browser made stays.
		if (await readLocalCardMeaning(key)) return false;
		if (!(await writeLocalCardMeaning(key, { model: block.model, dim: block.dim, rows: block.rows, bytes: floatsToBytes(block.vectors) }))) return false;
		forget();
		return true;
	} catch {
		return false;
	}
}

/** The most copies a first search loads into a browser that lacks them. */
const LOAD_AT_ONCE = 100;
let loadedFor: string | null = null;
/**
 * Once a page: the copies this browser lacks are loaded, one after another,
 * while searches go on with what is here. Started by the first search, so a
 * second computer finds what the first one made without a press a file.
 */
function loadMissingCopies(owner: string): void {
	if (loadedFor === owner) return;
	loadedFor = owner;
	void (async () => {
		const list = await copyListing(owner);
		for (const file of list.copies.slice(0, LOAD_AT_ONCE)) await loadAccountMeaningCopy(owner, file);
	})().catch(() => {});
}

/** Make and keep, in this browser, the vectors an account file's cards lack. */
export async function makeAccountMeaning(
	owner: string,
	file: AccountMeaningFile,
	opts: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void; onModelProgress?: (fraction: number) => void } = {},
): Promise<{ stored: number; cards: number; waiting: number; stopped: boolean; copiedTo?: string }> {
	const out = await makeMeaningAt(accountMeaningKey(owner, file), await textsOf(file, opts.signal), opts);
	forget();
	// What was made is also saved to the person's own folder, when they chose one.
	const copy = out.stored > 0 ? await saveAccountMeaningCopy(owner, file, opts.signal) : null;
	return copy ? { ...out, copiedTo: copy.place } : out;
}

// What a search reads, kept until a block is written.
let all: { owner: string; blocks: Promise<Array<{ provider: string; fileId: string; block: MeaningBlock }>> } | null = null;
let listening = false;
function forget(): void {
	all = null;
}
function everyBlock(owner: string): Promise<Array<{ provider: string; fileId: string; block: MeaningBlock }>> {
	if (!listening) {
		listening = true;
		onMeaningWritten(forget);
	}
	if (all?.owner !== owner) {
		all = {
			owner,
			blocks: listKeyedCardMeaning(`${ACCOUNT_MEANING_PREFIX}${owner}:`).then((list) =>
				list.flatMap((r) => {
					const at = readAccountMeaningKey(r.fileId);
					const block = r.model === EMBED_CARDS_MODEL ? blockOf(r) : null;
					return at && at.owner === owner && block ? [{ provider: at.provider, fileId: at.fileId, block }] : [];
				}),
			),
		};
	}
	return all.blocks;
}

/** Whether this browser holds any vectors of this account's files. */
export async function accountMeaningAny(owner: string): Promise<boolean> {
	return (await everyBlock(owner).catch(() => [])).length > 0;
}

/** The cards of this account's files closest to a search's vector, best first, from the vectors this browser keeps. */
export async function searchAccountMeaningHere(owner: string, query: ArrayLike<number>, opts: { limit?: number; possible?: boolean } = {}): Promise<BrowserMeaningHit[]> {
	const scored: BrowserMeaningHit[] = [];
	loadMissingCopies(owner);
	for (const { provider, fileId, block } of await everyBlock(owner).catch(() => [])) {
		for (const hit of scoreMeaning(query, block)) scored.push({ provider, fileId, t0: hit.t0, t1: hit.t1, snippet: hit.snippet, score: hit.score });
	}
	// The mark is the server's to give when it places them (it picks again from the scores): only the hits go.
	return pickMeaningHits(scored, { limit: opts.limit ?? 24, possible: opts.possible }).map(({ possible: _possible, ...hit }) => hit);
}
