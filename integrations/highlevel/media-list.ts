/**
 * List one HighLevel media folder, folders + files, every page.
 *
 * `/medias/files` needs an explicit `type` (folder vs file) or it 422s, and it
 * pages at 100. A UI that asks for one page therefore hides everything after
 * the hundredth photo. GHL also omits `parentId` on some children of the folder
 * we just queried — treating that as "not in this folder" dropped real files.
 *
 * Search (`query`) is the opposite: GHL ignores `parentId` once a query is set,
 * so missing-parent rows must stay out.
 */

const GHL_API_BASE =
	process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
const MEDIAS_API_VERSION = "2021-07-28";

/** HighLevel's documented page size for GET /medias/files. */
export const GHL_MEDIA_PAGE = 100;
/**
 * The page size listings ask for. HighLevel answers 1,000 rows in one call
 * (measured 2026-11-17: 2,351 files in three calls, and paging past offset
 * 2,000 works), so a folder costs a tenth of the calls 100 a page did. A
 * refusal of this size falls back to {@link GHL_MEDIA_PAGE}.
 */
export const GHL_MEDIA_BIG_PAGE = 1000;
/** 50 × 1,000 files + as many folders in one folder. Past this a listing is `capped`. */
export const GHL_MEDIA_MAX_PAGES = 50;
/** Pages read at the small size after a refusal of the large one. */
const GHL_MEDIA_MAX_SMALL_PAGES = 20;

export type GhlMediaRaw = Record<string, unknown>;

export type GhlListedItem = {
	id: string;
	type: "folder" | "file";
	name: string;
	title?: string;
	url: string;
	size: number;
	contentType: string;
	extension?: string;
	parentId: string | null;
};

export function ghlMediaId(item: GhlMediaRaw): string {
	return String(item.id || item._id || "");
}

export function ghlMediaParentId(item: { parentId?: unknown }): string | null {
	const raw = item.parentId;
	if (raw == null || raw === "") return null;
	return String(raw);
}

/** The one HighLevel location every account's My Files lives in. */
import { isSharedGhlLocation, requireSharedGhlLocationId, sharedGhlLocationId } from "@/lib/ghl/shared-location";

export { isSharedGhlLocation, requireSharedGhlLocationId, sharedGhlLocationId };

const USER_ROOT_NAME =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?: \(\d+\))?$/i;

/** The folder that holds the files of the site's own pages (./site-files.ts). No account's. */
export const SITE_FILES_FOLDER = "Action Editor site files";

/**
 * A parentless folder in the shared location whose name is another account's
 * root (the user id, or a HighLevel duplicate like "{user id} (0)"), the
 * shared campaign bucket or the site's own files. Those are not children of the folder we listed. A
 * folder HighLevel forgot to tag — "Course videos", "source-files" — is the
 * caller's own and stays.
 */
export function isForeignSharedRootName(name: string): boolean {
	const trimmed = name.trim();
	if (!trimmed) return true;
	if (trimmed.toLowerCase() === "campaigns") return true;
	if (trimmed.startsWith(SITE_FILES_FOLDER)) return true;
	return USER_ROOT_NAME.test(trimmed);
}

/**
 * Which of this person's folders in the shared location to open.
 *
 * 0 is the folder named with their user id. 1, 2, … are HighLevel duplicates
 * it created as "{user id} (0)", "{user id} (1)" when a second folder was
 * added with the same name. Anything else is not their folder.
 */
export function sharedUserFolderRank(
	name: string,
	userId: string,
): number | null {
	const trimmed = name.trim();
	const id = userId.trim();
	if (!id) return null;
	if (trimmed === id) return 0;
	const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`^${escaped} \\((\\d+)\\)$`).exec(trimmed);
	if (!match) return null;
	const copy = Number(match[1]);
	if (!Number.isInteger(copy) || copy < 0) return null;
	return copy + 1;
}

/**
 * Does this row belong to the folder we asked HighLevel to list?
 *
 * `listedParentId` empty = location root (only parentless rows).
 * `querySet` = a search, which HighLevel does not scope by folder.
 *
 * A parentless row in a parentId listing is kept: GHL omits parentId on some
 * real children, files and folders. In the shared location a parentless folder
 * that is another account's root is still dropped, so one user does not walk
 * into another's My Files.
 */
export function isGhlListedChild(
	item: {
		id?: unknown;
		_id?: unknown;
		parentId?: unknown;
		type?: unknown;
		name?: unknown;
	},
	listedParentId: string,
	querySet = false,
	sharedLocation = false,
): boolean {
	const id = ghlMediaId(item);
	if (!id) return false;
	if (listedParentId && id === listedParentId) return false;
	const parent = ghlMediaParentId(item);
	const isFolder = item.type === "folder";
	if (listedParentId) {
		if (parent == null) {
			if (querySet) return false;
			if (
				isFolder &&
				sharedLocation &&
				isForeignSharedRootName(String(item.name ?? ""))
			) {
				return false;
			}
			return true;
		}
		return parent === listedParentId;
	}
	return parent == null;
}

export function mapGhlMediaItem(f: GhlMediaRaw): GhlListedItem {
	const name = String(f.name || "");
	const title = String(f.title || "");
	const url = String(f.url || "");
	const named = /\.[a-z0-9]+$/i.test(name) ? name : title || name || "Untitled";
	const extension = f.extension ? String(f.extension) : undefined;
	return {
		id: ghlMediaId(f),
		type: f.type === "folder" ? "folder" : "file",
		name: named,
		title: title || undefined,
		url,
		size: typeof f.size === "number" ? f.size : Number(f.size) || 0,
		contentType: String(f.contentType || f.mimeType || ""),
		extension,
		parentId: ghlMediaParentId(f),
	};
}

function mediaHeaders(token: string): HeadersInit {
	return {
		Accept: "application/json",
		Authorization: `Bearer ${token}`,
		Version: MEDIAS_API_VERSION,
	};
}

function listUrl(opts: {
	locationId: string;
	parentId: string;
	foldersOnly: boolean;
	offset: number;
	limit: number;
	query?: string;
}): URL {
	const url = new URL(`${GHL_API_BASE}/medias/files`);
	url.searchParams.set("altType", "location");
	url.searchParams.set("altId", opts.locationId);
	url.searchParams.set("type", opts.foldersOnly ? "folder" : "file");
	url.searchParams.set("offset", String(opts.offset));
	url.searchParams.set("limit", String(opts.limit));
	url.searchParams.set("sortBy", "createdAt");
	url.searchParams.set("sortOrder", "desc");
	if (opts.parentId) url.searchParams.set("parentId", opts.parentId);
	if (opts.query) url.searchParams.set("query", opts.query);
	return url;
}

async function fetchGhlKindPages(opts: {
	token: string;
	locationId: string;
	parentId: string;
	foldersOnly: boolean;
	query?: string;
	/** For tests. */
	fetcher?: typeof fetch;
}): Promise<{ items: GhlListedItem[]; error?: string; capped?: boolean }> {
	const items: GhlListedItem[] = [];
	const seen = new Set<string>();
	const send = opts.fetcher ?? fetch;
	let pageSize = GHL_MEDIA_BIG_PAGE;
	let maxPages = GHL_MEDIA_MAX_PAGES;
	let offset = 0;
	for (let page = 0; ; page++) {
		// Every page so far was full: there may be more than we read.
		if (page >= maxPages) return { items, capped: true };
		const res = await send(
			listUrl({
				locationId: opts.locationId,
				parentId: opts.parentId,
				foldersOnly: opts.foldersOnly,
				offset,
				limit: pageSize,
				query: opts.query,
			}).toString(),
			{ headers: mediaHeaders(opts.token) },
		);
		if (!res.ok && page === 0 && pageSize > GHL_MEDIA_PAGE && (res.status === 400 || res.status === 422)) {
			// The large page was refused: read at the documented size instead.
			pageSize = GHL_MEDIA_PAGE;
			maxPages = GHL_MEDIA_MAX_SMALL_PAGES + 1;
			continue;
		}
		if (!res.ok) {
			const kind = opts.foldersOnly ? "folders" : "files";
			return {
				items,
				error: `GHL ${kind} listing failed (${res.status})`,
			};
		}
		const data = (await res.json()) as { files?: unknown; medias?: unknown; count?: unknown };
		const raw = (data.files ?? data.medias ?? []) as GhlMediaRaw[];
		let added = 0;
		for (const row of raw) {
			const mapped = mapGhlMediaItem(row);
			if (!mapped.id || seen.has(mapped.id)) continue;
			seen.add(mapped.id);
			items.push(mapped);
			added++;
		}
		offset += raw.length;
		if (raw.length < pageSize || added === 0) break;
		// HighLevel says how many files there are: a full last page needs no empty one after it.
		if (typeof data.count === "number" && offset >= data.count) break;
	}
	return { items };
}

/** One kind's pages, exported for tests of the paging itself. */
export const fetchGhlKindPagesForTest = fetchGhlKindPages;

export type GhlFolderListResult = {
	items: GhlListedItem[];
	total: number;
	error?: string;
	/** True when a kind filled every page we read, so items may be missing. */
	capped?: boolean;
};

/**
 * Every child of `parentId` (or the location root when it is empty), folders
 * first. Callers that still page can slice `items`.
 *
 * Never pass `query` for the shared My Files location: HighLevel ignores
 * `parentId` once a query is set and returns other users' files.
 */
export async function listGhlFolderChildren(opts: {
	token: string;
	locationId: string;
	parentId: string;
	query?: string;
	/** Default both. Folder-only is for ancestry checks. */
	kinds?: Array<"file" | "folder">;
}): Promise<GhlFolderListResult> {
	const query = opts.query?.trim() || "";
	const querySet = query.length > 0;
	const wantFolders = !opts.kinds || opts.kinds.includes("folder");
	const wantFiles = !opts.kinds || opts.kinds.includes("file");
	const emptyKind: { items: GhlListedItem[]; error?: string; capped?: boolean } = { items: [] };
	const [folders, files] = await Promise.all([
		wantFolders
			? fetchGhlKindPages({
					...opts,
					foldersOnly: true,
					query: query || undefined,
				})
			: Promise.resolve(emptyKind),
		wantFiles
			? fetchGhlKindPages({
					...opts,
					foldersOnly: false,
					query: query || undefined,
				})
			: Promise.resolve(emptyKind),
	]);

	if (folders.error && files.error) {
		return { items: [], total: 0, error: files.error };
	}

	const seen = new Set<string>();
	const items: GhlListedItem[] = [];
	for (const it of [...folders.items, ...files.items]) {
		if (!it.id || seen.has(it.id)) continue;
		if (
			!isGhlListedChild(
				it,
				opts.parentId,
				querySet,
				opts.locationId === sharedGhlLocationId(),
			)
		)
			continue;
		seen.add(it.id);
		items.push(it);
	}

	return {
		items,
		total: items.length,
		error: folders.error || files.error,
		...(folders.capped || files.capped ? { capped: true } : {}),
	};
}

/**
 * True when `folderId` is the caller's root or a folder under it.
 *
 * Used before listing a client-supplied `parent_id` so one user cannot open
 * another user's My Files folder by guessing its id.
 */
export async function isFolderInGhlTree(opts: {
	token: string;
	locationId: string;
	rootFolderId: string;
	folderId: string;
	maxDepth?: number;
}): Promise<boolean> {
	const folderId = opts.folderId.trim();
	const rootFolderId = opts.rootFolderId.trim();
	if (!folderId || folderId === rootFolderId) return true;
	const visited = new Set<string>([rootFolderId]);
	let frontier = [rootFolderId];
	const maxDepth = opts.maxDepth ?? 4;
	for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
		const pages = await Promise.all(
			frontier.map((parentId) =>
				listGhlFolderChildren({
					token: opts.token,
					locationId: opts.locationId,
					parentId,
					kinds: ["folder"],
				}),
			),
		);
		const next: string[] = [];
		for (const listed of pages) {
			for (const item of listed.items) {
				if (item.type !== "folder") continue;
				if (item.id === folderId) return true;
				if (!visited.has(item.id)) {
					visited.add(item.id);
					next.push(item.id);
				}
			}
		}
		frontier = next;
	}
	return false;
}

/**
 * True when `fileId` is listed inside the caller's folder tree.
 *
 * A parentless file counts only for the folder we just asked HighLevel to
 * list — the same rule as browsing. A file whose parentId points somewhere
 * else does not, so a guessed id cannot ride along on a parentless leak.
 */
export async function isFileInGhlTree(opts: {
	token: string;
	locationId: string;
	rootFolderId: string;
	fileId: string;
	/** When the caller is looking at a folder, check that folder first. */
	currentFolderId?: string | null;
	maxDepth?: number;
}): Promise<boolean> {
	const fileId = opts.fileId.trim();
	const rootFolderId = opts.rootFolderId.trim();
	if (!fileId || !rootFolderId) return false;

	const listedHere = async (folderId: string): Promise<boolean> => {
		const listed = await listGhlFolderChildren({
			token: opts.token,
			locationId: opts.locationId,
			parentId: folderId,
			kinds: ["file"],
		});
		return listed.items.some(
			(item) =>
				item.type === "file" &&
				item.id === fileId &&
				(item.parentId == null || item.parentId === folderId),
		);
	};

	const hinted = opts.currentFolderId?.trim() || "";
	if (hinted) {
		const inTree =
			hinted === rootFolderId ||
			(await isFolderInGhlTree({
				token: opts.token,
				locationId: opts.locationId,
				rootFolderId,
				folderId: hinted,
				maxDepth: opts.maxDepth,
			}));
		if (!inTree) return false;
		return listedHere(hinted);
	}

	if (await listedHere(rootFolderId)) return true;
	const visited = new Set<string>([rootFolderId]);
	let frontier = [rootFolderId];
	const maxDepth = opts.maxDepth ?? 4;
	for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
		const pages = await Promise.all(
			frontier.map((parentId) =>
				listGhlFolderChildren({
					token: opts.token,
					locationId: opts.locationId,
					parentId,
					kinds: ["folder"],
				}),
			),
		);
		const next: string[] = [];
		for (const listed of pages) {
			for (const item of listed.items) {
				if (item.type !== "folder" || visited.has(item.id)) continue;
				visited.add(item.id);
				if (await listedHere(item.id)) return true;
				next.push(item.id);
			}
		}
		frontier = next;
	}
	return false;
}

/** How long a checked My Files folder id is used without listing the location's root again. */
export const SHARED_FOLDER_TRUST_MS = 6 * 60 * 60 * 1000;

/**
 * True when the folder a root listing picked for a person may be used as it
 * is. `GHL_SHARED_FOLDER_TRUST_MS=0` turns this off (every call lists again).
 */
export function sharedFolderCheckTrusted(
	checkedAt: number | null,
	now: number,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (checkedAt == null) return false;
	const raw = Number(env.GHL_SHARED_FOLDER_TRUST_MS);
	const trustMs = Number.isFinite(raw) && raw >= 0 && env.GHL_SHARED_FOLDER_TRUST_MS?.trim() ? raw : SHARED_FOLDER_TRUST_MS;
	return trustMs > 0 && now - checkedAt >= 0 && now - checkedAt < trustMs;
}
