/**
 * source_add_from_url { mediaType: "document" }: a PDF, spreadsheet, Word,
 * PowerPoint, RTF, markdown or text file in My Files, checked to read as text
 * and optionally selected on a pipeline. One on another site is downloaded,
 * checked and stored by the person's own computer and only recorded here
 * (addStoredDocument); one sent to My Files with source_upload_url is read
 * and registered where it is (addDocumentFromUrl with an upload that only
 * names it). Our server never opens another site for it. Documents
 * are cloud file refs in My Files (as source_create_document makes them), not
 * library_items rows, so source_list_documents and the pipeline planner find
 * them the same way.
 */

import { type CheckedDocument, checkDocument, type DocumentFormat, documentFilename, documentTooLarge, DocumentUrlError } from "@/lib/doc-parse/check-document";
import { type DocumentUploadFn, sharedDocumentSourceRef } from "./create-document";
import type { SourceKitFiles } from "@/lib/source/project-kit";

export { documentFilename, DocumentUrlError };

/** How long a document's read may take, redirects and body included. */
export const DOCUMENT_READ_TIMEOUT_MS = 60_000;

/** A document's bytes and the Content-Type its address answered with. */
export type DocumentRead = { bytes: ArrayBuffer; contentType: string | null };

/**
 * Why a read gave no document, as lib/util/url-bytes.ts says it (a
 * UrlReadError has these fields). Named here by shape, so this file does not
 * load the server's reader.
 */
type ReadFailure = { reason?: unknown; status?: unknown; message?: unknown };

export type AddDocumentDeps = {
	/**
	 * The bytes at the URL, at most MAX_DOCUMENT_BYTES of them. The address is
	 * a user's: the caller gives a read that takes public addresses only and
	 * checks every redirect (readStoredOrPublicUrlBytes, lib/util/url-bytes.ts),
	 * never fetch. It throws a UrlReadError.
	 */
	read: (url: string) => Promise<DocumentRead>;
	upload: DocumentUploadFn;
	/** Select the stored file on this pipeline (the caller checks edit access first). */
	addToPipelineKit?: (pipelineId: string, files: SourceKitFiles) => Promise<unknown>;
	/** Delete an old source_upload_url staging object (before 2026-12-17) once its permanent copy exists. */
	dropStaged?: (url: string) => Promise<unknown>;
};

export type AddDocumentResult = {
	fileId: string;
	url: string;
	provider: string;
	sourceId: string;
	name: string;
	contentType: string;
	format: DocumentFormat;
	editable: boolean;
	charCount: number;
	selectedKey: string | null;
	hosted: true;
	warning?: string;
};

export async function addDocumentFromUrl(
	params: {
		userId: string;
		/** The URL to fetch (a share link already rewritten to its download form). */
		fetchUrl: string;
		name: string;
		pipelineId?: string;
		/** True when fetchUrl is a source_upload_url staging object to drop after the copy. */
		staged?: boolean;
	},
	deps: AddDocumentDeps,
): Promise<AddDocumentResult> {
	let read: DocumentRead;
	try {
		read = await deps.read(params.fetchUrl);
	} catch (err) {
		const failure = (err ?? {}) as ReadFailure;
		if (failure.reason === "too-large") throw documentTooLarge();
		if (failure.reason === "empty") throw new DocumentUrlError("That URL returned an empty file.", 422);
		if (failure.reason === "status") throw new DocumentUrlError(`Could not fetch that URL (HTTP ${String(failure.status)}).`, 422);
		if (failure.reason === "refused") {
			throw new DocumentUrlError("That URL is not a public internet address (or it redirects to one that is not), so it was not read.", 422);
		}
		throw new DocumentUrlError(`Could not fetch that URL: ${err instanceof Error ? err.message : String(err)}`, 422);
	}
	const checked = await checkDocument({ url: params.fetchUrl, name: params.name, contentType: read.contentType, bytes: read.bytes });
	const uploaded = await deps.upload({
		internalUserId: params.userId,
		filename: checked.filename,
		contentType: checked.contentType,
		bytes: read.bytes,
	});
	const fileId = uploaded.ghl?.mediaId?.trim() || uploaded.supabase?.path || uploaded.fileId || checked.filename;
	const added = await addStoredDocument({ fileId, url: uploaded.url, checked, pipelineId: params.pipelineId }, deps);
	if (params.staged && deps.dropStaged && uploaded.url !== params.fetchUrl) {
		await deps.dropStaged(params.fetchUrl).catch(() => {});
	}
	return added;
}

/** The answer for a document that is in My Files, and its place on a pipeline when one is named. */
export async function addStoredDocument(
	doc: { fileId: string; url: string; checked: CheckedDocument; pipelineId?: string },
	deps: Pick<AddDocumentDeps, "addToPipelineKit">,
): Promise<AddDocumentResult> {
	const { filename, contentType, format, charCount, warning } = doc.checked;
	const ref = sharedDocumentSourceRef({ fileId: doc.fileId, url: doc.url, name: filename, contentType });
	let selectedKey: string | null = null;
	if (doc.pipelineId && deps.addToPipelineKit) {
		await deps.addToPipelineKit(doc.pipelineId, ref.files);
		selectedKey = ref.key;
	}
	const file = ref.files[ref.key]!;
	return {
		fileId: doc.fileId,
		url: doc.url,
		provider: file.provider,
		sourceId: file.sourceId,
		name: filename,
		contentType,
		format,
		editable: format === "text",
		charCount,
		selectedKey,
		hosted: true,
		...(warning ? { warning } : {}),
	};
}
