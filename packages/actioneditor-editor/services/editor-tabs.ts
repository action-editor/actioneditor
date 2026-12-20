"use client";

/**
 * Opening, switching and closing editor tabs.
 *
 * A tab is an `editor_sessions` row, so this module is thin on purpose: it
 * registers (or releases) the session and lets the two things that actually hold
 * state react to it — the host navigation for the visible tab, and
 * EditorSessionFrames for the background ones.
 *
 * Switching hands the template change to the host, which saves the outgoing
 * template before loading the new one, and then re-adopts: the editor's stores are
 * module singletons, so after a switch this realm holds a different session and
 * must say so, or it would keep claiming the previous template's jobs and apply
 * them to the new one. The outgoing session stays open and moves to a hidden
 * realm, which reloads it from the save the host just made.
 */

import { getEditorHost } from "@/packages/editor-host";
import { getDeviceId } from "@/lib/clip/claim";
import { getHostOpenTemplate } from "../editor/host-open-template";
import { useEditorTabsStore } from "../stores/editor-tabs-store";
import {
	adoptEditorSession,
	heldEditorSession,
	releaseEditorSession,
} from "./editor-session-realm";

interface SessionResponse {
	session?: {
		id: string;
		templateId: string | null;
		title: string | null;
		surface: "tab" | "iframe" | "worker";
		status: "live" | "hibernated" | "closed";
		realmOnline: boolean;
		lastEditAt: string;
		pipelineId?: string | null;
	};
}

/**
 * Register a session for a template and return its id.
 *
 * Idempotent per (user, template): the registry rebinds the existing row rather
 * than opening a second tab onto the same template, which is what keeps an agent
 * and the user pointing at the same session.
 */
/**
 * The GHL location this realm is scoped to, when it is the GHL surface at all.
 *
 * Recorded on the session so whatever reopens it later knows which surface to
 * rebuild — a GHL session rehydrated on the app endpoints would browse a media
 * library that does not contain its files.
 */
function ghlLocationId(): string | null {
	if (typeof window === "undefined") return null;
	if (!window.location.pathname.startsWith("/ext")) return null;
	const sp = new URLSearchParams(window.location.search);
	return sp.get("locationId") || sp.get("location_id") || null;
}

export async function registerEditorTab(opts: {
	templateId: string | null;
	title?: string | null;
	pipelineId?: string | null;
	surface?: "tab" | "iframe";
	/**
	 * This session is the one on screen. Marked before the tab is added: a tab that
	 * is listed but not active gets a hidden realm, and that realm would hold a
	 * second copy of the template open right here.
	 */
	activate?: boolean;
}): Promise<string | null> {
	// A guest has no session registry: the one tab is the editor.
	if (!getEditorHost().sync.account) return null;
	try {
		const res = await fetch("/api/editor/sessions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({
				action: "open",
				templateId: opts.templateId,
				title: opts.title ?? null,
				pipelineId: opts.pipelineId ?? null,
				ghlLocationId: ghlLocationId(),
				surface: opts.surface ?? "tab",
				// The tab on screen holds what it shows: named on the row, so a
				// frame in another app tab does not open a second copy of it.
				...(opts.activate ? { deviceId: getDeviceId() } : {}),
			}),
		});
		if (!res.ok) return null;
		const { session } = (await res.json()) as SessionResponse;
		if (!session) return null;
		if (opts.activate) useEditorTabsStore.getState().setActiveSession(session.id);
		useEditorTabsStore.getState().upsertTab({
			sessionId: session.id,
			templateId: session.templateId,
			name: session.title || opts.title || "Untitled",
			surface: session.surface,
			status: session.status,
			realmOnline: session.realmOnline,
			lastEditAt: session.lastEditAt,
			pipelineId: session.pipelineId ?? opts.pipelineId ?? null,
		});
		return session.id;
	} catch {
		return null;
	}
}

/**
 * Open a template as a tab and show it. The current tab stays open — it becomes a
 * background realm, which is the whole point.
 */
export async function openEditorTab(opts: {
	templateId: string;
	title?: string | null;
	pipelineId?: string | null;
}): Promise<void> {
	const sessionId = await registerEditorTab({
		...opts,
		surface: "tab",
		activate: true,
	});
	const open = getHostOpenTemplate();
	// The host saves the outgoing template before swapping, which is what lets the
	// session it belonged to be reloaded later in a background realm.
	if (open) await open(opts.templateId);
	// Re-adopt *after* the swap: this realm now holds a different template, and
	// leaving the old session claimed here is precisely the mis-routing the
	// registry exists to stop — jobs for the previous template would be applied
	// to this one.
	if (sessionId) adoptEditorSession(sessionId, opts.templateId);
}

/** Show an already-open tab. */
export async function activateEditorTab(opts: {
	sessionId: string;
	templateId: string | null;
}): Promise<void> {
	const store = useEditorTabsStore.getState();
	if (store.activeSessionId === opts.sessionId) return;
	store.setActiveSession(opts.sessionId);
	// A session with no template has never been saved, so there is nothing to
	// navigate to: it only exists in the realm that holds it.
	if (!opts.templateId) return;
	const open = getHostOpenTemplate();
	if (open) await open(opts.templateId);
	adoptEditorSession(opts.sessionId, opts.templateId);
}

/** Close a tab for good. Its realm releases the session as it unmounts. */
export async function closeEditorTab(sessionId: string): Promise<void> {
	useEditorTabsStore.getState().removeTab(sessionId);
	if (!getEditorHost().sync.account) return;
	try {
		await fetch("/api/editor/sessions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ action: "close", sessionId }),
		});
	} catch {
		// The next refresh re-reads the registry; a failed close just leaves the tab
		// open rather than desyncing it.
		void useEditorTabsStore.getState().refresh();
	}
}

/**
 * Make sure the project this realm has open is a registered session, and mark it
 * active. Called by the tab bar on mount so an editor opened by direct
 * navigation (or by the host's own template switch) shows up as a tab.
 */
export async function adoptCurrentEditorTab(opts: {
	templateId: string | null;
	title?: string | null;
	pipelineId?: string | null;
}): Promise<void> {
	if (!getEditorHost().sync.account) return;
	const held = heldEditorSession();
	// Already holding the session for this template: nothing to do.
	if (held && held.templateId === opts.templateId) {
		useEditorTabsStore.getState().setActiveSession(held.sessionId);
		return;
	}
	// A project with no template id yet (a blank the user has not saved) has no
	// session to look up, so the one this realm holds is the right one.
	if (held && !opts.templateId) {
		useEditorTabsStore.getState().setActiveSession(held.sessionId);
		return;
	}
	// Otherwise the host loaded a different template than the session this realm
	// holds — cloning, creating a blank, opening a generated video, or following a
	// link. That template gets its own tab, and this realm re-adopts it, so the
	// session the agent's next unqualified call resolves to is the one on screen.
	const sessionId = await registerEditorTab({
		templateId: opts.templateId,
		title: opts.title,
		pipelineId: opts.pipelineId,
		surface: "tab",
		activate: true,
	});
	if (!sessionId) {
		// No session for what is on screen (an unsaved blank has no template row
		// yet). Hold nothing rather than keep claiming the previous template's
		// session: a stale claim would route that template's edits into this one.
		if (held) releaseEditorSession();
		return;
	}
	adoptEditorSession(sessionId, opts.templateId);
}
