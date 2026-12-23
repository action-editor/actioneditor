/**
 * PLUGGABLE SEAM: account stores (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Account stores: the registry, and the one way an account's file is stored.
 * Callers never name a provider: they
 * describe the upload, and the account's preferred store is tried first, then
 * the install's fallback store. One exception (owner's decision,
 * 2026-12-15): the site's own storage (`takesFailedUploads: false`) never
 * stands in for a store that failed or that refuses the file's type. The file
 * goes to a folder the person chose in their own storage instead (their
 * uploads folder or their outputs folder: S3, Hugging Face, Dropbox, Google
 * Drive), and with none the upload fails and says so. This install's
 * Supabase keeps no person's files.
 *
 * What plugs in: an `AccountStore` (./types.ts): where an account's own
 * uploads, renders and generated files are kept. Built-in code only:
 * HighLevel and S3 from integrations/. A site's settings, a data pack or an editor plugin
 * cannot add one; an install picks and orders them with ACCOUNT_STORES.
 *
 * To add one: integrations/<id>/storage.ts (or account-store.ts) exports an
 * `AccountStore` with a lower-case `id`, exported from the plugin's index.ts,
 * and one line in `ALL_ACCOUNT_STORES` below. The id is what ACCOUNT_STORES
 * and `users.preferred_storage` name.
 *
 * Keep in step: .env.example (ACCOUNT_STORES). A new store's ledger rows
 * carry `store`, `ref` and `counted` themselves (lib/storage/object-ledger.ts).
 *
 * Do not: test a store's id or a ledger row's provider at a call site
 * (`store.id === "highlevel"`, `provider === "ghl"`). Add a method or a field
 * to `AccountStore` and ask the store.
 *
 * What a store declares instead of being asked for by id (./types.ts):
 * `myFiles.namedFolder`. lib/my-files/upload.ts
 * reads them and names no store.
 *
 * Not pluggable yet: the first stores are still named where the rows and the
 * routes predate this seam. Each spot carries a "Not on the seam yet" line:
 * - lib/storage/object-ledger.ts: a HighLevel or Supabase row is read by its
 *   own columns, which a database trigger reads too (a change to the
 *   storage_objects table would be needed);
 * - lib/upload/presigned.ts and lib/editor/export-bridge.ts: the upload
 *   routes answer `target: "ghl" | "put"` and the tab picks its upload by
 *   that word;
 * - lib/mcp/persist-generated.ts: a generated file's copy is checked against
 *   HighLevel's own addresses.
 *
 * Tests: test/account-storage-chain.test.ts, test/account-storage-s3.test.ts,
 * test/account-storage-own.test.ts, test/account-store-capabilities.test.ts.
 *
 * ACCOUNT_STORES lists this install's stores in order (comma list of ids,
 * default "highlevel"; also "s3", integrations/s3/account-store.ts); the last
 * one is the fallback. An unknown id, a store not set up (S3 without
 * ACCOUNT_S3_*) is left out ("supabase" is no store any more: people's files
 * are not kept in this install's Supabase); a list naming none falls back to the default. Where no store of
 * the install keeps a file (none has a place for the account, all failed, or
 * the type is refused), a folder the person chose in their own storage
 * does, else the upload stops and says to choose one.
 *
 * Server only.
 */

import { highLevelAccountStore } from "@/integrations/highlevel";
import { s3AccountStore } from "@/integrations/s3";
import { signState, verifyState } from "@/lib/ghl/sso";
import { DEFAULT_STORAGE_PREFERENCE, describeFallback } from "@/lib/storage/destination";
import { StorageQuotaError } from "@/lib/storage/quota";
import { StorageFullError } from "@/lib/storage/usage";
import { getServiceSupabase } from "@/lib/supabase/service";
import { readTrustedOrPublicUrlBytes, type readUrlBytes } from "@/lib/util/url-bytes";
import { isHighLevelFileHost } from "@/lib/storage/urls";
import { type OwnStore, OWN_STORE_ID, ownStoreFor, ownStoreForRef, roleOfRequest } from "./connection-store";
import { accountShelfInner, isAccountShelfId, withAccountShelf } from "./account-shelf";
import { MyFilesError } from "./errors";
import type {
	AccountFile,
	AccountMyFiles,
	AccountFileInfo,
	AccountSkipReason,
	AccountStore,
	AccountStored,
	AccountStoreRequest,
	AccountUploadOffer,
} from "./types";

export type * from "./types";
export { MyFilesError } from "./errors";
export { OWN_STORE_ID } from "./connection-store";
export { ACCOUNT_SHELF_NAME, ACCOUNT_SHELF_PREFIX, isAccountShelfId } from "./account-shelf";

/** Every account store this build has. */
export const ALL_ACCOUNT_STORES: readonly AccountStore[] = [highLevelAccountStore, s3AccountStore];

const DEFAULT_ACCOUNT_STORES = "highlevel";
const warnedUnset = new Set<string>();

/** This install's stores, in order; the last is the fallback. */
export function accountStores(
	list: string | undefined = process.env.ACCOUNT_STORES,
	all: readonly AccountStore[] = ALL_ACCOUNT_STORES,
): readonly AccountStore[] {
	const pick = (raw: string) =>
		raw
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean)
			.map((id) => all.find((s) => s.id === id))
			.filter((s): s is AccountStore => Boolean(s))
			// A store the install has not set up is left out, with a word in the log (once).
			.filter((s) => {
				if (s.available?.() !== false) return true;
				if (!warnedUnset.has(s.id)) {
					warnedUnset.add(s.id);
					console.warn(`[storage] ACCOUNT_STORES names ${s.id}, which is not set up on this install: left out.`);
				}
				return false;
			});
	const chosen = list?.trim() ? pick(list) : [];
	if (chosen.length) return chosen;
	const byDefault = pick(DEFAULT_ACCOUNT_STORES);
	return byDefault.length ? byDefault : all.filter((s) => s.available?.() !== false);
}

/**
 * The store an id names (a result's `store`, a ledger row's `store`), set up
 * on this install or not: for reading what it declares, never for uploading.
 * Null for an id that is no account store (a person's own storage, OWN_STORE_ID).
 */
export function accountStoreById(id: string | null | undefined, all: readonly AccountStore[] = ALL_ACCOUNT_STORES): AccountStore | null {
	return all.find((s) => s.id === id) ?? null;
}

/** The store a `users.preferred_storage` value names, when this install has it. */
export function accountStoreFor(preference: string | null | undefined, stores: readonly AccountStore[]): AccountStore | null {
	const want = (preference ?? "").trim().toLowerCase();
	if (!want) return null;
	return stores.find((s) => s.id === want || s.aliases?.includes(want)) ?? null;
}

/**
 * The stores to try for this account, in order: its preferred store (the
 * install's first when it has none, or names one this install lacks), then
 * the fallback store.
 */
export function accountStoreChain(preference: string | null | undefined, stores: readonly AccountStore[]): AccountStore[] {
	if (stores.length === 0) return [];
	const fallback = stores[stores.length - 1];
	const preferred = accountStoreFor(preference, stores) ?? accountStoreFor(DEFAULT_STORAGE_PREFERENCE, stores) ?? stores[0];
	return preferred === fallback ? [preferred] : [preferred, fallback];
}

/** `storage_full`: the cap stopped the account's store, and a folder of the person's own kept the file. */
export type AccountFallbackReason = AccountSkipReason | "upload_failed" | "storage_full";

export interface AccountStoreResult extends AccountStored {
	/** The store that kept it. */
	store: string;
	/** Set when the preferred store was passed over, for the person to be told why. */
	fallbackReason?: AccountFallbackReason;
	/** The preferred store's error, when its upload failed. */
	fallbackDetail?: string;
	/** The label of the store passed over (its upload failed, or it had no place), for the person to be told. */
	fallbackFrom?: string;
	/** The label of the store that kept it. */
	label: string;
	/** An earlier store refused the file's type, so a later one kept it (not shown as a fallback). */
	refusedType?: true;
	/** The store that kept it holds My Files on this install (a My Files upload only). */
	myFilesHome?: true;
	/** It is account storage shown as a shelf inside the person's own My Files: their folder did not take the file. */
	myFilesShelf?: true;
}

/**
 * Store one file for an account. Throws the cap's error when a store refuses
 * for room (no other store is tried: the cap is the account's, not the
 * store's), and the last store's error when every store failed.
 */
export async function storeAccountFile(
	given: AccountStoreRequest,
	file: AccountFile,
	opts: ChainOptions = {},
): Promise<AccountStoreResult> {
	[given, opts] = intoAccountShelf(given, opts);
	const plan = await planChain(given, opts);
	const result = await storeInChain(given, file, plan);
	// Keep a copy: account storage holds the file, the person's own gets a second one
	// (not when that folder is what kept the file, account storage having failed).
	if (plan.copyTo && !(result.store === OWN_STORE_ID && result.label === plan.copyTo.label)) {
		try {
			const copy = await plan.copyTo.upload({ store: OWN_STORE_ID, data: {} }, given, file);
			result.meta = { ...result.meta, copy: copy.meta, copy_url: copy.url };
		} catch (err) {
			console.error(`[storage] copy to ${plan.copyTo.label} failed:`, err);
			result.meta = { ...result.meta, copy_error: err instanceof Error ? err.message : String(err) };
		}
	}
	return result;
}

/**
 * A tab's upload read back from where it landed. HighLevel's own file host is
 * asked as given: it is served from Cloudflare, and on the Workers host a
 * checked socket cannot reach a Cloudflare address, so the public-only read
 * failed there and no copy was ever made. Any other address, and any redirect,
 * still goes through the public-only read.
 */
const readWhereItLanded: typeof readUrlBytes = (url, opts) =>
	readTrustedOrPublicUrlBytes(url, (u) => u.protocol === "https:" && isHighLevelFileHost(u.hostname), opts);

/**
 * "Keep a copy" for uploads (Settings, "Where your uploads are saved"):
 * account storage keeps My Files and the folder the person chose gets a copy
 * of each upload. storeAccountFile makes that copy itself; this is for an
 * upload that never passed through it: a tab's own upload (confirmed by
 * /api/editor/record-direct-upload) or HighLevel's copy of a file at a URL.
 * Reads the file back from `url` when no bytes are given (public addresses,
 * at most 200 MB). Best-effort: false when there is no such folder or the
 * copy failed, and never throws.
 */
export async function copyToUploadsFolder(
	userId: string,
	file: { name: string; contentType?: string | null } & ({ bytes: ArrayBuffer } | { url: string }),
	deps: { own?: OwnStore | null; read?: typeof readUrlBytes; role?: "input" | "output" } = {},
): Promise<boolean> {
	try {
		// Something the person made (an export) follows their outputs folder, as its upload does.
		const role = deps.role ?? "input";
		const own = deps.own !== undefined ? deps.own : await ownStoreFor(userId, role);
		if (!own?.store || !own.keepCopy) return false;
		const got = "bytes" in file ? { bytes: file.bytes, contentType: file.contentType ?? "" } : await (deps.read ?? readWhereItLanded)(file.url);
		await own.store.upload(
			{ store: OWN_STORE_ID, data: {} },
			{ userId, pathPrefix: "", role, where: "copy-to-uploads-folder" },
			{ name: file.name, contentType: file.contentType || got.contentType || "application/octet-stream", bytes: got.bytes },
		);
		return true;
	} catch (err) {
		console.error("[storage] copy to the uploads folder failed:", err);
		return false;
	}
}

/** How a caller (or a test) shapes the chain. */
export interface ChainOptions {
	stores?: readonly AccountStore[];
	preference?: string | null;
	/**
	 * The person's own storage for this request's role. Left out: looked up
	 * (lib/storage/account/connection-store.ts) unless `stores` is given, so a
	 * caller naming its stores names this too.
	 */
	own?: OwnStore | null;
	/**
	 * The folders the person chose in their own storage, which keep a file
	 * the site's own storage may not stand in for. Left out: looked up when
	 * needed, unless `stores` is given.
	 */
	spares?: readonly AccountStore[];
}

/**
 * The request as one store in the chain sees it: the store holding My Files
 * places by folder. Account storage behind a person's own My Files takes a
 * fallback at its root, since the folder asked for is one of theirs.
 */
function requestFor(store: AccountStore, given: AccountStoreRequest, plan: ChainPlan): AccountStoreRequest {
	if (store === plan.home) return { ...given, myFilesHome: true };
	if (store === plan.shelf) return { ...given, myFilesHome: true, myFilesShelf: true, folderId: null };
	return given;
}

/**
 * An upload into the "Account storage" folder of a person's own My Files
 * (./account-shelf.ts) goes to account storage, in the folder's own id there.
 */
function intoAccountShelf<O extends ChainOptions>(given: AccountStoreRequest, opts: O): [AccountStoreRequest, O] {
	if (!isAccountShelfId(given.folderId)) return [given, opts];
	return [{ ...given, folderId: accountShelfInner(given.folderId as string) || null }, { ...opts, own: null }];
}

interface ChainPlan {
	chain: AccountStore[];
	home: AccountStore | null;
	/**
	 * The install's My Files store when the person's own storage is the home:
	 * an upload that falls back lands where "Account storage" in their My
	 * Files lists it (./account-shelf.ts).
	 */
	shelf?: AccountStore | null;
	/** A destination that was set but not used, for the person to be told. */
	skipped?: { label: string; problem: string };
	/** Keep a copy: account storage keeps the file, this store gets a second copy. */
	copyTo?: AccountStore;
	/** The person's own folders to try in place of the site's own storage (see the header), read when first needed. */
	spares: () => Promise<readonly AccountStore[]>;
}

/**
 * The folders the person chose in their own storage, the request's role
 * first, without `tried` (the one already at the head of the chain).
 */
async function ownSpares(userId: string, role: "input" | "output" | null, tried: AccountStore | null): Promise<AccountStore[]> {
	const roles = role === "input" ? (["input", "output"] as const) : (["output", "input"] as const);
	const out: AccountStore[] = [];
	for (const r of roles) {
		const { store } = await ownStoreFor(userId, r);
		if (!store || store.label === tried?.label || out.some((s) => s.label === store.label)) continue;
		out.push(store);
	}
	return out;
}

/**
 * The stores to try, in order: the person's own storage for the request's
 * role when they chose one (it holds My Files for uploads), then the
 * install's chain as before.
 */
async function planChain(given: AccountStoreRequest, opts: ChainOptions): Promise<ChainPlan> {
	const stores = opts.stores ?? accountStores();
	const role = roleOfRequest(given);
	const own = opts.own !== undefined ? opts.own : role && !opts.stores ? await ownStoreFor(given.userId, role) : null;
	const preference = await preferenceFor(given, opts.preference, stores);
	const installChain = accountStoreChain(preference, stores);
	const installHome = given.area === "my-files" ? myFilesHomeOf(stores) : null;
	const skipped = own && !own.store && own.problem ? { label: own.label ?? "your storage", problem: own.problem } : undefined;
	const first = own?.store && !own.keepCopy ? own.store : null;
	let found: Promise<readonly AccountStore[]> | undefined;
	const spares = () => (found ??= opts.spares ? Promise.resolve(opts.spares) : opts.stores ? Promise.resolve([]) : ownSpares(given.userId, role, first));
	if (!own?.store) return { chain: installChain, home: installHome, spares, ...(skipped ? { skipped } : {}) };
	// No account storage on this install: their folder is the only place, copy or not.
	if (installChain.length === 0) return { chain: [own.store], home: own.store.myFiles ? own.store : null, spares };
	if (own.keepCopy) return { chain: installChain, home: installHome, copyTo: own.store, spares };
	const home = own.store.myFiles ? own.store : installHome;
	return { chain: [own.store, ...installChain], home, spares, ...(home === own.store ? { shelf: installHome } : {}) };
}

async function storeInChain(given: AccountStoreRequest, file: AccountFile, plan: ChainPlan): Promise<AccountStoreResult> {
	const { chain } = plan;
	let fallbackReason: AccountFallbackReason | undefined = plan.skipped ? "upload_failed" : undefined;
	let fallbackDetail: string | undefined = plan.skipped?.problem;
	let failedStore: string | undefined = plan.skipped?.label;
	let fallbackFrom: string | undefined = plan.skipped?.label;
	let refusedType = false;
	let extraMeta: Record<string, unknown> = {};
	let uploadFailed = false;
	const kept = (stored: AccountStored, store: AccountStore, request: AccountStoreRequest): AccountStoreResult => ({
		...stored,
		meta: { ...stored.meta, ...extraMeta },
		ledger: { ...stored.ledger, store: store.id },
		store: store.id,
		label: store.label,
		...(fallbackReason ? { fallbackReason } : {}),
		...(fallbackDetail ? { fallbackDetail } : {}),
		...(fallbackReason && fallbackFrom ? { fallbackFrom } : {}),
		...(refusedType ? { refusedType: true as const } : {}),
		...(request.myFilesHome ? { myFilesHome: true as const } : {}),
		...(request.myFilesShelf ? { myFilesShelf: true as const } : {}),
	});
	// A folder of the person's own keeps it, in place of the site's own storage; null when none could.
	const inOwnFolder = async (): Promise<AccountStoreResult | null> => {
		for (const spare of await plan.spares()) {
			try {
				return kept(await spare.upload({ store: OWN_STORE_ID, data: {} }, given, file), spare, given);
			} catch (err) {
				console.error(`[storage] ${spare.label} upload failed:`, err);
				if (fallbackReason !== "storage_full") fallbackReason = "upload_failed";
				fallbackDetail = err instanceof Error ? err.message : String(err);
				failedStore = spare.label;
				uploadFailed = true;
			}
		}
		return null;
	};
	// The cap stopped `store`: a folder of the person's own keeps the file (it is not counted),
	// else the cap's refusal stands, saying where else it could go.
	const keptWhenFull = async (full: unknown, store: AccountStore): Promise<AccountStoreResult> => {
		fallbackReason = "storage_full";
		fallbackFrom = store.label;
		fallbackDetail = undefined;
		const tried = (await plan.spares()).length > 0;
		const own = await inOwnFolder();
		if (own) return own;
		throw fullNotKept(full, tried ? { label: failedStore, detail: fallbackDetail } : null);
	};
	for (let i = 0; i < chain.length; i++) {
		const store = chain[i];
		const last = i === chain.length - 1;
		if ((uploadFailed || refusedType) && isStandIn(store, plan)) {
			const own = await inOwnFolder();
			if (own) return own;
			throw uploadFailed ? notSaved(failedStore, fallbackDetail) : typeNotKept(file.name, fallbackFrom);
		}
		const request = requestFor(store, given, plan);
		const answer = await store.place(request);
		if ("skip" in answer) {
			fallbackReason ??= answer.skip;
			fallbackFrom ??= store.label;
			continue;
		}
		const { place } = answer;
		if (request.checkRoom !== false) {
			try {
				await store.checkRoom?.(place, request, file);
			} catch (err) {
				if (isCapError(err)) return keptWhenFull(err, store);
				throw err;
			}
		}
		if (store.accepts && !store.accepts(file.name, file.contentType)) {
			extraMeta = { ...extraMeta, ...(store.skippedMeta?.(place) ?? {}) };
			refusedType = true;
			fallbackFrom ??= store.label;
			continue;
		}
		try {
			return kept(await store.upload(place, request, file), store, request);
		} catch (err) {
			// A refusal for room is the account's: no other store of the install is
			// tried, only a folder of the person's own, which is not counted.
			if (isCapError(err)) return keptWhenFull(err, store);
			const detail = err instanceof Error ? err.message : String(err);
			if (last) {
				// No store left on this install: a folder of the person's own, when they chose one.
				const firstFailed = failedStore;
				const firstDetail = fallbackDetail;
				fallbackReason = "upload_failed";
				fallbackDetail = detail;
				fallbackFrom = store.label;
				const own = await inOwnFolder();
				if (own) return own;
				// Say what the earlier store's failure was too: that is what the person would look into.
				throw firstFailed ? notSaved(`${firstFailed} and ${store.label}`, `${firstDetail}; ${detail}`) : notSaved(store.label, detail);
			}
			// Don't block the work: the next store keeps it, and the person is told.
			console.error(`[storage] ${store.label} upload failed, falling back:`, err);
			uploadFailed = true;
			fallbackReason = "upload_failed";
			fallbackDetail = detail;
			failedStore = store.label;
			fallbackFrom = store.label;
			extraMeta = { ...extraMeta, ...(store.failedMeta?.(place, detail) ?? {}) };
		}
	}
	// No store of the install kept it (none had a place, or each refused the type): a folder of the person's own.
	const own = await inOwnFolder();
	if (own) return own;
	if (uploadFailed) throw notSaved(failedStore, fallbackDetail);
	if (refusedType) throw typeNotKept(file.name, fallbackFrom);
	throw nowhere(fallbackFrom);
}

/**
 * Whether `store` would only be standing in for another: one that says it
 * does not (`takesFailedUploads`, the site's own storage) and is not where
 * this account's My Files are kept. It is never given a file an earlier store
 * failed to keep or refused by type.
 */
function isStandIn(store: AccountStore, plan: ChainPlan): boolean {
	return store.takesFailedUploads === false && store !== plan.home;
}

const OWN_STORAGE_HINT = "choose a folder in your own storage (S3, Hugging Face, Dropbox or Google Drive) in Settings";

/** What a refusal for room adds when the person has no folder of their own to take the file. */
export const FULL_STORAGE_HINT = `Or ${OWN_STORAGE_HINT}, and files are saved there when your storage is full.`;

/** The error an upload ends with when its store failed and no folder of the person's own kept it. */
function notSaved(failedStore: string | undefined, detail: string | undefined): MyFilesError {
	return new MyFilesError(
		502,
		`${failedStore ?? "Your storage"} upload failed${detail ? ` (${detail})` : ""}. The file was not saved: try again in a moment, or ${OWN_STORAGE_HINT}.`,
	);
}

/**
 * The cap's refusal, when no folder of the person's own kept the file: the
 * same error (413 and the upgrade offer), saying where else it can go, or
 * that the folder they chose failed too.
 */
function fullNotKept(full: unknown, spareFailed: { label?: string; detail?: string } | null): unknown {
	if (!(full instanceof Error)) return full;
	const more = spareFailed
		? ` Saving it to ${spareFailed.label ?? "your own storage"} instead failed too${spareFailed.detail ? ` (${spareFailed.detail})` : ""}.`
		: ` ${FULL_STORAGE_HINT}`;
	if (!full.message.endsWith(more)) full.message += more;
	return full;
}

/** The error for a file no store of the install has a place for (or an install with none), and no folder of the person's own. */
function nowhere(from: string | undefined): MyFilesError {
	return new MyFilesError(
		409,
		`${from ? `${from} has no place for your files` : "This site keeps no files of its own"}, so the file was not saved. To keep it, ${OWN_STORAGE_HINT}.`,
	);
}

/** The error for a file whose type the account's store refuses, with no folder of the person's own to keep it. */
function typeNotKept(name: string, from: string | undefined): MyFilesError {
	return new MyFilesError(415, `${from ?? "Account storage"} does not keep this type of file (${name}). To keep it, ${OWN_STORAGE_HINT}.`);
}

/**
 * A file the account's store failed to keep, or refuses by type, for a caller
 * that writes to that store itself (HighLevel's copy of a file at a URL): a
 * folder of the person's own keeps it, as in {@link storeAccountFile}. Throws
 * the same errors when they chose none or it failed too.
 */
export async function storeInOwnFolder(
	given: AccountStoreRequest,
	file: AccountFile,
	why: { from: string; detail?: string; refusedType?: boolean; full?: Error },
	opts: Pick<ChainOptions, "spares"> = {},
): Promise<AccountStoreResult> {
	const spares = opts.spares ?? (await ownSpares(given.userId, roleOfRequest(given), null));
	if (why.full && spares.length === 0) throw fullNotKept(why.full, null);
	let failedStore = why.from;
	let detail = why.detail;
	let failed = !why.refusedType;
	for (const spare of spares) {
		try {
			const stored = await spare.upload({ store: OWN_STORE_ID, data: {} }, given, file);
			return {
				...stored,
				ledger: { ...stored.ledger, store: spare.id },
				store: spare.id,
				label: spare.label,
				fallbackFrom: why.from,
				...(why.full
					? { fallbackReason: "storage_full" as const }
					: why.refusedType
						? { refusedType: true as const }
						: { fallbackReason: "upload_failed" as const }),
				...(why.detail ? { fallbackDetail: why.detail } : {}),
			};
		} catch (err) {
			console.error(`[storage] ${spare.label} upload failed:`, err);
			failedStore = spare.label;
			detail = err instanceof Error ? err.message : String(err);
			failed = true;
		}
	}
	if (why.full) throw fullNotKept(why.full, { label: failedStore, detail });
	throw failed ? notSaved(failedStore, detail) : typeNotKept(file.name, why.from);
}

/** A refusal for room: the account's, so no other store is tried. */
function isCapError(err: unknown): boolean {
	return err instanceof StorageQuotaError || err instanceof StorageFullError;
}

/** What a browser upload route answers: the store's offer, with `upload_ref` signed for a `"put"` one. */
export type AccountOfferAnswer = (
	| Exclude<AccountUploadOffer, { target: "put" }>
	| (Omit<Extract<AccountUploadOffer, { target: "put" }>, "ref"> & { store: string; upload_ref: string })
) & {
	fallback_reason?: AccountFallbackReason;
	/** What to tell the person when an earlier store was passed over, naming both stores. */
	fallback_message?: string;
};

/** The person-facing line for a fallback, naming the store passed over and the one that kept the file. */
export function accountFallbackMessage(reason: AccountFallbackReason, from: string | undefined, to: string, detail?: string, own?: boolean): string {
	return `${describeFallback(reason, { from, to, ...(own ? { own } : {}) })}${detail ? ` (${detail})` : ""}`;
}

/**
 * An address a tab uploads one file to itself, from the account's first store
 * that can give one, in the same order as {@link storeAccountFile}. A store
 * with no `offerUpload` is passed over. Throws the cap's error when a store
 * refuses for room, and the last store's error when none could offer.
 */
export async function offerAccountUpload(
	given: AccountStoreRequest,
	file: AccountFileInfo,
	opts: ChainOptions & {
		/** Pass over a store that refuses the file's type (My Files); exports keep today's no-check. */
		checkType?: boolean;
		/** The tab's upload to the address it was given just failed: only what may keep the file after that is asked. */
		failedAlready?: boolean;
		/**
		 * A route's own cap check refused the file (its StorageFullError): only
		 * the person's own storage is asked, and with none the error is thrown.
		 */
		storageFull?: Error;
		/**
		 * With storageFull: the file usually goes to the site's own storage, so a
		 * folder of the person's own that holds My Files is still a fallback and
		 * the offer names it ("Your storage is full — saved to … instead.").
		 */
		fullIsFallback?: boolean;
	} = {},
): Promise<{
	offer: AccountOfferAnswer;
	store: string;
	fallbackReason?: AccountFallbackReason;
	/** The label of the store passed over. */
	fallbackFrom?: string;
	refusedType?: true;
	myFilesHome?: true;
}> {
	// A tab's upload has one address: with "keep a copy", account storage's
	// (the copy is for the server's own writes).
	[given, opts] = intoAccountShelf(given, opts);
	const plan = await planChain(given, opts);
	const offering = plan.chain.filter((s) => s.offerUpload);
	// After the tab's upload to the first store failed: the stores after it, then a folder of the person's own.
	const chain = opts.failedAlready ? offering.slice(1) : offering;

	let fallbackReason: AccountFallbackReason | undefined = plan.skipped ? "upload_failed" : undefined;
	let fallbackFrom: string | undefined = plan.skipped?.label;
	let fallbackDetail: string | undefined = plan.skipped?.problem;
	let refusedType = false;
	let lastError: unknown;
	let offerFailed = opts.failedAlready === true;
	if (offerFailed) {
		fallbackReason = "upload_failed";
		fallbackFrom ??= offering[0]?.label;
	}
	type Offered = Awaited<ReturnType<typeof offerAccountUpload>>;
	const offered = (offer: AccountUploadOffer, store: AccountStore, request: AccountStoreRequest): Offered => {
		// The tab confirms later, in another request: the offer says what was
		// passed over, and a "put" offer's signed reference carries it to confirm.
		const message = fallbackReason ? accountFallbackMessage(fallbackReason, fallbackFrom, store.label, fallbackDetail, store.id === OWN_STORE_ID) : undefined;
		const said = fallbackReason ? { fallback_reason: fallbackReason, fallback_message: message } : {};
		const signed: AccountOfferAnswer =
			offer.target === "put"
				? (() => {
						const { ref, ...rest } = offer;
						return { ...rest, ...said, store: store.id, upload_ref: signUploadRef(request.userId, store.id, ref, message) };
					})()
				: { ...offer, ...said };
		return {
			offer: signed,
			store: store.id,
			...(fallbackReason ? { fallbackReason } : {}),
			...(fallbackReason && fallbackFrom ? { fallbackFrom } : {}),
			...(refusedType ? { refusedType: true as const } : {}),
			...(request.myFilesHome ? { myFilesHome: true as const } : {}),
		};
	};
	// An address in a folder of the person's own, in place of the site's own storage; null when none could give one.
	let spareFailed: string | undefined;
	const fromOwnFolder = async (): Promise<Offered | null> => {
		for (const spare of await plan.spares()) {
			if (!spare.offerUpload) continue;
			try {
				return offered(await spare.offerUpload({ store: OWN_STORE_ID, data: {} }, given, file), spare, given);
			} catch (err) {
				console.error(`[storage] ${spare.label} upload offer failed:`, err);
				spareFailed = spare.label;
				offerFailed = true;
				fallbackDetail = err instanceof Error ? err.message : String(err);
				lastError = err;
			}
		}
		return null;
	};
	// The cap stopped `from`: a folder of the person's own (not counted), else the cap's refusal.
	const ownWhenFull = async (full: unknown, from: AccountStore | undefined): Promise<Offered> => {
		fallbackReason = "storage_full";
		fallbackFrom = from?.label;
		fallbackDetail = undefined;
		const tried = (await plan.spares()).some((s) => s.offerUpload);
		const own = await fromOwnFolder();
		if (own) return own;
		throw fullNotKept(full, tried ? { label: spareFailed, detail: fallbackDetail } : null);
	};
	if (opts.storageFull) {
		// Their own storage holding My Files is not counted: it takes the file as usual.
		const head = offering[0];
		if (head?.id === OWN_STORE_ID) {
			if (opts.fullIsFallback) {
				fallbackReason = "storage_full";
				fallbackFrom = offering.find((s) => s.id !== OWN_STORE_ID)?.label;
			}
			try {
				const request = requestFor(head, given, plan);
				const answer = await head.place(request);
				if (!("skip" in answer) && head.offerUpload) return offered(await head.offerUpload(answer.place, request, file), head, request);
			} catch (err) {
				console.error(`[storage] ${head.label} upload offer failed:`, err);
			}
		}
		return ownWhenFull(opts.storageFull, offering.find((s) => s.id !== OWN_STORE_ID) ?? head);
	}
	for (let i = 0; i < chain.length; i++) {
		const store = chain[i];
		const last = i === chain.length - 1;
		if ((offerFailed || refusedType) && isStandIn(store, plan)) {
			const own = await fromOwnFolder();
			if (own) return own;
			throw offerFailed ? notSaved(fallbackFrom, fallbackDetail) : typeNotKept(file.name, fallbackFrom);
		}
		const request = requestFor(store, given, plan);
		try {
			const answer = await store.place(request);
			if ("skip" in answer) {
				fallbackReason ??= answer.skip;
				fallbackFrom ??= store.label;
				continue;
			}
			if (opts.checkType && store.accepts && !store.accepts(file.name, file.contentType)) {
				refusedType = true;
				fallbackFrom ??= store.label;
				continue;
			}
			return offered(await store.offerUpload!(answer.place, request, file), store, request);
		} catch (err) {
			if (isCapError(err)) return ownWhenFull(err, store);
			// A hiccup must never block the upload: the next store offers instead, then a folder of the person's own.
			console.error(`[storage] ${store.label} upload offer failed${last ? "" : ", falling back"}:`, err);
			offerFailed = true;
			fallbackReason = "upload_failed";
			fallbackFrom = store.label;
			fallbackDetail = err instanceof Error ? err.message : String(err);
			lastError = err;
		}
	}
	// No store of the install offered (none had a place, each refused the type or failed): a folder of the person's own.
	const own = await fromOwnFolder();
	if (own) return own;
	if (offerFailed) throw notSaved(spareFailed ?? fallbackFrom, fallbackDetail);
	if (refusedType) throw typeNotKept(file.name, fallbackFrom);
	throw nowhere(fallbackFrom);
}

/**
 * A refusal for room on a path that writes our storage itself (the Uploads
 * page, an agent's upload address): an address in a folder of the person's
 * own instead (not counted), with the line to show. With none, the refusal is
 * thrown, saying a folder of their own would take the file. The tab confirms
 * the upload with `upload_ref` (confirmAccountUpload).
 */
export async function offerOwnFolderWhenFull(
	userId: string,
	file: AccountFileInfo,
	full: Error,
	where: string,
	opts: ChainOptions = {},
): Promise<Extract<AccountOfferAnswer, { target: "put" }>> {
	const { offer } = await offerAccountUpload(
		{ userId, pathPrefix: `${userId}/my-files`, area: "my-files", role: "input", where },
		file,
		{ ...opts, storageFull: full, fullIsFallback: true },
	);
	if (offer.target !== "put") throw fullNotKept(full, null);
	return offer;
}

interface UploadRefPayload {
	a: 1;
	u: string;
	s: string;
	r: Record<string, unknown>;
	/** The fallback line the offer gave, for confirm to repeat. */
	f?: string;
}

function signUploadRef(userId: string, store: string, ref: Record<string, unknown>, fallbackMessage?: string): string {
	return signState({ a: 1, u: userId, s: store, r: ref, ...(fallbackMessage ? { f: fallbackMessage } : {}) } satisfies UploadRefPayload);
}

/**
 * After a `"put"` offer: what the upload left behind, from the store that
 * offered it. Null when the reference is not this account's, the store is not
 * on this install, or the object is not there.
 */
export async function confirmAccountUpload(
	userId: string,
	uploadRef: string,
	stores: readonly AccountStore[] = accountStores(),
): Promise<(AccountStored & { store: string; fallbackMessage?: string }) | null> {
	const v = verifyState<Partial<UploadRefPayload>>(uploadRef);
	if (v?.a !== 1 || v.u !== userId || typeof v.s !== "string" || !v.r) return null;
	// The person's own storage is not on the install's list: its ref names the connection.
	const store = v.s === OWN_STORE_ID ? await ownStoreForRef(userId, v.r) : stores.find((s) => s.id === v.s);
	if (!store?.confirmUpload) return null;
	const stored = await store.confirmUpload(v.r, { userId });
	if (!stored) return null;
	return {
		...stored,
		ledger: { ...stored.ledger, store: store.id },
		store: store.id,
		...(typeof v.f === "string" && v.f ? { fallbackMessage: v.f } : {}),
	};
}

/**
 * The account's preferred store. A My Files upload starts at the store that
 * holds My Files, so it lands where the My Files browser lists it (HighLevel
 * by default); `preferred_storage` is where generated files go, and My Files
 * never followed it.
 */
async function preferenceFor(
	request: AccountStoreRequest,
	given: string | null | undefined,
	stores: readonly AccountStore[],
): Promise<string | null> {
	if (given !== undefined) return given;
	if (request.area === "my-files") return myFilesHomeOf(stores)?.id ?? null;
	return readPreference(request.userId);
}

/**
 * The store that holds My Files on this install: the first, in the install's
 * order, with a My Files browser (HighLevel by default). Never the person's
 * preference (see preferenceFor).
 */
export function myFilesStore(stores: readonly AccountStore[] = accountStores()): AccountStore & { myFiles: AccountMyFiles } {
	const store = myFilesHomeOf(stores);
	if (!store?.myFiles) throw new MyFilesError(500, "No account store on this install holds My Files (ACCOUNT_STORES).");
	return store as AccountStore & { myFiles: AccountMyFiles };
}

/**
 * The store that holds this person's My Files: their own storage when they
 * chose one for uploads and this install can browse it, else the install's
 * ({@link myFilesStore}).
 */
export async function myFilesStoreFor(
	userId: string,
	opts: { stores?: readonly AccountStore[]; own?: OwnStore | null } = {},
): Promise<AccountStore & { myFiles: AccountMyFiles }> {
	const own = opts.own !== undefined ? opts.own : await ownStoreFor(userId, "input");
	const stores = opts.stores ?? accountStores();
	// "Keep a copy": account storage keeps My Files, their folder only gets copies.
	if (own?.store?.myFiles && !own.keepCopy) {
		// Their folder, with account storage as one folder in it: what they had
		// there before, and uploads that could not reach their storage.
		const install = myFilesHomeOf(stores);
		if (!install?.myFiles) return own.store as AccountStore & { myFiles: AccountMyFiles };
		return { ...own.store, myFiles: withAccountShelf(own.store.myFiles, install.myFiles) };
	}
	return myFilesStore(stores);
}

function myFilesHomeOf(stores: readonly AccountStore[]): AccountStore | null {
	return [...accountStoreChain(null, stores), ...stores].find((s) => s.myFiles) ?? null;
}

async function readPreference(userId: string): Promise<string | null> {
	const { data } = await getServiceSupabase().from("users").select("preferred_storage").eq("id", userId).maybeSingle();
	return (data?.preferred_storage as string | null | undefined) ?? null;
}
