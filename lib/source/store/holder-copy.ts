/**
 * A file's records for each account that holds it (./holders.ts).
 *
 *   - `forHolders`: do a write of a file's records once for every account
 *     that holds the file. The person the work is being done for (./account.ts
 *     currentStoreUser) starts holding it first; when someone else already
 *     did, the records only the store keeps (look windows, faces,
 *     appearances, their people, voices, card meaning vectors) are copied
 *     into the newcomer's namespaces, so nothing is made again. The text
 *     records are not copied: they are written from the file's rows, which
 *     every holder shares (./write.ts).
 *   - `copyFileVectors`: that copy.
 *   - `releaseUnreached`: a person's holds on files they no longer reach end,
 *     and only those files' records leave their namespaces. Call it with a
 *     complete list of what they reach, never one with gaps.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { addressKey, aliasesOf, canonicalOfMany, type SourceAddress } from "@/lib/source/identity";
import { currentStoreUser, storeAccountForProcess, storeAccountKey, withStoreAccountKey } from "./account";
import { fanOutTo } from "./fan-out";
import { heldBy, hold, holdersOf, release } from "./holders";
import { LOOK_NAMESPACE, LOOK_SCHEMA, storeFileKey } from "./look";
import { DETECTION_NAMESPACE, detectionSchema, PERSON_NAMESPACE, personSchema, SPEAKER_NAMESPACE, speakerSchema } from "./people";
import { canonicalFileKey } from "./records/ids";
import { CARD_NAMESPACE, TEXT_NAMESPACE } from "./records/namespaces";
import { CARD_STORE_SCHEMA } from "./store/tpuf";
import { type StoreFetch, type StoreRow, sourceStoreWriteOn, storeQuery, storeRequest } from "./turbopuffer";

type Db = Pick<SupabaseClient, "from" | "rpc">;
type StoreOpts = { env?: Record<string, string | undefined>; fetch?: StoreFetch };

const cosine = (schema: unknown) => ({ distance_metric: "cosine_distance", schema });

/** The namespaces whose records only the store keeps, keyed by an address of the file, with what a first write declares. */
export const ADDRESS_VECTOR_NAMESPACES: ReadonlyArray<{ name: string; extra: () => Record<string, unknown> }> = [
	{ name: LOOK_NAMESPACE, extra: () => cosine(LOOK_SCHEMA) },
	{ name: DETECTION_NAMESPACE.face, extra: () => cosine(detectionSchema("face")) },
	{ name: DETECTION_NAMESPACE.appearance, extra: () => cosine(detectionSchema("appearance")) },
	{ name: PERSON_NAMESPACE.face, extra: () => cosine(personSchema("face")) },
	{ name: PERSON_NAMESPACE.appearance, extra: () => cosine(personSchema("appearance")) },
	{ name: SPEAKER_NAMESPACE, extra: () => cosine(speakerSchema()) },
];
/** The card meaning vectors, keyed by the file's canonical key. */
const CARD_VECTORS = { name: CARD_NAMESPACE, extra: () => cosine(CARD_STORE_SCHEMA) };

/** Rows in one read: each carries its vector. */
const PAGE = 500;

async function copyNamespace(name: string, extra: Record<string, unknown>, fileKey: string, from: string, to: string, opts: StoreOpts): Promise<number> {
	let copied = 0;
	for (let after = ""; ; ) {
		const [rows] = await withStoreAccountKey(from, () =>
			storeQuery(
				name,
				[
					{
						rank_by: ["id", "asc"],
						filters: after ? ["And", [["file", "Eq", fileKey], ["id", "Gt", after]]] : ["file", "Eq", fileKey],
						limit: PAGE,
						include_attributes: true,
					},
				],
				// Part of a write: sent even while the breaker holds reads.
				{ ...opts, failFast: false },
			),
		);
		if (!rows.length) break;
		const copies = rows.map((r) => {
			const { $dist: _dist, ...rest } = r;
			return rest as StoreRow;
		});
		await withStoreAccountKey(to, () => storeRequest(name, "", { upsert_rows: copies, ...extra }, opts));
		copied += copies.length;
		after = String(rows[rows.length - 1].id);
		if (rows.length < PAGE) break;
	}
	return copied;
}

/** Copy the records only the store keeps for a file from one account's namespaces into another's. Answers how many rows. */
export async function copyFileVectors(db: Db, canonicalId: string, from: string, to: string, opts: StoreOpts = {}): Promise<number> {
	if (from === to) return 0;
	let copied = 0;
	for (const alias of await aliasesOf(db, canonicalId)) {
		const key = await storeFileKey(alias.provider, alias.fileId);
		for (const ns of ADDRESS_VECTOR_NAMESPACES) copied += await copyNamespace(ns.name, ns.extra(), key, from, to, opts);
	}
	copied += await copyNamespace(CARD_VECTORS.name, CARD_VECTORS.extra(), await canonicalFileKey(canonicalId), from, to, opts);
	return copied;
}

/**
 * The person the work is done for starts holding the file (copying what
 * another holder's namespaces keep), and the file's holders are answered,
 * with whether the person joined them just now. A copy that fails ends the
 * new hold again, so the next press tries afresh.
 */
async function join(db: Db, canonicalId: string, opts: StoreOpts): Promise<{ keys: string[]; joined: boolean }> {
	// A script or a test working for one account throughout writes for that account alone (./fan-out.ts).
	const whole = storeAccountForProcess();
	if (whole) return { keys: [whole], joined: false };
	const userId = currentStoreUser();
	let joined = false;
	if (userId) {
		const mine = storeAccountKey(userId);
		const { already, other } = await hold(db, userId, canonicalId);
		joined = !already;
		if (joined && other) {
			try {
				await copyFileVectors(db, canonicalId, other, mine, opts);
			} catch (e) {
				await release(db, mine, [canonicalId]).catch(() => {});
				throw e;
			}
		}
	}
	return { keys: await holdersOf(db, canonicalId), joined };
}

/** The accounts that hold a file, the person the work is done for included from now on (./write.ts, which writes the text records for all of them). */
export async function holdersFor(db: Db, canonicalId: string, opts: StoreOpts = {}): Promise<string[]> {
	return (await join(db, canonicalId, opts)).keys;
}

/** Do `work` once for every account that holds the file at this address (the current person included from now on). Answers how many did. */
export async function forHolders(db: Db, address: SourceAddress, work: () => Promise<void>, opts: StoreOpts = {}): Promise<number> {
	const ref = (await canonicalOfMany(db as SupabaseClient, [address], { create: true })).get(addressKey(address));
	if (!ref) throw new Error("no canonical id came back for the address");
	const keys = await holdersFor(db, ref.canonicalId, opts);
	await fanOutTo(keys, work);
	return keys.length;
}

/** The account keys that hold a file, by its canonical id (the one account of a script or a test, ./fan-out.ts). */
export async function holdersOfFile(db: Db, canonicalId: string): Promise<string[]> {
	const whole = storeAccountForProcess();
	return whole ? [whole] : holdersOf(db, canonicalId);
}

/** The account keys that hold the file at this address; none when the address names no file. */
export async function holdersOfAddress(db: Db, address: SourceAddress): Promise<string[]> {
	const ref = (await canonicalOfMany(db as SupabaseClient, [address], { create: false })).get(addressKey(address));
	return ref ? holdersOf(db, ref.canonicalId) : [];
}

/** The same, after the person the work is done for started holding the file (./fan-out.ts). */
export async function joinHolders(db: Db, address: SourceAddress, opts: StoreOpts = {}): Promise<string[]> {
	const ref = (await canonicalOfMany(db as SupabaseClient, [address], { create: true })).get(addressKey(address));
	if (!ref) throw new Error("no canonical id came back for the address");
	const { keys, joined } = await join(db, ref.canonicalId, opts);
	if (joined && sourceStoreWriteOn(opts.env)) {
		// A new holder has the copied vectors and none of the text records: those are written from the
		// file's rows, for every holder (unchanged rows are skipped by their digest). Never throws.
		const { writeFileRecords } = await import("./write");
		await writeFileRecords(db, address, { env: opts.env, fetch: opts.fetch });
	}
	return keys;
}

/** Remove one file's records from the current account's namespaces: every namespace, every key the file goes by. */
export async function clearFileHere(db: Db, canonicalId: string, opts: StoreOpts = {}): Promise<void> {
	const clear = async (name: string, key: string) => {
		try {
			await storeRequest(name, "", { delete_by_filter: ["file", "Eq", key] }, opts);
		} catch (e) {
			// A namespace the account never wrote to holds nothing to remove.
			if (!(e instanceof Error && / 404: /.test(e.message))) throw e;
		}
	};
	for (const alias of await aliasesOf(db, canonicalId)) {
		const key = await storeFileKey(alias.provider, alias.fileId);
		for (const ns of ADDRESS_VECTOR_NAMESPACES) await clear(ns.name, key);
	}
	const key = await canonicalFileKey(canonicalId);
	await clear(CARD_NAMESPACE, key);
	await clear(TEXT_NAMESPACE, key);
}

/** The most files one search releases: the rest go on the next. */
export const RELEASE_PER_RUN = 20;

/**
 * End a person's holds on files they no longer reach. `reached` must be the
 * canonical ids of everything they reach, from a list with no gaps. Each
 * file's records are removed first; a file whose removal fails stays held.
 * Answers how many were released.
 */
export async function releaseUnreached(db: Db, userId: string, reached: ReadonlySet<string>, opts: StoreOpts = {}): Promise<number> {
	const mine = storeAccountKey(userId);
	const gone = [...(await heldBy(db, userId))].filter((id) => !reached.has(id)).slice(0, RELEASE_PER_RUN);
	let released = 0;
	for (const canonicalId of gone) {
		try {
			await withStoreAccountKey(mine, () => clearFileHere(db, canonicalId, opts));
			await release(db, mine, [canonicalId]);
			released += 1;
		} catch (e) {
			console.warn(`[source-store] a file no longer shared was not removed from an account's store: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	return released;
}
