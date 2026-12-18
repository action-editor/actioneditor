/**
 * Support@-only tools for a public /social/[slug] plan.
 * They attach references. They do not save templates, export, or post.
 */

import { requireSupportAdmin } from "@/lib/livestream/admin";
import {
	applySocialOp,
	getSocialBoard,
	parseSocialId,
	type SocialBoardData,
} from "@/lib/social/board";
import { saveSocialBoard } from "@/lib/social/board-actions";
import {
	importSocialPlanToPipeline,
	publishPipelineAsSocialPlan,
	SocialPipelineError,
} from "@/lib/social/pipeline";
import {
	findSocialTemplateGroup,
	lookupSocialTemplates,
} from "@/lib/social/template-lookup";
import {
	McpToolError,
	optNumber,
	optString,
	reqString,
	type ToolDef,
} from "../types";

export const SOCIAL_PLAN_TOOLS = new Set([
	"social_plan_get",
	"social_plan_attach_template",
	"social_plan_find_templates",
	"social_plan_attach_template_group",
	"social_plan_attach_video",
	"social_plan_import_clip_ideas",
	"social_plan_add_account",
	"social_plan_import",
	"social_plan_from_pipeline",
]);

async function loadPlan(
	supabase: Parameters<typeof getSocialBoard>[0],
	slug: string,
) {
	const parsed = parseSocialId(slug);
	if (!parsed.ok) throw new McpToolError(parsed.error, 400);
	const row = await getSocialBoard(supabase, parsed.id);
	if (!row) throw new McpToolError("Plan not found", 404);
	return row;
}

async function writePlan(
	supabase: Parameters<typeof getSocialBoard>[0],
	id: string,
	data: SocialBoardData,
) {
	await saveSocialBoard(id, data);
	return getSocialBoard(supabase, id);
}

export const socialBoardTools: ToolDef[] = [
	{
		name: "social_plan_get",
		description:
			"Support@ only. Read one public social plan by slug (/social/<slug>): title, channels, sources, clips, and any export URL already stored on a clip.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { slug: { type: "string" } },
			required: ["slug"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const row = await loadPlan(ctx.supabase, reqString(args, "slug"));
			return { id: row.id, title: row.title, data: row.data };
		},
	},
	{
		name: "social_plan_attach_template",
		description:
			"Support@ only. Point a clip on a social plan at an existing template id. Does not rewrite the template.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string" },
				clipId: { type: "string" },
				templateId: { type: "string" },
			},
			required: ["slug", "clipId", "templateId"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const row = await loadPlan(ctx.supabase, reqString(args, "slug"));
			const applied = applySocialOp(
				row.data,
				{
					op: "setClipTemplate",
					clipId: reqString(args, "clipId"),
					templateId: reqString(args, "templateId"),
				},
				"editor",
			);
			if (!applied.ok) throw new McpToolError(applied.error, applied.status);
			return writePlan(ctx.supabase, row.id, applied.data);
		},
	},
	{
		name: "social_plan_find_templates",
		description:
			"Support@ only. Search this account's named editor templates and template groups. Use the ids with social_plan_attach_template or social_plan_attach_template_group. Does not create a template.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string" },
				query: { type: "string" },
			},
			required: ["slug", "query"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			await loadPlan(ctx.supabase, reqString(args, "slug"));
			return lookupSocialTemplates({
				userId: ctx.userId,
				query: reqString(args, "query"),
			});
		},
	},
	{
		name: "social_plan_attach_template_group",
		description:
			"Support@ only. Attach every aspect ratio from a template group onto one social clip. The group must already exist in the editor. Does not rewrite the templates.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string" },
				clipId: { type: "string" },
				pipelineId: { type: "string" },
				groupId: { type: "string" },
			},
			required: ["slug", "clipId", "pipelineId", "groupId"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const group = await findSocialTemplateGroup({
				userId: ctx.userId,
				pipelineId: reqString(args, "pipelineId"),
				groupId: reqString(args, "groupId"),
			});
			if (!group) {
				throw new McpToolError(
					"Template group not found. social_plan_find_templates searches by name.",
					404,
				);
			}
			const preferred =
				group.ratios.find((item) => item.ratio === "9:16") ?? group.ratios[0];
			const row = await loadPlan(ctx.supabase, reqString(args, "slug"));
			const applied = applySocialOp(
				row.data,
				{
					op: "setClipRatios",
					clipId: reqString(args, "clipId"),
					templateId: preferred.templateId,
					ratios: group.ratios,
				},
				"editor",
			);
			if (!applied.ok) throw new McpToolError(applied.error, applied.status);
			return writePlan(ctx.supabase, row.id, applied.data);
		},
	},
	{
		name: "social_plan_attach_video",
		description:
			"Support@ only. Add a video to a social plan by URL, or by an existing provider and file id. The file stays where it is.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string" },
				name: { type: "string" },
				url: { type: "string" },
				provider: { type: "string" },
				fileId: { type: "string" },
			},
			required: ["slug", "name", "url"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const row = await loadPlan(ctx.supabase, reqString(args, "slug"));
			const applied = applySocialOp(
				row.data,
				{
					op: "attachVideo",
					name: reqString(args, "name"),
					url: reqString(args, "url"),
					provider: optString(args, "provider"),
					fileId: optString(args, "fileId"),
				},
				"editor",
			);
			if (!applied.ok) throw new McpToolError(applied.error, applied.status);
			return writePlan(ctx.supabase, row.id, applied.data);
		},
	},
	{
		name: "social_plan_import_clip_ideas",
		description:
			"Support@ only. Copy clip ideas onto a social plan. Does not change the source file's clip analysis or mark ideas used.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string" },
				sourceId: { type: "string" },
				ideas: {
					type: "array",
					items: {
						type: "object",
						properties: {
							startSec: { type: "number" },
							endSec: { type: "number" },
							title: { type: "string" },
							reason: { type: "string" },
							score: { type: "number" },
						},
					},
				},
			},
			required: ["slug", "sourceId", "ideas"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const row = await loadPlan(ctx.supabase, reqString(args, "slug"));
			const sourceId = reqString(args, "sourceId");
			const raw = args.ideas;
			if (!Array.isArray(raw))
				throw new McpToolError("ideas must be an array", 400);
			const ideas = raw.map((idea) => {
				const rowIdea = (idea ?? {}) as Record<string, unknown>;
				return {
					sourceId,
					startSec: optNumber(rowIdea, "startSec") ?? 0,
					endSec: optNumber(rowIdea, "endSec") ?? 0,
					title: optString(rowIdea, "title"),
					reason: optString(rowIdea, "reason"),
					score: optNumber(rowIdea, "score"),
				};
			});
			const applied = applySocialOp(
				row.data,
				{ op: "importClipIdeas", ideas },
				"editor",
			);
			if (!applied.ok) throw new McpToolError(applied.error, applied.status);
			return writePlan(ctx.supabase, row.id, applied.data);
		},
	},
	{
		name: "social_plan_add_account",
		description:
			"Support@ only. Add a social account to a plan. Pass connectionId when it is already connected. Omit it for an account that is not connected yet. Does not start a login and does not insert a connection row.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				slug: { type: "string" },
				displayName: { type: "string" },
				platform: { type: "string" },
				connectionId: { type: "string" },
				profileUrl: { type: "string" },
			},
			required: ["slug", "displayName", "platform"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const row = await loadPlan(ctx.supabase, reqString(args, "slug"));
			const applied = applySocialOp(
				row.data,
				{
					op: "addChannel",
					displayName: reqString(args, "displayName"),
					platform: reqString(args, "platform"),
					connectionId: optString(args, "connectionId"),
					profileUrl: optString(args, "profileUrl"),
				},
				"editor",
			);
			if (!applied.ok) throw new McpToolError(applied.error, applied.status);
			return writePlan(ctx.supabase, row.id, applied.data);
		},
	},
	{
		name: "social_plan_import",
		description:
			"Support@ only. Add a social plan to this account as a pipeline: sources, clip ideas, brand, link, and call to action. A second call updates that pipeline.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { slug: { type: "string" } },
			required: ["slug"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			const row = await loadPlan(ctx.supabase, reqString(args, "slug"));
			try {
				return await importSocialPlanToPipeline({
					userId: ctx.userId,
					slug: row.id,
					title: row.title,
					data: row.data,
				});
			} catch (err) {
				throw pipelineToolError(err);
			}
		},
	},
	{
		name: "social_plan_from_pipeline",
		description:
			"Support@ only. Turn a pipeline into its one social plan. Pass the pipeline id, the plan slug (the /social/ URL), and an optional title. A pipeline keeps a single link. A different slug renames that plan. The letter and comments stay.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				slug: { type: "string" },
				title: { type: "string" },
			},
			required: ["pipelineId", "slug"],
		},
		async handler(args, ctx) {
			await requireSupportAdmin(ctx);
			try {
				return await publishPipelineAsSocialPlan({
					userId: ctx.userId,
					pipelineId: reqString(args, "pipelineId"),
					slug: reqString(args, "slug"),
					title: optString(args, "title"),
				});
			} catch (err) {
				throw pipelineToolError(err);
			}
		},
	},
];

function pipelineToolError(err: unknown): McpToolError {
	if (err instanceof McpToolError) return err;
	const status = err instanceof SocialPipelineError ? err.status : 400;
	const message = err instanceof Error ? err.message : "Pipeline plan failed";
	return new McpToolError(message, status);
}
