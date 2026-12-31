/**
 * lib/storage/object-ledger.ts — Recording *what* we uploaded, so it can be
 * deleted later.
 *
 * A MediaItem, a template asset and a render row all keep a public URL. None of
 * them keep the thing a delete actually needs: HighLevel deletes by file id,
 * Supabase deletes by bucket + path. Without that, an upload that later becomes
 * unreferenced can be identified as waste but not removed — which is how a
 * storage bill grows with nothing to point at.
 *
 * Recording is best-effort by design. An upload that succeeded must not fail
 * because bookkeeping failed; an unrecorded object is a missed cleanup
 * opportunity, while a rejected upload is lost work. Every write here logs and
 * swallows.
 *
 * This module never decides what is garbage. Deciding requires live reference
 * data (saved templates point at these URLs), which is the reconcile pass's job.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { TRIAL_OUTPUT_KIND } from "@/lib/my-files/fallback";
import { markGhlStorageChanged } from "@/lib/storage/provider-file-index";
import type { SampledContent } from "@/lib/source/identity-write";
import { highLevelFileIdFromUrl, isHighLevelFileHost } from "@/lib/storage/urls";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * `provider` column: the three first stores' own names, or a later account
 * store's id (lib/storage/account), whose row then carries `store`, `ref` and
 * `counted` itself. For the first three a trigger derives those from the
 * provider columns (supabase/schema.sql).
 */
export type StorageProvider = "ghl" | "supabase" | (string & {});

export interface StorageObjectRecord {
	userId: string;
	provider: StorageProvider;
	/** The public URL as persisted by callers — the join key for reference checks. */
	url: string;
	ghlMediaId?: string | null;
	ghlLocationId?: string | null;
	supabaseBucket?: string | null;
	supabasePath?: string | null;
	/** A later account store's id; derived for ghl/supabase. */
	store?: string | null;
	/** That store's own name for the object, what deleting it needs. */
	ref?: Record<string, unknown> | null;
	/** Whether the object counts against the account's cap (a place we pay for). */
	counted?: boolean | null;
	filename?: string | null;
	contentType?: string | null;
	sizeBytes?: number | null;
	/** What it is: 'render' | 'asset' | 'tts' | 'thumbnail' | … A browser's word goes through {@link reportedKind}. */
	kind?: string | null;
	projectId?: string | null;
	templateId?: string | null;
	/**
	 * What was measured of the stored content (lib/source/bundle/fingerprint.ts);
	 * for part 1 of a split upload, the whole file. Kept on the file's identity
	 * while SOURCE_IDENTITY_WRITE is on, not in the ledger row.
	 */
	sampled?: SampledContent | null;
	/**
	 * The provider file id is the browser's report, not this server's reading
	 * of the provider's answer. Its measurement is kept, but the account is not
	 * recorded as the address's owner: a report must not make another
	 * account's file this one's.
	 */
	fileIdFromBrowser?: boolean;
}

/**
 * The kind of a template's thumbnail that this server saved itself
 * (lib/template/thumbnail-cleanup.ts). A row of this kind is the only one whose
 * file is deleted on the row's word alone.
 */
export const TEMPLATE_THUMBNAIL_KIND = "template-thumbnail";

/**
 * The kind of a file that a browser reports: what it says, but none that only
 * this server gives, as those decide what is deleted and what is not counted.
 */
export function reportedKind(kind: unknown): string {
	return typeof kind === "string" && kind && kind !== TEMPLATE_THUMBNAIL_KIND && kind !== TRIAL_OUTPUT_KIND ? kind : "asset";
}

export interface LedgerObject {
	id: string;
	userId: string;
	provider: StorageProvider;
	url: string;
	ghlMediaId: string | null;
	ghlLocationId: string | null;
	supabaseBucket: string | null;
	supabasePath: string | null;
	/** The account store holding it: highlevel, supabase, or a later store's id. */
	store: string;
	/** The store's own name for the object. */
	ref: Record<string, unknown> | null;
	sizeBytes: number | null;
	kind: string | null;
	createdAt: string;
}

/**
 * True when the row carries enough to actually delete the object. A row without
 * it is still worth having (it proves the bytes exist and where), but a
 * reconcile must not report it as deletable. A later account store's object is
 * deletable when it has a ref and `storeDeletes` says that store can delete.
 */
export function isDeletable(object: LedgerObject, storeDeletes: (store: string) => boolean = () => false): boolean {
	// Not on the seam yet: the first two stores' rows are read by provider name and their own columns, keep in step with lib/storage/account/index.ts.
	if (object.provider === "ghl") {
		return Boolean(object.ghlMediaId && object.ghlLocationId);
	}
	if (object.provider === "supabase") {
		return Boolean(object.supabaseBucket && object.supabasePath);
	}
	return Boolean(object.ref && Object.keys(object.ref).length > 0 && storeDeletes(object.store));
}

/**
 * The HighLevel location each of these uploads went into, by the URL the
 * upload returned. A URL with no ledger row, or a row with no location, is
 * left out. Never throws: an unknown location is an answer callers handle.
 */
export async function ledgerLocationsByUrl(
	urls: string[],
	supabase?: SupabaseClient,
): Promise<Map<string, string>> {
	const found = new Map<string, string>();
	const wanted = Array.from(new Set(urls.filter(Boolean)));
	if (wanted.length === 0) return found;
	try {
		const db = supabase ?? getServiceSupabase();
		for (let i = 0; i < wanted.length; i += 80) {
			const { data, error } = await db
				.from("storage_objects")
				.select("url, ghl_location_id")
				.in("url", wanted.slice(i, i + 80));
			if (error) {
				console.warn("[storage-ledger] location read failed:", error.message);
				continue;
			}
			for (const row of data ?? []) {
				if (typeof row.url === "string" && typeof row.ghl_location_id === "string" && row.ghl_location_id) {
					found.set(row.url, row.ghl_location_id);
				}
			}
		}
	} catch (err) {
		console.warn("[storage-ledger] location read failed:", err instanceof Error ? err.message : err);
	}
	return found;
}

/**
 * True when what a browser says of an upload is not to be recorded for this
 * account: a row at this URL, or for this HighLevel file id, is another
 * account's, the row at this URL names another file, or that cannot be read.
 * Rows are written by URL, so the report would take that row over.
 */
export async function ledgerHeldByAnother(userId: string, url: string, mediaId: string | null): Promise<boolean> {
	const supabase = getServiceSupabase();
	const byUrl = await supabase.from("storage_objects").select("user_id, ghl_media_id").eq("url", url).limit(1).maybeSingle();
	if (byUrl.error || (byUrl.data && byUrl.data.user_id !== userId)) return true;
	if (!mediaId) return false;
	if (byUrl.data?.ghl_media_id && byUrl.data.ghl_media_id !== mediaId) return true;
	const byId = await supabase
		.from("storage_objects")
		.select("user_id")
		.eq("ghl_media_id", mediaId)
		.neq("user_id", userId)
		.limit(1)
		.maybeSingle();
	return !!byId.error || !!byId.data;
}

/** Record an upload. Never throws: see the module note on best-effort. */
export async function recordStorageObject(
	record: StorageObjectRecord,
	supabase?: SupabaseClient,
): Promise<void> {
	if (!record.url || !record.userId) return;
	try {
		const db = supabase ?? getServiceSupabase();
		const { error } = await db.from("storage_objects").upsert(
			{
				user_id: record.userId,
				provider: record.provider,
				url: record.url,
				ghl_media_id: record.ghlMediaId ?? null,
				ghl_location_id: record.ghlLocationId ?? null,
				supabase_bucket: record.supabaseBucket ?? null,
				supabase_path: record.supabasePath ?? null,
				// A later store names itself; the trigger fills these for ghl/supabase.
				store: record.store ?? record.provider,
				ref: record.ref ?? null,
				counted: record.counted ?? false,
				filename: record.filename ?? null,
				content_type: record.contentType ?? null,
				size_bytes: record.sizeBytes ?? null,
				kind: record.kind ?? null,
				project_id: record.projectId ?? null,
				template_id: record.templateId ?? null,
			},
			{ onConflict: "url" },
		);
		if (error) console.warn("[storage-ledger] record failed:", error.message);
		// A new file in My Files: our index of that folder is behind until the
		// next walk (lib/storage/provider-file-index.ts).
		// The same for a location of the person's own.
		// Not on the seam yet: only HighLevel's folder index is told, by provider name, keep in step with lib/storage/account/index.ts.
		if (record.provider === "ghl") {
			await markGhlStorageChanged(db, record.userId, record.ghlLocationId ?? "");
		}
		// What was measured of the bytes goes on the file's identity
		// (SOURCE_IDENTITY_WRITE). Loaded only here: lazy imports from client
		// code reach this module, and identity is server only. Never throws.
		if (record.sampled) {
			const { identityStored, ledgerAddress } = await import("@/lib/source/identity-write");
			const at = ledgerAddress(record);
			if (at) {
				await identityStored(db, at, {
					what: "upload",
					sampled: record.sampled,
					userId: record.fileIdFromBrowser ? null : record.userId,
				});
			}
		}
	} catch (err) {
		console.warn("[storage-ledger] record failed:", err);
	}
}

/** An address as `copied_from_url` keeps it: without its query string (a download name, a signed link's token) or fragment. */
export function copiedFromKey(url: string): string {
	return url.split("#")[0].split("?")[0];
}

/**
 * The live copies this account already has of the file at `originalUrl`
 * (template re-hosting, lib/my-files/upload.ts), oldest first. Empty when
 * there is none, and when it cannot be told (a read that fails, an install
 * whose database has no `copied_from_url` yet): the caller then copies, as
 * it did before. Never throws.
 */
export async function rehostedCopiesOf(
	userId: string,
	originalUrl: string,
	supabase?: Pick<SupabaseClient, "from">,
): Promise<string[]> {
	try {
		const db = supabase ?? getServiceSupabase();
		const { data, error } = await db
			.from("storage_objects")
			.select("url")
			.eq("user_id", userId)
			.eq("copied_from_url", copiedFromKey(originalUrl))
			.is("deleted_at", null)
			.order("created_at", { ascending: true })
			.limit(10);
		if (error) {
			console.warn("[storage-ledger] copy lookup failed:", error.message);
			return [];
		}
		return (data ?? []).map((row) => (row as { url?: unknown }).url).filter((u): u is string => typeof u === "string" && u.length > 0);
	} catch (err) {
		console.warn("[storage-ledger] copy lookup failed:", err instanceof Error ? err.message : err);
		return [];
	}
}

/**
 * Say which file the copy at `copyUrl` was made from. The upload records its
 * own row without waiting (lib/my-files/upload.ts), so this writes only the
 * columns it knows, in either order with that write. Never throws: a copy
 * that is not named is made once more, which is what happened before.
 */
export async function noteRehostedFrom(
	copy: { userId: string; provider: StorageProvider; url: string; originalUrl: string },
	supabase?: Pick<SupabaseClient, "from">,
): Promise<void> {
	if (!copy.url || !copy.userId || !copy.originalUrl) return;
	try {
		const db = supabase ?? getServiceSupabase();
		const { error } = await db
			.from("storage_objects")
			.upsert(
				{ user_id: copy.userId, provider: copy.provider, url: copy.url, copied_from_url: copiedFromKey(copy.originalUrl) },
				{ onConflict: "url" },
			);
		if (error) console.warn("[storage-ledger] copy not named:", error.message);
	} catch (err) {
		console.warn("[storage-ledger] copy not named:", err instanceof Error ? err.message : err);
	}
}

/** Live (not-yet-deleted) rows, oldest first. */
export async function listLedgerObjects(
	opts: { userId?: string; olderThanDays?: number; limit?: number } = {},
	supabase?: SupabaseClient,
): Promise<LedgerObject[]> {
	const db = supabase ?? getServiceSupabase();
	let query = db
		.from("storage_objects")
		.select(
			"id, user_id, provider, url, ghl_media_id, ghl_location_id, supabase_bucket, supabase_path, store, ref, size_bytes, kind, created_at",
		)
		.is("deleted_at", null)
		.order("created_at", { ascending: true })
		.limit(opts.limit ?? 5000);
	if (opts.userId) query = query.eq("user_id", opts.userId);
	if (opts.olderThanDays != null) {
		const cutoff = new Date(Date.now() - opts.olderThanDays * 86_400_000);
		query = query.lt("created_at", cutoff.toISOString());
	}
	const { data, error } = await query;
	if (error) throw new Error(`storage_objects read failed: ${error.message}`);
	return (data ?? []).map((r) => ({
		id: r.id as string,
		userId: r.user_id as string,
		provider: r.provider as StorageProvider,
		url: r.url as string,
		ghlMediaId: (r.ghl_media_id as string | null) ?? null,
		ghlLocationId: (r.ghl_location_id as string | null) ?? null,
		supabaseBucket: (r.supabase_bucket as string | null) ?? null,
		supabasePath: (r.supabase_path as string | null) ?? null,
		store: (r.store as string | null) ?? String(r.provider),
		ref: (r.ref as Record<string, unknown> | null) ?? null,
		sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
		kind: (r.kind as string | null) ?? null,
		createdAt: String(r.created_at),
	}));
}

/** Mark a row deleted so a later pass does not retry the same delete. */
export async function markStorageObjectDeleted(
	id: string,
	reason: string,
	supabase?: SupabaseClient,
): Promise<void> {
	const db = supabase ?? getServiceSupabase();
	const { error } = await db
		.from("storage_objects")
		.update({ deleted_at: new Date().toISOString(), delete_reason: reason })
		.eq("id", id);
	if (error)
		console.warn("[storage-ledger] mark deleted failed:", error.message);
}

/** A live HighLevel row as a move or a delete reads it. */
export interface GhlLedgerRow {
	id: string;
	url: string;
	ghl_media_id: string | null;
	ghl_location_id: string | null;
	size_bytes: number | null;
	kind: string | null;
	filename: string | null;
	content_type: string | null;
	project_id: string | null;
	template_id: string | null;
	created_at: string;
}

/** What an upload's row says beyond where the bytes are. A moved file's row keeps it. */
const UPLOAD_DETAILS = [
	"kind",
	"filename",
	"content_type",
	"project_id",
	"template_id",
	"created_at",
] as const;

const GHL_ROW_COLUMNS = ["id", "url", "ghl_media_id", "ghl_location_id", "size_bytes", ...UPLOAD_DETAILS].join(", ");

/**
 * This account's live rows for one HighLevel file: provider "ghl", in its
 * location or with none recorded, naming one of its media ids or URLs.
 *
 * Both keys, because one file has two addresses. An upload before 2026-11-10
 * was answered with assets.cdn.filesafe.space/{location}/media/…, and its row
 * holds that, while HighLevel's listing now gives the same file as
 * files.leadconnectorhq.com/file/{id}/{name} (lib/storage/urls.ts). The media
 * id is the same under both. A row with no location still names this file: a
 * media id is one file wherever it is, and app/api/recorder/complete records
 * none.
 *
 * Another account's rows are never read, so never changed. Throws when a read
 * fails.
 */
export async function ghlFileLedgerRows(
	db: SupabaseClient,
	file: { userId: string; locationId: string; mediaIds: readonly string[]; urls: readonly string[] },
): Promise<GhlLedgerRow[]> {
	const by = async (column: "ghl_media_id" | "url", values: readonly string[]) => {
		const wanted = Array.from(new Set(values.filter(Boolean)));
		if (wanted.length === 0) return [];
		const { data, error } = await db
			.from("storage_objects")
			.select(GHL_ROW_COLUMNS)
			.eq("user_id", file.userId)
			.eq("provider", "ghl")
			.is("deleted_at", null)
			.in(column, wanted);
		if (error) throw new Error(`storage_objects read failed: ${error.message}`);
		return (data ?? []) as unknown as GhlLedgerRow[];
	};
	const rows = new Map<string, GhlLedgerRow>();
	for (const row of [...(await by("ghl_media_id", file.mediaIds)), ...(await by("url", file.urls))]) {
		if (row.ghl_location_id && row.ghl_location_id !== file.locationId) continue;
		rows.set(row.id, row);
	}
	return Array.from(rows.values());
}

/** True for a URL on a host HighLevel serves a file's own bytes from (lib/storage/urls.ts). */
function onHighLevelFileHost(url: string): boolean {
	try {
		return isHighLevelFileHost(new URL(url).hostname);
	} catch {
		return false;
	}
}

/** By then HighLevel had put the file's id in every address it gives an upload (since 2026-11-10, lib/storage/urls.ts). */
const IDS_IN_ADDRESSES_BY = Date.parse("2026-11-11T00:00:00Z");

/**
 * Whether this row's address is the one HighLevel gave the upload. An address
 * with the file's id in it says so itself. The older kind names the location
 * alone, and a browser reports its own uploads (app/api/editor/record-direct-upload):
 * it could report anybody's address with a file of its own, or its own address
 * with anybody's file. When the row was made is ours to say, so an older
 * address counts on a row as old as that.
 */
export function addressOfItsFile(row: Pick<GhlLedgerRow, "url" | "ghl_media_id" | "created_at">, locationId: string): boolean {
	if (!onHighLevelFileHost(row.url)) return false;
	const named = highLevelFileIdFromUrl(row.url);
	if (named) return named === (row.ghl_media_id ?? "").toLowerCase();
	return Date.parse(row.created_at) < IDS_IN_ADDRESSES_BY && new URL(row.url).pathname.startsWith(`/${locationId}/`);
}

/**
 * The addresses this account's live ledger rows hold for these HighLevel
 * files, by media id: {@link ghlFileLedgerRows} read by media id alone, so a
 * row is never taken for its URL. A move points references at the copy from
 * these as well as from the listing's URL (integrations/highlevel/media-relocate.ts), for
 * every account, so only an address on HighLevel's own file hosts is given,
 * and only one that is this file's ({@link addressOfItsFile}). Throws when a
 * read fails.
 */
export async function ghlFileLedgerUrls(
	db: SupabaseClient,
	files: { userId: string; locationId: string; mediaIds: readonly string[] },
): Promise<Map<string, string[]>> {
	const found = new Map<string, string[]>();
	for (const row of await ghlFileLedgerRows(db, { ...files, urls: [] })) {
		const mediaId = row.ghl_media_id ?? "";
		if (!mediaId || !addressOfItsFile(row, files.locationId)) continue;
		const urls = found.get(mediaId) ?? [];
		if (!urls.includes(row.url)) found.set(mediaId, [...urls, row.url]);
	}
	return found;
}

/** Why a second row naming a moved file stops counting: the row the move kept counts the same bytes. */
export const MOVED_FILE_DUPLICATE = "duplicate row of a moved file";

export interface GhlLedgerMove {
	userId: string;
	locationId: string;
	/** The original: its media id, and the URL the move read it from. */
	from: { mediaId: string; url: string };
	/** The copy that replaces it, with what a new row records when the original has none. */
	to: { mediaId: string; url: string; filename: string; contentType: string; sizeBytes: number };
}

export type GhlLedgerMoveResult =
	| { outcome: "moved"; rowId: string; retired: string[] }
	| { outcome: "inserted" }
	| { outcome: "failed"; reason: string };

/** Postgres' unique_violation: here, storage_objects_url_key, which holds over every row. */
const UNIQUE_VIOLATION = "23505";

/** Which row a move keeps, lowest first. */
function keepRank(row: GhlLedgerRow, move: GhlLedgerMove): number {
	// The URL is unique over every row, so no other row could take it.
	if (row.url === move.to.url) return 0;
	if (row.ghl_media_id === move.from.mediaId) return 1;
	if (row.url === move.from.url) return 2;
	return 3;
}

/**
 * Point a moved HighLevel file's ledger row at its copy, so storage use stays
 * the same: one live row for the file, holding the copy's URL and media id.
 *
 * The row is found by the original's media id as well as its URL
 * ({@link ghlFileLedgerRows}). By URL alone, a row written under the upload's
 * address was missed, a second row inserted, and the file counted twice, the
 * first row naming a media id HighLevel had deleted (seen 2026-11-18). The row
 * keeps its kind, name and creation time, so a free-credit result stays
 * uncounted after a move. With no row, one is inserted.
 *
 * When more than one row names the file, one is kept and the others are
 * marked deleted ({@link MOVED_FILE_DUPLICATE}): they count bytes the kept row
 * counts. The kept row is the one already at the copy's URL if there is one
 * (the nightly ledger sync can list the copy while the move runs), and it then
 * takes the upload's details from the original's row; otherwise the
 * original's row by media id, then by URL, the oldest first.
 *
 * Never throws (module note). A failed read writes nothing: an insert on a
 * guess is how a second row is made.
 */
export async function moveGhlLedgerRow(
	move: GhlLedgerMove,
	supabase?: SupabaseClient,
): Promise<GhlLedgerMoveResult> {
	try {
		const db = supabase ?? getServiceSupabase();
		// A second pass when the copy's URL was taken after the read (the nightly
		// ledger sync records files it lists): the read then returns that row.
		for (let pass = 1; ; pass++) {
			const rows = await ghlFileLedgerRows(db, {
				userId: move.userId,
				locationId: move.locationId,
				mediaIds: [move.from.mediaId, move.to.mediaId],
				urls: [move.from.url, move.to.url],
			});
			if (rows.length === 0) {
				// Not an upsert: that would take over a row at this URL the read did not return, another account's or a deleted one.
				const { error } = await db.from("storage_objects").insert({
					user_id: move.userId,
					provider: "ghl",
					url: move.to.url,
					ghl_media_id: move.to.mediaId,
					ghl_location_id: move.locationId,
					filename: move.to.filename,
					content_type: move.to.contentType,
					size_bytes: move.to.sizeBytes,
					kind: "asset",
				});
				if (error?.code === UNIQUE_VIOLATION && pass === 1) continue;
				if (error) throw new Error(`insert failed: ${error.message}`);
				return { outcome: "inserted" };
			}
			const time = (row: GhlLedgerRow) => Date.parse(row.created_at) || 0;
			const ranked = [...rows].sort(
				(a, b) => keepRank(a, move) - keepRank(b, move) || time(a) - time(b) || a.id.localeCompare(b.id),
			);
			const kept = ranked[0];
			const original = ranked.find((row) => [1, 2].includes(keepRank(row, move)));
			const details =
				original && original !== kept ? Object.fromEntries(UPLOAD_DETAILS.map((column) => [column, original[column]])) : {};
			const { error } = await db
				.from("storage_objects")
				.update({
					...details,
					url: move.to.url,
					ghl_media_id: move.to.mediaId,
					ghl_location_id: move.locationId,
					...(kept.size_bytes == null ? { size_bytes: move.to.sizeBytes } : {}),
				})
				.eq("id", kept.id);
			if (error?.code === UNIQUE_VIOLATION && pass === 1) continue;
			if (error) throw new Error(`update failed: ${error.message}`);
			const retired = ranked.slice(1).map((row) => row.id);
			for (const id of retired) await markStorageObjectDeleted(id, MOVED_FILE_DUPLICATE, db);
			return { outcome: "moved", rowId: kept.id, retired };
		}
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		console.warn(`[storage-ledger] move ${move.from.mediaId} -> ${move.to.mediaId} not recorded: ${reason}`);
		return { outcome: "failed", reason };
	}
}

/**
 * Mark every live row of a deleted HighLevel file deleted: this account's,
 * found by its media id as well as its URLs ({@link ghlFileLedgerRows}).
 * Returns the ids of the rows found (a failed mark is logged, as
 * markStorageObjectDeleted logs it). Never throws.
 */
export async function markGhlFileDeleted(
	file: { userId: string; locationId: string; mediaId: string; urls: readonly string[] },
	reason: string,
	supabase?: SupabaseClient,
): Promise<string[]> {
	try {
		const db = supabase ?? getServiceSupabase();
		const rows = await ghlFileLedgerRows(db, {
			userId: file.userId,
			locationId: file.locationId,
			mediaIds: [file.mediaId],
			urls: file.urls,
		});
		for (const row of rows) await markStorageObjectDeleted(row.id, reason, db);
		return rows.map((row) => row.id);
	} catch (err) {
		console.warn("[storage-ledger] mark deleted failed:", err instanceof Error ? err.message : err);
		return [];
	}
}
