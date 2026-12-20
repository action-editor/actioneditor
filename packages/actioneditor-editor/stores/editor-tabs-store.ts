import { create } from "zustand";
import { getEditorHost } from "@/packages/editor-host";

/**
 * editor-tabs-store — the open templates, as tabs.
 *
 * One source of truth shared by the tab bar, the hidden session realms, and the
 * MCP relay: every entry here is an `editor_sessions` row, so "what the user sees
 * open" and "where an agent's edit lands" can never drift apart.
 *
 * The store holds no project state. A tab is a pointer to a realm that holds the
 * project — the main page realm for the active tab, a hidden iframe for the rest
 * — which is why switching tabs is free and why a hibernated tab is still a tab.
 */

export type EditorTabSurface = "tab" | "iframe" | "worker";
export type EditorTabStatus = "live" | "hibernated" | "closed";

export interface EditorTab {
	sessionId: string;
	/** Null until the project has been saved once. */
	templateId: string | null;
	name: string;
	surface: EditorTabSurface;
	status: EditorTabStatus;
	/** Whether the realm holding it is actually alive right now. */
	realmOnline: boolean;
	lastEditAt: string;
	/** Device id of the realm this page spawned for the tab, when it did. */
	realmDeviceId?: string | null;
	/**
	 * The realm the registry says holds the session (any tab's, or this page's
	 * own), when one does. With {@link realmOnline}, a session another live realm
	 * holds gets no frame here: a second copy only splits its calls.
	 */
	holderDeviceId?: string | null;
	/** What an agent is doing in this tab, for the per-tab activity badge. */
	activity?: { tool: string; message?: string | null } | null;
	/** Pipeline this session was opened from, when we know it. */
	pipelineId?: string | null;
}

interface EditorTabsState {
	tabs: EditorTab[];
	/** The session shown in the main realm. Null before the first tab opens. */
	activeSessionId: string | null;
	/** How many realms may hold a project at once, from the host's hardware. */
	maxLiveSessions: number;
	setTabs: (tabs: EditorTab[]) => void;
	upsertTab: (tab: EditorTab) => void;
	removeTab: (sessionId: string) => void;
	setActiveSession: (sessionId: string | null) => void;
	setMaxLiveSessions: (max: number) => void;
	setTabActivity: (sessionId: string, activity: EditorTab["activity"]) => void;
	setRealmDeviceId: (sessionId: string, deviceId: string | null) => void;
	/** A realm parked this session, which the registry list has yet to show. */
	noteSessionParked: (sessionId: string) => void;
	/** Pull the authoritative list from the registry. */
	refresh: () => Promise<void>;
}

/** Newest edit first — the order the tab bar shows and the LRU evicts from. */
function byRecency(a: EditorTab, b: EditorTab): number {
	return (b.lastEditAt ?? "").localeCompare(a.lastEditAt ?? "");
}

interface SessionPayload {
	id: string;
	templateId: string | null;
	title: string | null;
	surface: EditorTabSurface;
	status: EditorTabStatus;
	realmOnline: boolean;
	lastEditAt: string;
	pipelineId?: string | null;
	deviceId?: string | null;
}

function tabFromSession(
	session: SessionPayload,
	existing?: EditorTab,
): EditorTab {
	return {
		sessionId: session.id,
		templateId: session.templateId,
		name: session.title || existing?.name || "Untitled",
		surface: session.surface,
		status: session.status,
		realmOnline: session.realmOnline,
		lastEditAt: session.lastEditAt,
		// Server-side state never knows which iframe this page spawned, so local
		// realm bookkeeping survives a refresh.
		realmDeviceId: existing?.realmDeviceId ?? null,
		holderDeviceId: session.deviceId ?? null,
		activity: existing?.activity ?? null,
		pipelineId: session.pipelineId ?? existing?.pipelineId ?? null,
	};
}

export const useEditorTabsStore = create<EditorTabsState>((set, get) => ({
	tabs: [],
	activeSessionId: null,
	// Starts at one live session: multi-session is enabled deliberately, from
	// measured hardware headroom, not by default. See editor-session-capacity.ts.
	maxLiveSessions: 1,

	setTabs: (tabs) => set({ tabs: [...tabs].sort(byRecency) }),

	upsertTab: (tab) =>
		set((state) => {
			const next = state.tabs.filter((t) => t.sessionId !== tab.sessionId);
			next.push(tab);
			return { tabs: next.sort(byRecency) };
		}),

	removeTab: (sessionId) =>
		set((state) => ({
			tabs: state.tabs.filter((t) => t.sessionId !== sessionId),
			activeSessionId:
				state.activeSessionId === sessionId ? null : state.activeSessionId,
		})),

	setActiveSession: (sessionId) => set({ activeSessionId: sessionId }),

	setMaxLiveSessions: (max) =>
		set({ maxLiveSessions: Math.max(1, Math.round(max)) }),

	setTabActivity: (sessionId, activity) =>
		set((state) => ({
			tabs: state.tabs.map((t) =>
				t.sessionId === sessionId ? { ...t, activity } : t,
			),
		})),

	setRealmDeviceId: (sessionId, deviceId) =>
		set((state) => ({
			tabs: state.tabs.map((t) =>
				t.sessionId === sessionId ? { ...t, realmDeviceId: deviceId } : t,
			),
		})),

	noteSessionParked: (sessionId) =>
		set((state) => ({
			tabs: state.tabs.map((t) =>
				t.sessionId === sessionId && t.status === "live"
					? { ...t, status: "hibernated", realmOnline: false }
					: t,
			),
		})),

	refresh: async () => {
		// A guest's sessions live nowhere but this tab.
		if (!getEditorHost().sync.account) return;
		try {
			const res = await fetch("/api/editor/sessions", {
				credentials: "include",
			});
			if (!res.ok) return;
			const data = (await res.json()) as {
				sessions?: SessionPayload[];
				activity?: Record<string, { tool: string }>;
			};
			const existing = new Map(get().tabs.map((t) => [t.sessionId, t]));
			set({
				tabs: (data.sessions ?? [])
					.map((s) => {
						const tab = tabFromSession(s, existing.get(s.id));
						// Agent activity comes from the job queue: a background tab's work
						// runs in an iframe this realm cannot observe directly.
						tab.activity = data.activity?.[s.id] ?? null;
						return tab;
					})
					.sort(byRecency),
			});
		} catch {
			// The tab bar is a view of the registry; a failed poll just shows the
			// last known list rather than emptying it.
		}
	},
}));
