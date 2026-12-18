/**
 * Which media ids our own index lists inside a person's own My Files folder.
 *
 * My Files is one HighLevel location shared by every account, with a folder
 * per person at its root. provider_file_index keeps a person's My Files rows
 * under their own id (lib/storage/provider-file-index.ts), but a row filed there is
 * not proof that the file is in their folder: an account on the shared
 * location's connection could list any folder of it through the HighLevel
 * provider (lib/mcp/provider-list.ts, source_add_folder), and those children
 * were written under that account's own id. What only a listing of the
 * person's own tree makes is the chain of folders: every listing writes a
 * child under the folder that listed it (writeWalk, writeFolderListing), so a
 * file is in their folder when its folder, and each folder above it, is a
 * live folder row of the same index up to one of their own root folders.
 *
 * Those roots are the folder named with their id at the location's root
 * (users.ghl_shared_folder_id) and HighLevel's "{id} (n)" duplicates of it
 * (users.ghl_shared_folder_copies), each picked by its name from a listing of
 * that root (integrations/highlevel/shared-storage.ts pickSharedUserFolder). The split parts proof
 * (lib/source/identity-write.ts provePartsHeld) and a My Files access check
 * (lib/media/access.ts reachesSharedStorageFile) read it; the proof report's
 * SQL (scripts/split-parts-proof-report.ts) says the same in a recursive query.
 *
 * Reads only. No import beyond the shared location's id, so a script a test
 * loads can use it.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";

type Db = Pick<SupabaseClient, "from">;

const FILE_INDEX = "provider_file_index";
/** The index's provider for My Files rows (lib/storage/provider-file-index.ts ghlIndexScope). */
const MY_FILES_PROVIDER = "SharedStorage";
/** Ids in one `in` filter. */
const IDS_PER_READ = 100;
/** An account id as users.id holds it. */
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How many folders up from a file its chain is followed: past the deepest
 * any walk lists (the nightly one, integrations/highlevel/shared-ledger-sync.ts, lists six
 * levels below a root; the request walk four).
 */
export const MY_FILES_CHAIN_DEPTH = 8;

/**
 * `userId`'s own folders at the root of the shared location: the one named
 * with their id and HighLevel's duplicates of it, as users records them. None
 * for an id that is no account's. Throws when the row cannot be read.
 */
export async function ownMyFilesRoots(db: Db, userId: string): Promise<Set<string>> {
	const out = new Set<string>();
	const user = userId.trim();
	// users.id is a uuid: anything else is no account (and PostgREST would refuse the read).
	if (!ACCOUNT_ID.test(user)) return out;
	const { data, error } = await db
		.from("users")
		.select("ghl_shared_folder_id, ghl_shared_folder_copies")
		.eq("id", user)
		.limit(1);
	if (error) throw new Error(`the account's own My Files folders could not be read: ${error.message}`);
	const row = ((data ?? []) as Array<{ ghl_shared_folder_id?: unknown; ghl_shared_folder_copies?: unknown }>)[0];
	if (typeof row?.ghl_shared_folder_id === "string" && row.ghl_shared_folder_id) out.add(row.ghl_shared_folder_id);
	if (Array.isArray(row?.ghl_shared_folder_copies)) {
		for (const id of row.ghl_shared_folder_copies) if (typeof id === "string" && id) out.add(id);
	}
	return out;
}

/** Live rows of `userId`'s My Files index among `ids` of one type, each with the folder that listed it. Throws when the index cannot be read. */
async function indexRows(db: Db, userId: string, ids: readonly string[], type: "file" | "folder"): Promise<Map<string, string | null>> {
	const out = new Map<string, string | null>();
	for (let i = 0; i < ids.length; i += IDS_PER_READ) {
		const { data, error } = await db
			.from(FILE_INDEX)
			.select("file_id, parent_id")
			.eq("user_id", userId)
			.eq("provider", MY_FILES_PROVIDER)
			.eq("location_id", requireSharedGhlLocationId())
			.eq("type", type)
			.is("gone_at", null)
			.in("file_id", ids.slice(i, i + IDS_PER_READ));
		if (error) throw new Error(`the file index could not be read: ${error.message}`);
		for (const row of (data ?? []) as Array<{ file_id?: unknown; parent_id?: unknown }>) {
			if (typeof row.file_id !== "string") continue;
			out.set(row.file_id, typeof row.parent_id === "string" && row.parent_id ? row.parent_id : null);
		}
	}
	return out;
}

/**
 * The ids among `ids` that `userId`'s own My Files index lists as live files
 * inside their own folder: the file's row, then its folder and each folder
 * above it as live folder rows of that index, up to one of their own root
 * folders (ownMyFilesRoots) within MY_FILES_CHAIN_DEPTH folders. A row with
 * no folder, a folder with no live row, or a chain that ends anywhere else
 * (another account's folder, the location's root) proves nothing. Reads: the
 * file rows, 100 ids at a time; the account's roots, when a row was found;
 * one read a level for the folders on the way up. Throws when a read fails.
 */
export async function myFilesHeld(db: Db, userId: string, ids: readonly string[]): Promise<Set<string>> {
	const out = new Set<string>();
	const user = userId.trim();
	const wanted = [...new Set(ids.filter((id) => typeof id === "string" && id !== ""))];
	if (!user || !wanted.length) return out;
	const files = await indexRows(db, user, wanted, "file");
	if (!files.size) return out;
	const roots = await ownMyFilesRoots(db, user);
	if (!roots.size) return out;
	// Each folder's own folder, as the index holds it, read a level at a time.
	const parentOf = new Map<string, string | null>();
	const above = (list: Iterable<string | null>) =>
		[...new Set(list)].filter((p): p is string => p !== null && !roots.has(p) && !parentOf.has(p));
	let frontier = above(files.values());
	for (let depth = 0; depth < MY_FILES_CHAIN_DEPTH && frontier.length; depth++) {
		const folders = await indexRows(db, user, frontier, "folder");
		for (const id of frontier) parentOf.set(id, folders.get(id) ?? null);
		frontier = above(folders.values());
	}
	for (const [id, parent] of files) {
		let at = parent;
		for (let level = 0; at !== null && level <= MY_FILES_CHAIN_DEPTH; level++) {
			if (roots.has(at)) {
				out.add(id);
				break;
			}
			at = parentOf.get(at) ?? null;
		}
	}
	return out;
}
