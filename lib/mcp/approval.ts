/**
 * An AI app runs the same tools as the app's own buttons, so the tools that let a
 * clip out of review (queue_approve, queue_schedule, publish) ask who said yes.
 * Publish settings → After videos is the owner's rule:
 *
 * - "Leave in review": a person approves each clip. An AI app asks them and passes
 *   their yes on as `userApproved: true`; without it the clip stays in review.
 * - an automatic choice: an AI app may let out by itself what Auto post would, for
 *   the accounts Auto post is on for. The rest waits for a person here too.
 *
 * The app's own cards, a workflow's step and a plugin the person let post pass
 * `userApproved` as well: the person pressed the button, or set the step up.
 */

import { WORKFLOW_POST_ARG } from "@/lib/fleet/workflow-stamp";
import { whyItWaits } from "@/lib/pipeline/agent/auto-post";
import { autoPostSettings } from "@/lib/pipeline/agent/harvest";
import { notApprovedMessage, wasApproved } from "@/lib/pipeline/approval";
import { hasCaption } from "@/lib/posting/copy";
import { postKindOf } from "@/lib/posting/post-kind";
import type { DecidedRow } from "@/integrations/highlevel-workflows";
import { type JsonSchemaNode, type McpToolContext, McpToolError } from "./types";

/** The argument that carries the person's yes. */
export const USER_APPROVED: JsonSchemaNode = {
	type: "boolean",
	description: "true only when the user said yes to this clip going out. Needed for a clip in review, unless After videos is an automatic choice.",
};

/** The clip stays where it is until a person has approved it. `publish` tells it from other refusals by its class. */
export class ApprovalNeededError extends McpToolError {
	constructor(
		id: string,
		readonly why: string,
	) {
		super(notApprovedMessage(id, why), 409);
		this.name = "ApprovalNeededError";
	}
}

/** Throws ApprovalNeededError when this clip needs a person's yes and the caller has none. `row` is the whole queue row. */
export async function requireApproval(
	ctx: McpToolContext,
	row: Record<string, unknown>,
	said: { userApproved?: boolean; accountIds?: string[] },
): Promise<void> {
	if (said.userApproved || wasApproved(row)) return;
	const why = await whyNotByItself(ctx, row, said.accountIds ?? (row.selected_account_ids as string[] | null) ?? []);
	if (why) throw new ApprovalNeededError(String(row.id), why);
}

/**
 * The person's yes let this clip out: the HighLevel workflows that wait for an approval start. `row`: the clip as it was
 * before. Not when nobody was asked, and not for a clip a workflow's own step added and posts: a workflow that starts on
 * approvals and posts a link would start itself again with each one.
 */
export async function noteApproval(ctx: McpToolContext, row: Record<string, unknown>, args: Record<string, unknown>): Promise<void> {
	if (args.userApproved !== true || args[WORKFLOW_POST_ARG] === true || wasApproved(row)) return;
	const { noteQueueItemApproved } = await import("@/integrations/highlevel-workflows");
	await noteQueueItemApproved(ctx.supabase, row as unknown as DecidedRow, ctx.userId);
}

async function whyNotByItself(ctx: McpToolContext, row: Record<string, unknown>, accountIds: string[]): Promise<string | null> {
	if (!row.pipeline_id) return "it is in no pipeline whose After videos could let it out";
	const { data: pipeline } = await ctx.supabase.from("pipeline_configs").select("generation_settings").eq("id", row.pipeline_id as string).maybeSingle();
	const settings = autoPostSettings(pipeline?.generation_settings);
	const why = await whyItWaits(ctx.supabase, row, settings, { userIds: [ctx.userId, String(row.user_id)], written: hasCaption(row.social_meta) });
	// A picture or text has no check to wait for: Auto post takes videos only.
	if (why) return settings.on && !settings.paused && postKindOf(row) !== "video" ? "Auto post lets only videos out by itself" : why;
	return accountIds.every((id) => settings.accountIds.includes(id)) ? null : "Auto post is off for an account it would go to";
}
