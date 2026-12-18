/**
 * chat-store.ts — client wrappers around the AI Director chat persistence API
 * (`/api/ai-director-chats`). Thin fetch helpers plus a debounced saver so the
 * panel can persist after every turn without hammering the server.
 *
 * Chats are private per-user by default; sharing is opt-in via the `/shares`
 * sub-route. All access checks happen server-side (service role).
 */

import type { InterpretTurn } from "./interpreter";

// ─── Wire types ───────────────────────────────────────────────────────────────

/** A single chat bubble, mirrors AiDirectorPanel's local ChatMessage. */
export interface StoredChatMessage {
	id: string;
	role: "user" | "assistant";
	text: string;
	undoable?: boolean;
	undoSteps?: number;
	/** Set on resumed messages so the panel disables the (stale) Undo. */
	historical?: boolean;
}

/** A pipeline-setting change applied through the chat (for resume + revert). */
export interface PipelineEditRecord {
	path: string;
	prev: unknown;
	next: unknown;
	appliedAt: string;
}

/** DirectorSession resume metadata persisted alongside the transcript. */
export interface StoredSessionState {
	history?: InterpretTurn[];
	topic?: string;
	aspectRatio?: string;
	pipelineEdits?: PipelineEditRecord[];
}

export interface ChatRecord {
	id: string;
	owner_user_id: string;
	pipeline_id: string | null;
	template_id: string | null;
	queue_id: string | null;
	title: string;
	status: "draft" | "saved";
	visibility: "private" | "shared";
	messages: StoredChatMessage[];
	session_state: StoredSessionState;
	created_at: string;
	updated_at: string;
	/** Present only on chats shared *with* the caller. */
	shared_role?: "viewer" | "editor";
}

/** Lightweight summary used by the History picker (no messages payload). */
export interface ChatSummary {
	id: string;
	pipeline_id: string | null;
	template_id: string | null;
	queue_id: string | null;
	title: string;
	status: "draft" | "saved";
	visibility: "private" | "shared";
	created_at: string;
	updated_at: string;
	shared_role?: "viewer" | "editor";
}

export interface ChatShare {
	user_id: string;
	role: "viewer" | "editor";
	user_name: string;
	user_email: string | null;
	created_at: string;
}

const BASE = "/api/ai-director-chats";

async function jsonOrThrow(res: Response): Promise<unknown> {
	if (!res.ok) {
		let detail = "";
		try {
			const body = (await res.json()) as { error?: string };
			detail = body?.error ? `: ${body.error}` : "";
		} catch {
			/* ignore */
		}
		throw new Error(`${res.status}${detail}`);
	}
	return res.json();
}

// ─── CRUD ─────────────────────────────────────────────────────────────────────

export async function createChat(body: {
	pipelineId?: string | null;
	templateId?: string | null;
	title?: string;
	messages?: StoredChatMessage[];
	sessionState?: StoredSessionState;
}): Promise<ChatRecord> {
	const res = await fetch(BASE, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify(body),
	});
	const data = (await jsonOrThrow(res)) as { chat: ChatRecord };
	return data.chat;
}

export async function loadChat(id: string): Promise<ChatRecord> {
	const res = await fetch(`${BASE}?id=${encodeURIComponent(id)}`, {
		credentials: "include",
	});
	const data = (await jsonOrThrow(res)) as { chat: ChatRecord };
	return data.chat;
}

/** The caller's own chats and the ones shared with them. */
export async function listChats(params: {
	pipelineId?: string | null;
	templateId?: string | null;
}): Promise<ChatSummary[]> {
	const qs = new URLSearchParams();
	if (params.pipelineId) qs.set("pipelineId", params.pipelineId);
	if (params.templateId) qs.set("templateId", params.templateId);
	const res = await fetch(`${BASE}?${qs.toString()}`, { credentials: "include" });
	const data = (await jsonOrThrow(res)) as { chats: ChatSummary[] };
	return data.chats ?? [];
}

export interface SaveChatPatch {
	messages?: StoredChatMessage[];
	sessionState?: StoredSessionState;
	title?: string;
	status?: "draft" | "saved";
	templateId?: string | null;
	queueId?: string | null;
	visibility?: "private" | "shared";
}

export async function saveChat(id: string, patch: SaveChatPatch): Promise<ChatRecord> {
	const res = await fetch(BASE, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ id, ...patch }),
	});
	const data = (await jsonOrThrow(res)) as { chat: ChatRecord };
	return data.chat;
}

export async function deleteChat(id: string): Promise<void> {
	const res = await fetch(`${BASE}?id=${encodeURIComponent(id)}`, {
		method: "DELETE",
		credentials: "include",
	});
	await jsonOrThrow(res);
}

/**
 * Returns a debounced save function bound to one chat id. Coalesces rapid
 * patches (the latest wins) and flushes after `delayMs`. The returned function
 * exposes `.flush()` to force an immediate save (e.g. on unmount).
 */
export function makeDebouncedSaver(id: string, delayMs = 800) {
	let timer: ReturnType<typeof setTimeout> | null = null;
	let pending: SaveChatPatch = {};

	const flush = async () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
		if (Object.keys(pending).length === 0) return;
		const patch = pending;
		pending = {};
		try {
			await saveChat(id, patch);
		} catch (err) {
			console.warn("[ai-director chat-store] save failed:", err);
		}
	};

	const save = (patch: SaveChatPatch) => {
		pending = { ...pending, ...patch };
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => void flush(), delayMs);
	};

	return Object.assign(save, { flush });
}

// ─── Sharing ──────────────────────────────────────────────────────────────────

export async function listShares(chatId: string): Promise<ChatShare[]> {
	const res = await fetch(`${BASE}/shares?chatId=${encodeURIComponent(chatId)}`, {
		credentials: "include",
	});
	const data = (await jsonOrThrow(res)) as { shares: ChatShare[] };
	return data.shares ?? [];
}

export async function shareChat(
	chatId: string,
	userIdentifier: string,
	role: "viewer" | "editor" = "viewer",
): Promise<ChatShare> {
	const res = await fetch(`${BASE}/shares`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ chatId, userIdentifier, role }),
	});
	const data = (await jsonOrThrow(res)) as { share: ChatShare };
	return data.share;
}

export async function unshareChat(chatId: string, userId?: string): Promise<void> {
	const qs = new URLSearchParams({ chatId });
	if (userId) qs.set("userId", userId);
	const res = await fetch(`${BASE}/shares?${qs.toString()}`, {
		method: "DELETE",
		credentials: "include",
	});
	await jsonOrThrow(res);
}
