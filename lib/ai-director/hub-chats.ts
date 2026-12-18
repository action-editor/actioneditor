/**
 * Saved Director conversations: the chat in the Director box (TourHub), kept
 * so it can be reopened. A signed-in account keeps them as
 * `ai_director_chats` rows marked `session_state.kind = "director"`; a guest
 * (and the Claude artifact, which runs as one) keeps them in this browser
 * (packages/actioneditor-editor/services/local-director-chats.ts).
 *
 * What is kept is the conversation, not its live controls: choices, asks,
 * storyboard and publish cards, upgrade and walkthrough buttons belong to the
 * moment they were shown, so a reopened chat shows the words and any rendered
 * video that can still be played. An open storyboard keeps its own draft row
 * (storyboard-draft.ts).
 */

export const DIRECTOR_CHAT_KIND = "director";

/** Kept per conversation, at most; older turns drop off the front. */
export const DIRECTOR_CHAT_MAX_MESSAGES = 200;
const MAX_TEXT = 8000;
const MAX_TITLE = 80;

export interface DirectorChatVideo {
	url: string;
	title?: string;
	ratioId?: string;
}

export interface DirectorChatMessage {
	id: string;
	role: "user" | "assistant";
	text: string;
	/** English for the model when `text` is a translated canned bubble. */
	modelText?: string;
	videos?: DirectorChatVideo[];
}

/** What a reopened chat needs besides its messages. */
export interface DirectorChatState {
	kind: typeof DIRECTOR_CHAT_KIND;
	/** The video task in progress when the chat was left, so the next turn continues it. */
	transcript?: string;
	pipelineId?: string | null;
	pipelineName?: string | null;
}

export interface DirectorChatSummary {
	id: string;
	title: string;
	updatedAt: string;
}

export interface DirectorChat extends DirectorChatSummary {
	messages: DirectorChatMessage[];
	state: DirectorChatState;
}

/** The fields of a chat bubble this module reads; TourHub's ChatMsg has them. */
export interface DirectorChatBubble {
	id: string;
	role: "user" | "assistant";
	text: string;
	modelText?: string;
	pending?: boolean;
	videos?: Array<{ url: string; title?: string; ratioId?: string }>;
}

function cleanText(value: unknown): string {
	return typeof value === "string" ? value.slice(0, MAX_TEXT) : "";
}

/** A video URL that still plays after a reload: not a page-local blob or data URL. */
function keepableVideoUrl(url: unknown): url is string {
	return typeof url === "string" && /^(https?:|local:)/i.test(url);
}

/**
 * The bubbles worth keeping, in order: no "working on it" placeholders, no
 * empty bubbles, and only the plain parts of each.
 */
export function directorChatMessages(bubbles: readonly DirectorChatBubble[]): DirectorChatMessage[] {
	const out: DirectorChatMessage[] = [];
	for (const b of bubbles) {
		if (!b || b.pending) continue;
		if (b.role !== "user" && b.role !== "assistant") continue;
		const text = cleanText(b.text);
		const videos = (b.videos ?? [])
			.filter((v) => v && keepableVideoUrl(v.url))
			.map((v) => ({
				url: v.url,
				...(typeof v.title === "string" && v.title ? { title: v.title.slice(0, MAX_TITLE) } : {}),
				...(typeof v.ratioId === "string" && v.ratioId ? { ratioId: v.ratioId } : {}),
			}));
		if (!text.trim() && videos.length === 0) continue;
		out.push({
			id: typeof b.id === "string" && b.id ? b.id : Math.random().toString(36).slice(2, 10),
			role: b.role,
			text,
			...(typeof b.modelText === "string" && b.modelText ? { modelText: cleanText(b.modelText) } : {}),
			...(videos.length > 0 ? { videos } : {}),
		});
	}
	return out.slice(-DIRECTOR_CHAT_MAX_MESSAGES);
}

/** A chat is worth keeping once the person has said something in it. */
export function hasUserTurn(messages: readonly DirectorChatMessage[]): boolean {
	return messages.some((m) => m.role === "user" && m.text.trim().length > 0);
}

/** The person's first message, on one line and short: the chat's name in the list. */
export function directorChatTitle(messages: readonly DirectorChatMessage[]): string {
	const first = messages.find((m) => m.role === "user" && m.text.trim());
	const line = (first?.text ?? "").replace(/\s+/g, " ").trim();
	if (!line) return "Director chat";
	// "Storyboard: " names a storyboard draft row (storyboard-draft.ts); a chat must not look like one.
	const safe = /^storyboard:/i.test(line) ? `“${line}”` : line;
	return safe.length > MAX_TITLE ? `${safe.slice(0, MAX_TITLE - 1).trimEnd()}…` : safe;
}

/** Read stored messages back, dropping anything malformed. */
export function readDirectorChatMessages(value: unknown): DirectorChatMessage[] {
	if (!Array.isArray(value)) return [];
	return directorChatMessages(
		value.filter(
			(m): m is DirectorChatBubble =>
				!!m && typeof m === "object" && typeof (m as { text?: unknown }).text === "string",
		),
	);
}

/** Read a stored session_state back as a Director chat's state, or null when it is another kind. */
export function readDirectorChatState(value: unknown): DirectorChatState | null {
	if (!value || typeof value !== "object") return null;
	const v = value as Record<string, unknown>;
	if (v.kind !== DIRECTOR_CHAT_KIND) return null;
	return {
		kind: DIRECTOR_CHAT_KIND,
		...(typeof v.transcript === "string" && v.transcript ? { transcript: v.transcript } : {}),
		pipelineId: typeof v.pipelineId === "string" ? v.pipelineId : null,
		pipelineName: typeof v.pipelineName === "string" ? v.pipelineName : null,
	};
}

// ─── Account store: /api/ai-director-chats ──────────────────────────────────

const BASE = "/api/ai-director-chats";

interface ChatRow {
	id: string;
	title?: string | null;
	updated_at?: string | null;
	messages?: unknown;
	session_state?: unknown;
	shared_role?: string;
}

async function readJson<T>(res: Response): Promise<T> {
	const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
	if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
	return data as T;
}

/** The account's own Director chats, newest first. */
export async function listAccountDirectorChats(): Promise<DirectorChatSummary[]> {
	const res = await fetch(`${BASE}?kind=${DIRECTOR_CHAT_KIND}`, { credentials: "include" });
	const data = await readJson<{ chats?: ChatRow[] }>(res);
	return (data.chats ?? [])
		.filter((row) => !row.shared_role)
		.map((row) => ({
			id: row.id,
			title: row.title || "Director chat",
			updatedAt: row.updated_at || new Date(0).toISOString(),
		}))
		.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function loadAccountDirectorChat(id: string): Promise<DirectorChat | null> {
	const res = await fetch(`${BASE}?id=${encodeURIComponent(id)}`, { credentials: "include" });
	if (res.status === 404 || res.status === 403) return null;
	const data = await readJson<{ chat?: ChatRow }>(res);
	const row = data.chat;
	if (!row) return null;
	const state = readDirectorChatState(row.session_state);
	if (!state) return null;
	return {
		id: row.id,
		title: row.title || "Director chat",
		updatedAt: row.updated_at || new Date(0).toISOString(),
		messages: readDirectorChatMessages(row.messages),
		state,
	};
}

/** Create (no id) or update the row; returns its id. */
export async function saveAccountDirectorChat(chat: {
	id: string | null;
	title: string;
	messages: DirectorChatMessage[];
	state: DirectorChatState;
}): Promise<string> {
	const body = chat.id
		? { id: chat.id, title: chat.title, messages: chat.messages, sessionState: chat.state }
		: { title: chat.title, messages: chat.messages, sessionState: chat.state };
	const res = await fetch(BASE, {
		method: chat.id ? "PATCH" : "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const data = await readJson<{ chat?: ChatRow }>(res);
	if (!data.chat?.id) throw new Error("The chat was not saved");
	return data.chat.id;
}

export async function deleteAccountDirectorChat(id: string): Promise<void> {
	const res = await fetch(`${BASE}?id=${encodeURIComponent(id)}`, {
		method: "DELETE",
		credentials: "include",
	});
	await readJson<{ ok?: boolean }>(res);
}
