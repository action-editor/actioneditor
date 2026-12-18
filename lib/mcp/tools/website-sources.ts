import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import { assertPublicHttpUrl, RssFetchError } from "@/lib/rss/public-url";
import {
	addAndRefreshWebsite,
	pageUrlList,
	websiteModeFrom,
} from "@/lib/website/create";
import { refreshWebsiteSource } from "@/lib/website/refresh";
import {
	deleteWebsiteSource,
	loadWebsitePages,
	loadWebsiteSource,
	replaceWebsitePageList,
	serializeWebsitePage,
	serializeWebsiteSource,
	updateWebsiteSource,
} from "@/lib/website/sources";
import { resolveWebsitePageUrls, WebsiteSourceError } from "@/lib/website/urls";
import {
	type McpToolContext,
	McpToolError,
	optString,
	reqString,
	type ToolDef,
} from "../types";

async function editorCtx(ctx: McpToolContext, pipelineId: string) {
	try {
		const membership = await assertPipelineAccess(
			ctx.supabase,
			pipelineId,
			ctx.userId,
			"editor",
		);
		return {
			membership,
		};
	} catch (e) {
		if (e instanceof PipelineAccessError) {
			throw new McpToolError(e.message, e.status);
		}
		throw e;
	}
}

function wrap(e: unknown): never {
	if (e instanceof McpToolError) throw e;
	if (e instanceof WebsiteSourceError)
		throw new McpToolError(e.message, e.status);
	if (e instanceof RssFetchError) throw new McpToolError(e.message, e.status);
	throw new McpToolError(e instanceof Error ? e.message : String(e), 500);
}

const SOURCE_OUT = { type: "object", additionalProperties: true } as const;

export const websiteSourceTools: ToolDef[] = [
	{
		name: "source_add_website",
		description:
			"Add a website as a pipeline source. Pass url plus optional mode (page|pages|discover), pageUrls (same-site paths or URLs, max 20) and title. mode page ingests that URL only. mode pages ingests the root plus pageUrls. mode discover with no pageUrls reads same-site links and sitemap.xml (cap 20). Text, images, video, and audio are stored like other sources and the next planner wake turns pages into template groups. Our servers read no website: the owner's idle Action Editor tab or desktop app reads the pages and copies their media into the owner's storage, and their own Hugging Face machine reads what a tab cannot; with none of those up the website is added and the call says so.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				url: { type: "string" },
				title: { type: "string" },
				mode: { type: "string", enum: ["page", "pages", "discover"] },
				pageUrls: { type: "array", items: { type: "string" } },
			},
			required: ["pipelineId", "url"],
		},
		outputSchema: {
			type: "object",
			properties: {
				website: SOURCE_OUT,
				via: { type: "string" },
				result: { type: "object", additionalProperties: true },
			},
			required: ["website"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const url = reqString(args, "url");
			try {
				assertPublicHttpUrl(url);
				const { membership } = await editorCtx(
					ctx,
					pipelineId,
				);
				const added = await addAndRefreshWebsite(ctx.supabase, {
					pipelineId,
					userId: membership.ownerId,
					url,
					title: optString(args, "title"),
					mode: websiteModeFrom(args.mode),
					pageUrls:
						args.pageUrls == null ? undefined : pageUrlList(args.pageUrls),
				});
				if (added.error && !added.result) {
					throw new McpToolError(added.error, 502);
				}
				const latest =
					(await loadWebsiteSource(ctx.supabase, added.source.id)) ??
					added.source;
				return {
					website: serializeWebsiteSource(latest),
					via: added.via,
					result: added.result ?? null,
				};
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_list_websites",
		description:
			"List website sources on a pipeline, with page counts, last fetch via (browser, or worker for the owner's own machine), and any script-rendered warning.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { pipelineId: { type: "string" } },
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: { websites: { type: "array", items: SOURCE_OUT } },
			required: ["websites"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			try {
				await assertPipelineAccess(
					ctx.supabase,
					pipelineId,
					ctx.userId,
					"viewer",
				);
			} catch (e) {
				if (e instanceof PipelineAccessError) {
					throw new McpToolError(e.message, e.status);
				}
				throw e;
			}
			const { data: sources, error } = await ctx.supabase
				.from("pipeline_website_sources")
				.select("*")
				.eq("pipeline_id", pipelineId)
				.order("created_at", { ascending: true });
			if (error) throw new McpToolError(error.message, 500);
			const ids = (sources ?? []).map((s) => s.id as string);
			const pendingBy = new Map<string, number>();
			const totalBy = new Map<string, number>();
			if (ids.length) {
				const { data: pages } = await ctx.supabase
					.from("pipeline_website_pages")
					.select("source_id, status")
					.in("source_id", ids);
				for (const page of pages ?? []) {
					const id = page.source_id as string;
					totalBy.set(id, (totalBy.get(id) ?? 0) + 1);
					if (page.status === "pending") {
						pendingBy.set(id, (pendingBy.get(id) ?? 0) + 1);
					}
				}
			}
			return {
				websites: (sources ?? []).map((row) =>
					serializeWebsiteSource(
						row as Parameters<typeof serializeWebsiteSource>[0],
						{
							pendingCount: pendingBy.get(row.id as string) ?? 0,
							pageCount: totalBy.get(row.id as string) ?? 0,
						},
					),
				),
			};
		},
	},
	{
		name: "source_set_website_pages",
		description:
			"Replace the page list on a website source. pageUrls are paths or absolute URLs on the same site as the root (max 20, including the root). Pass mode page to keep only the root. Refreshes immediately.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				sourceId: { type: "string" },
				pageUrls: { type: "array", items: { type: "string" } },
				mode: { type: "string", enum: ["page", "pages", "discover"] },
				title: { type: "string" },
			},
			required: ["sourceId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				website: SOURCE_OUT,
				via: { type: "string" },
				result: { type: "object", additionalProperties: true },
			},
			required: ["website"],
		},
		async handler(args, ctx) {
			const sourceId = reqString(args, "sourceId");
			try {
				const source = await loadWebsiteSource(ctx.supabase, sourceId);
				if (!source) throw new McpToolError("Website not found", 404);
				await editorCtx(ctx, source.pipeline_id);
				const next = await updateWebsiteSource(
					ctx.supabase,
					source,
					args);
				const mode = websiteModeFrom(args.mode ?? next.mode);
				const urls = resolveWebsitePageUrls(
					next.url,
					pageUrlList(args.pageUrls),
					mode === "page" ? "page" : "pages",
				);
				await replaceWebsitePageList(ctx.supabase, next, urls);
				const refreshed = await refreshWebsiteSource(ctx.supabase, next, {
					waitForLocalMs: 20_000,
				});
				if (refreshed.error && !refreshed.result) {
					throw new McpToolError(refreshed.error, 502);
				}
				const latest = (await loadWebsiteSource(ctx.supabase, next.id)) ?? next;
				return {
					website: serializeWebsiteSource(latest),
					via: refreshed.via,
					result: refreshed.result ?? null,
				};
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_refresh_website",
		description:
			"Fetch the website's pages again: the owner's idle Action Editor tab or desktop app, then their own Hugging Face machine for what a tab cannot read (our servers read no website). The tab or desktop app copies new images, video, and audio into the owner's storage, and planner text is updated.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { sourceId: { type: "string" } },
			required: ["sourceId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				via: { type: "string" },
				result: { type: "object", additionalProperties: true },
			},
			required: ["ok"],
		},
		async handler(args, ctx) {
			const sourceId = reqString(args, "sourceId");
			try {
				const source = await loadWebsiteSource(ctx.supabase, sourceId);
				if (!source) throw new McpToolError("Website not found", 404);
				await editorCtx(ctx, source.pipeline_id);
				const refreshed = await refreshWebsiteSource(ctx.supabase, source, {
					waitForLocalMs: 20_000,
				});
				if (refreshed.error && !refreshed.result) {
					throw new McpToolError(refreshed.error, 502);
				}
				return {
					ok: true,
					via: refreshed.via,
					result: refreshed.result ?? null,
				};
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_delete_website",
		description:
			"Delete a website source from a pipeline. Removes the page catalog and unselects web:<sourceId> kit keys. Hosted media copies in the project library stay.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { sourceId: { type: "string" } },
			required: ["sourceId"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const sourceId = reqString(args, "sourceId");
			try {
				const source = await loadWebsiteSource(ctx.supabase, sourceId);
				if (!source) throw new McpToolError("Website not found", 404);
				await editorCtx(ctx, source.pipeline_id);
				await deleteWebsiteSource(ctx.supabase, source);
				return { ok: true };
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_get_website_page",
		description:
			"Read one website page: full body text, hosted image/video/audio URLs, title, and link.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				sourceId: { type: "string" },
				pageId: { type: "string" },
			},
			required: ["sourceId", "pageId"],
		},
		outputSchema: {
			type: "object",
			properties: { page: { type: "object", additionalProperties: true } },
			required: ["page"],
		},
		async handler(args, ctx) {
			const sourceId = reqString(args, "sourceId");
			const pageId = reqString(args, "pageId");
			try {
				const source = await loadWebsiteSource(ctx.supabase, sourceId);
				if (!source) throw new McpToolError("Website not found", 404);
				await assertPipelineAccess(
					ctx.supabase,
					source.pipeline_id,
					ctx.userId,
					"viewer",
				);
				const pages = await loadWebsitePages(ctx.supabase, sourceId);
				const page = pages.find((p) => p.id === pageId);
				if (!page) throw new McpToolError("Page not found", 404);
				return {
					page: {
						...serializeWebsitePage(page),
						bodyText: page.body_text ?? "",
					},
				};
			} catch (e) {
				wrap(e);
			}
		},
	},
];
