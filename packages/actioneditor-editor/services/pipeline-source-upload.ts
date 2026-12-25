/**
 * pipeline-source-upload.ts — Upload files and create folders into a pipeline
 * content source (GHL location, or shared "My Files").
 *
 * Uploads go browser-direct to the provider using short-lived tokens so large
 * files bypass Vercel's request-body limit. Used by the in-editor pipeline
 * SOURCES drawer.
 */

import { apiAuthHeaders } from "@/lib/auth/api-headers";
import { sendDirectUpload, sendHighLevelUpload } from "@/lib/storage/direct-upload";
import { showUploadNotice } from "@/lib/storage/upload-notice";
import { currentWorkflowSave } from "@/lib/storage/workflow-save-context";
import { uploadForWorkflowSave } from "@/lib/storage/workflow-save-upload";
import type { DirectUploadForm } from "@/lib/storage/providers/writer";
import {
	partContainer,
	type SourcePart,
} from "@/lib/bulk-generate/source-parts";
import { registerPartsManifest, uploadFileChunked } from "@/lib/upload/chunked";
import { metasToManifestParts, splitUrlIntoParts } from "@/lib/media/split";

/** `Local` is "This computer": files kept in this browser, never uploaded (services/local-sources.ts). */
export type SourceProvider = "HighLevel" | "SharedStorage" | "Local";

/** The providers that hold folders and take uploads: everything but this computer. */
export type CloudSourceProvider = Exclude<SourceProvider, "Local">;

/** Sentinel source id for the shared "My Files" storage. */
export const SHARED_STORAGE_SOURCE_ID = "__shared_storage__";

export interface UploadedSourceFile {
	/** Provider file/media id (the LOGICAL id for chunked sources = part 1's id). */
	fileId: string;
	name: string;
	/** Permanent URL when the provider returns one (GHL / shared). */
	url?: string;
	contentType?: string;
	/** Present when the file was too large and split into overlapping parts. */
	parts?: SourcePart[];
	/** Global duration across all parts (seconds), for chunked sources. */
	totalDurationSec?: number;
	/**
	 * Set when My Files kept the file somewhere other than its usual store:
	 * the line to tell the person ("Your storage is full — saved to …
	 * instead."). Already shown as a notice in the editor.
	 */
	notice?: string;
}

/** Where a file for HighLevel is sent: this site's relay, with a signed ticket in the address (no token). */
interface GhlUploadTarget {
	storage?: undefined;
	upload_url: string;
	/** Present on the shared-storage target: the user's root folder id. */
	folder_id?: string;
	location_id?: string;
	fallback_message?: string;
}

function ghlMediaFromResponse(json: Record<string, unknown>): {
	mediaId: string;
	url: string;
} {
	const mediaId =
		(typeof json.fileId === "string" && json.fileId) ||
		(typeof json._id === "string" && json._id) ||
		(typeof json.id === "string" && json.id) ||
		"";
	const url =
		(typeof json.url === "string" && json.url) ||
		(typeof json.fileUrl === "string" && json.fileUrl) ||
		"";
	return { mediaId, url };
}

/**
 * Note a direct upload in the storage ledger.
 *
 * These bytes never touch a function, so no server-side code sees the HighLevel
 * file id that a later delete needs — the browser has to report it. Best-effort:
 * an upload that worked must not fail on bookkeeping.
 */
async function recordDirectUpload(
	target: GhlUploadTarget,
	file: File,
	uploaded: UploadedSourceFile,
): Promise<void> {
	if (!uploaded.url) return;
	try {
		await fetch("/api/editor/record-direct-upload", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
			body: JSON.stringify({
				url: uploaded.url,
				mediaId: uploaded.fileId,
				locationId: target.location_id ?? null,
				filename: file.name,
				contentType: file.type || null,
				sizeBytes: file.size,
				kind: "source",
			}),
		});
	} catch (err) {
		console.warn("[pipeline-source-upload] Ledger record failed:", err);
	}
}

/** The My Files target's answer while shared HighLevel is failing. */
interface MyFilesSupabaseTarget {
	storage: "supabase";
	upload_url: string;
	file_url: string;
	bucket: string;
	path: string;
	kind?: string;
	fallback_message?: string;
}

/** PUT a file to the My Files Supabase fallback and record it for the move-back. */
async function uploadToMyFilesFallback(
	target: MyFilesSupabaseTarget,
	file: File,
): Promise<UploadedSourceFile> {
	const contentType = file.type || "application/octet-stream";
	const put = await fetch(target.upload_url, {
		method: "PUT",
		headers: { "Content-Type": contentType },
		body: file,
	});
	if (!put.ok) {
		throw await responseError(put, "Upload failed");
	}
	try {
		await fetch("/api/editor/record-direct-upload", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
			body: JSON.stringify({
				url: target.file_url,
				bucket: target.bucket,
				path: target.path,
				kind: target.kind,
				filename: file.name,
				contentType,
				sizeBytes: file.size,
			}),
		});
	} catch (err) {
		console.warn("[pipeline-source-upload] Ledger record failed:", err);
	}
	return {
		fileId: target.path,
		name: file.name,
		url: target.file_url,
		contentType,
		...(target.fallback_message ? { notice: target.fallback_message } : {}),
	};
}

/** The My Files target's answer when the install keeps My Files in another account store (lib/storage/account). */
interface MyFilesStoreTarget {
	storage: "put";
	upload_url: string;
	upload_method: "PUT" | "POST";
	upload_headers: Record<string, string>;
	upload_form?: DirectUploadForm;
	file_url: string;
	store: string;
	upload_ref: string;
	fallback_message?: string;
}

/** PUT a file to another account store's address; the ledger route confirms it and names its URL. */
async function uploadToMyFilesStore(target: MyFilesStoreTarget, file: File): Promise<UploadedSourceFile> {
	const contentType = file.type || "application/octet-stream";
	const put = await sendDirectUpload(target, file, { name: file.name });
	if (!put.ok) throw await responseError(put, "Upload failed");
	const res = await fetch("/api/editor/record-direct-upload", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
		body: JSON.stringify({ upload_ref: target.upload_ref, filename: file.name, contentType, sizeBytes: file.size }),
	});
	const json = (await res.json().catch(() => ({}))) as { url?: string; file_id?: string; name?: string; error?: string };
	if (!res.ok) throw new Error(json.error || `Upload could not be confirmed (${res.status})`);
	// The id and name the My Files browser lists it by (S3: the object key; a store may rename a clash).
	return {
		fileId: json.file_id || target.upload_ref,
		name: json.name || file.name,
		url: json.url || target.file_url,
		contentType,
		...(target.fallback_message ? { notice: target.fallback_message } : {}),
	};
}

/**
 * The error to show for a failed response: the server's own sentence when it
 * answered JSON with `error` ("Storage is full: … Or choose a folder …"), not
 * the raw body; otherwise what failed, the status and the start of the body.
 */
export async function responseError(res: Response, what: string): Promise<Error> {
	const text = await res.text().catch(() => "");
	try {
		const json = JSON.parse(text) as { error?: unknown; message?: unknown };
		const said = typeof json.error === "string" ? json.error : typeof json.message === "string" ? json.message : "";
		if (said.trim()) return new Error(said.trim());
	} catch {
		// Not JSON: a store's own reply (XML, text, HTML).
	}
	const body = text.replace(/\s+/g, " ").trim().slice(0, 200);
	return new Error(`${what} (${res.status})${body ? `: ${body}` : res.statusText ? `: ${res.statusText}` : ""}`);
}

/** Upload to a GHL location through the relay a resolved upload target names. */
async function uploadToGhlTarget(
	target: GhlUploadTarget,
	file: File,
	parentId: string,
): Promise<UploadedSourceFile> {
	// The server streams the bytes on with the location's token, and checks
	// that a My Files folder named here is the caller's own.
	const res = await sendHighLevelUpload(target, file, {
		name: `${Date.now()}_${file.name}`,
		filename: file.name,
		parentId: parentId || null,
	});

	if (!res.ok) throw await responseError(res, "Upload failed");

	const json = (await res.json()) as Record<string, unknown>;
	const { mediaId, url } = ghlMediaFromResponse(json);
	if (!url && !mediaId)
		throw new Error("Upload succeeded but no file id/URL returned");
	const uploaded: UploadedSourceFile = {
		fileId: mediaId || `upload-${Date.now()}`,
		name: file.name,
		url: url || undefined,
		contentType: file.type || undefined,
	};
	void recordDirectUpload(target, file, uploaded);
	return uploaded;
}

/** Upload one file (a whole small source, or a single part) to a provider. */
async function uploadSingleFile(
	provider: SourceProvider,
	sourceId: string,
	parentFolderId: string,
	file: File,
	/** The stamp of the job this upload is for, handed down by its handler (a person's tab); else the page's (a machine's page). */
	jobSave?: unknown,
): Promise<UploadedSourceFile> {
	// A HighLevel workflow's job (a source its tab pulled from a link): the file goes
	// where the job's save stamp says, whichever provider was asked for, or the
	// upload fails (lib/storage/workflow-save.ts).
	const workflowSave = jobSave !== undefined ? jobSave : currentWorkflowSave();
	if (workflowSave !== undefined) {
		const saved = await uploadForWorkflowSave(workflowSave, { blob: file, filename: file.name, contentType: file.type || undefined, kind: "source" });
		return { fileId: saved.fileId ?? saved.url, name: file.name, url: saved.url, contentType: file.type || undefined };
	}
	if (provider === "SharedStorage") {
		const res = await fetch("/api/editor/shared-ghl-upload-target", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
			body: sharedTargetBody(file, parentFolderId),
		});
		if (!res.ok) throw await responseError(res, "Failed to get upload target");
		const target = (await res.json()) as GhlUploadTarget | MyFilesSupabaseTarget | MyFilesStoreTarget;
		if (target.storage === "supabase") {
			// The site's own storage holds My Files on this install (no shared
			// HighLevel location): an ordinary upload, not a stand-in.
			return uploadToMyFilesFallback(target, file);
		}
		if (target.storage === "put") return uploadToMyFilesStore(target, file);
		try {
			const uploaded = await uploadToGhlTarget(target, file, parentFolderId || target.folder_id || "");
			return target.fallback_message ? { ...uploaded, notice: target.fallback_message } : uploaded;
		} catch (err) {
			// HighLevel, or the relay to it, did not take the file (a host that
			// accepts no body this large is one reason). Try next, as
			// lib/storage/app-upload.ts does: a folder the person chose in their
			// own storage, or the site's own storage only where it holds My Files.
			// Nothing offered: the first failure is the one to show.
			const again = await fetch("/api/editor/shared-ghl-upload-target", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
				body: JSON.stringify({ ...JSON.parse(sharedTargetBody(file, parentFolderId)), fallback: true }),
			}).catch(() => null);
			const fallback = again?.ok
				? ((await again.json().catch(() => null)) as MyFilesSupabaseTarget | MyFilesStoreTarget | { storage?: string } | null)
				: null;
			// A folder the person chose in their own storage, where the site's own does not stand in.
			if (fallback?.storage === "put") {
				console.warn("[pipeline-source-upload] My Files upload failed; saving to the person's own storage:", err);
				return uploadToMyFilesStore(fallback as MyFilesStoreTarget, file);
			}
			if (fallback?.storage !== "supabase") throw err;
			console.warn("[pipeline-source-upload] My Files upload failed; saving to the site's own My Files:", err);
			return uploadToMyFilesFallback(fallback as MyFilesSupabaseTarget, file);
		}
	}

	// HighLevel location
	const res = await fetch("/api/ghl/media/upload-target", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
		body: JSON.stringify({ location_id: sourceId }),
	});
	if (!res.ok) throw await responseError(res, "Failed to get upload target");
	const target = (await res.json()) as GhlUploadTarget;
	return uploadToGhlTarget(target, file, parentFolderId);
}

/**
 * Re-chunk an EXISTING large single-file source (already uploaded as one URL)
 * into overlapping parts — entirely browser-side. The source is streamed to
 * OPFS (disk), split by stream copy, each part uploaded, and the manifest is
 * registered under the ORIGINAL (logical) file id so existing transcripts,
 * clip ideas and liked clips keyed to that id keep working — generation just
 * starts resolving footage from the parts instead of the giant single file.
 */
export async function rechunkExistingSource(opts: {
	/** Provider the manifest is keyed under (e.g. the clip's provider). */
	manifestProvider: string;
	/** The existing (logical) file id to register the manifest under. */
	logicalFileId: string;
	/** Where to upload the parts (a writable provider — can differ from manifestProvider). */
	uploadProvider: SourceProvider;
	uploadSourceId: string;
	parentFolderId?: string;
	/** Playable URL of the existing single file. */
	url: string;
	filename: string;
	/** Size of the source when the caller knows it, for the disk preflight. */
	sourceBytes?: number;
	onProgress?: (msg: string) => void;
}): Promise<{
	logicalFileId: string;
	parts: SourcePart[];
	totalDurationSec: number;
}> {
	const {
		manifestProvider,
		logicalFileId,
		uploadProvider,
		uploadSourceId,
		url,
		filename,
		onProgress,
	} = opts;
	const parentFolderId = opts.parentFolderId ?? "";
	const dot = filename.lastIndexOf(".");
	const base = dot > 0 ? filename.slice(0, dot) : filename;
	const ext = dot > 0 ? filename.slice(dot) : ".mp4";

	const container = partContainer({
		name: filename,
		size: opts.sourceBytes ?? 1,
	});
	const { parts: metas, totalDurationSec } = await splitUrlIntoParts(
		url,
		filename,
		{
			onProgress,
			sourceBytes: opts.sourceBytes,
			outputExt: container.ext,
			outputContentType: container.contentType,
			onPart: async (blob, meta, idx, total) => {
				// Every part is suffixed here, part 1 included: a re-chunk leaves the
				// original single file in place as the logical source, so no part inherits
				// its name the way a fresh chunked upload's first part does.
				const partName = `${base}.part${idx + 1}of${total}${ext}`;
				const partFile = new File([blob], partName, {
					type: container.contentType,
				});
				onProgress?.(`Uploading part ${idx + 1}/${total}…`);
				const up = await uploadSingleFile(
					uploadProvider,
					uploadSourceId,
					parentFolderId,
					partFile,
				);
				return { fileId: up.fileId, url: up.url };
			},
		},
	);

	const manifestParts = metasToManifestParts(metas);
	if (manifestParts.length === 0) throw new Error("Re-chunk produced no parts");
	if (manifestParts.some((p) => !p.url)) {
		throw new Error(
			"Some parts uploaded without a playable URL — pick a provider that returns URLs (SharedStorage/HighLevel).",
		);
	}
	onProgress?.("Registering source manifest…");
	await registerPartsManifest(manifestProvider, {
		logicalFileId,
		filename,
		parts: manifestParts,
		totalDurationSec,
	});
	return { logicalFileId, parts: manifestParts, totalDurationSec };
}

/**
 * Upload a file into a content source, at the given folder.
 *
 * @param parentFolderId "" targets the source root.
 */
export async function uploadToSource(opts: {
	provider: SourceProvider;
	sourceId: string;
	parentFolderId: string;
	file: File;
	/** Progress for large-file splitting/upload (multi-part path only). */
	onProgress?: (msg: string) => void;
	/**
	 * The save stamp of the HighLevel workflow job this upload is made for (the job's
	 * `__workflowSave` argument, as it came): the file goes where it says or the upload
	 * fails (lib/storage/workflow-save.ts). Only this upload carries it.
	 */
	workflowSave?: unknown;
}): Promise<UploadedSourceFile> {
	const { file, onProgress } = opts;
	const { provider, sourceId, parentFolderId } = opts;
	if (provider === "Local") {
		throw new Error("Files on this computer are added, not uploaded (see local-sources.ts)");
	}
	// Large media exceeds HighLevel's 500 MB cap and cannot be decoded reliably in
	// one piece either, so the shared uploader splits it into overlapping parts and
	// registers the manifest that makes them read as one source.
	// The line a part's upload brought back, when My Files kept it somewhere other than its usual store.
	let notice: string | undefined;
	const uploaded = await uploadFileChunked({
		file,
		onProgress,
		upload: async (part) => {
			const one = await uploadSingleFile(provider, sourceId, parentFolderId, part, opts.workflowSave);
			notice ??= one.notice;
			return one;
		},
		registerManifest: (manifest) => registerPartsManifest(provider, manifest),
	});
	showUploadNotice(notice);
	return { ...uploaded, ...(notice ? { notice } : {}) };
}

/**
 * What the My Files target is asked about a file. The route judges the type by
 * the name: with no name it judged "file", a type HighLevel does not take, and
 * under STORAGE_USAGE_ENFORCE=1 sent every upload elsewhere
 * (2026-10-27 to 2026-11-19; found on recording.mp4).
 */
export function sharedTargetBody(file: { name: string; type: string; size: number }, parentId?: string): string {
	return JSON.stringify({
		filename: file.name,
		contentType: file.type || null,
		sizeBytes: file.size,
		// For a store that places by folder up front (Supabase holding My Files);
		// HighLevel's folder is set on the upload itself.
		...(parentId ? { parent_id: parentId } : {}),
	});
}

/**
 * Create a folder inside a content source, at the given parent folder.
 *
 * @param parentFolderId "" targets the source root.
 */
export async function createFolderInSource(opts: {
	provider: SourceProvider;
	sourceId: string;
	parentFolderId: string;
	name: string;
}): Promise<{ folderId: string }> {
	const { sourceId, parentFolderId, name } = opts;
	const trimmed = name.trim();
	if (!trimmed) throw new Error("Folder name is required");

	// HighLevel location or shared storage — server resolves the token.
	const res = await fetch("/api/ghl/media/create-folder", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
		body: JSON.stringify({
			location_id: sourceId,
			parent_id: parentFolderId || undefined,
			name: trimmed,
		}),
	});
	if (!res.ok) throw await responseError(res, "Folder create failed");
	const data = await res.json();
	return { folderId: String(data.folder_id) };
}

/**
 * Delete a file or (empty) folder from a content source.
 *
 * GHL refuses to delete a non-empty folder, so callers should
 * expect a rejection when a folder still has contents.
 */
export async function deleteFromSource(opts: {
	provider: SourceProvider;
	sourceId: string;
	mediaId: string;
	isFolder: boolean;
}): Promise<void> {
	const { sourceId, mediaId, isFolder } = opts;
	if (!mediaId) throw new Error("Nothing to delete");

	// HighLevel location or shared storage — server resolves the token.
	const res = await fetch("/api/ghl/media/delete", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		// is_folder: My Files checks the item is in the caller's own tree, by kind.
		body: JSON.stringify({ location_id: sourceId, media_id: mediaId, is_folder: isFolder }),
	});
	if (!res.ok) {
		const data = (await res.json().catch(() => null)) as {
			error?: string;
		} | null;
		throw new Error(data?.error || `Delete failed (${res.status})`);
	}
}

/**
 * Move a file into another folder of the same source. A chunked upload
 * moves every hidden part, and a partial move throws and names which ids
 * moved. HighLevel and My Files are copied and the original deleted, so
 * the id and URL change: the server repoints saved references and
 * `renamed` maps old to new for anything held in memory.
 *
 * @param folderId "" is that source's root. For My Files
 * the server treats root as the user's own folder.
 */
export async function moveInSource(opts: {
	provider: SourceProvider;
	sourceId: string;
	fileId: string;
	fileName: string;
	folderId: string;
	currentFolderId?: string;
}): Promise<{
	movedIds: string[];
	folderId: string;
	/** Old id or URL → new. */
	renamed?: Record<string, string>;
}> {
	// HighLevel moves by copy and delete on the server, which carries a split
	// file's parts itself and repoints what referenced the old ids.
	if (opts.provider === "HighLevel" || opts.provider === "SharedStorage") {
		const res = await fetch("/api/ghl/media/move", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json", ...apiAuthHeaders() },
			body: JSON.stringify({
				location_id: opts.sourceId,
				media_id: opts.fileId,
				name: opts.fileName,
				parent_id: opts.folderId || null,
				current_folder_id: opts.currentFolderId || null,
			}),
		});
		const data = (await res.json().catch(() => null)) as {
			error?: string;
			movedIds?: string[];
			renamed?: Record<string, string>;
		} | null;
		if (!res.ok) throw new Error(data?.error || `Move failed (${res.status})`);
		return {
			movedIds: data?.movedIds ?? [opts.fileId],
			folderId: opts.folderId,
			renamed: data?.renamed ?? {},
		};
	}
	throw new Error(`${opts.provider} files cannot be moved`);
}
