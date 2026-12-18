import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Share-aware access checks for `public.ai_director_chats` (AI Director chat
 * history). Chats are private to `owner_user_id` by default; additional users
 * are granted access through `ai_director_chat_shares` at `viewer` (read-only)
 * or `editor` (can append turns) level.
 *
 * Mirrors [pipeline-access.ts](./pipeline-access.ts) but for chats.
 */

export type ChatRole = "owner" | "editor" | "viewer";

const ROLE_RANK: Record<ChatRole, number> = {
	viewer: 1,
	editor: 2,
	owner: 3,
};

export interface ChatMembership {
	role: ChatRole;
	ownerId: string;
	chatId: string;
}

export class ChatAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "ChatAccessError";
		this.status = status;
	}
}

function normalizeRole(raw: unknown): ChatRole | null {
	if (raw === "owner" || raw === "editor" || raw === "viewer") return raw;
	return null;
}

/**
 * Resolve the actor's role on `chatId`, plus the chat owner's user id. Returns
 * `null` when the chat doesn't exist or the user has no access.
 */
export async function getChatMembership(
	supabase: SupabaseClient,
	chatId: string,
	userId: string,
): Promise<ChatMembership | null> {
	if (!chatId || !userId) return null;

	const { data: chat } = await supabase
		.from("ai_director_chats")
		.select("id, owner_user_id")
		.eq("id", chatId)
		.maybeSingle();

	if (!chat?.id) return null;

	const ownerId = chat.owner_user_id as string;
	const base = {
		ownerId,
		chatId: chat.id as string,
	};

	if (ownerId === userId) {
		return { role: "owner", ...base };
	}

	const { data: share } = await supabase
		.from("ai_director_chat_shares")
		.select("role")
		.eq("chat_id", chatId)
		.eq("user_id", userId)
		.maybeSingle();

	const role = normalizeRole(share?.role);
	if (!role) return null;
	return { role, ...base };
}

/**
 * Throw `ChatAccessError` (404/403) if the user can't act on `chatId` at the
 * requested role. Returns the resolved membership on success.
 */
export async function assertChatAccess(
	supabase: SupabaseClient,
	chatId: string,
	userId: string,
	required: ChatRole = "viewer",
): Promise<ChatMembership> {
	const membership = await getChatMembership(supabase, chatId, userId);
	if (!membership) {
		throw new ChatAccessError("Chat not found", 404);
	}
	if (ROLE_RANK[membership.role] < ROLE_RANK[required]) {
		throw new ChatAccessError(`Requires ${required} role on chat`, 403);
	}
	return membership;
}

export interface SharedChatEntry {
	id: string;
	owner_id: string;
	role: ChatRole;
}

/**
 * Return chats shared *with* `userId` (excludes ones they own). Used to augment
 * the owned list so collaborators see shared chats too.
 */
export async function listSharedChats(
	supabase: SupabaseClient,
	userId: string,
): Promise<SharedChatEntry[]> {
	if (!userId) return [];

	const { data, error } = await supabase
		.from("ai_director_chat_shares")
		.select("role, chat:chat_id(id, owner_user_id)")
		.eq("user_id", userId);

	if (error) throw new ChatAccessError(error.message, 500);

	const out: SharedChatEntry[] = [];
	for (const row of data ?? []) {
		const c = Array.isArray(row.chat) ? row.chat[0] : row.chat;
		if (!c?.id) continue;
		const role = normalizeRole(row.role);
		if (!role) continue;
		out.push({
			id: c.id as string,
			owner_id: c.owner_user_id as string,
			role,
		});
	}
	return out;
}
