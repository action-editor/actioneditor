/**
 * Removing what the source store holds of a file that is gone, or of every
 * file an account indexed.
 *
 * The store names a file only by a hash of its provider and id, and the one
 * map from an account to those hashes is the index rows in Postgres
 * (`source_vision_index`, `source_segment_index`). So the store is cleared
 * first and the rows after it: rows deleted while the store still held the
 * records would leave face, appearance and voice vectors nothing can find
 * again. When the store refuses, the rows stay and a later run finishes the job.
 */

import { fanOutExisting } from "./fan-out";
import type { SupabaseClient } from "@supabase/supabase-js";
import { storeFileKey } from "./look";
import { recordsBeforeForget, recordsBeforeForgetFiles } from "./records-hooks";
import { FILE_NAMESPACES } from "./rekey";
import { type StoreFetch, sourceStoreReady, storeRequest } from "./turbopuffer";

type Env = Record<string, string | undefined>;
type StoreOpts = { env?: Env; fetch?: StoreFetch };
export type FileRef = { provider: string; fileId: string };

/** File hashes named in one removal. */
const KEYS_PER_DELETE = 400;
/** Index rows read at a time. */
const PAGE = 1000;

/**
 * The tables that hold a file's index state and the rows its store records
 * belong to. The index rows go last: they are what finds the file again.
 */
const FILE_TABLES = [
	"source_face_embeddings",
	"source_appearance_embeddings",
	"source_segment_embeddings",
	"source_speakers",
	"source_speaker_turns",
	"source_speaker_parts",
	"source_segment_index",
	"source_vision_index",
] as const;

/** Remove every record the store holds under these file hashes, in every namespace. Throws when the store refuses. */
export async function clearStoreKeys(keys: string[], opts: StoreOpts = {}): Promise<void> {
	const unique = [...new Set(keys.filter(Boolean))];
	for (let i = 0; i < unique.length; i += KEYS_PER_DELETE) {
		const some = unique.slice(i, i + KEYS_PER_DELETE);
		const filter = some.length === 1 ? ["file", "Eq", some[0]] : ["file", "In", some];
		for (const namespace of FILE_NAMESPACES) {
			try {
				await storeRequest(namespace, "", { delete_by_filter: filter }, opts);
			} catch (e) {
				// A namespace nothing was written to yet has nothing to remove.
				if (e instanceof Error && / 404: /.test(e.message)) continue;
				throw e;
			}
		}
	}
}

/** Delete a file's index rows, its detection and window rows, and the matches that name it. */
async function deleteFileRows(supabase: SupabaseClient, file: FileRef): Promise<void> {
	for (const table of FILE_TABLES) {
		const { error } = await supabase.from(table).delete().eq("provider", file.provider).eq("provider_file_id", file.fileId);
		if (error) throw new Error(`${table}: ${error.message}`);
	}
	for (const side of ["from", "to"] as const) {
		const { error } = await supabase
			.from("source_character_matches")
			.delete()
			.eq(`${side}_provider`, file.provider)
			.eq(`${side}_file_id`, file.fileId);
		if (error) throw new Error(`source_character_matches: ${error.message}`);
	}
}

/** The providers a file id is indexed under, among `providers` when given. */
async function indexedProviders(supabase: SupabaseClient, fileId: string, providers?: string[]): Promise<string[]> {
	const found = new Set<string>();
	for (const table of ["source_vision_index", "source_segment_index"]) {
		const { data, error } = await supabase.from(table).select("provider").eq("provider_file_id", fileId);
		if (error) throw new Error(`${table}: ${error.message}`);
		for (const row of (data ?? []) as Array<{ provider: string }>) {
			const provider = String(row.provider);
			if (!providers || providers.includes(provider)) found.add(provider);
		}
	}
	return [...found];
}

/**
 * A file was deleted where it lives: remove its records from the store, then
 * its index rows. `providers` names the providers the caller deleted it
 * from, so an id that happens to exist under another provider is left alone.
 * A file that was never indexed costs two small reads. Returns how many
 * indexed files were removed.
 */
export async function forgetFile(
	supabase: SupabaseClient,
	file: { fileId: string; providers?: string[] },
	opts: StoreOpts = {},
): Promise<number> {
	if (!file.fileId) return 0;
	// The text records are the file's, not the address's: they go where this was its last address (SOURCE_STORE_WRITE).
	await recordsBeforeForget(supabase, file);
	const providers = await indexedProviders(supabase, file.fileId, file.providers);
	for (const provider of providers) {
		if (sourceStoreReady(opts.env)) {
			// In every account that holds the file (./fan-out.ts); the holds themselves end with the file's identity row.
			const key = await storeFileKey(provider, file.fileId);
			await fanOutExisting({ provider, fileId: file.fileId }, () => clearStoreKeys([key], opts));
		}
		await deleteFileRows(supabase, { provider, fileId: file.fileId });
	}
	return providers.length;
}

/** The same, for a delete that must not fail because this did: the failure is logged and the rows stay for a later run. */
export async function forgetFileQuietly(supabase: SupabaseClient, file: { fileId: string; providers?: string[] }): Promise<void> {
	try {
		await forgetFile(supabase, file);
	} catch (e) {
		console.warn(
			"[source-store] a deleted file's records were not removed; its index rows are kept so they can be removed later:",
			e instanceof Error ? e.message : e,
		);
	}
}

/** Every file an account indexed, from the index rows. */
export async function userIndexedFiles(supabase: SupabaseClient, userId: string): Promise<FileRef[]> {
	const seen = new Map<string, FileRef>();
	for (const table of ["source_vision_index", "source_segment_index"]) {
		for (let from = 0; ; from += PAGE) {
			const { data, error } = await supabase
				.from(table)
				.select("provider, provider_file_id")
				.eq("user_id", userId)
				.order("provider_file_id")
				.range(from, from + PAGE - 1);
			if (error) throw new Error(`${table}: ${error.message}`);
			const rows = (data ?? []) as Array<{ provider: string; provider_file_id: string }>;
			for (const r of rows) seen.set(`${r.provider}\u0000${r.provider_file_id}`, { provider: String(r.provider), fileId: String(r.provider_file_id) });
			if (rows.length < PAGE) break;
		}
	}
	return [...seen.values()];
}

/**
 * An account is being removed: clear the store of every file it indexed,
 * then delete those files' rows. Run it before the account's rows are
 * deleted any other way. `providers` limits it to some providers. Returns
 * the files removed.
 */
export async function forgetUserFiles(
	supabase: SupabaseClient,
	userId: string,
	opts: StoreOpts & { providers?: string[] } = {},
): Promise<FileRef[]> {
	if (!userId) return [];
	const files = (await userIndexedFiles(supabase, userId)).filter((f) => !opts.providers || opts.providers.includes(f.provider));
	await recordsBeforeForgetFiles(supabase, files);
	if (sourceStoreReady(opts.env)) {
		// File by file: each is removed from every account that holds it (./fan-out.ts), not only from this person's.
		for (const f of files) {
			const key = await storeFileKey(f.provider, f.fileId);
			await fanOutExisting(f, () => clearStoreKeys([key], opts));
		}
	}
	for (const f of files) await deleteFileRows(supabase, f);
	return files;
}
