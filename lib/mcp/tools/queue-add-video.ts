/**
 * lib/mcp/tools/queue-add-video.ts — Put a finished video into an account's
 * review queue (pipeline_queue, status "reviewing") with its title,
 * description and hashtags.
 *
 * For videos made away from the website: the desktop app's bundled editor and
 * the AWS editor machine render on their own computer, then send each video
 * here (after uploading it with source_upload_url + source_add_from_url, whose item.url it takes) so
 * the account's review, posting and auto-posting take over, through our
 * shared HighLevel or the user's own.
 */

import { resolvePipelineQueueActor, PipelineAccessError } from "@/lib/pipeline/access";
import { contentTitle, normalizeTagList } from "@/lib/social/copy-text";
import { writeCopy } from "@/lib/posting/copy";
import type { QueuePostKind } from "@/lib/posting/post-kind";
import { readFootageGaps } from "@/lib/render/gate";
import { type McpToolContext, type ToolDef, McpToolError, optString, reqString } from "../types";

/** The pipeline videos from a machine land in when none is named. */
export const DEVICE_PIPELINE_NAME = "From my computer";

/** Pure: the queue row for a video sent from a machine. */
export function deviceQueueRow(opts: {
	userId: string;
	pipelineId: string;
	videoUrl: string;
	title: string;
	description: string;
	hashtags: readonly string[];
	durationSec?: number;
	ratioId?: string;
	sourceName?: string;
	footageGaps?: unknown;
}): Record<string, unknown> {
	const gaps = readFootageGaps(opts.footageGaps);
	const tags = normalizeTagList([...opts.hashtags]);
	return {
		user_id: opts.userId,
		status: "reviewing",
		source_video_url: opts.videoUrl,
		source_video_name: opts.sourceName || DEVICE_PIPELINE_NAME,
		trimmed_video_url: opts.videoUrl,
		start_sec: 0,
		end_sec: opts.durationSec && opts.durationSec > 0 ? opts.durationSec : 0,
		clip_title: opts.title || null,
		suggested_platform: "all",
		// One entry for every network: each post falls back to the first platform's copy.
		social_meta: {
			source: "device",
			platforms: [{ platform: "all", title: contentTitle(opts.title), description: opts.description, tags }],
			...(opts.ratioId ? { reframe_ratio: opts.ratioId } : {}),
			...(gaps.length ? { render_check: { footageGaps: gaps } } : {}),
		},
		selected_account_ids: [],
		pipeline_id: opts.pipelineId,
	};
}

/** Pure: the queue row for a post made outside the editor: a video, an image (text optional) or text only (lib/posting/post-kind.ts). */
export function queuePostRow(opts: {
	userId: string;
	pipelineId: string;
	kind: QueuePostKind;
	mediaUrl?: string;
	title?: string;
	caption?: string;
	hashtags?: readonly string[];
}): Record<string, unknown> {
	const url = opts.kind === "text" ? "" : (opts.mediaUrl ?? "").trim();
	const title = (opts.title ?? "").trim();
	const caption = (opts.caption ?? "").trim();
	return {
		user_id: opts.userId,
		status: "reviewing",
		// NOT NULL: a text post stores "" and post_kind says "text".
		source_video_url: url,
		source_video_name: null,
		...(opts.kind === "video" ? { trimmed_video_url: url } : {}),
		start_sec: 0,
		end_sec: 0,
		clip_title: title || caption.split("\n")[0]?.slice(0, 100) || null,
		suggested_platform: "all",
		social_meta: writeCopy(
			{ source: "mcp", post_kind: opts.kind },
			{ general: { title: title || undefined, caption: caption || undefined, hashtags: normalizeTagList([...(opts.hashtags ?? [])]), by: "person" } },
		),
		selected_account_ids: [],
		pipeline_id: opts.pipelineId,
	};
}

/** Pure: a hosted https video address, not a local or data one. */
export function isHostedVideoUrl(url: string): boolean {
	try {
		const u = new URL(url);
		return u.protocol === "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
	} catch {
		return false;
	}
}

/** The pipeline a post from outside the website joins: the one named (editor access), else "From my computer", made if missing. */
async function targetPipeline(
	args: Record<string, unknown>,
	ctx: McpToolContext,
): Promise<{ pipelineId: string; pipelineName: string; userId: string }> {
	let pipelineId = optString(args, "pipelineId") ?? null;
	let pipelineName = "";
	let userId = ctx.userId;
	if (pipelineId) {
		try {
			userId = (await resolvePipelineQueueActor(ctx.supabase, pipelineId, ctx.userId, "editor")).effectiveUserId;
		} catch (e) {
			if (e instanceof PipelineAccessError) throw new McpToolError(e.message, e.status);
			throw e;
		}
		const { data } = await ctx.supabase.from("pipeline_configs").select("name").eq("id", pipelineId).maybeSingle();
		pipelineName = (data?.name as string | undefined) ?? "";
	} else {
		const { data: found } = await ctx.supabase
			.from("pipeline_configs")
			.select("id, name")
			.eq("user_id", ctx.userId)
			.eq("name", DEVICE_PIPELINE_NAME)
			.limit(1)
			.maybeSingle();
		if (found) {
			pipelineId = found.id as string;
		} else {
			const { data: last } = await ctx.supabase
				.from("pipeline_configs")
				.select("sort_order")
				.eq("user_id", ctx.userId)
				.order("sort_order", { ascending: false })
				.limit(1);
			const { data: made, error } = await ctx.supabase
				.from("pipeline_configs")
				.insert(
					{
						user_id: ctx.userId,
						name: DEVICE_PIPELINE_NAME,
						generation_settings: {},
						sort_order: ((last?.[0]?.sort_order as number) ?? -1) + 1,
					},
				)
				.select("id")
				.single();
			if (error || !made) throw new McpToolError(error?.message || "Could not make the pipeline", 500);
			pipelineId = made.id as string;
		}
		pipelineName = DEVICE_PIPELINE_NAME;
	}
	return { pipelineId: pipelineId as string, pipelineName, userId };
}

export const queueAddVideoTools: ToolDef[] = [
	{
		name: "queue_add_video",
		description:
			"Add a finished video to the review queue (To review) of one of the caller's pipelines, with its title, description and hashtags, so it can be approved, scheduled, auto-posted or posted now like any generated clip. For videos made outside the website (the desktop app, the AWS editor machine): first upload the MP4 with source_upload_url + source_add_from_url and pass the item.url it returns as videoUrl. Without pipelineId the video goes to the pipeline named \"From my computer\" (made if missing). Returns { item:{ id, status, pipeline_id }, pipelineId, pipelineName }. Then social_accounts_list and, once the user approves it, queue_approve / queue_schedule / queue_post_now.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				videoUrl: { type: "string", description: "Hosted https URL of the MP4 (fileUrl from source_add_from_url)." },
				title: { type: "string" },
				description: { type: "string" },
				hashtags: { type: "array", items: { type: "string" }, description: "With or without #." },
				pipelineId: { type: "string", description: "Optional: the pipeline whose review queue it joins. Editor access needed." },
				durationSec: { type: "number" },
				ratioId: { type: "string", description: "e.g. 9:16" },
				footageGaps: {
					type: "array",
					items: { type: "object", properties: { fromSec: { type: "number" }, toSec: { type: "number" } }, required: ["fromSec", "toSec"] },
					description: "Where the video has no footage; its card says so.",
				},
			},
			required: ["videoUrl"],
		},
		outputSchema: {
			type: "object",
			properties: {
				item: {
					type: "object",
					properties: { id: { type: "string" }, status: { type: "string" }, pipeline_id: { type: ["string", "null"] } },
					required: ["id", "status"],
				},
				pipelineId: { type: "string" },
				pipelineName: { type: "string" },
			},
			required: ["item", "pipelineId"],
		},
		async handler(args, ctx) {
			const videoUrl = reqString(args, "videoUrl");
			if (!isHostedVideoUrl(videoUrl)) throw new McpToolError("videoUrl must be a hosted https address (upload it first).", 400);
			const title = (optString(args, "title") ?? "").slice(0, 300);
			const description = (optString(args, "description") ?? "").slice(0, 5000);
			const hashtags = Array.isArray(args.hashtags)
				? (args.hashtags as unknown[]).filter((t): t is string => typeof t === "string").slice(0, 60)
				: [];
			const durationSec = typeof args.durationSec === "number" && Number.isFinite(args.durationSec) ? args.durationSec : undefined;
			const ratioId = optString(args, "ratioId") ?? undefined;

			const { pipelineId, pipelineName, userId } = await targetPipeline(args, ctx);

			const { data: item, error } = await ctx.supabase
				.from("pipeline_queue")
				.insert(
					deviceQueueRow({ userId, pipelineId, videoUrl, title, description, hashtags, durationSec, ratioId, footageGaps: args.footageGaps }),
				)
				.select("id, status, pipeline_id")
				.single();
			if (error || !item) throw new McpToolError(error?.message || "Could not add the video", 500);
			return { item, pipelineId, pipelineName };
		},
	},
	{
		name: "queue_add_post",
		description:
			"Add a post to the review queue (To review) of one of the caller's pipelines: kind 'video', 'image' (text optional) or 'text' (text only, no media). It waits there to be approved or rejected like a rendered clip; once approved it takes an Auto post slot, or use queue_schedule / queue_post_now. Media must be a hosted https address (upload with source_upload_url + source_add_from_url first, and pass its item.url). Text is saved as General; per platform or account text: queue_set_social_meta. Accounts that cannot take the kind are refused when posting (YouTube only takes video). Without pipelineId it goes to \"From my computer\". Returns { item:{ id, status, pipeline_id }, pipelineId, pipelineName, kind }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["video", "image", "text"] },
				mediaUrl: { type: "string", description: "Hosted https address of the video or image. Not for kind 'text'." },
				title: { type: "string" },
				caption: { type: "string", description: "The post's text. Required for kind 'text'." },
				hashtags: { type: "array", items: { type: "string" }, description: "With or without #." },
				pipelineId: { type: "string", description: "Optional: the pipeline whose review queue it joins. Editor access needed." },
			},
			required: ["kind"],
		},
		outputSchema: {
			type: "object",
			properties: {
				item: {
					type: "object",
					properties: { id: { type: "string" }, status: { type: "string" }, pipeline_id: { type: ["string", "null"] } },
					required: ["id", "status"],
				},
				pipelineId: { type: "string" },
				pipelineName: { type: "string" },
				kind: { type: "string" },
			},
			required: ["item", "pipelineId", "kind"],
		},
		async handler(args, ctx) {
			const kind = reqString(args, "kind") as QueuePostKind;
			if (kind !== "video" && kind !== "image" && kind !== "text") throw new McpToolError("kind must be video, image or text", 400);
			const mediaUrl = (optString(args, "mediaUrl") ?? "").trim();
			const caption = (optString(args, "caption") ?? "").slice(0, 5000);
			const title = (optString(args, "title") ?? "").slice(0, 300);
			if (kind === "text") {
				if (!caption.trim()) throw new McpToolError("A text post needs a caption.", 400);
			} else if (!isHostedVideoUrl(mediaUrl)) {
				throw new McpToolError(`mediaUrl must be a hosted https address of the ${kind} (upload it first with source_upload_url + source_add_from_url).`, 400);
			}
			const hashtags = Array.isArray(args.hashtags)
				? (args.hashtags as unknown[]).filter((t): t is string => typeof t === "string").slice(0, 60)
				: [];
			const { pipelineId, pipelineName, userId } = await targetPipeline(args, ctx);
			const { data: item, error } = await ctx.supabase
				.from("pipeline_queue")
				.insert(queuePostRow({ userId, pipelineId, kind, mediaUrl, title, caption, hashtags }))
				.select("id, status, pipeline_id")
				.single();
			if (error || !item) throw new McpToolError(error?.message || "Could not add the post", 500);
			return { item, pipelineId, pipelineName, kind };
		},
	},
];
