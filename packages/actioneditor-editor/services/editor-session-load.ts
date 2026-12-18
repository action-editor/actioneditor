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
} from "./editor-session-realm";

/** How long a job waits for a template its realm is already loading. */
const SESSION_LOAD_WAIT_MS = 120_000;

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
}): Promise<void> {
	const step = sessionJobPreparation(opts.tool, opts.args);
	if (step.kind === "wait") {
		const deadline = Date.now() + (opts.waitMs ?? SESSION_LOAD_WAIT_MS);
		while (!isSessionProjectReady()) {
			opts.signal?.throwIfAborted();
			if (heldEditorSessionId() !== step.sessionId || Date.now() > deadline) {
				throw new Error(
					"This template could not be reloaded for this call, so nothing was changed. Retry the call.",
				);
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
	try {
		await (opts.load ?? loadSessionTemplate)({
			sessionId: step.sessionId,
			templateId: step.templateId,
		});
		noteSessionWake(null);
	} catch (err) {
		releaseEditorSession();
		throw err;
	}
	(opts.watchIdle ?? watchWokenSessionIdle)();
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
