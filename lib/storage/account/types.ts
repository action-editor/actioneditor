/**
 * The account store contract: where an account's own uploads, renders and
 * generated files are kept, and what its storage cap counts.
 *
 * Core (./index.ts) owns the order stores are tried in, the fallback reasons a
 * person is shown, the ledger and the error types. A store owns everything
 * that knows its provider: where an account's files go in it, what it refuses,
 * whether that place counts against the cap, and the upload itself. A store
 * never writes the ledger and never reads `users.preferred_storage`.
 *
 * Types only.
 */

import type { StorageObjectRecord } from "@/lib/storage/object-ledger";
import type { DirectUploadForm } from "@/lib/storage/providers/writer";

/** One upload, as the caller describes it. */
export interface AccountStoreRequest {
	userId: string;
	/**
	 * The HighLevel location and company the request came from (a HighLevel
	 * Custom Page), ahead of the account's saved location. Read by the
	 * HighLevel store only.
	 */
	activeGhlContext?: { locationId?: string | null; companyId?: string | null } | null;
	/** Path prefix for stores that write by path, e.g. `${owner}/generations/${templateId}`. */
	pathPrefix: string;
	/** Not publicly readable: a store that can, answers with a signed address. */
	private?: boolean;
	/** A folder id inside the store (HighLevel `parentId`). */
	folderId?: string | null;
	/**
	 * The per-owner byte cap the caller wants checked on stores that check it
	 * (our buckets). Places that count against the shared cap check it themselves.
	 */
	quota?: { ownerId: string; addBytes: number };
	/** Logged by cap checks: which caller this was. */
	where: string;
	/**
	 * What the file is for. `"my-files"`: the person's own library (My Files):
	 * stores keep its own rules there (HighLevel: a location of the account's
	 * own, then its folder in the shared location when that upload fails).
	 * Left out: a generated output (renders, thumbnails).
	 */
	area?: "my-files";
	/**
	 * Whose destination it follows (lib/storage/account/connection-store.ts):
	 * `input`, something the person uploads (the default for My Files);
	 * `output`, something made for them (generated files); `account`, account
	 * storage only (thumbnails, a render's account copy). Left out on any
	 * other request: account storage only.
	 */
	role?: "input" | "output" | "account";
	/** False: only the install's own place, never a place of the person's own (My Files only). */
	useOwn?: boolean;
	/**
	 * False: no cap check (a finished generation, saved even past the cap; a
	 * free-trial result, which never counts). Core then skips `checkRoom`.
	 */
	checkRoom?: boolean;
	/**
	 * A free-trial result, which must never count against the account: a
	 * path-keyed store keeps it under `pathPrefix` (outside the person's
	 * counted tree) even when it holds My Files.
	 */
	uncounted?: true;
	/**
	 * Set by core, never by a caller: this store holds My Files on this
	 * install (`area: "my-files"` only), so the file goes where the store's My
	 * Files browser lists it. Unset, a store taking a My Files upload is a
	 * fallback and may lay it out for moving back.
	 */
	myFilesHome?: true;
	/**
	 * Set by core with myFilesHome: this store is account storage shown as a
	 * shelf inside the person's own My Files, taking a file their folder did
	 * not. The person is told where it went.
	 */
	myFilesShelf?: true;
}

export interface AccountFile {
	name: string;
	contentType: string;
	bytes: ArrayBuffer;
	/** The last part of the path a path-keyed store writes it under, when not `name`. */
	pathName?: string;
}

/** A file a tab or box will upload itself: what it is, not its bytes. */
export interface AccountFileInfo {
	name: string;
	contentType: string;
	sizeBytes: number;
	/** The name a browser saves it as, where a store can set one. */
	downloadName?: string;
	/** As AccountFile.pathName. */
	pathName?: string;
}

/**
 * Where a tab uploads a file itself, as the upload routes answer it
 * (lib/upload/presigned.ts). `target` names the client's upload method:
 * - `"ghl"`: HighLevel's medias API (`GhlUploadHandoff`, integrations/highlevel/media-upload.ts);
 * - `"put"`: any other store: send to `upload_url` (lib/storage/direct-upload.ts), then
 *   confirm with `upload_ref`, which core signs and the store reads back in
 *   `confirmUpload`. A new store answers this one, so no client changes for it.
 */
export type AccountUploadOffer =
	| ({ target: "ghl" } & Record<string, unknown>)
	| {
			target: "put";
			upload_url: string;
			upload_method: "PUT" | "POST";
			upload_headers: Record<string, string>;
			/** A multipart form instead of the bare bytes (lib/storage/direct-upload.ts). */
			upload_form?: DirectUploadForm;
			/** The address to keep once the upload is confirmed, when known now. */
			file_url: string;
			/** The store's own name for the object: core signs it into `upload_ref`. */
			ref: Record<string, unknown>;
	  };

/** Where in a store one account's file goes. `data` is the store's own. */
export interface AccountPlace {
	store: string;
	data: Record<string, unknown>;
}

/** Why a store has no place for this account. Shown to the person by core. */
export type AccountSkipReason = "no_ghl_connection" | "no_location";

export type AccountPlaceAnswer = { place: AccountPlace } | { skip: AccountSkipReason };

/** What one upload left behind. */
export interface AccountStored {
	/** The address callers keep (render rows, template assets). */
	url: string;
	/** `shotstack_renders.storage_type` and the ledger's provider. */
	storageType: string;
	/** `shotstack_renders.storage_meta`. */
	meta: Record<string, unknown>;
	/** The id the store's My Files browser lists this file by, when it differs from the upload's ref (S3: the key). */
	fileId?: string;
	/** The name the store kept, when it can differ from the one sent. */
	name?: string;
	/**
	 * What the ledger needs to find, count and delete this object; core adds
	 * the rest, and the store's id. HighLevel and Supabase give their own
	 * columns (the database derives `ref` and `counted` from them); a later
	 * store gives `provider: <its id>`, `ref` and `counted`.
	 */
	ledger: Pick<StorageObjectRecord, "provider"> &
		Partial<
			Pick<
				StorageObjectRecord,
				"ghlMediaId" | "ghlLocationId" | "supabaseBucket" | "supabasePath" | "store" | "ref" | "counted"
			>
		>;
}

export interface AccountStore {
	/** Registry id, as `ACCOUNT_STORES` and `users.preferred_storage` name it. */
	id: string;
	label: string;
	/**
	 * False when this install has not set the store up (S3 without its
	 * ACCOUNT_S3_* keys): it is then left out of the install's stores, as if
	 * ACCOUNT_STORES did not name it. Left out: always set up.
	 */
	available?(): boolean;
	/** Other names `users.preferred_storage` may hold for this store. */
	aliases?: readonly string[];
	place(request: AccountStoreRequest): Promise<AccountPlaceAnswer>;
	/**
	 * Refuses when this upload would take the account past its cap, by throwing
	 * the cap's error. Only places we pay for count; a person's own never does.
	 */
	checkRoom?(place: AccountPlace, request: AccountStoreRequest, file: AccountFile): Promise<void>;
	/** False for a file this store refuses by type. */
	accepts?(name: string, contentType: string): boolean;
	upload(place: AccountPlace, request: AccountStoreRequest, file: AccountFile): Promise<AccountStored>;
	/**
	 * An address a tab uploads this file to itself, for files too large to pass
	 * through a function. Makes the checks this store makes before a handoff
	 * (throwing the cap's error to refuse). A store without it is passed over
	 * for browser uploads.
	 */
	offerUpload?(place: AccountPlace, request: AccountStoreRequest, file: AccountFileInfo): Promise<AccountUploadOffer>;
	/**
	 * After a `"put"` offer: confirm the object is there and say what it left
	 * behind. `ref` is the offer's own, read back from its signed `upload_ref`.
	 * Null when the object is not there.
	 */
	confirmUpload?(ref: Record<string, unknown>, request: { userId: string }): Promise<AccountStored | null>;
	/**
	 * Delete one object by its ledger row's `ref`, for the storage reconcile
	 * (scripts/reconcile-storage-orphans.ts) and a replaced thumbnail
	 * (lib/template/thumbnail-cleanup.ts). Throws when it could not. A row can be
	 * a browser's report, which can name anybody's file: a store whose `ref` can
	 * come from one also throws unless the row's address names that file and,
	 * but for a thumbnail this server saved (TEMPLATE_THUMBNAIL_KIND), the row's
	 * account could delete it itself. A store without this never has its objects
	 * deleted by us.
	 */
	deleteObject?(ref: Record<string, unknown>, row: { userId: string; url: string; kind: string | null; createdAt: string }): Promise<void>;
	/**
	 * The My Files browser on this store: list, folders, move, delete. The
	 * install's first store with it holds My Files (lib/storage/account,
	 * `myFilesStore`); a store without it is never My Files' home.
	 */
	myFiles?: AccountMyFiles;
	/**
	 * False: this store never stands in for another, so it is not given a file
	 * an earlier store failed to keep or refuses by type (a folder of the
	 * person's own storage is, or the upload fails).
	 */
	takesFailedUploads?: boolean;
	/** Recorded on the file's row when this store refused its type and the next store took it. */
	skippedMeta?(place: AccountPlace): Record<string, unknown>;
	/** Recorded on the file's row when this store's upload failed and the next store took it. */
	failedMeta?(place: AccountPlace, detail: string): Record<string, unknown>;
}

/** One entry of a My Files listing, in the shape the browser already reads. */
export interface MyFilesItem {
	id: string;
	type: "folder" | "file";
	name: string;
	url: string;
	size: number;
	contentType: string;
	parentId: string | null;
	title?: string;
	extension?: string;
}

export interface MyFilesListing {
	items: MyFilesItem[];
	/** Every item in the folder (`items` may be one page of them). */
	total: number;
	/** The folder an empty folder id means: the person's own root. */
	rootFolderId: string;
	/** False when the folder asked for is not under this person's root (an empty answer, not an error). */
	allowed: boolean;
	/** True when the store answered from its own index, not the backend. */
	fromIndex?: boolean;
	/** When the answer was true of the backend (ms). */
	asOf?: number | null;
	/** Why the backend could not be asked, when an older answer stood in. */
	stale?: string;
	/** The backend's error, when the listing is short of what is there. */
	error?: string;
}

export interface MyFilesMoved {
	/** The file's id and URL after the move (a store that copies gives new ones). */
	id: string;
	url?: string;
	folderId: string | null;
	/** Ids that no longer exist (every part of a split upload). */
	movedIds: string[];
	/** Old id or URL → new, for a caller holding them in memory. */
	renamed: Record<string, string>;
	referencesUpdated: number;
	leftovers?: unknown;
}

/**
 * The My Files browser on a store. Every call is scoped to the person: an id
 * outside their tree is refused (MyFilesError 403) or listed as empty.
 */
export interface AccountMyFiles {
	/** One folder (the root when `folderId` is empty), all of it; the caller pages. */
	list(userId: string, opts: { folderId?: string | null; fresh?: boolean }): Promise<MyFilesListing>;
	createFolder(userId: string, opts: { parentId?: string | null; name: string }): Promise<{ folderId: string }>;
	/** Move one file into another folder of the person's (empty: their root), keeping its name. */
	move(
		userId: string,
		opts: { id: string; name: string; toFolderId?: string | null; fromFolderId?: string | null },
	): Promise<MyFilesMoved>;
	/**
	 * Delete one file, or one empty folder, of the person's. `isFolder` left out:
	 * the store works it out (an older tab). `currentFolderId`: where the
	 * browser saw the file, a hint for the tree check.
	 */
	remove(userId: string, opts: { id: string; isFolder?: boolean; currentFolderId?: string | null }): Promise<void>;
	/**
	 * The id of the folder called `name` at the top of the person's files, made
	 * when missing (an empty name: the store's own answer for the root). Left
	 * out: core finds or makes it through `list` and `createFolder`
	 * (lib/my-files/upload.ts, ensureMyFilesNamedFolder).
	 */
	namedFolder?(userId: string, name: string): Promise<string>;
}
