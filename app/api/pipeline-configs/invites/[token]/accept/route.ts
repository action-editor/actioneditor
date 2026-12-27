import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { closeForeignNames } from "@/lib/pipeline/selection-names";
import { getServiceSupabase } from "@/lib/supabase/service";
import { shareErrorResponse } from "@/lib/share/revoke";

/**
 * Redeem a pipeline invite link. Idempotent: if the caller already has a share
 * we keep their current role rather than overwriting it. Marks the invite used.
 */
export async function POST(
	request: AppRequest,
	{ params }: { params: Promise<{ token: string }> },
) {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { token } = await params;
	if (!token) return Response.json({ error: "token is required" }, { status: 400 });

	const supabase = getServiceSupabase();

	const { data: invite } = await supabase
		.from("pipeline_invites")
		.select("id, pipeline_id, role, email, created_by, expires_at, used_at, revoked_at")
		.eq("token", token)
		.maybeSingle();

	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });
	if (invite.revoked_at) return Response.json({ error: "Invite has been revoked" }, { status: 410 });
	if (invite.used_at) return Response.json({ error: "Invite has already been used" }, { status: 410 });
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return Response.json({ error: "Invite has expired" }, { status: 410 });
	}

	const pipelineId = invite.pipeline_id as string;
	const role = invite.role === "editor" ? "editor" : "viewer";

	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("id, user_id")
		.eq("id", pipelineId)
		.maybeSingle();

	if (!pipeline) return Response.json({ error: "Pipeline not found" }, { status: 404 });

	// The owner doesn't need a share row.
	if (pipeline.user_id === userId) {
		await supabase
			.from("pipeline_invites")
			.update({ used_at: new Date().toISOString(), used_by: userId })
			.eq("id", invite.id);
		return Response.json({
			ok: true,
			pipeline_id: pipelineId,
			role: "owner",
		});
	}

	const { data: existing } = await supabase
		.from("pipeline_shares")
		.select("role")
		.eq("pipeline_id", pipelineId)
		.eq("user_id", userId)
		.maybeSingle();

	if (!existing) {
		try {
			await closeForeignNames(supabase, [pipelineId]);
		} catch (err) {
			return shareErrorResponse({ message: err instanceof Error ? err.message : String(err) }, "pipeline");
		}
		const { error } = await supabase.from("pipeline_shares").insert({
			pipeline_id: pipelineId,
			user_id: userId,
			role,
			added_by: (invite.created_by as string | null) ?? userId,
		});
		if (error) return shareErrorResponse(error, "pipeline");
	}

	await supabase
		.from("pipeline_invites")
		.update({ used_at: new Date().toISOString(), used_by: userId })
		.eq("id", invite.id);

	return Response.json({
		ok: true,
		pipeline_id: pipelineId,
		role: existing?.role ?? role,
	});
}
