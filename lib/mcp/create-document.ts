/**
 * Create a markdown (or plain-text) document in My Files and optionally attach
 * it on a pipeline. Used by `source_create_document`.
 *
 * Documents are cloud file refs (SharedStorage), not `library_items` rows.
 */

import {
	normalizeSelectedFileSource,
	selectedFileCompositeKey,
	SHARED_STORAGE_SOURCE_ID,
} from "@/lib/pipeline/selected-files";
import type { SourceKitFile, SourceKitFiles } from "@/lib/source/project-kit";
import { verifyState } from "@/lib/ghl/sso";
import { requireAppOrigin } from "@/lib/site/app-origin";
import { outputFileOwner } from "@/lib/storage/output-destination";
import { isHighLevelFileHost, isOwnSupabaseStorageUrl } from "@/lib/storage/urls";
import type { PublicRequestDeps } from "@/lib/rss/public-url";
import { readTrustedOrPublicUrlBytes, UrlReadError } from "@/lib/util/url-bytes";
import {
	documentFormatOf,
	type DocumentFormat,
	documentTextFromBytes,
	MAX_DOCUMENT_BYTES,
	MAX_DOCUMENT_MARKDOWN_CHARS,
} from "@/lib/doc-parse/check-document";

export { type DocumentFormat, documentFormatOf, documentTextFromBytes, MAX_DOCUMENT_BYTES, MAX_DOCUMENT_MARKDOWN_CHARS };

export type DocumentUploadResult = {
	url: string;
	ghl?: { mediaId?: string | null; locationId?: string | null };
	/** Set when the file is on Supabase: HighLevel rejects .md, so most documents are. */
	supabase?: { bucket: string; path: string };
	/** The id My Files lists the file by where it is kept, on any other store (a folder of the person's own). */
	fileId?: string;
};

export type DocumentUploadFn = (params: {
	internalUserId: string;
	filename: string;
	contentType: string;
	bytes: ArrayBuffer;
	parentFolderId?: string;
}) => Promise<DocumentUploadResult>;

export function slugDocumentFilename(
	title: string,
	filename?: string | null,
): string {
	const raw = (filename ?? "").trim();
	if (raw) {
		const base = raw.replace(/[/\\]/g, "-");
		if (/\.(md|markdown|txt)$/i.test(base)) return base;
		return `${base}.md`;
	}
	const slug =
		title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 80) || "document";
	return `${slug}.md`;
}

export function encodeDocumentMarkdown(markdown: string): {
	bytes: ArrayBuffer;
	contentType: "text/markdown";
} {
	const bytes = new TextEncoder().encode(markdown);
	return {
		bytes: bytes.buffer.slice(
			bytes.byteOffset,
			bytes.byteOffset + bytes.byteLength,
		),
		contentType: "text/markdown",
	};
}

export function asPlainTextFilename(filename: string): string {
	return filename.replace(/\.(md|markdown)$/i, ".txt");
}

/** SharedStorage accordion ref for a file that landed in My Files. */
export function sharedDocumentSourceRef(opts: {
	fileId: string;
	url: string;
	name: string;
	contentType: string;
}): { key: string; files: SourceKitFiles } {
	const n = normalizeSelectedFileSource(
		"SharedStorage",
		SHARED_STORAGE_SOURCE_ID,
		opts.url,
	);
	const key = selectedFileCompositeKey(n.sourceId, opts.fileId);
	return {
		key,
		files: {
			[key]: {
				fileId: opts.fileId,
				sourceId: n.sourceId,
				provider: n.provider,
				name: opts.name,
				url: opts.url,
				contentType: opts.contentType,
			},
		},
	};
}

export async function createDocumentSource(params: {
	userId: string;
	title: string;
	markdown: string;
	filename?: string;
	parentFolderId?: string;
	createFolderName?: string;
	/** Also select the new file on this pipeline. */
	pipelineId?: string;
	upload: DocumentUploadFn;
	ensureFolder?: (userId: string, name: string) => Promise<string>;
	addToPipelineKit?: (
		pipelineId: string,
		files: SourceKitFiles,
	) => Promise<unknown>;
}): Promise<{
	fileId: string;
	url: string;
	provider: string;
	sourceId: string;
	name: string;
	contentType: string;
	selectedKey: string | null;
	parentFolderId: string | null;
	hosted: boolean;
}> {
	const markdown = params.markdown;
	if (!markdown.trim()) {
		throw new Error("markdown is required");
	}
	if (markdown.length > MAX_DOCUMENT_MARKDOWN_CHARS) {
		throw new Error(
			`markdown is too long (${markdown.length} chars; max ${MAX_DOCUMENT_MARKDOWN_CHARS})`,
		);
	}

	let parentFolderId = params.parentFolderId?.trim() || undefined;
	if (params.createFolderName?.trim()) {
		if (!params.ensureFolder) {
			throw new Error("createFolderName requires a folder helper");
		}
		parentFolderId = await params.ensureFolder(
			params.userId,
			params.createFolderName.trim(),
		);
	}

	let filename = slugDocumentFilename(params.title, params.filename);
	const encoded = encodeDocumentMarkdown(markdown);
	const bytes = encoded.bytes;
	let contentType: string = encoded.contentType;
	let uploaded: DocumentUploadResult;
	try {
		uploaded = await params.upload({
			internalUserId: params.userId,
			filename,
			contentType,
			bytes,
			parentFolderId,
		});
	} catch (first) {
		filename = asPlainTextFilename(filename);
		contentType = "text/plain";
		try {
			uploaded = await params.upload({
				internalUserId: params.userId,
				filename,
				contentType,
				bytes,
				parentFolderId,
			});
		} catch {
			throw first instanceof Error ? first : new Error(String(first));
		}
	}

	// The storage path is unique and resolves back through the ledger. The filename
	// fallback named no file: source_get_document could never find it.
	const fileId = uploaded.ghl?.mediaId?.trim() || uploaded.supabase?.path || uploaded.fileId || filename;
	const ref = sharedDocumentSourceRef({
		fileId,
		url: uploaded.url,
		name: params.title.trim() || filename,
		contentType,
	});

	let selectedKey: string | null = null;
	if (params.pipelineId?.trim() && params.addToPipelineKit) {
		await params.addToPipelineKit(params.pipelineId.trim(), ref.files);
		selectedKey = ref.key;
	}

	const file = ref.files[ref.key];
	return {
		fileId,
		url: uploaded.url,
		provider: file.provider,
		sourceId: file.sourceId,
		name: file.name ?? filename,
		contentType,
		selectedKey,
		parentFolderId: parentFolderId ?? null,
		hosted: true,
	};
}

/** A document's format and whether source_update_document can rewrite it, for a tool's answer. */
export function describeDocumentRef<T extends DocumentSourceRef>(
	ref: T,
): T & { format: DocumentFormat; editable: boolean } {
	const format = documentFormatOf(ref.name, ref.contentType) ?? "text";
	return { ...ref, format, editable: format === "text" };
}

export type DocumentSourceRef = {
	fileId: string;
	url: string;
	name: string;
	contentType?: string;
	provider: string;
	sourceId: string;
	parentFolderId?: string | null;
};

/** A document the MCP tools can list and read: text, PDF, or an Office file. */
export function isDocumentFilename(
	name: string,
	contentType?: string | null,
): boolean {
	return documentFormatOf(name, contentType) !== null;
}

/** A .md / .txt document, the only kind source_update_document rewrites. */
export function isEditableDocumentFilename(
	name: string,
	contentType?: string | null,
): boolean {
	return documentFormatOf(name, contentType) === "text";
}

const HOSTED_DOCUMENT_PATH = /^\/storage\/v1\/object\/public\/post-media\/[^/]+\/my-files\/[^/]+$/;

function isOurSupabaseHost(host: string): boolean {
	if (host.endsWith(".supabase.co")) return true;
	try {
		return host === new URL(process.env.PUBLIC_SUPABASE_URL ?? "").hostname.toLowerCase();
	} catch {
		return false;
	}
}

const SHARE_FILE_PATH = /^\/api\/share-links\/file\/([^/]+)$/;

/**
 * A file linked in place from a shared folder (lib/share/links.ts shareFileUrl):
 * this app's own address with a token it signed, read through the person's link.
 */
function isLinkedShareFileUrl(parsed: URL): boolean {
	const token = SHARE_FILE_PATH.exec(parsed.pathname)?.[1];
	if (!token) return false;
	try {
		if (parsed.origin !== new URL(requireAppOrigin({}, "Documents")).origin) return false;
	} catch {
		return false;
	}
	const v = verifyState<{ s?: number; i?: string }>(decodeURIComponent(token));
	return v?.s === 1 && typeof v.i === "string";
}

/**
 * An address of this app's own, which the server reads as given even where it
 * is a private one (a self-hosted install): a storage object on this
 * install's Supabase, or a linked file's address this app signed. Anything
 * else a document read meets, a redirect's target included, has to be a
 * public address (lib/util/url-bytes.ts).
 */
export function isOwnDocumentAddress(url: URL): boolean {
	return isOwnSupabaseStorageUrl(url.toString()) || isLinkedShareFileUrl(url);
}

/** How long a stored document's read may take, redirects and body included. */
const DOCUMENT_TEXT_TIMEOUT_MS = 60_000;

export function isAllowedDocumentUrl(url: string): boolean {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase();
		if (isHighLevelFileHost(host)) return true;
		if (isLinkedShareFileUrl(parsed)) return true;
		// In a folder of someone's own: this site's address, signed by it, read from where the file is kept.
		if (outputFileOwner(url)) return true;
		return isOurSupabaseHost(host) && HOSTED_DOCUMENT_PATH.test(parsed.pathname);
	} catch {
		return false;
	}
}

export function documentRefFromKitFile(
	file: SourceKitFile,
	parentFolderId?: string | null,
): DocumentSourceRef | null {
	const name = file.name || file.fileId;
	if (!isDocumentFilename(name, file.contentType)) return null;
	const url = file.url?.trim() || "";
	if (!url || !isAllowedDocumentUrl(url)) return null;
	return {
		fileId: file.fileId,
		url,
		name,
		contentType: file.contentType,
		provider: file.provider,
		sourceId: file.sourceId,
		parentFolderId: parentFolderId ?? null,
	};
}

export function documentRefsFromKit(files: SourceKitFiles): DocumentSourceRef[] {
	const out: DocumentSourceRef[] = [];
	for (const file of Object.values(files)) {
		const ref = documentRefFromKitFile(file);
		if (ref) out.push(ref);
	}
	return out;
}

export function documentRefFromListedFile(
	item: Record<string, unknown>,
): DocumentSourceRef | null {
	const fileId = String(item.id || item._id || item.fileId || "").trim();
	const name = String(item.name || item.title || "").trim() || fileId;
	const url = String(item.url || "").trim();
	const contentType =
		typeof item.contentType === "string" ? item.contentType : undefined;
	if (!fileId || !url) return null;
	if (!isDocumentFilename(name, contentType)) return null;
	if (!isAllowedDocumentUrl(url)) return null;
	const parent =
		item.parentId != null && String(item.parentId).trim()
			? String(item.parentId)
			: item.parentFolderId != null && String(item.parentFolderId).trim()
				? String(item.parentFolderId)
				: null;
	return {
		fileId,
		url,
		name,
		contentType,
		provider: "SharedStorage",
		sourceId: SHARED_STORAGE_SOURCE_ID,
		parentFolderId: parent,
	};
}

/** A storage_objects row for a My Files document kept on Supabase. */
export type HostedDocumentRow = {
	url: string;
	filename: string | null;
	content_type: string | null;
	supabase_path: string | null;
};

export function documentRefFromHostedRow(row: HostedDocumentRow): DocumentSourceRef | null {
	const fileId = row.supabase_path?.trim();
	if (!fileId || !row.url) return null;
	const name = row.filename?.trim() || fileId.split("/").pop() || fileId;
	if (!isDocumentFilename(name, row.content_type)) return null;
	if (!isAllowedDocumentUrl(row.url)) return null;
	return {
		fileId,
		url: row.url,
		name,
		contentType: row.content_type ?? undefined,
		provider: "SharedStorage",
		sourceId: SHARED_STORAGE_SOURCE_ID,
		parentFolderId: null,
	};
}

export function findDocumentRef(
	refs: DocumentSourceRef[],
	q: { fileId?: string; url?: string; name?: string },
): DocumentSourceRef | null {
	const fileId = q.fileId?.trim();
	const url = q.url?.trim();
	const name = q.name?.trim().toLowerCase();
	if (fileId) {
		// Documents made before fileId was the storage path were given their filename.
		const hit =
			refs.find((r) => r.fileId === fileId) ?? refs.find((r) => r.name === fileId);
		if (hit) return hit;
	}
	if (url) {
		const hit = refs.find((r) => r.url === url);
		if (hit) return hit;
	}
	if (name) {
		const exact = refs.find((r) => r.name.toLowerCase() === name);
		if (exact) return exact;
		const partial = refs.find((r) => r.name.toLowerCase().includes(name));
		if (partial) return partial;
	}
	return null;
}

export function mergeDocumentRefs(
	...lists: DocumentSourceRef[][]
): DocumentSourceRef[] {
	const byId = new Map<string, DocumentSourceRef>();
	for (const list of lists) {
		for (const ref of list) {
			const prev = byId.get(ref.fileId);
			if (!prev) {
				byId.set(ref.fileId, ref);
				continue;
			}
			byId.set(ref.fileId, {
				...prev,
				...ref,
				parentFolderId: ref.parentFolderId ?? prev.parentFolderId,
				url: ref.url || prev.url,
			});
		}
	}
	return [...byId.values()];
}

/**
 * A document's text. A .md / .txt file is returned as stored; a PDF or an
 * Office file is read as text (name and contentType say which) and cut at
 * {@link MAX_DOCUMENT_MARKDOWN_CHARS} with a note, since nothing rewrites it.
 */
export async function fetchDocumentText(
	url: string,
	file?: { name?: string; contentType?: string | null },
	/** Stand-ins for the resolver and the socket. Tests only. */
	net?: PublicRequestDeps,
): Promise<string> {
	if (!isAllowedDocumentUrl(url)) {
		throw new Error("That URL is not a My Files document or a linked document.");
	}
	const format = documentFormatOf(file?.name ?? "", file?.contentType) ?? "text";
	// The address passed the check above, but what it redirects to did not: each
	// hop is our own address or a public one, and at most a document is read.
	let bytes: ArrayBuffer;
	try {
		bytes = (await readTrustedOrPublicUrlBytes(url, isOwnDocumentAddress, { cap: MAX_DOCUMENT_BYTES, timeoutMs: DOCUMENT_TEXT_TIMEOUT_MS, net })).bytes;
	} catch (err) {
		if (!(err instanceof UrlReadError)) throw err;
		if (err.reason === "status") throw new Error(`Could not read document (${err.status})`);
		if (err.reason === "too-large") {
			throw new Error(`That file is over ${MAX_DOCUMENT_BYTES / 1024 / 1024} MB, too large to read here.`);
		}
		if (err.reason !== "empty") throw new Error(`Could not read document: ${err.message}`);
		// A document with nothing in it yet.
		bytes = new ArrayBuffer(0);
	}
	if (format === "text") {
		const text = new TextDecoder().decode(bytes);
		if (text.length > MAX_DOCUMENT_MARKDOWN_CHARS) {
			throw new Error(
				`document is too long (${text.length} chars; max ${MAX_DOCUMENT_MARKDOWN_CHARS})`,
			);
		}
		return text;
	}
	const text = (await documentTextFromBytes(bytes, format)).trim();
	if (text.length <= MAX_DOCUMENT_MARKDOWN_CHARS) return text;
	return `${text.slice(0, MAX_DOCUMENT_MARKDOWN_CHARS)}\n\n… (cut at ${MAX_DOCUMENT_MARKDOWN_CHARS} characters of ${text.length})`;
}

/** Drop one kit key and merge the replacement files. */
export function replaceKitDocument(
	files: SourceKitFiles,
	oldKey: string | null,
	nextFiles: SourceKitFiles,
): SourceKitFiles {
	const out = { ...files };
	if (oldKey) delete out[oldKey];
	return { ...out, ...nextFiles };
}
