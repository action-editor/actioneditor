/**
 * lib/mcp/editor-session.ts — Route each `editor_*` call to the template it means.
 *
 * `editor_*` tools mutate a *live* Zustand store inside a browser realm (a tab, a
 * hidden iframe, or a worker Chrome page); nothing about that state is in the
 * database until `editor_save_template`. The relay, though, enqueues each tool
 * call into a shared `mcp_jobs` queue that every signed-in realm drains, so a
 * session could scatter: realm A runs `editor_begin`, realm B claims the next
 * `editor_add_text` and applies it to whatever project B happens to hold —
 * silently editing the user's other document while the agent's canvas stays
 * empty.
 *
 * Two generations of fix live here:
 *
 *   1. The device pin (`resolveEditorSessionDevice`): "the session is whatever
 *      device claimed the most recent editor% job". It stopped the scatter for a
 *      single session but has no notion of *which template*, so two agents on one
 *      API key still wrote into each other's timelines — the newest `editor_begin`
 *      simply stole the pin.
 *   2. The session registry (`public.editor_sessions`, everything below
 *      `EditorSession`): a row per (user, template) bound to the realm holding it,
 *      so a job carries `args.__sessionId` and only that realm may claim it.
 *
 * The registry is authoritative. The device pin remains as the fallback for a
 * user with no session rows yet (a tab mid-deploy, or a flow that never called
 * `editor_begin`/`editor_open`), which is why {@link EDITOR_SESSION_WINDOW_MS}
 * still exists — see the note on that constant.
 */

import { WORKFLOW_MACHINE_ARG } from "@/lib/fleet/workflow-stamp";
import { McpToolError } from "@/lib/mcp/types";
import type { getServiceSupabase } from "@/lib/supabase/service";
import { EDITOR_SESSION_WINDOW_MS } from "./editor-session-lifecycle";

/**
 * Legacy device-pin lookback. Defined in editor-session-lifecycle.ts so the
 * browser claim window and this fallback cannot drift, and re-exported here
 * because every existing caller imports it from this module.
 *
 * Registry-backed sessions do not use it. They are bounded by realm presence
 * ({@link DEVICE_PRESENCE_WINDOW_MS}) and the idle hibernate timer, so a session
 * left alone for an hour is woken rather than declared lost.
 */
export { EDITOR_SESSION_WINDOW_MS };

type Supabase = ReturnType<typeof getServiceSupabase>;

/** Presence window for "is that tab still there" (a heartbeat is every ~120s). */
export const DEVICE_PRESENCE_WINDOW_MS = 5 * 60_000;

/** The worker registers presence with this user-agent (see worker-boot.tsx). */
export const WORKER_USER_AGENT = "salad-headless-worker";

/**
 * Tools of other groups that read or change the open project. Each takes `sessionId` as every
 * editor_* tool does (lib/mcp/tools/editor/shared.ts sessionIdProp). Without the session on it, a
 * tour or an avatar's scene was built in whichever page took the call: it answered ok, and the edit
 * the AI app had open got nothing (2026-12-26).
 */
const OPEN_PROJECT_TOOLS: ReadonlySet<string> = new Set([
	"set_build_tour",
	"avatar_assemble_in_editor",
	"template_component_insert",
	"template_component_save",
]);

/**
 * Tools that operate on the live in-browser editor project. `editor_begin`
 * and `editor_open` are deliberately absent: they start a session, so any
 * available tab may take them (including after the previous tab died).
 */
export function isEditorSessionTool(tool: string): boolean {
	if (OPEN_PROJECT_TOOLS.has(tool)) return true;
	if (
		!tool.startsWith("editor_") ||
		tool === "editor_begin" ||
		tool === "editor_open"
	) {
		return false;
	}
	// Worker-only Comfy jobs do not touch the in-tab Zustand store. Pinning
	// them to the last claimed editor_* device fails the next mesh/scene call
	// once that claim is the worker instance id (not a browser device_session).
	// A text-to-image still is the same: it lands in My Files (or a project
	// library when projectId says so), never in a session's project, and it
	// runs on whichever WebGPU tab or Comfy box is free. Pinned, a storyboard's
	// picture failed as "31 editor sessions open" with no template to name.
	if (
		tool === "editor_generate_image" ||
		tool === "editor_generate_mesh" ||
		tool === "editor_generate_product_mesh" ||
		tool === "editor_compose_image" ||
		tool === "editor_animate_scene" ||
		tool === "editor_upscale_video" ||
		tool === "editor_compare_media" ||
		tool === "editor_interview" ||
		// A PowerPoint import writes a new template and leaves the open project
		// alone (services/mcp-pptx-import.ts); editor_open comes after it.
		tool === "editor_import_pptx"
	) {
		return false;
	}
	return true;
}

/**
 * Tools that *start* a session — the complement of the exclusion above. These
 * create or rebind the `editor_sessions` row that every later call routes on.
 */
export function startsEditorSession(tool: string): boolean {
	return tool === "editor_begin" || tool === "editor_open";
}

/**
 * A saved session's job nobody woke can move to the worker too, once the open
 * editor has had its chance: a page on the box loads the template and runs it.
 */
export function unclaimedSessionWakeNeedsWorker(input: {
	status: string;
	/** Whether the session has a saved template a worker page can load. */
	wakeTemplateId: unknown;
	/** The open editor was asked to take the job first. */
	devicePinReleased: boolean;
	alreadyHandedOff: boolean;
}): boolean {
	return (
		input.status === "pending" &&
		typeof input.wakeTemplateId === "string" &&
		!!input.wakeTemplateId &&
		input.devicePinReleased &&
		!input.alreadyHandedOff
	);
}

/**
 * A start job nobody has claimed yet can move to the worker.
 *
 * The project does not exist until this job runs, so "pinned to a browser
 * realm" is not a reason to leave it pending until the stall timer gives up.
 * Once a realm has claimed it (`running`), it stays there — the canvas is in
 * that realm's memory and a second claim would build a second one.
 */
export function unclaimedSessionStartNeedsWorker(input: {
	status: string;
	tool: string;
	alreadyHandedOff: boolean;
}): boolean {
	return (
		!input.alreadyHandedOff &&
		input.status === "pending" &&
		startsEditorSession(input.tool)
	);
}

/**
 * A session edit that is still pending after the claim window is pinned to a
 * realm that is not taking it (it is parking, or it already closed). Dropping
 * the device pin and marking the session live lets the host mount a realm that
 * can claim it. Doing this twice is how a job that nobody will ever claim
 * falls through to the stall error instead of waiting forever.
 */
export function pendingSessionJobShouldReleaseDevice(input: {
	status: string;
	sessionId: string | null;
	alreadyReleased: boolean;
}): boolean {
	return (
		!input.alreadyReleased && input.status === "pending" && !!input.sessionId
	);
}

/**
 * Tools that are not part of a session but should run wherever the session is.
 *
 * These have durable state — a saved template, a queue row, a pipeline — so they
 * are deliberately NOT pinned by {@link isEditorSessionTool}: pinning them would
 * fail them outright when the tab that authored the template closes, and any tab
 * can render a saved template perfectly well.
 *
 * "Not pinned" turned into "goes anywhere", though, and anywhere included the tab
 * whose chunk loads were failing. A session started with `preferContainer` would
 * author on the worker and then hand its export to that tab, which is the
 * opposite of what asking for the worker meant. So when the session is on the
 * worker, so is its render — a preference, not a pin: if the worker is gone these
 * still run in a tab, and `preferContainer: false` opts out per call.
 */
export function followsEditorSession(tool: string): boolean {
	return SESSION_FOLLOWING_TOOLS.has(tool);
}

const SESSION_FOLLOWING_TOOLS = new Set([
	// Export and QC of what the session just authored.
	"template_render_video",
	"template_render_image",
	"template_render_gif",
	"template_render_audio",
	"queue_render_frames",
	// Batch generation, which renders the templates the session authored.
	"generate_run",
	"generate_videos_from_clips",
	"generate_videos_from_csv",
	// Voice work for the session's voiceovers. These were the calls that hit the
	// broken tab while the session itself ran happily on the worker.
	"ai_preview_voice",
	"ai_create_cloned_voice",
	"ai_load_model",
]);

/**
 * The device running this user's current authoring session, or null when there
 * isn't one (first call of a session, or the last one aged out of the window).
 * A HighLevel workflow's job is no part of one: it runs as this user, on a
 * machine whose page takes none of their own jobs (lib/fleet/workflow-stamp.ts).
 */
export async function resolveEditorSessionDevice(
	supabase: Supabase,
	userId: string,
): Promise<string | null> {
	if (!userId) return null;
	try {
		const since = new Date(Date.now() - EDITOR_SESSION_WINDOW_MS).toISOString();
		const { data } = await supabase
			.from("mcp_jobs")
			.select("claimed_by, created_at")
			.eq("user_id", userId)
			.like("tool", "editor%")
			.is(`args->>${WORKFLOW_MACHINE_ARG}`, null)
			.not("claimed_by", "is", null)
			.gte("created_at", since)
			.order("created_at", { ascending: false })
			.limit(1)
			.maybeSingle();
		return (data?.claimed_by as string | undefined) ?? null;
	} catch {
		// Never block authoring on a bookkeeping query; fall back to any tab.
		return null;
	}
}

/**
 * True when the user's current authoring session is running on the SaladCloud
 * worker rather than in one of their tabs — i.e. `editor_begin` was called with
 * `preferContainer` (or ran there because no tab was open) and the worker is
 * still up. Used to send the session's exports to the same surface; see
 * {@link followsEditorSession}.
 */
export async function isEditorSessionOnWorker(
	supabase: Supabase,
	userId: string,
): Promise<boolean> {
	const deviceId = await resolveEditorSessionDevice(supabase, userId);
	if (!deviceId) return false;
	return isWorkerDevice(supabase, userId, deviceId);
}

/**
 * True when `deviceId` is the headless worker's presence row and it is live. A
 * stale row must not count: routing an export to a worker that has gone away
 * would leave it pending until the drain loop boots a new one.
 */
export async function isWorkerDevice(
	supabase: Supabase,
	userId: string,
	deviceId: string,
): Promise<boolean> {
	try {
		const since = new Date(
			Date.now() - DEVICE_PRESENCE_WINDOW_MS,
		).toISOString();
		const { count } = await supabase
			.from("device_sessions")
			.select("id", { count: "exact", head: true })
			.eq("user_id", userId)
			.eq("device_id", deviceId)
			.eq("user_agent", WORKER_USER_AGENT)
			.is("disconnected_at", null)
			.gte("last_seen_at", since);
		return (count ?? 0) > 0;
	} catch {
		// Same reasoning as resolveEditorSessionDevice: a bookkeeping query must
		// never decide that a tool cannot run. Fall back to normal routing.
		return false;
	}
}

/** Presence row for a claimed device — used to diagnose pin vs heartbeat mismatch. */
export async function getDevicePresence(
	supabase: Supabase,
	userId: string,
	deviceId: string,
): Promise<{ lastSeenAt: string | null; online: boolean }> {
	try {
		const { data } = await supabase
			.from("device_sessions")
			.select("last_seen_at, disconnected_at")
			.eq("user_id", userId)
			.eq("device_id", deviceId)
			.maybeSingle();
		const lastSeenAt =
			typeof data?.last_seen_at === "string" ? data.last_seen_at : null;
		const disconnected = data?.disconnected_at != null;
		const fresh =
			lastSeenAt != null &&
			Date.now() - Date.parse(lastSeenAt) < DEVICE_PRESENCE_WINDOW_MS;
		return {
			lastSeenAt,
			online: Boolean(data) && !disconnected && fresh,
		};
	} catch {
		return { lastSeenAt: null, online: false };
	}
}

/** True when the given device has a live session right now. */
export async function isDeviceOnline(
	supabase: Supabase,
	userId: string,
	deviceId: string,
): Promise<boolean> {
	return (await getDevicePresence(supabase, userId, deviceId)).online;
}

/**
 * Stamp `device_sessions` for the id a tab just claimed a job with.
 *
 * Presence heartbeats used to write only the persistent `pdev_*` id, while
 * claims write the per-tab `dev_*` id — so the next pinned `editor_*` looked
 * up a device that had never been online. Claiming is the moment we know the
 * tab is alive; write that id before the next tool is dispatched.
 */
export async function touchClaimPresence(
	supabase: Supabase,
	userId: string,
	deviceId: string,
): Promise<void> {
	if (!userId || !deviceId) return;
	const now = new Date().toISOString();
	try {
		const { data } = await supabase
			.from("device_sessions")
			.select("id")
			.eq("user_id", userId)
			.eq("device_id", deviceId)
			.maybeSingle();
		if (data) {
			await supabase
				.from("device_sessions")
				.update({ last_seen_at: now, disconnected_at: null })
				.eq("user_id", userId)
				.eq("device_id", deviceId);
			return;
		}
		await supabase.from("device_sessions").insert({
			user_id: userId,
			device_id: deviceId,
			last_seen_at: now,
			connected_at: now,
			disconnected_at: null,
		});
	} catch {
		// Presence is diagnostic; a failed upsert must not fail the claim.
	}
}

/**
 * True when a job carries a device pin, i.e. only that one device may run it.
 * Background drain loops must not surface these: booting the cloud worker for
 * one is pointless (its relay client skips the mismatch) and re-enqueueing it as
 * worker-only would strand it as permanently pending.
 */
export function isPinnedToDevice(args: Record<string, unknown>): boolean {
	return typeof args.__deviceId === "string" && args.__deviceId.length > 0;
}

/**
 * True when a job belongs to one realm's memory — pinned to a device, or to a
 * session that may currently be hibernated and will be woken to run it.
 *
 * This is the check background drains want: a session pin without a device is
 * still unclaimable by anyone else, so re-enqueueing it as worker-only would
 * strand it exactly like a device pin does.
 */
export function isPinnedToRealm(args: Record<string, unknown>): boolean {
	return isPinnedToDevice(args) || isPinnedToSession(args);
}

/**
 * A job that names a box (`__instanceId`) other than `instanceId`. A page another
 * box opens for its session can never claim it, and while that page holds the
 * session the named box is kept from opening its own (2026-11-17: a start pinned
 * to one 3060 waited five minutes for the other box's page to idle out).
 */
export function pinnedToOtherBox(
	args: Record<string, unknown>,
	instanceId: string | null | undefined,
): boolean {
	const box = typeof args.__instanceId === "string" ? args.__instanceId.trim() : "";
	const here = typeof instanceId === "string" ? instanceId.trim() : "";
	return !!box && !!here && box !== here;
}

/**
 * A worker session row that is live on a box other than `instanceId`. That box's
 * page holds the project, so another box opening a page for it would put a
 * second realm on one session. A hibernated row, or one with no box recorded,
 * may wake on any box.
 */
export function liveOnOtherBox(
	row: { status?: unknown; instance_id?: unknown },
	instanceId: string | null | undefined,
): boolean {
	const box = typeof row.instance_id === "string" ? row.instance_id.trim() : "";
	const here = typeof instanceId === "string" ? instanceId.trim() : "";
	return row.status === "live" && !!box && !!here && box !== here;
}

export const EDITOR_SESSION_LOST_MESSAGE =
	"The browser tab running this editor session is no longer connected, and an editor project only exists in that tab's memory — anything unsaved is gone. Open the app again and call editor_begin to start a fresh session (or editor_open on the saved template you want to keep working on).";

/**
 * Session-lost copy plus the claimed device so an agent can `editor_begin`
 * again. Never suggest applying the edit on another online tab — that is the
 * corruption the pin exists to prevent.
 */
export function editorSessionLostMessage(details?: {
	deviceId?: string | null;
	lastSeenAt?: string | null;
}): string {
	const deviceId = details?.deviceId?.trim();
	if (!deviceId) return EDITOR_SESSION_LOST_MESSAGE;
	const seen = details?.lastSeenAt
		? ` last seen ${details.lastSeenAt}`
		: " has no live device_sessions row (presence used a different device id than the job claim)";
	return `${EDITOR_SESSION_LOST_MESSAGE} Claimed device ${deviceId}${seen}. Do not apply this edit on another tab — call editor_begin again.`;
}

/**
 * A hibernated session's template is safe on disk — it just needs a browser to
 * load it back into. Say that, rather than reusing the session-lost copy, which
 * would send an agent off to recreate work that still exists.
 */
export function editorSessionWakeUnavailableMessage(session: {
	templateId: string | null;
	title: string | null;
}): string {
	const what = session.title
		? `"${session.title}" (${session.templateId})`
		: (session.templateId ?? "this template");
	return `This editor session is hibernated and nothing is connected to resume it in. Its work is saved on ${what}, so open the app in your browser (signed in to your account) and the session resumes automatically — or call editor_open on that template.`;
}

// ---------------------------------------------------------------------------
// Session registry (public.editor_sessions)
// ---------------------------------------------------------------------------

export type EditorSessionStatus = "live" | "hibernated" | "closed";

/** Where the realm holding a session lives. See the migration for why. */
export type EditorSessionSurface = "tab" | "iframe" | "worker";

export interface EditorSession {
	id: string;
	userId: string;
	/** Null until the first `editor_save_template` names the project. */
	templateId: string | null;
	surface: EditorSessionSurface;
	deviceId: string | null;
	instanceId: string | null;
	ghlLocationId: string | null;
	pipelineId: string | null;
	title: string | null;
	status: EditorSessionStatus;
	mcpClientId: string | null;
	lastEditAt: string;
	lastSeenAt: string;
	/**
	 * True when this session is `live` *and* the realm holding it still has fresh
	 * presence. A `live` row whose realm died is a lie the sweep has not caught
	 * yet, and routing to it would strand the job as permanently pending.
	 */
	realmOnline: boolean;
}

const SESSION_COLUMNS =
	"id, user_id, template_id, surface, device_id, instance_id, ghl_location_id, pipeline_id, title, status, mcp_client_id, last_edit_at, last_seen_at, hibernated_at";

/**
 * A just-created session has no device until its realm claims the first job, so
 * it would look offline. Give it this long to show up before the sweep decides
 * the realm never arrived.
 */
const SESSION_START_GRACE_MS = 2 * 60_000;

type SessionRow = Record<string, unknown>;

function str(value: unknown): string | null {
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function rowToSession(
	row: SessionRow,
	freshDevices: Set<string>,
): EditorSession {
	const status = (str(row.status) ?? "live") as EditorSessionStatus;
	const deviceId = str(row.device_id);
	return {
		id: String(row.id),
		userId: String(row.user_id),
		templateId: str(row.template_id),
		surface: (str(row.surface) ?? "tab") as EditorSessionSurface,
		deviceId,
		instanceId: str(row.instance_id),
		ghlLocationId: str(row.ghl_location_id),
		pipelineId: str(row.pipeline_id),
		title: str(row.title),
		status,
		mcpClientId: str(row.mcp_client_id),
		lastEditAt: str(row.last_edit_at) ?? new Date(0).toISOString(),
		lastSeenAt: str(row.last_seen_at) ?? new Date(0).toISOString(),
		realmOnline:
			status === "live" && deviceId != null && freshDevices.has(deviceId),
	};
}

/** Device ids with fresh presence for this user, for the `realmOnline` check. */
async function freshDeviceIds(
	supabase: Supabase,
	userId: string,
): Promise<Set<string>> {
	const since = new Date(Date.now() - DEVICE_PRESENCE_WINDOW_MS).toISOString();
	const { data } = await supabase
		.from("device_sessions")
		.select("device_id")
		.eq("user_id", userId)
		.is("disconnected_at", null)
		.gte("last_seen_at", since);
	const ids = new Set<string>();
	for (const row of data ?? []) {
		const id = str((row as SessionRow).device_id);
		if (id) ids.add(id);
	}
	return ids;
}

/**
 * This user's non-closed sessions, most recently edited first — the LRU order the
 * lifecycle and the tab bar both use.
 *
 * Self-healing: a `live` row whose realm's presence has aged out is demoted here
 * (see {@link sweepStaleSessions}) rather than left to poison routing. Reads are
 * scoped to one `user_id`, which is the tenancy boundary — no caller can ask for
 * another user's sessions.
 */
export async function listOpenSessions(
	supabase: Supabase,
	userId: string,
): Promise<EditorSession[]> {
	if (!userId) return [];
	try {
		const [{ data, error }, freshDevices] = await Promise.all([
			supabase
				.from("editor_sessions")
				.select(SESSION_COLUMNS)
				.eq("user_id", userId)
				.neq("status", "closed")
				.order("last_edit_at", { ascending: false }),
			freshDeviceIds(supabase, userId),
		]);
		if (error) throw new Error(error.message);
		const sessions = (data ?? []).map((row) =>
			rowToSession(row as SessionRow, freshDevices),
		);
		return await sweepStaleSessions(supabase, sessions);
	} catch (err) {
		// Same rule as the rest of this module: bookkeeping must never decide that
		// authoring cannot happen. Callers fall back to the legacy device pin.
		console.warn("[editor-session] listOpenSessions failed", err);
		return [];
	}
}

/**
 * Demote `live` sessions whose realm is gone. A saved template can be woken
 * later, so it hibernates; an unsaved project (`template_id` null) died with its
 * realm and is closed, because there is nothing left to reopen.
 */
async function sweepStaleSessions(
	supabase: Supabase,
	sessions: EditorSession[],
): Promise<EditorSession[]> {
	const now = Date.now();
	const stale = sessions.filter(
		(s) =>
			s.status === "live" &&
			!s.realmOnline &&
			now - Date.parse(s.lastSeenAt) > SESSION_START_GRACE_MS,
	);
	if (stale.length === 0) return sessions;
	const toHibernate = stale
		.filter((s) => s.templateId != null)
		.map((s) => s.id);
	const toClose = stale.filter((s) => s.templateId == null).map((s) => s.id);
	const stamp = new Date().toISOString();
	if (toHibernate.length > 0) {
		await supabase
			.from("editor_sessions")
			.update({
				status: "hibernated",
				device_id: null,
				hibernated_at: stamp,
				updated_at: stamp,
			})
			.in("id", toHibernate);
	}
	if (toClose.length > 0) {
		await supabase
			.from("editor_sessions")
			.update({ status: "closed", device_id: null, updated_at: stamp })
			.in("id", toClose);
	}
	const closed = new Set(toClose);
	const hibernated = new Set(toHibernate);
	return sessions
		.filter((s) => !closed.has(s.id))
		.map((s) =>
			hibernated.has(s.id)
				? { ...s, status: "hibernated" as const, deviceId: null }
				: s,
		);
}

export interface ResolveEditorSessionParams {
	supabase: Supabase;
	userId: string;
	/** The MCP connection making the call — the auto-bind key. */
	mcpClientId?: string | null;
	/** Explicit override, when a caller tracks session ids itself. */
	sessionId?: string | null;
	/** The template the tool call names, when it names one. */
	templateId?: string | null;
	/** Pre-loaded sessions, to avoid re-querying inside one dispatch. */
	sessions?: EditorSession[];
}

export interface ResolvedEditorSession {
	/** The session this call belongs to, or null when the user has none yet. */
	session: EditorSession | null;
	/** Every non-closed session, newest edit first. */
	open: EditorSession[];
}

/**
 * Decide which session an `editor_*` call (or one of {@link OPEN_PROJECT_TOOLS}) belongs to.
 *
 * The order matters, and each step is the answer to a way the old
 * newest-job-wins pin got it wrong:
 *
 *   1. An explicit `sessionId` is always obeyed (and must belong to this user).
 *   2. A `templateId` on the call identifies the session by what it edits.
 *   3. Otherwise the MCP connection picks its own session — this is the auto-bind
 *      that stops two agents on one API key from stealing each other's pin. An
 *      agent holding several templates gets its own most recently edited one,
 *      which is what "the focused tab" means for a human.
 *   4. A user with exactly one usable session gets it, so single-agent flows and
 *      clients that reconnect with a new id keep working unchanged.
 *   5. Anything else is genuinely ambiguous and throws, listing the sessions —
 *      guessing here is the bug this whole mechanism exists to remove.
 */
export async function resolveEditorSession(
	params: ResolveEditorSessionParams,
): Promise<ResolvedEditorSession> {
	const { supabase, userId, mcpClientId, sessionId, templateId } = params;
	const open = params.sessions ?? (await listOpenSessions(supabase, userId));
	if (open.length === 0) return { session: null, open };

	if (sessionId) {
		const hit = open.find((s) => s.id === sessionId);
		if (!hit) {
			throw new McpToolError(
				`No open editor session ${sessionId} for this account. ${describeOpenSessions(open)}`,
				404,
			);
		}
		return { session: hit, open };
	}

	if (templateId) {
		// No match is not an error: the caller is about to open that template, and
		// editor_open will create the session.
		return {
			session: open.find((s) => s.templateId === templateId) ?? null,
			open,
		};
	}

	if (mcpClientId) {
		const mine = open.filter((s) => s.mcpClientId === mcpClientId);
		if (mine.length > 0) return { session: mine[0], open };
	}

	const usable = open.filter((s) => s.realmOnline);
	const candidates = usable.length > 0 ? usable : open;
	if (candidates.length === 1) return { session: candidates[0], open };

	throw new McpToolError(ambiguousEditorSessionMessage(candidates), 409);
}

/** One-line summary of a session, for error copy an agent has to act on. */
function describeSession(session: EditorSession): string {
	const label = session.title ? ` "${session.title}"` : "";
	const template = session.templateId
		? `templateId ${session.templateId}`
		: "unsaved project";
	return `${template}${label} (sessionId ${session.id}, ${session.status}, last edited ${session.lastEditAt})`;
}

function describeOpenSessions(sessions: EditorSession[]): string {
	if (sessions.length === 0) return "No editor sessions are open.";
	return `Open sessions: ${sessions.map(describeSession).join("; ")}.`;
}

export function ambiguousEditorSessionMessage(
	sessions: EditorSession[],
): string {
	return `This account has ${sessions.length} editor sessions open and this call does not say which one it means, so applying it would risk editing the wrong template. Pass templateId (or sessionId) with the call. ${describeOpenSessions(sessions)}`;
}

export interface OpenEditorSessionInput {
	supabase: Supabase;
	userId: string;
	templateId?: string | null;
	surface?: EditorSessionSurface;
	deviceId?: string | null;
	instanceId?: string | null;
	ghlLocationId?: string | null;
	pipelineId?: string | null;
	title?: string | null;
	mcpClientId?: string | null;
}

/**
 * Create the session for an `editor_begin` / `editor_open`, or rebind the
 * existing one for that template.
 *
 * Rebinding rather than inserting is what makes the partial unique index on
 * `(user_id, template_id)` hold: reopening a template an agent already has — or
 * waking a hibernated one — must land on the same row, otherwise the second
 * `editor_open` would collide and every later edit would have two candidate
 * sessions to choose between.
 */
export async function openEditorSession(
	input: OpenEditorSessionInput,
): Promise<EditorSession | null> {
	const session = await openEditorSessionRow(input);
	// The realm this open names holds this session and no other.
	const deviceId = str(input.deviceId ?? null);
	if (session && deviceId) {
		await releaseOtherSessionsOf(input.supabase, input.userId, deviceId, session.id);
	}
	return session;
}

async function openEditorSessionRow(
	input: OpenEditorSessionInput,
): Promise<EditorSession | null> {
	const { supabase, userId } = input;
	if (!userId) return null;
	const stamp = new Date().toISOString();
	const scope: SessionRow = {
		status: "live",
		hibernated_at: null,
		last_edit_at: stamp,
		last_seen_at: stamp,
		updated_at: stamp,
	};
	// Only overwrite scope we were actually told about: a wake knows the device
	// but not necessarily the pipeline, and blanking it would break media access.
	if (input.surface) scope.surface = input.surface;
	if (input.deviceId !== undefined) scope.device_id = input.deviceId;
	if (input.instanceId !== undefined) scope.instance_id = input.instanceId;
	if (input.ghlLocationId) scope.ghl_location_id = input.ghlLocationId;
	if (input.pipelineId) scope.pipeline_id = input.pipelineId;
	if (input.title) scope.title = input.title;
	if (input.mcpClientId) scope.mcp_client_id = input.mcpClientId;

	try {
		const templateId = str(input.templateId ?? null);
		if (templateId) {
			const existing = await findOpenSessionForTemplate(
				supabase,
				userId,
				templateId,
			);
			if (existing) {
				const { data } = await supabase
					.from("editor_sessions")
					.update(scope)
					.eq("id", existing.id)
					.select(SESSION_COLUMNS)
					.maybeSingle();
				return data
					? rowToSession(
							data as SessionRow,
							await freshDeviceIds(supabase, userId),
						)
					: existing;
			}
		}
		const { data, error } = await supabase
			.from("editor_sessions")
			.insert({
				user_id: userId,
				template_id: templateId,
				surface: input.surface ?? "tab",
				...scope,
			})
			.select(SESSION_COLUMNS)
			.maybeSingle();
		if (error) {
			// Lost a race against another open of the same template; the index did
			// its job, so adopt the row that won.
			if (isUniqueViolation(error) && templateId) {
				const existing = await findOpenSessionForTemplate(
					supabase,
					userId,
					templateId,
				);
				if (existing) return existing;
			}
			throw new Error(error.message);
		}
		return data
			? rowToSession(data as SessionRow, await freshDeviceIds(supabase, userId))
			: null;
	} catch (err) {
		console.warn("[editor-session] openEditorSession failed", err);
		return null;
	}
}

async function findOpenSessionForTemplate(
	supabase: Supabase,
	userId: string,
	templateId: string,
): Promise<EditorSession | null> {
	const { data } = await supabase
		.from("editor_sessions")
		.select(SESSION_COLUMNS)
		.eq("user_id", userId)
		.eq("template_id", templateId)
		.neq("status", "closed")
		.maybeSingle();
	if (!data) return null;
	return rowToSession(
		data as SessionRow,
		await freshDeviceIds(supabase, userId),
	);
}

function isUniqueViolation(error: { code?: string | null } | null): boolean {
	return error?.code === "23505";
}

/**
 * Name a session's template after the first save.
 *
 * If another non-closed session already holds that template the saver wins and
 * the other row is closed: two realms editing one template is exactly the
 * ambiguity the unique index forbids, and the realm that just wrote the template
 * is the one holding the truth. The loser's realm finds out on its next edit —
 * the store guard rejects the mismatch and it can reopen.
 */
export async function bindEditorSessionTemplate(opts: {
	supabase: Supabase;
	userId: string;
	sessionId: string;
	templateId: string;
	title?: string | null;
}): Promise<void> {
	const { supabase, userId, sessionId, templateId } = opts;
	if (!userId || !sessionId || !templateId) return;
	const stamp = new Date().toISOString();
	try {
		await supabase
			.from("editor_sessions")
			.update({ status: "closed", device_id: null, updated_at: stamp })
			.eq("user_id", userId)
			.eq("template_id", templateId)
			.neq("status", "closed")
			.neq("id", sessionId);
		const patch: SessionRow = {
			template_id: templateId,
			last_edit_at: stamp,
			updated_at: stamp,
		};
		if (opts.title) patch.title = opts.title;
		// The saved template knows its pipeline; the session may not (an agent that
		// called editor_begin named nothing). Adopting it here is what lets a wake
		// mount the right pipeline, so planner tools and the Generate section see the
		// merge rows this template actually belongs to.
		const { data: template } = await supabase
			.from("shotstack_templates")
			.select("pipeline_id")
			.eq("id", templateId)
			.maybeSingle();
		const pipelineId =
			(template as { pipeline_id?: string | null } | null)?.pipeline_id ?? null;
		await supabase
			.from("editor_sessions")
			.update(patch)
			.eq("id", sessionId)
			.eq("user_id", userId);
		if (pipelineId) {
			await supabase
				.from("editor_sessions")
				.update({ pipeline_id: pipelineId })
				.eq("id", sessionId)
				.is("pipeline_id", null);
		}
	} catch (err) {
		console.warn("[editor-session] bindEditorSessionTemplate failed", err);
	}
}

/**
 * Mark a session as edited just now, and record the realm that did it.
 *
 * `last_edit_at` is the LRU key, so this is what keeps an actively edited
 * session from being evicted; the device is refreshed because a woken session
 * runs in a different realm than the one that first held it.
 */
export async function touchEditorSession(opts: {
	supabase: Supabase;
	sessionId: string;
	deviceId?: string | null;
	instanceId?: string | null;
	/**
	 * Hidden session iframes report `iframe` so a later render is sent to the
	 * worker. Those iframes share the user's Chrome thread and refuse renders.
	 * A worker page's instance id still wins and records `worker`.
	 */
	surface?: "tab" | "iframe" | "worker" | null;
	/** False for a plain heartbeat: only `last_seen_at` moves. */
	edited?: boolean;
}): Promise<void> {
	const { supabase, sessionId } = opts;
	if (!sessionId) return;
	const stamp = new Date().toISOString();
	const patch: SessionRow = { last_seen_at: stamp, updated_at: stamp };
	if (opts.edited !== false) {
		patch.last_edit_at = stamp;
		patch.status = "live";
		patch.hibernated_at = null;
	}
	if (opts.deviceId) patch.device_id = opts.deviceId;
	if (opts.instanceId) {
		patch.instance_id = opts.instanceId;
		// The realm that claimed the job *is* the surface: only a worker page reports
		// an instance id. Recording it here is what lets the box be asked to reopen
		// this session later, instead of waiting for a browser that may never return.
		patch.surface = "worker";
	} else if (opts.surface === "iframe" || opts.surface === "tab") {
		patch.surface = opts.surface;
	}
	try {
		const { data } = await supabase
			.from("editor_sessions")
			.update(patch)
			.eq("id", sessionId)
			.select("user_id")
			.maybeSingle();
		const userId = str((data as SessionRow | null)?.user_id);
		// A claim names this realm the holder; it holds nothing else now.
		if (opts.deviceId && opts.edited !== false && userId) {
			await releaseOtherSessionsOf(supabase, userId, opts.deviceId, sessionId);
		}
	} catch (err) {
		console.warn("[editor-session] touchEditorSession failed", err);
	}
}

/**
 * Mark a hibernated session as wanted again.
 *
 * Nothing here loads a template — it can't; only a realm can. What it does is put
 * the row back in the `live` set the hosts poll, which is what makes a host spin a
 * realm for it and that realm claim the pinned job. The grace in
 * {@link sweepStaleSessions} is why `last_seen_at` moves too: without it the sweep
 * would re-hibernate the row before the realm it is waiting for arrives.
 */
export async function requestEditorSessionWake(
	supabase: Supabase,
	sessionId: string,
): Promise<void> {
	if (!sessionId) return;
	const stamp = new Date().toISOString();
	try {
		await supabase
			.from("editor_sessions")
			.update({
				status: "live",
				hibernated_at: null,
				last_edit_at: stamp,
				last_seen_at: stamp,
				updated_at: stamp,
			})
			.eq("id", sessionId);
	} catch (err) {
		console.warn("[editor-session] requestEditorSessionWake failed", err);
	}
}

/**
 * Which session loses its slot when the live set is over capacity, and *where* the
 * cap is enforced, are deliberately not decided here. Only the host holding the
 * realms can evict one safely: it asks that realm to save and hibernate itself
 * first (see editor-session-idle.ts), where a server-side `update status =
 * 'hibernated'` would strand whatever the realm had not written yet. The server's
 * whole part in eviction is moving `last_edit_at`, which is the LRU key every host
 * sorts on.
 */

/**
 * True when another realm holds this session right now: the row is live, names a
 * device other than `deviceId`, and that device has fresh presence.
 *
 * A session lives in ONE realm's memory, and only that copy has its unsaved
 * edits. Two copies of one session used to both claim its jobs (the visible tab
 * and a hidden frame, or frames of two app tabs), so a voiceover landed in one
 * copy and the save that followed went to the other, which had just loaded the
 * last save, and the template was saved without it. The claim and the park both
 * ask this, so a second copy can neither take the session's jobs nor mark the
 * session hibernated under the copy that holds it.
 */
export async function sessionHeldElsewhere(
	supabase: Supabase,
	userId: string,
	sessionId: string,
	deviceId: string,
): Promise<boolean> {
	if (!sessionId || !deviceId) return false;
	try {
		const { data } = await supabase
			.from("editor_sessions")
			.select("status, device_id")
			.eq("id", sessionId)
			.eq("user_id", userId)
			.maybeSingle();
		const holder = str((data as SessionRow | null)?.device_id);
		if (!data || (data as SessionRow).status !== "live" || !holder || holder === deviceId) {
			return false;
		}
		return (await getDevicePresence(supabase, userId, holder)).online;
	} catch {
		// Bookkeeping must never stop authoring: on a failed read, the old rule.
		return false;
	}
}

/**
 * A realm stopped holding a session: stop naming it as the holder, if it still
 * is. The row stays live, so the next call for it wakes a copy from the save.
 */
export async function releaseEditorSessionHolder(
	supabase: Supabase,
	userId: string,
	sessionId: string,
	deviceId: string,
): Promise<void> {
	if (!sessionId || !deviceId) return;
	try {
		await supabase
			.from("editor_sessions")
			.update({ device_id: null, updated_at: new Date().toISOString() })
			.eq("id", sessionId)
			.eq("user_id", userId)
			.eq("device_id", deviceId);
	} catch (err) {
		console.warn("[editor-session] releaseEditorSessionHolder failed", err);
	}
}

/**
 * A realm holds one session: once `deviceId` holds `keepSessionId`, it is no
 * longer the holder of any other. A tab that moved to another template (a new
 * page load, which runs no let-go) stayed named on the session it left, and
 * with that tab online the session counted as held: no other copy could take
 * its calls, and the tab itself refused them, so an agent's call waited with
 * nothing to run it.
 */
export async function releaseOtherSessionsOf(
	supabase: Supabase,
	userId: string,
	deviceId: string,
	keepSessionId: string,
): Promise<void> {
	if (!userId || !deviceId || !keepSessionId) return;
	try {
		await supabase
			.from("editor_sessions")
			.update({ device_id: null, updated_at: new Date().toISOString() })
			.eq("user_id", userId)
			.eq("device_id", deviceId)
			.neq("id", keepSessionId);
	} catch (err) {
		console.warn("[editor-session] releaseOtherSessionsOf failed", err);
	}
}

/** Park a saved session: its realm is being released, the template stays. */
export async function hibernateEditorSession(
	supabase: Supabase,
	sessionId: string,
): Promise<void> {
	if (!sessionId) return;
	const stamp = new Date().toISOString();
	try {
		await supabase
			.from("editor_sessions")
			.update({
				status: "hibernated",
				device_id: null,
				hibernated_at: stamp,
				updated_at: stamp,
			})
			.eq("id", sessionId);
	} catch (err) {
		console.warn("[editor-session] hibernateEditorSession failed", err);
	}
}

/** Close a session for good — the user shut the tab. */
export async function closeEditorSession(
	supabase: Supabase,
	sessionId: string,
	userId?: string,
): Promise<void> {
	if (!sessionId) return;
	const stamp = new Date().toISOString();
	try {
		let query = supabase
			.from("editor_sessions")
			.update({ status: "closed", device_id: null, updated_at: stamp })
			.eq("id", sessionId);
		if (userId) query = query.eq("user_id", userId);
		await query;
	} catch (err) {
		console.warn("[editor-session] closeEditorSession failed", err);
	}
}

/** True when a job carries a session pin, i.e. only that realm may run it. */
export function isPinnedToSession(args: Record<string, unknown>): boolean {
	return typeof args.__sessionId === "string" && args.__sessionId.length > 0;
}
