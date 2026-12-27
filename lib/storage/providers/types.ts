/**
 * The storage provider contract: what core asks of a storage plugin.
 *
 * Core owns the records and the rules (share_links, linked-not-copied, the
 * download-off rule, caps). A plugin in integrations/<id>/ owns everything
 * that knows the provider: link shapes, API calls, page scraping, sign-in. Its
 * browser-safe `reader.ts` exports one `StorageProvider`, and the registry in
 * ./index.ts lists them.
 *
 * This file and every plugin's reader.ts are plain `fetch` code with no Next,
 * Supabase or Node imports and no env reads, so the same reader runs on the
 * server, in a guest's tab and in the desktop main process. Only where the
 * credential comes from differs, and the caller passes it in.
 */

/**
 * A pasted link, parsed, by the provider's stored value. Nothing has been
 * fetched yet. An interface so that a new storage plugin adds its own link
 * shape from its own folder, with no edit here (integrations/STORAGE-PROVIDER.md):
 *
 *   declare module "@/lib/storage/providers/types" {
 *     interface ShareLinkByProvider { my_provider: { provider: "my_provider"; url: string } }
 *   }
 */
export interface ShareLinkByProvider {
	google_drive: {
		provider: "google_drive";
		url: string;
		kind: "folder" | "file";
		id: string;
		/** Older Drive links carry one; the API wants it back as a header. */
		resourceKey: string | null;
	};
	dropbox: { provider: "dropbox"; url: string };
	s3: {
		provider: "s3";
		url: string;
		bucket: string;
		/** "" for the whole bucket; a folder prefix ends in "/". */
		prefix: string;
		region: string | null;
	};
	huggingface: {
		provider: "huggingface";
		url: string;
		/** A storage bucket, or a dataset or model repository. */
		kind: "bucket" | "dataset" | "model";
		/** The user or organization that owns it. */
		namespace: string;
		name: string;
		/** Repositories: the branch, tag or commit. Null for a bucket. */
		revision: string | null;
		/** "" for the top; a folder ends in "/"; otherwise one file's path. */
		path: string;
	};
}

/**
 * A provider's stored value (share_links.provider, storage_connections.provider):
 * the keys of ShareLinkByProvider, so a plugin that adds its link shape is a
 * provider with no union to edit.
 */
export type ShareProvider = keyof ShareLinkByProvider;

/**
 * Labels of the providers core shipped with. The reader list
 * (./index.ts) adds the label of every provider it lists, so ask
 * `SHARE_PROVIDER_LABEL[provider]` from "@/lib/storage/providers".
 * A new provider is not added here: its label comes from its reader.
 */
export const SHARE_PROVIDER_LABEL = {
	google_drive: "Google Drive",
	dropbox: "Dropbox",
	s3: "S3",
	huggingface: "Hugging Face",
} as Record<ShareProvider, string>;

/** A pasted link, parsed. Nothing has been fetched yet. */
export type ShareLink = ShareLinkByProvider[ShareProvider];

export interface ShareItem {
	/**
	 * What `list` and `read` take back. Drive: the provider's id.
	 * Dropbox: the path under the link ("/a/b.mp4"). S3 and Hugging Face: the
	 * object key or file path, or the prefix (ending in "/") for a folder.
	 */
	id: string;
	type: "folder" | "file";
	name: string;
	size?: number;
	mimeType?: string;
	modifiedAt?: string;
	/** False when the owner turned off downloads for this file or link. */
	canDownload?: boolean;
	/** Google Drive: the item's resource key, which its download needs back. */
	resourceKey?: string;
}

/** The thing a link points at, with what the reader may do with it. */
export interface ShareRoot extends ShareItem {
	provider: ShareProvider;
	/** Folder or file name to show; the bucket/prefix for S3. */
	title: string;
	/**
	 * Read in no-app mode, from the provider's share pages and not its API: the
	 * listing may be incomplete and can break when the provider changes its pages.
	 */
	bestEffort?: boolean;
}

/**
 * How to fetch one file's bytes. `portable` is true when the URL alone is
 * enough and carries no credential, so it can be handed to a tab or a box;
 * otherwise only the code holding the credential may make the request.
 */
export interface ShareRead {
	url: string;
	method?: "GET" | "POST";
	headers?: Record<string, string>;
	portable: boolean;
	/**
	 * The host refuses to be loaded by another site's page, even by a <video>
	 * tag (Google Drive's downloads send Cross-Origin-Resource-Policy:
	 * same-site). A browser then gets the bytes through us; servers still
	 * follow the URL themselves.
	 */
	crossSiteBlocked?: boolean;
	/**
	 * The host answers another site's page that fetches the URL itself (it sends
	 * CORS headers), so even a page's own fetch is redirected and no byte passes
	 * through this site. Set for a HighLevel workflow's file, which must never
	 * cost this site bandwidth (lib/storage/output-destination.ts).
	 */
	pageReadable?: boolean;
	/** When a portable URL stops working, if the provider says. */
	expiresAt?: string;
}

export type ShareErrorCode =
	/** Not a link we read. */
	| "unsupported"
	/** Gone, mistyped, or not visible to this credential. */
	| "not_found"
	/** The link needs a password and none (or the wrong one) was given. */
	| "password"
	/** The owner turned off downloads. No API reads it; we never work around it. */
	| "downloads_off"
	/** Shared only with signed-in people; the reader needs the user's own connection. */
	| "needs_connection"
	/** A credential this deployment or device does not have (API key, app). */
	| "not_configured"
	/** The provider failed or answered in a way we do not understand. */
	| "provider";

export class ShareLinkError extends Error {
	code: ShareErrorCode;
	status: number;
	constructor(code: ShareErrorCode, message: string, status?: number) {
		super(message);
		this.name = "ShareLinkError";
		this.code = code;
		this.status =
			status ??
			({
				unsupported: 400,
				not_found: 404,
				password: 401,
				downloads_off: 403,
				needs_connection: 403,
				not_configured: 501,
				provider: 502,
			} as const)[code];
	}
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ShareReader {
	link: ShareLink;
	/** What the link points at. Throws ShareLinkError. */
	root(): Promise<ShareRoot>;
	/** One folder's children; the link's own folder when folderId is omitted. */
	list(folderId?: string): Promise<ShareItem[]>;
	/** How to fetch one file's bytes. Throws downloads_off when the owner blocks it. */
	read(item: Pick<ShareItem, "id" | "name"> & Partial<ShareItem>): Promise<ShareRead>;
}

const MEDIA_EXT: Record<string, "video" | "audio" | "image"> = {
	mp4: "video",
	mov: "video",
	m4v: "video",
	webm: "video",
	mkv: "video",
	avi: "video",
	mp3: "audio",
	wav: "audio",
	m4a: "audio",
	aac: "audio",
	ogg: "audio",
	flac: "audio",
	jpg: "image",
	jpeg: "image",
	png: "image",
	webp: "image",
	gif: "image",
};

/** video / audio / image from the MIME type or the extension; null for anything else. */
export function shareMediaKind(item: Pick<ShareItem, "name" | "mimeType">): "video" | "audio" | "image" | null {
	const mime = (item.mimeType || "").toLowerCase();
	if (mime.startsWith("video/")) return "video";
	if (mime.startsWith("audio/")) return "audio";
	if (mime.startsWith("image/") && !mime.includes("svg")) return "image";
	const ext = item.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
	return (ext && MEDIA_EXT[ext]) || null;
}

/**
 * Whether a linked file is a document the app reads as text (PDF, Word,
 * PowerPoint, spreadsheets, CSV/TSV, RTF, markdown, plain text): such files
 * are linked in place as `document` sources. Kept in step with
 * documentFormatOf (lib/mcp/create-document.ts) and lib/doc-parse/kinds.ts.
 */
export function isShareDocument(item: Pick<ShareItem, "name" | "mimeType">): boolean {
	const mime = (item.mimeType || "").split(";")[0]!.trim().toLowerCase();
	if (DOCUMENT_MIME.has(mime)) return true;
	const ext = item.name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
	return Boolean(ext && DOCUMENT_EXTS.has(ext));
}

const DOCUMENT_EXTS = new Set(["pdf", "md", "markdown", "txt", "rtf", "docx", "doc", "pptx", "ppt", "pps", "xlsx", "xlsm", "xls", "ods", "csv", "tsv", "tab"]);
const DOCUMENT_MIME = new Set([
	"application/pdf",
	"text/plain",
	"text/markdown",
	"text/x-markdown",
	"text/csv",
	"text/tab-separated-values",
	"application/rtf",
	"text/rtf",
	"application/msword",
	"application/vnd.ms-powerpoint",
	"application/vnd.ms-excel",
	"application/vnd.oasis.opendocument.spreadsheet",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

/** Documents past this are not linked: the readers hold the whole file in memory (MAX_OFFICE_BYTES). */
export const MAX_SHARE_DOCUMENT_BYTES = 25 * 1024 * 1024;

/**
 * What a linked file is in the library: media for the editor, or a document
 * (PDF, Office, text) that pipelines read as text and the editor's media
 * panel leaves out.
 */
export type ShareMediaType = "video" | "audio" | "image" | "document";

/** Pure: what a linked file becomes, or why it is skipped. */
export function shareItemKind(f: Pick<ShareItem, "name" | "mimeType" | "size">): { mediaType: ShareMediaType } | { skip: string } {
	const media = shareMediaKind(f);
	if (media) return { mediaType: media };
	if (isShareDocument(f)) {
		if ((f.size ?? 0) > MAX_SHARE_DOCUMENT_BYTES) return { skip: "a document over 25 MB" };
		return { mediaType: "document" };
	}
	return { skip: "not a video, audio, image or document file" };
}

/** An https URL with no port or user info, or null. */
export function plainHttpsUrl(link: string): URL | null {
	let u: URL;
	try {
		u = new URL(link.trim());
	} catch {
		return null;
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") return null;
	if (u.port || u.username || u.password) return null;
	u.protocol = "https:";
	return u;
}

/**
 * The parsed link when it is http(s) on `host` itself or its www. name, with no
 * port, user name or password; null otherwise. Only the host decides:
 * "https://evil.example/dropbox.com/sh/x" is on evil.example and
 * "https://dropbox.com.evil.example/sh/x" on dropbox.com.evil.example. Other
 * subdomains are not taken either: the share pages are on these names.
 */
export function linkOnHost(link: string, host: string): URL | null {
	let u: URL;
	try {
		u = new URL(link);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" && u.protocol !== "http:") return null;
	if (u.port || u.username || u.password) return null;
	return u.hostname === host || u.hostname === `www.${host}` ? u : null;
}

// ── No-app mode: public folders read from their share pages ─────────────────

/** A file found on a share page: its name and the link to it. */
export type SharedFileLink = { name: string; url: string };

/**
 * Reads one page's text for a plugin's scraper. Core supplies it (the server's
 * checks each address before asking, lib/share/folder-files.ts). `what` names
 * the page in an error, such as "the Dropbox folder", never its address.
 */
export type PageReader = (url: string, what: string) => Promise<string>;

const SCRAPED_MEDIA_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|mp3|wav|m4a|jpg|jpeg|png|webp|gif)$/i;

/** Whether a name scraped from a share page is kept: a media extension, or none at all. */
export function scrapedMediaName(name: string): boolean {
	return SCRAPED_MEDIA_EXT.test(name) || !name.includes(".");
}

// ── The provider contract ───────────────────────────────────────────────────

/**
 * Credentials the caller has, per provider. A missing one is reported, not guessed.
 * The four below are the providers core shipped with. A new plugin adds its
 * own key from its reader.ts by declaration merging, as for
 * `ShareLinkByProvider` above (integrations/STORAGE-PROVIDER.md, "Types").
 */
/** A Hugging Face connection made by typing S3 keys. */
export interface HuggingFaceKeys {
	namespace: string;
	accessKeyId: string;
	secretAccessKey: string;
}

/** A Hugging Face connection made by signing in. */
export interface HuggingFaceSignIn {
	namespace: string;
	/** The sign-in's access token, good for at least the next hour. */
	token: string;
	/**
	 * The token as only this server can read it, for an upload ticket a page is
	 * handed (integrations/huggingface/hub-upload.ts). Absent off the server.
	 */
	sealedToken?: string;
}

export interface ShareCredentials {
	googleDrive?: { apiKey?: string | null; accessToken?: string | null; referer?: string | null } | null;
	dropbox?: { token: string } | null;
	/** AWS keys for a bucket that is not public: the person's own, or an assumed role's. */
	s3?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string | null } | null;
	/**
	 * Hugging Face, with the user or organization whose buckets it is for: S3
	 * keys (made from an access token at huggingface.co/settings/tokens), or the
	 * access token of a sign-in, which reaches only the buckets this site's
	 * Hugging Face app made (integrations/huggingface/connect.ts).
	 */
	huggingface?: HuggingFaceKeys | HuggingFaceSignIn | null;
	/** Link passwords (Dropbox). */
	password?: string | null;
	fetch?: FetchLike;
}

/**
 * The per-provider part of ShareCredentials: what a connection or a writer
 * holds. A new plugin adds its own field to ShareCredentials (the interface
 * merges, as ShareLinkByProvider does) and it is part of this with no edit here.
 */
export type ProviderCredentials = Omit<ShareCredentials, "password" | "fetch">;

/** What a provider can do with the credentials at hand. */
export interface StorageProviderLevels {
	/** Public links read with no app or key (plain URLs, share pages). Best-effort. */
	noApp: boolean;
	/** Public links read through the provider's API (an API key or app token). */
	api: boolean;
	/** Items shared with the person only, through their own connection. */
	account: boolean;
}

export interface StorageProvider {
	/** The plugin's folder under integrations/. */
	id: string;
	/** The value stored in share_links.provider. */
	provider: ShareProvider;
	label: string;
	/** The provider's parsed link, or null when the URL is not one of its links. */
	parseLink(url: string): ShareLink | null;
	/** What these credentials allow. */
	levels(creds: ShareCredentials): StorageProviderLevels;
	/**
	 * The reader for one of this provider's links. Throws ShareLinkError
	 * (`needs_connection`, `not_configured`) when the credentials it needs are
	 * missing and it has no no-app way to read the link.
	 */
	reader(link: ShareLink, creds: ShareCredentials): ShareReader;
	/**
	 * No-app mode for a public folder link: its media files, read from the
	 * share pages. Null when the URL is not one of this provider's folder
	 * links (nothing is read). `what` is how an error names the folder.
	 */
	scrapeFolder?(url: string, opts: { readPage: PageReader; what?: string }): Promise<SharedFileLink[]> | null;
	/**
	 * A share link to one public file, rewritten to the address that answers
	 * with its bytes; null when the URL is not such a link.
	 */
	directFileUrl?(url: URL): string | null;
}
