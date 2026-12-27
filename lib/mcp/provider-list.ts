/**
 * lib/mcp/provider-list.ts — List a live provider folder from the server.
 *
 * The browse *routes* (`/api/ghl/media/browse`,
 * `/api/ghl/media/browse-shared`) are cookie-authed and carry UI-specific
 * behaviour: pagination the browser drives, search, and a self-heal for a deleted
 * shared root. A bulk-add tool needs none of that, and it cannot call them
 * anyway — an MCP request has an API key, not a browser session.
 *
 * What it does need is the same tokens, which live in Supabase keyed by user, not
 * in the browser. So this module talks to each provider directly with the same
 * helpers the routes use, and returns one item shape across all three:
 * `{ id, type, name, size, contentType, url }` with `type: "folder" | "file"` —
 * matching the `{ items }` payload the routes already return, so nothing has to
 * learn a second convention.
 */

import { listHighLevelFolder, moveHighLevelFile } from "@/integrations/highlevel";
import { getValidLocationToken } from "@/lib/ghl";
import {
	fileInTreeThroughIndex,
	folderInTreeThroughIndex,
	locationFolderScope,
	sharedFolderScope,
} from "@/integrations/highlevel";
import type { FileIndexScope } from "@/lib/storage/provider-file-index";
import { sharedStorageDestination } from "@/lib/source/file-move";
import { type AccountMyFiles, type MyFilesItem, myFilesStoreFor } from "@/lib/storage/account";
import { getServiceSupabase } from "@/lib/supabase/service";
import { ensureGhlUserFolder, listSharedUserFolderCopies } from "@/integrations/highlevel";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";

/** The providers a source can be browsed from. PascalCase, as MCP already uses. */
export const LIVE_PROVIDERS = ["HighLevel", "SharedStorage"] as const;
export type LiveProvider = (typeof LIVE_PROVIDERS)[number];

export function isLiveProvider(v: string): v is LiveProvider {
	return (LIVE_PROVIDERS as readonly string[]).includes(v);
}

export interface ProviderItem {
	id: string;
	type: "folder" | "file";
	name: string;
	/** Bytes, when the provider reports them. */
	size?: number;
	contentType?: string;
	/** Fetchable URL, when the listing carries one. */
	url?: string;
	parentId?: string | null;
}

type Supabase = ReturnType<typeof getServiceSupabase>;


export class ProviderListError extends Error {
	status: number;
	constructor(message: string, status = 502) {
		super(message);
		this.status = status;
	}
}

// ── HighLevel / SharedStorage ────────────────────────────────────────────────

/**
 * GHL's /medias/files requires an explicit `type`, so folders and files are two
 * calls that get merged — omitting it answers 422. Every page is walked so a
 * folder with more than 100 photos is not silently truncated.
 */
async function listGhlFolder(
	token: string,
	locationId: string,
	parentId: string,
	/**
	 * Which index answers: set for a folder browse, which then asks HighLevel
	 * only when the index cannot be trusted. A person's My Files
	 * (sharedFolderScope) only for a folder checked to be theirs; any other
	 * listing of a location, the shared one included, the location's own
	 * (locationFolderScope), as app/api/ghl/media/browse writes it.
	 */
	index?: { supabase: Supabase; scope: FileIndexScope; fresh?: boolean },
): Promise<ProviderItem[]> {
	const listed = await listHighLevelFolder(token, locationId, parentId, index);
	if (listed.error && listed.items.length === 0) {
		throw new ProviderListError("HighLevel listing failed");
	}
	return listed.items.map((it) => ({
		id: it.id,
		type: it.type,
		name: it.name,
		size: it.size || undefined,
		contentType: it.contentType || undefined,
		url: it.url || undefined,
		parentId: it.parentId,
	}));
}

async function ghlLocationToken(
	supabase: Supabase,
	userId: string,
	locationId: string,
): Promise<string> {
	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);
	const connIds = (access ?? []).map((a) => a.connection_id as string);
	if (connIds.length === 0) {
		throw new ProviderListError(
			"No HighLevel connections for this account",
			404,
		);
	}
	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", locationId)
		.in("connection_id", connIds)
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();
	if (!loc) {
		throw new ProviderListError("Location not found or not accessible", 404);
	}
	return getValidLocationToken(loc.id as string);
}

async function sharedLocationToken(supabase: Supabase): Promise<string> {
	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", requireSharedGhlLocationId())
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();
	if (!loc)
		throw new ProviderListError("Shared storage is not configured", 500);
	return getValidLocationToken(loc.id as string);
}

// ── Public API ───────────────────────────────────────────────────────────────

export interface ListFolderOptions {
	userId: string;
	provider: LiveProvider;
	/** Location id (HighLevel); ignored for SharedStorage. */
	sourceId?: string;
	/** Folder to list; the provider's own root when omitted. */
	folderId?: string;
	supabase?: Supabase;
	/** Ask the provider now, whatever our own index of the folder says. */
	fresh?: boolean;
	/**
	 * Set only by a walk, for a folder it reached by listing one that was
	 * already checked: a child of the caller's folder is the caller's.
	 */
	reachedFromChecked?: boolean;
}

/** Thrown for a My Files folder id that is not in the caller's own tree. */
export const NOT_YOUR_FOLDER =
	"That folder is not in your My Files. Files someone shared with you are added one at a time (they are shared as files, not folders).";

type SharedFolderCheckDeps = {
	copies?: typeof listSharedUserFolderCopies;
	inTree?: typeof folderInTreeThroughIndex;
};

/**
 * True when `folderId` is this person's My Files folder, a HighLevel duplicate
 * of it, or a folder under either. Every account's folder sits in the one
 * shared location, and HighLevel lists whichever id it is handed, so this is
 * the only thing between a guessed id and another account's files.
 *
 * Nothing else in that location is a folder a person may list: sharing is per
 * file (media_shares). The old "campaigns" folder there holds the retired
 * campaign media and is listed by no one.
 */
export async function sharedFolderIsCallers(
	opts: { supabase: Supabase; userId: string; token: string; rootFolderId: string; folderId: string },
	deps: SharedFolderCheckDeps = {},
): Promise<boolean> {
	const folderId = opts.folderId.trim();
	if (!folderId || folderId === opts.rootFolderId) return true;
	const copies = await (deps.copies ?? listSharedUserFolderCopies)(opts.token, opts.userId, opts.rootFolderId);
	if (copies.includes(folderId)) return true;
	const inTree = deps.inTree ?? folderInTreeThroughIndex;
	for (const rootFolderId of [opts.rootFolderId, ...copies]) {
		const ok = await inTree({
			supabase: opts.supabase,
			scope: sharedFolderScope(opts.userId),
			token: opts.token,
			rootFolderId,
			folderId,
		});
		if (ok) return true;
	}
	return false;
}

/**
 * The person's My Files browser when HighLevel does not hold it: the folder
 * they chose for their uploads, or an install whose My Files is another store.
 * Null for HighLevel, which keeps the code below (its own index and tree checks).
 */
async function otherMyFiles(userId: string): Promise<AccountMyFiles | null> {
	const store = await myFilesStoreFor(userId);
	return store.id === "highlevel" ? null : store.myFiles;
}

function providerItemOf(item: MyFilesItem): ProviderItem {
	return {
		id: item.id,
		type: item.type,
		name: item.name,
		...(item.type === "file" ? { size: item.size, contentType: item.contentType, url: item.url } : {}),
		parentId: item.parentId,
	};
}

/** One folder's immediate children, folders first. */
export async function listProviderFolder(
	opts: ListFolderOptions,
): Promise<ProviderItem[]> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const folderId = opts.folderId ?? "";

	if (opts.provider === "HighLevel") {
		if (!opts.sourceId) {
			throw new ProviderListError(
				"sourceId (the HighLevel location id) is required",
				400,
			);
		}
		const token = await ghlLocationToken(supabase, opts.userId, opts.sourceId);
		// The location's own index, never the caller's My Files: someone on the
		// shared location's connection lists every account's folder this way,
		// and filed under their own id those files read as theirs
		// (lib/my-files/held.ts).
		return listGhlFolder(token, opts.sourceId, folderId, {
			supabase,
			scope: locationFolderScope(opts.sourceId),
			fresh: opts.fresh,
		});
	}
	// SharedStorage is the person's My Files: the folder they chose for their
	// uploads when they chose one (Settings), else the install's store.
	const other = await otherMyFiles(opts.userId);
	if (other) {
		const listed = await other.list(opts.userId, { folderId, fresh: opts.fresh });
		if (!listed.allowed) throw new ProviderListError(NOT_YOUR_FOLDER, 403);
		return listed.items.map(providerItemOf);
	}
	// HighLevel holds it (the default): everyone browses inside their own folder of the app location.
	const token = await sharedLocationToken(supabase);
	const root = await ensureGhlUserFolder(token, opts.userId);
	if (
		folderId &&
		!opts.reachedFromChecked &&
		!(await sharedFolderIsCallers({ supabase, userId: opts.userId, token, rootFolderId: root, folderId }))
	) {
		throw new ProviderListError(NOT_YOUR_FOLDER, 403);
	}
	return listGhlFolder(token, requireSharedGhlLocationId(), folderId || root, {
		supabase,
		scope: sharedFolderScope(opts.userId),
		fresh: opts.fresh,
	});
}

export interface WalkResult {
	files: ProviderItem[];
	/** Folders visited, so a caller can report the shape of what it walked. */
	foldersVisited: number;
	/** True when the walk stopped at a limit rather than running out. */
	truncated: boolean;
	/**
	 * The limit it stopped at. maxFiles: it had maxFiles files that count and
	 * more to read, so there may be more past them. maxWalked or maxFolders:
	 * it stopped reading, and a walk again stops at the same place.
	 */
	stoppedBy?: "maxFiles" | "maxWalked" | "maxFolders";
}

export interface WalkLimits {
	recursive?: boolean;
	/** Most files returned that count (see `counts`). */
	maxFiles?: number;
	maxFolders?: number;
	/**
	 * Which of the files given count towards maxFiles, asked of every file the
	 * walk reaches, COUNT_BATCH at a time; every file counts when omitted. A
	 * file that does not count is still returned, so a caller that counts only
	 * the files it still wants gets a walk past the others to those.
	 */
	counts?: (files: ProviderItem[]) => Promise<ReadonlySet<string>>;
	/** Most files returned, counted or not. Only maxFiles bounds them when omitted. */
	maxWalked?: number;
}

/** Files a walk asks `counts` about at a time: a walk that has its maxFiles early asks about no more. */
const COUNT_BATCH = 100;

/**
 * Every file under a folder, given something that lists one folder.
 *
 * Breadth-first with a visited set, because no provider offers a recursive
 * listing and GHL has been observed returning a folder as its own child — which
 * without the guard is an infinite walk rather than a wrong answer.
 */
export async function walkTree(
	rootId: string,
	list: (folderId: string) => Promise<ProviderItem[]>,
	limits: WalkLimits = {},
): Promise<WalkResult> {
	const maxFiles = limits.maxFiles ?? 500;
	const maxFolders = limits.maxFolders ?? 50;
	const maxWalked = limits.maxWalked ?? Number.POSITIVE_INFINITY;
	const queue: string[] = [rootId];
	const visited = new Set<string>();
	const files: ProviderItem[] = [];
	let foldersVisited = 0;
	// Files returned that count towards maxFiles.
	let kept = 0;
	let stoppedBy: WalkResult["stoppedBy"];

	while (queue.length > 0 && !stoppedBy) {
		const folderId = queue.shift() as string;
		if (visited.has(folderId)) continue;
		visited.add(folderId);
		if (kept >= maxFiles) {
			// It has what it takes. Listing another folder would only say
			// whether there is more, at a provider call or two a folder.
			stoppedBy = "maxFiles";
			break;
		}
		if (foldersVisited >= maxFolders) {
			stoppedBy = "maxFolders";
			break;
		}
		foldersVisited++;

		const found: ProviderItem[] = [];
		for (const item of await list(folderId)) {
			if (item.type !== "folder") found.push(item);
			else if (limits.recursive && !visited.has(item.id)) queue.push(item.id);
		}
		for (let at = 0; at < found.length && !stoppedBy; ) {
			if (files.length >= maxWalked) {
				stoppedBy = "maxWalked";
				break;
			}
			const batch = found.slice(at, at + Math.min(COUNT_BATCH, maxWalked - files.length));
			at += batch.length;
			const counted = limits.counts ? await limits.counts(batch) : null;
			for (const item of batch) {
				const counts = !counted || counted.has(item.id);
				if (counts && kept >= maxFiles) {
					stoppedBy = "maxFiles";
					break;
				}
				files.push(item);
				if (counts) kept++;
			}
		}
	}

	return { files, foldersVisited, truncated: stoppedBy !== undefined, ...(stoppedBy ? { stoppedBy } : {}) };
}

/** `walkTree` against a live provider. */
export function walkProviderFolder(
	opts: ListFolderOptions & WalkLimits,
): Promise<WalkResult> {
	const start = opts.folderId ?? "";
	return walkTree(
		start,
		// The folder asked for is checked; the folders found inside it are its own.
		(folderId) => listProviderFolder({ ...opts, folderId, reachedFromChecked: folderId !== start }),
		opts,
	);
}

/**
 * A URL the server can fetch for one provider file. HighLevel and SharedStorage
 * carry a permanent CDN URL in the listing.
 */
export async function resolveProviderFileUrl(opts: {
	userId: string;
	provider: LiveProvider;
	sourceId?: string;
	item: ProviderItem;
	supabase?: Supabase;
}): Promise<string> {
	if (opts.item.url) return opts.item.url;
	throw new ProviderListError(`${opts.provider} did not report a URL for "${opts.item.name}"`);
}

/**
 * Move one file inside a connected provider.
 *
 * HighLevel cannot move, so it is copied and the original deleted
 * (integrations/highlevel/media-relocate.ts): that carries every part itself, repoints saved
 * references, and returns the new id.
 */
export async function moveProviderFile(opts: {
	userId: string;
	provider: LiveProvider;
	sourceId?: string;
	fileId: string;
	fileName: string;
	/** Omit or pass "" / "0" for that provider's root. */
	folderId?: string | null;
	currentFolderId?: string | null;
	supabase?: Supabase;
}): Promise<{ folderId: string | null; fileId: string; movedIds: string[] }> {
	const supabase = opts.supabase ?? getServiceSupabase();
	const name = opts.fileName.trim();
	if (!name) {
		throw new ProviderListError(
			"name is required so the move does not rename the file",
			400,
		);
	}

	if (opts.provider === "HighLevel") {
		if (!opts.sourceId) {
			throw new ProviderListError(
				"sourceId (the HighLevel location id) is required",
				400,
			);
		}
		const token = await ghlLocationToken(supabase, opts.userId, opts.sourceId);
		const requested = opts.folderId?.trim() || "";
		const parentId = requested && requested !== "0" ? requested : null;
		const current = opts.currentFolderId?.trim() || "";
		const moved = await moveHighLevelFile({
			supabase,
			userId: opts.userId,
			token,
			locationId: opts.sourceId,
			fromFolderId: current && current !== "0" ? current : "",
			toFolderId: parentId ?? "",
			mediaId: opts.fileId,
			name,
			provider: "HighLevel",
		});
		return { folderId: parentId, fileId: moved.mediaId, movedIds: moved.movedIds };
	}

	const other = await otherMyFiles(opts.userId);
	if (other) {
		const moved = await other.move(opts.userId, {
			id: opts.fileId,
			name,
			toFolderId: opts.folderId ?? null,
			fromFolderId: opts.currentFolderId ?? null,
		});
		return { folderId: moved.folderId, fileId: moved.id, movedIds: moved.movedIds };
	}
	const token = await sharedLocationToken(supabase);
	const root = await ensureGhlUserFolder(token, opts.userId);
	const parentId = sharedStorageDestination(root, opts.folderId);
	const fromFolderId = sharedStorageDestination(root, opts.currentFolderId);
	// The folder it is in as well: every part listed there is taken to be this person's (integrations/highlevel/media-relocate.ts).
	for (const folderId of new Set([parentId, fromFolderId])) {
		if (folderId === root) continue;
		const inTree = await folderInTreeThroughIndex({
			supabase,
			scope: sharedFolderScope(opts.userId),
			token,
			rootFolderId: root,
			folderId,
		});
		if (!inTree) {
			throw new ProviderListError("That folder is not in your files", 403);
		}
	}
	const fileOk = await fileInTreeThroughIndex({
		supabase,
		scope: sharedFolderScope(opts.userId),
		token,
		rootFolderId: root,
		fileId: opts.fileId,
		currentFolderId: opts.currentFolderId,
	});
	if (!fileOk) {
		throw new ProviderListError("That file is not in your files", 403);
	}
	const moved = await moveHighLevelFile({
		supabase,
		userId: opts.userId,
		token,
		locationId: requireSharedGhlLocationId(),
		fromFolderId,
		toFolderId: parentId,
		mediaId: opts.fileId,
		name,
		provider: "SharedStorage",
	});
	return { folderId: parentId, fileId: moved.mediaId, movedIds: moved.movedIds };
}
