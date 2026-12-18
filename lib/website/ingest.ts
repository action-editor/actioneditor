/**
 * Turn fetched HTML into a page row: article text plus its images, video and
 * audio. Our server copies no media: the tab or desktop app that read the
 * pages is handed the files still on the site (`media`), copies each into the
 * owner's storage and says where it went (saveCopiedWebsiteMedia).
 */

import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { decodeAttribute } from "@/lib/util/html-attribute";
import { type ExtractedPage, extractPage, isJsShell } from "./extract";
import {
	replaceWebsiteFiles,
	type WebsiteSelectedFile,
	websiteSelectedFile,
} from "./kit";
import { loadWebsitePages } from "./sources";
import {
	MEDIA_IMPORTS_PER_REFRESH,
	type WebsiteAsset,
	type WebsiteAssetKind,
	type WebsiteFetchVia,
	type WebsitePageRow,
	type WebsiteSourceRow,
	websiteMediaFileId,
	websiteTextFileId,
} from "./types";

export interface IngestedPage {
	url: string;
	title: string;
	pageId?: string;
	bodyPreview?: string;
	imported: number;
	failed: boolean;
	scriptRendered: boolean;
	error?: string;
}

export interface WebsiteIngestResult {
	ok: boolean;
	imported: number;
	failed: number;
	pending: number;
	scriptRendered: boolean;
	pages: IngestedPage[];
	/** Media still on the site, for the computer that read the pages to copy into storage. */
	media?: WebsiteMediaToCopy[];
}

/** One page's media file that is not in storage yet. */
export interface WebsiteMediaToCopy {
	pageId: string;
	url: string;
	name: string;
	mediaType: WebsiteAssetKind;
}

export function pageContentHash(text: string, mediaUrls: string[]): string {
	return createHash("sha256")
		.update(text)
		.update("\n")
		.update(mediaUrls.join("\n"))
		.digest("hex");
}

export function filesFromPages(
	sourceId: string,
	pages: WebsitePageRow[],
): WebsiteSelectedFile[] {
	const files: WebsiteSelectedFile[] = [];
	for (const page of pages) {
		if (page.status !== "ingested") continue;
		const text = (page.body_text ?? "").trim();
		if (text) {
			files.push(
				websiteSelectedFile({
					sourceId,
					fileId: websiteTextFileId(page.id),
					name: page.title || "Web page",
					contentType: "text/plain",
				}),
			);
		}
		for (const asset of page.assets) {
			if (!asset.hostedUrl) continue;
			files.push(
				websiteSelectedFile({
					sourceId,
					fileId: websiteMediaFileId(page.id, asset.originalUrl),
					name: page.title || asset.kind,
					url: asset.hostedUrl,
					contentType: asset.contentType || contentTypeFor(asset.kind),
				}),
			);
		}
	}
	return files;
}

function contentTypeFor(kind: WebsiteAssetKind): string {
	if (kind === "video") return "video/mp4";
	if (kind === "audio") return "audio/mpeg";
	return "image/jpeg";
}

function extractedMedia(
	page: ExtractedPage,
): Array<{ kind: WebsiteAssetKind; url: string }> {
	return [
		...page.images.map((url) => ({ kind: "image" as const, url })),
		...page.videos.map((url) => ({ kind: "video" as const, url })),
		...page.audios.map((url) => ({ kind: "audio" as const, url })),
	];
}

export async function ingestWebsitePages(
	supabase: SupabaseClient,
	opts: {
		source: WebsiteSourceRow;
		pages: Array<{
			url: string;
			html?: string;
			etag?: string | null;
			lastModified?: string | null;
			notModified?: boolean;
			error?: string;
		}>;
		via: WebsiteFetchVia;
		/** When static HTML is a JS shell, the owner's own machine renders it (./own-machine.ts). Return null to keep the shell. */
		renderShell?: (url: string) => Promise<string | null>;
	},
): Promise<WebsiteIngestResult> {
	const stored = await loadWebsitePages(supabase, opts.source.id);
	const byUrl = new Map(stored.map((p) => [p.url, p]));
	const imported = 0;
	let failed = 0;
	let scriptRendered = false;
	const summaries: IngestedPage[] = [];
	let via = opts.via;

	for (const incoming of opts.pages) {
		const row = byUrl.get(incoming.url);
		if (!row) continue;
		if (incoming.error) {
			const saved =
				(row.body_text ?? "").trim().length > 0 || row.assets.length > 0;
			await updatePage(supabase, row.id, {
				...(saved ? {} : { status: "failed" }),
				error: incoming.error,
			});
			failed++;
			summaries.push({
				url: incoming.url,
				title: row.title || incoming.url,
				imported: 0,
				failed: true,
				scriptRendered: false,
				error: incoming.error,
			});
			continue;
		}
		if (incoming.notModified) {
			await updatePage(supabase, row.id, {
				etag: incoming.etag ?? row.etag,
				last_modified: incoming.lastModified ?? row.last_modified,
				error: null,
			});
			summaries.push({
				url: incoming.url,
				title: row.title || incoming.url,
				imported: 0,
				failed: false,
				scriptRendered: row.script_rendered,
			});
			continue;
		}
		const html = incoming.html ?? "";
		if (!html.trim()) {
			await updatePage(supabase, row.id, {
				status: "failed",
				error: "Empty page",
			});
			failed++;
			summaries.push({
				url: incoming.url,
				title: row.title || incoming.url,
				imported: 0,
				failed: true,
				scriptRendered: false,
				error: "Empty page",
			});
			continue;
		}

		let extracted = extractPage(html, incoming.url);
		let shell = isJsShell(extracted);
		if (shell && opts.renderShell) {
			try {
				const rendered = await opts.renderShell(incoming.url);
				if (rendered?.trim()) {
					extracted = extractPage(rendered, incoming.url);
					shell = isJsShell(extracted);
					via = "worker";
				}
			} catch {
				// Keep the static extract.
			}
		}
		if (shell) scriptRendered = true;

		const media = extractedMedia(extracted);
		const hash = pageContentHash(
			extracted.text,
			media.map((m) => m.url),
		);
		// A file already in storage keeps its place; the rest keep their
		// address on the site until the owner's own computer copies them.
		// Addresses were once kept with `&amp;` in them: the same file.
		const prior = new Map(row.assets.map((a) => [decodeAttribute(a.originalUrl), a]));
		const pageImported = 0;
		const assets: WebsiteAsset[] = media.map((item) => {
			const existing = prior.get(item.url);
			return existing?.hostedUrl
				? { ...existing, originalUrl: item.url }
				: { kind: item.kind, originalUrl: item.url, hostedUrl: null, contentType: null, mediaItemId: null };
		});

		const shellNote = shell
			? "This page looks script-rendered. A machine was not able to read it, so only the static HTML was kept."
			: null;
		await updatePage(supabase, row.id, {
			title: extracted.title || row.title,
			body_text: extracted.text || null,
			content_hash: hash,
			etag: incoming.etag ?? row.etag,
			last_modified: incoming.lastModified ?? row.last_modified,
			status: "ingested",
			error: shellNote,
			script_rendered: shell,
			assets,
		});
		summaries.push({
			url: incoming.url,
			title: extracted.title || incoming.url,
			pageId: row.id,
			bodyPreview: (extracted.text || "").slice(0, 280),
			imported: pageImported,
			failed: false,
			scriptRendered: shell,
			error: shellNote ?? undefined,
		});
	}

	const latest = await loadWebsitePages(supabase, opts.source.id);
	if (latest.some((p) => p.status === "ingested")) {
		await replaceWebsiteFiles(supabase, {
			pipelineId: opts.source.pipeline_id,
			sourceId: opts.source.id,
			files: filesFromPages(opts.source.id, latest),
		});
	}

	const pending = latest.filter((p) => p.status === "pending").length;
	const note = scriptRendered
		? "One or more pages look script-rendered."
		: (summaries.find((p) => p.error)?.error ?? null);
	await supabase
		.from("pipeline_website_sources")
		.update({
			title:
				opts.source.title ||
				summaries.find((p) => p.title)?.title ||
				opts.source.title,
			last_checked_at: new Date().toISOString(),
			last_fetch_via: via,
			last_error: failed > 0 && !note ? `${failed} page(s) failed` : note,
			script_rendered: scriptRendered || latest.some((p) => p.script_rendered),
			etag: opts.pages[0]?.etag ?? opts.source.etag,
			last_modified: opts.pages[0]?.lastModified ?? opts.source.last_modified,
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.source.id);

	return {
		ok: failed === 0,
		imported,
		failed,
		pending,
		scriptRendered,
		pages: summaries,
		media: mediaLeftToCopy(latest),
	};
}

/** The media of kept pages that is still on the site, a few a refresh (MEDIA_IMPORTS_PER_REFRESH). */
export function mediaLeftToCopy(pages: WebsitePageRow[], limit = MEDIA_IMPORTS_PER_REFRESH): WebsiteMediaToCopy[] {
	const out: WebsiteMediaToCopy[] = [];
	for (const page of pages) {
		if (page.status !== "ingested") continue;
		for (const asset of page.assets) {
			if (asset.hostedUrl) continue;
			if (out.length >= limit) return out;
			out.push({ pageId: page.id, url: asset.originalUrl, name: page.title || "", mediaType: asset.kind });
		}
	}
	return out;
}

/**
 * The computer that read the pages copied one media file into the owner's
 * storage: keep where it went and put the file on the pipeline.
 */
export async function saveCopiedWebsiteMedia(
	supabase: SupabaseClient,
	opts: { source: WebsiteSourceRow; pageId: string; originalUrl: string; hostedUrl: string; contentType?: string | null },
): Promise<boolean> {
	const pages = await loadWebsitePages(supabase, opts.source.id);
	const page = pages.find((p) => p.id === opts.pageId);
	const asset = page?.assets.find((a) => a.originalUrl === opts.originalUrl);
	if (!page || !asset) return false;
	asset.hostedUrl = opts.hostedUrl;
	asset.contentType = opts.contentType || asset.contentType;
	await updatePage(supabase, page.id, { assets: page.assets });
	await replaceWebsiteFiles(supabase, {
		pipelineId: opts.source.pipeline_id,
		sourceId: opts.source.id,
		files: filesFromPages(opts.source.id, pages),
	});
	return true;
}

async function updatePage(
	supabase: SupabaseClient,
	id: string,
	patch: Record<string, unknown>,
) {
	await supabase
		.from("pipeline_website_pages")
		.update({ ...patch, updated_at: new Date().toISOString() })
		.eq("id", id);
}
