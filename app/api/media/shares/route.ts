import { cookies } from "@/src/web/request";
import type { AppRequest } from "@/src/web/http";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import {
	catalogFileForShare,
	findCatalogedFile,
	listSharedWithMe,
	MediaAccessError,
	type MediaFileRef,
	recordMediaAudit,
} from "@/lib/media/access";
import {
	generateInviteToken,
	memberEmailShown, resolveUserIdentifier,
} from "@/lib/share/members";
import { getServiceSupabase } from "@/lib/supabase/service";
import { shareErrorResponse } from "@/lib/share/revoke";

/**
 * Per-file share management.
 *
 * GET    /api/media/shares?provider=&sourceId=&fileId=   (owner lists a file's shares)
 * GET    /api/media/shares?sharedWithMe=1                (caller lists files shared with them)
 * POST   /api/media/shares                               (owner grants access)
 * DELETE /api/media/shares?id=...                        (owner revokes; grantee self-removes)
 * DELETE /api/media/shares?inviteId=...                  (owner revokes a pending invite)
 *
 * Mirrors /api/pipeline-configs/shares. The difference is that the thing being
 * shared may not exist in our database yet: HighLevel files are listed
 * live from the provider. POST therefore catalogs the file on the way through
 * (lib/media/access.catalogFileForShare), which is also where the check lives
 * that the sharer could already reach it — without that, anyone could claim
 * ownership of an arbitrary provider file id.
 */

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function refFromParams(params: URLSearchParams): MediaFileRef | null {
	const provider = params.get("provider");
	const fileId = params.get("fileId");
	if (!provider || !fileId) return null;
	return { provider, sourceId: params.get("sourceId") ?? "", fileId };
}

function errorResponse(e: unknown) {
	if (e instanceof MediaAccessError) {
		return Response.json({ error: e.message }, { status: e.status });
	}
	console.error("[media-shares]", e);
	return Response.json({ error: "Internal error" }, { status: 500 });
}

export async function GET(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const params = request.nextUrl.searchParams;
	const supabase = getServiceSupabase();

	if (params.get("sharedWithMe") === "1") {
		try {
			return Response.json({ files: await listSharedWithMe(supabase, userId) });
		} catch (e) {
			return errorResponse(e);
		}
	}

	const ref = refFromParams(params);
	if (!ref) {
		return Response.json(
			{ error: "provider and fileId are required" },
			{ status: 400 },
		);
	}

	const file = await findCatalogedFile(supabase, ref);
	// Not catalogued means nobody has shared it. That is not an error — the share
	// dialog opens on any file — so report the empty state rather than 404.
	if (!file) return Response.json({ file: null, shares: [], invites: [] });
	if (file.owner_id !== userId) {
		return Response.json(
			{ error: "Only the owner can view shares" },
			{ status: 403 },
		);
	}

	const { data: shares, error } = await supabase
		.from("media_shares")
		.select(
			`id, user_id, role, created_at, user:users!media_shares_user_id_fkey(id, name, email)`,
		)
		.eq("file_id", file.id)
		.order("created_at", { ascending: true });

	if (error) return shareErrorResponse(error, "file");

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

	const { data: invites } = await supabase
		.from("media_invites")
		.select("id, email, role, created_at")
		.eq("file_id", file.id)
		.not("email", "is", null)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });

	return Response.json({
		file: { id: file.id, name: file.name, visibility: file.visibility },
		shares: formatted,
		invites: invites ?? [],
	});
}

export async function POST(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: {
		provider?: string;
		sourceId?: string;
		fileId?: string;
		name?: string;
		contentType?: string | null;
		sizeBytes?: number | null;
		originProjectId?: string | null;
		userIdentifier?: string;
		role?: string;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { provider, fileId, userIdentifier } = body;
	if (!provider || !fileId || !userIdentifier) {
		return Response.json(
			{ error: "provider, fileId and userIdentifier are required" },
			{ status: 400 },
		);
	}
	const role = body.role === "editor" ? "editor" : "viewer";
	const supabase = getServiceSupabase();

	try {
		const file = await catalogFileForShare(supabase, userId, {
			provider,
			sourceId: body.sourceId ?? "",
			fileId,
			name: body.name ?? "Untitled",
			contentType: body.contentType ?? null,
			sizeBytes: body.sizeBytes ?? null,
		});

		// Settled before the share exists, so the share cannot reveal the address.
		const emailOf = await memberEmailShown(supabase, userId);
		const resolved = await resolveUserIdentifier(supabase, userIdentifier);
		if (!resolved.ok) {
			// An email for someone who hasn't joined yet becomes a pending invite,
			// converted to a real share the first time they sign in.
			const trimmed = userIdentifier.trim();
			const looksLikeEmail = trimmed.includes("@") && !trimmed.startsWith("@");
			if (looksLikeEmail && resolved.status === 404) {
				const { data: invite, error: inviteError } = await supabase
					.from("media_invites")
					.insert({
						file_id: file.id,
						email: trimmed.toLowerCase(),
						role,
						token: generateInviteToken(),
						created_by: userId,
					})
					.select("id, email, role, created_at")
					.single();

				if (inviteError) {
					return shareErrorResponse(inviteError, "file");
				}

				await recordMediaAudit(supabase, {
					fileId: file.id,
					actorUserId: userId,
					action: "file.invite_created",
					targetType: "email",
					targetId: trimmed.toLowerCase(),
					after: { role },
				});

				return Response.json({ ok: true, pending: true, invite });
			}
			return Response.json(
				{ error: resolved.error },
				{ status: resolved.status },
			);
		}

		if (resolved.userId === userId) {
			return Response.json(
				{ error: "You cannot share a file with yourself" },
				{ status: 400 },
			);
		}

		const { data: existing } = await supabase
			.from("media_shares")
			.select("role")
			.eq("file_id", file.id)
			.eq("user_id", resolved.userId)
			.maybeSingle();

		const { data: share, error } = await supabase
			.from("media_shares")
			.upsert(
				{ file_id: file.id, user_id: resolved.userId, role, added_by: userId },
				{ onConflict: "file_id,user_id" },
			)
			.select("id, user_id, role, created_at")
			.single();

		if (error) return shareErrorResponse(error, "file");

		const { data: userRow } = await supabase
			.from("users")
			.select("name, email")
			.eq("id", resolved.userId)
			.maybeSingle();

		await recordMediaAudit(supabase, {
			fileId: file.id,
			actorUserId: userId,
			action: existing ? "file.share_role_changed" : "file.shared",
			targetType: "user",
			targetId: resolved.userId,
			before: existing ? { role: existing.role } : null,
			after: { role },
		});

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
	} catch (e) {
		return errorResponse(e);
	}
}

export async function DELETE(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const shareId = request.nextUrl.searchParams.get("id");
	const inviteId = request.nextUrl.searchParams.get("inviteId");
	if (!shareId && !inviteId) {
		return Response.json(
			{ error: "id or inviteId is required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	if (inviteId) {
		const { data: invite } = await supabase
			.from("media_invites")
			.select("id, file_id, file:file_id(owner_id)")
			.eq("id", inviteId)
			.maybeSingle();
		if (!invite)
			return Response.json({ error: "Invite not found" }, { status: 404 });

		const owner = Array.isArray(invite.file) ? invite.file[0] : invite.file;
		if ((owner as { owner_id?: string } | null)?.owner_id !== userId) {
			return Response.json(
				{ error: "Only the owner can revoke invites" },
				{ status: 403 },
			);
		}

		const { error } = await supabase
			.from("media_invites")
			.update({ revoked_at: new Date().toISOString() })
			.eq("id", inviteId);
		if (error) return shareErrorResponse(error, "file");

		await recordMediaAudit(supabase, {
			fileId: invite.file_id as string,
			actorUserId: userId,
			action: "file.invite_revoked",
			targetType: "invite",
			targetId: inviteId,
		});
		return Response.json({ ok: true });
	}

	const { data: share } = await supabase
		.from("media_shares")
		.select("id, file_id, user_id, role, file:file_id(owner_id)")
		.eq("id", shareId as string)
		.maybeSingle();
	if (!share)
		return Response.json({ error: "Share not found" }, { status: 404 });

	const owner = Array.isArray(share.file) ? share.file[0] : share.file;
	const isOwner = (owner as { owner_id?: string } | null)?.owner_id === userId;
	const isSelf = share.user_id === userId;
	if (!isOwner && !isSelf) {
		return Response.json(
			{ error: "Not authorized to remove this share" },
			{ status: 403 },
		);
	}

	const { error } = await supabase
		.from("media_shares")
		.delete()
		.eq("id", shareId as string);
	if (error) return shareErrorResponse(error, "file");

	await recordMediaAudit(supabase, {
		fileId: share.file_id as string,
		actorUserId: userId,
		action: isSelf && !isOwner ? "file.share_left" : "file.share_removed",
		targetType: "user",
		targetId: share.user_id as string,
		before: { role: share.role },
	});
	return Response.json({ ok: true });
}
