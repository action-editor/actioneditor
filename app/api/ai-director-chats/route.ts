import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	assertChatAccess,
	listSharedChats,
	ChatAccessError,
} from "@/lib/ai-director/chat-access";
import { DIRECTOR_CHAT_KIND } from "@/lib/ai-director/hub-chats";

/**
 * AI Director Chats API
 *
 * Per-user (private by default) persistence for AI video chat sessions.
 *
 * GET    /api/ai-director-chats[?pipelineId=][&templateId=]  (list: own + shared with me)
 * GET    /api/ai-director-chats?kind=director (list: own Director-box chats, lib/ai-director/hub-chats.ts)
 * GET    /api/ai-director-chats?id=...        (one chat, full messages + session_state)
 * POST   /api/ai-director-chats               (create)
 * PATCH  /api/ai-director-chats               (update messages/session_state/title/status/links)
 * DELETE /api/ai-director-chats?id=...        (owner only)
 */

const LIST_COLUMNS =
	"id, owner_user_id, pipeline_id, template_id, queue_id, title, status, visibility, created_at, updated_at";

async function getInternalUser() {
	const cookieStore = await cookies();
	return readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
}

// ─── GET ─────────────────────────────────────────────────────────────────────

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const { searchParams } = request.nextUrl;
	const id = searchParams.get("id");
	const supabase = getServiceSupabase();

	// Single chat (full payload) — requires viewer access.
	if (id) {
		try {
			await assertChatAccess(supabase, id, userId, "viewer");
		} catch (e) {
			if (e instanceof ChatAccessError) {
				return Response.json({ error: e.message }, { status: e.status });
			}
			throw e;
		}
		const { data, error } = await supabase
			.from("ai_director_chats")
			.select("*")
			.eq("id", id)
			.maybeSingle();
		if (error) return Response.json({ error: error.message }, { status: 500 });
		if (!data) return Response.json({ error: "Not found" }, { status: 404 });
		return Response.json({ chat: data });
	}

	// List (summaries) of the caller's chats, optionally scoped to a pipeline/template.
	const pipelineId = searchParams.get("pipelineId");
	const templateId = searchParams.get("templateId");

	// Director-box conversations are their own list; the other lists leave them out.
	if (searchParams.get("kind") === DIRECTOR_CHAT_KIND) {
		const { data, error } = await supabase
			.from("ai_director_chats")
			.select(LIST_COLUMNS)
			.eq("owner_user_id", userId)
			.eq("session_state->>kind", DIRECTOR_CHAT_KIND)
			.order("updated_at", { ascending: false })
			.limit(100);
		if (error) return Response.json({ error: error.message }, { status: 500 });
		return Response.json({ chats: data ?? [] });
	}

	let owned = supabase
		.from("ai_director_chats")
		.select(`${LIST_COLUMNS}, kind:session_state->>kind`)
		.eq("owner_user_id", userId);
	if (pipelineId) owned = owned.eq("pipeline_id", pipelineId);
	if (templateId) owned = owned.eq("template_id", templateId);

	const { data, error } = await owned.order("updated_at", { ascending: false });
	if (error) return Response.json({ error: error.message }, { status: 500 });

	const chats: Record<string, unknown>[] = ((data ?? []) as unknown as Record<string, unknown>[])
		.filter((row) => row.kind !== DIRECTOR_CHAT_KIND)
		.map(({ kind: _kind, ...row }) => row);

	// Augment with chats shared *with* this user (ai_director_chat_shares).
	try {
		const shared = await listSharedChats(supabase, userId);
		const sharedIds = shared.map((s) => s.id);
		if (sharedIds.length > 0) {
			let sq = supabase.from("ai_director_chats").select(LIST_COLUMNS).in("id", sharedIds);
			if (pipelineId) sq = sq.eq("pipeline_id", pipelineId);
			if (templateId) sq = sq.eq("template_id", templateId);
			const { data: sharedChats } = await sq;
			const roleById = new Map(shared.map((s) => [s.id, s.role]));
			for (const c of sharedChats ?? []) {
				chats.push({ ...c, shared_role: roleById.get(c.id as string) ?? "viewer" });
			}
		}
	} catch (e) {
		console.warn("[ai-director-chats] Failed to load shared chats:", e);
	}

	return Response.json({ chats });
}

// ─── POST (create) ───────────────────────────────────────────────────────────

export async function POST(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const supabase = getServiceSupabase();
	const row = {
		owner_user_id: userId,
		pipeline_id: (body.pipelineId as string) ?? null,
		template_id: (body.templateId as string) ?? null,
		title: (body.title as string) || "AI chat",
		messages: (body.messages as unknown[]) ?? [],
		session_state: (body.sessionState as Record<string, unknown>) ?? {},
	};

	const { data, error } = await supabase
		.from("ai_director_chats")
		.insert(row)
		.select()
		.single();

	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ chat: data }, { status: 201 });
}

// ─── PATCH (update) ──────────────────────────────────────────────────────────

export async function PATCH(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const id = body.id as string;
	if (!id) return Response.json({ error: "id required" }, { status: 400 });

	const supabase = getServiceSupabase();

	// Owner or an editor-level collaborator may update.
	try {
		await assertChatAccess(supabase, id, userId, "editor");
	} catch (e) {
		if (e instanceof ChatAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
	if (body.title !== undefined) update.title = body.title;
	if (body.status !== undefined) update.status = body.status;
	if (body.visibility !== undefined) update.visibility = body.visibility;
	if (body.templateId !== undefined) update.template_id = body.templateId;
	if (body.queueId !== undefined) update.queue_id = body.queueId;
	if (body.messages !== undefined) update.messages = body.messages;
	if (body.sessionState !== undefined) update.session_state = body.sessionState;

	const { data, error } = await supabase
		.from("ai_director_chats")
		.update(update)
		.eq("id", id)
		.select()
		.single();

	if (error) return Response.json({ error: error.message }, { status: 500 });
	if (!data) return Response.json({ error: "Not found" }, { status: 404 });
	return Response.json({ chat: data });
}

// ─── DELETE ──────────────────────────────────────────────────────────────────

export async function DELETE(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	const id = request.nextUrl.searchParams.get("id");
	if (!id) return Response.json({ error: "id required" }, { status: 400 });

	const supabase = getServiceSupabase();

	// Only the owner may delete.
	try {
		await assertChatAccess(supabase, id, userId, "owner");
	} catch (e) {
		if (e instanceof ChatAccessError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		throw e;
	}

	const { error } = await supabase.from("ai_director_chats").delete().eq("id", id);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ ok: true });
}
