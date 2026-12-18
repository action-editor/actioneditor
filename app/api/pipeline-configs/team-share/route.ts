import type { AppRequest } from "@/src/web/http";
import { getEntitlements, UpgradeRequiredError } from "@/lib/plan/entitlements-read";
import { grantsHaveFeature } from "@/lib/plan/grants";
import { setPipelineTeamShare } from "@/lib/pipeline/team-share";
import { getServiceSupabase } from "@/lib/supabase/service";
import { countTeamSeats, getTeamForOwner } from "@/lib/team/seats";
import { getCookieUserId } from "@/lib/auth/user-cookie";

/**
 * Share a pipeline with the owner's whole team (lib/pipeline/team-share.ts).
 *
 * GET /api/pipeline-configs/team-share?pipelineId=…
 *   → { role, available, seats } (owner only)
 * PUT /api/pipeline-configs/team-share  { pipelineId, role: "viewer" | "editor" | null }
 *
 * Turning it on needs the Team plan (`team_share`); turning it off never does.
 */

async function ownedPipeline(pipelineId: string, userId: string) {
	const { data } = await getServiceSupabase()
		.from("pipeline_configs")
		.select("id, user_id, team_share_role")
		.eq("id", pipelineId)
		.maybeSingle();
	if (!data) return { error: Response.json({ error: "Pipeline not found" }, { status: 404 }) };
	if (data.user_id !== userId) {
		return { error: Response.json({ error: "Only the owner can share with the team" }, { status: 403 }) };
	}
	return { pipeline: data as { id: string; team_share_role: string | null } };
}

async function hasTeamShare(userId: string): Promise<boolean> {
	try {
		return grantsHaveFeature(await getEntitlements(userId), "team_share");
	} catch {
		return false;
	}
}

export async function GET(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	if (!pipelineId) return Response.json({ error: "pipelineId is required" }, { status: 400 });
	const owned = await ownedPipeline(pipelineId, userId);
	if (owned.error) return owned.error;
	const supabase = getServiceSupabase();
	const team = await getTeamForOwner(supabase, userId);
	return Response.json({
		role: owned.pipeline.team_share_role,
		available: await hasTeamShare(userId),
		seats: team ? await countTeamSeats(supabase, team.id) : 0,
	});
}

export async function PUT(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { pipelineId?: string; role?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const pipelineId = body.pipelineId?.trim();
	if (!pipelineId) return Response.json({ error: "pipelineId is required" }, { status: 400 });
	const role = body.role === "editor" ? "editor" : body.role === "viewer" ? "viewer" : null;
	const owned = await ownedPipeline(pipelineId, userId);
	if (owned.error) return owned.error;
	if (role && !(await hasTeamShare(userId))) {
		return new UpgradeRequiredError("team_share").toResponse();
	}
	try {
		const result = await setPipelineTeamShare(getServiceSupabase(), { pipelineId, ownerId: userId, role });
		return Response.json({ ok: true, role, ...result });
	} catch (err) {
		return Response.json({ error: err instanceof Error ? err.message : "Team share failed" }, { status: 500 });
	}
}
