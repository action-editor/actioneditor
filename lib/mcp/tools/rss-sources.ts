import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import {
	createRssFeed,
	deleteRssFeed,
	RssFeedError,
	serializeFeed,
	updateRssFeed,
} from "@/lib/rss/feeds";
import { discoverFeed, loadFeed } from "@/lib/rss/poll";
import { assertPublicHttpUrl, RssFetchError } from "@/lib/rss/public-url";
import { RssScheduleError } from "@/lib/rss/schedule";
import {
	type McpToolContext,
	McpToolError,
	optBool,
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
	if (e instanceof RssFeedError) throw new McpToolError(e.message, e.status);
	if (e instanceof RssScheduleError) throw new McpToolError(e.message, 400);
	if (e instanceof RssFetchError) throw new McpToolError(e.message, e.status);
	throw new McpToolError(e instanceof Error ? e.message : String(e), 500);
}

const FEED_OUT = {
	type: "object",
	additionalProperties: true,
} as const;

export const rssSourceTools: ToolDef[] = [
	{
		name: "source_add_rss_feed",
		description:
			"Add an RSS or Atom feed as a pipeline source. One pipeline can have several feeds (max 10). Pass url plus optional cadence (daily|weekly|biweekly|monthly), timeSlots (HH:MM, 1–4, at least 6 hours apart), timezone, activeDays (0=Sun), monthDay (1–28), historyLimit (0–100, first sync only). The first check runs immediately in the owner's own idle Action Editor tab or desktop app; our servers do not read feeds, so with none open the feed is added and the check reports that. That tab or app also copies each item's media into the owner's storage. Later polls import new items only; unpause catch-up has no 100 cap.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				url: { type: "string" },
				title: { type: "string" },
				cadence: {
					type: "string",
					enum: ["daily", "weekly", "biweekly", "monthly"],
				},
				timeSlots: { type: "array", items: { type: "string" } },
				timezone: { type: "string" },
				activeDays: { type: "array", items: { type: "number" } },
				monthDay: { type: "number" },
				anchorAt: { type: "string" },
				historyLimit: { type: "number", default: 1 },
				maxFeedMb: { type: "number", description: "Largest feed read, in MB (default 50; 0 = no limit)." },
			},
			required: ["pipelineId", "url"],
		},
		outputSchema: {
			type: "object",
			properties: {
				feed: FEED_OUT,
				via: { type: "string" },
				result: { type: "object", additionalProperties: true },
			},
			required: ["feed"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const url = reqString(args, "url");
			try {
				assertPublicHttpUrl(url);
				const { membership } = await editorCtx(ctx, pipelineId);
				const feed = await createRssFeed(ctx.supabase, {
					pipelineId,
					userId: membership.ownerId,
					url,
					title: optString(args, "title"),
					body: args,
				});
				const discovered = await discoverFeed(ctx.supabase, feed, {
					waitForLocalMs: 12_000,
					countTowardDaily: false,
					catchUp: true,
				});
				if (discovered.error && !discovered.result) {
					throw new McpToolError(discovered.error, 502);
				}
				return {
					feed: serializeFeed(feed),
					via: discovered.via,
					result: discovered.result ?? null,
				};
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_list_rss_feeds",
		description:
			"List RSS/Atom feeds on a pipeline, with next due, paused, last fetch via, and item/pending counts.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { pipelineId: { type: "string" } },
			required: ["pipelineId"],
		},
		outputSchema: {
			type: "object",
			properties: {
				feeds: { type: "array", items: FEED_OUT },
			},
			required: ["feeds"],
		},
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			try {
				await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "viewer");
			} catch (e) {
				if (e instanceof PipelineAccessError) {
					throw new McpToolError(e.message, e.status);
				}
				throw e;
			}
			const { data: feeds, error } = await ctx.supabase
				.from("pipeline_rss_feeds")
				.select("*")
				.eq("pipeline_id", pipelineId)
				.order("created_at", { ascending: true });
			if (error) throw new McpToolError(error.message, 500);
			const ids = (feeds ?? []).map((f) => f.id as string);
			const pendingBy = new Map<string, number>();
			const totalBy = new Map<string, number>();
			if (ids.length) {
				const { data: items } = await ctx.supabase
					.from("pipeline_rss_items")
					.select("feed_id, status")
					.in("feed_id", ids);
				for (const item of items ?? []) {
					const id = item.feed_id as string;
					totalBy.set(id, (totalBy.get(id) ?? 0) + 1);
					if (item.status === "pending") {
						pendingBy.set(id, (pendingBy.get(id) ?? 0) + 1);
					}
				}
			}
			return {
				feeds: (feeds ?? []).map((f) =>
					serializeFeed(f as Parameters<typeof serializeFeed>[0], {
						pendingCount: pendingBy.get(f.id as string) ?? 0,
						itemCount: totalBy.get(f.id as string) ?? 0,
					}),
				),
			};
		},
	},
	{
		name: "source_update_rss_feed",
		description:
			"Partial update of an RSS feed: title, cadence/timeSlots/timezone/activeDays/monthDay, or paused. paused:true stops polling; paused:false requests an immediate catch-up of every new item since the last pull (no 100 cap) and resumes the schedule at the next future slot.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				feedId: { type: "string" },
				title: { type: "string" },
				cadence: {
					type: "string",
					enum: ["daily", "weekly", "biweekly", "monthly"],
				},
				timeSlots: { type: "array", items: { type: "string" } },
				timezone: { type: "string" },
				activeDays: { type: "array", items: { type: "number" } },
				monthDay: { type: "number" },
				anchorAt: { type: "string" },
				historyLimit: { type: "number" },
				maxFeedMb: { type: "number", description: "Largest feed read, in MB (default 50; 0 = no limit)." },
				paused: { type: "boolean" },
			},
			required: ["feedId"],
		},
		outputSchema: {
			type: "object",
			properties: { feed: FEED_OUT, via: { type: "string" } },
			required: ["feed"],
		},
		async handler(args, ctx) {
			const feedId = reqString(args, "feedId");
			try {
				const feed = await loadFeed(ctx.supabase, feedId);
				if (!feed) throw new McpToolError("Feed not found", 404);
				await editorCtx(ctx, feed.pipeline_id);
				const wasPaused = !!feed.paused_at;
				const next = await updateRssFeed(
					ctx.supabase,
					feed,
					args);
				let via: string | null = null;
				if (wasPaused && optBool(args, "paused") === false) {
					const discovered = await discoverFeed(ctx.supabase, next, {
						waitForLocalMs: 12_000,
						countTowardDaily: false,
						catchUp: true,
					});
					via = discovered.via;
					if (discovered.error && !discovered.result) {
						throw new McpToolError(discovered.error, 502);
					}
				}
				return { feed: serializeFeed(next), via };
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_delete_rss_feed",
		description:
			"Delete an RSS feed from a pipeline. Removes the subscription and item catalog and unselects rss:<feedId> keys from the kit. Hosted media copies in the project library stay.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { feedId: { type: "string" } },
			required: ["feedId"],
		},
		outputSchema: {
			type: "object",
			properties: { ok: { type: "boolean" } },
			required: ["ok"],
		},
		async handler(args, ctx) {
			const feedId = reqString(args, "feedId");
			try {
				const feed = await loadFeed(ctx.supabase, feedId);
				if (!feed) throw new McpToolError("Feed not found", 404);
				await editorCtx(ctx, feed.pipeline_id);
				await deleteRssFeed(ctx.supabase, feed);
				return { ok: true };
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_check_rss_feed",
		description:
			"Manually check an RSS feed now. The owner's own idle Action Editor tab or desktop app reads it (our servers do not read feeds); with none open the call says so. Enforces 4 checks/day and 6 hours between checks. Errors if the feed is paused — unpause first (that also catch-up-imports the gap).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { feedId: { type: "string" } },
			required: ["feedId"],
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
			const feedId = reqString(args, "feedId");
			try {
				const feed = await loadFeed(ctx.supabase, feedId);
				if (!feed) throw new McpToolError("Feed not found", 404);
				await editorCtx(ctx, feed.pipeline_id);
				if (feed.paused_at) throw new McpToolError("Feed is paused", 409);
				const discovered = await discoverFeed(ctx.supabase, feed, {
					waitForLocalMs: 12_000,
					countTowardDaily: true,
				});
				if (discovered.error && !discovered.result) {
					const status = discovered.error.includes("Wait") ||
						discovered.error.includes("Already")
						? 429
						: 502;
					throw new McpToolError(discovered.error, status);
				}
				return {
					ok: true,
					via: discovered.via,
					result: discovered.result ?? null,
				};
			} catch (e) {
				wrap(e);
			}
		},
	},
	{
		name: "source_get_rss_item",
		description:
			"Read one RSS item: full article body_text, media URL/status, title, and link.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				feedId: { type: "string" },
				itemId: { type: "string" },
			},
			required: ["feedId", "itemId"],
		},
		outputSchema: {
			type: "object",
			properties: { item: { type: "object", additionalProperties: true } },
			required: ["item"],
		},
		async handler(args, ctx) {
			const feedId = reqString(args, "feedId");
			const itemId = reqString(args, "itemId");
			try {
				const feed = await loadFeed(ctx.supabase, feedId);
				if (!feed) throw new McpToolError("Feed not found", 404);
				await assertPipelineAccess(
					ctx.supabase,
					feed.pipeline_id,
					ctx.userId,
					"viewer",
				);
				const { data, error } = await ctx.supabase
					.from("pipeline_rss_items")
					.select("*")
					.eq("feed_id", feedId)
					.eq("id", itemId)
					.maybeSingle();
				if (error) throw new McpToolError(error.message, 500);
				if (!data) throw new McpToolError("Item not found", 404);
				return {
					item: {
						id: data.id,
						guid: data.guid,
						title: data.title,
						itemUrl: data.item_url,
						publishedAt: data.published_at,
						enclosureUrl: data.enclosure_url,
						enclosureType: data.enclosure_type,
						status: data.status,
						skipReason: data.skip_reason,
						hostedUrl: data.hosted_url,
						mediaItemId: data.media_item_id,
						bodyText: data.body_text ?? "",
					},
				};
			} catch (e) {
				wrap(e);
			}
		},
	},
];
