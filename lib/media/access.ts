/**
 * lib/media/access.ts — one answer to "can this user see this file?".
 *
 * Before per-file sharing existed, that question was answered independently by
 * every read path, each inferring it from wherever the file happened to live:
 * the Sources tab from the accordion it was listed under, transcript search from
 * the caller's pipeline selections, project media from project_members.
 * Nothing was wrong with the rule; the problem was having several copies of it. One of those
 * copies trusted HighLevel to scope a search by folder, which it does not do,
 * and every user's My Files became searchable by every other user.
 *
 * So this module is a consolidation before it is a new feature. It states the
 * reachability rule once:
 *
 *   1. you own the catalogued file, or hold a media_shares grant on it;
 *   2. the catalogued file is project-visible and you are in that project;
 *   3. you can reach it at the provider — a HighLevel location granted to you, or your own subtree of the shared My Files
 *      location;
 *   4. it sits in a project you belong to, is selected in a pipeline you own
 *      or collaborate on, or is placed on a template that pipeline uses.
 *      Template placement does not open the rest of that owner's library.
 *
 * Rule 4, and the location a caller names for rule 3, take somebody's word for
 * which file it is. That word does not open a file our records hold for another
 * account that nothing links to the caller (lib/media/named-files.ts, asked
 * here by `fileStanding`).
 *
 * Rules 3 and 4 are the pre-existing behaviour, unchanged. Rules 1 and 2 are
 * what sharing adds. Access is the union: a grant widens reach and never
 * narrows it, so adopting this helper cannot take away access someone has today.
 *
 * Enforcement is here in TypeScript, over the service-role client, as it is for
 * projects and pipelines. RLS on the media_* tables is deny-all — a backstop,
 * not the mechanism. The consequence is that a read path which forgets to call
 * this helper is unguarded, which is why the reachability rule lives in exactly
 * one place and callers pass a file reference rather than reimplementing a query.
 *
 * Two shapes, because the callers differ. `resolveMediaAccess` answers for one
 * file (the proxy, the share routes, transcript reads). `listReachableFileRefs`
 * returns the whole set at once, for search, where asking per-file would mean a
 * query per candidate.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { type OwnSharedStorageWalk, type SharedWalkDeps, walkOwnSharedStorage } from "@/integrations/highlevel/browser";
import { isLibraryItemId, judgeNamedFiles, LIBRARY_ITEM_SOURCES, type NamedFile, type NameVerdict } from "@/lib/media/named-files";
import { myFilesHeld } from "@/lib/my-files/held";
import {
	type FileIndexScope,
	fileIndexReadEnabled,
	fileIndexTrustMs,
	indexedFileUrls,
	indexTrusted,
	listingMayConfirm,
	markUnseenChildrenGone,
	noteFoldersListed,
	readIndexedFiles,
	readWalkMeta,
	walkMayConfirm,
	writeWalk,
} from "@/lib/storage/provider-file-index";
import { selectionAdders, SHARED_STORAGE_SOURCE_ID } from "@/lib/pipeline/selected-files";
import {
	collectPipelineTemplateIds,
	collectTemplateMediaRefs,
	listTemplateEditRows,
	resolveTemplateMediaLocations,
	type TemplateEditRow,
} from "@/lib/pipeline/template-media";
import { effectiveSourceKit } from "@/lib/source/project-kit";
import { sharedGhlLocationId } from "@/lib/ghl/shared-location";

export type MediaRole = "owner" | "editor" | "viewer";

const ROLE_RANK: Record<MediaRole, number> = { viewer: 1, editor: 2, owner: 3 };

/**
 * How a file is named across providers: the same (provider, sourceId, fileId)
 * triple `normalizeSelectedFileSource` produces for pipeline selections, and the
 * unique key of `media_files`.
 */
export interface MediaFileRef {
	/** `HighLevel` | `SharedStorage`. */
	provider: string;
	/** HighLevel location id, `__shared_storage__`. */
	sourceId: string;
	/** The provider's own file id. */
	fileId: string;
}

/** Which rule granted access. Carried so failures are diagnosable. */
export type MediaAccessVia =
	| "owner"
	| "share"
	| "provider"
	| "project-media"
	| "selection";

export interface MediaAccess {
	role: MediaRole;
	via: MediaAccessVia;
	/** Catalogued owner, when the file has a media_files row. */
	ownerId: string | null;
	/** media_files.id, or null for a file nobody has shared yet. */
	catalogId: string | null;
}

export class MediaAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "MediaAccessError";
		this.status = status;
	}
}

export interface MediaFileRow {
	id: string;
	owner_id: string;
	provider: string;
	source_id: string;
	file_id: string;
	name: string;
	content_type: string | null;
	size_bytes: number | null;
	visibility: "private" | "project" | "shared";
}

const CATALOG_COLUMNS =
	"id, owner_id, provider, source_id, file_id, name, content_type, size_bytes, visibility";

/**
 * A missing or legacy source id still has to resolve. Selections written before
 * `normalizeSelectedFileSource` existed carried the bare provider name or a
 * random folder id; My Files is the only source whose id is a constant, so it is
 * the safe default.
 */
export function normalizeMediaRef(ref: MediaFileRef): MediaFileRef {
	const provider = ref.provider?.trim() || "";
	const fileId = ref.fileId?.trim() || "";
	let sourceId = ref.sourceId?.trim() || "";
	if (!sourceId || sourceId === provider) {
		sourceId = provider === "SharedStorage" ? SHARED_STORAGE_SOURCE_ID : "";
	}
	return { provider, sourceId, fileId };
}

export function mediaRoleSatisfies(
	actor: MediaRole,
	required: MediaRole,
): boolean {
	return ROLE_RANK[actor] >= ROLE_RANK[required];
}

/* ------------------------------------------------------------------ */
/*  Catalog lookups                                                    */
/* ------------------------------------------------------------------ */

export async function findCatalogedFile(
	supabase: SupabaseClient,
	ref: MediaFileRef,
): Promise<MediaFileRow | null> {
	const n = normalizeMediaRef(ref);
	if (!n.provider || !n.fileId) return null;

	// source_id is part of the unique key, but a selection can reach us without
	// one (see normalizeMediaRef). Match on it when known, and fall back to
	// (provider, file_id) otherwise — a provider file id is unique within a
	// provider, so the only cost is not distinguishing two accounts that both
	// expose the same id, which does not happen.
	let query = supabase
		.from("media_files")
		.select(CATALOG_COLUMNS)
		.eq("provider", n.provider)
		.eq("file_id", n.fileId);
	if (n.sourceId) query = query.eq("source_id", n.sourceId);

	const { data } = await query.limit(1).maybeSingle();
	return (data as MediaFileRow | null) ?? null;
}

/* ------------------------------------------------------------------ */
/*  Provider-level reachability (pre-existing rules)                   */
/* ------------------------------------------------------------------ */

async function reachesGhlLocation(
	supabase: SupabaseClient,
	userId: string,
	locationId: string,
): Promise<boolean> {
	if (!locationId) return false;

	// Directly owned.
	const { data: owned } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", locationId)
		.eq("user_id", userId)
		.limit(1)
		.maybeSingle();
	if (owned) return true;

	// Or granted through a connection this user is on.
	const { data: memberships } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);
	const connectionIds = (memberships ?? [])
		.map((m) => m.connection_id as string)
		.filter(Boolean);
	if (connectionIds.length === 0) return false;

	const { data: granted } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", locationId)
		.in("connection_id", connectionIds)
		.limit(1)
		.maybeSingle();
	return !!granted;
}

/**
 * Whether `userId` holds any source of `provider` that a transcript read takes
 * when a caller names it (listReadableTranscriptFileIds with a sourceId, whose
 * probe is reachesGhlLocation): a HighLevel location they own or reach
 * through a connection.
 * Like that probe, it does not look for any file in it. False for any other
 * provider. A transcript save that names no source asks this
 * (lib/transcript/write-reach.ts).
 */
export async function holdsProviderSource(
	supabase: SupabaseClient,
	userId: string,
	provider: string,
): Promise<boolean> {
	if (!userId) return false;
	if (provider !== "HighLevel") return false;
	const { data: owned } = await supabase.from("ghl_locations").select("id").eq("user_id", userId).limit(1);
	if ((owned ?? []).length > 0) return true;
	const { data: memberships } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);
	const connectionIds = (memberships ?? []).map((m) => m.connection_id as string).filter(Boolean);
	if (connectionIds.length === 0) return false;
	const { data: granted } = await supabase
		.from("ghl_locations")
		.select("id")
		.in("connection_id", connectionIds)
		.limit(1);
	return (granted ?? []).length > 0;
}

/**
 * Whether a My Files object belongs to this user: a file in their own subtree
 * of the shared location.
 *
 * Our own index answers the common case in a few indexed reads when it lists
 * the file inside their own folder (lib/my-files/held.ts: its folders chain
 * up to that folder). Otherwise their own listing is read, the index while it
 * is trusted and a walk of their subtree when not — the same listing search
 * uses, so the two cannot disagree about what "yours" means.
 *
 * Not `storage_objects`: after a direct upload its media id is what the
 * browser reported (app/api/editor/record-direct-upload, upload-link/complete,
 * recorder/complete), so a row there names whatever id was sent, and taking
 * it as reach made anyone the holder, and then the catalog owner
 * (catalogFileForShare), of any My Files file they named.
 */
/** Whether a `storage_objects` row still counts as reach to a My Files file. On unless MY_FILES_LEDGER_REACH is 0 or false. */
export function ledgerReachOn(env: Record<string, string | undefined> = process.env): boolean {
	const v = String(env.MY_FILES_LEDGER_REACH ?? "").trim().toLowerCase();
	return v !== "0" && v !== "false";
}

/**
 * Which of `fileIds` are the person's own My Files items of this provider
 * (LIBRARY_ITEM_SOURCES). Only their own item counts: the address in it is
 * never enough, nor is another person's item. A read that fails finds none.
 */
export async function ownLibraryItemFiles(
	supabase: SupabaseClient,
	userId: string,
	provider: string,
	fileIds: readonly string[],
): Promise<Set<string>> {
	const source = Object.hasOwn(LIBRARY_ITEM_SOURCES, provider) ? LIBRARY_ITEM_SOURCES[provider] : null;
	const ids = Array.from(new Set(fileIds.filter(isLibraryItemId)));
	if (!userId || !source || ids.length === 0) return new Set();
	const { data, error } = await supabase
		.from("library_items")
		.select("id")
		.eq("user_id", userId)
		.eq("source", source)
		.in("id", ids);
	if (error) return new Set();
	return new Set((data ?? []).map((row) => String(row.id)));
}

export async function reachesSharedStorageFile(
	supabase: SupabaseClient,
	userId: string,
	fileId: string,
): Promise<boolean> {
	if (!fileId) return false;

	try {
		if ((await myFilesHeld(supabase, userId, [fileId])).has(fileId)) return true;
	} catch {
		// The index could not be read: the listing below asks HighLevel.
	}

	// Still taken unless MY_FILES_LEDGER_REACH=0: one upload in five has no live index row (measured
	// 2026-11-17), and without the ledger each check of such a file walks HighLevel. A row names whatever
	// id the browser sent, so it counts as any other name does: not for somebody else's file.
	if (ledgerReachOn()) {
		const { data: ledger } = await supabase
			.from("storage_objects")
			.select("id")
			.eq("ghl_media_id", fileId)
			.eq("user_id", userId)
			.limit(1)
			.maybeSingle();
		if (ledger && !(await othersFiles(supabase, userId, [fileId])).has(fileId)) return true;
	}

	try {
		const has = (files: Record<string, unknown>[]) => files.some((f) => String(f.id || f._id || "") === fileId);
		const listing = await ownSharedStorageListing(supabase, userId);
		if (has(listing.files)) return true;
		// The index can say yes; only HighLevel can say no. A file uploaded a
		// moment ago by a path that did not mark the index is found this way.
		if (!listing.fromIndex) return false;
		return has((await ownSharedStorageListing(supabase, userId, { fresh: true })).files);
	} catch {
		return false;
	}
}

/** `library_items.source` for a Sources-accordion provider. */
function projectMediaSource(provider: string): string | null {
	if (provider === "HighLevel" || provider === "SharedStorage") return "ghl";
	return null;
}

/**
 * Which of these library ids are the caller's own. A library is reached by its
 * owner only; anyone else reaches a file through a pipeline selection, a file
 * share or the team.
 */
async function ownLibraryIds(
	supabase: SupabaseClient,
	userId: string,
	libraryIds: string[],
): Promise<Set<string>> {
	const ids = Array.from(new Set(libraryIds.filter(Boolean)));
	if (ids.length === 0) return new Set();
	const { data } = await supabase
		.from("users")
		.select("library_id")
		.eq("id", userId)
		.maybeSingle();
	const own = (data?.library_id as string | null | undefined) ?? null;
	return new Set(own && ids.includes(own) ? [own] : []);
}

/**
 * The file sits in the caller's own media library. Note
 * `library_items.source_id` is the *file* id, not the account id that
 * `MediaFileRef.sourceId` holds.
 */
async function projectMediaAccess(
	supabase: SupabaseClient,
	userId: string,
	ref: MediaFileRef,
): Promise<MediaRole | null> {
	const source = projectMediaSource(ref.provider);
	if (!source) return null;

	const { data: rows } = await supabase
		.from("library_items")
		.select("library_id")
		.eq("source", source)
		.eq("source_id", ref.fileId)
		.limit(25);
	if (!rows || rows.length === 0) return null;

	const own = await ownLibraryIds(
		supabase,
		userId,
		rows.map((row) => row.library_id as string),
	);
	return own.size > 0 ? "editor" : null;
}

/* ------------------------------------------------------------------ */
/*  Shared My Files subtree walk                                       */
/* ------------------------------------------------------------------ */


// The walk of a person's My Files tree in the shared HighLevel location is
// HighLevel's own (integrations/highlevel/shared-walk.ts); the per-file check
// and search below both use it, so they answer "is this file yours?" alike.
export { type OwnSharedStorageWalk, walkOwnSharedStorage };

export interface OwnSharedStorageListing {
	files: Record<string, unknown>[];
	/** True when our own index answered and HighLevel was not asked. */
	fromIndex: boolean;
	/** False when some folder could not be listed: files may be missing. */
	complete: boolean;
	/** When this answer was true of HighLevel (ms), or null when never confirmed. */
	asOf: number | null;
	reason?: string;
	/** Set when not complete: a listing failed, or limits cut it (OwnSharedStorageWalk). */
	incomplete?: "failed" | "cut";
	/**
	 * The files this call's own walk listed from the person's folder down,
	 * without what the index held from before (a partial walk's `files` add
	 * that back). Set whenever HighLevel was walked.
	 */
	walked?: Record<string, unknown>[];
}

const SHARED_INDEX_PROVIDER = "SharedStorage";

function sharedIndexScope(userId: string): FileIndexScope {
	return { userId, provider: SHARED_INDEX_PROVIDER, locationId: sharedGhlLocationId() ?? "" };
}

/**
 * The caller's My Files, from our own index while it is trusted, otherwise
 * from a walk that then refreshes the index (lib/storage/provider-file-index.ts).
 * `fresh` always walks. `fromIndex` says which one answered.
 */
export async function ownSharedStorageListing(
	supabase: SupabaseClient,
	userId: string,
	opts: { fresh?: boolean; now?: () => number } = {},
	deps: SharedWalkDeps = {},
): Promise<OwnSharedStorageListing> {
	const now = opts.now ?? Date.now;
	const scope = sharedIndexScope(userId);
	const { ok, meta } = await readWalkMeta(supabase, scope);
	const trusted = ok && indexTrusted(meta, now(), fileIndexTrustMs());
	const reading = ok && fileIndexReadEnabled();
	if (reading && trusted && !opts.fresh) {
		const indexed = await readIndexedFiles(supabase, scope);
		if (indexed) {
			return {
				files: indexed as unknown as Record<string, unknown>[],
				fromIndex: true,
				complete: true,
				asOf: meta?.confirmedAt ?? now(),
			};
		}
	}

	const walkStart = now();
	let walk: OwnSharedStorageWalk;
	try {
		walk = await walkOwnSharedStorage(supabase, userId, deps);
	} catch (err) {
		// HighLevel could not be reached at all. What we last recorded is a
		// better answer than none, once reading the index is on.
		const indexed = reading ? await readIndexedFiles(supabase, scope) : null;
		if (indexed && indexed.length > 0) {
			return {
				files: indexed as unknown as Record<string, unknown>[],
				fromIndex: true,
				complete: false,
				asOf: meta?.confirmedAt ?? null,
				reason: err instanceof Error ? err.message : String(err),
				incomplete: "failed",
			};
		}
		throw err;
	}

	// Written at the cadence the index would be walked at, flag or no flag, so
	// a search typed letter by letter does not rewrite the same rows.
	if (ok && (!trusted || opts.fresh)) {
		await writeWalk(supabase, scope, {
			items: [...walk.folders, ...walk.files],
			walkStart,
			confirm: walkMayConfirm(meta, walkStart, walk.complete),
			reason: walk.reason ?? (walk.complete ? "changed too recently to confirm" : null),
		});
		// Each folder the walk read whole can answer for itself from now on,
		// whether or not the whole tree was confirmed.
		if (walk.listed?.length && listingMayConfirm(meta, walkStart)) {
			if (!walk.complete) {
				const seenIds = [...walk.folders, ...walk.files].map((item) => String(item.id || item._id || ""));
				await markUnseenChildrenGone(supabase, scope, walk.listed, walkStart, seenIds);
			}
			await noteFoldersListed(
				supabase,
				scope,
				walk.listed.map((folderId) => ({ folderId })),
				walkStart,
			);
		}
	}

	if (walk.complete || !reading) {
		return {
			files: walk.files,
			fromIndex: false,
			complete: walk.complete,
			asOf: walkStart,
			...(walk.reason ? { reason: walk.reason } : {}),
			...(walk.incomplete ? { incomplete: walk.incomplete } : {}),
			walked: walk.files,
		};
	}
	// A partial walk adds to what we knew; it never takes a file away.
	const indexed = (await readIndexedFiles(supabase, scope)) ?? [];
	const seen = new Set(walk.files.map((f) => String(f.id || f._id || "")));
	const kept = indexed.filter((f) => !seen.has(f.id)) as unknown as Record<string, unknown>[];
	return {
		files: [...walk.files, ...kept],
		fromIndex: false,
		complete: false,
		asOf: walkStart,
		reason: walk.reason,
		...(walk.incomplete ? { incomplete: walk.incomplete } : {}),
		walked: walk.files,
	};
}

export async function listOwnSharedStorageFiles(
	supabase: SupabaseClient,
	userId: string,
): Promise<Record<string, unknown>[]> {
	return (await ownSharedStorageListing(supabase, userId)).files;
}

export type PipelineLibraryFile = {
	id: string;
	name: string;
	url: string | null;
	contentType: string | null;
	provider: string;
	sourceId: string;
};

/**
 * Files selected on a pipeline this person owns or was added to, including the
 * project's shared kit when the pipeline has one.
 *
 * These can live in another account's folder of the shared HighLevel location.
 * Returning the selected file does not open that folder.
 */
export async function listPipelineLibraryFiles(
	supabase: SupabaseClient,
	userId: string,
): Promise<PipelineLibraryFile[]> {
	if (!userId) return [];
	const { data: pipelineShares } = await supabase
		.from("pipeline_shares")
		.select("pipeline_id")
		.eq("user_id", userId);
	const sharedIds = (pipelineShares ?? [])
		.map((row) => row.pipeline_id as string)
		.filter(Boolean);
	const { data: pipelines } = await supabase
		.from("pipeline_configs")
		.select("id, user_id, generation_settings")
		.or(
			sharedIds.length > 0
				? `user_id.eq.${userId},id.in.(${sharedIds.join(",")})`
				: `user_id.eq.${userId}`,
		);
	const out = new Map<string, PipelineLibraryFile>();
	const named: NamedFile[] = [];
	for (const pipeline of pipelines ?? []) {
		const gen = (pipeline.generation_settings as Record<string, unknown>) ?? {};
		const kit = effectiveSourceKit(gen);
		const adders = selectionAdders(gen.selectedFiles);
		for (const file of Object.values(kit.selectedFiles)) {
			if (!file.fileId || file.provider === "Rss" || file.provider === "Website") continue;
			named.push(chosenOn(pipeline, file.fileId, adders));
			if (out.has(file.fileId)) continue;
			out.set(file.fileId, {
				id: file.fileId,
				name: file.name?.trim() || "Pipeline file",
				url: file.url ?? null,
				contentType: file.contentType ?? null,
				provider: file.provider,
				sourceId: file.sourceId,
			});
		}
	}
	// The address our own listing of a HighLevel or My Files file last saw
	// beats the one frozen into the selection before the file moved (C1e). A
	// file that is somebody else's keeps the address it was chosen with.
	const files = [...out.values()];
	const listed = files.filter((f) => f.provider === "HighLevel" || f.provider === "SharedStorage").slice(0, PIPELINE_FILE_URL_LOOKUPS);
	if (listed.length > 0) {
		const looked = new Set(listed.map((f) => f.id));
		const verdicts = await judgeNamedFiles(supabase, userId, named.filter((f) => looked.has(f.fileId)), handedOn(supabase)).catch(
			() => new Map<string, NameVerdict>(),
		);
		const open = listed.filter((f) => (verdicts.get(f.id) ?? "others") !== "others");
		const urls = await indexedFileUrls(supabase, open.map((f) => f.id));
		for (const file of open) file.url = urls.get(file.id) ?? file.url;
	}
	return files;
}

/** Pipeline files whose address one listing looks up in our own index; past it the rest keep their selection's. */
const PIPELINE_FILE_URL_LOOKUPS = 2_000;

/* ------------------------------------------------------------------ */
/*  Bulk reachability (search)                                         */
/* ------------------------------------------------------------------ */

/** Which kind of reference made a file reachable. */
export type ReachableFileVia = "pipeline" | "template" | "project" | "share";

/** A file the caller can reach, with whatever metadata the reference carried. */
export interface ReachableFile {
	provider: string;
	sourceId: string;
	name?: string;
	url?: string | null;
	contentType?: string | null;
	/** The reference that made it reachable. The first one found wins. */
	via?: ReachableFileVia;
}

/**
 * Add the files in one `selectedFiles` / `selected_sources` value to `into`,
 * keyed by provider file id. A file already present keeps its first entry.
 */
export function collectSelectedFiles(
	raw: unknown,
	into: Map<string, ReachableFile>,
	via: ReachableFileVia = "pipeline",
): void {
	if (!raw || typeof raw !== "object") return;
	const entries = Array.isArray(raw) ? raw : Object.values(raw);
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		const file = entry as Record<string, unknown>;
		const fileId = typeof file.fileId === "string" ? file.fileId : "";
		const provider = typeof file.provider === "string" ? file.provider : "";
		const sourceId = typeof file.sourceId === "string" ? file.sourceId : "";
		if (!fileId || !provider) continue;
		if (into.has(fileId)) continue;
		into.set(fileId, {
			provider,
			sourceId: sourceId || SHARED_STORAGE_SOURCE_ID,
			name: typeof file.name === "string" ? file.name : undefined,
			url: typeof file.url === "string" ? file.url : null,
			contentType:
				typeof file.contentType === "string" ? file.contentType : null,
			via,
		});
	}
}

/**
 * Every file the caller can reach by reference, keyed by provider file id:
 * selected in a pipeline they own or collaborate on, placed on a template
 * that pipeline uses, selected in a project they can access, or shared with
 * them individually. A template grants only the filesafe
 * clips embedded in its edit, not the owner's other media. A file that is
 * somebody else's is left out, wherever it is named (lib/media/named-files.ts).
 *
 * Used where a per-file check would mean a query per candidate — chiefly
 * transcript search, whose corpus (`external_media_transcripts`) has no owner
 * column and so must be constrained to a known-reachable id list. `only` asks
 * about those ids alone.
 */
export async function listReachableFileRefs(
	supabase: SupabaseClient,
	userId: string,
	only?: ReadonlySet<string>,
): Promise<Map<string, ReachableFile>> {
	return (await reachableFileRefsListing(supabase, userId, only)).files;
}

/** PostgREST answers one read with at most this many rows (max_rows). */
const ROWS_PER_READ = 1000;

/** `listReachableFileRefs`, and whether every read behind it answered whole. */
export interface ReachableFileRefsListing {
	files: Map<string, ReachableFile>;
	/** False when a read failed or came back full: files may be missing. */
	complete: boolean;
	/**
	 * Set when not complete. "failed": a read failed, so trying again may
	 * help. "cut": a read came back with as many rows as one read returns, so
	 * there may have been more.
	 */
	incomplete?: "failed" | "cut";
	reason?: string;
}

/** A file chosen on a pipeline: its owner, everybody on it, and whoever put the file there are linked by that. */
function chosenOn(pipeline: { id?: unknown; user_id?: unknown }, fileId: string, adders: ReadonlyMap<string, string>): NamedFile {
	return {
		fileId,
		accounts: [pipeline.user_id, adders.get(fileId)].filter((id): id is string => typeof id === "string"),
		pipelineIds: typeof pipeline.id === "string" ? [pipeline.id] : [],
	};
}

/** What an account's pipelines, their templates and the file shares it was given name. */
interface NamedRefs {
	/** Each file as its first reference has it. */
	files: Map<string, ReachableFile>;
	/** Every place each file is named, with whom that links the account to. */
	named: NamedFile[];
	/** Files shared with the account by somebody who may (sharesOfNobody), or that the site put on a template of its own: nothing to ask. */
	given: Set<string>;
	failed?: string;
	cut?: string;
}

async function namedRefs(
	supabase: SupabaseClient,
	userId: string,
	only?: ReadonlySet<string>,
	opts: StandingOptions = {},
): Promise<NamedRefs> {
	const out: NamedRefs = { files: new Map(), named: [], given: new Set() };
	if (!userId) return out;
	/** Note a read that failed, or one that came back full and may have had more rows. */
	const check = (what: string, read: { data: unknown; error: { message: string } | null }) => {
		if (read.error) out.failed ??= `${what}: ${read.error.message}`;
		else if (Array.isArray(read.data) && read.data.length >= ROWS_PER_READ) out.cut ??= `${what}: ${ROWS_PER_READ} rows or more`;
	};

	const [sharesRead, fileSharesRead] =
		await Promise.all([
			supabase
				.from("pipeline_shares")
				.select("pipeline_id")
				.eq("user_id", userId),
			supabase
				.from("media_shares")
				.select(`file:file_id(${CATALOG_COLUMNS})`)
				.eq("user_id", userId),
		]);
	check("pipeline_shares", sharesRead);
	check("media_shares", fileSharesRead);
	const pipelineShares = sharesRead.data;
	const fileShares = fileSharesRead.data;

	// Pipelines owned, plus any shared with this user — a collaborator can
	// already see a pipeline's selected files in the Sources tab, so excluding
	// them would only make search worse than browsing.
	const sharedIds = (pipelineShares ?? [])
		.map((s) => s.pipeline_id as string)
		.filter(Boolean);

	const pipelinesRead = await supabase
		.from("pipeline_configs")
		.select("id, user_id, generation_settings")
		.or(
			sharedIds.length > 0
				? `user_id.eq.${userId},id.in.(${sharedIds.join(",")})`
				: `user_id.eq.${userId}`,
		);
	check("pipeline_configs", pipelinesRead);
	const pipelines = pipelinesRead.data;

	/** Each template, and the owners of the pipelines that use it. */
	const templates = new Map<string, Set<string>>();
	for (const row of pipelines ?? []) {
		const gen = (row.generation_settings ?? {}) as Record<string, unknown>;
		const chosen = new Map<string, ReachableFile>();
		collectSelectedFiles(gen.selectedFiles, chosen);
		const adders = selectionAdders(gen.selectedFiles);
		for (const [fileId, file] of chosen) {
			if (only && !only.has(fileId)) continue;
			if (!out.files.has(fileId)) out.files.set(fileId, file);
			out.named.push(chosenOn(row, fileId, adders));
		}
		for (const id of collectPipelineTemplateIds(gen)) {
			const owners = templates.get(id) ?? new Set<string>();
			if (typeof row.user_id === "string") owners.add(row.user_id);
			templates.set(id, owners);
		}
	}

	if (templates.size > 0) {
		const rows = await listTemplateEditRows(
			supabase,
			Array.from(templates.keys()),
		).catch((err: unknown) => {
			out.failed ??= `template edits: ${err instanceof Error ? err.message : String(err)}`;
			return [] as TemplateEditRow[];
		});
		const placed = rows.flatMap((row) =>
			collectTemplateMediaRefs(row.edit)
				.filter((ref) => !only || only.has(ref.fileId))
				.map((ref) => ({ ref, row })),
		);
		// A clip at HighLevel's newer address does not say which location holds it.
		await resolveTemplateMediaLocations(supabase, placed.map(({ ref }) => ref));
		for (const { ref, row } of placed) {
			// Whoever edits a template can place any clip on it, so it links to the
			// two owners alone, not to everybody on the pipeline.
			if (row.is_builtin) out.given.add(ref.fileId);
			else out.named.push({ fileId: ref.fileId, accounts: [row.user_id ?? "", ...(templates.get(row.id) ?? [])] });
			if (out.files.has(ref.fileId)) continue;
			out.files.set(ref.fileId, {
				provider: ref.provider,
				sourceId: ref.sourceId,
				url: ref.url,
				via: "template",
			});
		}
	}

	// Individually shared files. Added last so a reference carrying richer
	// metadata (a live URL, the name as selected) wins over the catalog row.
	const shared = (opts.ownOnly ? [] : (fileShares ?? [])).flatMap((row) => {
		const f = (Array.isArray(row.file) ? row.file[0] : row.file) as MediaFileRow | null | undefined;
		return f?.file_id && (!only || only.has(f.file_id)) ? [f] : [];
	});
	const ofNobody = await sharesOfNobody(supabase, shared).catch((err: unknown) => {
		out.failed ??= `who shared the files: ${err instanceof Error ? err.message : String(err)}`;
		return new Set(shared.map((f) => f.id));
	});
	for (const f of shared) {
		if (ofNobody.has(f.id)) continue;
		out.given.add(f.file_id);
		if (out.files.has(f.file_id)) continue;
		out.files.set(f.file_id, {
			provider: f.provider,
			sourceId: f.source_id,
			name: f.name,
			url: null,
			contentType: f.content_type,
			via: "share",
		});
	}
	return out;
}

/** `ownOnly`: what the account has by itself, without the files shared with it one by one. */
interface StandingOptions {
	ownOnly?: boolean;
}

/** How many of the people who shared files are asked about at once. */
const SHARERS_AT_ONCE = 4;

/**
 * Of these shared files, the ones whose sharer has no part in them: the
 * catalogue's owner is whoever shared the file first, and for a file nobody was
 * on record for yet that can be anybody. Answers catalogue ids; throws when it
 * cannot be read.
 */
async function sharesOfNobody(supabase: SupabaseClient, shared: readonly Pick<MediaFileRow, "id" | "owner_id" | "file_id">[]): Promise<Set<string>> {
	const bySharer = new Map<string, Map<string, string>>();
	for (const f of shared) bySharer.set(f.owner_id, (bySharer.get(f.owner_id) ?? new Map<string, string>()).set(f.id, f.file_id));
	const out = new Set<string>();
	const sharers = [...bySharer];
	for (let i = 0; i < sharers.length; i += SHARERS_AT_ONCE) {
		await Promise.all(
			sharers.slice(i, i + SHARERS_AT_ONCE).map(async ([sharer, files]) => {
				const standing = await fileStanding(supabase, sharer, [...new Set(files.values())], { ownOnly: true });
				for (const [id, fileId] of files) if (standing.get(fileId) === "others") out.add(id);
			}),
		);
	}
	return out;
}

/** Where somebody else names a file, for one that was handed on (NamedFileDeps). */
function handedOn(supabase: SupabaseClient, ownOnly = false) {
	return {
		namesOf: async (accountId: string, fileIds: ReadonlySet<string>) => {
			const { named, given, failed } = await namedRefs(supabase, accountId, fileIds, { ownOnly });
			if (failed) throw new Error(`where somebody else has the files could not be read: ${failed}`);
			return { named, given };
		},
	};
}

/**
 * Which of these files are somebody else's, going by the places given here
 * alone (`fileStanding` finds the places itself). Throws when that cannot be read.
 */
export async function othersAmongNamed(supabase: SupabaseClient, userId: string, named: readonly NamedFile[]): Promise<Set<string>> {
	const verdicts = await judgeNamedFiles(supabase, userId, named, handedOn(supabase));
	return new Set([...verdicts].flatMap(([fileId, verdict]) => (verdict === "others" ? [fileId] : [])));
}

/**
 * `listReachableFileRefs` with what it could not read said out loud. The
 * reads it leaves out on an error still leave them out (the files come back
 * all the same); the answer says so. Throws where that one throws.
 */
export async function reachableFileRefsListing(
	supabase: SupabaseClient,
	userId: string,
	only?: ReadonlySet<string>,
): Promise<ReachableFileRefsListing> {
	const { files, named, given, cut, ...read } = await namedRefs(supabase, userId, only);
	let failed = read.failed;
	const asked = named.filter((file) => !given.has(file.fileId));
	try {
		for (const fileId of await othersAmongNamed(supabase, userId, asked)) files.delete(fileId);
	} catch (err) {
		// Whose they are is not known, so none of them is handed out this time.
		failed ??= `whose files they are: ${err instanceof Error ? err.message : String(err)}`;
		for (const file of asked) files.delete(file.fileId);
	}

	if (failed) return { files, complete: false, incomplete: "failed", reason: failed };
	if (cut) return { files, complete: false, incomplete: "cut", reason: cut };
	return { files, complete: true };
}

/**
 * How this account stands to these files (lib/media/named-files.ts). By their
 * ids alone first, which answers nearly every file in one round of reads;
 * then, for those another account is on record for, by every place this
 * account has them. Throws when that cannot be read.
 */
export async function fileStanding(
	supabase: SupabaseClient,
	userId: string,
	fileIds: readonly string[],
	opts: StandingOptions = {},
): Promise<Map<string, NameVerdict>> {
	const out = await judgeNamedFiles(supabase, userId, fileIds.map((fileId) => ({ fileId })));
	const open = new Set([...out].flatMap(([fileId, verdict]) => (verdict === "others" ? [fileId] : [])));
	if (open.size === 0) return out;
	const { named, given, failed, cut } = await namedRefs(supabase, userId, open, opts);
	for (const fileId of given) out.set(fileId, "linked");
	const asked = named.filter((file) => !given.has(file.fileId));
	for (const [fileId, verdict] of await judgeNamedFiles(supabase, userId, asked, handedOn(supabase, opts.ownOnly))) out.set(fileId, verdict);
	// A place that could not be read may be the one that has the file.
	const unread = failed ?? cut;
	if (unread && [...open].some((fileId) => out.get(fileId) === "others")) throw new Error(`where the files are named could not be read: ${unread}`);
	return out;
}

/**
 * Which of these files are somebody else's as far as this account goes. When
 * that cannot be read, all of them are: none is handed out on a guess.
 */
export async function othersFiles(
	supabase: SupabaseClient,
	userId: string,
	fileIds: readonly string[],
): Promise<Set<string>> {
	try {
		const standing = await fileStanding(supabase, userId, fileIds);
		return new Set(fileIds.filter((fileId) => standing.get(fileId) === "others"));
	} catch (err) {
		console.warn("[media-access] whose files they are could not be read:", err);
		return new Set(fileIds);
	}
}

/**
 * Which of `fileIds` this caller may see the transcript of.
 *
 * Resolved in bulk rather than per file: callers arrive with up to 100 ids at a
 * time to paint transcript badges over a browsed folder, so a per-file check
 * would mean a hundred round trips.
 *
 * The bar is deliberately low, because a transcript is a discoverability feature
 * — it exists so nobody re-transcribes a file a colleague already did. Any of
 * these is enough: the caller produced the transcript; the file lives in a
 * HighLevel location they can browse; it sits in a project they belong to; it is
 * selected in a pipeline or project they can reach, or shared with them
 * directly; or, for My Files, it is in their own subtree. Where that is only a
 * name for the file, it is not enough for one of somebody else's (othersFiles).
 *
 * What it stops is the one thing that was genuinely wrong before: an unrelated
 * user reading the full transcript text of a stranger's video by knowing nothing
 * more than a provider file id.
 */
export async function listReadableTranscriptFileIds(
	supabase: SupabaseClient,
	userId: string,
	provider: string,
	fileIds: string[],
	/**
	 * The accordion source the ids were listed under, when the caller knows it.
	 * Optional because most callers predate it; supplying it is what makes a
	 * plain browse of a HighLevel location exact, including files uploaded
	 * straight into HighLevel that the object ledger has never seen.
	 */
	sourceId?: string | null,
): Promise<Set<string>> {
	const allowed = new Set<string>();
	if (!userId || fileIds.length === 0) return allowed;

	// Reaching a HighLevel location means being able to browse every file in
	// it, so every id listed under one is readable.
	//
	// Only that one. My Files is a single location shared by all users, divided by
	// a per-user folder rather than by source id, so reaching one file there says
	// nothing about the next.
	if (sourceId && provider === "HighLevel" && (await reachesGhlLocation(supabase, userId, sourceId))) {
		const others = await othersFiles(supabase, userId, fileIds);
		for (const id of fileIds) if (!others.has(id)) allowed.add(id);
		if (others.size === 0) return allowed;
	}

	const [{ data: mine }, reachable, { data: projectItems }, { data: ledger }] =
		await Promise.all([
			supabase
				.from("external_media_transcripts")
				.select("provider_file_id")
				.eq("provider", provider)
				.eq("created_by", userId)
				.in("provider_file_id", fileIds),
			listReachableFileRefs(supabase, userId, new Set(fileIds)).catch(
				() => new Map<string, ReachableFile>(),
			),
			supabase
				.from("library_items")
				.select("source_id, library_id")
				.in("source_id", fileIds),
			// The object ledger is what ties a HighLevel file id back to the location
			// it lives in, which is the unit people actually share storage by.
			supabase
				.from("storage_objects")
				.select("ghl_media_id, ghl_location_id, user_id")
				.in("ghl_media_id", fileIds),
		]);

	for (const row of mine ?? []) allowed.add(row.provider_file_id as string);
	for (const id of fileIds) if (reachable.has(id)) allowed.add(id);
	/** Files an upload record or a library item names: theirs unless they are somebody else's. */
	const named = new Set<string>();

	// Anyone who can browse a HighLevel location can already see every file in it,
	// so withholding the transcript of one would only cause duplicate work. Same
	// for a file this user uploaded, whoever transcribed it afterwards.
	const byLocation = new Map<string, string[]>();
	for (const row of ledger ?? []) {
		const id = (row.ghl_media_id as string) || "";
		if (!id) continue;
		if (row.user_id === userId) {
			named.add(id);
			continue;
		}
		const location = row.ghl_location_id as string | null;
		if (!location) continue;
		byLocation.set(location, [...(byLocation.get(location) ?? []), id]);
	}

	if (byLocation.size > 0) {
		const { data: reachableLocations } = await supabase
			.from("ghl_locations")
			.select("location_id, connection_id, user_id")
			.in("location_id", Array.from(byLocation.keys()));

		const { data: connectionMemberships } = await supabase
			.from("ghl_connection_users")
			.select("connection_id")
			.eq("user_id", userId);
		const myConnections = new Set(
			(connectionMemberships ?? []).map((m) => m.connection_id as string),
		);

		for (const loc of reachableLocations ?? []) {
			const mineDirectly = loc.user_id === userId;
			const viaConnection = myConnections.has(loc.connection_id as string);
			if (!mineDirectly && !viaConnection) continue;
			for (const id of byLocation.get(loc.location_id as string) ?? []) {
				named.add(id);
			}
		}
	}

	// The caller's own library, for files imported there but never selected
	// into a pipeline.
	if ((projectItems ?? []).length > 0) {
		const accessible = await ownLibraryIds(
			supabase,
			userId,
			(projectItems ?? []).map((row) => row.library_id as string),
		);
		for (const row of projectItems ?? []) {
			if (accessible.has(row.library_id as string)) {
				named.add(row.source_id as string);
			}
		}
	}
	const asked = [...named].filter((id) => !allowed.has(id));
	if (asked.length > 0) {
		const others = await othersFiles(supabase, userId, asked);
		for (const id of asked) if (!others.has(id)) allowed.add(id);
	}

	// Files named by their library item (a link, a copy in their own folder).
	const left = fileIds.filter((id) => !allowed.has(id));
	for (const id of await ownLibraryItemFiles(supabase, userId, provider, left)) allowed.add(id);

	if (provider === "SharedStorage" && allowed.size < fileIds.length) {
		try {
			const own = await listOwnSharedStorageFiles(supabase, userId);
			const ownIds = new Set(own.map((f) => String(f.id || f._id || "")));
			for (const id of fileIds) if (ownIds.has(id)) allowed.add(id);
		} catch {
			// Provider unavailable: fall through with what the other rules allowed.
		}
	}

	return allowed;
}

/* ------------------------------------------------------------------ */
/*  Single-file resolution                                             */
/* ------------------------------------------------------------------ */

/**
 * The caller's role on one file, or null when they cannot reach it at all.
 * Checks run cheapest-first and stop at the first grant.
 */
export async function resolveMediaAccess(
	supabase: SupabaseClient,
	userId: string,
	ref: MediaFileRef,
): Promise<MediaAccess | null> {
	const n = normalizeMediaRef(ref);
	if (!userId || !n.provider || !n.fileId) return null;

	const catalog = await findCatalogedFile(supabase, n);
	const base = {
		ownerId: catalog?.owner_id ?? null,
		catalogId: catalog?.id ?? null,
	};

	// The catalogue's first entry for it, the location a caller names, an item in
	// their library, a pipeline that has it: each says which file it is, and none
	// makes somebody else's file theirs.
	let asked: Promise<boolean> | undefined;
	const somebodyElses = () => {
		asked ??= othersFiles(supabase, userId, [n.fileId]).then((others) => others.has(n.fileId));
		return asked;
	};

	if (catalog) {
		if (catalog.owner_id === userId) {
			if (!(await somebodyElses())) return { role: "owner", via: "owner", ...base };
		} else {
			const { data: share } = await supabase
				.from("media_shares")
				.select("role")
				.eq("file_id", catalog.id)
				.eq("user_id", userId)
				.limit(1)
				.maybeSingle();
			const role = share?.role === "editor" || share?.role === "viewer" ? share.role : null;
			const given = role && (await sharesOfNobody(supabase, [catalog]).then((none) => !none.has(catalog.id), () => false));
			if (role && given) return { role, via: "share", ...base };
		}
	}

	if (
		n.provider === "HighLevel" &&
		(await reachesGhlLocation(supabase, userId, n.sourceId)) &&
		!(await somebodyElses())
	) {
		return { role: "editor", via: "provider", ...base };
	}

	if (
		n.provider === "SharedStorage" &&
		(await reachesSharedStorageFile(supabase, userId, n.fileId))
	) {
		return { role: "editor", via: "provider", ...base };
	}

	// A link kept as it is, a copy in their own folder, a file of a folder link
	// they pasted: the file is named by the library item, so it is theirs while
	// that item is.
	if ((await ownLibraryItemFiles(supabase, userId, n.provider, [n.fileId])).size > 0) {
		return { role: "editor", via: "provider", ...base };
	}

	const viaProjectMedia = await projectMediaAccess(supabase, userId, n);
	if (viaProjectMedia && !(await somebodyElses())) {
		return { role: viaProjectMedia, via: "project-media", ...base };
	}

	// Last and most expensive: the file is selected somewhere the caller can
	// reach. This is what makes a collaborator's view of a shared pipeline work.
	const reachable = await listReachableFileRefs(supabase, userId, new Set([n.fileId]));
	if (reachable.has(n.fileId)) {
		return { role: "viewer", via: "selection", ...base };
	}

	return null;
}

/**
 * Throw `MediaAccessError` (404/403) unless the caller holds `required` on the
 * file. 404 rather than 403 when they cannot reach it at all, so this does not
 * confirm that an id exists.
 */
export async function assertMediaAccess(
	supabase: SupabaseClient,
	userId: string,
	ref: MediaFileRef,
	required: MediaRole = "viewer",
): Promise<MediaAccess> {
	const access = await resolveMediaAccess(supabase, userId, ref);
	if (!access) throw new MediaAccessError("File not found", 404);
	if (!mediaRoleSatisfies(access.role, required)) {
		throw new MediaAccessError(`Requires ${required} access to this file`, 403);
	}
	return access;
}

/* ------------------------------------------------------------------ */
/*  Cataloging on share                                                */
/* ------------------------------------------------------------------ */

export interface CatalogFileInput extends MediaFileRef {
	name: string;
	contentType?: string | null;
	sizeBytes?: number | null;
}

/**
 * Get or create the `media_files` row for a file about to be shared.
 *
 * Files are catalogued lazily, at the moment of sharing, so this table stays a
 * record of deliberate grants rather than a mirror of every provider that drifts
 * as files are moved and deleted upstream.
 *
 * The reachability check is the security boundary of the whole feature: without
 * it, anyone could catalog an arbitrary provider file id, become its recorded
 * owner, and grant themselves and others access to a file they never had. A
 * caller must therefore already hold `editor` — reachable through their own
 * connection or project, not merely through someone else's
 * share of it.
 */
export async function catalogFileForShare(
	supabase: SupabaseClient,
	userId: string,
	input: CatalogFileInput,
): Promise<MediaFileRow> {
	const n = normalizeMediaRef(input);
	if (!n.provider || !n.fileId) {
		throw new MediaAccessError("provider and fileId are required", 400);
	}

	const existing = await findCatalogedFile(supabase, n);
	if (existing) {
		// Already catalogued: only the owner may hand it on. A grantee re-sharing
		// would let a viewer widen access beyond what the owner allowed.
		if (existing.owner_id !== userId) {
			throw new MediaAccessError("Only the file's owner can share it", 403);
		}
		if ((await othersFiles(supabase, userId, [n.fileId])).has(n.fileId)) throw new MediaAccessError("File not found", 404);
		return existing;
	}

	const access = await resolveMediaAccess(supabase, userId, n);
	if (!access) throw new MediaAccessError("File not found", 404);
	if (!mediaRoleSatisfies(access.role, "editor") || access.via === "share") {
		throw new MediaAccessError(
			"You cannot share a file you only have access to",
			403,
		);
	}

	const { data, error } = await supabase
		.from("media_files")
		.insert({
			owner_id: userId,
			provider: n.provider,
			source_id: n.sourceId,
			file_id: n.fileId,
			name: input.name || "Untitled",
			content_type: input.contentType ?? null,
			size_bytes: input.sizeBytes ?? null,
			visibility: "shared",
		})
		.select(CATALOG_COLUMNS)
		.single();

	if (error) {
		// Lost a race with a concurrent share of the same file.
		const raced = await findCatalogedFile(supabase, n);
		if (raced) return raced;
		throw new MediaAccessError(error.message, 500);
	}
	return data as MediaFileRow;
}

/* ------------------------------------------------------------------ */
/*  Shared with me                                                     */
/* ------------------------------------------------------------------ */

export interface SharedWithMeFile extends MediaFileRow {
	role: Exclude<MediaRole, "owner">;
	owner_name: string | null;
	/**
	 * Where to actually read the file.
	 *
	 * A public provider URL wherever one exists, which for HighLevel is
	 * always. That is deliberate: a selected file's URL gets persisted
	 * into the pipeline and is later fetched by things that have no browser
	 * session — Salad's Node-side QC and compare, `copyToFilesafe`, hosted import
	 * — so handing out a cookie-gated app URL would break generation for shared
	 * files. These permissions govern discoverability, not possession of a URL.
	 *
	 * Falls back to `/api/media/file/<id>` for a file neither bulk lookup
	 * resolved, which resolves it per request against the owner's access.
	 */
	url: string;
}

/**
 * Resolve public URLs for catalogued files in bulk.
 *
 * Two indexed reads for the whole set rather than per file: the object ledger
 * covers everything this app uploaded, and project media covers everything
 * imported into a project. Anything still unresolved is left to the per-file
 * endpoint, which can afford the expensive lookups on demand.
 */
async function resolveCatalogUrls(
	supabase: SupabaseClient,
	files: MediaFileRow[],
): Promise<Map<string, string>> {
	const urls = new Map<string, string>();
	const providerFileIds = files.map((f) => f.file_id);
	if (providerFileIds.length === 0) return urls;
	// A ledger row counts only when the file's owner wrote it (any account can
	// report an id it uploaded under).
	const ownersById = new Map<string, Set<string>>();
	for (const f of files) {
		const owners = ownersById.get(f.file_id) ?? new Set<string>();
		owners.add(f.owner_id);
		ownersById.set(f.file_id, owners);
	}

	const [{ data: ledger }, { data: projectItems }] =
		await Promise.all([
			supabase
				.from("storage_objects")
				.select("ghl_media_id, url, user_id")
				.in("ghl_media_id", providerFileIds),
			supabase
				.from("library_items")
				.select("source_id, url, user_id, owner_user_id")
				.eq("source", "ghl")
				.in("source_id", providerFileIds),
		]);

	for (const row of ledger ?? []) {
		const id = row.ghl_media_id as string;
		if (!ownersById.get(id)?.has(row.user_id as string)) continue;
		if (id && row.url && !urls.has(id)) urls.set(id, row.url as string);
	}
	// So does a library row: anyone can add an item that names any file id.
	for (const row of projectItems ?? []) {
		const id = row.source_id as string;
		const owners = ownersById.get(id);
		if (!owners?.has(row.user_id as string) && !owners?.has(row.owner_user_id as string)) continue;
		if (id && row.url && !urls.has(id)) urls.set(id, row.url as string);
	}

	return urls;
}

/**
 * Files granted to this user by someone else, for the "Shared with me" source.
 * Without this a received share is invisible and sharing accomplishes nothing.
 */
export async function listSharedWithMe(
	supabase: SupabaseClient,
	userId: string,
): Promise<SharedWithMeFile[]> {
	if (!userId) return [];
	// Same place the avatar and pipeline lists do it: an invite sent before the
	// recipient had an account becomes a real share the first time they look.
	await resolvePendingMediaInvites(supabase, userId);

	const { data, error } = await supabase
		.from("media_shares")
		.select(
			`role, created_at, file:file_id(${CATALOG_COLUMNS}, owner:owner_id(name, email))`,
		)
		.eq("user_id", userId)
		.order("created_at", { ascending: false });

	if (error) throw new MediaAccessError(error.message, 500);

	const rows: Array<{
		file: MediaFileRow;
		role: string;
		ownerName: string | null;
	}> = [];
	for (const row of data ?? []) {
		const f = (Array.isArray(row.file) ? row.file[0] : row.file) as
			| (MediaFileRow & { owner?: { name?: string; email?: string } | null })
			| null
			| undefined;
		if (!f?.id) continue;
		const owner = Array.isArray(f.owner) ? f.owner[0] : f.owner;
		rows.push({
			file: f,
			role: row.role as string,
			ownerName: owner?.name ?? owner?.email ?? null,
		});
	}

	const urls = await resolveCatalogUrls(
		supabase,
		rows.map((r) => r.file),
	);

	return rows.map(({ file: f, role, ownerName }) => ({
		id: f.id,
		owner_id: f.owner_id,
		provider: f.provider,
		source_id: f.source_id,
		file_id: f.file_id,
		name: f.name,
		content_type: f.content_type,
		size_bytes: f.size_bytes,
		visibility: f.visibility,
		role: role === "editor" ? "editor" : "viewer",
		owner_name: ownerName,
		url: urls.get(f.file_id) ?? `/api/media/file/${f.id}`,
	}));
}

/* ------------------------------------------------------------------ */
/*  Audit                                                              */
/* ------------------------------------------------------------------ */

export interface MediaAuditEntry {
	fileId: string | null;
	actorUserId: string | null;
	action: string;
	source?: "user" | "backend" | "mcp";
	targetType?: string | null;
	targetId?: string | null;
	before?: unknown;
	after?: unknown;
}

/**
 * Record a share change. Best-effort: an audit failure must not fail the share
 * the user asked for.
 */
export async function recordMediaAudit(
	supabase: SupabaseClient,
	entry: MediaAuditEntry,
): Promise<void> {
	try {
		await supabase.from("media_audit_log").insert({
			file_id: entry.fileId,
			actor_user_id: entry.actorUserId,
			source: entry.source ?? "user",
			action: entry.action,
			target_type: entry.targetType ?? null,
			target_id: entry.targetId ?? null,
			before: entry.before ?? null,
			after: entry.after ?? null,
		});
	} catch (e) {
		console.warn("[media-access] audit write failed:", e);
	}
}

/* ------------------------------------------------------------------ */
/*  Pending invites                                                    */
/* ------------------------------------------------------------------ */

/**
 * Convert pending email invites addressed to this user into real `media_shares`
 * rows, mirroring `resolvePendingPipelineInvites`. Called on sign-in, since no
 * share flow in this app sends email — the invite row is the whole mechanism.
 *
 * Best-effort: never throws.
 */
export async function resolvePendingMediaInvites(
	supabase: SupabaseClient,
	userId: string,
): Promise<void> {
	if (!userId) return;
	try {
		const { data: user } = await supabase
			.from("users")
			.select("email")
			.eq("id", userId)
			.maybeSingle();

		const email = (user?.email as string | null)?.trim().toLowerCase();
		// Placeholder emails never match a real invite.
		if (!email || isPlaceholderAuthEmail(email)) return;

		const nowIso = new Date().toISOString();
		const { data: invites } = await supabase
			.from("media_invites")
			.select("id, file_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);

		for (const invite of invites ?? []) {
			if (
				invite.expires_at &&
				new Date(invite.expires_at as string).getTime() < Date.now()
			) {
				continue;
			}
			const role = invite.role === "editor" ? "editor" : "viewer";
			await supabase.from("media_shares").upsert(
				{
					file_id: invite.file_id,
					user_id: userId,
					role,
					added_by: (invite.created_by as string | null) ?? userId,
				},
				{ onConflict: "file_id,user_id", ignoreDuplicates: true },
			);
			await supabase
				.from("media_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[media-access] resolvePendingMediaInvites failed:", e);
	}
}
