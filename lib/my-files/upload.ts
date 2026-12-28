/**
 * Uploads into an account's My Files, through the account's stores
 * (lib/storage/account, area "my-files"): by default the user's own
 * HighLevel location, else their folder in the shared location. When that
 * store fails, or refuses the file's type, a folder the person chose in
 * their own storage keeps it, and with none the upload fails: the site's own
 * storage does not stand in (lib/storage/account). An install
 * that leaves HighLevel out (ACCOUNT_STORES) keeps My Files in its other
 * stores with no change here.
 *
 * Server only: the stores are. HighLevel's plumbing is integrations/highlevel/shared-storage.ts.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { AccountUploadResult } from "@/lib/storage/account-upload-result";
import { TRIAL_OUTPUT_KIND } from "@/lib/my-files/fallback";
import { sampleBytes } from "@/lib/source/bundle/fingerprint";
import { type AccountMyFiles, accountFallbackMessage, myFilesStoreFor, OWN_STORE_ID, storeAccountFile } from "@/lib/storage/account";
import { type CopyClaim, claimCopy, releaseCopyClaim } from "@/lib/storage/copy-claim";
import { copiedFromKey, noteRehostedFrom, recordStorageObject, rehostedCopiesOf } from "@/lib/storage/object-ledger";
import { roleForMadeFile } from "@/lib/storage/output-destination";
import { isOwnSupabaseStorageUrl, urlNeedsMigration } from "@/lib/storage/urls";
import { readAllowedUrlBytes } from "@/lib/util/url-bytes";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Upload a file into an account's My Files, through the account's stores
 * (lib/storage/account, area "my-files"). By default: the user's own
 * HighLevel location, else (or when that upload fails) their folder in the
 * shared location, else Supabase, recorded for moving back
 * (lib/my-files/fallback.ts). A copy goes to the person's uploads folder
 * when they chose "keep a copy" in Settings.
 *
 * @throws if all upload targets fail.
 */
export async function uploadForUser(params: {
	internalUserId: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	/**
	 * False for a finished generation: the GPU work is done, so its result is
	 * saved even past the storage cap (the next upload is what gets refused).
	 */
	checkRoom?: boolean;
	/** Ledger kind. `trial-output` (a free-credit result) never counts toward usage. */
	ledgerKind?: string;
	/**
	 * Whose own storage it may go to (lib/storage/account/connection-store.ts):
	 * `input` (default), something the person uploaded; `output`, something
	 * generated for them; `account`, account storage only (thumbnails).
	 */
	role: "input" | "output" | "account";
}): Promise<AccountUploadResult> {
	const ledgerKind = params.ledgerKind ?? "asset";
	const uncounted = ledgerKind === TRIAL_OUTPUT_KIND;
	return storeMyFile({ ...params, ledgerKind, uncounted, checkRoom: params.checkRoom !== false && !uncounted, where: "uploadForUser" });
}

/**
 * The id of the folder called `name` at the top of the person's My Files,
 * made when missing: in the folder they chose for their uploads when they
 * chose one (Settings), else in the install's My Files store. A store with
 * its own way to name a folder answers (HighLevel: an empty name is the
 * person's folder there); on any other, an empty name is "" (the root).
 */
export async function ensureMyFilesNamedFolder(
	internalUserId: string,
	name: string,
	/** The store holding their My Files, for a test to stand in. */
	given?: { myFiles: AccountMyFiles },
): Promise<string> {
	const store = given ?? (await myFilesStoreFor(internalUserId));
	// A store with its own way to name a folder answers (AccountMyFiles.namedFolder).
	if (store.myFiles.namedFolder) return store.myFiles.namedFolder(internalUserId, name);
	const wanted = name.trim();
	if (!wanted) return "";
	const top = await store.myFiles.list(internalUserId, { folderId: "" });
	const found = top.items.find((i) => i.type === "folder" && i.name === wanted);
	if (found) return found.id;
	return (await store.myFiles.createFolder(internalUserId, { parentId: null, name: wanted })).folderId;
}

/**
 * Upload into My Files only (the shared location's per-user folder).
 *
 * Used by `/api/editor/upload-to-shared-ghl`. That route is the App Storage /
 * My Files fallback — it must not prefer a connected HighLevel location, or a
 * failed direct My Files upload lands in a different tree than the one the
 * user is browsing.
 */
export async function uploadToSharedMyFiles(params: {
	internalUserId: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	/** GHL folder under the user's My Files root. Defaults to that root. */
	parentFolderId?: string;
	/** Something the person made here (an export from the editor): their outputs folder when they chose one. */
	made?: boolean;
	/**
	 * Why the tab's own upload to the person's storage did not go through, when
	 * that is why the bytes came here. If the server cannot put the file there
	 * either, the person is told this and not the server's own reason.
	 */
	directFailed?: string;
}): Promise<AccountUploadResult> {
	const role = params.made ? await roleForMadeFile(getServiceSupabase(), params.internalUserId) : undefined;
	return storeMyFile({
		...params,
		ledgerKind: "asset",
		uncounted: false,
		checkRoom: true,
		useOwn: false,
		...(role ? { role } : {}),
		folderId: params.parentFolderId,
		where: "uploadToSharedMyFiles",
	});
}

/**
 * One My Files upload through the account's stores, then what My Files adds:
 * the ledger row's kind. A copy to the person's uploads folder ("keep a
 * copy", Settings) is made by storeAccountFile.
 */
async function storeMyFile(params: {
	internalUserId: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	ledgerKind: string;
	/** A free-credit result: kept outside the user's prefix so it never counts. */
	uncounted: boolean;
	checkRoom: boolean;
	useOwn?: boolean;
	folderId?: string;
	role?: "input" | "output" | "account";
	/** See uploadToSharedMyFiles. */
	directFailed?: string;
	where: string;
}): Promise<AccountUploadResult> {
	const { internalUserId, filename, contentType, bytes } = params;
	const stored = await storeAccountFile(
		{
			userId: internalUserId,
			// A free-credit result is kept apart, so it never counts.
			pathPrefix: params.uncounted ? `trial-outputs/${internalUserId}` : `${internalUserId}/my-files`,
			area: "my-files",
			useOwn: params.useOwn,
			folderId: params.folderId ?? null,
			checkRoom: params.checkRoom,
			...(params.uncounted ? { uncounted: true as const } : {}),
			...(params.role ? { role: params.role } : {}),
			where: params.where,
		},
		{ name: filename, contentType, bytes, pathName: datedFileName(filename) },
	);
	const { ledger } = stored;
	const result: AccountUploadResult = {
		url: stored.url,
		storage: ledger.provider,
		...(ledger.ghlMediaId != null && ledger.ghlLocationId ? { ghl: { mediaId: ledger.ghlMediaId, locationId: ledger.ghlLocationId } } : {}),
		...(ledger.supabaseBucket && ledger.supabasePath ? { supabase: { bucket: ledger.supabaseBucket, path: ledger.supabasePath } } : {}),
		...(stored.fileId ? { fileId: stored.fileId } : {}),
		// Kept where My Files usually is: nothing to say. Kept on the account-storage
		// shelf because the person's own folder did not take it: they are told.
		...(stored.fallbackReason && (!stored.myFilesHome || stored.myFilesShelf)
			? {
					fallbackMessage: accountFallbackMessage(
						stored.fallbackReason,
						stored.fallbackFrom,
						stored.label,
						// The tab's own upload failed first: that is what the person can act on.
						(stored.fallbackReason === "upload_failed" && tabFailure(params.directFailed)) || stored.fallbackDetail,
						stored.store === OWN_STORE_ID,
					),
				}
			: {}),
	};
	// Awaited: the host stops work still running once the answer is sent (lib/util/wait-until.ts). Never throws.
	await recordStorageObject({
		...ledger,
		// The HighLevel columns only as a pair, as `result.ghl` has them.
		ghlMediaId: result.ghl?.mediaId ?? null,
		ghlLocationId: result.ghl?.locationId ?? null,
		userId: internalUserId,
		url: stored.url,
		filename,
		contentType: contentType || null,
		sizeBytes: bytes.byteLength,
		kind: params.ledgerKind,
	});
	return result;
}

/** A tab's own word on why its upload failed, as one short plain line (it is shown back to that tab only). */
function tabFailure(said: string | undefined): string {
	return (said ?? "").replace(/[^\x20-\x7e]/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

/** The name a store that places by path gives the file: dated, so two uploads of one name never collide. */
export function datedFileName(filename: string, now = Date.now()): string {
	return `${now}-${filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "file"}`;
}

/** What {@link ensureGhlUrlForTemplate} asks of the outside, for tests to stand in. */
export interface RehostDeps {
	uploadForUser?: typeof uploadForUser;
	supabase?: Pick<SupabaseClient, "rpc" | "from">;
	/** The copies this account already has of the file at a URL, oldest first. */
	copiesOf?: (internalUserId: string, url: string) => Promise<string[]>;
	/** Say which file a new copy was made from. */
	noteCopy?: (copy: { userId: string; provider: string; url: string; originalUrl: string }) => Promise<void>;
	/** False only when the copy at a URL is known to be gone. */
	stillThere?: (url: string) => Promise<boolean>;
	/** Take the claim to copy this file (lib/storage/copy-claim.ts). */
	claim?: (internalUserId: string, url: string) => Promise<CopyClaim>;
	/** Give that claim back. */
	release?: (internalUserId: string, url: string) => Promise<void>;
	/** How often, and for how long, a request waits for the copy another one is making. */
	waitForCopy?: { everyMs: number; forMs: number };
}

/** A request waits this long for a copy another server is making, and looks this often. */
const WAIT_FOR_COPY = { everyMs: 1_000, forMs: 20_000 };

/** Copies under way, by account and file: a second request for the same file waits for the first one's copy. */
const rehostsUnderWay = new Map<string, Promise<string>>();

/**
 * Ensure a URL points to the account's own store (permanent). If the URL is
 * from this install's Supabase, the file is copied there once: a copy made
 * before is used again (the ledger names what each copy was made from), and
 * two requests for the same file at once make one copy between them.
 *
 * @param internalUserId - The user ID for GHL folder placement
 * @param url - The possibly-expiring URL
 * @param filename - Filename hint for the re-upload
 * @param deps - Stand-ins for the upload and the database (tests)
 * @returns The permanent URL, or the original URL if migration fails/isn't needed
 */
export async function ensureGhlUrlForTemplate(
	internalUserId: string,
	url: string,
	filename?: string,
	deps: RehostDeps = {},
): Promise<string> {
	// Only this install's own storage: the URL comes from the browser, and a
	// Supabase-shaped path on another host would make this server fetch it.
	if (!urlNeedsMigration(url) || !isOwnSupabaseStorageUrl(url)) return url;
	const key = `${internalUserId}\n${copiedFromKey(url)}`;
	const underWay = rehostsUnderWay.get(key);
	if (underWay) return underWay;
	const work = rehostOnce(internalUserId, url, filename, deps).finally(() => rehostsUnderWay.delete(key));
	rehostsUnderWay.set(key, work);
	return work;
}

async function rehostOnce(internalUserId: string, url: string, filename: string | undefined, deps: RehostDeps): Promise<string> {
	// A copy made before (a template opened again before it was saved, another
	// template using the same file): that one, not one more.
	const copiesOf = deps.copiesOf ?? ((id: string, u: string) => rehostedCopiesOf(id, u, deps.supabase));
	const stillThere = deps.stillThere ?? copyStillThere;
	const copyMadeBefore = async (): Promise<string | null> => {
		for (const copy of await copiesOf(internalUserId, url).catch(() => [] as string[])) {
			// Only a permanent address: the store's own.
			const permanent = !urlNeedsMigration(copy);
			if (copy === url || !permanent) continue;
			if (await stillThere(copy).catch(() => true)) return copy;
		}
		return null;
	};
	const before = await copyMadeBefore();
	if (before) return before;

	// None yet. Two requests on two servers both get this far, so the copy is
	// claimed in the database first: one makes it, the other waits for it.
	const claim = deps.claim ?? ((id: string, u: string) => claimCopy(id, u, deps.supabase));
	const release = deps.release ?? ((id: string, u: string) => releaseCopyClaim(id, u, deps.supabase));
	const held = await claim(internalUserId, url).catch((): CopyClaim => "unknown");
	if (held === "theirs") {
		const { everyMs, forMs } = deps.waitForCopy ?? WAIT_FOR_COPY;
		for (let waited = 0; waited < forMs; waited += everyMs) {
			await new Promise((resolve) => setTimeout(resolve, everyMs));
			const theirs = await copyMadeBefore();
			if (theirs) return theirs;
		}
		// Still not there. The address stays as it is, and the next open finds the copy.
		console.warn(`[ensureGhlUrl] Another request is copying ${url.substring(0, 60)}...; left in place this time`);
		return url;
	}
	try {
		if (held === "mine") {
			// The other request may have finished between the look above and the claim.
			const meanwhile = await copyMadeBefore();
			if (meanwhile) return meanwhile;
		}
		return await copyToStore(internalUserId, url, filename, deps);
	} finally {
		if (held === "mine") await release(internalUserId, url).catch(() => {});
	}
}

/** Read the file and store it in the account's store. The original address when that fails. */
async function copyToStore(internalUserId: string, url: string, filename: string | undefined, deps: RehostDeps): Promise<string> {
	const upload = deps.uploadForUser ?? uploadForUser;

	const name =
		filename || url.split("/").pop()?.split("?")[0] || `asset-${Date.now()}`;

	try {
		// Download the asset from the expiring URL: our own storage only, every
		// redirect checked again, at most URL_COPY_MAX_BYTES.
		let read: Awaited<ReturnType<typeof readAllowedUrlBytes>>;
		try {
			read = await readAllowedUrlBytes(url, (u) => isOwnSupabaseStorageUrl(u.toString()));
		} catch (err) {
			console.warn(`[ensureGhlUrl] Failed to download ${url}: ${err instanceof Error ? err.message : err}`);
			return url; // Return original — caller can handle broken link
		}

		const contentType = read.contentType || "application/octet-stream";
		const bytes = read.bytes;

		// Re-upload to GHL (user's own → shared fallback)
		const result = await upload({
			internalUserId,
			filename: name,
			contentType,
			bytes,
			// Already the person's own file, moved to their store: an upload.
			role: "input",
		});

		console.log(
			`[ensureGhlUrl] Migrated ${url.substring(0, 60)}... → ${result.url.substring(0, 60)}...`,
		);
		if (result.url && result.url !== url) {
			const noteCopy = deps.noteCopy ?? ((copy: Parameters<typeof noteRehostedFrom>[0]) => noteRehostedFrom(copy, deps.supabase));
			await noteCopy({ userId: internalUserId, provider: result.storage, url: result.url, originalUrl: url }).catch(() => {});
		}
		await noteRehostedCopy({
			db: deps.supabase,
			userId: internalUserId,
			originalUrl: url,
			stored: result,
			bytes,
		});
		return result.url;
	} catch (err) {
		console.warn(`[ensureGhlUrl] Migration failed for ${url}:`, err);
		return url; // Return original — best effort
	}
}

/**
 * Whether a copy made before can still be used. False only on a plain "not
 * there" (404, 410): a template pointed at a file its owner has since deleted
 * would open broken. Anything else, a slow answer included, counts as there.
 */
async function copyStillThere(url: string): Promise<boolean> {
	try {
		const res = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(5000) });
		return res.status !== 404 && res.status !== 410;
	} catch {
		return true;
	}
}

/**
 * A re-hosted copy on file identity (SOURCE_IDENTITY_WRITE).
 * It joins the original's file
 * when the original is a file of this account's own Supabase storage (an outside
 * link carries no file id), and the size and sampled fingerprint of the
 * bytes held here are kept on it. A copy in the person's uploads folder
 * ("keep a copy") is not named: its id never comes back. Never
 * throws, so a migration that worked is never reported as failed.
 *
 * Identity is loaded only here: lazy imports from client code reach this
 * module, and identity is server only.
 */
async function noteRehostedCopy(params: {
	db: Pick<SupabaseClient, "rpc" | "from"> | undefined;
	userId: string;
	originalUrl: string;
	stored: AccountUploadResult;
	bytes: ArrayBuffer;
}): Promise<void> {
	const what = "template re-hosting";
	try {
		const identity = await import("@/lib/source/identity-write");
		if (!identity.identityWriteOn()) return;
		const copy = identity.storedAddress(params.userId, params.stored);
		if (!copy) return;
		const db = params.db ?? getServiceSupabase();
		const original = identity.ownSupabaseUrlAddress(params.userId, params.originalUrl);
		if (original) {
			await identity.identityCopied(db, original, copy, { what, userId: params.userId });
		}
		await identity.identityStored(db, copy, {
			what,
			userId: params.userId,
			sampled: await sampleBytes(params.bytes),
		});
	} catch (err) {
		console.warn(`[source-identity] ${what}: ${err instanceof Error ? err.message : String(err)}`);
	}
}
