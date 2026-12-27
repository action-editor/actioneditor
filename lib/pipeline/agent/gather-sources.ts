/**
 * Collect planner text from selected files, RSS items, and optional transcripts.
 * PDF extract empty → ocrCandidates (VL 8B on another box).
 */

import { officeFileToText, officeKindOf } from "@/lib/doc-parse/to-text";
import { isOwnDocumentAddress } from "@/lib/mcp/create-document";
import { fileStanding } from "@/lib/media/access";
import type { SupabaseService } from "@/lib/mcp/types";
import { discoverFeed, loadFeed } from "@/lib/rss/poll";
import { readTrustedOrPublicUrlBytes } from "@/lib/util/url-bytes";
import { extractPdfText } from "@/lib/video-template/pdf-rag";
import { checkDueWebsiteSources } from "@/lib/website/refresh";
import { websitePageReadable } from "@/lib/website/read";
import { asWebsiteAssets } from "@/lib/website/types";
import { newestFirst } from "./chunk-text";
import {
	isDocumentSource,
	isFootageSource,
	isImageSource,
	isOfficeSource,
	isPdfSource,
	isTextSource,
} from "./classify-source";
import { loadFootageTranscripts } from "./existing-transcripts";
import { type PhotoFile, photoAlbumBlocks } from "./photo-albums";
import type {
	PipelineAgentSettings,
	PlannerGathered,
	PlannerSourceFile,
	PlannerTextBlock,
} from "./types";

/** The most the planner reads of one selected document. */
const PLANNER_DOCUMENT_MAX_BYTES = 100 * 1024 * 1024;

/**
 * A selected document's bytes. The address is on a pipeline's kit, which its
 * editors write, so it is read as a user's address: our own storage and links
 * this app signed as given, everything else (each redirect too) only at a
 * public address, and never more than {@link PLANNER_DOCUMENT_MAX_BYTES}
 * (lib/util/url-bytes.ts).
 */
async function readSelectedDocument(url: string): Promise<{ bytes: ArrayBuffer; contentType: string | null }> {
	return readTrustedOrPublicUrlBytes(url, isOwnDocumentAddress, { cap: PLANNER_DOCUMENT_MAX_BYTES, timeoutMs: 60_000 });
}

/**
 * The chosen files a run may use for this person: one that is somebody else's
 * (lib/media/named-files.ts) is left out, so nothing kept under its id gets into
 * the run. Throws when that cannot be read.
 */
async function filesOfTheirs(supabase: SupabaseService, userId: string | undefined, files: PlannerSourceFile[]): Promise<PlannerSourceFile[]> {
	const ids = [...new Set(files.map((file) => file.fileId).filter(Boolean))];
	if (!userId || ids.length === 0) return files;
	const standing = await fileStanding(supabase, userId, ids);
	return files.filter((file) => standing.get(file.fileId) !== "others");
}

export async function gatherPlannerSources(opts: {
	supabase: SupabaseService;
	pipelineId: string;
	selectedFiles: PlannerSourceFile[];
	agent: PipelineAgentSettings;
	fetchText?: (url: string) => Promise<string>;
	extractPdf?: (blob: Blob) => Promise<string>;
	/** Spreadsheet / Word / PowerPoint bytes → text; defaults to lib/doc-parse. */
	extractOffice?: (bytes: ArrayBuffer, file: PlannerSourceFile) => Promise<string>;
	checkDueRss?: boolean;
	userId?: string;
}): Promise<PlannerGathered> {
	const fetchText =
		opts.fetchText ??
		(async (url: string) => new TextDecoder().decode((await readSelectedDocument(url)).bytes));
	const extractPdf = opts.extractPdf ?? ((blob: Blob) => extractPdfText(blob));
	const extractOffice =
		opts.extractOffice ??
		(async (bytes: ArrayBuffer, file: PlannerSourceFile) => {
			const kind = officeKindOf(file.name, file.contentType);
			return kind ? officeFileToText(bytes, kind) : "";
		});

	const selectedFiles = await filesOfTheirs(opts.supabase, opts.userId, opts.selectedFiles);
	const footage = selectedFiles.filter(isFootageSource);
	const docs = selectedFiles.filter(isDocumentSource);
	const blocks: PlannerTextBlock[] = [];
	const ocrCandidates: PlannerSourceFile[] = [];

	if (opts.checkDueRss) {
		await checkDueRssFeeds(opts.supabase, opts.pipelineId);
		try {
			await checkDueWebsiteSources(opts.supabase, opts.pipelineId);
		} catch {
			// A website refresh must not cancel a wake that still has other sources.
		}
	}

	for (const file of docs) {
		if (!file.url) {
			if (isPdfSource(file)) ocrCandidates.push(file);
			continue;
		}
		try {
			if (isOfficeSource(file)) {
				const read = await readSelectedDocument(file.url).catch(() => null);
				if (!read) continue;
				const text = (await extractOffice(read.bytes, file)).trim();
				if (text) {
					blocks.push({
						id: file.fileId,
						kind: "text",
						title: file.name,
						text,
						url: file.url,
					});
				}
			} else if (isTextSource(file)) {
				const text = (await fetchText(file.url)).trim();
				if (text) {
					blocks.push({
						id: file.fileId,
						kind: "text",
						title: file.name,
						text,
						url: file.url,
					});
				}
			} else if (isPdfSource(file)) {
				const read = await readSelectedDocument(file.url).catch(() => null);
				if (!read) {
					ocrCandidates.push(file);
					continue;
				}
				const text = (await extractPdf(new Blob([read.bytes], { type: read.contentType || "application/pdf" }))).trim();
				if (text) {
					blocks.push({
						id: file.fileId,
						kind: "pdf",
						title: file.name,
						text,
						url: file.url,
					});
				} else {
					ocrCandidates.push(file);
				}
			}
		} catch {
			if (isPdfSource(file)) ocrCandidates.push(file);
		}
	}

	const partialTranscriptIds = await loadFootageTranscripts(
		opts.supabase,
		footage,
		blocks,
		{
			userId: opts.userId,
		},
	);

	let rssChecked = false;
	let rssError: string | undefined;
	try {
		const rssBlocks = await loadRssBlocks(
			opts.supabase,
			opts.pipelineId,
			opts.agent,
		);
		blocks.push(...rssBlocks);
		rssChecked = true;
	} catch (e) {
		rssError = e instanceof Error ? e.message : String(e);
	}

	let websiteChecked = false;
	let websiteError: string | undefined;
	try {
		const websiteBlocks = await loadWebsiteBlocks(
			opts.supabase,
			opts.pipelineId,
			new Set(selectedFiles.map((file) => file.fileId)),
		);
		blocks.push(...websiteBlocks);
		websiteChecked = true;
	} catch (e) {
		websiteError = e instanceof Error ? e.message : String(e);
	}

	const photoFiles: PhotoFile[] = selectedFiles
		.filter(isImageSource)
		.filter((f): f is PhotoFile => !!f.url);
	const kitImages = photoFiles.map((f) => f.url);
	if (kitImages.length > 0) {
		for (const block of blocks) {
			if (!block.imageUrls?.length) block.imageUrls = kitImages;
		}
	}
	if (photoFiles.length > 0) {
		let vision: import("@/lib/source/vision/types").VisionFileStatus[] = [];
		if (opts.userId) {
			try {
				const { listVisionStatuses } = await import(
					"@/lib/source/vision/queries"
				);
				vision = await listVisionStatuses(
					opts.supabase,
					opts.userId,
					photoFiles.map((f) => ({
						provider: f.provider ?? "file",
						fileId: f.fileId,
					})),
				);
			} catch {
				vision = [];
			}
		}
		blocks.push(...photoAlbumBlocks(photoFiles, vision));
	}

	return {
		notes: opts.agent.notes ?? "",
		blocks: newestFirst(blocks),
		partialTranscriptIds,
		footage,
		ocrCandidates,
		rssChecked,
		rssError,
		websiteChecked,
		websiteError,
	};
}

async function loadRssBlocks(
	supabase: SupabaseService,
	pipelineId: string,
	agent: PipelineAgentSettings,
): Promise<PlannerTextBlock[]> {
	const { data: feeds, error: feedErr } = await supabase
		.from("pipeline_rss_feeds")
		.select("id")
		.eq("pipeline_id", pipelineId);
	if (feedErr) throw new Error(feedErr.message);
	const feedIds = (feeds ?? []).map((f) => f.id as string);
	if (feedIds.length === 0) return [];

	const { data: items, error } = await supabase
		.from("pipeline_rss_items")
		.select(
			"id, feed_id, title, body_text, item_url, published_at, enclosure_url, hosted_url, status",
		)
		.in("feed_id", feedIds)
		.eq("status", "ingested")
		.order("published_at", { ascending: false })
		.limit(40);
	if (error) throw new Error(error.message);

	const planned = new Set(agent.plannedItemIds ?? []);
	const since = agent.lastWakeAt ? Date.parse(agent.lastWakeAt) : 0;
	const out: PlannerTextBlock[] = [];
	for (const row of items ?? []) {
		const id = String(row.id);
		if (planned.has(id)) continue;
		const published = Date.parse(String(row.published_at ?? ""));
		if (since && Number.isFinite(published) && published <= since) continue;
		const text = typeof row.body_text === "string" ? row.body_text.trim() : "";
		const title = (row.title as string) || "RSS item";
		if (!text && !row.enclosure_url && !row.hosted_url) continue;
		out.push({
			id,
			kind: "rss",
			title,
			text: text || title,
			url: (row.item_url as string) || undefined,
			publishedAt: (row.published_at as string) || undefined,
			enclosureUrl:
				(row.hosted_url as string) ||
				(row.enclosure_url as string) ||
				undefined,
		});
	}
	return out;
}

async function loadWebsiteBlocks(
	supabase: SupabaseService,
	pipelineId: string,
	selectedFileIds: ReadonlySet<string>,
): Promise<PlannerTextBlock[]> {
	const { data: sources, error: sourceErr } = await supabase
		.from("pipeline_website_sources")
		.select("id")
		.eq("pipeline_id", pipelineId);
	if (sourceErr) throw new Error(sourceErr.message);
	const sourceIds = (sources ?? []).map((s) => s.id as string);
	if (sourceIds.length === 0) return [];

	const { data: pages, error } = await supabase
		.from("pipeline_website_pages")
		.select("id, title, body_text, url, status, assets")
		.in("source_id", sourceIds)
		.in("status", ["ingested", "failed"])
		.order("created_at", { ascending: true })
		.limit(40);
	if (error) throw new Error(error.message);

	const out: PlannerTextBlock[] = [];
	for (const row of pages ?? []) {
		const assets = asWebsiteAssets(row.assets);
		const imageUrls = assets
			.filter((a) => a.kind === "image" && a.hostedUrl)
			.map((a) => a.hostedUrl as string);
		const video = assets.find((a) => a.kind === "video" && a.hostedUrl);
		const audio = assets.find((a) => a.kind === "audio" && a.hostedUrl);
		const text = typeof row.body_text === "string" ? row.body_text.trim() : "";
		const pageId = String(row.id);
		if (
			!websitePageReadable({
				status: String(row.status ?? ""),
				hasStoredContent: Boolean(text) || assets.length > 0,
				pageId,
				selectedFileIds,
			})
		) {
			continue;
		}
		const title = (row.title as string) || "Web page";
		const enclosureUrl =
			video?.hostedUrl ||
			(text.length < 200 ? audio?.hostedUrl : null) ||
			undefined;
		if (!text && imageUrls.length === 0 && !enclosureUrl) continue;
		out.push({
			id: pageId,
			kind: "website",
			title,
			text: text || title,
			url: (row.url as string) || undefined,
			imageUrls: imageUrls.length > 0 ? imageUrls : undefined,
			enclosureUrl,
		});
	}
	return out;
}

async function checkDueRssFeeds(
	supabase: SupabaseService,
	pipelineId: string,
): Promise<void> {
	const { data: feeds } = await supabase
		.from("pipeline_rss_feeds")
		.select("id, paused_at")
		.eq("pipeline_id", pipelineId);
	for (const row of feeds ?? []) {
		if (row.paused_at) continue;
		try {
			const feed = await loadFeed(supabase, String(row.id));
			if (!feed || feed.paused_at) continue;
			await discoverFeed(supabase, feed, {
					countTowardDaily: true,
			});
		} catch {
			// Poll failures must not cancel a wake that still has PDFs/transcripts.
		}
	}
}
