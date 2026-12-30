/**
 * lib/mcp/tools/sources.ts — Server-runtime MCP tools for folder navigation,
 * loading a source file from a URL, and selecting a file as a pipeline source.
 *
 * Folder browsing here covers the DB-backed library folders. Browsing live external
 * providers (GHL), which needs the user's connected session + tokens, is
 * exposed as a browser-relay tool (see lib/mcp/tools/generation.ts →
 * provider_browse) so it runs through the user's open browser.
 */

import { parseManifest } from "@/lib/bulk-generate/source-parts";
import { pageInfo, pagingProps, readPage } from "../paging";
import {
	createDocumentSource,
	describeDocumentRef,
	documentFormatOf,
	documentRefFromHostedRow,
	documentRefFromListedFile,
	documentRefFromKitFile,
	documentRefsFromKit,
	fetchDocumentText,
	findDocumentRef,
	type HostedDocumentRow,
	MAX_DOCUMENT_BYTES,
	mergeDocumentRefs,
	replaceKitDocument,
	sharedDocumentSourceRef,
} from "@/lib/mcp/create-document";
import { isXetUpload, xetRelayOf } from "@/lib/storage/direct-upload";
import { markGhlFileDeleted, markStorageObjectDeleted, recordStorageObject } from "@/lib/storage/object-ledger";
import { confirmAccountUpload, MyFilesError, myFilesStoreFor, offerAccountUpload, OWN_STORE_ID } from "@/lib/storage/account";
import { fileIdOf } from "@/lib/storage/account/connection-store";
import { outputFileOwner } from "@/lib/storage/output-destination";
import { readGhlUploadReceipt } from "@/integrations/highlevel";
import { requireAppOrigin } from "@/lib/site/app-origin";
import { StorageFullError } from "@/lib/storage/usage";
import { requireSharedGhlLocationId } from "@/lib/ghl/shared-location";
import { fileStanding, listOwnSharedStorageFiles } from "@/lib/media/access";
import {
	MATCH_SOURCES,
	mediaSearch,
	mediaSearchOptionsFromArgs,
} from "@/lib/media/search/search";
import { findSimilar } from "@/lib/media/search/similar";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import {
	normalizeSelectedFileSource,
	normalizeSelectedFilesRecord,
	selectedFileCompositeKey,
	SHARED_STORAGE_SOURCE_ID,
} from "@/lib/pipeline/selected-files";
import { withWhoAdded } from "@/lib/pipeline/selection-names";
import { ensureAccountLibraryId } from "@/lib/account/library";
import { type LibraryFileRef, type LibraryFileRow, libraryFileRefs } from "@/lib/library-media/file-ref";
import { StorageQuotaError } from "@/lib/storage/quota";
import { indexSelectedFiles } from "@/lib/storage/provider-file-index";
import type { SourceKitFiles } from "@/lib/source/project-kit";
import {
	fileIdsToMove,
	movedFileName,
	partMoveError,
} from "@/lib/source/file-move";
import { supabaseBucket } from "@/lib/storage/account/supabase-files";
import { ensureMyFilesNamedFolder, uploadToSharedMyFiles } from "@/lib/my-files/upload";
import { classifyMediaLink, type MediaKind, mediaKindForFile, mediaLinkRejection } from "../classify-media-link";
import { addDocumentFromUrl, addStoredDocument, DOCUMENT_READ_TIMEOUT_MS, DocumentUrlError } from "../document-from-url";
import { pullUrlInOwnerTab, urlPullError } from "../source-pull-local";
import { WORKFLOW_SAVE_ARG, type WorkflowSave } from "@/lib/fleet/workflow-stamp";
import { requireWorkflowSave, saveWorkflowFile, WorkflowSaveError, workflowSaveHolds } from "@/lib/storage/workflow-save";
import { addShareLinkToLibrary, SHARE_SELECTED_PROVIDER, type ShareAddResult, shareSelectedSourceId } from "@/lib/share/links";
import { SHARE_PROVIDER_LABEL, ShareLinkError } from "@/lib/storage/providers";
import { isGhlUrl, isOwnSupabaseStorageUrl } from "@/lib/storage/urls";
import { readStoredOrPublicUrlBytes } from "@/lib/util/url-bytes";
import { verifyMediaLink } from "../verify-media-link";
import {
	deriveFilenameFromUrl,
	dropStagedSupabaseObject,
	importMediaLinkServerSide,
	noteHostedCopy,
	rechunkAdvice,
} from "../hosted-import";
import {
	isLiveProvider,
	LIVE_PROVIDERS,
	type LiveProvider,
	moveProviderFile,
	type ProviderItem,
	ProviderListError,
	resolveProviderFileUrl,
	walkProviderFolder,
} from "../provider-list";
import {
	type JsonSchemaNode,
	type McpToolContext,
	McpToolError,
	NEXT_STEP_SCHEMA,
	optBool,
	optNumber,
	optString,
	reqString,
	type ToolDef,
} from "../types";

const MEDIA_SEARCH_DOC = "action-editor://skills/media-search";

/** media_search and media_find_similar: files, fused moments, the looks-like pass. */
const MEDIA_RESULTS_SCHEMA: JsonSchemaNode = {
	type: "object",
	properties: {
		results: {
			type: "array",
			items: {
				type: "object",
				properties: {
					id: { type: "string" },
					source: { type: "string" },
					provider: { type: "string" },
					sourceId: { type: "string" },
					fileId: { type: "string" },
					name: { type: "string" },
					url: { type: ["string", "null"] },
					matchedOn: { type: "string", enum: [...MATCH_SOURCES] },
					snippet: { type: "string" },
					momentCount: { type: "number" },
					score: { type: "number" },
					coverage: { type: "number" },
					durationSec: { type: "number" },
				},
				required: ["id", "provider", "fileId", "name", "matchedOn"],
				additionalProperties: true,
			},
		},
		moments: {
			type: "array",
			items: {
				type: "object",
				properties: {
					provider: { type: "string" },
					fileId: { type: "string" },
					sourceId: { type: "string" },
					name: { type: "string" },
					url: { type: ["string", "null"] },
					t0: { type: "number" },
					t1: { type: "number" },
					score: { type: "number" },
					matchedOn: {
						type: "array",
						items: { type: "string", enum: [...MATCH_SOURCES] },
					},
					snippet: { type: "string" },
					stillUrl: { type: ["string", "null"] },
				},
				required: ["provider", "fileId", "t0", "t1", "score", "matchedOn"],
				additionalProperties: true,
			},
		},
		visual: {
			type: "object",
			description:
				"The looks-like pass: running (poll jobId with mcp_job_status), done (fused into moments) or none (reason).",
			properties: {
				status: { type: "string", enum: ["running", "done", "none"] },
				jobId: { type: "string" },
				model: { type: "string" },
				skippedFiles: { type: "number" },
				reason: { type: "string" },
			},
			required: ["status"],
			additionalProperties: true,
		},
		truncated: { type: "boolean", description: "Some files you can reach were not searched." },
		moreMatches: { type: "boolean", description: "Every file was searched, but more matched than were ranked." },
		nextStep: NEXT_STEP_SCHEMA,
	},
	required: ["results", "moments"],
};

/** What a library item is read with: what its file's names are made from (LibraryFileRow), and what the caller is told. */
const LIBRARY_ITEM_COLUMNS = "id, source, source_id, url, source_meta, name, media_type";

/** A media item / file entry as returned by browse and add tools (loose). */
const MEDIA_ITEM: JsonSchemaNode = {
	type: "object",
	properties: {
		id: { type: "string" },
		name: { type: "string" },
		media_type: { type: "string" },
		url: { type: ["string", "null"] },
		provider: { type: "string", description: "With sourceId and fileId: the file as the other source_* tools take it." },
		sourceId: { type: "string" },
		fileId: { type: "string" },
	},
	additionalProperties: true,
};

/** Library rows as the tools answer with them: each with the provider, sourceId and fileId the other source tools take. */
async function withFileRefs<R extends LibraryFileRow>(ctx: McpToolContext, rows: R[]): Promise<Array<Omit<R, "source" | "source_id" | "source_meta"> & Partial<LibraryFileRef>>> {
	const refs = await libraryFileRefs(ctx.supabase, rows);
	return rows.map(({ source: _source, source_id: _sourceId, source_meta: _meta, ...shown }) => ({ ...shown, ...refs.get(shown.id) }));
}

async function assertPipelineEditor(ctx: McpToolContext, pipelineId: string) {
	try {
		return await assertPipelineAccess(
			ctx.supabase,
			pipelineId,
			ctx.userId,
			"editor",
		);
	} catch (e) {
		if (e instanceof PipelineAccessError)
			throw new McpToolError(e.message, e.status);
		throw e;
	}
}

/**
 * The caller's library id. Each account has one library, so a projectId
 * argument from an older client is not read.
 */
async function accountLibraryId(ctx: McpToolContext): Promise<string> {
	try {
		return await ensureAccountLibraryId(ctx.supabase, ctx.userId);
	} catch {
		throw new McpToolError("Could not open your library", 500);
	}
}

/** A pipeline's selected files, after checking the caller's role on it. */
async function pipelineSelection(
	ctx: McpToolContext,
	pipelineId: string,
	role: "viewer" | "editor",
) {
	try {
		await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, role);
	} catch (e) {
		if (e instanceof PipelineAccessError)
			throw new McpToolError(e.message, e.status);
		throw e;
	}
	const { data, error } = await ctx.supabase
		.from("pipeline_configs")
		.select("generation_settings, user_id")
		.eq("id", pipelineId)
		.maybeSingle();
	if (error) throw new McpToolError(error.message, 500);
	if (!data) throw new McpToolError("Pipeline not found", 404);
	const gen = (data.generation_settings as Record<string, unknown>) ?? {};
	return {
		gen,
		ownerId: data.user_id,
		files: normalizeSelectedFilesRecord(
			gen.selectedFiles as SourceKitFiles | undefined,
		),
	};
}

/** Who the caller is to a pipeline's chosen files: whoever adds one, or null for its owner (withWhoAdded). */
const adderOn = (ctx: McpToolContext, ownerId: unknown): string | null => (ownerId === ctx.userId ? null : ctx.userId);

/** Replace a pipeline's selected files (editor access already checked). */
async function savePipelineSelection(
	ctx: McpToolContext,
	pipelineId: string,
	{ gen, ownerId }: { gen: Record<string, unknown>; ownerId: unknown },
	files: SourceKitFiles,
) {
	const selectedFiles = withWhoAdded(files, gen.selectedFiles, adderOn(ctx, ownerId));
	const { error } = await ctx.supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, selectedFiles },
			updated_at: new Date().toISOString(),
		})
		.eq("id", pipelineId);
	if (error) throw new McpToolError(error.message, 500);
	await indexSelectedFiles(ctx.supabase, ctx.userId, selectedFiles, gen.selectedFiles);
}

/**
 * A Google Docs, Sheets or Slides link as its export download (.docx, .xlsx,
 * .pptx). Works for a file shared as "Anyone with the link".
 */
export function googleDocsExportUrl(url: string): { url: string; ext: string } | null {
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return null;
	}
	if (u.hostname.toLowerCase() !== "docs.google.com") return null;
	const m = /^\/(document|spreadsheets|presentation)\/d\/([a-zA-Z0-9_-]+)/.exec(u.pathname);
	if (!m) return null;
	const ext = m[1] === "document" ? "docx" : m[1] === "spreadsheets" ? "xlsx" : "pptx";
	return { url: `https://docs.google.com/${m[1]}/d/${m[2]}/export?format=${ext}`, ext };
}

/** A file already in My Files: where it is, the id it is listed by there, and the name it is kept under. */
type KeptUpload = { url: string; store: string; mediaId: string | null; locationId: string | null; fileId?: string; name: string };

/** The extension a kept file has where it is, when it is a document's. Its address may not show one, nor its content type say it. */
function keptDocumentExt(kept: KeptUpload): string | null {
	const file = [kept.name, kept.fileId?.split("/").pop()].find((name) => name && documentFormatOf(name));
	return file ? file.slice(file.lastIndexOf(".") + 1) : null;
}

/**
 * source_add_from_url { receipt | uploadRef }: a file source_upload_url sent
 * to My Files (HighLevel through our relay, whose signed receipt says what it
 * stored; or a folder of the person's own, confirmed by uploadRef). Recorded
 * as theirs and added to the library; a document is registered where it is,
 * not copied again.
 */
async function addUploadedToMyFiles(
	ctx: McpToolContext,
	opts: { uploadRef?: string; receipt?: string; name: string; mediaType: string; folderId?: string; projectId: string; pipelineId?: string },
) {
	let kept: KeptUpload & { warning?: string };
	let record: (as: { filename: string; contentType: string | null }) => Promise<void>;
	if (opts.receipt) {
		const r = readGhlUploadReceipt(opts.receipt);
		if (!r || r.userId !== ctx.userId) throw new McpToolError("That receipt is not from your upload, or has run out (an hour). Send the file to source_upload_url's address again.", 409);
		record = (as) =>
			recordStorageObject({
				userId: ctx.userId,
				provider: "ghl",
				url: r.url,
				ghlMediaId: r.mediaId,
				ghlLocationId: r.locationId,
				...as,
				sizeBytes: r.sizeBytes || null,
				kind: "asset",
			});
		kept = { url: r.url, store: "ghl", mediaId: r.mediaId, locationId: r.locationId, name: r.name || opts.name };
	} else {
		const stored = await confirmAccountUpload(ctx.userId, opts.uploadRef ?? "");
		if (!stored) throw new McpToolError("The file did not arrive in your storage. Send it to uploadUrl again, then retry.", 409);
		record = (as) => recordStorageObject({ ...stored.ledger, userId: ctx.userId, url: stored.url, ...as, sizeBytes: null, kind: "asset" });
		kept = {
			url: stored.url,
			store: stored.store,
			mediaId: null,
			locationId: null,
			fileId: stored.fileId,
			name: stored.name ?? opts.name,
			...(stored.fallbackMessage ? { warning: stored.fallbackMessage } : {}),
		};
	}
	await record({ filename: kept.name, contentType: null });
	if (opts.mediaType === "document") {
		const added = await addDocumentSourceFromUrl(ctx, { url: kept.url, name: opts.name, pipelineId: opts.pipelineId, projectId: opts.projectId, kept });
		// In a folder of the person's own, this row is what lists the document: it says what the file turned out to be.
		await record({ filename: added.name, contentType: added.contentType });
		return { ...added, ...(kept.warning || added.warning ? { warning: [kept.warning, added.warning].filter(Boolean).join(" ") } : {}) };
	}
	const { data, error } = await ctx.supabase
		.from("library_items")
		.insert({
			library_id: opts.projectId,
			user_id: ctx.userId,
			source: kept.mediaId ? "ghl" : "url",
			source_id: kept.mediaId,
			name: opts.name,
			media_type: opts.mediaType,
			url: kept.url,
			folder_id: opts.folderId || null,
			source_meta: { hosted: true, hostedStorage: kept.store, ...(kept.mediaId ? { hostedMediaId: kept.mediaId } : {}) },
		})
		.select(LIBRARY_ITEM_COLUMNS)
		.single();
	if (error) throw new McpToolError(error.message, 500);
	const [item] = await withFileRefs(ctx, [data]);
	return { item, hosted: true, ...(kept.warning ? { warning: kept.warning } : {}) };
}

/** source_add_from_url { mediaType: "document" } (lib/mcp/document-from-url.ts). */
/**
 * The save stamp a HighLevel workflow's call carries (lib/storage/workflow-save.ts): the
 * file it adds is kept in the stamp's place only. Null for any other call; a stamp that
 * does not check out refuses the call.
 */
function workflowSaveOfCall(args: Record<string, unknown>, userId: string): { raw: unknown; save: WorkflowSave } | null {
	const raw = args[WORKFLOW_SAVE_ARG];
	if (raw === undefined) return null;
	try {
		return { raw, save: requireWorkflowSave(raw, userId) };
	} catch (e) {
		throw new McpToolError(e instanceof Error ? e.message : String(e), e instanceof WorkflowSaveError ? e.status : 403);
	}
}

/** A file the person's tab pulled for a workflow's call must be in the stamp's place: an older tab does not know to put it there. */
async function assertPulledIntoWorkflowSave(userId: string, save: WorkflowSave, url: string): Promise<void> {
	if (await workflowSaveHolds(userId, save, url)) return;
	throw new McpToolError(
		"The Action Editor tab that downloaded the file is an older version and did not save it where this workflow keeps its files. Reload that tab, then run the workflow step again.",
		422,
	);
}

async function addDocumentSourceFromUrl(
	ctx: McpToolContext,
	opts: {
		url: string;
		name: string;
		pipelineId?: string;
		projectId: string;
		/** Already in My Files (source_upload_url): read and registered where it is, never copied again. */
		kept?: KeptUpload;
		/** A HighLevel workflow's call: where its file is kept (workflowSaveOfCall). */
		workflowSave?: { raw: unknown; save: WorkflowSave } | null;
	},
) {
	const wf = opts.workflowSave ?? null;
	let fetchUrl: string;
	let name = opts.name;
	const google = opts.kept ? null : googleDocsExportUrl(opts.url);
	if (opts.kept) {
		fetchUrl = opts.kept.url;
		const ext = documentFormatOf(name) ? null : keptDocumentExt(opts.kept);
		if (ext) name = `${name}.${ext}`;
	} else if (google) {
		fetchUrl = google.url;
		if (!documentFormatOf(name)) name = `${name}.${google.ext}`;
	} else {
		const classified = classifyMediaLink(opts.url);
		if (!classified.ingestible) {
			const why = classified.kind === "folder-link" ? classified.reason : `That link cannot be read as a document: ${classified.reason}`;
			throw new McpToolError(`${why} Upload the file with account_upload_link instead.`, 422);
		}
		fetchUrl = classified.fetchUrl;
	}
	const kept = opts.kept;
	const ours = Boolean(kept) || isOwnSupabaseStorageUrl(fetchUrl) || isGhlUrl(fetchUrl) || outputFileOwner(fetchUrl) === ctx.userId;
	if (opts.pipelineId) await assertPipelineEditor(ctx, opts.pipelineId);
	const addToPipelineKit = async (id: string, files: SourceKitFiles) => {
		const current = await pipelineSelection(ctx, id, "editor");
		await savePipelineSelection(ctx, id, current, { ...current.files, ...files });
	};
	try {
		let added: Awaited<ReturnType<typeof addDocumentFromUrl>>;
		if (ours) {
			added = await addDocumentFromUrl(
				{
					userId: ctx.userId,
					fetchUrl,
					name,
					pipelineId: opts.pipelineId,
					staged: isOwnSupabaseStorageUrl(fetchUrl),
				},
				{
					// Our own storage, or a HighLevel file: every redirect checked, at
					// most a document's size read.
					read: (url) => readStoredOrPublicUrlBytes(url, { cap: MAX_DOCUMENT_BYTES, timeoutMs: DOCUMENT_READ_TIMEOUT_MS }),
					upload: kept
						? async () => ({
								url: kept.url,
								storage: kept.store,
								...(kept.mediaId && kept.locationId ? { ghl: { mediaId: kept.mediaId, locationId: kept.locationId } } : {}),
								...(kept.fileId ? { fileId: kept.fileId } : {}),
							})
						: wf
							? // A workflow's document: the copy goes to the stamp's place, never to My Files.
								async (p) => {
									const stored = await saveWorkflowFile(ctx.userId, wf.save, {
										name: p.filename,
										contentType: p.contentType,
										bytes: p.bytes,
										folder: "sources",
										kind: "source",
									}).catch((e) => {
										throw new McpToolError(e instanceof Error ? e.message : String(e), e instanceof WorkflowSaveError ? e.status : 502);
									});
									const mediaId = typeof stored.meta.ghl_media_id === "string" ? stored.meta.ghl_media_id : "";
									return { url: stored.url, storage: stored.storageType, ...(mediaId ? { ghl: { mediaId, locationId: wf.save.location } } : {}) };
								}
							: uploadToSharedMyFiles,
					addToPipelineKit,
					dropStaged: (url) => dropStagedSupabaseObject({ supabase: ctx.supabase, url, projectId: opts.projectId }),
				},
			);
		} else {
			// Another site's: the person's own computer downloads it, checks that it
			// reads as text and stores it (lib/mcp/source-pull-local.ts).
			const local = !wf
				? await pullUrlInOwnerTab(ctx.supabase, ctx.userId, { url: fetchUrl, name, mediaType: "document" })
				: await pullUrlInOwnerTab(ctx.supabase, ctx.userId, { url: fetchUrl, name, mediaType: "document" }, { save: wf.raw });
			if (wf && local.pulled) await assertPulledIntoWorkflowSave(ctx.userId, wf.save, local.pulled.url);
			const checked = local.pulled?.document;
			if (!local.pulled || !checked) {
				throw new McpToolError(
					urlPullError(local.pulled ? { ...local, reason: "that Action Editor tab is an older version: reload it" } : local),
					422,
				);
			}
			added = await addStoredDocument(
				{ fileId: local.pulled.fileId || checked.filename, url: local.pulled.url, checked, pipelineId: opts.pipelineId },
				{ addToPipelineKit },
			);
		}
		return {
			...added,
			nextStep: {
				workflow: "clip-pipeline",
				step: 1,
				label: added.selectedKey ? "Read the document's text" : "Read it, or select it on a pipeline with source_select_for_pipeline",
				tool: "source_get_document",
				args: { fileId: added.fileId, pipelineId: opts.pipelineId ?? undefined },
			},
		};
	} catch (e) {
		if (e instanceof DocumentUrlError) throw new McpToolError(e.message, e.status);
		if (e instanceof McpToolError) throw e;
		throw new McpToolError(e instanceof Error ? e.message : String(e), 500);
	}
}

async function collectOwnedDocumentRefs(
	ctx: McpToolContext,
	pipelineId?: string,
) {
	const own = await listOwnSharedStorageFiles(ctx.supabase, ctx.userId);
	const fromMine = own
		.map((item) => documentRefFromListedFile(item))
		.filter((ref): ref is NonNullable<typeof ref> => ref != null);
	const hosted = await listHostedDocumentRows(ctx);
	const fromHosted = hosted
		.map((row) => documentRefFromHostedRow(row))
		.filter((ref): ref is NonNullable<typeof ref> => ref != null);
	const fromOwn = await listOwnFolderDocumentRefs(ctx);
	const fromLinked = await listLinkedDocumentRefs(ctx);
	let fromKit = [] as ReturnType<typeof documentRefsFromKit>;
	if (pipelineId) {
		const { files } = await pipelineSelection(ctx, pipelineId, "viewer");
		fromKit = documentRefsFromKit(files);
	}
	// A kit entry written before fileId was the storage path repeats a hosted file.
	const kitUrls = new Set(fromKit.map((ref) => ref.url));
	return mergeDocumentRefs(
		fromMine,
		fromHosted.filter((ref) => !kitUrls.has(ref.url)),
		fromOwn.filter((ref) => !kitUrls.has(ref.url)),
		fromLinked.filter((ref) => !kitUrls.has(ref.url)),
		fromKit,
	);
}

/** Documents linked in place from a pasted shared folder (lib/share/links.ts), read through the link. */
async function listLinkedDocumentRefs(ctx: McpToolContext) {
	const { data, error } = await ctx.supabase
		.from("library_items")
		.select("id, name, url, mime_type, folder_id, source_meta")
		.eq("user_id", ctx.userId)
		.eq("source", "share")
		.eq("media_type", "document")
		.order("created_at", { ascending: false })
		.limit(1000);
	if (error) {
		console.warn("[source documents] linked list failed:", error.message);
		return [];
	}
	return (data ?? [])
		.map((r) => {
			const shareLinkId = (r.source_meta as { shareLinkId?: string } | null)?.shareLinkId;
			if (!shareLinkId || typeof r.url !== "string") return null;
			return documentRefFromKitFile(
				{
					fileId: r.id as string,
					sourceId: shareSelectedSourceId(shareLinkId),
					provider: SHARE_SELECTED_PROVIDER,
					name: r.name as string,
					url: r.url,
					contentType: (r.mime_type as string | null) ?? undefined,
				},
				(r.folder_id as string | null) ?? null,
			);
		})
		.filter((ref): ref is NonNullable<typeof ref> => ref != null);
}

/**
 * The caller's My Files documents in a folder of their own (Google Drive, S3 and the like), which
 * the HighLevel listing cannot see either: the ones put there through this site, from the storage ledger.
 */
async function listOwnFolderDocumentRefs(ctx: McpToolContext) {
	const { data, error } = await ctx.supabase
		.from("storage_objects")
		.select("url, filename, content_type, ref")
		.eq("user_id", ctx.userId)
		.eq("store", OWN_STORE_ID)
		.in("kind", ["asset", "upload-link"])
		.is("deleted_at", null)
		.is("moved_at", null)
		.order("created_at", { ascending: false })
		.limit(1000);
	if (error) {
		console.warn("[source documents] own folder list failed:", error.message);
		return [];
	}
	return (data ?? [])
		.map((r) =>
			documentRefFromKitFile({
				fileId: fileIdOf((r.ref as Record<string, string | null> | null) ?? {}) ?? (r.url as string),
				sourceId: SHARED_STORAGE_SOURCE_ID,
				provider: "SharedStorage",
				name: (r.filename as string | null) ?? undefined,
				url: r.url as string,
				contentType: (r.content_type as string | null) ?? undefined,
			}),
		)
		.filter((ref): ref is NonNullable<typeof ref> => ref != null);
}

/** The caller's My Files documents on Supabase, which the HighLevel listing cannot see. */
async function listHostedDocumentRows(ctx: McpToolContext) {
	const { data, error } = await ctx.supabase
		.from("storage_objects")
		.select("url, filename, content_type, supabase_path")
		.eq("user_id", ctx.userId)
		.eq("provider", "supabase")
		.like("supabase_path", `${ctx.userId}/my-files/%`)
		.is("deleted_at", null)
		.is("moved_at", null)
		.order("created_at", { ascending: false })
		.limit(1000);
	if (error) {
		console.warn("[source documents] hosted list failed:", error.message);
		return [];
	}
	return (data ?? []) as HostedDocumentRow[];
}

/** The HighLevel calls a My Files delete makes: the real ones, or test doubles. */
export interface DocumentDeleteDeps {
	getValidLocationToken?: (ghlLocationDbId: string) => Promise<string>;
	deleteGhlMediaWithToken?: (params: { token: string; locationId: string; mediaId: string }) => Promise<void>;
	isOwnSharedFile?: (userId: string, fileId: string) => Promise<boolean>;
}

/**
 * Delete one document's bytes and mark its ledger row. A file a kit, template or
 * post still points at stays, because deleting it would break that thing silently.
 */

export async function deleteOwnedDocument(
	ctx: McpToolContext,
	ref: { fileId: string; url: string },
	deps: DocumentDeleteDeps = {},
): Promise<{ deleted: boolean; references: number }> {
	const { data: refs, error: refError } = await ctx.supabase.rpc("count_storage_url_refs", {
		p_url: ref.url,
	});
	if (refError) throw new McpToolError(`Reference check failed: ${refError.message}`, 500);
	const references = Number(refs ?? 0);
	if (references > 0) return { deleted: false, references };

	const { data: row } = await ctx.supabase
		.from("storage_objects")
		.select("id, store, supabase_bucket, supabase_path")
		.eq("user_id", ctx.userId)
		.eq("url", ref.url)
		.is("deleted_at", null)
		.maybeSingle();
	let marked: string[] = [];
	if (row?.supabase_bucket && row.supabase_path) {
		await supabaseBucket(row.supabase_bucket as string, ctx.supabase)
			.remove([row.supabase_path as string])
			.catch((e: unknown) => {
				throw new McpToolError(`Could not delete the file: ${e instanceof Error ? e.message : String(e)}`, 500);
			});
	} else if (row?.store === OWN_STORE_ID) {
		// In a folder of the person's own: deleted as the My Files browser deletes it there.
		await (await myFilesStoreFor(ctx.userId)).myFiles.remove(ctx.userId, { id: ref.fileId, isFolder: false }).catch((e: unknown) => {
			throw new McpToolError(`Could not delete the file: ${e instanceof Error ? e.message : String(e)}`, e instanceof MyFilesError ? e.status : 502);
		});
	} else {
		const { data: loc } = await ctx.supabase
			.from("ghl_locations")
			.select("id")
			.eq("location_id", requireSharedGhlLocationId())
			.eq("is_active", true)
			.limit(1)
			.maybeSingle();
		if (!loc) throw new McpToolError("My Files storage is not connected.", 503);
		// The location's token deletes anybody's file, and a document on a pipeline is named by whoever put it there.
		const isOwnSharedFile = deps.isOwnSharedFile ?? (await import("@/integrations/highlevel")).isOwnSharedFile;
		if (!(await isOwnSharedFile(ctx.userId, ref.fileId))) throw new McpToolError("Document not found in My Files.", 404);
		const getValidLocationToken = deps.getValidLocationToken ?? (await import("@/lib/ghl")).getValidLocationToken;
		const deleteGhlMediaWithToken = deps.deleteGhlMediaWithToken ?? (await import("@/integrations/highlevel")).deleteGhlMediaWithToken;
		await deleteGhlMediaWithToken({
			token: await getValidLocationToken(loc.id as string),
			locationId: requireSharedGhlLocationId(),
			mediaId: ref.fileId,
		});
		const { markGhlStorageChanged } = await import("@/lib/storage/provider-file-index");
		await markGhlStorageChanged(ctx.supabase, ctx.userId, requireSharedGhlLocationId());
		// Its rows by media id too: the listing's URL is often not the one its
		// upload recorded (lib/storage/object-ledger.ts). Never throws.
		marked = await markGhlFileDeleted(
			{ userId: ctx.userId, locationId: requireSharedGhlLocationId(), mediaId: ref.fileId, urls: [ref.url] },
			"source_delete_document",
			ctx.supabase,
		);
	}
	if (row?.id && !marked.includes(row.id as string)) {
		await markStorageObjectDeleted(row.id as string, "source_delete_document", ctx.supabase);
	}
	// The file is gone: so are its look, face and appearance records.
	const { forgetFileQuietly } = await import("@/lib/source/store/forget");
	for (const fileId of new Set([ref.fileId, String(row?.supabase_path ?? "")])) {
		if (fileId) await forgetFileQuietly(ctx.supabase, { fileId, providers: ["SharedStorage"] });
	}
	// And the address its bytes were at (the branch above that removed them)
	// names nothing, or the next file stored there would read as this one
	// (SOURCE_IDENTITY_WRITE). Never throws.
	const identity = await import("@/lib/source/identity-write");
	const gone =
		row?.supabase_bucket && row.supabase_path
			? identity.ownSupabaseAddress(ctx.userId, String(row.supabase_bucket), String(row.supabase_path))
			: row?.store === OWN_STORE_ID
				? null
				: identity.highLevelAddress(requireSharedGhlLocationId(), ref.fileId);
	if (gone) await identity.identityGone(ctx.supabase, gone, { what: "document delete" });
	return { deleted: true, references: 0 };
}

/**
 * The source id the pipeline UI keys a provider's files under when the caller
 * has none of its own — SharedStorage is one shared location, so the UI uses a
 * sentinel rather than a real id, and a bulk add has to match it or the files
 * would show up under a source the picker doesn't know about.
 */
function providerSourceKey(provider: LiveProvider): string {
	return provider === "SharedStorage" ? "__shared_storage__" : provider;
}

/**
 * Add several files to a pipeline's `selectedFiles` in one write. Same key format
 * and fields as `source_select_for_pipeline`; doing it per file would be N
 * read-modify-writes on one JSON column, where the last writer wins.
 */
/** source_add_folder with url: a pasted shared link, linked in place (lib/share/links.ts). */
async function addSharedLinkFolder(
	args: Record<string, unknown>,
	ctx: McpToolContext,
	url: string,
): Promise<Record<string, unknown>> {
	const projectId = await accountLibraryId(ctx);
	const pipelineId = optString(args, "pipelineId");
	if (pipelineId) await assertPipelineEditor(ctx, pipelineId);
	let result: ShareAddResult;
	try {
		result = await addShareLinkToLibrary({
			supabase: ctx.supabase,
			userId: ctx.userId,
			libraryId: projectId,
			url,
			password: optString(args, "password") ?? null,
			recursive: optBool(args, "recursive") ?? false,
			maxFiles: optNumber(args, "maxFiles") ?? 100,
			confirm: optBool(args, "confirm") ?? false,
			targetFolderId: optString(args, "targetFolderId") ?? null,
		});
	} catch (e) {
		if (e instanceof ShareLinkError) throw new McpToolError(e.message, e.status);
		throw e;
	}
	const label = SHARE_PROVIDER_LABEL[result.provider];
	if (pipelineId && result.shareLinkId && result.added.length > 0) {
		await selectFilesForPipeline(ctx, pipelineId, {
			provider: SHARE_SELECTED_PROVIDER,
			sourceId: shareSelectedSourceId(result.shareLinkId),
			files: result.added.map((a) => ({ fileId: a.id, name: a.name, url: a.url })),
		});
	}
	const out: Record<string, unknown> = {
		dryRun: result.dryRun,
		provider: label,
		title: result.title,
		readWith: result.readWith,
		fileCount: result.fileCount,
		totalBytes: result.totalBytes,
		foldersScanned: result.foldersScanned,
		truncated: result.truncated,
		alreadyInLibrary: result.alreadyInLibrary,
		files: result.files,
		added: result.added,
		skipped: result.skipped,
	};
	if (result.bestEffort) {
		out.note = `Read from ${label}'s public page, not its API (no key is set here), so this list may be incomplete and has no file sizes.`;
	}
	if (result.dryRun && result.fileCount > 0) {
		out.nextStep = {
			workflow: "clip-pipeline",
			step: 1,
			label: `Link these ${result.fileCount} file(s) from ${label} into the library`,
			tool: "source_add_folder",
			args: { ...args, confirm: true },
			askUser: `Add ${result.fileCount} file(s) from "${result.title}" on ${label}? They stay in the owner's folder and are read from there each time.`,
		};
	}
	return out;
}

async function selectFilesForPipeline(
	ctx: McpToolContext,
	pipelineId: string,
	opts: {
		provider: string;
		sourceId: string;
		files: Array<{
			fileId: string;
			name: string;
			url?: string;
			contentType?: string;
		}>;
	},
): Promise<number> {
	const { data: existing } = await ctx.supabase
		.from("pipeline_configs")
		.select("generation_settings, user_id")
		.eq("id", pipelineId)
		.single();
	const gen = (existing?.generation_settings as Record<string, unknown>) ?? {};
	const files: Record<string, unknown> = {
		...((gen.selectedFiles as Record<string, unknown>) ?? {}),
	};
	for (const f of opts.files) {
		const n = normalizeSelectedFileSource(opts.provider, opts.sourceId, f.url);
		files[selectedFileCompositeKey(n.sourceId, f.fileId)] = {
			fileId: f.fileId,
			sourceId: n.sourceId,
			provider: n.provider,
			name: f.name,
			url: f.url,
			contentType: f.contentType,
		};
	}
	const selectedFiles = withWhoAdded(files, gen.selectedFiles, adderOn(ctx, existing?.user_id));
	const { error } = await ctx.supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, selectedFiles },
			updated_at: new Date().toISOString(),
		})
		.eq("id", pipelineId);
	if (error) throw new McpToolError(error.message, 500);
	await indexSelectedFiles(ctx.supabase, ctx.userId, selectedFiles, gen.selectedFiles);
	// An open drawer re-reads and keeps these files; without the signal its
	// next autosave sent its own older selection and dropped them.
	return Object.keys(selectedFiles).length;
}

/**
 * How long a source_add_folder call starts files for, from its start. Each
 * copy reads up to 200 MB, one after another, inside a request the MCP route
 * gives 300 s (maxDuration in app/api/mcp/route.ts): a file is started only
 * before this, which leaves the last one started about 100 s to finish in.
 */
export const FOLDER_ADD_BUDGET_MS = 200_000;

/** The reason a file the time budget left is reported with, in `skipped`. */
export const FOLDER_ADD_NOT_STARTED =
	"Not started: time ran out. Call again with the same arguments; files already added are skipped.";

/**
 * Most files one source_add_folder call reads: 20 times the largest maxFiles.
 * It reads past the files already in the library to the ones still to add,
 * and stops here so that a folder of any size ends: files past this are not
 * reached by calling again, only by adding a subfolder on its own. Each 100
 * media files read is one read of the library.
 */
export const FOLDER_ADD_MAX_WALKED = 10_000;

/** Provider file ids in one `in` filter of source_add_folder's library lookup. */
const FOLDER_ADD_IDS_PER_READ = 100;

/** The calls source_add_folder makes for the folder and each file, and its clock: the real ones, or test doubles. */
export interface FolderAddDeps {
	walkProviderFolder?: typeof walkProviderFolder;
	verifyMediaLink?: typeof verifyMediaLink;
	importMediaLinkServerSide?: typeof importMediaLinkServerSide;
	now?: () => number;
}

/** Map a MIME type to a file extension + the post-media subfolder to store it in. */
function mimeToExtAndFolder(mime: string): { ext: string; folder: string } {
	const m = (mime || "").toLowerCase();
	if (m.startsWith("image/")) {
		const ext = m.includes("png")
			? "png"
			: m.includes("webp")
				? "webp"
				: m.includes("gif")
					? "gif"
					: "jpg";
		return { ext, folder: "photos" };
	}
	if (m.startsWith("audio/")) {
		const ext = m.includes("wav")
			? "wav"
			: m.includes("m4a") || m.includes("mp4")
				? "m4a"
				: m.includes("ogg")
					? "ogg"
					: "mp3";
		return { ext, folder: "videos" };
	}
	if (m.startsWith("video/")) {
		const ext = m.includes("webm")
			? "webm"
			: m.includes("quicktime")
				? "mov"
				: "mp4";
		return { ext, folder: "videos" };
	}
	return { ext: "bin", folder: "documents" };
}

/** Host of a presigned upload URL: the one a sandboxed client has to be allowed to reach. */
export function uploadHostOf(signedUrl: string): string {
	try {
		return new URL(signedUrl).host;
	} catch {
		return "";
	}
}

/**
 * What to do when the upload to the address given never connects (a PUT, or a POST for a form or this site's relay). On 2026-11-18 a
 * Claude chat minted three upload URLs and uploaded nothing: its sandbox only
 * reaches hosts on an allow-list, ours was not on it, and nothing in the
 * result said so, so the user was only told to upload in a browser.
 */
export function uploadBlockedAdvice(uploadHost: string): string {
	const host = uploadHost || "the host in uploadUrl";
	return [
		`If the upload fails before reaching ${host} (blocked host, proxy 403, connection refused, timeout), your sandbox is not allowed to reach it. That is a setting on the user's side, and retrying will not help.`,
		`Tell the user both ways forward. (1) To let you upload from chat: in Claude, Settings → Capabilities → Code execution and file creation → allow network egress and add ${host} to the additional allowed domains (on Team and Enterprise plans an owner sets this), then start a new chat and ask again. Other clients: add ${host} to the sandbox's allowed outbound hosts.`,
		"(2) To finish now: call account_upload_link and give them the link to upload the files in their browser.",
		"An upload that reaches the host and is refused (400, 403 or 413 from storage) is a different problem: report the status and body.",
	].join(" ");
}

const BROWSE_PAGE_DEFAULT = 50;
const BROWSE_PAGE_MAX = 200;

export const sourceTools: ToolDef[] = [
	{
		name: "folder_browse",
		description:
			"Navigate folders. provider='project' lists your library's folders and files (optionally within folderId), each file with the provider, sourceId and fileId the other source_* tools take. Listings do not include sizeBytes. Paged: files by limit + cursor → nextCursor, hasMore, total.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: {
					type: "string",
					enum: ["project"],
				},
				folderId: {
					type: "string",
					description:
						"The folder to open (omit for the root).",
				},
				...pagingProps(BROWSE_PAGE_DEFAULT, BROWSE_PAGE_MAX),
			},
			required: ["provider"],
		},
		outputSchema: {
			type: "object",
			properties: {
				provider: { type: "string" },
				folders: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				files: { type: "array", items: MEDIA_ITEM },
				total: { type: "number" },
				hasMore: { type: "boolean" },
				nextCursor: { type: ["string", "null"] },
			},
			required: ["provider", "folders", "files"],
		},
		async handler(args, ctx) {
			const provider = reqString(args, "provider");
			const page = readPage(args, BROWSE_PAGE_DEFAULT, BROWSE_PAGE_MAX);

			if (provider === "project") {
				const projectId = await accountLibraryId(ctx);
				const folderId = optString(args, "folderId");

				const { data: folders } = await ctx.supabase
					.from("library_folders")
					.select("id, name, parent_id")
					.eq("library_id", projectId)
					.order("name", { ascending: true });

				let itemsQuery = ctx.supabase
					.from("library_items")
					.select(`${LIBRARY_ITEM_COLUMNS}, folder_id, thumbnail_url`, {
						count: "exact",
					})
					.eq("library_id", projectId);
				itemsQuery = folderId
					? itemsQuery.eq("folder_id", folderId)
					: itemsQuery.is("folder_id", null);
				const { data: items, count } = await itemsQuery
					.order("created_at", { ascending: false })
					.order("id", { ascending: true })
					.range(page.offset, page.offset + page.limit - 1);
				const files = await withFileRefs(ctx, items ?? []);

				return {
					provider,
					folders: (folders ?? []).filter((f) =>
						folderId ? f.parent_id === folderId : f.parent_id == null,
					),
					files,
					...pageInfo(page, files.length, count ?? page.offset + files.length),
				};
			}

			throw new McpToolError("provider must be 'project'", 400);
		},
	},
	{
		name: "source_add_from_url",
		description:
			"Load a source file from a public URL into your library. With mediaType \"document\" the URL is a document instead (PDF, Excel .xlsx/.xls/.ods, CSV/TSV, Word .docx/.doc, PowerPoint .pptx/.ppt, RTF, markdown or text, up to 25 MB): it is checked that it reads as text, copied into My Files, and selected on pipelineId when given, like source_create_document; source_list_documents and source_get_document then see it. Otherwise the URL must be a real, publicly fetchable video/audio/image file: a YouTube/Vimeo page, a Drive folder, or anything behind a login is REJECTED with instructions; Drive and Dropbox share links are rewritten for you. By default the file is COPIED into your own storage and that permanent URL is stored, counted against your storage like any upload: your open, idle Action Editor tab or desktop app downloads it and uploads it, documents too (the desktop app reads any public address, a browser tab only where the site allows it; about two and a half minutes for one file). Our servers never open another site, on any plan: with no tab or desktop app open, or a site it cannot read, the call fails with what to do. A fileUrl from source_upload_url needs no tab. When a link is rejected, follow the guidance in the error — usually account_upload_link. Read action-editor://skills/link-ingestion.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				url: {
					type: "string",
					description:
						"Direct URL to the media file. Drive/Dropbox share links are normalized for you; platform pages (YouTube, Vimeo, Loom, TikTok…) are rejected because they serve a player, not a file.",
				},
				name: {
					type: "string",
					description: "The file's name. For a document, keep its extension (report.pdf) when the URL hides it.",
				},
				mediaType: { type: "string", enum: ["video", "audio", "image", "document"] },
				folderId: { type: "string", description: "Library folder for video/audio/image. Not used for a document." },
				pipelineId: {
					type: "string",
					description: "Document only: also select it as a source on this pipeline (editor access).",
				},
				hosted: {
					type: "boolean",
					default: true,
					description:
						"Copy into your storage and store that permanent URL. false stores the link as-is and unchecked, which can render as a black frame later.",
				},
				uploadRef: {
					type: "string",
					description: "In place of url: the uploadRef source_upload_url gave, after the file was sent there.",
				},
				receipt: {
					type: "string",
					description: "In place of url: the receipt in the JSON answer of the upload to source_upload_url's address.",
				},
			},
			required: ["name", "mediaType"],
		},
		outputSchema: {
			type: "object",
			properties: {
				item: MEDIA_ITEM,
				hosted: {
					description:
						"True when the stored URL is a permanent copy in your storage.",
					type: "boolean",
				},
				warning: { type: ["string", "null"] },
				nextStep: NEXT_STEP_SCHEMA,
			},
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const projectId = await accountLibraryId(ctx);
			const uploadRef = optString(args, "uploadRef");
			const receipt = optString(args, "receipt");
			const url = uploadRef || receipt ? (optString(args, "url") ?? "") : reqString(args, "url");
			const name = reqString(args, "name");
			const mediaType = reqString(args, "mediaType");
			const folderId = optString(args, "folderId");
			const hosted = optBool(args, "hosted") ?? true;
			// A HighLevel workflow's call: the file is kept where its save stamp says, or the call fails.
			const wf = workflowSaveOfCall(args, ctx.userId);

			if (uploadRef || receipt) {
				if (!["video", "audio", "image", "document"].includes(mediaType)) {
					throw new McpToolError("mediaType must be video, audio, image, or document", 400);
				}
				return addUploadedToMyFiles(ctx, {
					...(receipt ? { receipt } : { uploadRef }),
					name,
					mediaType,
					folderId: optString(args, "folderId"),
					pipelineId: optString(args, "pipelineId"),
					projectId,
				});
			}
			if (mediaType === "document") {
				return addDocumentSourceFromUrl(ctx, {
					url,
					name,
					pipelineId: optString(args, "pipelineId"),
					projectId,
					workflowSave: wf,
				});
			}
			if (!["video", "audio", "image"].includes(mediaType)) {
				throw new McpToolError("mediaType must be video, audio, image, or document", 400);
			}

			// A file on another site is downloaded by the person's own computer
			// (lib/mcp/source-pull-local.ts): their open tab or the desktop app
			// checks that it is the media it claims to be and uploads it to My Files.
			// Our server opens no other site, on any plan. A file already in our own
			// storage (the upload link's third step) or in HighLevel is ours to read.
			const classified = classifyMediaLink(url);
			if (!classified.ingestible) throw new McpToolError(mediaLinkRejection(classified), 422);
			const ours = isOwnSupabaseStorageUrl(classified.fetchUrl) || isGhlUrl(classified.fetchUrl) || classified.source === "inline";
			const local = hosted && !ours
				? await pullUrlInOwnerTab(ctx.supabase, ctx.userId, { url: classified.fetchUrl, name, mediaType }, wf ? { save: wf.raw } : {})
				: null;
			if (local && !local.pulled) throw new McpToolError(urlPullError(local), 422);
			if (wf && local?.pulled) await assertPulledIntoWorkflowSave(ctx.userId, wf.save, local.pulled.url);
			// A file in this site's own storage would be copied into My Files (the shared location): not for a workflow.
			if (wf && ours && hosted && !isGhlUrl(classified.fetchUrl)) {
				throw new McpToolError(
					"A workflow adds a file by a public link or a HighLevel media link. This link is to a file in this site's own storage, which a workflow's files are never copied from.",
					422,
				);
			}

			let verified: Pick<Awaited<ReturnType<typeof verifyMediaLink>>, "classification" | "url" | "contentType" | "sizeBytes">;
			let imported: Awaited<ReturnType<typeof importMediaLinkServerSide>>;
			if (local?.pulled) {
				const pulled = local.pulled;
				// A workflow's file is where its stamp says; any other is in HighLevel when the tab names its file id.
				const inHighLevel = wf ? wf.save.target === "highlevel" : !!pulled.fileId;
				verified = { classification: classified, url: classified.fetchUrl, contentType: pulled.contentType, sizeBytes: pulled.sizeBytes };
				imported = {
					url: pulled.url,
					hosted: true,
					note: `Downloaded by your ${pulled.via === "desktop" ? "desktop app" : "browser tab"} and uploaded to My Files.`,
					...(inHighLevel ? { storage: "ghl" } : {}),
					mediaId: inHighLevel ? pulled.fileId : null,
				};
			} else if (!ours) {
				// hosted: false: the link is stored as given, and our server does not
				// open it even to check it.
				verified = { classification: classified, url: classified.fetchUrl, contentType: null, sizeBytes: null };
				imported = {
					url: classified.fetchUrl,
					hosted: false,
					note: "Stored the link as given, unchecked: our servers do not open another site's address. The browser has to be able to fetch this URL directly at render time.",
				};
			} else {
				// Verify before inserting. A row that points at a share page reads as a
				// success here and surfaces as a failed transcript or a black frame in
				// an export, long after the caller could have done anything about it.
				let checked: Awaited<ReturnType<typeof verifyMediaLink>>;
				try {
					checked = await verifyMediaLink(url, {
						expected: mediaType as MediaKind,
					});
				} catch (e) {
					throw new McpToolError(e instanceof Error ? e.message : String(e), 422);
				}
				verified = checked;

				// Take a real copy. A verified link can still be unreadable from a
				// browser (no CORS) or vanish later, and both failures surface as a
				// black frame at export rather than here.
				imported = await importMediaLinkServerSide({
					internalUserId: ctx.userId,
					fileUrl: checked.url,
					filename: name || deriveFilenameFromUrl(checked.url),
					hosted,
				});
			}
			// The link has no address; the copy is its content's first (never throws).
			await noteHostedCopy(ctx.supabase, imported, { userId: ctx.userId });

			const hasSound = mediaType === "video" || mediaType === "audio";
			const { data, error } = await ctx.supabase
				.from("library_items")
				.insert({
					library_id: projectId,
					user_id: ctx.userId,
					// A hosted copy is a real object with an id, and recording it that
					// way is what lets a later parts manifest / delete find the file.
					source: imported.mediaId ? "ghl" : "url",
					source_id: imported.mediaId ?? null,
					name,
					media_type: mediaType,
					mime_type: verified.contentType,
					file_size: verified.sizeBytes,
					// The hosted copy is what everything downstream fetches; the
					// original is kept only so a human can tell where it came from.
					url: imported.url,
					folder_id: folderId || null,
					source_meta: {
						originalUrl: url,
						normalizedUrl: verified.url,
						linkKind: verified.classification.kind,
						linkSource: verified.classification.source,
						contentType: verified.contentType,
						sizeBytes: verified.sizeBytes,
						hosted: imported.hosted,
						...(imported.storage ? { hostedStorage: imported.storage } : {}),
						...(imported.mediaId ? { hostedMediaId: imported.mediaId } : {}),
					},
				})
				.select(LIBRARY_ITEM_COLUMNS)
				.single();
			if (error) throw new McpToolError(error.message, 500);
			const [item] = await withFileRefs(ctx, [data]);

			// A presigned source_upload_url PUT lands in Supabase purely as staging.
			// Once the row points at the permanent copy, that object is dead weight.
			if (imported.hosted && imported.url !== verified.url) {
				await dropStagedSupabaseObject({
					supabase: ctx.supabase,
					url: verified.url,
					projectId,
				});
			}

			// One giant file makes every deep decode seek through the whole thing.
			const rechunk = hasSound
				? rechunkAdvice(verified.sizeBytes)
				: null;
			const out: Record<string, unknown> = {
				item,
				hosted: imported.hosted,
			};
			const warning = [imported.warning, rechunk].filter(Boolean).join(" ");
			if (warning) out.warning = warning;
			// The manifest is keyed by the storage object's own id (the same
			// provider/fileId pair the upload-link path writes), so only offer the
			// split when we actually have that id.
			if (rechunk && imported.mediaId) {
				out.nextStep = {
					workflow: "clip-pipeline",
					step: 1,
					label: "Split this large source into parts before clipping",
					tool: "source_rechunk",
					args: {
						provider: "HighLevel",
						fileId: imported.mediaId,
						url: imported.url,
						name,
						sizeBytes: verified.sizeBytes ?? undefined,
					},
					askUser: rechunk,
				};
			}
			return out;
		},
	},
	{
		name: "source_add_folder",
		description:
			"Add EVERY media file in a connected provider folder (HighLevel or SharedStorage), or in a pasted shared link (url: a Google Drive, Dropbox or S3 folder or file link, including one you can only view), to your library in one call — the bulk counterpart to source_add_from_url. Two-step by design: with confirm omitted or false it adds nothing and returns a DRY-RUN manifest (file count, total bytes, per-file names, what would be skipped) so you can ask the user 'add these 23 files?' with real numbers; call again with confirm:true to ingest. Files are added one at a time and reported individually, so a partial failure reads as a partial failure rather than success. Each file is copied onto permanent storage from that folder by our server, up to 400 MB a file; no open tab is needed. Set recursive:true to include subfolders. Pass pipelineId to also select the files as pipeline sources. Non-media files are skipped, not failed. Re-running skips anything already in the library, so a retry after a failure is safe. Files left when a call runs out of time (~200 s) come back as notStarted: call again with the same arguments. maxFiles counts files still to add, so while truncated is true calling again adds the next ones, unless walkLimitReached. With url, files are LINKED in place, not copied (not counted against storage): each use reads a fresh copy from the owner's folder, files whose owner turned off downloads are skipped, provider/sourceId/folderId are ignored, and pipelineId selects the newly linked files.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: {
					type: "string",
					enum: [...LIVE_PROVIDERS],
					description:
						"Which connected provider to read. Omit when passing url.",
				},
				url: {
					type: "string",
					description:
						"A shared folder or file link on Google Drive, Dropbox or S3 (s3://bucket/prefix or its https/console address). Read in place with the owner's sharing; a private one asks you to connect that account.",
				},
				password: {
					type: "string",
					description: "The link's password, for a password-protected Dropbox link.",
				},
				sourceId: {
					type: "string",
					description:
						"HighLevel location id. Omit for SharedStorage (your own files).",
				},
				folderId: {
					type: "string",
					description: "Folder to add from (omit for that provider's root).",
				},
				targetFolderId: {
					type: "string",
					description:
						"Optional library folder to file everything under (see folder_create).",
				},
				recursive: {
					type: "boolean",
					default: false,
					description: "Also add files in subfolders.",
				},
				confirm: {
					type: "boolean",
					default: false,
					description:
						"false = dry run, returning the manifest without adding anything. true = actually add.",
				},
				pipelineId: {
					type: "string",
					description:
						"Optional pipeline to also select these files for, so a generate run picks them up.",
				},
				maxFiles: {
					type: "number",
					default: 100,
					description: "Cap on files to add in one call (max 500).",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				dryRun: { type: "boolean" },
				provider: { type: "string" },
				title: { description: "With url: the shared folder or file's name.", type: "string" },
				readWith: {
					description: "With url: 'app' (open to anyone, read without your account) or 'user' (read with your own connection).",
					type: "string",
				},
				fileCount: { type: "number" },
				totalBytes: { type: "number" },
				foldersScanned: { type: "number" },
				truncated: {
					description:
						"True when files may be left after this call: more to add than maxFiles (call again for them), or the walk's limit (walkLimitReached).",
					type: "boolean",
				},
				walkLimitReached: {
					description:
						"True when the walk stopped at what one call reads (10,000 files or 50 folders): calling again stops there too. Add a subfolder on its own for the files past it.",
					type: "boolean",
				},
				alreadyInLibrary: {
					description: "Media files read that are in your library already: skipped, and not counted against maxFiles.",
					type: "number",
				},
				skippedNotListed: {
					description: "Files skipped as not media or already added that skipped leaves out: it lists at most maxFiles of them.",
					type: "number",
				},
				files: {
					description: "The manifest: what would be (or was) added.",
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				added: { type: "array", items: MEDIA_ITEM },
				skipped: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				failed: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				notStarted: {
					description: "Files the call ran out of time for, listed in skipped. Call again with the same arguments.",
					type: "number",
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["provider", "fileCount"],
		},
		async handler(args, ctx, deps: FolderAddDeps = {}) {
			// The real calls, or a test's stand-ins.
			const use = {
				walkProviderFolder: deps.walkProviderFolder ?? walkProviderFolder,
				verifyMediaLink: deps.verifyMediaLink ?? verifyMediaLink,
				importMediaLinkServerSide: deps.importMediaLinkServerSide ?? importMediaLinkServerSide,
				now: deps.now ?? Date.now,
			};
			// FOLDER_ADD_BUDGET_MS counts from here.
			const startedAt = use.now();
			const shareUrl = optString(args, "url");
			if (shareUrl) return addSharedLinkFolder(args, ctx, shareUrl);
			const provider = optString(args, "provider");
			if (!provider) throw new McpToolError("Pass provider (a connected provider) or url (a shared link).", 400);
			if (!isLiveProvider(provider)) {
				throw new McpToolError(
					`provider must be one of ${LIVE_PROVIDERS.join(", ")}`,
					400,
				);
			}
			const sourceId = optString(args, "sourceId");
			const folderId = optString(args, "folderId");
			const targetFolderId = optString(args, "targetFolderId");
			const recursive = optBool(args, "recursive") ?? false;
			const confirm = optBool(args, "confirm") ?? false;
			const pipelineId = optString(args, "pipelineId");
			const maxFiles = Math.min(
				Math.max(optNumber(args, "maxFiles") ?? 100, 1),
				500,
			);

			const projectId = await accountLibraryId(ctx);
			if (pipelineId) await assertPipelineEditor(ctx, pipelineId);

			// Which provider file ids this library holds already, each asked once.
			// A read that fails ends the call: read as "none there", it would add
			// every file again.
			const inLibrary = new Set<string>();
			const askedLibrary = new Set<string>();
			const readLibrary = async (ids: string[]) => {
				const ask = ids.filter((id) => !askedLibrary.has(id));
				for (const id of ask) askedLibrary.add(id);
				for (let i = 0; i < ask.length; i += FOLDER_ADD_IDS_PER_READ) {
					const { data: existingRows, error } = await ctx.supabase
						.from("library_items")
						.select("source_id")
						.eq("library_id", projectId)
						.in("source_id", ask.slice(i, i + FOLDER_ADD_IDS_PER_READ));
					if (error) throw new McpToolError(`Could not read your library: ${error.message}`, 500);
					for (const r of existingRows ?? []) {
						const id = r.source_id as string | null;
						if (id) inLibrary.add(id);
					}
				}
			};

			let walk: Awaited<ReturnType<typeof walkProviderFolder>>;
			try {
				walk = await use.walkProviderFolder({
					userId: ctx.userId,
					provider,
					sourceId,
					folderId,
					recursive,
					maxFiles,
					// Only a media file not yet in the library counts towards
					// maxFiles, so the walk reads past the files a call before
					// added to the ones after them.
					counts: async (files) => {
						const media = files.filter((f) => mediaKindForFile(f.name, f.contentType));
						await readLibrary(media.map((f) => f.id));
						return new Set(media.filter((f) => !inLibrary.has(f.id)).map((f) => f.id));
					},
					maxWalked: FOLDER_ADD_MAX_WALKED,
					supabase: ctx.supabase,
					// The dry run reads the provider now, so the count the user
					// is asked about is today's; the confirm that follows may
					// read what the dry run just saved.
					fresh: !confirm,
				});
			} catch (e) {
				if (e instanceof McpToolError) throw e;
				if (e instanceof ProviderListError) {
					throw new McpToolError(e.message, e.status);
				}
				throw new McpToolError(
					e instanceof Error ? e.message : "Could not read that folder",
					502,
				);
			}

			const skipped: Array<{ name: string; reason: string }> = [];
			// skipped lists at most maxFiles of the files passed over as not media
			// or already added, so a walk past thousands of them still answers
			// briefly; skippedNotListed counts the rest.
			let skippedNotListed = 0;
			const skip = (name: string, reason: string) => {
				if (skipped.length < maxFiles) skipped.push({ name, reason });
				else skippedNotListed++;
			};
			const candidates: Array<{ item: ProviderItem; mediaType: MediaKind }> =
				[];
			for (const item of walk.files) {
				const mediaType = mediaKindForFile(item.name, item.contentType);
				if (!mediaType) {
					skip(item.name, "Not a video, audio, or image file");
					continue;
				}
				candidates.push({ item, mediaType });
			}

			// Anything already in this library is skipped rather than duplicated, so
			// re-running after a partial failure finishes the job instead of doubling
			// what already worked. The walk asked about the files it read; this
			// reads only any it did not.
			await readLibrary(candidates.map((c) => c.item.id));
			let alreadyInLibrary = 0;
			const unadded = candidates.filter((c) => {
				if (!inLibrary.has(c.item.id)) return true;
				alreadyInLibrary++;
				skip(c.item.name, "Already in your library");
				return false;
			});
			// maxFiles caps the files still to add. The walk counts only those
			// towards it; this cut is for a walk that did not.
			const pending = unadded.slice(0, maxFiles);
			// Why files may be left after this call: more to add than maxFiles,
			// which a call again reaches, or the walk's own limit, which it does not.
			const walkLimitReached = walk.stoppedBy === "maxWalked" || walk.stoppedBy === "maxFolders";
			const pastCap = unadded.length > maxFiles || (walk.truncated && !walkLimitReached);
			const walked = {
				truncated: walk.truncated || pastCap,
				...(walkLimitReached ? { walkLimitReached } : {}),
				alreadyInLibrary,
				...(skippedNotListed > 0 ? { skippedNotListed } : {}),
			};

			const totalBytes = pending.reduce(
				(sum, c) => sum + (c.item.size ?? 0),
				0,
			);
			const manifest = pending.map((c) => ({
				fileId: c.item.id,
				name: c.item.name,
				mediaType: c.mediaType,
				sizeBytes: c.item.size ?? null,
			}));

			// This call's arguments, for the call that confirms, continues or retries it.
			const again = {
				provider,
				...(sourceId ? { sourceId } : {}),
				...(folderId ? { folderId } : {}),
				projectId,
				...(targetFolderId ? { targetFolderId } : {}),
				...(pipelineId ? { pipelineId } : {}),
				recursive,
				...(optNumber(args, "maxFiles") !== undefined ? { maxFiles } : {}),
				confirm: true,
			};

			// For the dry run's question: how far one call reads, when it stopped there.
			const read = walk.stoppedBy === "maxFolders" ? `${walk.foldersVisited} folders` : `${walk.files.length} files`;
			const reach = walkLimitReached ? ` in the ${read} one call reads; files past them are reached only by adding a subfolder on its own` : "";
			const rest = pastCap
				? " The folder may hold more than this call will take — run it again afterwards for the rest."
				: walkLimitReached
					? ` One call reads ${read} and no further: add a subfolder on its own for the files past them.`
					: "";
			if (!confirm) {
				return {
					dryRun: true,
					provider,
					fileCount: manifest.length,
					totalBytes,
					foldersScanned: walk.foldersVisited,
					...walked,
					files: manifest,
					skipped,
					nextStep: {
						workflow: "clip-pipeline",
						step: 1,
						label: "Ask the user, then add these files",
						tool: "source_add_folder",
						args: again,
						askUser:
							manifest.length === 0
								? `That folder has no media files to add${reach}. Point me at a different folder, or use account_upload_link so the user can upload.`
								: `Add ${manifest.length} file(s) (${(totalBytes / 1_000_000_000).toFixed(2)} GB) from this folder to the project?${rest}`,
					},
				};
			}

			// One file at a time: peak memory is one hosted import, and a folder of
			// large videos in parallel is how this turns into an OOM. A file starts
			// only within FOLDER_ADD_BUDGET_MS of the call's start, and a file
			// started runs to its end. The files left go in `skipped` as not
			// started; a call with the same arguments adds them, since every file
			// added here is then in the library under its provider file id and is
			// skipped, as above.
			const added: unknown[] = [];
			const failed: Array<{ name: string; reason: string }> = [];
			const selected: Array<{ fileId: string; name: string; url: string }> = [];
			let started = 0;
			for (const { item, mediaType } of pending) {
				if (use.now() - startedAt > FOLDER_ADD_BUDGET_MS) break;
				started++;
				try {
					const fileUrl = await resolveProviderFileUrl({
						userId: ctx.userId,
						provider,
						sourceId,
						item,
						supabase: ctx.supabase,
					});
					const verified = await use.verifyMediaLink(fileUrl, {
						expected: mediaType,
					});
					const imported = await use.importMediaLinkServerSide({
						internalUserId: ctx.userId,
						fileUrl: verified.url,
						filename: item.name,
					});
					// A copy (a provider file into HighLevel) names the provider file's
					// file. Never throws.
					await noteHostedCopy(ctx.supabase, imported, {
						userId: ctx.userId,
						original: { provider, fileId: item.id },
					});
					const { data, error } = await ctx.supabase
						.from("library_items")
						.insert({
							library_id: projectId,
							user_id: ctx.userId,
							source: imported.mediaId ? "ghl" : "url",
							// The PROVIDER's file id, so a re-run recognizes this file.
							source_id: item.id,
							name: item.name,
							media_type: mediaType,
							mime_type: verified.contentType ?? item.contentType ?? null,
							file_size: item.size ?? verified.sizeBytes ?? null,
							url: imported.url,
							folder_id: targetFolderId || null,
							source_meta: {
								provider,
								providerSourceId: sourceId ?? null,
								providerFileId: item.id,
								hosted: imported.hosted,
								...(imported.mediaId
									? { hostedMediaId: imported.mediaId }
									: {}),
							},
						})
						.select(LIBRARY_ITEM_COLUMNS)
						.single();
					if (error) throw new Error(error.message);
					added.push(...(await withFileRefs(ctx, [data])));
					selected.push({
						fileId: item.id,
						name: item.name,
						url: imported.url,
					});
				} catch (e) {
					failed.push({
						name: item.name,
						reason: e instanceof Error ? e.message : String(e),
					});
				}
			}
			const notStarted = pending.slice(started);
			for (const { item } of notStarted) {
				skipped.push({ name: item.name, reason: FOLDER_ADD_NOT_STARTED });
			}

			if (pipelineId && selected.length > 0) {
				await selectFilesForPipeline(ctx, pipelineId, {
					provider,
					sourceId: sourceId ?? providerSourceKey(provider),
					files: selected,
				});
			}

			// The files a call again goes on to: those the budget left, else
			// those past maxFiles. Past the walk's own limit it would not reach.
			const left =
				notStarted.length > 0
					? { files: `${notStarted.length} file(s) this call ran out of time for`, why: `${notStarted.length} not started before this call ran out of time` }
					: pastCap
						? { files: "files past this call's maxFiles", why: "more are left past this call's maxFiles" }
						: null;
			return {
				dryRun: false,
				provider,
				fileCount: added.length,
				totalBytes,
				foldersScanned: walk.foldersVisited,
				...walked,
				files: manifest,
				added,
				skipped,
				failed,
				notStarted: notStarted.length,
				...(left
					? {
							nextStep: {
								workflow: "clip-pipeline",
								step: 2,
								label: `Call source_add_folder again with these arguments: it adds the ${left.files}${failed.length > 0 ? ` and tries the ${failed.length} that failed again` : ""}, and skips the files already added`,
								tool: "source_add_folder",
								args: again,
								// The user said yes to these files already, so a call that
								// added files and failed none goes on unasked: each such call
								// leaves fewer files. Otherwise the call again starts with
								// the same files (the failed ones first) and could repeat
								// itself with nothing added, so the user is asked.
								...(added.length === 0 || failed.length > 0
									? {
											askUser: `${added.length} file(s) were added${failed.length > 0 ? `, ${failed.length} failed` : ""} and ${left.why}. Calling again skips what already landed and tries the rest — say the word and I'll go on.`,
										}
									: {}),
							},
						}
					: failed.length > 0
						? {
								nextStep: {
									workflow: "clip-pipeline",
									step: 2,
									label: "Tell the user which files did not make it",
									tool: "source_add_folder",
									args: again,
									askUser: `${added.length} file(s) were added and ${failed.length} failed. Re-running skips what already landed — say the word and I'll retry the rest.`,
								},
							}
						: {}),
			};
		},
	},
	{
		name: "folder_create",
		description:
			"Create a folder in your library. Optionally nest it under parentFolderId. Names must be unique within the same parent.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
				parentFolderId: {
					type: "string",
					description:
						"Parent folder id to nest under (omit for the library root).",
				},
			},
			required: ["name"],
		},
		outputSchema: {
			type: "object",
			properties: {
				folder: {
					type: "object",
					properties: {
						id: { type: "string" },
						name: { type: "string" },
						parent_id: { type: ["string", "null"] },
					},
				},
			},
			required: ["folder"],
		},
		async handler(args, ctx) {
			const projectId = await accountLibraryId(ctx);
			const name = reqString(args, "name").trim();
			const parentFolderId = optString(args, "parentFolderId");
			if (!name) throw new McpToolError("name is required", 400);

			const { data, error } = await ctx.supabase
				.from("library_folders")
				.insert({
					library_id: projectId,
					parent_id: parentFolderId || null,
					name,
					created_by: ctx.userId,
				})
				.select("id, name, parent_id")
				.single();
			if (error) {
				if (error.code === "23505") {
					throw new McpToolError(
						"A folder with that name already exists here",
						409,
					);
				}
				throw new McpToolError(error.message, 500);
			}
			return { folder: data };
		},
	},
	{
		name: "folder_delete",
		description:
			"Delete an EMPTY folder from your library. Fails if the folder still contains any files or subfolders (move or delete those first).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				folderId: { type: "string" },
			},
			required: ["folderId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				folderId: { type: "string" },
			},
			required: ["ok", "folderId"],
		},
		async handler(args, ctx) {
			const projectId = await accountLibraryId(ctx);
			const folderId = reqString(args, "folderId");

			const [{ count: subCount }, { count: itemCount }] = await Promise.all([
				ctx.supabase
					.from("library_folders")
					.select("id", { count: "exact", head: true })
					.eq("library_id", projectId)
					.eq("parent_id", folderId),
				ctx.supabase
					.from("library_items")
					.select("id", { count: "exact", head: true })
					.eq("library_id", projectId)
					.eq("folder_id", folderId),
			]);
			if ((subCount ?? 0) > 0 || (itemCount ?? 0) > 0) {
				throw new McpToolError(
					`Folder is not empty (${itemCount ?? 0} file(s), ${subCount ?? 0} subfolder(s))`,
					409,
				);
			}

			const { error } = await ctx.supabase
				.from("library_folders")
				.delete()
				.eq("id", folderId)
				.eq("library_id", projectId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true, folderId };
		},
	},
	{
		name: "source_delete",
		description:
			"Remove a media item from your library. Deletes the reference row only — the underlying file/URL is left intact (templates may still use it).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				itemId: { type: "string" },
			},
			required: ["itemId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				itemId: { type: "string" },
			},
			required: ["ok", "itemId"],
		},
		async handler(args, ctx) {
			const projectId = await accountLibraryId(ctx);
			const itemId = reqString(args, "itemId");
			const { error } = await ctx.supabase
				.from("library_items")
				.delete()
				.eq("id", itemId)
				.eq("library_id", projectId);
			if (error) throw new McpToolError(error.message, 500);
			return { ok: true, itemId };
		},
	},
	{
		name: "source_move",
		description:
			"Move a file into another folder. Two targets: a live provider (provider + fileId + name, sourceId for HighLevel, folderId for the destination — omit folderId for that source's root; My Files root is your own folder) or a library row (itemId, folderId or null for the library root). name must be the file's current name. HighLevel and My Files copy the file and delete the original, so fileId in the result is its new id; transcripts, selections, and templates follow it. A chunked upload moves every hidden part. A library row must be in your own library; a provider file needs access to that connected provider.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: {
					type: "string",
					enum: [...LIVE_PROVIDERS],
					description: "Omit when moving a library row.",
				},
				sourceId: {
					type: "string",
					description:
						"HighLevel location id. Omit for SharedStorage.",
				},
				fileId: {
					type: "string",
					description:
						"Provider file id (the visible file; hidden parts move with it).",
				},
				name: {
					type: "string",
					description:
						"The file's current name. Required for HighLevel and My Files so the move does not rename it.",
				},
				folderId: {
					type: ["string", "null"],
					description:
						"Destination folder. Omit or null for the provider root, or the library root when moving a library row.",
				},
				currentFolderId: {
					type: "string",
					description:
						"Folder the file is in now. Helps My Files confirm the file is yours before moving it.",
				},
				itemId: {
					type: "string",
					description:
						"library_items id, when moving inside your library.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				fileId: { type: "string" },
				itemId: { type: "string" },
				folderId: { type: ["string", "null"] },
				movedIds: { type: "array", items: { type: "string" } },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const itemId = optString(args, "itemId");
			const providerRaw = optString(args, "provider");
			const projectId =
				itemId && !providerRaw ? await accountLibraryId(ctx) : undefined;
			if (projectId && itemId && !providerRaw) {
				const folderId = optString(args, "folderId") ?? null;
				if (folderId) {
					const { data: folder } = await ctx.supabase
						.from("library_folders")
						.select("id")
						.eq("id", folderId)
						.eq("library_id", projectId)
						.maybeSingle();
					if (!folder) {
						throw new McpToolError("Folder is not in your library", 400);
					}
				}
				const { data, error } = await ctx.supabase
					.from("library_items")
					.update({
						folder_id: folderId,
						updated_at: new Date().toISOString(),
					})
					.eq("id", itemId)
					.eq("library_id", projectId)
					.select("id, folder_id")
					.maybeSingle();
				if (error) throw new McpToolError(error.message, 500);
				if (!data) throw new McpToolError("Media not found", 404);
				return {
					ok: true,
					itemId: data.id as string,
					folderId: (data.folder_id as string | null) ?? null,
					movedIds: [data.id as string],
				};
			}

			if (!providerRaw || !isLiveProvider(providerRaw)) {
				throw new McpToolError(
					`provider must be one of ${LIVE_PROVIDERS.join(", ")}, or pass itemId for a library item`,
					400,
				);
			}
			const fileId = reqString(args, "fileId");
			const name = optString(args, "name") ?? "";
			if (
				(providerRaw === "HighLevel" || providerRaw === "SharedStorage") &&
				!name.trim()
			) {
				throw new McpToolError(
					"name is required so the move does not rename the file",
					400,
				);
			}
			const { data: transcript } = await ctx.supabase
				.from("external_media_transcripts")
				.select("parts_json")
				.eq("provider", providerRaw)
				.eq("provider_file_id", fileId)
				.maybeSingle();
			const manifest = parseManifest(transcript?.parts_json);
			const ids = fileIdsToMove(fileId, manifest);
			const folderId = optString(args, "folderId") ?? null;
			// HighLevel copies and deletes, carrying every part in one call.
			if (providerRaw === "HighLevel" || providerRaw === "SharedStorage") {
				try {
					const moved = await moveProviderFile({
						userId: ctx.userId,
						provider: providerRaw,
						sourceId: optString(args, "sourceId"),
						fileId,
						fileName: name,
						folderId,
						currentFolderId: optString(args, "currentFolderId"),
						supabase: ctx.supabase,
					});
					return {
						ok: true,
						fileId: moved.fileId,
						folderId: moved.folderId,
						movedIds: moved.movedIds,
					};
				} catch (err) {
					if (err instanceof ProviderListError) {
						throw new McpToolError(err.message, err.status);
					}
					throw new McpToolError(
						err instanceof Error ? err.message : "Could not move that file",
						502,
					);
				}
			}
			const failed: Array<{ fileId: string; error: string }> = [];
			let destination: string | null = folderId;
			for (const id of ids) {
				try {
					const moved = await moveProviderFile({
						userId: ctx.userId,
						provider: providerRaw,
						sourceId: optString(args, "sourceId"),
						fileId: id,
						fileName: movedFileName(name || fileId, id, manifest),
						folderId,
						currentFolderId: optString(args, "currentFolderId"),
						supabase: ctx.supabase,
					});
					destination = moved.folderId;
				} catch (err) {
					const message =
						err instanceof ProviderListError
							? err.message
							: err instanceof Error
								? err.message
								: "Could not move that file";
					const status = err instanceof ProviderListError ? err.status : 500;
					failed.push({ fileId: id, error: message });
					if (ids.length === 1) throw new McpToolError(message, status);
				}
			}
			const error = partMoveError(ids, failed);
			if (error) throw new McpToolError(error, 502);
			return { ok: true, fileId, folderId: destination, movedIds: ids };
		},
	},
	{
		name: "source_upload_url",
		description:
			"Get an address to upload your OWN local video/audio/image file, or a document (PDF, Excel, CSV, Word, PowerPoint, RTF, markdown, text), into My Files (HighLevel, or the folder you chose for uploads in Settings). Three steps:\n1) Call this with filename + contentType + sizeBytes. It returns { uploadUrl, uploadMethod, uploadHeaders } and nextStep.\n2) Send the raw file bytes to uploadUrl with that method and those headers (with uploadForm: a multipart POST, its fields first, then the file as 'file'). No auth header needed.\n3) Call source_add_from_url with what nextStep names: receipt (from the upload's JSON answer) or uploadRef, plus name and mediaType (\"document\" for a document, which is then registered, and selected on pipelineId when given). Transcribe it when you need the words. If the upload cannot connect (a sandbox that blocks outbound hosts), follow ifBlocked: it names the host for the user to allow, or use account_upload_link, which also takes files too large for one request (over 450 MB).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				filename: {
					type: "string",
					description: "Original file name (its extension tells the type).",
				},
				contentType: {
					type: "string",
					description:
						"MIME type, e.g. 'video/mp4', 'audio/mpeg', 'image/png'.",
				},
				sizeBytes: {
					type: "number",
					description: "File size in bytes (the storage check; the upload must match it).",
				},
			},
			required: ["filename", "contentType"],
		},
		outputSchema: {
			type: "object",
			properties: {
				uploadUrl: { type: "string" },
				uploadMethod: { type: "string", description: "PUT or POST." },
				uploadHeaders: { type: "object", additionalProperties: { type: "string" } },
				uploadForm: { type: "object", additionalProperties: true, description: "POST only: multipart fields to send before the file." },
				uploadRef: { type: "string", description: "A folder of your own: pass to source_add_from_url after the upload." },
				fileUrl: { type: "string" },
				filePath: { type: "string" },
				bucket: { type: "string", description: "Where it goes: highlevel or own." },
				projectId: { type: "string" },
				contentType: { type: "string" },
				uploadHost: { type: "string" },
				ifBlocked: { type: "string" },
				notice: { type: "string" },
				nextStep: { type: "string" },
			},
			required: ["uploadUrl", "fileUrl", "filePath", "bucket", "projectId"],
		},
		async handler(args, ctx) {
			const filename = reqString(args, "filename");
			const contentType = reqString(args, "contentType");
			const sizeBytes = optNumber(args, "sizeBytes") ?? 0;
			const projectId = await accountLibraryId(ctx);
			const ownerId = ctx.userId;

			// My Files, in the account's order (lib/storage/account): HighLevel
			// through our relay, else a folder of the person's own. Never this
			// install's Supabase.
			let offered: Awaited<ReturnType<typeof offerAccountUpload>>;
			try {
				// useOwn: false, as the editor's My Files route: the file goes to the
				// account's My Files folder (counted, so a full account gets a folder of
				// its own), never to a HighLevel location the account linked.
				offered = await offerAccountUpload(
					{ userId: ownerId, pathPrefix: `${ownerId}/my-files`, area: "my-files", role: "input", useOwn: false, where: "mcp/source_upload_url" },
					{ name: filename, contentType, sizeBytes },
					{ checkType: true },
				);
			} catch (e) {
				if (e instanceof StorageQuotaError || e instanceof StorageFullError) throw new McpToolError(e.message, 413);
				if (e instanceof MyFilesError) throw new McpToolError(e.message, e.status);
				throw new McpToolError(e instanceof Error ? e.message : "Could not get an upload address", 502);
			}
			const { offer } = offered;
			const notice = offer.fallback_message ? { notice: offer.fallback_message } : {};
			if (offer.target === "ghl" && typeof offer.upload_url === "string") {
				// Our relay (integrations/highlevel/upload-relay.ts): the bytes as the body, named in the address.
				const query = new URLSearchParams({ name: filename, filename, ...(sizeBytes > 0 ? { size: String(sizeBytes) } : {}) });
				const uploadUrl = `${requireAppOrigin({}, "Upload addresses")}${offer.upload_url}&${query}`;
				const uploadHost = uploadHostOf(uploadUrl);
				return {
					uploadUrl,
					uploadMethod: "POST",
					uploadHeaders: { "Content-Type": contentType },
					fileUrl: "",
					filePath: "",
					bucket: "highlevel",
					projectId,
					contentType,
					uploadHost,
					ifBlocked: uploadBlockedAdvice(uploadHost),
					...notice,
					nextStep:
						"POST the raw bytes to uploadUrl with uploadHeaders (Content-Length set, as any HTTP client does). Its JSON answer has url, fileId and receipt: call source_add_from_url with receipt (and name/mediaType), not a url. The address is good for an hour.",
				};
			}
			if (offer.target !== "put") throw new McpToolError(`Unexpected upload address (${offer.target}).`, 502);
			// A Xet upload is sent by this app's own pages (lib/storage/direct-upload.ts): an HTTP client cannot.
			// It sends the bytes to this site with the offer's ticket, and this site uploads them, up to the size the offer names.
			if (isXetUpload(offer)) {
				const relay = xetRelayOf(offer);
				const mb = relay ? Math.floor(relay.maxBytes / 1024 / 1024) : 0;
				if (!relay || sizeBytes > relay.maxBytes) {
					throw new McpToolError(
						`This file would go to your own storage, which takes ${relay ? `a file over ${mb} MB` : "uploads"} only from this app's own pages. Upload the file in My Files, or connect that storage with S3 keys in Settings.`,
						relay ? 413 : 409,
					);
				}
				const uploadUrl = `${requireAppOrigin({}, "Upload addresses")}${relay.path}`;
				const uploadHost = uploadHostOf(uploadUrl);
				return {
					uploadUrl,
					uploadMethod: "POST",
					uploadHeaders: { Authorization: relay.authorization, "Content-Type": contentType },
					uploadRef: offer.upload_ref,
					fileUrl: "",
					filePath: "",
					bucket: "own",
					projectId,
					contentType,
					uploadHost,
					ifBlocked: uploadBlockedAdvice(uploadHost),
					...notice,
					nextStep: `This goes to a folder of your own. POST the raw bytes (at most ${mb} MB) to uploadUrl with uploadHeaders, then call source_add_from_url with uploadRef (and name/mediaType), not a url. The address is good for an hour.`,
				};
			}
			const uploadHost = uploadHostOf(offer.upload_url);
			return {
				uploadUrl: offer.upload_url,
				uploadMethod: offer.upload_method,
				uploadHeaders: offer.upload_headers,
				...(offer.upload_form ? { uploadForm: offer.upload_form } : {}),
				uploadRef: offer.upload_ref,
				fileUrl: "",
				filePath: "",
				bucket: "own",
				projectId,
				contentType,
				uploadHost,
				ifBlocked: uploadBlockedAdvice(uploadHost),
				...notice,
				nextStep:
					"This address is in a folder of your own. Send the file with uploadMethod and uploadHeaders (with uploadForm: a multipart POST, its fields first, then the file as 'file'), then call source_add_from_url with uploadRef (and name/mediaType), not a url.",
			};
		},
	},
	{
		name: "source_select_for_pipeline",
		description:
			"Select a file as a source for a pipeline (adds it to the pipeline's selectedFiles). This starts no vision index; source_index_vision does. Provider is typically 'HighLevel', 'SharedStorage', or 'url'; source_add_from_url and folder_browse name each file's provider, sourceId and fileId.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				provider: { type: "string" },
				sourceId: { type: "string", description: "The source/location id" },
				fileId: { type: "string" },
				name: { type: "string" },
				url: { type: "string" },
				contentType: { type: "string" },
			},
			required: ["pipelineId", "provider", "sourceId", "fileId", "name"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				selectedKey: { type: "string" },
				selectedCount: { type: "number" },
				vision: { type: "object", additionalProperties: true },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["ok", "selectedKey", "selectedCount"],
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const provider = reqString(args, "provider");
			const sourceId = reqString(args, "sourceId");
			const fileId = reqString(args, "fileId");
			const name = reqString(args, "name");
			await assertPipelineEditor(ctx, pipelineId);
			// The files on a pipeline link everybody on it, so the id must be a file of theirs (lib/pipeline/selection-names.ts).
			if ((await fileStanding(ctx.supabase, ctx.userId, [fileId])).get(fileId) === "others") {
				throw new McpToolError("File not found", 404);
			}

			const { data: existing } = await ctx.supabase
				.from("pipeline_configs")
				.select("generation_settings, user_id")
				.eq("id", pipelineId)
				.single();
			const gen =
				(existing?.generation_settings as Record<string, unknown>) ?? {};
			const url = optString(args, "url");
			const n = normalizeSelectedFileSource(provider, sourceId, url);
			const key = selectedFileCompositeKey(n.sourceId, fileId);
			const files: Record<string, unknown> = {
				...((gen.selectedFiles as Record<string, unknown>) ?? {}),
				[key]: {
					fileId,
					sourceId: n.sourceId,
					provider: n.provider,
					name,
					url,
					contentType: optString(args, "contentType"),
				},
			};
			const selectedFiles = withWhoAdded(files, gen.selectedFiles, adderOn(ctx, existing?.user_id));

			const next = { ...gen, selectedFiles };
			const { error } = await ctx.supabase
				.from("pipeline_configs")
				.update({
					generation_settings: next,
					updated_at: new Date().toISOString(),
				})
				.eq("id", pipelineId);
			if (error) throw new McpToolError(error.message, 500);
			return {
				ok: true,
				selectedKey: key,
				selectedCount: Object.keys(selectedFiles).length,
			};
		},
	},
	{
		name: "source_create_document",
		description:
			"Create a markdown document in this MCP account's My Files (HighLevel) and optionally select it on a pipeline (pipelineId) so it appears in that pipeline's Sources. Use this for chapter-length text, briefs, or any planner-readable document you write yourself; for an existing file at a URL use source_add_from_url { mediaType: \"document\" }. Pass createFolderName to mint (or reuse) a folder under My Files, or parentFolderId to put the file in an existing folder. Read it back with source_get_document; rewrite it with source_update_document. Pipelines read .md / .txt as source text, and PDFs, spreadsheets, Word, PowerPoint and RTF too: add one of those with source_add_from_url { mediaType: \"document\" }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				title: {
					type: "string",
					description: "Human title and default filename slug.",
				},
				markdown: {
					type: "string",
					description:
						"UTF-8 chapter body (markdown). Stored as .md; falls back to .txt if the host rejects markdown.",
				},
				filename: {
					type: "string",
					description:
						"Optional filename. Defaults to a slug of title plus .md.",
				},
				parentFolderId: {
					type: "string",
					description: "Existing HighLevel My Files folder id to upload into.",
				},
				createFolderName: {
					type: "string",
					description:
						"Find or create this named folder under the user's My Files root, then upload into it.",
				},
				pipelineId: {
					type: "string",
					description:
						"If set, also select the file on this pipeline (editor access). Omit to only store the file in My Files.",
				},
			},
			required: ["title", "markdown"],
		},
		outputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string" },
				url: { type: "string" },
				provider: { type: "string" },
				sourceId: { type: "string" },
				name: { type: "string" },
				contentType: { type: "string" },
				selectedKey: { type: ["string", "null"] },
				parentFolderId: { type: ["string", "null"] },
				hosted: { type: "boolean" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["fileId", "url", "provider", "sourceId", "name"],
		},
		async handler(args, ctx) {
			const title = reqString(args, "title");
			const markdown = reqString(args, "markdown");
			const pipelineId = optString(args, "pipelineId");
			if (pipelineId) await assertPipelineEditor(ctx, pipelineId);

			try {
				const created = await createDocumentSource({
					userId: ctx.userId,
					title,
					markdown,
					filename: optString(args, "filename"),
					parentFolderId: optString(args, "parentFolderId"),
					createFolderName: optString(args, "createFolderName"),
					pipelineId,
					upload: uploadToSharedMyFiles,
					ensureFolder: ensureMyFilesNamedFolder,
					addToPipelineKit: pipelineId
						? async (id, files) => {
								const current = await pipelineSelection(ctx, id, "editor");
								await savePipelineSelection(ctx, id, current, {
									...current.files,
									...files,
								});
							}
						: undefined,
				});
				return created;
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				if (message.includes("too long") || message.includes("required")) {
					throw new McpToolError(message, 400);
				}
				throw new McpToolError(message, 500);
			}
		},
	},
	{
		name: "source_list_documents",
		description:
			"List the documents in this MCP account's My Files: markdown and text, PDF, spreadsheets (Excel, CSV/TSV), Word, PowerPoint and RTF. Pass pipelineId to also include the documents selected on that pipeline. Returns fileId, url, name, contentType, format (text, pdf, xlsx, xls, csv, tsv, docx, doc, pptx, ppt, rtf) and editable — use source_get_document to read any of them as text; source_update_document rewrites only editable (.md / .txt) ones. Not for video/audio/image.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: {
					type: "string",
					description:
						"If set, include the documents selected on this pipeline.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				documents: {
					type: "array",
					items: { type: "object", additionalProperties: true },
				},
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["documents"],
		},
		async handler(args, ctx) {
			const pipelineId = optString(args, "pipelineId");
			const documents = (await collectOwnedDocumentRefs(ctx, pipelineId)).map(describeDocumentRef);
			return {
				documents,
				nextStep:
					documents[0] != null
						? {
								workflow: "clip-pipeline",
								step: 1,
								label: "Read a document body",
								tool: "source_get_document",
								args: {
									fileId: documents[0].fileId,
									pipelineId: pipelineId ?? undefined,
								},
							}
						: {
								workflow: "clip-pipeline",
								step: 1,
								label: "Create a document",
								tool: "source_create_document",
								args: pipelineId ? { pipelineId } : {},
							},
			};
		},
	},
	{
		name: "source_get_document",
		description:
			"Read a document from My Files as text: a .txt / .md body as stored; a PDF's text layer; a spreadsheet as rows of \" | \"-joined cells, as Excel shows them, one \"## Sheet\" per sheet; Word and RTF as paragraphs; PowerPoint as \"## Slide N\" sections. Pass fileId, url, or name (name is matched against My Files and, when pipelineId is set, that pipeline's selected documents). Returns the same metadata as source_list_documents plus text. Use source_update_document to rewrite an editable (.md / .txt) one; for the others, save an edited copy with source_create_document.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string" },
				url: { type: "string" },
				name: {
					type: "string",
					description: "Exact or partial filename / title match.",
				},
				pipelineId: {
					type: "string",
					description: "Also search this pipeline's selected documents.",
				},
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string" },
				url: { type: "string" },
				name: { type: "string" },
				contentType: { type: ["string", "null"] },
				provider: { type: "string" },
				sourceId: { type: "string" },
				parentFolderId: { type: ["string", "null"] },
				text: { type: "string" },
				charCount: { type: "number" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["fileId", "url", "name", "text"],
		},
		async handler(args, ctx) {
			const fileId = optString(args, "fileId");
			const url = optString(args, "url");
			const name = optString(args, "name");
			const pipelineId = optString(args, "pipelineId");
			if (!fileId && !url && !name) {
				throw new McpToolError("Pass fileId, url, or name.", 400);
			}
			const refs = await collectOwnedDocumentRefs(ctx, pipelineId);
			const ref = findDocumentRef(refs, { fileId, url, name });
			if (!ref) {
				throw new McpToolError(
					"Document not found in My Files (or on that pipeline).",
					404,
				);
			}
			try {
				const text = await fetchDocumentText(ref.url, ref);
				const described = describeDocumentRef(ref);
				return {
					...described,
					text,
					charCount: text.length,
					nextStep: described.editable
						? {
								workflow: "clip-pipeline",
								step: 1,
								label: "Rewrite this document",
								tool: "source_update_document",
								args: {
									fileId: ref.fileId,
									pipelineId: pipelineId ?? undefined,
								},
							}
						: {
								workflow: "clip-pipeline",
								step: 1,
								label: "Save an edited copy as markdown (this file is read-only here)",
								tool: "source_create_document",
								args: pipelineId ? { pipelineId } : {},
							},
				};
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				throw new McpToolError(message, 502);
			}
		},
	},
	{
		name: "source_update_document",
		description:
			"Rewrite a .txt / .md document you can already see (My Files or a pipeline's selected documents; not a PDF, spreadsheet, Word, PowerPoint or RTF file: save an edited copy of those with source_create_document). HighLevel stores a new file; when pipelineId is set that pipeline's selection is swapped onto the new file so Sources shows the edited chapter. Pass the current fileId/url/name plus the full new markdown body. Prefer this over source_create_document when editing an existing chapter.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				markdown: {
					type: "string",
					description: "Full replacement body (UTF-8 markdown or plain text).",
				},
				fileId: { type: "string" },
				url: { type: "string" },
				name: { type: "string" },
				title: {
					type: "string",
					description:
						"Display title for the new file. Defaults to the current name.",
				},
				filename: {
					type: "string",
					description:
						"Override the uploaded filename. Defaults to the current name.",
				},
				pipelineId: {
					type: "string",
					description:
						"Replace this pipeline's entry so it keeps using the edited file.",
				},
			},
			required: ["markdown"],
		},
		outputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string" },
				url: { type: "string" },
				provider: { type: "string" },
				sourceId: { type: "string" },
				name: { type: "string" },
				contentType: { type: "string" },
				replacedFileId: { type: ["string", "null"] },
				selectedKey: { type: ["string", "null"] },
				parentFolderId: { type: ["string", "null"] },
				hosted: { type: "boolean" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["fileId", "url", "provider", "sourceId", "name"],
		},
		async handler(args, ctx) {
			const markdown = reqString(args, "markdown");
			const fileId = optString(args, "fileId");
			const url = optString(args, "url");
			const name = optString(args, "name");
			const pipelineId = optString(args, "pipelineId");
			if (!fileId && !url && !name) {
				throw new McpToolError(
					"Pass fileId, url, or name of the document to update.",
					400,
				);
			}
			const refs = await collectOwnedDocumentRefs(ctx, pipelineId);
			const current = findDocumentRef(refs, { fileId, url, name });
			if (!current) {
				throw new McpToolError(
					"Document not found in My Files (or on that pipeline).",
					404,
				);
			}
			if (!describeDocumentRef(current).editable) {
				throw new McpToolError(
					`${current.name} is not a markdown or text file, so it cannot be rewritten in place. Save an edited copy with source_create_document (pass pipelineId to put it on the pipeline).`,
					400,
				);
			}
			if (pipelineId) await assertPipelineEditor(ctx, pipelineId);

			const title = optString(args, "title") || current.name;
			const filename = optString(args, "filename") || current.name;
			const oldKey = sharedDocumentSourceRef({
				fileId: current.fileId,
				url: current.url,
				name: current.name,
				contentType: current.contentType || "text/plain",
			}).key;

			try {
				const created = await createDocumentSource({
					userId: ctx.userId,
					title,
					markdown,
					filename,
					parentFolderId: current.parentFolderId ?? undefined,
					pipelineId,
					upload: uploadToSharedMyFiles,
					addToPipelineKit: pipelineId
						? async (id, files) => {
								const current = await pipelineSelection(ctx, id, "editor");
								await savePipelineSelection(
									ctx,
									id,
									current,
									replaceKitDocument(current.files, oldKey, files),
								);
							}
						: undefined,
				});
				// An update writes a new file. The old hosted copy would otherwise stay
				// listed next to it under the same name; kept while anything points at it.
				if (created.url !== current.url && current.url.includes("/my-files/")) {
					await deleteOwnedDocument(ctx, current).catch((err) => {
						console.warn("[source_update_document] old copy kept:", err);
					});
				}
				return {
					...created,
					replacedFileId: current.fileId,
					nextStep: {
						workflow: "clip-pipeline",
						step: 1,
						label: "Read the updated document",
						tool: "source_get_document",
						args: {
							fileId: created.fileId,
							pipelineId: pipelineId ?? undefined,
						},
					},
				};
			} catch (e) {
				const message = e instanceof Error ? e.message : String(e);
				if (message.includes("too long") || message.includes("required")) {
					throw new McpToolError(message, 400);
				}
				throw new McpToolError(message, 500);
			}
		},
	},
	{
		name: "source_delete_document",
		description:
			"Permanently delete a My Files document by fileId or url from source_list_documents. Refused with the count when a kit, template or post still uses the file. Returns { ok, fileId, name }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				fileId: { type: "string" },
				url: { type: "string" },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				fileId: { type: "string" },
				name: { type: "string" },
			},
			required: ["ok", "fileId"],
		},
		async handler(args, ctx) {
			const fileId = optString(args, "fileId");
			const url = optString(args, "url");
			// No name lookup: it matches partial names, which is wrong for a delete.
			if (!fileId && !url) throw new McpToolError("Pass fileId or url.", 400);
			const refs = await collectOwnedDocumentRefs(ctx);
			const ref = findDocumentRef(refs, { fileId, url });
			if (!ref) throw new McpToolError("Document not found in My Files.", 404);
			const out = await deleteOwnedDocument(ctx, ref);
			if (!out.deleted) {
				throw new McpToolError(
					`${ref.name} is still used in ${out.references} place(s), so it was not deleted.`,
					409,
				);
			}
			return { ok: true, fileId: ref.fileId, name: ref.name };
		},
	},
	{
		name: "media_search",
		description:
			"Search the caller's media by name, spoken words, captions, on-screen text, objects and entities; returns file results plus time-ranged `moments` (t0/t1, matchedOn[], snippet, stillUrl) fused across sources. `visual:true` adds a looks-like pass (embed job; poll mcp_job_status, then its result.moments). Read action-editor://skills/media-search. Returns { results, moments, visual?, truncated?, moreMatches? }",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				q: { type: "string", description: "What to find: words said, seen or written, or part of a file name." },
				sources: {
					type: "array",
					items: { type: "string", enum: [...MATCH_SOURCES] },
					description: "Matchers to run. Default: all but visual.",
				},
				fileIds: { type: "array", items: { type: "string" }, description: "Only these files." },
				pipelineId: { type: "string", description: "Only this pipeline's selected files." },
				fileMatch: {
					type: "string",
					enum: ["mostly", "contains"],
					description: "mostly: files where captions, on-screen text or tags match at least half the length, most covered first (result.coverage is the 0..1 share). contains: the other files.",
				},
				fromSec: { type: "number", description: "Only moments touching fromSec..toSec (source clock)." },
				toSec: { type: "number" },
				limit: { type: "number", default: 50, description: "Max results and max moments (cap 200)." },
				moments: { type: "boolean", default: true, description: "false: files only (names, whole-file transcript matches)." },
				visual: { type: "boolean", default: false },
				transcripts: { type: "boolean", description: "Deprecated: use sources. false leaves transcripts out." },
			},
			required: ["q"],
		},
		outputSchema: MEDIA_RESULTS_SCHEMA,
		async handler(args, ctx) {
			reqString(args, "q");
			const opts = mediaSearchOptionsFromArgs(args);
			const { coverageByFile: _perFile, ...out } = await mediaSearch(ctx.supabase, ctx.userId, opts);
			if (out.visual?.status !== "running") return out;
			return {
				...out,
				nextStep: {
					workflow: "media-search",
					step: 2,
					label: "Wait for the looks-like pass; its result.moments are the visual matches",
					tool: "mcp_job_status",
					args: { jobId: out.visual.jobId, waitMs: 30_000 },
					workflowDoc: MEDIA_SEARCH_DOC,
				},
			};
		},
	},
	{
		name: "media_find_similar",
		description:
			"Files and moments like this one: same people (face/appearance matches), same objects, same caption, and with visual:true the nearest CLIP windows. Returns { results, moments, visual? }",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				provider: { type: "string" },
				fileId: { type: "string" },
				sourceId: { type: "string" },
				tSec: { type: "number", description: "A moment of the file (seconds); the whole file when absent." },
				limit: { type: "number", default: 50, description: "Max results and max moments (cap 200)." },
				visual: { type: "boolean", default: false },
			},
			required: ["provider", "fileId"],
		},
		outputSchema: MEDIA_RESULTS_SCHEMA,
		async handler(args, ctx) {
			return findSimilar(ctx.supabase, ctx.userId, {
				provider: reqString(args, "provider").trim(),
				fileId: reqString(args, "fileId").trim(),
				sourceId: optString(args, "sourceId"),
				tSec: optNumber(args, "tSec") ?? null,
				limit: optNumber(args, "limit"),
				visual: optBool(args, "visual") === true,
			});
		},
	},
];
