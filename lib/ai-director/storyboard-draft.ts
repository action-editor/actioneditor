/**
 * A storyboard draft outlives the tab. The chat keeps the open draft in
 * `ai_director_chats` (status `draft` while the card is up, `saved` once it
 * builds or is put away) so a refresh restores the plan and Undo has versions
 * to go back to.
 */

export interface StoryboardDraftState {
	/** slide_plan args, the same object the next turn sends back. */
	slideDraft: Record<string, unknown>;
	/** Tool notes the flow needs to continue (markers, …). */
	transcript: string;
	/** Earlier drafts, oldest first, for Undo. Capped. */
	history: Record<string, unknown>[];
	title?: string;
	targetSeconds?: number;
	profile?: string;
	review?: "model" | "heuristic";
}

export const DRAFT_TITLE_PREFIX = "Storyboard: ";
export const DRAFT_HISTORY_LIMIT = 12;

/** Push the current draft onto the history before it changes. */
export function pushDraftHistory(history: Record<string, unknown>[], current: Record<string, unknown> | null): Record<string, unknown>[] {
	if (!current) return history;
	const next = [...history, current];
	return next.length > DRAFT_HISTORY_LIMIT ? next.slice(next.length - DRAFT_HISTORY_LIMIT) : next;
}

interface ChatRow {
	id: string;
	title?: string | null;
	status?: string | null;
	pipeline_id?: string | null;
	session_state?: Record<string, unknown> | null;
	updated_at?: string | null;
}

async function json<T>(res: Response): Promise<T | null> {
	if (!res.ok) return null;
	return (await res.json().catch(() => null)) as T | null;
}

/** Create or update the chat row that holds this draft. Returns the row id. */
export async function saveStoryboardDraft(opts: {
	chatId: string | null;
	pipelineId: string | null;
	state: StoryboardDraftState;
	signal?: AbortSignal;
}): Promise<string | null> {
	const title = `${DRAFT_TITLE_PREFIX}${(opts.state.title ?? "Slideshow").slice(0, 80)}`;
	const body = {
		title,
		sessionState: { storyboard: opts.state },
		...(opts.chatId ? { id: opts.chatId, status: "draft" } : { pipelineId: opts.pipelineId, messages: [] }),
	};
	const res = await fetch("/api/ai-director-chats", {
		method: opts.chatId ? "PATCH" : "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: opts.signal,
	}).catch(() => null);
	if (!res) return opts.chatId;
	const data = await json<{ chat?: ChatRow }>(res);
	return data?.chat?.id ?? opts.chatId;
}

/** The draft built, or was put away: mark the row saved so it is not restored again. False when the server did not take that. */
export async function finishStoryboardDraft(chatId: string | null): Promise<boolean> {
	if (!chatId) return true;
	const res = await fetch("/api/ai-director-chats", {
		method: "PATCH",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ id: chatId, status: "saved" }),
	}).catch(() => null);
	return res?.ok ?? false;
}

/** The chat row a plan is kept in, and the saves of it, one after the other: two at once would each make a row. */
export interface StoryboardDraftRow {
	id: string | null;
	saves: Promise<void>;
}

export const storyboardDraftRow = (id: string | null = null): StoryboardDraftRow => ({ id, saves: Promise.resolve() });

/** The caller's newest open draft (on this pipeline, when given). */
export async function loadOpenStoryboardDraft(
	pipelineId: string | null,
): Promise<{ chatId: string; state: StoryboardDraftState } | null> {
	const params = new URLSearchParams();
	if (pipelineId) params.set("pipelineId", pipelineId);
	const list = await fetch(`/api/ai-director-chats?${params}`, { credentials: "include" }).then((r) => json<{ chats?: ChatRow[]; owned?: ChatRow[] }>(r)).catch(() => null);
	const rows = list?.chats ?? list?.owned ?? [];
	const row = rows.find(
		(r) => r.status === "draft" && !("shared_role" in r) && typeof r.title === "string" && r.title.startsWith(DRAFT_TITLE_PREFIX),
	);
	if (!row) return null;
	const full = await fetch(`/api/ai-director-chats?id=${encodeURIComponent(row.id)}`, { credentials: "include" }).then((r) => json<{ chat?: ChatRow }>(r)).catch(() => null);
	const state = full?.chat?.session_state?.storyboard as StoryboardDraftState | undefined;
	if (!state || !state.slideDraft || !Array.isArray(state.slideDraft.slides) || !state.slideDraft.slides.length) return null;
	return { chatId: row.id, state: { ...state, history: Array.isArray(state.history) ? state.history : [] } };
}
