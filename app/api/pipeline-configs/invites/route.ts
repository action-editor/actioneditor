import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { generateInviteToken } from "@/lib/share/members";
import { listPipelineInvites, type PipelineRole } from "@/lib/pipeline/access";
import { shareErrorResponse } from "@/lib/share/revoke";

/**
 * Shareable pipeline invite links.
 *
 * POST   /api/pipeline-configs/invites            (owner mints a link)
 * GET    /api/pipeline-configs/invites?pipelineId (owner lists active links)
 * DELETE /api/pipeline-configs/invites?id=...      (owner revokes a link)
 *
 * Links carry a token; anyone signed-in who opens the accept page can claim the
 * role. Pending email invites live in the same `pipeline_invites` table but are
 * created/managed via /api/pipeline-configs/shares.
 */

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function normalizeRole(raw: unknown): Exclude<PipelineRole, "owner"> {
	return raw === "editor" ? "editor" : "viewer";
}

async function assertOwner(
	supabase: ReturnType<typeof getServiceSupabase>,
	pipelineId: string,
	userId: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("id, user_id")
		.eq("id", pipelineId)
		.maybeSingle();

	if (!pipeline) return { ok: false, status: 404, error: "Pipeline not found" };
	if (pipeline.user_id !== userId) {
		return { ok: false, status: 403, error: "Only the owner can manage invites" };
	}
	return { ok: true };
}

export async function POST(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { pipelineId?: string; role?: string; email?: string; expiresInDays?: number };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { pipelineId } = body;
	if (!pipelineId) {
		return Response.json({ error: "pipelineId is required" }, { status: 400 });
	}
	const role = normalizeRole(body.role);

	const supabase = getServiceSupabase();
	const owner = await assertOwner(supabase, pipelineId, userId);
	if (!owner.ok) return Response.json({ error: owner.error }, { status: owner.status });

	let expiresAt: string | null = null;
	if (typeof body.expiresInDays === "number" && body.expiresInDays > 0) {
		expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000).toISOString();
	}

	const email = body.email?.trim().toLowerCase() || null;
	const token = generateInviteToken();

	const { data: invite, error } = await supabase
		.from("pipeline_invites")
		.insert({
			pipeline_id: pipelineId,
			role,
			token,
			email,
			created_by: userId,
			expires_at: expiresAt,
		})
		.select("id, token, role, email, expires_at, created_at")
		.single();

	if (error) {
		console.error("[pipeline-invites] Insert failed:", error);
		return shareErrorResponse(error, "pipeline");
	}

	return Response.json({
		ok: true,
		invite: {
			id: invite.id,
			token: invite.token,
			role: invite.role,
			email: invite.email,
			expires_at: invite.expires_at,
			created_at: invite.created_at,
			path: `/app/media/pipeline-invite/${invite.token}`,
		},
	});
}

export async function GET(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	if (!pipelineId) {
		return Response.json({ error: "pipelineId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const owner = await assertOwner(supabase, pipelineId, userId);
	if (!owner.ok) return Response.json({ error: owner.error }, { status: owner.status });

	const invites = (await listPipelineInvites(supabase, pipelineId))
		.filter((i) => !i.email)
		.map((i) => ({
			id: i.id,
			token: i.token,
			role: i.role,
			expires_at: i.expires_at,
			created_at: i.created_at,
			path: `/app/media/pipeline-invite/${i.token}`,
		}));

	return Response.json({ invites });
}

export async function DELETE(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const id = request.nextUrl.searchParams.get("id");
	if (!id) return Response.json({ error: "id is required" }, { status: 400 });

	const supabase = getServiceSupabase();

	const { data: invite } = await supabase
		.from("pipeline_invites")
		.select("id, pipeline_id")
		.eq("id", id)
		.maybeSingle();

	if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });

	const owner = await assertOwner(supabase, invite.pipeline_id as string, userId);
	if (!owner.ok) return Response.json({ error: owner.error }, { status: owner.status });

	const { error } = await supabase
		.from("pipeline_invites")
		.update({ revoked_at: new Date().toISOString() })
		.eq("id", id);
	if (error) return shareErrorResponse(error, "pipeline");

	return Response.json({ ok: true });
}
