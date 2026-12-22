/**
 * A record in the source store names its file by a hash of the provider and
 * file id. When the app moves a file (a HighLevel folder move, an Included
 * Storage rename) the id changes and the database rows follow it
 * (lib/storage/ref-rewrite.ts); the file's records follow it here, or the file
 * would read as indexed and find nothing.
 */

import { fanOutExisting } from "./fan-out";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LOOK_NAMESPACE, storeFileKey } from "./look";
import { DETECTION_NAMESPACE, PERSON_NAMESPACE, SPEAKER_NAMESPACE } from "./people";
import { recordsMoved } from "./records-hooks";
import { isStoreUnavailable, type StoreFetch, type StoreRow, storeQuery, storeRequest } from "./turbopuffer";

type StoreOpts = { env?: Record<string, string | undefined>; fetch?: StoreFetch };

/** Every namespace that holds records by file. A new kind is added here. */
export const FILE_NAMESPACES = [
	LOOK_NAMESPACE,
	DETECTION_NAMESPACE.face,
	DETECTION_NAMESPACE.appearance,
	PERSON_NAMESPACE.face,
	PERSON_NAMESPACE.appearance,
	SPEAKER_NAMESPACE,
];

/** Rows in one read: each carries its vector. */
const PAGE = 500;

/**
 * Move one namespace's records from one file key to another. Returns how many
 * moved. Its reads are part of a write: they are sent even while the store's
 * breaker holds reads (lib/source/store/turbopuffer.ts), or a move made then
 * would leave the records under the old key.
 */
export async function moveFileRecords(namespace: string, oldKey: string, newKey: string, opts: StoreOpts = {}): Promise<number> {
	if (oldKey === newKey) return 0;
	let moved = 0;
	for (let after = ""; ; ) {
		const [rows] = await storeQuery(
			namespace,
			[
				{
					rank_by: ["id", "asc"],
					filters: after ? ["And", [["file", "Eq", oldKey], ["id", "Gt", after]]] : ["file", "Eq", oldKey],
					limit: PAGE,
					include_attributes: true,
				},
			],
			{ ...opts, failFast: false },
		);
		if (!rows.length) break;
		const copies: StoreRow[] = rows.map((r) => {
			const { $dist: _dist, ...rest } = r;
			const id = String(r.id);
			return { ...rest, id: id.startsWith(`${oldKey}:`) ? `${newKey}${id.slice(oldKey.length)}` : id, file: newKey };
		});
		await storeRequest(namespace, "", { upsert_rows: copies }, opts);
		moved += copies.length;
		after = String(rows[rows.length - 1].id);
		if (rows.length < PAGE) break;
	}
	// The copies are in: the records under the old key go.
	if (moved) await storeRequest(namespace, "", { delete_by_filter: ["file", "Eq", oldKey] }, opts);
	return moved;
}

/**
 * After a file's id changed from `oldId` to `newId` in the database, move
 * its records in the store. The providers are read from the index rows,
 * which already carry the new id; a file that was never indexed costs two
 * small reads and no store call.
 */
export async function rekeyMovedFile(
	supabase: SupabaseClient,
	oldId: string,
	newId: string,
	opts: StoreOpts = {},
): Promise<number> {
	if (!oldId || !newId || oldId === newId) return 0;
	try {
		const providers = new Set<string>();
		for (const table of ["source_vision_index", "source_segment_index"]) {
			const { data, error } = await supabase.from(table).select("provider").eq("provider_file_id", newId);
			if (error) throw new Error(error.message);
			for (const row of (data ?? []) as Array<{ provider: string }>) providers.add(String(row.provider));
		}
		let moved = 0;
		for (const provider of providers) {
			const [oldKey, newKey] = await Promise.all([storeFileKey(provider, oldId), storeFileKey(provider, newId)]);
			// In every account that holds the file (./fan-out.ts). The file's identity may still be under either id.
			const move = async () => {
				for (const namespace of FILE_NAMESPACES) moved += await moveFileRecords(namespace, oldKey, newKey, opts);
			};
			const at = (await fanOutExisting({ provider, fileId: newId }, move)) || (await fanOutExisting({ provider, fileId: oldId }, move));
			if (!at) console.warn(`[source-store] a moved file's vectors were not moved: no account holds ${provider} ${newId}`);
		}
		return moved;
	} finally {
		// The text records are the file's, not the address's: nothing to move. The new address is
		// written again, and the old one goes unless identity joined the two (SOURCE_STORE_WRITE).
		await recordsMoved(supabase, oldId, newId);
	}
}

/**
 * The same, for a move that must not fail because the store did: the failure
 * is logged. A store this server cannot reach at all (no key) is logged as
 * skipped; one that refused or did not answer, as failed.
 */
export async function rekeyMovedFileQuietly(supabase: SupabaseClient, oldId: string, newId: string): Promise<void> {
	try {
		await rekeyMovedFile(supabase, oldId, newId);
	} catch (e) {
		console.warn(
			`[source-store] a moved file's records did not follow it (${isStoreUnavailable(e) ? "skipped (store unavailable)" : "failed"}); it finds nothing by look, face or voice until its next Vision Index run:`,
			e instanceof Error ? e.message : e,
		);
	}
}
