"use client";

/**
 * Park a background session that has gone quiet.
 *
 * A realm holding a template costs memory whether or not anyone is editing it, so
 * after a minute with no agent activity the session saves itself and hibernates:
 * the row survives, the template keeps the edits, and the memory goes back. The
 * next edit for that session wakes it again with no user action — which is what
 * makes a five-slot cache feel like unlimited open templates.
 *
 * Saving *before* hibernating is the whole contract, and it happens only after
 * the project exists, only if the realm has edits, and only over the version of
 * the template the realm loaded. The order is fixed: the realm claims the start job, that
 * job builds the canvas, and only then may this module write a template. A
 * session that has never been saved is written under its own name (the
 * pipeline's while it has none) and added as a template group on the pipeline
 * selected in the editor, whose chosen template stays. With nothing selected,
 * the draft joins the account's Unfiled pipeline so these templates stay
 * together. A failed save leaves the realm up.
 */

import {
	draftTemplateName,
	IDLE_HIBERNATE_MS,
	ownProjectName,
} from "@/lib/mcp/editor-session-lifecycle";
import { getDeviceId } from "@/lib/clip/claim";
import { TemplateChangedError } from "@/lib/template/version";
import { getEditorHost } from "@/packages/editor-host";
import {
	hasActiveJob,
	heldEditorSession,
	isSessionProjectReady,
	msSinceSessionActivity,
	noteHeldSessionTemplate,
	noteSessionLoadFailed,
	releaseEditorSession,
	sessionHasEdits,
	sessionProjectTitle,
	setSessionParking,
} from "./editor-session-realm";

/** How often to check. Well under the idle window, cheap enough to ignore. */
const CHECK_MS = 15_000;

/** Pipeline that collects drafts saved while the editor has nothing selected. */
const UNFILED_PIPELINE_NAME = "Unfiled";

/**
 * Same-origin realms talk over this channel so the host can ask a realm to park
 * *before* tearing its iframe down. Unmounting first would destroy unsaved edits
 * with no chance to write them, which is the one failure this whole cache cannot
 * recover from.
 */
const PARK_CHANNEL = "editor-session-park";

type ParkMessage =
	| { kind: "park"; sessionId: string }
	| { kind: "parked"; sessionId: string };

/** One channel per realm: a new one per message would leak a port each time. */
let bus: BroadcastChannel | null = null;

function channel(): BroadcastChannel | null {
	if (typeof BroadcastChannel === "undefined") return null;
	if (!bus) bus = new BroadcastChannel(PARK_CHANNEL);
	return bus;
}

async function sessionJobWaiting(sessionId: string): Promise<boolean> {
	try {
		const res = await fetch("/api/mcp/jobs", { credentials: "include" });
		if (!res.ok) return false;
		const body = (await res.json()) as {
			jobs?: Array<{ args?: { __sessionId?: string } }>;
		};
		return (body.jobs ?? []).some((job) => job.args?.__sessionId === sessionId);
	} catch {
		return false;
	}
}

async function saveHeldSession(templateId: string): Promise<void> {
	const [
		{ buildFullEditorContext },
		{ editorSaveTemplate },
		{ assertSaveTarget },
		{ useProjectStore },
	] = await Promise.all([
		import("../editor/generate/controls"),
		import("./mcp-editor-ops"),
		import("./project-template-binding"),
		import("../stores/project-store"),
	]);
	// The held session is re-adopted only after a tab switch has loaded the next
	// template, so for that long it names the previous one while the store holds
	// the next. Parking then would write the next template over the previous.
	assertSaveTarget(
		useProjectStore.getState().project.id,
		templateId,
		"editor-session",
	);
	const name = sessionProjectTitle();
	// This copy is only safe to write over the version it came from: the save
	// sends the version this realm loaded or last saved (editorSaveTemplate does
	// that unless told otherwise), and the row wins when another tab saved an
	// edit since. A rename or a change of projects in between is not an edit, so
	// the save goes ahead on the row's new version.
	await editorSaveTemplate(buildFullEditorContext(), {
		templateId,
		// Keep the name editor_begin gave this video. Omitting it makes the
		// save fall through to the in-memory project name, which is "Untitled"
		// when this realm did not build the canvas, and the pipeline then
		// shows Untitled 5 instead of the video the agent saved.
		...(name ? { name } : {}),
	});
}

/** The name a realm's edits are kept under when their template moved on. */
export function recoveryCopyName(title: string): string {
	const base = title.trim() || "Untitled";
	return `${base} (unsaved edits)`;
}

/**
 * Keep this realm's project as a new template in Unfiled, so edits made after
 * a template was saved elsewhere are not lost when the realm parks. Returns
 * the copy's template id.
 */
async function saveRecoveryCopy(title: string): Promise<string> {
	const [{ buildFullEditorContext }, { editorSaveTemplate }] =
		await Promise.all([
			import("../editor/generate/controls"),
			import("./mcp-editor-ops"),
		]);
	const pipelineId = await unfiledPipelineId();
	const saved = await editorSaveTemplate(
		buildFullEditorContext(),
		{
			name: recoveryCopyName(title),
			asNew: true,
			...(pipelineId ? { pipelineId } : {}),
		},
		{ keepSelection: true },
	);
	return saved.templateId;
}

/**
 * A park whose save was refused because the template moved on: keep the
 * realm's edits as a copy, and put the session back on its own template
 * whether or not that worked (the copy's save points it at the copy). A copy
 * that cannot be saved throws, so the park stops before hibernating: parking
 * would throw the edits away, and an idle realm tries again every 15 s.
 */
export async function keepDroppedEdits(steps: {
	templateId: string;
	saveCopy: () => Promise<string>;
	restore: () => void;
}): Promise<string> {
	let copyId: string;
	try {
		copyId = await steps.saveCopy();
	} catch (err) {
		console.warn(
			"[editor-session] could not keep this realm's unsaved edits as a copy; not parking",
			err,
		);
		throw err;
	} finally {
		steps.restore();
	}
	console.warn(
		`[editor-session] template ${steps.templateId} changed since this realm loaded it; its unsaved edits were saved as template ${copyId}, then parked`,
	);
	return copyId;
}

/**
 * The save half of a park. A realm with no edits has nothing to write. One whose
 * template moved on underneath it gives up its copy: the row holds someone's newer
 * save, and writing over it is how a saved edit disappeared with the screen still
 * showing it. Any other failure propagates, and the realm stays up to retry.
 */
export async function parkSave(opts: {
	edited: boolean;
	save: () => Promise<void>;
}): Promise<"skipped" | "saved" | "dropped"> {
	if (!opts.edited) return "skipped";
	try {
		await opts.save();
		return "saved";
	} catch (err) {
		if (err instanceof TemplateChangedError) return "dropped";
		throw err;
	}
}

/**
 * Mark the session hibernated. "not-holder": another live realm holds it, so the
 * row was left alone and this copy simply goes away.
 */
async function hibernate(
	sessionId: string,
	draft?: { templateId: string; title: string },
): Promise<"hibernated" | "not-holder"> {
	if (!getEditorHost().sync.account) return "hibernated";
	const res = await fetch("/api/editor/sessions", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			action: "hibernate",
			sessionId,
			deviceId: getDeviceId(),
			...(draft ? { templateId: draft.templateId, title: draft.title } : {}),
		}),
	});
	if (!res.ok) {
		throw new Error(`hibernate failed (${res.status})`);
	}
	const body = (await res.json().catch(() => ({}))) as { reason?: string };
	return body.reason === "not-holder" ? "not-holder" : "hibernated";
}

/**
 * Whether this realm is the one holding the session. A second copy (mounted for
 * a session the visible tab or another app tab already holds) has nothing of its
 * own: it must not save, and it must not hibernate the holder's session.
 * Unknown (no account, a failed check) counts as holding, the old behaviour.
 */
async function holdsSession(sessionId: string): Promise<boolean> {
	if (!getEditorHost().sync.account) return true;
	try {
		const res = await fetch("/api/editor/sessions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({ action: "holder", sessionId, deviceId: getDeviceId() }),
		});
		if (!res.ok) return true;
		const body = (await res.json()) as { holder?: boolean };
		return body.holder !== false;
	} catch {
		return true;
	}
}

/** Drop this realm's hold and tell the host its frame can go. */
function announceParked(sessionId: string): void {
	releaseEditorSession();
	channel()?.postMessage({ kind: "parked", sessionId } satisfies ParkMessage);
}

/**
 * A session frame whose template would not load, after its retries, gives the
 * session up. Its store is the blank default canvas, so nothing is saved (a
 * save would write that blank canvas over the template): the row is
 * hibernated as it stands, and the host drops this frame. A call already
 * waiting here fails at once saying to call again, and the next call mounts a
 * fresh frame that loads the template afresh. Before this the frame kept the
 * session, and every call for it waited two minutes and failed.
 */
export async function giveUpUnloadedSession(
	sessionId: string,
	deps: { sleep?: (ms: number) => Promise<void>; hibernate?: typeof hibernate } = {},
): Promise<void> {
	if (heldEditorSession()?.sessionId !== sessionId) return;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	noteSessionLoadFailed(sessionId);
	// The server parks no session with a call for it still open (409), and the
	// call waiting here is failing right now: let it finish first. A session left
	// live with no holder had the page mount a fresh frame for it at once, which
	// failed the same way, with no call asking for it.
	for (let waited = 0; hasActiveJob() && waited < GIVE_UP_JOB_WAIT_MS; waited += 100) await sleep(100);
	for (let attempt = 0; ; attempt++) {
		try {
			await (deps.hibernate ?? hibernate)(sessionId);
			break;
		} catch (err) {
			if (attempt < GIVE_UP_HIBERNATE_TRIES - 1) {
				await sleep(1_000);
				continue;
			}
			// The let-go below still stops the row naming this frame.
			console.warn("[editor-session] could not hibernate a session that did not load", err);
			break;
		}
	}
	announceParked(sessionId);
}

/** How long a give-up waits for the call it just failed to finish. */
const GIVE_UP_JOB_WAIT_MS = 10_000;
/** Tries at parking a session that did not load, a second apart (a call still settling refuses it). */
const GIVE_UP_HIBERNATE_TRIES = 4;

/**
 * "Launch", then "Launch 2" once that name is already a template: the name the
 * edit was given, else its pipeline's. No pipeline yet falls back to "Untitled"
 * so the session can still be parked.
 */
async function draftName(pipelineId: string): Promise<string> {
	const [{ buildFullEditorContext }, { useProjectStore }] = await Promise.all([
		import("../editor/generate/controls"),
		import("../stores/project-store"),
	]);
	let base = ownProjectName(useProjectStore.getState().project.name);
	if (!base && pipelineId) {
		try {
			const res = await fetch("/api/pipeline-configs", {
				credentials: "include",
			});
			if (res.ok) {
				const data = (await res.json()) as {
					configs?: Array<{ id?: string; name?: string }>;
				};
				const hit = (data.configs ?? []).find((c) => c.id === pipelineId);
				base = hit?.name?.trim() ?? "";
			}
		} catch {
			// The number still disambiguates; the name falls back to Untitled.
		}
	}
	const ctx = buildFullEditorContext();
	const qs = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
	let taken: string[] = [];
	try {
		const res = await fetch(`${ctx.templatesApiBase}${qs}`, {
			credentials: "include",
		});
		if (res.ok) {
			const data = (await res.json()) as
				| { templates?: Array<{ name?: string }> }
				| Array<{ name?: string }>;
			const list = Array.isArray(data) ? data : (data.templates ?? []);
			taken = list
				.map((t) => (typeof t.name === "string" ? t.name : ""))
				.filter(Boolean);
		}
	} catch {
		taken = [];
	}
	return draftTemplateName(base, taken);
}

type PipelineConfigRow = { id?: string; name?: string };

async function listPipelines(): Promise<PipelineConfigRow[]> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return [];
	const data = (await res.json()) as { configs?: PipelineConfigRow[] };
	return data.configs ?? [];
}

/**
 * The pipeline these drafts share when the editor has none selected. Created
 * once per account and reused, so unfiled templates sit together instead of
 * each becoming a pipeline of its own.
 */
async function unfiledPipelineId(): Promise<string | null> {
	const existing = (await listPipelines()).find(
		(c) =>
			c.name?.trim().toLowerCase() === UNFILED_PIPELINE_NAME.toLowerCase() &&
			c.id,
	);
	if (existing?.id) return existing.id;
	const res = await fetch("/api/pipeline-configs", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({ name: UNFILED_PIPELINE_NAME }),
	});
	if (!res.ok) return null;
	const data = (await res.json()) as { config?: { id?: string } };
	return data.config?.id ?? null;
}

/**
 * Save this realm's session and park it. Returns false when the save fails, in
 * which case the caller must keep the realm alive. A session with no template
 * yet is saved first, under its own name.
 */
export async function parkHeldSession(): Promise<boolean> {
	const held = heldEditorSession();
	if (!held) return false;
	// Claim, then build, then save. The realm adopts its session at boot so it
	// can take the start job; the store is still the blank default canvas until
	// that job (or a template load) finishes. Parking here would file that blank
	// canvas and tear the realm down before the job is claimed.
	if (!isSessionProjectReady()) return false;
	// From here this realm claims none of the session's jobs (isRunnableHere): a
	// job claimed after the save started would land in a copy about to go away.
	setSessionParking(held.sessionId);
	try {
		// A job the relay claimed between the idle tick and the flag.
		if (hasActiveJob()) return false;
		// An edit queued for this session has to be claimed here. Starting the
		// save would block the relay until hibernate, and the edit would sit
		// unclaimed until it was declared stalled.
		if (await sessionJobWaiting(held.sessionId)) return false;
		if (!(await holdsSession(held.sessionId))) {
			// A second copy: the session and its edits live in another realm.
			// Anything this copy changed before it lost the session is kept as a
			// copy, never saved over the holder's template.
			if (held.templateId && sessionHasEdits()) {
				const templateId = held.templateId;
				await keepDroppedEdits({
					templateId,
					saveCopy: () => saveRecoveryCopy(sessionProjectTitle() ?? ""),
					restore: () => noteHeldSessionTemplate(templateId),
				});
			}
			announceParked(held.sessionId);
			return true;
		}
		if (held.templateId) {
			// Bound here too: a realm can hold a template its row never heard of
			// (an autosave after editor_begin). Without it the row hibernates with no
			// template, and the next edit is told the saved work is gone.
			const templateId = held.templateId;
			const outcome = await parkSave({
				edited: sessionHasEdits(),
				save: () => saveHeldSession(templateId),
			});
			if (outcome === "dropped") {
				// The row keeps the newer save; this realm's edits become a copy.
				await keepDroppedEdits({
					templateId,
					saveCopy: () => saveRecoveryCopy(sessionProjectTitle() ?? ""),
					restore: () => noteHeldSessionTemplate(templateId),
				});
			}
			// A call that arrived during the save: stay up and take it. The
			// session's edits are saved, so the park simply tries again later.
			if (await sessionJobWaiting(held.sessionId)) return false;
			await hibernate(held.sessionId, {
				templateId: held.templateId,
				title: sessionProjectTitle() ?? "",
			});
		} else {
			const [
				{ buildFullEditorContext },
				{ editorSaveTemplate },
				{ resolveSelectedPipelineId },
			] = await Promise.all([
				import("../editor/generate/controls"),
				import("./mcp-editor-ops"),
				import("../editor/assign-saved-template-pipeline"),
			]);
			// The rail's selection, including the one persisted in this browser.
			// A hidden realm does not have the Generate store, but it shares
			// localStorage with the tab the user is looking at.
			const pipelineId =
				resolveSelectedPipelineId() ??
				(await unfiledPipelineId());
			if (!pipelineId) {
				throw new Error(
					"Could not find or create the Unfiled pipeline for this draft",
				);
			}
			const name = await draftName(pipelineId);
			// A new row by intent: a save without a templateId now goes back onto
			// the template the project came from, and this session has none.
			const saved = await editorSaveTemplate(
				buildFullEditorContext(),
				{ name, pipelineId, asNew: true },
				{ keepSelection: true },
			);
			if (!saved.pipelineId) {
				throw new Error(
					"The draft was saved but not added to the selected pipeline",
				);
			}
			await hibernate(held.sessionId, {
				templateId: saved.templateId,
				title: saved.name,
			});
		}
		// Hibernated, or refused because another live realm holds the session:
		// either way this copy goes.
		announceParked(held.sessionId);
		return true;
	} catch (err) {
		console.warn("[editor-session] park failed", err);
		return false;
	} finally {
		setSessionParking(null);
	}
}

/**
 * Park on request from the host (it needs this realm's slot for a template the
 * agent is editing right now). Call in any realm that holds one session.
 */
export function listenForParkRequests(opts: {
	onParked?: () => void;
}): () => void {
	const target = channel();
	if (!target) return () => {};
	const onMessage = (ev: MessageEvent<ParkMessage>) => {
		const msg = ev.data;
		if (msg?.kind !== "park") return;
		const held = heldEditorSession();
		if (!held || held.sessionId !== msg.sessionId) return;
		void parkHeldSession().then((ok) => {
			if (ok) opts.onParked?.();
		});
	};
	target.addEventListener("message", onMessage);
	return () => target.removeEventListener("message", onMessage);
}

/** Host side: ask the realm holding `sessionId` to save and hibernate. */
export function requestSessionPark(sessionId: string): void {
	channel()?.postMessage({ kind: "park", sessionId } satisfies ParkMessage);
}

/** Host side: learn when a realm finished parking, so its frame can be dropped. */
export function subscribeSessionParked(
	onParked: (sessionId: string) => void,
): () => void {
	const target = channel();
	if (!target) return () => {};
	const onMessage = (ev: MessageEvent<ParkMessage>) => {
		if (ev.data?.kind === "parked") onParked(ev.data.sessionId);
	};
	target.addEventListener("message", onMessage);
	return () => target.removeEventListener("message", onMessage);
}

/**
 * Watch this realm and hibernate its session once it has been idle.
 *
 * Returns a stop function. Only meaningful in a realm that holds one session (a
 * hidden iframe or a worker session page) — the tab the user is looking at is not
 * a cache entry and is never parked.
 */
export function startSessionIdleHibernation(opts: {
	/** Called after the session is parked, so the host can drop this realm. */
	onHibernated?: () => void;
	idleMs?: number;
	/** Checked each tick; once false the watcher stops without parking. */
	isActive?: () => boolean;
}): () => void {
	let stopped = false;
	let parking = false;
	const idleMs = opts.idleMs ?? IDLE_HIBERNATE_MS;

	const timer = setInterval(() => {
		if (stopped || parking) return;
		if (opts.isActive && !opts.isActive()) {
			stopped = true;
			clearInterval(timer);
			return;
		}
		if (hasActiveJob()) return;
		if (!isSessionProjectReady()) return;
		if (msSinceSessionActivity() < idleMs) return;
		if (!heldEditorSession()) return;
		parking = true;
		void parkHeldSession().then((ok) => {
			if (ok) opts.onHibernated?.();
			// A failed save must not be followed by a hibernate that strands the
			// edits: stay live and try again on the next tick.
			else parking = false;
		});
	}, CHECK_MS);

	return () => {
		stopped = true;
		clearInterval(timer);
	};
}
