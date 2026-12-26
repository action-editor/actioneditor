/**
 * Which editor session *this realm* holds.
 *
 * A realm — the main page, a hidden session iframe, or a worker Chrome page —
 * has exactly one live project: `useProjectStore` and the `@actioneditor/core`
 * engines are module singletons, so a second template cannot coexist with the
 * first. The server knows that and pins each `editor_*` job to a session
 * (`args.__sessionId`, see lib/mcp/editor-session.ts); this module is the browser
 * half of that contract.
 *
 * It exists because the server's pin is advisory until someone checks it. The
 * relay records the job it is about to run, mutations assert that the job's
 * session is the one this realm holds, and a mismatch throws instead of quietly
 * writing another agent's template — which is the failure this whole mechanism
 * was built to stop.
 */

export { EDITOR_REALM_PRESENCE_TOPIC } from "@/lib/editor/realm-presence";

export interface HeldEditorSession {
	sessionId: string;
	/** Null for a project that has never been saved — it cannot be parked. */
	templateId: string | null;
}

/** The session whose project is loaded here, or null before one is adopted. */
let held: HeldEditorSession | null = null;

/**
 * True once editor_begin / editor_open / a template load has put a real project
 * in this realm. Adopting a session so the realm can *claim* its start job does
 * not count — the store is still the blank default canvas until that job runs.
 */
let projectReady = false;

/** The name editor_begin / editor_open gave this project. Park-saves must use it. */
let projectTitle: string | null = null;

/** The job currently executing in this realm, recorded by the relay client. */
let activeJob: { tool: string; sessionId: string | null } | null = null;

/**
 * Whether this realm may load a *different* session's template into itself.
 *
 * The main page realm may: it is the host, and waking a hibernated session in
 * place is how a single-realm browser keeps working. A realm spawned to hold one
 * session must not — swapping its project out is what the session iframes exist
 * to avoid.
 */
let realmRole: "primary" | "session" | null = null;

interface RealmWindow {
	__editorSessionId?: string;
	__editorSessionTemplateId?: string;
	__editorRealmRole?: "primary" | "session";
	__isSaladWorker?: boolean;
	location?: { pathname?: string };
}

function realmWindow(): RealmWindow | null {
	return typeof window === "undefined" ? null : (window as RealmWindow);
}

export function setEditorRealmRole(role: "primary" | "session"): void {
	realmRole = role;
	const w = realmWindow();
	if (w) w.__editorRealmRole = role;
}

/**
 * Whether this realm exists solely to hold one session.
 *
 * Such a realm runs the relay in session-only mode: it takes the jobs pinned to
 * its own session and nothing else, so hidden iframes never steal renders or
 * general work from the visible tab the user is looking at.
 */
export function isSessionOnlyRealm(): boolean {
	return (
		(realmRole ?? realmWindow()?.__editorRealmRole ?? "primary") === "session"
	);
}

export function canWakeSessionHere(): boolean {
	const w = realmWindow();
	// A session realm announces itself on the window before the bundle boots (the
	// embed page and the worker page both do), so the role survives module init
	// order.
	if ((realmRole ?? w?.__editorRealmRole ?? "primary") === "session") return false;
	// A worker's main page runs general work and nothing would ever park a template
	// in it. A session page on the box takes the job instead.
	if (w?.__isSaladWorker === true) return false;
	// An editor page with no session adopted yet has a project on screen, and a
	// wake here would replace it. Its hidden frames take the job.
	return !/\/media\/editor\/[^/]/.test(w?.location?.pathname ?? "");
}

export function heldEditorSession(): HeldEditorSession | null {
	if (held) return held;
	// Same reason: a realm spawned *for* a session is told which one by the page
	// that created it, which happens before any of this module runs.
	const w = realmWindow();
	if (w?.__editorSessionId) {
		held = {
			sessionId: w.__editorSessionId,
			templateId: w.__editorSessionTemplateId ?? null,
		};
	}
	return held;
}

export function heldEditorSessionId(): string | null {
	return heldEditorSession()?.sessionId ?? null;
}

/**
 * Session ids this realm holds, for the claim request body. The server refuses a
 * session-pinned job when the claimer reports holding a *different* session; an
 * empty list means "I hold nothing yet", which is what lets a fresh realm adopt
 * an `editor_begin`.
 */
/**
 * The session this realm is saving and parking, if any. Its jobs are not
 * claimed meanwhile: one claimed after the park's save started would land in a
 * copy that is about to be marked hibernated and dropped, and the next call
 * would wake a copy from a save that never had it.
 */
let parkingSessionId: string | null = null;

export function setSessionParking(sessionId: string | null): void {
	parkingSessionId = sessionId;
}

/** True while this realm is parking the session a job is pinned to. */
export function isParkingSession(sessionId: string | null | undefined): boolean {
	return !!sessionId && sessionId === parkingSessionId;
}

/**
 * Told when this realm stops holding a session (it adopted another, or let go),
 * so the registry stops naming it as the holder. The server keeps a session's
 * calls for the realm it names while that realm is online
 * (lib/mcp/editor-session.ts sessionHeldElsewhere): a tab that switched
 * templates and stayed named would hold the old session with no copy of it.
 * Listeners, not a fetch here, because this module is shared by realms that
 * make no server calls (a guest's editor).
 */
const letGoListeners = new Set<(sessionId: string) => void>();

export function onSessionLetGo(listener: (sessionId: string) => void): () => void {
	letGoListeners.add(listener);
	return () => letGoListeners.delete(listener);
}

function letGo(sessionId: string): void {
	for (const listener of letGoListeners) {
		try {
			listener(sessionId);
		} catch {
			// A listener's failure must not stop the realm switching sessions.
		}
	}
}

export function heldEditorSessionIds(): string[] {
	const current = heldEditorSession();
	return current ? [current.sessionId] : [];
}

/**
 * Take ownership of a session so this realm is the one that may claim its jobs.
 *
 * A hidden realm does this as soon as it boots, which is *before* `editor_begin`
 * has built the project. That is deliberate: the start job is pinned to this
 * session, and only the realm holding it will claim it. The project itself is
 * not real until {@link noteSessionProjectReady}.
 */
export function adoptEditorSession(
	sessionId: string | null,
	templateId: string | null = null,
): void {
	if (!sessionId) return;
	const previous = heldEditorSession();
	if (previous && previous.sessionId !== sessionId) letGo(previous.sessionId);
	held = {
		sessionId,
		templateId:
			templateId ??
			(previous?.sessionId === sessionId ? previous.templateId : null),
	};
	const w = realmWindow();
	if (w) {
		w.__editorSessionId = held.sessionId;
		if (held.templateId) w.__editorSessionTemplateId = held.templateId;
	}
	syncAutoSaveScope(held.sessionId);
}

/**
 * The project this realm holds is the one the agent asked for.
 *
 * Idle hibernate reads this. Saving before it flips writes the blank default
 * canvas (1920×1080, no tracks) and parks the session out from under the
 * start job that was about to build the real one.
 */
export function noteSessionProjectReady(title?: string | null): void {
	projectReady = true;
	const name = typeof title === "string" ? title.trim() : "";
	// "Untitled" is the empty-project fallback. Recording it would let a park
	// save rename Isolation A to Untitled 5, which is how that video vanished
	// from the pipeline list.
	if (name && name !== "Untitled" && name !== "Untitled Template") {
		projectTitle = name;
	}
	lastActivityAt = Date.now();
}

/** Whether this realm may be saved and parked. */
export function isSessionProjectReady(): boolean {
	return projectReady;
}

/** Name to write when parking. Null when the only name we have is a placeholder. */
export function sessionProjectTitle(): string | null {
	return projectTitle;
}

/** Record the template a held session was just saved onto. */
export function noteHeldSessionTemplate(templateId: string | null): void {
	const current = heldEditorSession();
	if (!current || !templateId) return;
	held = { ...current, templateId };
	const w = realmWindow();
	if (w) w.__editorSessionTemplateId = templateId;
}

/** Give up the session — the realm is being torn down or hibernated. */
export function releaseEditorSession(): void {
	const previous = heldEditorSession();
	held = null;
	if (previous) letGo(previous.sessionId);
	projectReady = false;
	projectTitle = null;
	sessionEdited = false;
	templateVersion = null;
	wakingSessionId = null;
	loadFailedSessionId = null;
	const w = realmWindow();
	if (w) {
		delete w.__editorSessionId;
		delete w.__editorSessionTemplateId;
	}
	syncAutoSaveScope(null);
}

function syncAutoSaveScope(sessionId: string | null): void {
	void import("./auto-save")
		.then(({ setAutoSaveScope }) => setAutoSaveScope(sessionId))
		.catch(() => {
			// Autosave is a recovery aid. Failing to retarget it must not block
			// adopting the session the edit is about to land in.
		});
}

/**
 * Whether a session-pinned job may run in this realm. A realm holding a
 * different session must not touch it; an empty realm may adopt a session start,
 * and the primary realm may also wake a hibernated session into itself.
 *
 * A session realm is never that empty realm. It adopts its session before the
 * relay starts, so holding nothing means it parked (or failed to load) and is
 * waiting to be closed. On a box the pool closes it within a drain tick, and a
 * start it claimed in that gap went with it: the session's next job was pinned
 * to the closed page and sat unclaimed until it expired (2026-11-17, exports
 * 932b6f2c, 7f5784d6, 928c096c and others on the 3060s).
 */
export function canRunSessionJobHere(tool: string, sessionId: string): boolean {
	const current = heldEditorSession();
	if (current) return current.sessionId === sessionId;
	if (isSessionOnlyRealm()) return false;
	// Nor on a machine's main page, for the reason canWakeSessionHere gives: nothing there saves or
	// parks a project, and the next video run in that page replaced the edit unsaved (2026-12-26).
	// The machine opens a page of its own for each edit (app/api/worker/pending workerEditorSessions).
	if (realmWindow()?.__isSaladWorker === true) return false;
	return startsSession(tool) || canWakeSessionHere();
}

/**
 * Jobs that leave the project as it was, or as it is saved. Anything else counts
 * as an edit, so a tool missing from this list costs a save, never the edit.
 */
const TOOLS_THAT_DO_NOT_EDIT = new Set([
	"editor_state",
	"editor_get_clip",
	"editor_list_export_sources",
	"editor_open",
	"editor_save_template",
	// A render's save first (lib/mcp/save-first.ts): it reads whether the
	// session has edits, so marking it edited on the way in would save every time.
	"editor_save_for_render",
	// Reads clips and keeps them as a graphic of the person's.
	"template_component_save",
	// A page holding a session runs these only for that session's own template
	// saved as it stands (lib/mcp/visible-editor.ts; the render saved it first),
	// so the project they load is the one saved: a park after one has nothing to write.
	"template_render_image",
	"template_render_video",
	"template_render_gif",
	"template_render_audio",
]);

/**
 * Whether this realm's project differs from what it loaded or last saved. A hidden
 * realm has no UI, so jobs are the only way in. Parking a realm with nothing to
 * write skips the save, which also spares the template a load-and-save round trip
 * nobody asked for.
 */
let sessionEdited = false;

export function sessionHasEdits(): boolean {
	return sessionEdited;
}

/**
 * The project changed with no job running: a picture or scene that finished was put on its clip
 * (services/ai-recipe-jobs.ts). It is saved when this realm parks, which counts its idle minute again.
 */
export function noteSessionEdited(): void {
	sessionEdited = true;
	lastActivityAt = Date.now();
}

/** The project now matches the template: it was just loaded or just saved. */
export function noteSessionMatchesTemplate(): void {
	sessionEdited = false;
}

/** The `updated_at` of the template row this realm's copy was loaded or saved as. */
let templateVersion: { templateId: string; updatedAt: string } | null = null;

export function noteTemplateVersion(
	templateId: string,
	updatedAt: unknown,
): void {
	templateVersion =
		typeof updatedAt === "string" && updatedAt
			? { templateId, updatedAt }
			: null;
}

export function heldTemplateVersion(templateId: string): string | null {
	return templateVersion?.templateId === templateId
		? templateVersion.updatedAt
		: null;
}

/** When this realm last ran a job — the clock the idle-hibernate rule reads. */
let lastActivityAt = Date.now();

export function setActiveJobSession(
	job: { tool: string; sessionId: string | null } | null,
): void {
	// Both edges: a wake inside the job loads the template and clears the flag, and
	// the job's edit lands after that.
	const tool = job?.tool ?? activeJob?.tool;
	if (tool && !TOOLS_THAT_DO_NOT_EDIT.has(tool)) sessionEdited = true;
	activeJob = job;
	// Both edges count: a job starting means the session is in use, and a job
	// finishing is when the idle countdown should start from.
	lastActivityAt = Date.now();
}

/** Milliseconds since this realm last started or finished a job. */
export function msSinceSessionActivity(): number {
	return Date.now() - lastActivityAt;
}

/** True while a job is executing here (never hibernate mid-job). */
export function hasActiveJob(): boolean {
	return activeJob != null;
}

export function activeJobSession(): {
	tool: string;
	sessionId: string | null;
} | null {
	return activeJob;
}

/** The session id of the job being run here, if it carries one. */
export function activeJobSessionId(): string | null {
	return activeJob?.sessionId ?? null;
}

/** Read the session pin off a job's args. */
export function jobSessionId(
	args: Record<string, unknown> | null | undefined,
): string | null {
	const value = args?.__sessionId;
	return typeof value === "string" && value.trim() ? value : null;
}

/** The template a hibernated session should be woken onto. */
export function jobWakeTemplateId(
	args: Record<string, unknown> | null | undefined,
): string | null {
	const value = args?.__wakeTemplateId;
	return typeof value === "string" && value.trim() ? value : null;
}

function startsSession(tool: string): boolean {
	return tool === "editor_begin" || tool === "editor_open";
}

/** A wake is loading its template here; the store is not that template yet. */
let wakingSessionId: string | null = null;

export function noteSessionWake(sessionId: string | null): void {
	wakingSessionId = sessionId;
}

/**
 * The session whose template this realm could not load, after its retries
 * (editor-session-load.ts loadSessionTemplateWithRetry). Its store is the
 * blank default canvas: a call for it fails at once, saying to call again,
 * instead of waiting two minutes for a load that is not coming. Cleared when
 * the realm lets the session go.
 */
let loadFailedSessionId: string | null = null;

export function noteSessionLoadFailed(sessionId: string | null): void {
	loadFailedSessionId = sessionId;
}

export function sessionLoadFailed(sessionId: string | null): boolean {
	return sessionId != null && loadFailedSessionId === sessionId;
}

export type SessionJobPreparation =
	| { kind: "none" }
	| { kind: "load"; sessionId: string; templateId: string }
	| { kind: "wait"; sessionId: string }
	| { kind: "failed"; sessionId: string };

/**
 * What this realm must do before a session-pinned job can run. The store of a realm
 * that has not loaded the session's template is a blank canvas, and an answer from
 * it reads like an empty template.
 *
 * The visible tab holds its session without marking the project ready, and its
 * project is on screen, so a primary realm holding the session is left alone unless
 * a wake of its own is under way.
 */
export function sessionJobPreparation(
	tool: string,
	args: Record<string, unknown> | null | undefined,
): SessionJobPreparation {
	const sessionId = jobSessionId(args);
	const templateId = jobWakeTemplateId(args);
	if (!sessionId || !templateId || startsSession(tool)) return { kind: "none" };
	const current = heldEditorSession();
	if (!current) {
		return canWakeSessionHere()
			? { kind: "load", sessionId, templateId }
			: { kind: "none" };
	}
	if (current.sessionId !== sessionId || projectReady) return { kind: "none" };
	if (sessionLoadFailed(sessionId)) return { kind: "failed", sessionId };
	return isSessionOnlyRealm() || wakingSessionId === sessionId
		? { kind: "wait", sessionId }
		: { kind: "none" };
}

/**
 * Refuse a mutation that belongs to a different session than this realm holds.
 *
 * Deliberately permissive in two places, because being strict there would break
 * working setups rather than prevent a mix-up:
 *
 *   - A job with no session pin is pre-registry work (or an in-app call), and
 *     keeps the old single-session behavior.
 *   - A realm holding nothing adopts the job's session. Only a job with no saved
 *     template gets here empty: a wake loads the template before the job runs
 *     (see sessionJobPreparation).
 */
export function assertActiveJobSession(): void {
	const job = activeJob;
	if (!job?.sessionId) return;
	if (startsSession(job.tool)) return;
	const current = heldEditorSession();
	if (!current) {
		adoptEditorSession(job.sessionId);
		return;
	}
	if (current.sessionId !== job.sessionId) {
		throw new Error(
			`This editor realm holds a different template than the one this call belongs to (realm session ${current.sessionId}, call session ${job.sessionId}), so applying it would edit the wrong project. The session that owns this call is being resumed — retry the call.`,
		);
	}
}
