export const WEBSITE_PROVIDER = "Website";
export const MAX_WEBSITES_PER_PIPELINE = 10;
export const MAX_PAGES_PER_SOURCE = 20;
export const PAGE_TEXT_MAX_CHARS = 200_000;
export const PAGE_HTML_MAX_BYTES = 5_000_000;
export const MEDIA_IMPORTS_PER_REFRESH = 8;
export const MAX_IMAGES_PER_PAGE = 12;
export const MAX_VIDEOS_PER_PAGE = 4;
export const MAX_AUDIOS_PER_PAGE = 4;
/** Visible text below this, with no media, is treated as a JS shell. */
export const JS_SHELL_TEXT_MIN = 80;

export type WebsiteMode = "page" | "pages" | "discover";
export type WebsiteKitScope = "project" | "pipeline";
export type WebsiteFetchVia = "browser" | "server" | "worker";
export type WebsitePageStatus = "pending" | "ingested" | "failed";
export type WebsiteAssetKind = "image" | "video" | "audio";

export interface WebsiteAsset {
	kind: WebsiteAssetKind;
	originalUrl: string;
	hostedUrl: string | null;
	contentType: string | null;
	mediaItemId: string | null;
}

export interface WebsiteSourceRow {
	id: string;
	pipeline_id: string;
	user_id: string;
	url: string;
	title: string | null;
	mode: WebsiteMode;
	kit_scope: WebsiteKitScope;
	etag: string | null;
	last_modified: string | null;
	last_checked_at: string | null;
	last_fetch_via: WebsiteFetchVia | null;
	last_error: string | null;
	script_rendered: boolean;
	created_at?: string;
	updated_at?: string;
}

export interface WebsitePageRow {
	id: string;
	source_id: string;
	url: string;
	title: string | null;
	body_text: string | null;
	content_hash: string | null;
	etag: string | null;
	last_modified: string | null;
	status: WebsitePageStatus;
	error: string | null;
	script_rendered: boolean;
	assets: WebsiteAsset[];
}

export function websiteSourceId(sourceId: string): string {
	return `web:${sourceId}`;
}

export function parseWebsiteSourceId(sourceId: string): string | null {
	const raw = sourceId.trim();
	if (!raw.startsWith("web:")) return null;
	const id = raw.slice(4).trim();
	return id || null;
}

export function shortHash(value: string): string {
	let h = 0;
	for (let i = 0; i < value.length; i += 1) {
		h = (Math.imul(31, h) + value.charCodeAt(i)) | 0;
	}
	return Math.abs(h).toString(36);
}

export function websiteTextFileId(pageId: string): string {
	return `${pageId}:text`;
}

export function websiteMediaFileId(
	pageId: string,
	originalUrl: string,
): string {
	return `${pageId}:media:${shortHash(originalUrl)}`;
}

export function asWebsiteAssets(raw: unknown): WebsiteAsset[] {
	if (!Array.isArray(raw)) return [];
	const out: WebsiteAsset[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const kind = row.kind;
		const originalUrl =
			typeof row.originalUrl === "string" ? row.originalUrl : "";
		if (kind !== "image" && kind !== "video" && kind !== "audio") continue;
		if (!originalUrl) continue;
		out.push({
			kind,
			originalUrl,
			hostedUrl: typeof row.hostedUrl === "string" ? row.hostedUrl : null,
			contentType: typeof row.contentType === "string" ? row.contentType : null,
			mediaItemId: typeof row.mediaItemId === "string" ? row.mediaItemId : null,
		});
	}
	return out;
}
