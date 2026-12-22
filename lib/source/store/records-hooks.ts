/**
 * lib/source/store/records-hooks.ts — the one call each writer makes so a
 * file's records in the source store follow its rows (./write.ts; plan
 * Track D, "Dual write: what is built").
 *
 * With SOURCE_STORE_WRITE off (the default) every call returns at once: no
 * database call, no store call, and ./write.ts is never loaded. Light on
 * purpose, since writers a client chunk can reach import it: the writer
 * itself is a lazy chunk.
 *
 * A pass's hook marks its files due before it returns and writes their
 * records once the reply has gone (`after`, src/web/http.ts), so it adds one small
 * upsert to the save it follows and never fails it.
 *
 * Card meaning vectors (./card-vectors.ts) have a flag of their own,
 * SOURCE_CARD_VECTORS (off by default), on top of SOURCE_STORE_WRITE: with
 * either off, a card job's end returns at once and the module is never
 * loaded.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { sourceStoreWriteOn } from "./turbopuffer";

type Db = Pick<SupabaseClient, "from" | "rpc">;
type Env = Record<string, string | undefined>;
export type RecordsFile = { provider: string; fileId: string };

const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

/** SOURCE_CARD_VECTORS=1 (or true) while the records are written to the store: the button that makes card meaning vectors is offered, and a card search reads them. */
export function sourceCardVectorsOn(env: Env = process.env): boolean {
	const raw = String(env.SOURCE_CARD_VECTORS ?? "")
		.trim()
		.toLowerCase();
	return (raw === "1" || raw === "true") && sourceStoreWriteOn(env);
}

/**
 * Where a file's card meaning vectors are kept on this install. `store`: the
 * search store (a turbopuffer key is set). `browser`: there is no store, so
 * the person's own browser keeps them beside its other vectors and searches
 * them there (packages/actioneditor-editor/services/account-card-meaning.ts);
 * this server holds none and only names and places what a browser found.
 * `off`: SOURCE_CARD_VECTORS is off, and the button is not offered.
 */
export type CardMeaningPlace = "store" | "browser" | "off";
export function cardMeaningPlace(env: Env = process.env): CardMeaningPlace {
	const raw = String(env.SOURCE_CARD_VECTORS ?? "")
		.trim()
		.toLowerCase();
	if (raw !== "1" && raw !== "true") return "off";
	return sourceStoreWriteOn(env) ? "store" : "browser";
}

/**
 * A pass saved these files' rows (an index, captions, voices, names, cards,
 * links, a transcript, ideas): their records are written again from all of
 * their rows once the reply has gone. Never throws.
 */
export async function recordsAfterPass(db: Db, files: readonly RecordsFile[], pass: string): Promise<void> {
	if (!files.length || !sourceStoreWriteOn()) return;
	try {
		const { afterPass } = await import("./write");
		await afterPass(db, files, pass);
	} catch (e) {
		console.warn(`[source-store] ${pass}: the records of ${files.length} file(s) were not queued: ${why(e)}`);
	}
}

/**
 * A file id deleted where it lives, before its rows go (./forget.ts): each
 * of its addresses (under `providers`, or every one with records) stops
 * naming its file, and the file's records go where it was the last. Throws
 * when the store or the database refuses, so the caller keeps the rows for
 * a later run.
 */
export async function recordsBeforeForget(db: Db, file: { fileId: string; providers?: readonly string[] }): Promise<void> {
	if (!file.fileId || !sourceStoreWriteOn()) return;
	const { forgetFileIdRecords } = await import("./write");
	await forgetFileIdRecords(db, file);
}

/** The same for addresses known one by one (an account's files, ./forget.ts forgetUserFiles). Throws. */
export async function recordsBeforeForgetFiles(db: Db, files: readonly RecordsFile[]): Promise<void> {
	if (!files.length || !sourceStoreWriteOn()) return;
	const { forgetAddressRecords } = await import("./write");
	await forgetAddressRecords(db, files);
}

/**
 * An address holds nothing any more (lib/source/identity-write.ts
 * identityGone: a delete or a move away). It stops naming its file, and the
 * file's records go when it was the last address. Never throws: a failure is
 * logged, and the address keeps naming its file, whose records the next pass
 * stored there rewrites.
 */
export async function recordsAddressGone(db: Db, address: RecordsFile, what: string): Promise<void> {
	if (!sourceStoreWriteOn()) return;
	try {
		const { forgetAddressRecords } = await import("./write");
		await forgetAddressRecords(db, [address]);
	} catch (e) {
		console.warn(`[source-store] ${what}: the records of ${address.provider} ${address.fileId} were not removed: ${why(e)}`);
	}
}

/**
 * A move rewrote a file id (./rekey.ts): the old address goes as a delete
 * would unless identity joined the new one to its file, and the new address's
 * records are written after the reply. Never throws.
 */
export async function recordsMoved(db: Db, oldId: string, newId: string): Promise<void> {
	if (!oldId || !newId || oldId === newId || !sourceStoreWriteOn()) return;
	try {
		const { moveFileIdRecords } = await import("./write");
		await moveFileIdRecords(db, oldId, newId);
	} catch (e) {
		console.warn(`[source-store] a moved file's records did not follow it from ${oldId} to ${newId}: ${why(e)}`);
	}
}
