import type { SupabaseClient } from "@supabase/supabase-js";
import { unselectWebsiteSourceFromKits } from "./kit";
import {
	asWebsiteAssets,
	MAX_WEBSITES_PER_PIPELINE,
	type WebsiteAsset,
	type WebsiteMode,
	type WebsitePageRow,
	type WebsiteSourceRow,
	websiteMediaFileId,
} from "./types";
import { WebsiteSourceError } from "./urls";

export async function assertWebsiteCaps(
	supabase: SupabaseClient,
	pipelineId: string,
) {
	const { count } = await supabase
		.from("pipeline_website_sources")
		.select("id", { count: "exact", head: true })
		.eq("pipeline_id", pipelineId);
	if ((count ?? 0) >= MAX_WEBSITES_PER_PIPELINE) {
		throw new WebsiteSourceError(
			`This pipeline already has ${MAX_WEBSITES_PER_PIPELINE} websites`,
			400,
		);
	}
}

export async function loadWebsiteSource(
	supabase: SupabaseClient,
	sourceId: string,
): Promise<WebsiteSourceRow | null> {
	const { data, error } = await supabase
		.from("pipeline_website_sources")
		.select("*")
		.eq("id", sourceId)
		.maybeSingle();
	if (error || !data) return null;
	return data as WebsiteSourceRow;
}

export async function loadWebsitePages(
	supabase: SupabaseClient,
	sourceId: string,
): Promise<WebsitePageRow[]> {
	const { data, error } = await supabase
		.from("pipeline_website_pages")
		.select("*")
		.eq("source_id", sourceId)
		.order("created_at", { ascending: true });
	if (error) throw new WebsiteSourceError(error.message, 500);
	return (data ?? []).map(pageFromRow);
}

function pageFromRow(row: Record<string, unknown>): WebsitePageRow {
	return {
		id: String(row.id),
		source_id: String(row.source_id),
		url: String(row.url),
		title: (row.title as string | null) ?? null,
		body_text: (row.body_text as string | null) ?? null,
		content_hash: (row.content_hash as string | null) ?? null,
		etag: (row.etag as string | null) ?? null,
		last_modified: (row.last_modified as string | null) ?? null,
		status: (row.status as WebsitePageRow["status"]) ?? "pending",
		error: (row.error as string | null) ?? null,
		script_rendered: row.script_rendered === true,
		assets: asWebsiteAssets(row.assets),
	};
}

export async function createWebsiteSource(
	supabase: SupabaseClient,
	opts: {
		pipelineId: string;
		userId: string;
		url: string;
		title?: string | null;
		mode: WebsiteMode;
		pageUrls: string[];
	},
): Promise<WebsiteSourceRow> {
	await assertWebsiteCaps(supabase, opts.pipelineId);
	const now = new Date().toISOString();
	const { data, error } = await supabase
		.from("pipeline_website_sources")
		.insert(
			{
				pipeline_id: opts.pipelineId,
				user_id: opts.userId,
				url: opts.url,
				title: opts.title ?? null,
				mode: opts.mode,
				kit_scope: "pipeline",
			},
		)
		.select("*")
		.single();
	if (error) {
		if (error.code === "23505") {
			throw new WebsiteSourceError(
				"This website is already on the pipeline",
				409,
			);
		}
		throw new WebsiteSourceError(error.message, 500);
	}
	const source = data as WebsiteSourceRow;
	if (opts.pageUrls.length > 0) {
		const { error: pageError } = await supabase
			.from("pipeline_website_pages")
			.insert(
				opts.pageUrls.map((url) => ({
					source_id: source.id,
					url,
					status: "pending",
					updated_at: now,
				})),
			);
		if (pageError) throw new WebsiteSourceError(pageError.message, 500);
	}
	return source;
}

export async function replaceWebsitePageList(
	supabase: SupabaseClient,
	source: WebsiteSourceRow,
	pageUrls: string[],
): Promise<void> {
	const existing = await loadWebsitePages(supabase, source.id);
	const keep = new Set(pageUrls);
	const remove = existing.filter((p) => !keep.has(p.url));
	if (remove.length > 0) {
		const { error } = await supabase
			.from("pipeline_website_pages")
			.delete()
			.in(
				"id",
				remove.map((p) => p.id),
			);
		if (error) throw new WebsiteSourceError(error.message, 500);
	}
	const have = new Set(existing.map((p) => p.url));
	const add = pageUrls.filter((url) => !have.has(url));
	if (add.length > 0) {
		const now = new Date().toISOString();
		const { error } = await supabase.from("pipeline_website_pages").insert(
			add.map((url) => ({
				source_id: source.id,
				url,
				status: "pending",
				updated_at: now,
			})),
		);
		if (error) throw new WebsiteSourceError(error.message, 500);
	}
}

export async function updateWebsiteSource(
	supabase: SupabaseClient,
	source: WebsiteSourceRow,
	body: Record<string, unknown>,
): Promise<WebsiteSourceRow> {
	const patch: Record<string, unknown> = {
		updated_at: new Date().toISOString(),
	};
	if (typeof body.title === "string") patch.title = body.title.trim() || null;
	if (
		body.mode === "page" ||
		body.mode === "pages" ||
		body.mode === "discover"
	) {
		patch.mode = body.mode;
	}
	const { data, error } = await supabase
		.from("pipeline_website_sources")
		.update(patch)
		.eq("id", source.id)
		.select("*")
		.single();
	if (error) throw new WebsiteSourceError(error.message, 500);
	return data as WebsiteSourceRow;
}

export async function deleteWebsiteSource(
	supabase: SupabaseClient,
	source: WebsiteSourceRow,
): Promise<void> {
	await unselectWebsiteSourceFromKits(supabase, {
		pipelineId: source.pipeline_id,
		sourceId: source.id,
	});
	const { error } = await supabase
		.from("pipeline_website_sources")
		.delete()
		.eq("id", source.id);
	if (error) throw new WebsiteSourceError(error.message, 500);
}

export function serializeWebsiteSource(
	source: WebsiteSourceRow,
	extra?: { pageCount?: number; pendingCount?: number; onPipeline?: boolean },
) {
	return {
		id: source.id,
		pipelineId: source.pipeline_id,
		onPipeline: extra?.onPipeline !== false,
		url: source.url,
		title: source.title,
		mode: source.mode,
		lastCheckedAt: source.last_checked_at,
		lastFetchVia: source.last_fetch_via,
		lastError: source.last_error,
		scriptRendered: source.script_rendered === true,
		pageCount: extra?.pageCount ?? 0,
		pendingCount: extra?.pendingCount ?? 0,
	};
}

export function serializeWebsitePage(page: WebsitePageRow) {
	const text = (page.body_text ?? "").trim();
	return {
		id: page.id,
		url: page.url,
		title: page.title,
		status: page.status,
		error: page.error,
		scriptRendered: page.script_rendered,
		hasText: text.length > 0,
		bodyPreview: text.slice(0, 280),
		assets: page.assets.map((asset) =>
			serializeAsset(page.id, page.title, asset),
		),
	};
}

function serializeAsset(
	pageId: string,
	title: string | null,
	asset: WebsiteAsset,
) {
	return {
		fileId: websiteMediaFileId(pageId, asset.originalUrl),
		kind: asset.kind,
		originalUrl: asset.originalUrl,
		hostedUrl: asset.hostedUrl,
		contentType: asset.contentType,
		name: title || asset.kind,
	};
}
