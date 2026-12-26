"use client";

/**
 * Load a session's template into the realm that holds it.
 *
 * Shared by the hidden browser realms and the worker's per-session pages so both
 * hydrate a session exactly the way `editor_open` does. Media is re-resolved
 * through the provider endpoints rather than restored from a blob snapshot,
 * because download URLs can expire — a session woken from a snapshot would
 * come back with dead media.
 *
 * Dynamic imports on purpose: the editor engine and the template loader are large
 * and a realm that never receives an edit should not pay for them.
 */

import { getEditorHost } from "@/packages/editor-host";
import {
	adoptEditorSession,
	canWakeSessionHere,
	heldEditorSessionId,
	isSessionProjectReady,
	noteSessionMatchesTemplate,
	noteSessionProjectReady,
	noteSessionWake,
	releaseEditorSession,
	sessionJobPreparation,
	sessionLoadFailed,
} from "./editor-session-realm";
import { isRetryableBrowserError } from "@/lib/mcp/retryable";

/** How long a job waits for a template its realm is already loading. */
const SESSION_LOAD_WAIT_MS = 120_000;

/**
 * What a session call says when the copy of the editor holding its template
 * could not load it. Pinned calls are never retried for the caller (the
 * project lives only in that copy), so it says to call again: the copy that
 * failed has given the session up by then, and the next call loads it afresh.
 */
export function sessionNotLoadedMessage(cause?: unknown): string {
	const why = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
	return `This template could not be reloaded for this call${why ? ` (${why})` : ""}, so nothing was changed. Call it again: a fresh copy of the editor will load it.`;
}

/** Waits before each extra try of a load that failed for a passing reason. */
export const SESSION_LOAD_RETRY_DELAYS_MS = [3_000, 10_000];

/**
 * loadSessionTemplate, tried again when it fails for a passing reason: the
 * engine timing out while the machine is short of memory, a dropped fetch, a
 * GPU or WASM start-up error (lib/mcp/retryable.ts). A failure that would
 * fail the same way again (the template is gone) is thrown at once.
 */
export async function loadSessionTemplateWithRetry(
	opts: Parameters<typeof loadSessionTemplate>[0],
	deps: {
		load?: typeof loadSessionTemplate;
		delaysMs?: readonly number[];
		sleep?: (ms: number) => Promise<void>;
	} = {},
): Promise<void> {
	const load = deps.load ?? loadSessionTemplate;
	const delays = deps.delaysMs ?? SESSION_LOAD_RETRY_DELAYS_MS;
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	for (let attempt = 0; ; attempt++) {
		try {
			await load(opts);
			return;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (attempt >= delays.length || !isRetryableBrowserError(message) || opts.isCancelled?.()) throw err;
			console.warn(`[editor-session] template load failed, trying again (${attempt + 1}/${delays.length})`, err);
			await sleep(delays[attempt]);
			if (opts.isCancelled?.()) return;
		}
	}
}

/**
 * Put the undo steps saved with the template just loaded (its EDIT_HISTORY
 * merge field) back under the session's undo, as the editor does when it opens
 * a template on screen (editor-host.tsx). loadProject empties the
 * stack and every save writes the stack as the template's history, so without
 * this a woken session (or one reloaded for a render) undid nothing from before
 * and its next save kept only the steps made after. Steps recorded since the
 * load stay on top. Not an edit: autosave hashes the project, not its undo
 * stack. Not during a Generate run, whose project is in the store. Returns how
 * many steps came back.
 *
 * loadTemplateIntoStore now puts them back itself, in the same step as its
 * load; after it this finds them on the stack and changes nothing
 * (restoreEditHistory), so a step undone since stays undone.
 */
export async function restoreSavedEditHistory(): Promise<number> {
	const [{ useShotstackMetadataStore }, { restoreEditHistory, savedHistoryJson }, { useProjectStore }] =
		await Promise.all([
			import("../stores/shotstack-metadata-store"),
			import("../stores/history-persistence"),
			import("../stores/project-store"),
		]);
	const state = useProjectStore.getState();
	if (state.generationInProgress) return 0;
	return restoreEditHistory(state, savedHistoryJson(useShotstackMetadataStore.getState().getMetadata()));
}

export async function loadSessionTemplate(opts: {
	sessionId: string;
	templateId: string;
	/** Abort before touching the store (the caller unmounted). */
	isCancelled?: () => boolean;
}): Promise<void> {
	const [{ buildFullEditorContext }, { loadTemplateIntoStore }, automation] =
		await Promise.all([
			import("../editor/generate/controls"),
			import("@/lib/ai-director/load-template-into-store"),
			import("@/lib/editor/automation"),
		]);
	await automation.waitForEditorReady();
	if (opts.isCancelled?.()) return;
	// Dev only (stripped from builds): set localStorage ae_test_fail_session_load
	// to "1" to make every session load fail the way a low-memory engine timeout does.
	if (import.meta.env.DEV && globalThis.localStorage?.getItem("ae_test_fail_session_load") === "1") {
		throw new Error("Engine initialization timed out (ae_test_fail_session_load)");
	}
	await loadTemplateIntoStore({
		templateId: opts.templateId,
		context: buildFullEditorContext(),
		hydrateMedia: true,
	});
	if (opts.isCancelled?.()) return;
	// Before any job of the session runs: its undo, and its next save, start from them.
	await restoreSavedEditHistory();
	// Record the template now that it is really loaded: the store guard compares
	// against this before letting a mutation through.
	adoptEditorSession(opts.sessionId, opts.templateId);
	const { useProjectStore } = await import("../stores/project-store");
	noteSessionProjectReady(useProjectStore.getState().project.name);
	noteSessionMatchesTemplate();
	await landRecipesOfOpenedProject();
}

/**
 * A project was just opened: a picture or scene that finished since its last save goes on its clip,
 * and one still being made is followed (services/ai-recipe-jobs.ts). After the project was marked as
 * its template holds it, so what lands counts as an edit to save.
 */
export async function landRecipesOfOpenedProject(): Promise<void> {
	const { landFinishedAiRecipes, watchAiRecipes } = await import("./ai-recipe-jobs");
	await landFinishedAiRecipes();
	watchAiRecipes();
}

/**
 * Make sure the template a session-pinned job belongs to is what this realm holds,
 * so the job never runs on, or answers from, a blank canvas. Throws when it cannot.
 */
export async function prepareSessionJob(opts: {
	tool: string;
	args: Record<string, unknown>;
	signal?: AbortSignal;
	/** Tests replace these two; the real ones need the editor engine. */
	load?: typeof loadSessionTemplate;
	watchIdle?: () => void;
	waitMs?: number;
	retryDelaysMs?: readonly number[];
	/** Tests replace this; the real one reads the project store. */
	guardStore?: typeof guardProjectStore;
}): Promise<void> {
	const step = sessionJobPreparation(opts.tool, opts.args);
	if (step.kind === "failed") throw new Error(sessionNotLoadedMessage());
	if (step.kind === "wait") {
		const deadline = Date.now() + (opts.waitMs ?? SESSION_LOAD_WAIT_MS);
		while (!isSessionProjectReady()) {
			opts.signal?.throwIfAborted();
			// Given up while this call waited (the load failed, or the realm parked).
			if (
				sessionLoadFailed(step.sessionId) ||
				heldEditorSessionId() !== step.sessionId ||
				Date.now() > deadline
			) {
				throw new Error(sessionNotLoadedMessage());
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		return;
	}
	if (step.kind !== "load") return;
	// A guest's page loads no account template.
	if (!getEditorHost().storage.account) {
		throw new Error(
			"This template could not be reloaded here because this page has no account, so nothing was changed.",
		);
	}
	// Held from the start of the load: another session's job must not swap the store
	// under it, and a second job for this session waits for it.
	adoptEditorSession(step.sessionId, step.templateId);
	noteSessionWake(step.sessionId);
	const undoPartialLoad = await (opts.guardStore ?? guardProjectStore)();
	try {
		await loadSessionTemplateWithRetry(
			{ sessionId: step.sessionId, templateId: step.templateId },
			{ load: opts.load, delaysMs: opts.retryDelaysMs },
		);
		noteSessionWake(null);
	} catch (err) {
		// The row stops naming this page (the let-go), so the next call for the
		// session mounts a fresh copy to load it.
		releaseEditorSession();
		undoPartialLoad();
		throw new Error(sessionNotLoadedMessage(err));
	}
	(opts.watchIdle ?? watchWokenSessionIdle)();
}

/**
 * Note the project in the store before a load, and return what puts an empty
 * project back if a failed load left part of a template there. Nothing on
 * screen here (a primary realm wakes a session only off an editor page), but a
 * half-loaded template must not be what this page answers from or saves next.
 * A load that failed before touching the store leaves its project alone.
 */
async function guardProjectStore(): Promise<() => void> {
	if (typeof document === "undefined") return () => {};
	try {
		const { useProjectStore } = await import("../stores/project-store");
		const before = useProjectStore.getState().project;
		return () => {
			if (useProjectStore.getState().project !== before) useProjectStore.getState().createNewProject();
		};
	} catch {
		return () => {};
	}
}

/**
 * A primary realm has no idle watcher of its own, because the tab on screen is never
 * parked. A session woken into one still has to save and give the realm back.
 */
function watchWokenSessionIdle(): void {
	void import("./editor-session-idle").then(({ startSessionIdleHibernation }) => {
		const stop = startSessionIdleHibernation({
			isActive: canWakeSessionHere,
			onHibernated: () => stop(),
		});
	});
}
