/**
 * Attach a website to another pipeline by copying it. The original pipeline
 * keeps its own copy and its own page selection.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { filesFromPages } from "./ingest";
import { selectWebsiteFiles } from "./kit";
import { loadWebsitePages, loadWebsiteSource } from "./sources";
import type { WebsiteSourceRow } from "./types";
import { WebsiteSourceError } from "./urls";

export async function attachWebsiteToPipeline(
	supabase: SupabaseClient,
	source: WebsiteSourceRow,
	destPipelineId: string,
): Promise<WebsiteSourceRow> {
	if (source.pipeline_id === destPipelineId) return source;
	const { data: clash } = await supabase
		.from("pipeline_website_sources")
		.select("id")
		.eq("pipeline_id", destPipelineId)
		.eq("url", source.url)
		.maybeSingle();
	if (clash?.id) {
		const existing = await loadWebsiteSource(supabase, clash.id as string);
		if (existing) return existing;
	}
	const { data, error } = await supabase
		.from("pipeline_website_sources")
		.insert(
			{
				pipeline_id: destPipelineId,
				user_id: source.user_id,
				url: source.url,
				title: source.title,
				mode: source.mode,
				kit_scope: "pipeline",
				etag: source.etag,
				last_modified: source.last_modified,
				last_checked_at: source.last_checked_at,
				last_fetch_via: source.last_fetch_via,
				last_error: source.last_error,
				script_rendered: source.script_rendered,
			},
		)
		.select("*")
		.single();
	if (error) throw new WebsiteSourceError(error.message, 500);
	const copy = data as WebsiteSourceRow;
	const pages = await loadWebsitePages(supabase, source.id);
	if (pages.length > 0) {
		const { error: pageError } = await supabase
			.from("pipeline_website_pages")
			.insert(
				pages.map((page) => ({
					source_id: copy.id,
					url: page.url,
					title: page.title,
					body_text: page.body_text,
					content_hash: page.content_hash,
					etag: page.etag,
					last_modified: page.last_modified,
					status: page.status,
					error: page.error,
					script_rendered: page.script_rendered,
					assets: page.assets,
				})),
			);
		if (pageError) throw new WebsiteSourceError(pageError.message, 500);
	}
	const copied = await loadWebsitePages(supabase, copy.id);
	await selectWebsiteFiles(supabase, {
		pipelineId: destPipelineId,
		files: filesFromPages(copy.id, copied),
	});
	return copy;
}
