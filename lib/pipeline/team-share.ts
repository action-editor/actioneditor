/**
 * Sharing a pipeline with the owner's whole team (Team plan, `team_share`).
 *
 * `pipeline_configs.team_share_role` records the choice. Each teammate gets an
 * ordinary `pipeline_shares` row marked `via_team`, so every reader of
 * pipeline_shares (access checks, listings) works as it
 * does for one person. A share someone was given by hand is never touched:
 * team rows are added with ignore-on-conflict and only `via_team` rows are
 * changed or removed.
 *
 * Joining the team adds its team-shared pipelines; leaving removes them
 * ({@link reconcileTeamPipelineShares}). When the plan ends, shares stay.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { PipelineRole } from "@/lib/pipeline/access";
import { closeForeignNames } from "@/lib/pipeline/selection-names";
import { getTeamForOwner, getTeamMembership, listTeamMemberUserIds } from "@/lib/team/seats";

export type TeamShareRole = Exclude<PipelineRole, "owner">;

/** Share `pipelineId` with every seat at `role`, or stop with null. */
export async function setPipelineTeamShare(
	supabase: SupabaseClient,
	opts: { pipelineId: string; ownerId: string; role: TeamShareRole | null },
): Promise<{ members: number }> {
	const { pipelineId, ownerId, role } = opts;
	const { error } = await supabase
		.from("pipeline_configs")
		.update({ team_share_role: role })
		.eq("id", pipelineId)
		.eq("user_id", ownerId);
	if (error) throw new Error(`team share update failed: ${error.message}`);

	if (!role) {
		const { error: delError } = await supabase
			.from("pipeline_shares")
			.delete()
			.eq("pipeline_id", pipelineId)
			.eq("via_team", true);
		if (delError) throw new Error(`team share removal failed: ${delError.message}`);
		return { members: 0 };
	}

	const team = await getTeamForOwner(supabase, ownerId);
	const memberIds = team
		? (await listTeamMemberUserIds(supabase, team.id)).filter((id) => id !== ownerId)
		: [];
	if (memberIds.length > 0) {
		await closeForeignNames(supabase, [pipelineId]);
		const { error: insError } = await supabase.from("pipeline_shares").upsert(
			memberIds.map((user_id) => ({
				pipeline_id: pipelineId,
				user_id,
				role,
				added_by: ownerId,
				via_team: true,
			})),
			{ onConflict: "pipeline_id,user_id", ignoreDuplicates: true },
		);
		if (insError) throw new Error(`team share failed: ${insError.message}`);
	}
	// A role change reaches rows the team share already made.
	const { error: roleError } = await supabase
		.from("pipeline_shares")
		.update({ role })
		.eq("pipeline_id", pipelineId)
		.eq("via_team", true);
	if (roleError) throw new Error(`team share role update failed: ${roleError.message}`);
	return { members: memberIds.length };
}

/**
 * Bring `userId`'s team-made shares in line with the team they are on now:
 * add the owner's team-shared pipelines, drop team shares from any other.
 */
export async function reconcileTeamPipelineShares(
	supabase: SupabaseClient,
	userId: string,
): Promise<void> {
	const membership = await getTeamMembership(supabase, userId);
	const ownerId =
		membership && membership.team.owner_user_id !== userId ? membership.team.owner_user_id : null;

	let wanted: { id: string; team_share_role: TeamShareRole }[] = [];
	if (ownerId) {
		const { data, error } = await supabase
			.from("pipeline_configs")
			.select("id, team_share_role")
			.eq("user_id", ownerId)
			.not("team_share_role", "is", null);
		if (error) throw new Error(`team pipelines read failed: ${error.message}`);
		wanted = (data ?? []) as typeof wanted;
	}
	const wantedIds = new Set(wanted.map((p) => p.id));

	const { data: current, error: curError } = await supabase
		.from("pipeline_shares")
		.select("id, pipeline_id")
		.eq("user_id", userId)
		.eq("via_team", true);
	if (curError) throw new Error(`team shares read failed: ${curError.message}`);
	const stale = ((current ?? []) as { id: string; pipeline_id: string }[])
		.filter((s) => !wantedIds.has(s.pipeline_id))
		.map((s) => s.id);
	if (stale.length > 0) {
		const { error } = await supabase.from("pipeline_shares").delete().in("id", stale);
		if (error) throw new Error(`team share removal failed: ${error.message}`);
	}
	if (ownerId && wanted.length > 0) {
		const already = new Set(((current ?? []) as { pipeline_id: string }[]).map((s) => s.pipeline_id));
		await closeForeignNames(supabase, wanted.map((p) => p.id).filter((id) => !already.has(id)));
		const { error } = await supabase.from("pipeline_shares").upsert(
			wanted.map((p) => ({
				pipeline_id: p.id,
				user_id: userId,
				role: p.team_share_role,
				added_by: ownerId,
				via_team: true,
			})),
			{ onConflict: "pipeline_id,user_id", ignoreDuplicates: true },
		);
		if (error) throw new Error(`team share failed: ${error.message}`);
	}
}
