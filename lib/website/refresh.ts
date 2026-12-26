/**
 * Read a website's pages. Our server reads none: the owner's idle tab or
 * desktop app does (lib/rss/tab-fetch.ts), and for what that could not read,
 * their own Hugging Face machine when one is up (./own-machine.ts). With
 * neither there, the refresh says so.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { hasIdleOwnerTab, JOB_NOT_FINISHED, waitForJob } from "@/lib/rss/poll";
import { ingestWebsitePages, type WebsiteIngestResult } from "./ingest";
import { NO_READER_FOR_WEBSITE, noWebsiteReader, type OwnMachineDeps, ownMachineReader, type PageReader, TAB_REFUSED_WEBSITE } from "./own-machine";
import { loadWebsitePages, loadWebsiteSource } from "./sources";
import type {
	WebsiteFetchVia,
	WebsitePageRow,
	WebsiteSourceRow,
} from "./types";

export async function enqueueLocalWebsitePoll(
	supabase: SupabaseClient,
	source: WebsiteSourceRow,
	pages: WebsitePageRow[],
): Promise<string | null> {
	const { data, error } = await supabase
		.from("mcp_jobs")
		.insert({
			user_id: source.user_id,
			tool: "website_poll_source",
			args: {
				sourceId: source.id,
				pages: pages.map((p) => ({
					url: p.url,
					etag: p.etag,
					lastModified: p.last_modified,
				})),
				// The owner's own tab or nothing: no box of ours is shown it.
				__tabOnly: true,
			},
			status: "pending",
		})
		.select("id")
		.single();
	if (error || !data) return null;
	return data.id as string;
}

/** The pages given, read by the owner's own machine and saved. A page it could not read keeps its error. */
export async function ownMachineRefreshWebsite(
	supabase: SupabaseClient,
	source: WebsiteSourceRow,
	pages: WebsitePageRow[],
	read: PageReader,
): Promise<WebsiteIngestResult> {
	const fetched: Array<{ url: string; html?: string; error?: string }> = [];
	for (const page of pages) {
		const html = await read(page.url);
		fetched.push(html ? { url: page.url, html } : { url: page.url, error: "Your own machine could not read this page" });
	}
	return ingestWebsitePages(supabase, { source, pages: fetched, via: "worker" });
}

export async function refreshWebsiteSource(
	supabase: SupabaseClient,
	source: WebsiteSourceRow,
	opts: { waitForLocalMs?: number; ownMachine?: OwnMachineDeps } = {},
): Promise<{
	via: WebsiteFetchVia | "queued";
	result?: WebsiteIngestResult;
	jobId?: string;
	error?: string;
}> {
	const pages = await loadWebsitePages(supabase, source.id);
	if (pages.length === 0) {
		return { via: "browser", error: "This website has no pages" };
	}

	let tabTried = false;
	let tabResult: WebsiteIngestResult | undefined;
	let jobId: string | undefined;
	if (await hasIdleOwnerTab(supabase, source.user_id)) {
		tabTried = true;
		jobId = (await enqueueLocalWebsitePoll(supabase, source, pages)) ?? undefined;
		if (jobId && !(opts.waitForLocalMs && opts.waitForLocalMs > 0)) {
			return { via: "queued", jobId };
		}
		if (jobId) {
			const waited = await waitForJob(supabase, jobId, opts.waitForLocalMs ?? 0);
			if (waited.ok) tabResult = waited.result as unknown as WebsiteIngestResult;
			// Still the tab's to finish: it saves the pages when it gets there.
			else if (waited.error === JOB_NOT_FINISHED) return { via: "queued", jobId };
		}
		if (tabResult && tabResult.failed === 0) {
			return { via: "browser", jobId, result: tabResult };
		}
	}

	// What the tab could not read (or all of it, with no tab): the owner's own machine.
	const read = await ownMachineReader(supabase, source.user_id, opts.ownMachine);
	if (!read) {
		if (tabResult) return { via: "browser", jobId, result: tabResult };
		// Their sleeping machine is started only for a check someone is waiting on, not for a pipeline agent's look.
		const error = opts.waitForLocalMs
			? await noWebsiteReader(supabase, source.user_id, tabTried, opts.ownMachine)
			: tabTried
				? TAB_REFUSED_WEBSITE
				: NO_READER_FOR_WEBSITE;
		await supabase
			.from("pipeline_website_sources")
			.update({ last_error: error, last_checked_at: new Date().toISOString(), updated_at: new Date().toISOString() })
			.eq("id", source.id);
		return { via: "browser", jobId, error };
	}
	const refused = tabResult ? new Set(tabResult.pages.filter((p) => p.failed).map((p) => p.url)) : null;
	const left = refused ? pages.filter((p) => refused.has(p.url)) : pages;
	try {
		const result = await ownMachineRefreshWebsite(supabase, source, left, read);
		const latest = await loadWebsiteSource(supabase, source.id);
		return { via: latest?.last_fetch_via ?? "worker", jobId, result };
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		await supabase
			.from("pipeline_website_sources")
			.update({
				last_error: message,
				last_fetch_via: "worker",
				last_checked_at: new Date().toISOString(),
				updated_at: new Date().toISOString(),
			})
			.eq("id", source.id);
		return { via: "worker", jobId, error: message };
	}
}

/** Agent wake: the pages are queued for the owner's tab, or read by their own machine. Failures must not cancel a wake that still has other sources. */
export async function checkDueWebsiteSources(
	supabase: SupabaseClient,
	pipelineId: string,
): Promise<void> {
	const { data } = await supabase
		.from("pipeline_website_sources")
		.select("id")
		.eq("pipeline_id", pipelineId);
	for (const row of data ?? []) {
		try {
			const source = await loadWebsiteSource(supabase, String(row.id));
			if (!source) continue;
			await refreshWebsiteSource(supabase, source);
		} catch {
			// Poll failures must not cancel a wake.
		}
	}
}
