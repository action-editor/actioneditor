/**
 * The plan page of a pipeline (/plan/<name>) for an AI app: what the pipeline's Plan link box does
 * (lib/pages/pipeline-plan.ts), but its password, which the person types themselves, and its end.
 */
import { connectPlan, disconnectPlan, PlanLinkError, pipelinePlan, renamePlanPage } from "@/lib/pages/pipeline-plan";
import { APPROVERS, VIDEO } from "@/lib/pages/plan-items";
import { type PlanPageChange, planOfPipeline, promotionPageId, updatePlanPage } from "@/lib/pages/plan-store";
import { assertPipelineAccess, PipelineAccessError } from "@/lib/pipeline/access";
import { siteUrl } from "@/lib/site/app-origin";
import type { ToolDef } from "../types";
import { McpToolError, optString, reqString } from "../types";

export const pipelinePlanLinkTools: ToolDef[] = [
	{
		name: "pipeline_plan_link",
		description:
			"The public page of a pipeline, where a client sees its videos, clip ideas and calendar, approves them and comments without an account. op get (default): its address, what was said of each video, the ideas on it to film and the links people left. connect: make the page called name, or give this pipeline a plan the person has under that name. rename: give the page another name; links with the old one go on leading to it. open and close: whether the link works for others. approvers: who may approve or ask for changes there. disconnect: the page stays its maker's, without the pipeline. An answer there never posts, schedules or deletes anything: read it here or in queue_list, then ask the person. Its password is set by the person, in the pipeline's Plan link box.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: { type: "string" },
				op: { type: "string", enum: ["get", "connect", "rename", "open", "close", "approvers", "disconnect"], default: "get" },
				name: { type: "string", description: "For connect and rename: the page is at /plan/<name>. 3 to 64 lowercase letters, numbers and dashes; whoever knows it can open the page, so end it with something hard to guess." },
				title: { type: "string", description: "For connect: the heading of a new page. Default: the pipeline's name." },
				approvers: { type: "string", enum: [...APPROVERS], description: "For approvers: anyone with the link (as a new page has it), the people the pipeline is shared with, or its owner alone. Only the owner changes it." },
			},
			required: ["pipelineId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const pipelineId = reqString(args, "pipelineId");
			const op = optString(args, "op") ?? "get";
			try {
				if (op === "connect") await connectPlan(ctx.supabase, ctx.userId, pipelineId, { plan: reqString(args, "name"), title: optString(args, "title") });
				if (op === "disconnect") await disconnectPlan(ctx.supabase, ctx.userId, pipelineId);
				if (op === "rename" || op === "open" || op === "close" || op === "approvers") {
					const approvers = APPROVERS.find((a) => a === args.approvers);
					if (op === "approvers" && !approvers) throw new McpToolError(`approvers is one of: ${APPROVERS.join(", ")}.`, 400);
					const change: PlanPageChange = op === "approvers" ? { approvers } : { on: op === "open" };
					await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, op === "approvers" ? "owner" : "editor");
					const name = await planOfPipeline(ctx.supabase, pipelineId);
					const pageId = name && (await promotionPageId(ctx.supabase, name));
					if (!pageId) throw new McpToolError("This pipeline has no plan page yet. Make one with op connect.", 404);
					if (op === "rename") await renamePlanPage(ctx.supabase, pageId, reqString(args, "name"));
					else await updatePlanPage(ctx.supabase, name, change);
				}
				const { plan, said, ideas, links, free } = await pipelinePlan(ctx.supabase, ctx.userId, pipelineId);
				if (!plan) return { plan: null, plansWithoutPipeline: free.map(({ id, title }) => ({ name: id, title })) };
				return {
					plan: { url: siteUrl(`/plan/${plan.name}`), name: plan.name, title: plan.title, open: plan.on, hasPassword: plan.hasPassword, approvers: plan.approvers },
					said: said.map(({ key, ...rest }) => ({ ...(key.startsWith(VIDEO) ? { queueId: key.slice(VIDEO.length) } : { clipIdea: true }), ...rest })),
					ideas,
					links: links.map(({ url, note, by, at }) => ({ url, note, by, at })),
				};
			} catch (err) {
				if (err instanceof PlanLinkError || err instanceof PipelineAccessError) throw new McpToolError(err.message, err.status);
				throw err;
			}
		},
	},
];
