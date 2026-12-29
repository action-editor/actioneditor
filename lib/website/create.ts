import type { SupabaseClient } from "@supabase/supabase-js";
import { RssFetchError } from "@/lib/rss/public-url";
import { discoverWebsitePages } from "./discover-pages";
import type { WebsiteIngestResult } from "./ingest";
import { NO_READER_FOR_WEBSITE, noWebsiteReader, ownMachineReader, type PageReader } from "./own-machine";
import { refreshWebsiteSource } from "./refresh";
import { createWebsiteSource, serializeWebsiteSource } from "./sources";
import type {
	WebsiteFetchVia,
	WebsiteMode,
	WebsiteSourceRow,
} from "./types";
import { canonicalPageUrl, resolveWebsitePageUrls } from "./urls";

export function pageUrlList(raw: unknown): string[] {
	if (Array.isArray(raw)) {
		return raw.map((v) => String(v ?? "").trim()).filter(Boolean);
	}
	if (typeof raw === "string") {
		return raw
			.split(/\n+/)
			.map((v) => v.trim())
			.filter(Boolean);
	}
	return [];
}

export function websiteModeFrom(raw: unknown): WebsiteMode {
	if (raw === "pages" || raw === "discover" || raw === "page") return raw;
	return "page";
}

export async function resolvePagesForAdd(
	rootUrl: string,
	mode: WebsiteMode,
	extras: string[] | undefined,
	read?: PageReader | null,
): Promise<{
	pageUrls: string[];
	title: string | null;
	scriptRendered: boolean;
}> {
	let list = extras ?? [];
	let title: string | null = null;
	let scriptRendered = false;
	if (mode === "discover" && extras == null) {
		// Finding a site's pages is reading the site: the editor finds them in
		// the tab and sends the list; with none sent, the owner's own machine.
		if (!read) throw new RssFetchError(NO_READER_FOR_WEBSITE, 409);
		const found = await discoverWebsitePages(rootUrl, read);
		title = found.title;
		scriptRendered = found.scriptRendered;
		const root = canonicalPageUrl(rootUrl);
		list = found.pages.map((p) => p.url).filter((url) => url !== root);
	}
	const pageUrls = resolveWebsitePageUrls(
		rootUrl,
		list,
		mode === "page" ? "page" : "pages",
	);
	return { pageUrls, title, scriptRendered };
}

/** Puts a website on a pipeline without reading it. */
export async function addWebsite(
	supabase: SupabaseClient,
	opts: { pipelineId: string; userId: string; url: string; title?: string | null; mode: WebsiteMode; pageUrls?: string[]; read?: PageReader | null },
): Promise<WebsiteSourceRow> {
	const resolved = await resolvePagesForAdd(opts.url, opts.mode, opts.pageUrls, opts.read);
	return createWebsiteSource(supabase, {
		pipelineId: opts.pipelineId,
		userId: opts.userId,
		url: resolved.pageUrls[0] ?? canonicalPageUrl(opts.url),
		title: opts.title || resolved.title,
		mode: opts.mode,
		pageUrls: resolved.pageUrls,
	});
}

export async function addAndRefreshWebsite(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		userId: string;
		url: string;
		title?: string | null;
		mode: WebsiteMode;
		pageUrls?: string[];
		/** The owner's own machine, when one is up (ownMachineReader). Left out, it is looked for. */
		read?: PageReader | null;
	},
): Promise<{
	source: WebsiteSourceRow;
	via: WebsiteFetchVia | "queued";
	result?: WebsiteIngestResult;
	error?: string;
}> {
	const needsReader = opts.mode === "discover" && opts.pageUrls == null;
	const read = needsReader
		? opts.read !== undefined
			? opts.read
			: await ownMachineReader(supabase, opts.userId)
		: null;
	if (needsReader && !read) throw new RssFetchError(await noWebsiteReader(supabase, opts.userId), 409);
	const source = await addWebsite(supabase, { ...opts, read });
	const refreshed = await refreshWebsiteSource(supabase, source, {
		waitForLocalMs: 20_000,
	});
	return {
		source,
		via: refreshed.via,
		result: refreshed.result,
		error: refreshed.error,
	};
}

export { serializeWebsiteSource };
