/**
 * The page's half of "a render saves its template's session first"
 * (lib/mcp/save-first.ts): the relay queues SAVE_FOR_RENDER_TOOL for each page
 * holding a session of the template, pinned to it, and waits for the answer
 * before it queues the render.
 *
 * The save is the ordinary one for where the session is. The editor on screen
 * saves through its host (the Save button's path: the version it loaded, the
 * edit history, uploads settled, the conflict banner on a refusal); a page
 * with no editor on screen saves its session the way an agent's save does
 * (saveProjectAsTemplate with the version it loaded or last saved), with no
 * rename and no pipeline filing, which a render did not ask for. A refusal
 * because the template was saved elsewhere since is answered, never forced.
 *
 * Nothing is saved when there is nothing to save, mid-way through a Generate
 * run (the run has the page's project store until it ends), with a Merge Data
 * row previewed, or onto a template this account cannot write.
 *
 * With PARK_FOR_ARG the job also parks the session once it is saved, so a tab
 * holding another template's session can take a render (parkHeldTemplateForRender).
 */

import { getEditorHost } from "@/packages/editor-host";
import {
	PARK_FOR_ARG,
	SAVE_SKIP_REASONS,
	type SaveForRenderAnswer,
	type SaveSkipCode,
} from "@/lib/mcp/save-first";
import { visibleEditorOpen } from "@/lib/mcp/visible-editor";

interface EditorHostHooks {
	__mediaEditorHostSave?: (arg?: { targetTemplateId?: string; attach?: boolean }) => Promise<void>;
	/** The open template is this account's own, not a built-in, and not a guest's local copy. */
	__mediaEditorCanTagCurrent?: boolean;
}

function reasonOf(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err ?? "");
	return message.trim().replace(/[.\s]+$/, "") || "no reason given";
}

/**
 * Save the session this page holds of `args.templateId`, for a render of that
 * template. Answers rather than throws: the relay reads every outcome.
 * `onScreen`: the in-app Director's render of the template open in the editor
 * on screen, which saves it whether or not a session row was registered for it.
 */
export async function saveHeldTemplateForRender(
	args: Record<string, unknown>,
	opts: { onScreen?: boolean } = {},
): Promise<SaveForRenderAnswer> {
	if (typeof args[PARK_FOR_ARG] === "string" && opts.onScreen !== true) return parkHeldTemplateForRender(args);
	const templateId = typeof args.templateId === "string" ? args.templateId.trim() : "";
	const [{ heldEditorSession, sessionHasEdits, heldTemplateVersion, noteHeldSessionTemplate, noteSessionMatchesTemplate }, { autoSaveManager }, { useProjectStore }, { saveTargetMismatch }] =
		await Promise.all([
			import("./editor-session-realm"),
			import("./auto-save"),
			import("../stores/project-store"),
			import("./project-template-binding"),
		]);
	const held = heldEditorSession();
	const onScreen = visibleEditorOpen();
	const answer = (outcome: SaveForRenderAnswer["outcome"], more: Partial<SaveForRenderAnswer> = {}): SaveForRenderAnswer => ({
		ok: true,
		outcome,
		templateId,
		sessionId: held?.sessionId ?? null,
		onScreen,
		...more,
	});
	const skip = (code: SaveSkipCode) => answer("skipped", { code, reason: SAVE_SKIP_REASONS[code] });
	const state = useProjectStore.getState();
	// The template's session, and the store holding that session's project (a
	// tab switch puts the next template in the store before the session moves).
	const holds = held?.templateId === templateId || (opts.onScreen === true && onScreen);
	if (!templateId || !holds || saveTargetMismatch(state.project?.id, templateId)) {
		return skip("not-held");
	}
	// A run's project is in the store until the run ends: a save now writes that.
	if (state.generationInProgress) return skip("generating");
	const { syncedTemplate } = await import("@/lib/template/sync");
	const version = () => heldTemplateVersion(templateId) ?? syncedTemplate(templateId)?.updatedAt ?? null;
	// Said first: the render has the template, whether or not it was changed under the row.
	const { rowInTemplatesPlace } = await import("../editor/generate/row-preview");
	if (rowInTemplatesPlace()) return skip("row-preview");
	// Null (autosave cannot tell) counts as unsaved: a save that changes nothing
	// still writes the row, but a render missing edits is worse.
	if (!sessionHasEdits() && autoSaveManager.hasUnsavedProjectChanges() === false) return answer("unchanged");

	if (onScreen) {
		const hooks = window as unknown as EditorHostHooks;
		// A built-in or a shared template: the host's save would clone it and
		// open the copy, which is not this render's to do.
		if (hooks.__mediaEditorCanTagCurrent !== true || typeof hooks.__mediaEditorHostSave !== "function") {
			return skip("read-only");
		}
		const before = version();
		try {
			// Saving to render is not filing the template under a pipeline.
			await hooks.__mediaEditorHostSave({ attach: false });
		} catch (err) {
			const { TemplateConflictError } = await import("@/lib/template/sync");
			if (err instanceof TemplateConflictError || (err as { name?: unknown })?.name === "TemplateConflictError") {
				return answer("conflict", { reason: "the template was saved elsewhere after this editor loaded it" });
			}
			return answer("failed", { reason: reasonOf(err) });
		}
		const after = version();
		if (after && after !== before) return answer("saved", { savedVersion: after });
		// The host returns without saving while it is still loading the template.
		if (autoSaveManager.hasUnsavedProjectChanges() === false) return answer("unchanged");
		return answer("failed", { reason: "the editor on screen did not save (it is still loading the template)" });
	}

	// A guest's page has no account to save a template in.
	if (!getEditorHost().storage.account) return answer("failed", { reason: "this page has no account to save in" });
	// Without the version it holds, the save would go over whatever is saved
	// now, unchecked: that is editor_save_template's call to make, not a render's.
	const loaded = version();
	if (!loaded) {
		return answer("failed", {
			reason: "this page does not know which version of the template its session loaded, so a save could overwrite a newer one unchecked; editor_save_template saves it on purpose",
		});
	}
	const [{ buildFullEditorContext }, { saveProjectAsTemplate }, { TemplateChangedError }, { versionIfOnlyRowFieldsChanged }] =
		await Promise.all([
			import("../editor/generate/controls"),
			import("@/lib/editor/automation"),
			import("@/lib/template/version"),
			import("@/lib/template/sync"),
		]);
	const context = buildFullEditorContext();
	// Over the version this page loaded or last saved, and nothing newer; the
	// stored name is kept (a render renames nothing). Marked saved once the row
	// has it, so this page may take the render itself.
	const saveOver = (expected: string) =>
		saveProjectAsTemplate(context, "", {
			templateId,
			projectId: state.project.id,
			preserveName: true,
			expectedUpdatedAt: expected,
			markSaved: true,
		});
	try {
		try {
			await saveOver(loaded);
		} catch (err) {
			if (!(err instanceof TemplateChangedError)) throw err;
			// updated_at moves on a rename or a change of projects too; only a
			// different edit is someone else's work.
			const current = await versionIfOnlyRowFieldsChanged({
				templatesApiBase: context.templatesApiBase,
				templatesApiQuery: context.templatesApiQuery,
				templateId,
			});
			if (!current) throw err;
			await saveOver(current);
		}
	} catch (err) {
		if (err instanceof TemplateChangedError) {
			const when = err.currentUpdatedAt ? ` at ${err.currentUpdatedAt}` : "";
			return answer("conflict", {
				reason: `the template was saved elsewhere${when} (the user's editor or another session), after this session loaded it`,
			});
		}
		return answer("failed", { reason: reasonOf(err) });
	}
	// Not where the session went on to another template while this was written.
	if (useProjectStore.getState().project.id === state.project.id) {
		noteHeldSessionTemplate(templateId);
		noteSessionMatchesTemplate();
	}
	return answer("saved", { savedVersion: version() });
}

/** What a park reads from the page; tests replace them. */
export interface ParkHooks {
	/** Relay jobs running in this page, the park included. */
	runningJobs?: () => Promise<number>;
	/** The quiet session's park (editor-session-idle): the row hibernated, the session released here. */
	park?: () => Promise<boolean>;
	/** The save before it (saveHeldTemplateForRender). */
	save?: (args: Record<string, unknown>) => Promise<SaveForRenderAnswer>;
}

/**
 * Save the session this page holds of `args.templateId`, then park it, so the
 * page is free for a render of another template (`args.__parkFor`;
 * lib/mcp/save-first.ts). The save is saveHeldTemplateForRender's; the park is
 * the one a quiet session gets (parkHeldSession: the row hibernated, the
 * session released here, woken by its next call, any edit since the save saved
 * first). Nothing is parked with the editor on screen, while another job runs
 * in this page, or when the save was refused or failed: the render goes elsewhere.
 */
export async function parkHeldTemplateForRender(
	args: Record<string, unknown>,
	hooks: ParkHooks = {},
): Promise<SaveForRenderAnswer> {
	const templateId = typeof args.templateId === "string" ? args.templateId.trim() : "";
	const { heldEditorSession, isSessionProjectReady } = await import("./editor-session-realm");
	const held = heldEditorSession();
	const onScreen = visibleEditorOpen();
	const answer = (outcome: SaveForRenderAnswer["outcome"], more: Partial<SaveForRenderAnswer> = {}): SaveForRenderAnswer => ({
		ok: true,
		outcome,
		templateId,
		sessionId: held?.sessionId ?? null,
		onScreen,
		parked: false,
		...more,
	});
	const skip = (code: SaveSkipCode) => answer("skipped", { code, reason: SAVE_SKIP_REASONS[code] });
	// What a person has open is never parked.
	if (onScreen) return skip("on-screen");
	if (!templateId || held?.templateId !== templateId) return skip("not-held");
	const runningJobs = hooks.runningJobs ?? (async () => (await import("./mcp-relay-client")).getMcpRelayActiveCount());
	// The park is one of them; any other may be working on the session's project.
	if ((await runningJobs()) > 1) return skip("other-job");
	if (!isSessionProjectReady()) return answer("failed", { reason: "its session is still loading its template" });
	const saveArgs = { ...args };
	delete saveArgs[PARK_FOR_ARG];
	const saved = await (hooks.save ?? saveHeldTemplateForRender)(saveArgs);
	if (saved.outcome !== "saved" && saved.outcome !== "unchanged") return { ...saved, parked: false };
	// A job that started while it saved keeps the session.
	if ((await runningJobs()) > 1) return { ...saved, parked: false, parkReason: SAVE_SKIP_REASONS["other-job"] };
	// A guest's page has no account to park a session in.
	const signedIn = getEditorHost().sync.account;
	const park = hooks.park ?? (async () => (await import("./editor-session-idle")).parkHeldSession());
	if (signedIn && (await park())) return { ...saved, parked: true };
	return {
		...saved,
		parked: false,
		parkReason: signedIn
			? "a call for that session was waiting, or the server did not record the park"
			: "this page has no account to park it in",
	};
}
