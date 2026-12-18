/**
 * Fill the storage ledger from HighLevel's own listing of each user's folder
 * in our shared location.
 *
 * Storage usage counts shared HighLevel bytes from `storage_objects`
 * (`lib/storage/usage.ts`), but uploads recorded nothing before the ledger
 * existed, browser-direct uploads recorded no size until recently, and some
 * paths still record none. HighLevel lists every file with its size, so this
 * walks each user's folder tree, adds the files the ledger is missing, and
 * fills in missing sizes. It never deletes or marks anything deleted: a file
 * the listing did not return is only counted in the report.
 *
 * Sizes the listing cannot supply (or every size, while the HighLevel API is
 * failing) come from a HEAD on the file's CDN URL: files on HighLevel stay
 * readable even when its API refuses us ({@link fillLedgerSizesFromCdn}).
 *
 * Run nightly by `/api/cron/storage-ledger-sync`, and once by hand with
 * `scripts/backfill-storage-ledger.ts`.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type GhlListedItem, listGhlFolderChildren, requireSharedGhlLocationId } from "./media-list";
import { readWalkMeta, walkMayConfirm, writeWalk } from "@/lib/storage/provider-file-index";
import { listSharedRootFolders, type SharedRootFolder } from "./shared-user-folder";
import { publicFetch } from "@/lib/util/url-bytes";

const USER_FOLDER = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?: \(\d+\))?$/i;
/** Deep enough for My Files plus a project and a dated subfolder or two. */
const MAX_DEPTH = 6;
const INSERT_BATCH = 200;

/** Shared-location root folders by the user they belong to (their root plus HighLevel's "(n)" duplicates). */
export function userFoldersFromRoot(folders: readonly SharedRootFolder[]): Map<string, string[]> {
	const byUser = new Map<string, string[]>();
	for (const folder of folders) {
		const userId = USER_FOLDER.exec(folder.name.trim())?.[1]?.toLowerCase();
		if (!userId || !folder.id) continue;
		byUser.set(userId, [...(byUser.get(userId) ?? []), folder.id]);
	}
	return byUser;
}

/** Every file under these folders, walking at most {@link MAX_DEPTH} levels. */
async function listFilesUnder(
	token: string,
	rootIds: readonly string[],
): Promise<{ files: GhlListedItem[]; error?: string; items: GhlListedItem[]; whole: boolean }> {
	// Everything seen, folders and files without an address included, for our
	// own file index (lib/storage/provider-file-index.ts).
	const items: GhlListedItem[] = [];
	let whole = true;
	const files: GhlListedItem[] = [];
	const seenFiles = new Set<string>();
	const visited = new Set<string>(rootIds);
	let frontier = [...rootIds];
	let error: string | undefined;
	for (let depth = 0; depth < MAX_DEPTH && frontier.length > 0; depth++) {
		const next: string[] = [];
		for (const parentId of frontier) {
			const listed = await listGhlFolderChildren({
				token,
				locationId: requireSharedGhlLocationId(),
				parentId,
			});
			if (listed.error) error = listed.error;
			if (listed.capped) whole = false;
			for (const listedItem of listed.items) {
				// The folder that listed it is its parent: HighLevel leaves
				// parentId off some real children, and our index answers "what
				// is in this folder" from this field.
				const item = { ...listedItem, parentId };
				if (item.type === "folder") {
					if (!visited.has(item.id)) {
						visited.add(item.id);
						next.push(item.id);
						items.push(item);
					}
				} else if (!seenFiles.has(item.id)) {
					seenFiles.add(item.id);
					items.push(item);
					if (item.url) files.push(item);
				}
			}
		}
		frontier = next;
	}
	// Folders left unvisited at the depth limit: the listing is not everything.
	if (frontier.length > 0) whole = false;
	return { files, error, items, whole: whole && !error };
}

export interface LedgerSyncResult {
	userId: string;
	listed: number;
	inserted: number;
	sized: number;
	/** Live ledger rows HighLevel did not list (moved, deleted, or past the depth). */
	unlisted: number;
	listedBytes: number;
	error?: string;
}

interface LedgerRow {
	id: string;
	url: string;
	ghl_media_id: string | null;
	size_bytes: number | null;
}

/** What the ledger is missing for one user, given HighLevel's listing. Pure. */
export function planLedgerSync(
	files: readonly GhlListedItem[],
	ledger: readonly LedgerRow[],
): { insert: GhlListedItem[]; size: Array<{ id: string; sizeBytes: number }>; unlisted: number } {
	const byUrl = new Map(ledger.map((r) => [r.url, r]));
	const byMediaId = new Map(ledger.filter((r) => r.ghl_media_id).map((r) => [r.ghl_media_id as string, r]));
	const matched = new Set<string>();
	const insert: GhlListedItem[] = [];
	const size: Array<{ id: string; sizeBytes: number }> = [];
	for (const file of files) {
		const row = byMediaId.get(file.id) ?? byUrl.get(file.url);
		if (!row) {
			insert.push(file);
			continue;
		}
		matched.add(row.id);
		if (row.size_bytes == null && file.size > 0) size.push({ id: row.id, sizeBytes: file.size });
	}
	return { insert, size, unlisted: ledger.filter((r) => !matched.has(r.id)).length };
}

export async function syncSharedGhlLedgerForUser(opts: {
	supabase: SupabaseClient;
	token: string;
	userId: string;
	folderIds: readonly string[];
	apply: boolean;
}): Promise<LedgerSyncResult> {
	const { supabase, userId } = opts;
	const walkStart = Date.now();
	const { files, error, items, whole } = await listFilesUnder(opts.token, opts.folderIds);
	if (opts.apply) {
		// The same walk refreshes our file index, so lookups need no walk of
		// their own. It confirms the index only when it saw everything and the
		// person has one folder: with HighLevel's "(n)" duplicates this walk
		// covers more than a request's walk does, and then it only adds.
		const scope = { userId, provider: "SharedStorage", locationId: requireSharedGhlLocationId() };
		const { ok, meta } = await readWalkMeta(supabase, scope);
		if (ok) {
			const sawAll = whole && opts.folderIds.length === 1;
			await writeWalk(supabase, scope, {
				items: items as unknown as Record<string, unknown>[],
				walkStart,
				confirm: walkMayConfirm(meta, walkStart, sawAll),
				reason: sawAll ? "changed too recently to confirm" : (error ?? "the nightly walk did not cover everything"),
			});
		}
	}
	const { data, error: readError } = await supabase
		.from("storage_objects")
		.select("id, url, ghl_media_id, size_bytes")
		.eq("user_id", userId)
		.eq("provider", "ghl")
		.eq("ghl_location_id", requireSharedGhlLocationId())
		.is("deleted_at", null);
	if (readError) throw new Error(`ledger read failed for ${userId}: ${readError.message}`);
	const plan = planLedgerSync(files, (data ?? []) as LedgerRow[]);
	const result: LedgerSyncResult = {
		userId,
		listed: files.length,
		inserted: plan.insert.length,
		sized: plan.size.length,
		unlisted: plan.unlisted,
		listedBytes: files.reduce((n, f) => n + (f.size > 0 ? f.size : 0), 0),
		...(error ? { error } : {}),
	};
	if (!opts.apply) return result;

	for (let i = 0; i < plan.insert.length; i += INSERT_BATCH) {
		const rows = plan.insert.slice(i, i + INSERT_BATCH).map((f) => ({
			user_id: userId,
			provider: "ghl",
			url: f.url,
			ghl_media_id: f.id,
			ghl_location_id: requireSharedGhlLocationId(),
			filename: f.name || null,
			content_type: f.contentType || null,
			size_bytes: f.size > 0 ? f.size : null,
			kind: "ledger-sync",
		}));
		// A url already recorded under another user or provider keeps its row.
		const { error: insertError } = await supabase
			.from("storage_objects")
			.upsert(rows, { onConflict: "url", ignoreDuplicates: true });
		if (insertError) throw new Error(`ledger insert failed for ${userId}: ${insertError.message}`);
	}
	for (const { id, sizeBytes } of plan.size) {
		await supabase.from("storage_objects").update({ size_bytes: sizeBytes }).eq("id", id).is("size_bytes", null);
	}
	// Only a clean walk counts as synced, so a failed listing is retried first next run.
	if (!error) {
		await supabase
			.from("users")
			.update({ shared_ghl_ledger_synced_at: new Date().toISOString() } as Record<string, unknown>)
			.eq("id", userId);
	}
	return result;
}

/**
 * Users with a folder in the shared location, the longest since their last
 * sync first. `null` when the root listing failed.
 */
export async function sharedGhlUsersToSync(
	supabase: SupabaseClient,
	token: string,
	limit: number,
): Promise<Array<{ userId: string; folderIds: string[] }> | null> {
	const root = await listSharedRootFolders(token);
	if (!root) return null;
	const byUser = userFoldersFromRoot(root);
	const ids = [...byUser.keys()];
	if (ids.length === 0) return [];
	const order: Array<{ id: string; synced: string | null }> = [];
	for (let i = 0; i < ids.length; i += 200) {
		const { data } = await supabase
			.from("users")
			.select("id, shared_ghl_ledger_synced_at")
			.in("id", ids.slice(i, i + 200));
		for (const row of data ?? []) {
			order.push({
				id: String(row.id),
				synced: (row as { shared_ghl_ledger_synced_at?: string | null }).shared_ghl_ledger_synced_at ?? null,
			});
		}
	}
	order.sort((a, b) => (a.synced ?? "").localeCompare(b.synced ?? ""));
	return order.slice(0, limit).map((u) => ({ userId: u.id, folderIds: byUser.get(u.id.toLowerCase()) ?? [] }));
}

/**
 * Content-Length of a stored file, or null. A ledger row's address can be one
 * a browser reported (app/api/editor/record-direct-upload), so it is asked
 * only at a public address, each redirect checked (lib/util/url-bytes.ts).
 */
async function cdnContentLength(url: string): Promise<number | null> {
	try {
		const res = await publicFetch(url, { method: "HEAD", timeoutMs: 10_000 });
		const n = Number(res.headers.get("content-length"));
		return res.ok && Number.isFinite(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

/**
 * Fill missing sizes on shared HighLevel ledger rows from their CDN URLs. Needs
 * no HighLevel API, so it works while the location's token is refused.
 */
export async function fillLedgerSizesFromCdn(
	supabase: SupabaseClient,
	opts: { limit: number; apply: boolean },
): Promise<{ checked: number; sized: number }> {
	const { data, error } = await supabase
		.from("storage_objects")
		.select("id, url")
		.eq("provider", "ghl")
		.eq("ghl_location_id", requireSharedGhlLocationId())
		.is("deleted_at", null)
		.is("size_bytes", null)
		.limit(opts.limit);
	if (error) throw new Error(`ledger read failed: ${error.message}`);
	let sized = 0;
	for (const row of data ?? []) {
		const size = await cdnContentLength(String(row.url));
		if (size == null) continue;
		sized++;
		if (opts.apply) {
			await supabase.from("storage_objects").update({ size_bytes: size }).eq("id", row.id).is("size_bytes", null);
		}
	}
	return { checked: (data ?? []).length, sized };
}
