import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { memberEmailShown, resolveUserIdentifier, generateInviteToken } from "@/lib/share/members";
import { listPipelineInvites, type PipelineRole } from "@/lib/pipeline/access";
import { closeForeignNames } from "@/lib/pipeline/selection-names";
import {
	emailTargetOf,
	invalidShareIdResponse,
	revokeCollaborator,
	revokeFailureResponse,
	SHARE_SPECS,
	shareErrorResponse,
} from "@/lib/share/revoke";

/**
 * Pipeline share management.
 *
 * GET    /api/pipeline-configs/shares?pipelineId=...  (owner lists collaborators)
 * POST   /api/pipeline-configs/shares                 (owner adds a collaborator)
 * DELETE /api/pipeline-configs/shares?id=...|pipelineId=...  (owner removes anyone; sharee self-removes)
 * DELETE /api/pipeline-configs/shares?pipelineId=...&email=...  (owner removes by email: share + pending invites)
 *
 * Only the pipeline owner can add/list shares. A shared user may remove
 * themselves. Mirrors /api/social-connections/shares with an added role.
 */

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function normalizeRole(raw: unknown): Exclude<PipelineRole, "owner"> {
	return raw === "editor" ? "editor" : "viewer";
}

export async function GET(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	if (!pipelineId) {
		return Response.json({ error: "pipelineId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("id, user_id")
		.eq("id", pipelineId)
		.maybeSingle();

	if (!pipeline) return Response.json({ error: "Pipeline not found" }, { status: 404 });
	if (pipeline.user_id !== userId) {
		return Response.json({ error: "Only the owner can view shares" }, { status: 403 });
	}

	const { data: shares, error } = await supabase
		.from("pipeline_shares")
		.select(`
			id,
			user_id,
			role,
			created_at,
			user:users!pipeline_shares_user_id_fkey(id, name, email)
		`)
		.eq("pipeline_id", pipelineId)
		.order("created_at", { ascending: true });

	if (error) return shareErrorResponse(error, "pipeline");

	const emailOf = await memberEmailShown(supabase, userId);
	const formatted = (shares ?? []).map((s) => {
		const u = Array.isArray(s.user) ? s.user[0] : s.user;
		const email = emailOf(s.user_id as string, u?.email);
		return {
			id: s.id,
			user_id: s.user_id,
			role: s.role,
			user_name: u?.name ?? email ?? "Unknown",
			user_email: email,
			created_at: s.created_at,
		};
	});

	// Pending email invites (people not on the platform yet). Open links (email
	// null) are managed via /api/pipeline-configs/invites.
	let pendingInvites: {
		id: string;
		email: string;
		role: PipelineRole;
		created_at: string;
	}[] = [];
	try {
		pendingInvites = (await listPipelineInvites(supabase, pipelineId))
			.filter((i) => !!i.email)
			.map((i) => ({
				id: i.id,
				email: i.email as string,
				role: i.role,
				created_at: i.created_at,
			}));
	} catch (e) {
		console.warn("[pipeline-shares] Failed to list pending invites:", e);
	}

	return Response.json({ shares: formatted, invites: pendingInvites });
}

export async function POST(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { pipelineId?: string; userIdentifier?: string; role?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { pipelineId, userIdentifier } = body;
	if (!pipelineId || !userIdentifier) {
		return Response.json(
			{ error: "pipelineId and userIdentifier are required" },
			{ status: 400 },
		);
	}
	const role = normalizeRole(body.role);

	const supabase = getServiceSupabase();

	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("id, user_id")
		.eq("id", pipelineId)
		.maybeSingle();

	if (!pipeline) return Response.json({ error: "Pipeline not found" }, { status: 404 });
	if (pipeline.user_id !== userId) {
		return Response.json({ error: "Only the owner can share this pipeline" }, { status: 403 });
	}

	// Who may see the address is settled before this share exists, so the
	// share itself cannot be what reveals it.
	const emailOf = await memberEmailShown(supabase, userId);
	const resolved = await resolveUserIdentifier(supabase, userIdentifier);
	if (!resolved.ok) {
		// If they gave an email for someone who hasn't joined yet, create a
		// pending invite instead of failing. It auto-converts to a real share
		// the first time that person signs in with a matching email.
		const trimmed = userIdentifier.trim();
		const looksLikeEmail = trimmed.includes("@") && !trimmed.startsWith("@");
		if (looksLikeEmail && resolved.status === 404) {
			const email = trimmed.toLowerCase();
			const { data: invite, error: inviteError } = await supabase
				.from("pipeline_invites")
				.insert({
					pipeline_id: pipelineId,
					email,
					role,
					token: generateInviteToken(),
					created_by: userId,
				})
				.select("id, email, role, created_at")
				.single();

			if (inviteError) {
				return shareErrorResponse(inviteError, "pipeline");
			}

			return Response.json({
				ok: true,
				pending: true,
				invite: {
					id: invite.id,
					email: invite.email,
					role: invite.role,
					created_at: invite.created_at,
				},
			});
		}
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}
	if (resolved.userId === userId) {
		return Response.json({ error: "You cannot share a pipeline with yourself" }, { status: 400 });
	}

	try {
		await closeForeignNames(supabase, [pipelineId]);
	} catch (err) {
		return shareErrorResponse({ message: err instanceof Error ? err.message : String(err) }, "pipeline");
	}

	const { data: share, error } = await supabase
		.from("pipeline_shares")
		.upsert(
			{ pipeline_id: pipelineId, user_id: resolved.userId, role, added_by: userId, via_team: false },
			{ onConflict: "pipeline_id,user_id" },
		)
		.select("id, user_id, role, created_at")
		.single();

	if (error) {
		return shareErrorResponse(error, "pipeline");
	}

	const { data: userRow } = await supabase
		.from("users")
		.select("name, email")
		.eq("id", resolved.userId)
		.maybeSingle();

	return Response.json({
		ok: true,
		share: {
			id: share.id,
			user_id: share.user_id,
			role: share.role,
			user_name: userRow?.name ?? emailOf(resolved.userId, userRow?.email, userIdentifier) ?? "Unknown",
			user_email: emailOf(resolved.userId, userRow?.email, userIdentifier),
			created_at: share.created_at,
		},
	});
}

export async function DELETE(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const shareId = request.nextUrl.searchParams.get("id");
	const pipelineId = request.nextUrl.searchParams.get("pipelineId");
	const inviteId = request.nextUrl.searchParams.get("inviteId");

	const email = emailTargetOf(request.nextUrl.searchParams.get("email"), shareId, inviteId);

	if (!shareId && !pipelineId && !inviteId && !email) {
		return Response.json({ error: "id, inviteId, email, or pipelineId is required" }, { status: 400 });
	}

	const supabase = getServiceSupabase();

	// Owner removes by email: the share and any pending invite to that address.
	if (email) {
		if (!pipelineId) {
			return Response.json({ error: "pipelineId is required to remove someone by email" }, { status: 400 });
		}
		const { data: pipeline } = await supabase
			.from("pipeline_configs")
			.select("user_id")
			.eq("id", pipelineId)
			.maybeSingle();
		if (!pipeline) return Response.json({ error: "Pipeline not found" }, { status: 404 });
		if (pipeline.user_id !== userId) {
			return Response.json({ error: "Only the owner can remove collaborators" }, { status: 403 });
		}
		const out = await revokeCollaborator(supabase, SHARE_SPECS.pipeline, pipelineId, email);
		if (!out.ok) return revokeFailureResponse(out);
		return Response.json({ ok: true, removedShares: out.removedShares, revokedInvites: out.revokedInvites });
	}
	const badId = invalidShareIdResponse(inviteId, "pipeline") ?? invalidShareIdResponse(shareId, "pipeline");
	if (badId) return badId;

	// Revoke a pending invite / shareable link (owner only).
	if (inviteId) {
		const { data: invite } = await supabase
			.from("pipeline_invites")
			.select("id, pipeline_id")
			.eq("id", inviteId)
			.maybeSingle();

		if (!invite) return Response.json({ error: "Invite not found" }, { status: 404 });

		const { data: pipeline } = await supabase
			.from("pipeline_configs")
			.select("user_id")
			.eq("id", invite.pipeline_id)
			.maybeSingle();

		if (pipeline?.user_id !== userId) {
			return Response.json({ error: "Only the owner can revoke invites" }, { status: 403 });
		}

		const { error } = await supabase
			.from("pipeline_invites")
			.update({ revoked_at: new Date().toISOString() })
			.eq("id", inviteId);
		if (error) return shareErrorResponse(error, "pipeline");
		return Response.json({ ok: true });
	}

	if (shareId) {
		const { data: share } = await supabase
			.from("pipeline_shares")
			.select("id, pipeline_id, user_id")
			.eq("id", shareId)
			.maybeSingle();

		if (!share) return Response.json({ error: "Share not found" }, { status: 404 });

		const { data: pipeline } = await supabase
			.from("pipeline_configs")
			.select("user_id")
			.eq("id", share.pipeline_id)
			.maybeSingle();

		const isOwner = pipeline?.user_id === userId;
		const isSelf = share.user_id === userId;
		if (!isOwner && !isSelf) {
			return Response.json({ error: "Not authorized to remove this share" }, { status: 403 });
		}

		const { error } = await supabase.from("pipeline_shares").delete().eq("id", shareId);
		if (error) return shareErrorResponse(error, "pipeline");
		return Response.json({ ok: true });
	}

	// Self-removal by pipelineId.
	const { error } = await supabase
		.from("pipeline_shares")
		.delete()
		.eq("pipeline_id", pipelineId)
		.eq("user_id", userId);
	if (error) return shareErrorResponse(error, "pipeline");
	return Response.json({ ok: true });
}
