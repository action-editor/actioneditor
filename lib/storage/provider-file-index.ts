/**
 * provider-file-index.ts — our own record of the files in a person's storage.
 *
 * Finding "this person's My Files" meant walking their folder tree through
 * HighLevel's API on every search, reach set and access check: about 2 s each
 * time, and during a rate limit a partial tree that looked complete. A walk
 * now writes what it saw to `provider_file_index`, and readers use those rows
 * while they can be trusted:
 *
 *   - a walk that listed every folder without an error confirmed them,
 *   - the app has not changed anything in that storage since (`dirty_at`),
 *   - and the confirmation is younger than FILE_INDEX_TRUST_MS.
 *
 * Reading the index is behind FILE_INDEX_READ=1. With the flag off the walks
 * still write it (at the cadence the flag would walk), so the index can be
 * compared with a live walk before anything depends on it.
 *
 * One folder is the same idea in small: listing a folder writes its children
 * (each row's `parent_id` is the folder that listed it) and notes when in
 * `provider_folder_listings`. While that note is trusted the folder is
 * answered from the index, so opening a folder, or asking for its next page,
 * does not ask HighLevel again.
 *
 * Two more readers: a search by name in a storage the index can vouch for
 * (findIndexedTreeFilesByName, through a trigram index on the name once its
 * migration is applied), and the address of a file a listing saw
 * (indexedFileUrls), which jobs and the reach set use in place of the one
 * frozen into a selection. Nothing walks in the background: the index of a
 * person who has not been back stays as their last walk left it.
 *
 * Everything here is best-effort: a missing table or a failed write never
 * breaks a listing, it only means the next request walks again.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isSharedGhlLocation, sharedGhlLocationId } from "@/lib/ghl/shared-location";

/** How long a confirmed index answers without asking HighLevel again. */
export const FILE_INDEX_TRUST_MS = 10 * 60_000;

/**
 * HighLevel lists a new upload a little after it accepts it. A walk that
 * starts this soon after the app changed something may not see the change, so
 * it does not confirm the index and the next request walks again.
 */
export const DIRTY_SETTLE_MS = 60_000;

const INDEX = "provider_file_index";
const WALKS = "provider_file_walks";
const LISTINGS = "provider_folder_listings";

/**
 * `parent_id` of a child of a location's root, as a folder listing writes it.
 * Null cannot stand for the root: rows written before listings stamped their
 * parent, and rows for files selected into a pipeline, have no parent at all
 * and are not the root's children.
 */
export const ROOT_PARENT = "__root__";

/**
 * A location of someone's own is indexed once for everyone connected to it:
 * a file one of them deletes is gone for all of them. (My Files is indexed
 * per person: each has a folder of their own in the shared location.)
 */
export const LOCATION_INDEX_USER = "location";

/** The index scope of a HighLevel location as this person sees it. */
export function ghlIndexScope(userId: string, locationId: string): FileIndexScope {
	if (!locationId || isSharedGhlLocation(locationId)) {
		return { userId, provider: "SharedStorage", locationId: sharedGhlLocationId() ?? "" };
	}
	return { userId: LOCATION_INDEX_USER, provider: "HighLevel", locationId };
}

/**
 * The app changed something in this HighLevel storage (an upload, a move, a
 * delete, a new folder): the index is behind until the next listing. Never
 * throws.
 */
export async function markGhlStorageChanged(
	supabase: SupabaseClient,
	userId: string,
	locationId: string,
): Promise<void> {
	await markFileIndexDirty(supabase, ghlIndexScope(userId, locationId));
}

function parentKey(folderId: string): string {
	return folderId || ROOT_PARENT;
}

/** The folder id a stored key stands for ("" is the root). */
function folderOfKey(key: unknown): string {
	const id = typeof key === "string" ? key : "";
	return id === ROOT_PARENT ? "" : id;
}
const PAGE_ROWS = 1000;
const WRITE_CHUNK = 500;

export interface WalkMeta {
	confirmedAt: number | null;
	dirtyAt: number | null;
}

export interface IndexedItem {
	id: string;
	type: "file" | "folder";
	name: string;
	title?: string;
	url: string;
	size: number;
	contentType: string;
	extension?: string;
	parentId: string | null;
}

export interface FileIndexScope {
	userId: string;
	provider: string;
	/** The HighLevel location, or "" for storage that has none. */
	locationId: string;
}

export function fileIndexReadEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const raw = (env.FILE_INDEX_READ ?? "").trim().toLowerCase();
	return raw === "1" || raw === "true";
}

export function fileIndexTrustMs(env: Record<string, string | undefined> = process.env): number {
	const raw = Number.parseInt(env.FILE_INDEX_TRUST_MS ?? "", 10);
	return Number.isFinite(raw) && raw >= 0 ? raw : FILE_INDEX_TRUST_MS;
}

/** True when the index may answer in place of a walk. */
export function indexTrusted(meta: WalkMeta | null, now: number, trustMs = FILE_INDEX_TRUST_MS): boolean {
	if (!meta || meta.confirmedAt == null) return false;
	if (now - meta.confirmedAt >= trustMs) return false;
	// A change at or after the confirming walk began has not been seen by it.
	if (meta.dirtyAt != null && meta.dirtyAt >= meta.confirmedAt) return false;
	return true;
}

/** True when a walk that began at `walkStart` may confirm the index. */
export function walkMayConfirm(meta: WalkMeta | null, walkStart: number, complete: boolean): boolean {
	if (!complete) return false;
	if (meta?.dirtyAt != null && walkStart - meta.dirtyAt < DIRTY_SETTLE_MS) return false;
	return true;
}

function ms(value: unknown): number | null {
	if (typeof value !== "string" || !value) return null;
	const t = Date.parse(value);
	return Number.isFinite(t) ? t : null;
}

/**
 * The walk record for one person's storage. `ok: false` means the index
 * cannot be used at all right now (table missing, read failed).
 */
export async function readWalkMeta(
	supabase: SupabaseClient,
	scope: FileIndexScope,
): Promise<{ ok: boolean; meta: WalkMeta | null }> {
	try {
		const { data, error } = await supabase
			.from(WALKS)
			.select("confirmed_at, dirty_at")
			.eq("user_id", scope.userId)
			.eq("provider", scope.provider)
			.eq("location_id", scope.locationId)
			.maybeSingle();
		if (error) return { ok: false, meta: null };
		if (!data) return { ok: true, meta: null };
		return { ok: true, meta: { confirmedAt: ms(data.confirmed_at), dirtyAt: ms(data.dirty_at) } };
	} catch {
		return { ok: false, meta: null };
	}
}

function itemOf(row: Record<string, unknown>): IndexedItem {
	return {
		id: String(row.file_id ?? ""),
		type: row.type === "folder" ? "folder" : "file",
		name: String(row.name ?? ""),
		...(typeof row.title === "string" && row.title ? { title: row.title } : {}),
		url: String(row.url ?? ""),
		size: Number(row.size_bytes) || 0,
		contentType: String(row.content_type ?? ""),
		...(typeof row.extension === "string" && row.extension ? { extension: row.extension } : {}),
		parentId:
			typeof row.parent_id === "string" && row.parent_id && row.parent_id !== ROOT_PARENT ? row.parent_id : null,
	};
}

/** The live files (not folders) the index holds, or null when it could not be read. */
export async function readIndexedFiles(
	supabase: SupabaseClient,
	scope: FileIndexScope,
): Promise<IndexedItem[] | null> {
	const out: IndexedItem[] = [];
	try {
		for (let from = 0; ; from += PAGE_ROWS) {
			const { data, error } = await supabase
				.from(INDEX)
				.select("file_id, type, name, title, url, size_bytes, content_type, extension, parent_id")
				.eq("user_id", scope.userId)
				.eq("provider", scope.provider)
				.eq("location_id", scope.locationId)
				.eq("type", "file")
				.is("gone_at", null)
				.order("file_id")
				.range(from, from + PAGE_ROWS - 1);
			if (error) return null;
			const rows = (data ?? []) as Record<string, unknown>[];
			for (const row of rows) out.push(itemOf(row));
			if (rows.length < PAGE_ROWS) break;
		}
	} catch {
		return null;
	}
	return out;
}

function str(value: unknown): string {
	return typeof value === "string" ? value : value == null ? "" : String(value);
}

function rowOf(scope: FileIndexScope, item: Record<string, unknown>, seenIso: string): Record<string, unknown> | null {
	const id = str(item.id || item._id);
	if (!id) return null;
	const size = Number(item.size);
	return {
		user_id: scope.userId,
		provider: scope.provider,
		location_id: scope.locationId,
		file_id: id,
		type: item.type === "folder" ? "folder" : "file",
		name: str(item.name).slice(0, 1000),
		title: str(item.title).slice(0, 1000) || null,
		url: str(item.url),
		size_bytes: Number.isFinite(size) && size > 0 ? Math.round(size) : null,
		content_type: str(item.contentType) || null,
		extension: str(item.extension).slice(0, 32) || null,
		parent_id: str(item.parentId) || null,
		seen_at: seenIso,
		gone_at: null,
	};
}

/**
 * Save what a walk saw. With `confirm`, rows the walk did not see are marked
 * gone and the index becomes the answer for the trust time; without it the
 * rows are only added to, so a partial walk never removes a file.
 */
export async function writeWalk(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	walk: {
		items: readonly Record<string, unknown>[];
		walkStart: number;
		confirm: boolean;
		reason?: string | null;
	},
): Promise<boolean> {
	const seenIso = new Date(walk.walkStart).toISOString();
	try {
		const rows: Record<string, unknown>[] = [];
		const seen = new Set<string>();
		for (const item of walk.items) {
			const row = rowOf(scope, item, seenIso);
			if (!row || seen.has(row.file_id as string)) continue;
			seen.add(row.file_id as string);
			rows.push(row);
		}
		for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
			const { error } = await supabase
				.from(INDEX)
				.upsert(rows.slice(i, i + WRITE_CHUNK), { onConflict: "user_id,provider,location_id,file_id" });
			if (error) {
				console.warn("[file-index] write failed:", error.message);
				return false;
			}
		}
		if (walk.confirm) {
			const error = await markUnseenGone(supabase, scope, { seenIso, seen });
			if (error) {
				console.warn("[file-index] marking gone files failed:", error);
				return false;
			}
		}
		const { error } = await supabase.from(WALKS).upsert(
			{
				user_id: scope.userId,
				provider: scope.provider,
				location_id: scope.locationId,
				...(walk.confirm ? { confirmed_at: seenIso } : {}),
				tried_at: seenIso,
				reason: walk.confirm ? null : (walk.reason ?? "not confirmed"),
				files: rows.filter((r) => r.type === "file").length,
			},
			{ onConflict: "user_id,provider,location_id" },
		);
		if (error) {
			console.warn("[file-index] walk record failed:", error.message);
			return false;
		}
		return true;
	} catch (err) {
		console.warn("[file-index] write failed:", err instanceof Error ? err.message : err);
		return false;
	}
}

/**
 * The app changed something in this storage (an upload, a move, a delete):
 * the index is not trusted again until a walk that starts after the change
 * has had time to see it. Never throws.
 */
export async function markFileIndexDirty(supabase: SupabaseClient, scope: FileIndexScope): Promise<void> {
	if (!scope.userId) return;
	try {
		const { error } = await supabase.from(WALKS).upsert(
			{
				user_id: scope.userId,
				provider: scope.provider,
				location_id: scope.locationId,
				dirty_at: new Date().toISOString(),
			},
			{ onConflict: "user_id,provider,location_id" },
		);
		if (error && !/does not exist|schema cache/i.test(error.message)) {
			console.warn("[file-index] dirty mark failed:", error.message);
		}
	} catch {
		// Best-effort: the trust time bounds how long a missed mark can matter.
	}
}

/* ------------------------------------------------------------------ */
/*  One folder                                                         */
/* ------------------------------------------------------------------ */

/** True when the index may answer for a folder in place of a listing. */
export function folderListingTrusted(
	listedAt: number | null,
	meta: WalkMeta | null,
	now: number,
	trustMs = FILE_INDEX_TRUST_MS,
): boolean {
	if (listedAt == null) return false;
	if (now - listedAt >= trustMs) return false;
	// A change at or after the listing began has not been seen by it.
	if (meta?.dirtyAt != null && meta.dirtyAt >= listedAt) return false;
	return true;
}

/** True when a listing that began at `listStart` may be noted as the answer. */
export function listingMayConfirm(meta: WalkMeta | null, listStart: number): boolean {
	return !(meta?.dirtyAt != null && listStart - meta.dirtyAt < DIRTY_SETTLE_MS);
}

/** When each of these folders was last listed (ms; a capped listing counts), or null when that could not be read. */
export async function readFolderListedAt(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	folderIds: string[],
): Promise<Map<string, number> | null> {
	const out = new Map<string, number>();
	if (folderIds.length === 0) return out;
	try {
		const { data, error } = await supabase
			.from(LISTINGS)
			.select("folder_id, listed_at")
			.eq("user_id", scope.userId)
			.eq("provider", scope.provider)
			.eq("location_id", scope.locationId)
			// The root is kept under ROOT_PARENT: an empty string does not
			// survive an `in` filter, and the root was never found.
			.in("folder_id", folderIds.map(parentKey));
		if (error) return null;
		for (const row of (data ?? []) as Record<string, unknown>[]) {
			const at = ms(row.listed_at);
			if (at != null) out.set(folderOfKey(row.folder_id), at);
		}
		return out;
	} catch {
		return null;
	}
}

/**
 * HighLevel lists newest first and its ids begin with the time they were made,
 * so id order backwards is that order. Folders come first, as in a listing.
 */
function listingOrder(a: IndexedItem, b: IndexedItem): number {
	if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
	return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * The live children (folders and files) the index holds for a folder ("" is
 * the location's root), in listing order, or null when it could not be read.
 */
export async function readIndexedChildren(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	folderId: string,
): Promise<IndexedItem[] | null> {
	const out: IndexedItem[] = [];
	try {
		for (let from = 0; ; from += PAGE_ROWS) {
			const { data, error } = await supabase
				.from(INDEX)
				.select("file_id, type, name, title, url, size_bytes, content_type, extension, parent_id")
				.eq("user_id", scope.userId)
				.eq("provider", scope.provider)
				.eq("location_id", scope.locationId)
				.eq("parent_id", parentKey(folderId))
				.is("gone_at", null)
				.order("file_id")
				.range(from, from + PAGE_ROWS - 1);
			if (error) return null;
			const rows = (data ?? []) as Record<string, unknown>[];
			for (const row of rows) out.push(itemOf(row));
			if (rows.length < PAGE_ROWS) break;
		}
	} catch {
		return null;
	}
	return out.sort(listingOrder);
}

/**
 * When each folder of a storage was last listed whole (ms; "" is the root),
 * or null when that could not be read. A capped listing did not see the whole
 * folder, so it vouches for nothing here.
 */
async function readWholeListings(
	supabase: SupabaseClient,
	scope: FileIndexScope,
): Promise<Map<string, number> | null> {
	const listed = new Map<string, number>();
	const { data, error } = await supabase
		.from(LISTINGS)
		.select("folder_id, listed_at, capped")
		.eq("user_id", scope.userId)
		.eq("provider", scope.provider)
		.eq("location_id", scope.locationId)
		.limit(PAGE_ROWS);
	if (error) return null;
	for (const row of (data ?? []) as Record<string, unknown>[]) {
		const at = ms(row.listed_at);
		if (at != null && row.capped !== true) listed.set(folderOfKey(row.folder_id), at);
	}
	return listed;
}

/**
 * Every live file in a storage, when the index can vouch for the whole tree:
 * the root and every folder reached from it has a trusted listing. Null when
 * any of them does not (or the index could not be read), and the caller asks
 * HighLevel. A flat library needs only its root opened; no walk is made here.
 */
export async function readIndexedTreeFiles(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	opts: { now?: number; trustMs?: number } = {},
): Promise<IndexedItem[] | null> {
	const now = opts.now ?? Date.now();
	const { ok, meta } = await readWalkMeta(supabase, scope);
	if (!ok) return null;
	try {
		const listed = await readWholeListings(supabase, scope);
		if (!listed) return null;
		const trusted = (folderId: string) =>
			folderListingTrusted(listed.get(folderId) ?? null, meta, now, opts.trustMs);
		if (!trusted("")) return null;

		const rows: Record<string, unknown>[] = [];
		for (let from = 0; ; from += PAGE_ROWS) {
			const { data, error } = await supabase
				.from(INDEX)
				.select("file_id, type, name, title, url, size_bytes, content_type, extension, parent_id")
				.eq("user_id", scope.userId)
				.eq("provider", scope.provider)
				.eq("location_id", scope.locationId)
				.is("gone_at", null)
				.not("parent_id", "is", null)
				.order("file_id")
				.range(from, from + PAGE_ROWS - 1);
			if (error) return null;
			const page = (data ?? []) as Record<string, unknown>[];
			rows.push(...page);
			if (page.length < PAGE_ROWS) break;
		}
		const childrenOf = new Map<string, Record<string, unknown>[]>();
		for (const row of rows) {
			const parent = String(row.parent_id);
			const list = childrenOf.get(parent);
			if (list) list.push(row);
			else childrenOf.set(parent, [row]);
		}
		const files: IndexedItem[] = [];
		const visited = new Set<string>([ROOT_PARENT]);
		let frontier = [ROOT_PARENT];
		while (frontier.length > 0) {
			const next: string[] = [];
			for (const parent of frontier) {
				for (const row of childrenOf.get(parent) ?? []) {
					if (row.type !== "folder") {
						files.push(itemOf(row));
						continue;
					}
					const id = String(row.file_id);
					if (visited.has(id)) continue;
					if (!trusted(id)) return null;
					visited.add(id);
					next.push(id);
				}
			}
			frontier = next;
		}
		return files;
	} catch {
		return null;
	}
}

/* ------------------------------------------------------------------ */
/*  Name search                                                        */
/* ------------------------------------------------------------------ */

/**
 * The database function that finds names in one storage through a trigram
 * index on the lowered name.
 */
const NAME_SEARCH_FN = "provider_file_index_find_names";
/** A trigram is three characters: a shorter text cannot narrow the name index. */
export const NAME_SEARCH_MIN_CHARS = 3;
/**
 * Matches one name search reads from the database function. PostgREST returns
 * at most this many rows (max_rows), so this many means "maybe more", and
 * the search reads the tree as before.
 */
export const NAME_SEARCH_MAX_ROWS = 1000;
/** After the function was found missing (not migrated yet), how long before it is asked again. */
const NAME_SEARCH_RETRY_MS = 10 * 60_000;
let nameSearchMissingUntil = 0;

export function _resetNameSearchForTests(): void {
	nameSearchMissingUntil = 0;
}

function missingFunction(error: { code?: string; message?: string }): boolean {
	return (
		error.code === "PGRST202" ||
		error.code === "42883" ||
		/could not find the function|does not exist|schema cache/i.test(error.message ?? "")
	);
}

/**
 * The rows of a storage's live files whose lowered name holds `needle`, by
 * file id, from the database function. Null when it is not there, failed, or
 * matched too many for one read: the caller then matches every row itself.
 */
async function readNamedFileRows(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	needle: string,
	now: number,
): Promise<Record<string, unknown>[] | null> {
	try {
		const { data, error } = await supabase.rpc(NAME_SEARCH_FN, {
			p_user_id: scope.userId,
			p_provider: scope.provider,
			p_location_id: scope.locationId,
			p_query: needle,
			p_limit: NAME_SEARCH_MAX_ROWS,
		});
		if (error) {
			if (missingFunction(error)) nameSearchMissingUntil = now + NAME_SEARCH_RETRY_MS;
			return null;
		}
		const rows = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
		return rows.length >= NAME_SEARCH_MAX_ROWS ? null : rows;
	} catch {
		return null;
	}
}

/**
 * The folders of a storage's tree in the order readIndexedTreeFiles reaches
 * them (the root, ROOT_PARENT, first), when every one of them has a trusted
 * listing; null when one does not or the index could not be read. Only the
 * folder rows are read.
 */
async function readTrustedTreeOrder(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	opts: { now?: number; trustMs?: number },
): Promise<Map<string, number> | null> {
	const now = opts.now ?? Date.now();
	const { ok, meta } = await readWalkMeta(supabase, scope);
	if (!ok) return null;
	try {
		const listed = await readWholeListings(supabase, scope);
		if (!listed) return null;
		const trusted = (folderId: string) =>
			folderListingTrusted(listed.get(folderId) ?? null, meta, now, opts.trustMs);
		if (!trusted("")) return null;
		const childrenOf = new Map<string, string[]>();
		for (let from = 0; ; from += PAGE_ROWS) {
			const { data, error } = await supabase
				.from(INDEX)
				.select("file_id, parent_id")
				.eq("user_id", scope.userId)
				.eq("provider", scope.provider)
				.eq("location_id", scope.locationId)
				.eq("type", "folder")
				.is("gone_at", null)
				.not("parent_id", "is", null)
				.order("file_id")
				.range(from, from + PAGE_ROWS - 1);
			if (error) return null;
			const page = (data ?? []) as Record<string, unknown>[];
			for (const row of page) {
				const parent = String(row.parent_id);
				const list = childrenOf.get(parent);
				if (list) list.push(String(row.file_id));
				else childrenOf.set(parent, [String(row.file_id)]);
			}
			if (page.length < PAGE_ROWS) break;
		}
		const order = new Map<string, number>([[ROOT_PARENT, 0]]);
		let frontier = [ROOT_PARENT];
		while (frontier.length > 0) {
			const next: string[] = [];
			for (const parent of frontier) {
				for (const id of childrenOf.get(parent) ?? []) {
					if (order.has(id)) continue;
					if (!trusted(id)) return null;
					order.set(id, order.size);
					next.push(id);
				}
			}
			frontier = next;
		}
		return order;
	} catch {
		return null;
	}
}

/**
 * The live files of a storage whose name holds `query` (case ignored), in the
 * order readIndexedTreeFiles lists them, when the index can vouch for the
 * whole tree; null when it cannot, and the caller asks HighLevel.
 *
 * The answer is readIndexedTreeFiles' with the names matched, whichever way
 * it is reached: through the name index in the database
 * (provider_file_index_find_names) for a text of NAME_SEARCH_MIN_CHARS or
 * more, so only the folders and the matches are read; otherwise, or while
 * that function is not there yet, or when more match than one read returns,
 * by reading every file of the tree and matching here, as before.
 */
export async function findIndexedTreeFilesByName(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	query: string,
	opts: { now?: number; trustMs?: number } = {},
): Promise<IndexedItem[] | null> {
	const needle = query.toLowerCase();
	const matches = (file: IndexedItem) => file.name.toLowerCase().includes(needle);
	const everyFile = async () => {
		const files = await readIndexedTreeFiles(supabase, scope, opts);
		return files ? files.filter(matches) : null;
	};
	if (needle.length < NAME_SEARCH_MIN_CHARS || Date.now() < nameSearchMissingUntil) return everyFile();
	const order = await readTrustedTreeOrder(supabase, scope, opts);
	if (!order) return null;
	const named = await readNamedFileRows(supabase, scope, needle, Date.now());
	if (!named) return everyFile();
	// By the folder each file is in, in the order the tree reaches it; within a
	// folder by file id, as the database returned them (a stable sort keeps that).
	return named
		.filter((row) => order.has(String(row.parent_id)))
		.map((row, at) => ({ row, at, folder: order.get(String(row.parent_id)) as number }))
		.sort((a, b) => a.folder - b.folder || a.at - b.at)
		.map(({ row }) => itemOf(row))
		.filter(matches);
}

/**
 * Save what one folder listing returned. Each child is written with that
 * folder as its parent, whatever HighLevel said (it leaves `parentId` off some
 * real children). With `confirm`, children the listing did not return are
 * marked gone and the folder is noted as listed; without it rows are only
 * added to. Never throws.
 */
export async function writeFolderListing(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	listing: {
		folderId: string;
		items: readonly Record<string, unknown>[];
		listStart: number;
		confirm: boolean;
		/**
		 * The folder holds more than one listing reads. It is still noted as
		 * listed (asking again would return the same), but no child is marked
		 * gone, since the listing did not see them all.
		 */
		capped?: boolean;
	},
): Promise<boolean> {
	const seenIso = new Date(listing.listStart).toISOString();
	const parent = parentKey(listing.folderId);
	try {
		const rows: Record<string, unknown>[] = [];
		const seen = new Set<string>();
		for (const item of listing.items) {
			const row = rowOf(scope, { ...item, parentId: parent }, seenIso);
			if (!row || seen.has(row.file_id as string)) continue;
			seen.add(row.file_id as string);
			rows.push(row);
		}
		for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
			const { error } = await supabase
				.from(INDEX)
				.upsert(rows.slice(i, i + WRITE_CHUNK), { onConflict: "user_id,provider,location_id,file_id" });
			if (error) {
				if (!/does not exist|schema cache/i.test(error.message)) {
					console.warn("[file-index] folder write failed:", error.message);
				}
				return false;
			}
		}
		if (!listing.confirm) return true;
		if (listing.capped) {
			return noteFoldersListed(
				supabase,
				scope,
				[{ folderId: listing.folderId, items: rows.length, capped: true }],
				listing.listStart,
			);
		}
		const goneError = await markUnseenGone(supabase, scope, { seenIso, seen, parents: [parent] });
		if (goneError) {
			console.warn("[file-index] marking gone children failed:", goneError);
			return false;
		}
		return noteFoldersListed(supabase, scope, [{ folderId: listing.folderId, items: rows.length }], listing.listStart);
	} catch (err) {
		console.warn("[file-index] folder write failed:", err instanceof Error ? err.message : err);
		return false;
	}
}

/**
 * Note that these folders were each listed whole by a listing that began at
 * `listStart`. A walk calls this for every folder it read; its own write has
 * already saved the children. Never throws.
 */
export async function noteFoldersListed(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	folders: readonly { folderId: string; items?: number; capped?: boolean }[],
	listStart: number,
): Promise<boolean> {
	if (folders.length === 0) return true;
	const listedIso = new Date(listStart).toISOString();
	try {
		const rows = folders.map((f) => ({
			user_id: scope.userId,
			provider: scope.provider,
			location_id: scope.locationId,
			folder_id: parentKey(f.folderId),
			listed_at: listedIso,
			items: f.items ?? null,
			capped: f.capped === true,
		}));
		for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
			const { error } = await supabase
				.from(LISTINGS)
				.upsert(rows.slice(i, i + WRITE_CHUNK), { onConflict: "user_id,provider,location_id,folder_id" });
			if (error) {
				if (!/does not exist|schema cache/i.test(error.message)) {
					console.warn("[file-index] folder note failed:", error.message);
				}
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * After a walk that could not confirm the whole tree: the folders it did list
 * whole lose the children it did not see there. Never throws.
 */
export async function markUnseenChildrenGone(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	folderIds: string[],
	listStart: number,
	seenIds: Iterable<string> = [],
): Promise<void> {
	const seenIso = new Date(listStart).toISOString();
	const seen = new Set(seenIds);
	for (let i = 0; i < folderIds.length; i += 80) {
		const error = await markUnseenGone(supabase, scope, {
			seenIso,
			seen,
			parents: folderIds.slice(i, i + 80).map(parentKey),
		});
		if (error) {
			console.warn("[file-index] marking gone children failed:", error);
			return;
		}
	}
}

/**
 * Mark gone the live rows older than this walk or listing that it did not see
 * (only under `parents`, when given). Returns an error message, or null.
 *
 * "Older" alone is not "not seen": two walks of one storage can overlap, and
 * the slower one's upsert writes its earlier seen_at over the faster one's.
 * The faster one then found every row older than itself and marked the whole
 * tree gone (780 rows of a My Files at 2026-11-19 01:59, all still in
 * HighLevel). A row this walk saw is never marked gone by it.
 */
async function markUnseenGone(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	opts: { seenIso: string; seen: ReadonlySet<string>; parents?: string[] },
): Promise<string | null> {
	try {
		const unseen: string[] = [];
		for (let from = 0; ; from += PAGE_ROWS) {
			let q = supabase
				.from(INDEX)
				.select("file_id")
				.eq("user_id", scope.userId)
				.eq("provider", scope.provider)
				.eq("location_id", scope.locationId);
			if (opts.parents) q = q.in("parent_id", opts.parents);
			const { data, error } = await q
				.is("gone_at", null)
				.lt("seen_at", opts.seenIso)
				.order("file_id")
				.range(from, from + PAGE_ROWS - 1);
			if (error) return error.message;
			const rows = (data ?? []) as Record<string, unknown>[];
			for (const row of rows) {
				const id = str(row.file_id);
				if (id && !opts.seen.has(id)) unseen.push(id);
			}
			if (rows.length < PAGE_ROWS) break;
		}
		const goneIso = new Date().toISOString();
		for (let i = 0; i < unseen.length; i += 200) {
			const { error } = await supabase
				.from(INDEX)
				.update({ gone_at: goneIso })
				.eq("user_id", scope.userId)
				.eq("provider", scope.provider)
				.eq("location_id", scope.locationId)
				.in("file_id", unseen.slice(i, i + 200))
				.is("gone_at", null)
				.lt("seen_at", opts.seenIso);
			if (error) return error.message;
		}
		return null;
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
}

/**
 * True when the index holds this file or folder, live, for this person's
 * storage. Rows there only ever come from listings of their own tree, so a
 * yes is a yes. A no proves nothing: only HighLevel can say no.
 */
export async function indexHolds(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	id: string,
	type: "file" | "folder",
): Promise<boolean> {
	if (!id || !scope.userId) return false;
	try {
		const { data, error } = await supabase
			.from(INDEX)
			.select("file_id")
			.eq("user_id", scope.userId)
			.eq("provider", scope.provider)
			.eq("location_id", scope.locationId)
			.eq("file_id", id)
			.eq("type", type)
			.is("gone_at", null)
			.limit(1);
		return !error && (data?.length ?? 0) > 0;
	} catch {
		return false;
	}
}

/**
 * One live file of a scope, as its listing had it: its address and type. Null
 * when the scope has no such file. Throws when the index cannot be read.
 */
export async function indexedFile(
	supabase: SupabaseClient,
	scope: FileIndexScope,
	id: string,
): Promise<{ url: string | null; contentType: string } | null> {
	if (!id || !scope.userId) return null;
	const { data, error } = await supabase
		.from(INDEX)
		.select("url, content_type")
		.eq("user_id", scope.userId)
		.eq("provider", scope.provider)
		.eq("location_id", scope.locationId)
		.eq("file_id", id)
		.eq("type", "file")
		.is("gone_at", null)
		.limit(1);
	if (error) throw new Error(`the file index could not be read: ${error.message}`);
	const row = (data ?? [])[0] as { url?: unknown; content_type?: unknown } | undefined;
	return row ? { url: fetchableUrl(row.url), contentType: typeof row.content_type === "string" ? row.content_type : "" } : null;
}

/* ------------------------------------------------------------------ */
/*  Files selected into a pipeline or project                          */
/* ------------------------------------------------------------------ */

/** Providers whose files have a lasting URL we can keep. */
const URL_PROVIDERS = ["HighLevel", "SharedStorage"] as const;

function selectionEntries(raw: unknown): Record<string, unknown>[] {
	if (!raw || typeof raw !== "object") return [];
	const list = Array.isArray(raw) ? raw : Object.values(raw as Record<string, unknown>);
	return list.filter((e): e is Record<string, unknown> => !!e && typeof e === "object");
}

/**
 * The entries of `next` that are HighLevel files from a person's own location
 * and are new or have a new address compared with `previous`. A save sends the
 * whole selection each time; only the difference is worth a write.
 */
export function selectionRowsToIndex(
	userId: string,
	next: unknown,
	previous?: unknown,
	seenIso = new Date().toISOString(),
): Record<string, unknown>[] {
	const before = new Map<string, string>();
	for (const e of selectionEntries(previous)) {
		if (e.provider === "HighLevel") before.set(`${str(e.sourceId)}::${str(e.fileId)}`, str(e.url));
	}
	const rows: Record<string, unknown>[] = [];
	const seen = new Set<string>();
	for (const e of selectionEntries(next)) {
		if (e.provider !== "HighLevel") continue;
		const fileId = str(e.fileId);
		const locationId = str(e.sourceId);
		const url = str(e.url);
		if (!fileId || !locationId || locationId === "HighLevel" || !/^https?:\/\//i.test(url)) continue;
		const key = `${locationId}::${fileId}`;
		if (seen.has(key) || before.get(key) === url) continue;
		seen.add(key);
		rows.push({
			user_id: userId,
			provider: "HighLevel",
			location_id: locationId,
			file_id: fileId,
			type: "file",
			name: str(e.name).slice(0, 1000),
			url,
			...(str(e.contentType) ? { content_type: str(e.contentType) } : {}),
			seen_at: seenIso,
			gone_at: null,
		});
	}
	return rows;
}

/**
 * Keep the address of every HighLevel file a person adds to a pipeline or a
 * project, so later lookups (a collaborator's view, a job, a link) read our
 * record and never ask HighLevel. Returns how many rows were written. Never
 * throws.
 */
export async function indexSelectedFiles(
	supabase: SupabaseClient,
	userId: string,
	next: unknown,
	previous?: unknown,
): Promise<number> {
	if (!userId) return 0;
	try {
		const rows = selectionRowsToIndex(userId, next, previous);
		for (let i = 0; i < rows.length; i += WRITE_CHUNK) {
			const { error } = await supabase
				.from(INDEX)
				.upsert(rows.slice(i, i + WRITE_CHUNK), { onConflict: "user_id,provider,location_id,file_id" });
			if (error) {
				if (!/does not exist|schema cache/i.test(error.message)) {
					console.warn("[file-index] selection write failed:", error.message);
				}
				return 0;
			}
		}
		return rows.length;
	} catch {
		return 0;
	}
}

/**
 * Whether a row's address came from a listing of the storage itself: a walk
 * or a folder listing of My Files (SharedStorage rows, whoever's), or our own
 * listing of a HighLevel location (LOCATION_INDEX_USER, written only with
 * that location's own token). A pipeline selection's row holds the address
 * the browser sent with the selection, so it is not one of these.
 */
function listedAddress(row: Record<string, unknown>): boolean {
	return row.provider === "SharedStorage" || (row.provider === "HighLevel" && row.user_id === LOCATION_INDEX_USER);
}

function fetchableUrl(value: unknown): string | null {
	return typeof value === "string" && /^https?:\/\//i.test(value) ? value : null;
}

/** Rows one lookup of a single file reads: one per account that listed or selected it. */
const URL_ROWS_PER_FILE = 50;

/**
 * The newest address we hold for a file: a listing's first, else whoever's
 * selection row is newest (the file is the same object for everyone who can
 * reach it). Callers check access first.
 */
export async function indexedFileUrl(supabase: SupabaseClient, fileId: string): Promise<string | null> {
	if (!fileId) return null;
	try {
		const { data, error } = await supabase
			.from(INDEX)
			.select("user_id, provider, url, seen_at")
			.eq("file_id", fileId)
			.in("provider", [...URL_PROVIDERS])
			.eq("type", "file")
			.is("gone_at", null)
			.order("seen_at", { ascending: false })
			.limit(URL_ROWS_PER_FILE);
		if (error) return null;
		const rows = ((data ?? []) as Record<string, unknown>[]).filter((row) => fetchableUrl(row.url));
		const row = rows.find(listedAddress) ?? rows[0];
		return row ? fetchableUrl(row.url) : null;
	} catch {
		return null;
	}
}

/** File ids per `.in()` read of the index, so request URLs stay short. */
const URL_IDS_PER_READ = 100;
/** Reads of the index one lookup has in flight at once. */
const URL_READS_AT_ONCE = 4;

/**
 * The address our own listings last saw for each of these files (C1e): the
 * newest live row a walk or a folder listing wrote, never one a selection
 * wrote (listedAddress). A file with none is left out, and the caller keeps
 * the address it had. Never throws: a read that fails leaves its files out.
 */
export async function indexedFileUrls(
	supabase: SupabaseClient,
	fileIds: Iterable<string>,
): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	const newest = new Map<string, number>();
	const ids = [...new Set([...fileIds].filter((id) => typeof id === "string" && id !== ""))];
	const chunks: string[][] = [];
	for (let i = 0; i < ids.length; i += URL_IDS_PER_READ) chunks.push(ids.slice(i, i + URL_IDS_PER_READ));
	const readChunk = async (chunk: string[]) => {
		try {
			// Only the listings' rows (about one per file), so the selections of
			// many accounts cannot push them past one read's rows.
			const { data, error } = await supabase
				.from(INDEX)
				.select("user_id, provider, file_id, url, seen_at")
				.in("file_id", chunk)
				.in("provider", [...URL_PROVIDERS])
				.or(`provider.eq.SharedStorage,user_id.eq.${LOCATION_INDEX_USER}`)
				.eq("type", "file")
				.is("gone_at", null);
			if (error) return;
			for (const row of (data ?? []) as Record<string, unknown>[]) {
				const url = fetchableUrl(row.url);
				if (!url || !listedAddress(row)) continue;
				const id = str(row.file_id);
				const at = ms(row.seen_at) ?? 0;
				if (out.has(id) && (newest.get(id) ?? 0) >= at) continue;
				out.set(id, url);
				newest.set(id, at);
			}
		} catch {
			// Left out: the caller keeps the address it had.
		}
	};
	for (let i = 0; i < chunks.length; i += URL_READS_AT_ONCE) {
		await Promise.all(chunks.slice(i, i + URL_READS_AT_ONCE).map(readChunk));
	}
	return out;
}

/**
 * These files with the address of each HighLevel or My Files one replaced by
 * the one our own listings last saw (indexedFileUrls), where we hold one; the
 * rest keep theirs. Only for files the caller has already checked it may
 * open: the address is the file's, whatever the caller sent. Never throws.
 */
export async function withIndexedUrls<T extends { provider?: string | null; fileId?: string | null; url?: string | null }>(
	supabase: SupabaseClient,
	files: T[],
	lookup: typeof indexedFileUrls = indexedFileUrls,
): Promise<T[]> {
	const ids = files
		.filter((f) => f.fileId && (URL_PROVIDERS as readonly string[]).includes(String(f.provider)))
		.map((f) => String(f.fileId));
	if (ids.length === 0) return files;
	const urls = await lookup(supabase, ids);
	if (urls.size === 0) return files;
	return files.map((f) => {
		if (!(URL_PROVIDERS as readonly string[]).includes(String(f.provider))) return f;
		const url = urls.get(String(f.fileId ?? ""));
		return url && url !== f.url ? { ...f, url } : f;
	});
}
