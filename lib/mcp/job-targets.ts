/**
 * What a finished job writes besides its own row, and whether its account may. The job names those things in its
 * arguments: the avatar a description is for, the pipeline its looks go on, the review item a check was made of, the
 * person the next step is for. Arguments can come from a page or an AI app, so a name proves nothing. Both job routes
 * take out what the job's account may not write before they save a result (app/api/worker/jobs, app/api/mcp/jobs).
 *
 * A scene's take is asked about where it is written, `jobMayWriteTake` in lib/storyline/access.ts.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { getAvatarMembership } from "@/lib/avatar/access";
import { APPEARANCE_JOB_AVATAR_ARG } from "@/lib/avatar/appearance";
import { CALENDAR_STEP_ARG } from "@/lib/avatar/calendar-run";
import { AVATAR_LOOKS_JOB_ARG } from "@/lib/avatar/looks";
import { parsePipelineAvatars } from "@/lib/avatar/types";
import { getPipelineMembership, mayEditPipeline, roleSatisfies } from "@/lib/pipeline/access";
import { LOOKS_THEN_ARG } from "@/lib/pipeline/agent/avatar-look-wake";
import { LOOK_COMPOSE_JOB_ARG, LOOK_PLATE_JOB_ARG } from "@/lib/pipeline/agent/look-compose-sync";
import { askedAgain } from "@/lib/supabase/ask-again";

interface Target {
	userId?: string;
	avatarId?: string;
	pipelineId?: string;
	queueItemId?: string;
	/** The pipeline whose run asked about the avatar. Nothing is written on it. */
	runOf?: string;
}

const id = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
const named = (value: unknown): Target => {
	const o = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
	return { userId: id(o.userId), avatarId: id(o.avatarId), pipelineId: id(o.pipelineId) };
};

/** Each argument that names something a finish writes, and what it names. */
const TARGETS: Record<string, (value: unknown) => Target> = {
	queueItemId: (v) => ({ queueItemId: id(v) }),
	[APPEARANCE_JOB_AVATAR_ARG]: (v) => ({ avatarId: id(v) }),
	[AVATAR_LOOKS_JOB_ARG]: (v) => ({ avatarId: named(v).avatarId, runOf: named(v).pipelineId }),
	[LOOKS_THEN_ARG]: named,
	[LOOK_PLATE_JOB_ARG]: named,
	[LOOK_COMPOSE_JOB_ARG]: named,
	[CALENDAR_STEP_ARG]: named,
};

/** An avatar of a pipeline the account may change: the pipeline's owner may open it, or one of its editors put their own there. */
async function isPipelinesAvatar(supabase: SupabaseClient, pipelineId: string, avatarId: string, userId: string): Promise<boolean> {
	const member = await getPipelineMembership(supabase, pipelineId, userId);
	if (!member || !roleSatisfies(member.role, "editor")) return false;
	if (await getAvatarMembership(supabase, avatarId, member.ownerId)) return true;
	const { data: pipeline } = await supabase.from("pipeline_configs").select("generation_settings").eq("id", pipelineId).maybeSingle();
	if (!parsePipelineAvatars((pipeline?.generation_settings as Record<string, unknown> | null)?.avatars).avatarIds.includes(avatarId)) return false;
	const { data: avatar } = await supabase.from("user_avatars").select("user_id").eq("id", avatarId).maybeSingle();
	return Boolean(avatar?.user_id) && (await mayEditPipeline(supabase, pipelineId, String(avatar?.user_id)));
}

async function mayWrite(supabase: SupabaseClient, userId: string, target: Target): Promise<boolean> {
	if (!userId || (target.userId && target.userId !== userId)) return false;
	const member = target.pipelineId ? await getPipelineMembership(supabase, target.pipelineId, userId) : null;
	if (target.pipelineId && (!member || !roleSatisfies(member.role, "editor"))) return false;
	if (target.avatarId) {
		// Theirs, shared with them, or an avatar of the pipeline they edit.
		const pipelineId = target.pipelineId ?? target.runOf;
		const theirs = await getAvatarMembership(supabase, target.avatarId, userId);
		if (!theirs && !(pipelineId && (await isPipelinesAvatar(supabase, pipelineId, target.avatarId, userId)))) return false;
	}
	if (target.queueItemId) {
		const { data: item } = await supabase.from("pipeline_queue").select("user_id, pipeline_id").eq("id", target.queueItemId).maybeSingle();
		if (!item) return false;
		// Whoever may open the pipeline may have its videos checked (queue_qc_render asks for the same).
		if (item.user_id !== userId && !(await getPipelineMembership(supabase, String(item.pipeline_id ?? ""), userId))) return false;
	}
	return true;
}

/** The job's arguments without the names of things its account may not write. The same object when there are none. */
export async function withOwnTargets(
	supabase: SupabaseClient,
	job: { id: string; userId: string; args: Record<string, unknown> },
): Promise<Record<string, unknown>> {
	let args = job.args;
	const next = named(job.args[LOOKS_THEN_ARG]);
	for (const [key, read] of Object.entries(TARGETS)) {
		if (job.args[key] == null) continue;
		const target = read(job.args[key]);
		// A description says only which avatar it is for; the step after it says for which pipeline's run.
		if (target.avatarId && target.avatarId === next.avatarId) target.runOf ??= next.pipelineId;
		if (await askedAgain(() => mayWrite(supabase, job.userId, target))) continue;
		console.warn(`[jobs] ${job.id}: ${key} names something its account may not write`);
		const { [key]: _notTheirs, ...rest } = args;
		args = rest;
	}
	return args;
}
