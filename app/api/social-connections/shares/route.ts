import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { memberEmailShown, resolveUserIdentifier } from "@/lib/share/members";
import { shareErrorResponse } from "@/lib/share/revoke";

/**
 * GET /api/social-connections/shares?connection_id=...
 *
 * List all users a social connection is shared with.
 * Only the connection owner can call this.
 */
export async function GET(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const connectionId = request.nextUrl.searchParams.get("connection_id");
	if (!connectionId) {
		return Response.json(
			{ error: "connection_id is required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	// Verify the caller owns this connection
	const { data: conn } = await supabase
		.from("user_social_connections")
		.select("id, user_id")
		.eq("id", connectionId)
		.maybeSingle();

	if (!conn) {
		return Response.json({ error: "Connection not found" }, { status: 404 });
	}
	if (conn.user_id !== userId) {
		return Response.json(
			{ error: "Only the connection owner can view shares" },
			{ status: 403 },
		);
	}

	// Fetch shares with user info
	const { data: shares, error } = await supabase
		.from("social_connection_shares")
		.select(`
			id,
			user_id,
			created_at,
			user:users!social_connection_shares_user_id_fkey(id, name, email)
		`)
		.eq("connection_id", connectionId)
		.order("created_at", { ascending: true });

	if (error) {
		return shareErrorResponse(error, "account");
	}

	const emailOf = await memberEmailShown(supabase, userId);
	const formatted = (shares ?? []).map((s) => {
		const u = Array.isArray(s.user) ? s.user[0] : s.user;
		const email = emailOf(s.user_id as string, u?.email);
		return {
			id: s.id,
			user_id: s.user_id,
			user_name: u?.name ?? email ?? "Unknown",
			user_email: email,
			created_at: s.created_at,
		};
	});

	return Response.json({ shares: formatted });
}

/**
 * POST /api/social-connections/shares
 *
 * Add a user to a social connection.
 * Body: { connectionId: string, userIdentifier: string }
 * Only the connection owner can add users.
 */
export async function POST(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: { connectionId?: string; userIdentifier?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { connectionId, userIdentifier } = body;
	if (!connectionId || !userIdentifier) {
		return Response.json(
			{ error: "connectionId and userIdentifier are required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	// Verify the caller owns this connection
	const { data: conn } = await supabase
		.from("user_social_connections")
		.select("id, user_id")
		.eq("id", connectionId)
		.maybeSingle();

	if (!conn) {
		return Response.json({ error: "Connection not found" }, { status: 404 });
	}
	if (conn.user_id !== userId) {
		return Response.json(
			{ error: "Only the connection owner can share this account" },
			{ status: 403 },
		);
	}

	// Resolve the target user
	// Who may see the address is settled before this share exists, so the
	// share itself cannot be what reveals it.
	const emailOf = await memberEmailShown(supabase, userId);
	const resolved = await resolveUserIdentifier(supabase, userIdentifier);
	if (!resolved.ok) {
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}

	// Don't allow sharing with yourself
	if (resolved.userId === userId) {
		return Response.json(
			{ error: "You cannot share an account with yourself" },
			{ status: 400 },
		);
	}

	// Check if already shared
	const { data: existing } = await supabase
		.from("social_connection_shares")
		.select("id")
		.eq("connection_id", connectionId)
		.eq("user_id", resolved.userId)
		.maybeSingle();

	if (existing) {
		return Response.json(
			{ error: "This account is already shared with that user" },
			{ status: 409 },
		);
	}

	// Create share
	const { data: share, error } = await supabase
		.from("social_connection_shares")
		.insert({
			connection_id: connectionId,
			user_id: resolved.userId,
			added_by: userId,
		})
		.select("id, user_id, created_at")
		.single();

	if (error) {
		console.error("[social-shares] Insert failed:", error);
		return shareErrorResponse(error, "account");
	}

	// Fetch user details for the response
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
			user_name: userRow?.name ?? emailOf(resolved.userId, userRow?.email, userIdentifier) ?? "Unknown",
			user_email: emailOf(resolved.userId, userRow?.email, userIdentifier),
			created_at: share.created_at,
		},
	});
}

/**
 * DELETE /api/social-connections/shares?id=...&connection_id=...
 *
 * Remove a user from a social connection.
 * The connection owner can remove anyone.
 * A shared user can remove themselves (self-removal).
 */
export async function DELETE(request: AppRequest) {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	const userId = readSessionCookie(raw);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const shareId = request.nextUrl.searchParams.get("id");
	const connectionId = request.nextUrl.searchParams.get("connection_id");

	if (!shareId && !connectionId) {
		return Response.json(
			{ error: "id or connection_id is required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	// If shareId is provided, look up the share directly
	if (shareId) {
		const { data: share } = await supabase
			.from("social_connection_shares")
			.select("id, connection_id, user_id")
			.eq("id", shareId)
			.maybeSingle();

		if (!share) {
			return Response.json({ error: "Share not found" }, { status: 404 });
		}

		// Check: caller must be the connection owner OR the shared user (self-removal)
		const { data: conn } = await supabase
			.from("user_social_connections")
			.select("user_id")
			.eq("id", share.connection_id)
			.maybeSingle();

		const isOwner = conn?.user_id === userId;
		const isSelf = share.user_id === userId;

		if (!isOwner && !isSelf) {
			return Response.json(
				{ error: "Not authorized to remove this share" },
				{ status: 403 },
			);
		}

		const { error } = await supabase
			.from("social_connection_shares")
			.delete()
			.eq("id", shareId);

		if (error) {
			return shareErrorResponse(error, "account");
		}

		return Response.json({ ok: true });
	}

	// Self-removal by connection_id: remove the current user from this connection's shares
	if (connectionId) {
		const { error } = await supabase
			.from("social_connection_shares")
			.delete()
			.eq("connection_id", connectionId)
			.eq("user_id", userId);

		if (error) {
			return shareErrorResponse(error, "account");
		}

		return Response.json({ ok: true });
	}

	return Response.json({ error: "Invalid request" }, { status: 400 });
}
