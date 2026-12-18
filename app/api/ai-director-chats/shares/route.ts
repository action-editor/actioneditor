import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { memberEmailShown, resolveUserIdentifier } from "@/lib/share/members";
import type { ChatRole } from "@/lib/ai-director/chat-access";
import { shareErrorResponse } from "@/lib/share/revoke";

/**
 * AI Director chat share management.
 *
 * GET    /api/ai-director-chats/shares?chatId=...  (owner lists collaborators)
 * POST   /api/ai-director-chats/shares             (owner adds a collaborator)
 * DELETE /api/ai-director-chats/shares?id=...|chatId=...  (owner removes anyone; sharee self-removes)
 *
 * Only the chat owner can add/list shares. A shared user may remove themselves.
 * Mirrors /api/pipeline-configs/shares.
 */

async function getUserId() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

function normalizeRole(raw: unknown): Exclude<ChatRole, "owner"> {
	return raw === "editor" ? "editor" : "viewer";
}

export async function GET(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const chatId = request.nextUrl.searchParams.get("chatId");
	if (!chatId) return Response.json({ error: "chatId is required" }, { status: 400 });

	const supabase = getServiceSupabase();

	const { data: chat } = await supabase
		.from("ai_director_chats")
		.select("id, owner_user_id")
		.eq("id", chatId)
		.maybeSingle();

	if (!chat) return Response.json({ error: "Chat not found" }, { status: 404 });
	if (chat.owner_user_id !== userId) {
		return Response.json({ error: "Only the owner can view shares" }, { status: 403 });
	}

	const { data: shares, error } = await supabase
		.from("ai_director_chat_shares")
		.select(`
			user_id,
			role,
			created_at,
			user:users!ai_director_chat_shares_user_id_fkey(id, name, email)
		`)
		.eq("chat_id", chatId)
		.order("created_at", { ascending: true });

	if (error) return shareErrorResponse(error, "chat");

	const emailOf = await memberEmailShown(supabase, userId);
	const formatted = (shares ?? []).map((s) => {
		const u = Array.isArray(s.user) ? s.user[0] : s.user;
		const email = emailOf(s.user_id as string, u?.email);
		return {
			user_id: s.user_id,
			role: s.role,
			user_name: u?.name ?? email ?? "Unknown",
			user_email: email,
			created_at: s.created_at,
		};
	});

	return Response.json({ shares: formatted });
}

export async function POST(request: AppRequest) {
	const userId = await getUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: { chatId?: string; userIdentifier?: string; role?: string };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const { chatId, userIdentifier } = body;
	if (!chatId || !userIdentifier) {
		return Response.json(
			{ error: "chatId and userIdentifier are required" },
			{ status: 400 },
		);
	}
	const role = normalizeRole(body.role);

	const supabase = getServiceSupabase();

	const { data: chat } = await supabase
		.from("ai_director_chats")
		.select("id, owner_user_id")
		.eq("id", chatId)
		.maybeSingle();

	if (!chat) return Response.json({ error: "Chat not found" }, { status: 404 });
	if (chat.owner_user_id !== userId) {
		return Response.json({ error: "Only the owner can share this chat" }, { status: 403 });
	}

	// Settled before the share exists, so the share cannot reveal the address.
	const emailOf = await memberEmailShown(supabase, userId);
	const resolved = await resolveUserIdentifier(supabase, userIdentifier);
	if (!resolved.ok) {
		return Response.json({ error: resolved.error }, { status: resolved.status });
	}
	if (resolved.userId === userId) {
		return Response.json({ error: "You cannot share a chat with yourself" }, { status: 400 });
	}

	const { data: share, error } = await supabase
		.from("ai_director_chat_shares")
		.upsert(
			{ chat_id: chatId, user_id: resolved.userId, role, added_by: userId },
			{ onConflict: "chat_id,user_id" },
		)
		.select("user_id, role, created_at")
		.single();

	if (error) {
		console.error("[ai-director-chat-shares] Insert failed:", error);
		return shareErrorResponse(error, "chat");
	}

	// Flip the chat to "shared" so the UI reflects opt-in sharing.
	await supabase
		.from("ai_director_chats")
		.update({ visibility: "shared", updated_at: new Date().toISOString() })
		.eq("id", chatId);

	const { data: userRow } = await supabase
		.from("users")
		.select("name, email")
		.eq("id", resolved.userId)
		.maybeSingle();

	return Response.json({
		ok: true,
		share: {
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

	const chatId = request.nextUrl.searchParams.get("chatId");
	const targetUserId = request.nextUrl.searchParams.get("userId");

	if (!chatId) return Response.json({ error: "chatId is required" }, { status: 400 });

	const supabase = getServiceSupabase();

	const { data: chat } = await supabase
		.from("ai_director_chats")
		.select("owner_user_id")
		.eq("id", chatId)
		.maybeSingle();

	if (!chat) return Response.json({ error: "Chat not found" }, { status: 404 });

	const isOwner = chat.owner_user_id === userId;
	// Owner may remove a specific collaborator; a sharee may remove themselves.
	const removeUserId = isOwner && targetUserId ? targetUserId : userId;
	if (!isOwner && targetUserId && targetUserId !== userId) {
		return Response.json({ error: "Not authorized to remove this share" }, { status: 403 });
	}

	const { error } = await supabase
		.from("ai_director_chat_shares")
		.delete()
		.eq("chat_id", chatId)
		.eq("user_id", removeUserId);
	if (error) return shareErrorResponse(error, "chat");

	// If no shares remain, revert visibility to private (owner action only).
	if (isOwner) {
		const { count } = await supabase
			.from("ai_director_chat_shares")
			.select("user_id", { count: "exact", head: true })
			.eq("chat_id", chatId);
		if ((count ?? 0) === 0) {
			await supabase
				.from("ai_director_chats")
				.update({ visibility: "private", updated_at: new Date().toISOString() })
				.eq("id", chatId);
		}
	}

	return Response.json({ ok: true });
}
