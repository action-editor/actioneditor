/**
 * The editor's Community section:
 * the site's boards from /api/community, which board's panel is open and
 * which thread fills the main area. The rail, the panel and the thread view
 * read this store; choosing a pipeline, a livestream or a course closes it.
 *
 * No Realtime (owner rule): lists are read again when opened, after posting
 * and from the refresh buttons (`listVersion`, `threadVersion`).
 *
 * Action Editor's own boards follow this site's (from /api/ae/community, marked
 * `source`; lib/learn/types.ts), read and written as the member's linked account.
 *
 * The sources are a registry (lib/learn/sources.ts): this site's, Action
 * Editor's, then any other remote site the owner allowed (Action Editor's
 * answer names them; their boards are added when they arrive). A source that
 * cannot be read shows nothing; only this site's own failing is an error.
 * A new source is added there, not here: this store asks every source the
 * same way (`loadLearnLists`) and has no address of its own
 * (test/learn-sources.test.ts checks that). `aeLinked` is the one field kept
 * for Action Editor by name; `linked` holds every remote's.
 */

import { create } from "zustand";
import type { BoardListItem } from "@/lib/community/types";
import { ACTION_EDITOR_SOURCE, BUILT_IN_LEARN_SOURCES, isRemoteLearnSource, type LearnSource, loadLearnLists } from "@/lib/learn/sources";
import { learnApiBase } from "@/lib/learn/types";
import { getEditorHost } from "@/packages/editor-host";

/** `activeThreadId` while the person writes a new thread. */
export const NEW_THREAD = "new";

type CommunityState = {
	boards: BoardListItem[];
	loaded: boolean;
	loading: boolean;
	error: string | null;
	signedIn: boolean;
	owner: boolean;
	/** The member linked their Action Editor account here. */
	aeLinked: boolean;
	/** Per remote source id (`action-editor`, `remote:<host>`): the member linked their account there. */
	linked: Record<string, boolean>;
	activeBoardId: string | null;
	activeThreadId: string | null;
	/** The board panel is folded away while its board stays chosen. */
	panelCollapsed: boolean;
	/** Bumped to read the open board's thread list again. */
	listVersion: number;
	/** Bumped to read the open thread again. */
	threadVersion: number;
	load: (force?: boolean) => Promise<void>;
	selectBoard: (id: string | null) => void;
	openThread: (id: string | null) => void;
	setPanelCollapsed: (collapsed: boolean) => void;
	refreshList: () => void;
	refreshThread: () => void;
	close: () => void;
};

/** The chosen board when the member may not read it: its sales page shows instead of its threads. */
export function lockedBoard(s: Pick<CommunityState, "boards" | "activeBoardId">): BoardListItem | undefined {
	const board = s.boards.find((b) => b.id === s.activeBoardId);
	return board && !board.open ? board : undefined;
}

let inflight: Promise<void> | null = null;
/** Counts loads, so a slow extra source of an earlier load never lands on a later one's list. */
let generation = 0;

const failMessage = (status: number) => `The community could not be read (${status}).`;

export const useCommunityStore = create<CommunityState>((set, get) => ({
	boards: [],
	loaded: false,
	loading: false,
	error: null,
	signedIn: false,
	owner: false,
	aeLinked: false,
	linked: {},
	activeBoardId: null,
	activeThreadId: null,
	panelCollapsed: false,
	listVersion: 0,
	threadVersion: 0,
	load: (force = false) => {
		if (inflight) return inflight;
		if (get().loaded && !force) return Promise.resolve();
		// No site behind the page (the desktop app's own copy): there are no boards to read.
		if (!getEditorHost().site.api) {
			set({ boards: [], signedIn: false, aeLinked: false, linked: {}, owner: false, loaded: true, error: null });
			return Promise.resolve();
		}
		set({ loading: true });
		inflight = (async () => {
			const mine = ++generation;
			try {
				const lists = await loadLearnLists<BoardListItem>(BUILT_IN_LEARN_SOURCES, "boards", { failMessage });
				set({
					boards: lists.items,
					signedIn: lists.signedIn,
					aeLinked: lists.linked[ACTION_EDITOR_SOURCE] === true,
					linked: lists.linked,
					owner: lists.owner,
					loaded: true,
					error: null,
				});
				// Other remote sites are extra: their boards follow when (and if) they answer.
				if (lists.more.length) {
					void loadLearnLists<BoardListItem>(lists.more, "boards")
						.then((extra) => {
							if (mine !== generation) return;
							const ids = new Set<string>(extra.answers.map((a) => a.source));
							set({
								boards: [...get().boards.filter((b) => !b.source || !ids.has(b.source)), ...extra.items],
								linked: { ...get().linked, ...extra.linked },
							});
						})
						.catch(() => {});
				}
			} catch (e) {
				set({ error: e instanceof Error ? e.message : String(e), loaded: true });
			} finally {
				set({ loading: false });
				inflight = null;
			}
		})();
		return inflight;
	},
	selectBoard: (id) => set({ activeBoardId: id, activeThreadId: null, panelCollapsed: false }),
	openThread: (id) => set({ activeThreadId: id }),
	setPanelCollapsed: (collapsed) => set({ panelCollapsed: collapsed }),
	refreshList: () => set({ listVersion: get().listVersion + 1 }),
	refreshThread: () => set({ threadVersion: get().threadVersion + 1 }),
	close: () => set({ activeBoardId: null, activeThreadId: null }),
}));

/**
 * A thread named in the page's address (`?thread=<id>`, the link in a reply
 * email): open it once, then take it out of the address.
 */
export function takeThreadFromAddress(): string | null {
	if (typeof window === "undefined") return null;
	const url = new URL(window.location.href);
	const id = url.searchParams.get("thread");
	if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
	url.searchParams.delete("thread");
	window.history.replaceState(window.history.state, "", url.toString());
	return id;
}

/** Where the open board's routes are: this site's, or Action Editor's through /api/ae. */
export function useBoardSource(): { base: string; remote: boolean; source: LearnSource | undefined } {
	const source = useCommunityStore((s) => s.boards.find((b) => b.id === s.activeBoardId)?.source);
	return { base: learnApiBase(source), remote: isRemoteLearnSource(source), source };
}
