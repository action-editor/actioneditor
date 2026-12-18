/**
 * "Account storage" inside a person's own My Files.
 *
 * When someone chooses their own storage for uploads, My Files becomes that
 * folder. Two kinds of file are then kept elsewhere: what they had in account
 * storage before, and an upload that could not reach their storage and fell
 * back to account storage (core says so when it happens). Both stay
 * reachable through one folder at the top of their My Files, "Account
 * storage", which is the install's own My Files browser (HighLevel or
 * Supabase by default) with its ids prefixed.
 *
 * Inside the folder everything works as in account storage. A move between it
 * and their own storage is refused: those are two providers, and a copy across
 * them is not built here.
 */

import { MyFilesError } from "./errors";
import type { AccountMyFiles, MyFilesItem, MyFilesListing } from "./types";

/** The prefix of every id inside the folder; the folder itself is the prefix alone. */
export const ACCOUNT_SHELF_PREFIX = "account:";

export const ACCOUNT_SHELF_NAME = "Account storage";

/** True for the folder or anything in it. */
export function isAccountShelfId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(ACCOUNT_SHELF_PREFIX);
}

/** The account store's own id for an id in the folder ("" for the folder itself: account storage's root). */
export function accountShelfInner(id: string): string {
	return id.slice(ACCOUNT_SHELF_PREFIX.length);
}

function outer(id: string | null): string {
	return `${ACCOUNT_SHELF_PREFIX}${id ?? ""}`;
}

function shelfItem(item: MyFilesItem, innerRoot: string): MyFilesItem {
	return {
		...item,
		id: outer(item.id),
		// A child of account storage's root lists under the folder itself.
		parentId: !item.parentId || item.parentId === innerRoot ? ACCOUNT_SHELF_PREFIX : outer(item.parentId),
	};
}

const CROSS_MOVE = "A file can't move between your own storage and Account storage. Download it and upload it where you want it.";

/**
 * The person's own My Files browser with an "Account storage" folder at its
 * root. The folder is listed only when account storage holds something for
 * them (one listing of its root; a failure there hides it, never the rest).
 */
export function withAccountShelf(own: AccountMyFiles, account: AccountMyFiles): AccountMyFiles {
	return {
		async list(userId, opts) {
			const folderId = opts.folderId ?? "";
			if (isAccountShelfId(folderId)) {
				const inner = accountShelfInner(folderId);
				const listed = await account.list(userId, { folderId: inner || null, fresh: opts.fresh });
				return {
					...listed,
					items: listed.items.map((i) => shelfItem(i, listed.rootFolderId)),
					// Home stays their own folder: the browser keeps the root it has.
					rootFolderId: "",
				} satisfies MyFilesListing;
			}
			const listed = await own.list(userId, opts);
			if (folderId && folderId !== listed.rootFolderId) return listed;
			const held = await account.list(userId, { folderId: null }).catch((err) => {
				console.warn("[my-files] Account storage not listed:", err);
				return null;
			});
			if (!held?.allowed || held.items.length === 0) return listed;
			const shelf: MyFilesItem = {
				id: ACCOUNT_SHELF_PREFIX,
				type: "folder",
				name: ACCOUNT_SHELF_NAME,
				url: "",
				size: 0,
				contentType: "",
				parentId: listed.rootFolderId || null,
			};
			return { ...listed, items: [shelf, ...listed.items], total: listed.total + 1 };
		},

		async createFolder(userId, opts) {
			if (!isAccountShelfId(opts.parentId)) return own.createFolder(userId, opts);
			const inner = accountShelfInner(opts.parentId as string);
			const made = await account.createFolder(userId, { ...opts, parentId: inner || null });
			return { folderId: outer(made.folderId) };
		},

		async move(userId, opts) {
			const from = isAccountShelfId(opts.id);
			const to = isAccountShelfId(opts.toFolderId);
			if (opts.id === ACCOUNT_SHELF_PREFIX) throw new MyFilesError(400, "Account storage can't be moved.");
			if (from !== to) throw new MyFilesError(400, CROSS_MOVE);
			if (!from) return own.move(userId, opts);
			const strip = (v: string | null | undefined) => (isAccountShelfId(v) ? accountShelfInner(v as string) || null : (v ?? null));
			const moved = await account.move(userId, {
				...opts,
				id: accountShelfInner(opts.id),
				toFolderId: strip(opts.toFolderId),
				fromFolderId: strip(opts.fromFolderId),
			});
			return {
				...moved,
				id: outer(moved.id),
				folderId: moved.folderId ? outer(moved.folderId) : ACCOUNT_SHELF_PREFIX,
				movedIds: moved.movedIds.map(outer),
			};
		},

		async remove(userId, opts) {
			if (opts.id === ACCOUNT_SHELF_PREFIX) throw new MyFilesError(400, "Account storage can't be deleted.");
			if (!isAccountShelfId(opts.id)) return own.remove(userId, opts);
			const current = opts.currentFolderId;
			return account.remove(userId, {
				...opts,
				id: accountShelfInner(opts.id),
				currentFolderId: isAccountShelfId(current) ? accountShelfInner(current as string) || null : (current ?? null),
			});
		},
	};
}
