/**
 * lib/media/search/reachable.ts — the files a media search may look in.
 *
 * Media search runs its matchers as SQL over shared index tables (transcripts,
 * vision moments, on-screen text, tags, segment embeddings). Those are keyed by
 * (provider, provider_file_id) with no owner column, so a query that is not
 * handed the caller's files reads everybody's. The reachable set is therefore
 * a parameter of every cross-file query, never a filter over its results:
 * build it once with `listReachableKeys` and pass `providers` and `fileIds`
 * (parallel arrays) to the SQL functions.
 *
 * The set is the union of three sources, each already the rule somewhere else:
 *
 *   (a) `listReachableFileRefs`: selected on a pipeline or project the caller
 *       can reach, placed on a template such a pipeline uses, or shared with
 *       them file by file (lib/media/access.ts);
 *   (b) their own My Files: the HighLevel subtree (`listOwnSharedStorageFiles`),
 *       and the library items that are their file's only name, a link kept as it
 *       is, a copy in their own folder or a pasted folder link's file
 *       (LIBRARY_ITEM_SOURCES in lib/media/named-files.ts);
 *   (c) files they vision- or segment-indexed themselves, while the pipeline
 *       the index was made on is still theirs or shared with them, or the file
 *       is in their My Files. One that is somebody else's all the same is left
 *       out, as (a) leaves it out (lib/media/named-files.ts).
 *
 * A HighLevel or My Files file carries the address our own listing of it last
 * saw (lib/storage/provider-file-index.ts indexedFileUrls), else the one its
 * reference saved; their own My Files keep the address the listing just gave.
 *
 * A source that fails is logged and left out, so search degrades to fewer
 * files instead of failing. Only a pipeline the caller cannot open throws.
 * The set says so (`gaps`): a source that failed or was cut, and why. A set
 * with gaps is not every file the caller can reach, so a caller must not
 * treat a file missing from it as unreachable (a links rebuild removes
 * nothing for it, lib/clip/links/store.ts), and a search names what it could
 * not look in (`notSearched`).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	collectSelectedFiles,
	type listOwnSharedStorageFiles,
	type listReachableFileRefs,
	type MediaAccess,
	normalizeMediaRef,
	othersAmongNamed,
	ownSharedStorageListing,
	type ReachableFile,
	type ReachableFileRefsListing,
	reachableFileRefsListing,
	resolveMediaAccess,
} from "@/lib/media/access";
import { isLibraryItemId, LIBRARY_ITEM_SOURCES, type NamedFile } from "@/lib/media/named-files";
import { McpToolError } from "@/lib/mcp/types";
import {
	assertPipelineAccess,
	getPipelineMembership,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import {
	normalizeSelectedFileSource,
	SHARED_STORAGE_SOURCE_ID,
} from "@/lib/pipeline/selected-files";
import { VISION_READ_STATUSES } from "@/lib/source/vision/persist";
import { itemNamedFileRef, type LibraryFileRow } from "@/lib/library-media/file-ref";
import { indexedFileUrls } from "@/lib/storage/provider-file-index";
import { type ReachableKey, type ReachableVia, reachableKeyOf } from "./types";

/** Most files one search looks in. Past it the set is cut and `truncated` is set. */
export const MAX_REACHABLE_KEYS = 20_000;

/** PostgREST returns at most this many rows per request (max_rows). */
const PAGE_ROWS = 1000;
/** Ids per `.in()` filter, so request URLs stay short. */
const ID_CHUNK = 100;

/** Providers that name a feed or a web page, not a media file. */
const NOT_MEDIA_PROVIDERS = new Set(["Rss", "Website"]);

const FILE_NOT_FOUND = "File not found";

/**
 * A source of the set, as `gaps` names it: (a) references, (b) My Files,
 * (c) indexed; `selection` is the pipeline's own
 * selection a set narrowed to one pipeline starts from, and `set` a set cut
 * without saying where (`truncated` with no gap).
 */
export type ReachSource = "references" | "myfiles" | "indexed" | "selection" | "set";

/**
 * A source that did not answer in full. "failed": it threw, or a read in it
 * failed (a rate limit, a timeout), so files it holds may be missing this
 * time and trying again may help. "cut": it had more than was read (a limit
 * on rows, folders or files), so the same files are missing every time.
 */
export interface ReachGap {
	source: ReachSource;
	how: "failed" | "cut";
	reason: string;
}

export interface ReachableSet {
	/** Keyed by `reachableKeyOf(provider, fileId)`, in the order of the arrays below. */
	keys: Map<string, ReachableKey>;
	/** `providers[i]` and `fileIds[i]` name one file: the SQL functions' p_providers / p_file_ids. */
	providers: string[];
	fileIds: string[];
	/** MAX_REACHABLE_KEYS was reached, or a source had more rows than were read. */
	truncated: boolean;
	/** Display data for `fuseHits`. */
	names: Map<string, { name: string; sourceId: string; url?: string | null }>;
	/**
	 * Sources that did not answer in full, and why; absent when every source
	 * did. Read it with `reachGaps`, which also counts `truncated`.
	 */
	gaps?: ReachGap[];
}

/** The heavier lookups behind `listReachableKeys`. Each defaults to the real one. */
export interface ReachableDeps {
	listReachableFileRefs?: typeof listReachableFileRefs;
	/** Used before `listReachableFileRefs`: the same files, and whether every read answered. */
	reachableFileRefsListing?: typeof reachableFileRefsListing;
	listOwnSharedStorageFiles?: typeof listOwnSharedStorageFiles;
	/** Used before `listOwnSharedStorageFiles`: the same files, and whether the listing was whole. */
	ownSharedStorageListing?: typeof ownSharedStorageListing;
	assertPipelineAccess?: typeof assertPipelineAccess;
	/** The addresses our own listings hold (lib/storage/provider-file-index.ts). */
	indexedFileUrls?: typeof indexedFileUrls;
	othersAmongNamed?: typeof othersAmongNamed;
}

/** Providers whose files our own listings index with their address. */
const LISTED_PROVIDERS: ReadonlySet<string> = new Set(["HighLevel", "SharedStorage"]);
/**
 * Files of one set whose address is looked up in our own index; past it the
 * rest keep the address their reference saved.
 */
export const INDEXED_URL_LOOKUPS = 2_000;

/** A set's gaps; one cut without saying where (`truncated` alone) counts as cut. */
export function reachGaps(reach: Pick<ReachableSet, "truncated" | "gaps">): ReachGap[] {
	const gaps = reach.gaps ?? [];
	if (reach.truncated && !gaps.some((g) => g.how === "cut")) {
		return [...gaps, { source: "set", how: "cut", reason: `the set was cut at ${MAX_REACHABLE_KEYS} files` }];
	}
	return gaps;
}

/** What a search names in `notSearched` for a source that failed. */
const NOT_SEARCHED_LABEL: Record<ReachSource, string> = {
	references: "selected and shared files",
	myfiles: "My Files",
	indexed: "files you indexed",
	selection: "the pipeline's project files",
	set: "some files",
};

/**
 * The sources a search could not look in because they failed, as it names
 * them in `notSearched` ("My Files" when HighLevel did not list it). A cut is
 * not named: it is the same every time, and `truncated` or the My Files note
 * says so.
 */
export function reachNotSearched(reach: Pick<ReachableSet, "gaps">): string[] {
	const out: string[] = [];
	for (const gap of reach.gaps ?? []) {
		const label = NOT_SEARCHED_LABEL[gap.source];
		if (gap.how === "failed" && !out.includes(label)) out.push(label);
	}
	return out;
}

/** The lookups behind `assertFileReachable`. Each defaults to the real one. */
export interface FileReachableDeps {
	resolveMediaAccess?: typeof resolveMediaAccess;
	getPipelineMembership?: typeof getPipelineMembership;
	othersAmongNamed?: typeof othersAmongNamed;
}

type IndexTable = "source_vision_index" | "source_segment_index";

interface IndexedRow {
	provider: string;
	fileId: string;
	pipelineId: string | null;
}

function textOf(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function chunked<T>(items: readonly T[], size: number): T[][] {
	const out: T[][] = [];
	for (let i = 0; i < items.length; i += size) {
		out.push(items.slice(i, i + size));
	}
	return out;
}

/** Ids to restrict to, or null for no restriction (absent or empty). */
function restrictionOf(fileIds: string[] | undefined): Set<string> | null {
	if (!Array.isArray(fileIds)) return null;
	const ids = new Set(fileIds.map(textOf).filter(Boolean));
	return ids.size > 0 ? ids : null;
}

/** An index row carries no source id; My Files has a constant one. */
function indexedSourceId(provider: string): string {
	if (provider === "SharedStorage") return SHARED_STORAGE_SOURCE_ID;
	return "";
}

/** A key without the optional fields nobody knew. */
function keyOf(fields: ReachableKey): ReachableKey {
	const out: Record<string, unknown> = { ...fields };
	for (const field of Object.keys(out)) {
		if (out[field] === undefined) delete out[field];
	}
	return out as unknown as ReachableKey;
}

/** A source that throws is left out: logged, named in `gaps` as failed, and `fallback` used. */
async function settle<T>(
	label: string,
	source: ReachSource,
	gaps: ReachGap[],
	run: () => Promise<T>,
	fallback: T,
): Promise<T> {
	try {
		return await run();
	} catch (err) {
		console.warn(`[media-search] ${label} failed; leaving it out:`, err);
		gaps.push({ source, how: "failed", reason: `${label}: ${err instanceof Error ? err.message : String(err)}` });
		return fallback;
	}
}

/**
 * Pipelines the caller owns or that are shared with them (the
 * listReachableFileRefs pattern), each with its owner. `failed` when the
 * shares were not read: the shared pipelines are then missing.
 */
async function listAccessiblePipelines(
	supabase: SupabaseClient,
	userId: string,
): Promise<{ owners: Map<string, string>; failed?: string }> {
	const { data: pipelineShares, error: sharesError } = await supabase
		.from("pipeline_shares")
		.select("pipeline_id")
		.eq("user_id", userId);
	const sharedIds = (pipelineShares ?? [])
		.map((s) => s.pipeline_id as string)
		.filter(Boolean);
	const { data: pipelines, error } = await supabase
		.from("pipeline_configs")
		.select("id, user_id")
		.or(
			sharedIds.length > 0
				? `user_id.eq.${userId},id.in.(${sharedIds.join(",")})`
				: `user_id.eq.${userId}`,
		);
	if (error) throw new Error(`pipeline_configs: ${error.message}`);
	return {
		owners: new Map((pipelines ?? []).map((p) => [String(p.id), textOf(p.user_id)])),
		...(sharesError ? { failed: `pipeline_shares: ${sharesError.message}` } : {}),
	};
}

/** The caller's own index rows search may read: vision done or running, segments done. */
function indexQuery(
	supabase: SupabaseClient,
	table: IndexTable,
	userId: string,
) {
	const query = supabase
		.from(table)
		.select("provider, provider_file_id, pipeline_id")
		.eq("user_id", userId);
	return table === "source_vision_index"
		? query.in("status", [...VISION_READ_STATUSES])
		: query.eq("status", "done");
}

/** Up to `max` index rows; `capped` when there may be more. */
async function listIndexRows(
	supabase: SupabaseClient,
	table: IndexTable,
	userId: string,
	only: string[] | null,
	max: number,
): Promise<{ rows: IndexedRow[]; capped: boolean }> {
	const rows: IndexedRow[] = [];
	const batches: Array<string[] | null> = only ? chunked(only, ID_CHUNK) : [null];
	for (const ids of batches) {
		for (let from = 0; ; from += PAGE_ROWS) {
			let query = indexQuery(supabase, table, userId);
			if (ids) query = query.in("provider_file_id", ids);
			const { data, error } = await query
				.order("id")
				.range(from, from + PAGE_ROWS - 1);
			if (error) throw new Error(`${table}: ${error.message}`);
			const page = data ?? [];
			for (const row of page) {
				rows.push({
					provider: textOf(row.provider),
					fileId: textOf(row.provider_file_id),
					pipelineId: textOf(row.pipeline_id) || null,
				});
				if (rows.length > max) return { rows, capped: true };
			}
			if (page.length < PAGE_ROWS) break;
		}
	}
	return { rows, capped: false };
}

/** A library item that is its file's only name, with what the item knows of the file. */
type LibraryItemFile = LibraryFileRow & { name?: string | null; mime_type?: string | null };

/** Up to `max` of the caller's own library items that name a file by themselves; `capped` when there may be more. */
async function listLibraryItemFiles(
	supabase: SupabaseClient,
	userId: string,
	only: string[] | null,
	max: number,
): Promise<{ rows: LibraryItemFile[]; capped: boolean }> {
	const rows: LibraryItemFile[] = [];
	const ids = only?.filter(isLibraryItemId) ?? null;
	const batches: Array<string[] | null> = ids ? chunked(ids, ID_CHUNK) : [null];
	for (const batch of batches) {
		for (let from = 0; ; from += PAGE_ROWS) {
			let query = supabase
				.from("library_items")
				.select("id, source, source_id, name, mime_type, url, source_meta")
				.eq("user_id", userId)
				.in("source", Object.values(LIBRARY_ITEM_SOURCES));
			if (batch) query = query.in("id", batch);
			const { data, error } = await query.order("id").range(from, from + PAGE_ROWS - 1);
			if (error) throw new Error(`library_items: ${error.message}`);
			const page = (data ?? []) as LibraryItemFile[];
			for (const row of page) {
				rows.push(row);
				if (rows.length > max) return { rows, capped: true };
			}
			if (page.length < PAGE_ROWS) break;
		}
	}
	return { rows, capped: false };
}

/**
 * Source (c) before its rule is applied: the rows, and the pipelines (with
 * their owners) that make one count. `failed` when the pipelines shared with the caller were not
 * read, so rows indexed on them are left out.
 */
async function listIndexedFiles(
	supabase: SupabaseClient,
	userId: string,
	only: string[] | null,
): Promise<{ rows: IndexedRow[]; pipelines: Map<string, string>; capped: boolean; failed?: string }> {
	const [pipelines, vision, segment] = await Promise.all([
		listAccessiblePipelines(supabase, userId),
		listIndexRows(
			supabase,
			"source_vision_index",
			userId,
			only,
			MAX_REACHABLE_KEYS,
		),
		listIndexRows(
			supabase,
			"source_segment_index",
			userId,
			only,
			MAX_REACHABLE_KEYS,
		),
	]);
	return {
		rows: [...vision.rows, ...segment.rows],
		pipelines: pipelines.owners,
		capped: vision.capped || segment.capped,
		...(pipelines.failed ? { failed: pipelines.failed } : {}),
	};
}

/**
 * The file ids a pipeline has selected (`selectedFiles`), the set generation
 * uses. Asserts viewer access first.
 */
async function pipelineSelectionIds(
	supabase: SupabaseClient,
	userId: string,
	pipelineId: string,
	assertAccess: typeof assertPipelineAccess,
): Promise<{ ids: Set<string> }> {
	try {
		await assertAccess(supabase, pipelineId, userId, "viewer");
	} catch (err) {
		if (err instanceof PipelineAccessError) {
			throw new McpToolError(err.message, err.status);
		}
		throw err;
	}

	const { data: pipeline, error } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	if (error) {
		throw new McpToolError(`Could not read the pipeline: ${error.message}`, 500);
	}

	const selection = new Map<string, ReachableFile>();
	const gen = (pipeline?.generation_settings ?? {}) as Record<string, unknown>;
	collectSelectedFiles(gen.selectedFiles, selection);

	return { ids: new Set(selection.keys()) };
}

/**
 * Every file the caller may search, as keys plus the parallel arrays the SQL
 * functions take. `pipelineId` (viewer access required, else McpToolError
 * 404/403) narrows to that pipeline's selected files; `fileIds` narrows to
 * those ids (an empty list narrows nothing). At most MAX_REACHABLE_KEYS keys. A
 * source that failed or was cut is named in `gaps`.
 */
export async function listReachableKeys(
	supabase: SupabaseClient,
	userId: string,
	opts: {
		pipelineId?: string;
		fileIds?: string[];
	} = {},
	deps: ReachableDeps = {},
): Promise<ReachableSet> {
	const keys = new Map<string, ReachableKey>();
	let truncated = false;
	const gaps: ReachGap[] = [];
	/** Sources that had files left out because the set was full. */
	const full = new Set<ReachSource>();
	const result = (): ReachableSet => {
		const providers: string[] = [];
		const fileIds: string[] = [];
		const names: ReachableSet["names"] = new Map();
		for (const [key, file] of keys) {
			providers.push(file.provider);
			fileIds.push(file.fileId);
			names.set(key, {
				name: file.name || file.fileId,
				sourceId: file.sourceId,
				url: file.url ?? null,
			});
		}
		const all: ReachGap[] = [
			...gaps,
			...[...full].map((source): ReachGap => ({ source, how: "cut", reason: `the set holds at most ${MAX_REACHABLE_KEYS} files` })),
		];
		return { keys, providers, fileIds, truncated, names, ...(all.length > 0 ? { gaps: all } : {}) };
	};
	if (!userId) return result();

	let only = restrictionOf(opts.fileIds);
	const pipelineId = textOf(opts.pipelineId);
	if (pipelineId) {
		const selected = await pipelineSelectionIds(
			supabase,
			userId,
			pipelineId,
			deps.assertPipelineAccess ?? assertPipelineAccess,
		);
		only = only
			? new Set([...only].filter((id) => selected.ids.has(id)))
			: selected.ids;
		if (only.size === 0) return result();
	}
	const onlyList = only ? [...only] : null;

	const [refs, own, items, indexed] = await Promise.all([
		settle(
			"reachable file refs",
			"references",
			gaps,
			async (): Promise<ReachableFileRefsListing> => {
				if (deps.reachableFileRefsListing) return deps.reachableFileRefsListing(supabase, userId);
				if (deps.listReachableFileRefs) {
					return { files: await deps.listReachableFileRefs(supabase, userId), complete: true };
				}
				return reachableFileRefsListing(supabase, userId);
			},
			{ files: new Map<string, ReachableFile>(), complete: true },
		),
		settle(
			"My Files",
			"myfiles",
			gaps,
			async (): Promise<{ files: Record<string, unknown>[]; complete: boolean; incomplete?: "failed" | "cut"; reason?: string }> => {
				if (deps.ownSharedStorageListing) return deps.ownSharedStorageListing(supabase, userId);
				if (deps.listOwnSharedStorageFiles) {
					return { files: await deps.listOwnSharedStorageFiles(supabase, userId), complete: true };
				}
				return ownSharedStorageListing(supabase, userId);
			},
			{ files: [] as Record<string, unknown>[], complete: true },
		),
		settle(
			"library items",
			"myfiles",
			gaps,
			() => listLibraryItemFiles(supabase, userId, onlyList, MAX_REACHABLE_KEYS),
			{ rows: [] as LibraryItemFile[], capped: false },
		),
		settle("indexed files", "indexed", gaps, () => listIndexedFiles(supabase, userId, onlyList), {
			rows: [] as IndexedRow[],
			pipelines: new Map<string, string>(),
			capped: false,
		}),
	]);
	// A source that answered in part: what it listed is used, and the set says what is missing.
	if (!refs.complete) {
		gaps.push({ source: "references", how: refs.incomplete ?? "failed", reason: refs.reason ?? "a read did not answer whole" });
	}
	if (!own.complete) {
		gaps.push({ source: "myfiles", how: own.incomplete ?? "failed", reason: own.reason ?? "some folders were not listed" });
	}
	if (indexed.failed) gaps.push({ source: "indexed", how: "failed", reason: indexed.failed });

	let adding: ReachSource = "references";
	const add = (file: ReachableKey) => {
		if (!file.provider || !file.fileId) return;
		if (only && !only.has(file.fileId)) return;
		const key = reachableKeyOf(file.provider, file.fileId);
		const known = keys.get(key);
		if (known) {
			// One file, several ways in: keep the first, fill what it lacked.
			// "indexed" is the weakest reason, so any other replaces it.
			if (!known.sourceId && file.sourceId) known.sourceId = file.sourceId;
			if (!known.name && file.name) known.name = file.name;
			// My Files is read live from HighLevel, so its URL beats one a
			// selection saved: a moved file's selection can keep the old address.
			if (file.url && (!known.url || (file.via === "myfiles" && known.via !== "myfiles"))) known.url = file.url;
			if (!known.contentType && file.contentType) {
				known.contentType = file.contentType;
			}
			if (known.via === "indexed" && file.via !== "indexed") {
				known.via = file.via;
			}
			return;
		}
		if (keys.size >= MAX_REACHABLE_KEYS) {
			truncated = true;
			full.add(adding);
			return;
		}
		keys.set(key, file);
	};

	// (a) references: pipeline and project selections, templates, file shares.
	for (const [fileId, ref] of refs.files) {
		const n = normalizeSelectedFileSource(ref.provider, ref.sourceId, ref.url);
		if (NOT_MEDIA_PROVIDERS.has(n.provider)) continue;
		add(
			keyOf({
				provider: n.provider,
				fileId,
				sourceId: n.sourceId,
				name: textOf(ref.name) || undefined,
				url: ref.url || null,
				contentType: ref.contentType || null,
				via: ref.via ?? "pipeline",
			}),
		);
	}

	// (b) their own My Files.
	adding = "myfiles";
	const ownIds = new Set<string>();
	for (const file of own.files) {
		const fileId = textOf(String(file.id || file._id || ""));
		if (!fileId) continue;
		ownIds.add(fileId);
		add(
			keyOf({
				provider: "SharedStorage",
				fileId,
				sourceId: SHARED_STORAGE_SOURCE_ID,
				name: textOf(file.name) || textOf(file.title) || undefined,
				url: textOf(file.url) || null,
				contentType: textOf(file.contentType) || null,
				via: "myfiles",
			}),
		);
	}

	for (const item of items.rows) {
		const ref = itemNamedFileRef(item);
		if (!ref) continue;
		add(
			keyOf({
				...ref,
				name: textOf(item.name) || undefined,
				url: textOf(item.url) || null,
				contentType: textOf(item.mime_type) || null,
				via: "myfiles",
			}),
		);
	}
	if (items.capped) {
		truncated = true;
		gaps.push({ source: "myfiles", how: "cut", reason: `more than ${MAX_REACHABLE_KEYS} library items` });
	}

	// (c) what they indexed, on a pipeline they can still open or in their own
	// My Files.
	adding = "indexed";
	const theirs = indexed.rows.filter(
		(row) =>
			!!row.provider &&
			!!row.fileId &&
			((row.pipelineId !== null && indexed.pipelines.has(row.pipelineId)) ||
				(row.provider === "SharedStorage" && ownIds.has(row.fileId))),
	);
	// Whatever is in the set already was asked there; an index row alone only says they named the file once.
	const named = theirs
		.filter((row) => !keys.has(reachableKeyOf(row.provider, row.fileId)) && (!only || only.has(row.fileId)))
		.map((row): NamedFile => ({ fileId: row.fileId, accounts: [indexed.pipelines.get(row.pipelineId ?? "") ?? ""], pipelineIds: [row.pipelineId ?? ""] }));
	const others =
		named.length > 0
			? await settle(
					"whose the indexed files are",
					"indexed",
					gaps,
					() => (deps.othersAmongNamed ?? othersAmongNamed)(supabase, userId, named),
					new Set(named.map((file) => file.fileId)),
				)
			: new Set<string>();
	for (const row of theirs) {
		if (others.has(row.fileId)) continue;
		add(
			keyOf({
				provider: row.provider,
				fileId: row.fileId,
				sourceId: indexedSourceId(row.provider),
				url: null,
				contentType: null,
				via: "indexed",
			}),
		);
	}
	if (indexed.capped) {
		truncated = true;
		gaps.push({ source: "indexed", how: "cut", reason: `more than ${MAX_REACHABLE_KEYS} index rows` });
	}

	// A selected or indexed HighLevel or My Files file is fetched from the
	// address our own listing of it last saw, not the one frozen into its
	// selection before the file moved (C1e); without one it keeps its own.
	// Their My Files was just listed, so its addresses are left as they are.
	const lookups = [...keys.values()]
		.filter((key) => LISTED_PROVIDERS.has(key.provider) && !(key.provider === "SharedStorage" && ownIds.has(key.fileId)))
		.slice(0, INDEXED_URL_LOOKUPS);
	if (lookups.length > 0) {
		const urls = await (deps.indexedFileUrls ?? indexedFileUrls)(
			supabase,
			lookups.map((key) => key.fileId),
		);
		for (const key of lookups) {
			const url = urls.get(key.fileId);
			if (url) key.url = url;
		}
	}

	return result();
}

/* ------------------------------------------------------------------ */
/*  One file                                                           */
/* ------------------------------------------------------------------ */

function viaOfAccess(access: MediaAccess): ReachableVia {
	switch (access.via) {
		case "share":
			return "share";
		case "project-media":
			return "project";
		case "selection":
			return "pipeline";
		default:
			// "owner" of the catalogued file, or "provider": their own account.
			return "myfiles";
	}
}

/**
 * Rule (c) for one file: the caller indexed it on a pipeline they can still
 * open, and it is not somebody else's all the same. (The My Files half of the
 * rule is already `resolveMediaAccess`'s.)
 */
async function indexedByCaller(
	supabase: SupabaseClient,
	userId: string,
	provider: string,
	fileId: string,
	deps: FileReachableDeps,
): Promise<boolean> {
	const [vision, segment] = await Promise.all(
		(["source_vision_index", "source_segment_index"] as const).map((table) =>
			indexQuery(supabase, table, userId)
				.eq("provider", provider)
				.eq("provider_file_id", fileId)
				.limit(1)
				.maybeSingle(),
		),
	);
	const pipelineIds = new Set<string>();
	for (const row of [vision.data, segment.data]) {
		const id = textOf(row?.pipeline_id);
		if (id) pipelineIds.add(id);
	}
	const named: NamedFile[] = [];
	for (const pipelineId of pipelineIds) {
		const member = await (deps.getPipelineMembership ?? getPipelineMembership)(supabase, pipelineId, userId);
		if (member) named.push({ fileId, accounts: [member.ownerId], pipelineIds: [pipelineId] });
	}
	return named.length > 0 && !(await (deps.othersAmongNamed ?? othersAmongNamed)(supabase, userId, named)).has(fileId);
}

/**
 * The caller may search this one file: `resolveMediaAccess` grants it, or they
 * indexed it themselves on a pipeline they can still open. Throws
 * McpToolError 404 otherwise, never 403, so it does not confirm an id exists.
 */
export async function assertFileReachable(
	supabase: SupabaseClient,
	userId: string,
	ref: { provider: string; fileId: string; sourceId?: string },
	deps: FileReachableDeps = {},
): Promise<ReachableKey> {
	const n = normalizeMediaRef({
		provider: ref?.provider ?? "",
		sourceId: ref?.sourceId ?? "",
		fileId: ref?.fileId ?? "",
	});
	if (!userId || !n.provider || !n.fileId) {
		throw new McpToolError(FILE_NOT_FOUND, 404);
	}

	const [access, indexed] = await Promise.all([
		(deps.resolveMediaAccess ?? resolveMediaAccess)(supabase, userId, n).catch(
			(err: unknown) => {
				console.warn("[media-search] media access check failed:", err);
				return null;
			},
		),
		indexedByCaller(
			supabase,
			userId,
			n.provider,
			n.fileId,
			deps,
		).catch((err: unknown) => {
			console.warn("[media-search] index ownership check failed:", err);
			return false;
		}),
	]);
	if (!access && !indexed) throw new McpToolError(FILE_NOT_FOUND, 404);

	const sourceId = n.sourceId || indexedSourceId(n.provider);

	return keyOf({
		provider: n.provider,
		fileId: n.fileId,
		sourceId,
		via: access ? viaOfAccess(access) : "indexed",
	});
}

/** How long a person's whole-account reach set is reused. */
export const REACH_REUSE_MS = 30_000;
/**
 * How long a set with a source that failed is reused, from when it came
 * back: long enough that a burst of requests during a rate limit does not
 * list HighLevel again for each, short enough that the next whole set
 * replaces it soon.
 */
export const REACH_FAILED_REUSE_MS = 5_000;
const MAX_RECENT_REACH = 200;
const recentReach = new Map<string, { at: number; ttl: number; reach: Promise<ReachableSet> }>();

/**
 * `listReachableKeys`, with the whole-account answer kept for 30 s per person
 * (per server instance). Building it reads their selections, shares, indexes
 * and their My Files folders (1 to 4 s), and
 * search, related cards, hubs and avatar people each asked for it again on
 * every request. A read inside one pipeline or named files builds its own,
 * smaller set. The answer is shared, so callers must not change it. Listing
 * only: the per-file permission checks in lib/media/access never read it, so
 * a file unshared a moment ago can still be listed here for up to 30 s but
 * cannot be opened.
 *
 * A set with gaps is kept with its gaps, so a caller handed it from here
 * sees them as the first caller did and never takes it for whole. One whose
 * source failed is kept for REACH_FAILED_REUSE_MS only; one that was cut
 * keeps the 30 s, since building it again cuts it the same way.
 */
export const recentReachableKeys: typeof listReachableKeys = (supabase, userId, opts = {}, deps = {}) => {
	if (opts.pipelineId || opts.fileIds?.length) return listReachableKeys(supabase, userId, opts, deps);
	const now = Date.now();
	const key = userId;
	const held = recentReach.get(key);
	if (held && now - held.at < held.ttl) return held.reach;
	const reach = listReachableKeys(supabase, userId, opts, deps);
	const entry = { at: now, ttl: REACH_REUSE_MS, reach };
	recentReach.set(key, entry);
	reach.then(
		(set) => {
			if (set.gaps?.some((gap) => gap.how === "failed")) {
				entry.at = Date.now();
				entry.ttl = REACH_FAILED_REUSE_MS;
			}
		},
		() => {
			if (recentReach.get(key) === entry) recentReach.delete(key);
		},
	);
	if (recentReach.size > MAX_RECENT_REACH) {
		for (const [id, kept] of recentReach) {
			if (now - kept.at >= kept.ttl) recentReach.delete(id);
		}
	}
	return reach;
};
