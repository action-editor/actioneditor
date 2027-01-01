/**
 * load-template-into-store.ts — load a saved template (by id) into the live
 * project store so the AI Director can resume editing a previously-built deck.
 *
 * Factored from the front half of [regenerateClipVideo](../regenerate-clip-video.ts)
 * and the editor host: fetch the Shotstack template (or read it from this
 * device, for a project kept here), convert to OpenReel,
 * reconstruct TitleEngine/GraphicsEngine clips from the preserved side-band
 * data, then `loadProject` into the shared store the preview is bound to.
 *
 * Small media blobs are fetched after load so the editor preview shows them;
 * video sources download in the background while Preview streams their URLs
 * (see `hydrateProjectMediaForPreview`). Export paths hydrate every blob
 * themselves before rendering.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { getEditorHost } from "@/packages/editor-host";

/**
 * Make the metadata store describe the template being loaded. A save takes its
 * merge fields, background, fonts and soundtrack from this store, so one left over
 * from the previous template is written into this one. The keys are the entries a
 * save updates in place, which it can only do if they exist.
 */
export function adoptTemplateMetadata(
	store: { getState(): { setMetadata(m: never): void; addMergeEntry(e: { find: string; replace: string }): void } },
	shotstack: unknown,
	requiredKeys: readonly string[],
): void {
	store.getState().setMetadata((shotstack ?? {}) as never);
	for (const find of requiredKeys) store.getState().addMergeEntry({ find, replace: "" });
}

/** A template row from the account's templates route. */
export async function fetchTemplateRow(
	templateId: string,
	context: Pick<MediaEditorContext, "templatesApiBase" | "templatesApiQuery">,
) {
	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const res = await fetch(`${context.templatesApiBase}/${templateId}${qs}`, {
		credentials: "include",
	});
	if (!res.ok) {
		throw new Error(`Failed to load template: ${res.status}`);
	}
	return res.json();
}

/** What this page has open is the row as it was just read: its version, its edit, and where it comes from. */
async function noteOpenedRow(templateId: string, templateData: any): Promise<void> {
	const { noteTemplateVersion } = await import(
		"@/packages/actioneditor-editor/services/editor-session-realm"
	);
	noteTemplateVersion(templateId, templateData.updated_at);
	// And the edit at that version, so a save refused later can tell a rename
	// of the row from someone else's edit (lib/template/sync.ts).
	const { noteTemplateSynced } = await import("@/lib/template/sync");
	noteTemplateSynced(templateId, templateData.updated_at, templateData.edit);

	const { setOpenTemplateLineage } = await import(
		"@/packages/actioneditor-editor/editor/open-template-lineage"
	);
	setOpenTemplateLineage({
		templateId,
		kind: typeof templateData.kind === "string" ? templateData.kind : "master",
		lineage:
			templateData.lineage && typeof templateData.lineage === "object"
				? templateData.lineage
				: null,
		parentTemplateId:
			typeof templateData.parent_template_id === "string"
				? templateData.parent_template_id
				: null,
		pipelineId:
			typeof templateData.pipeline_id === "string"
				? templateData.pipeline_id
				: null,
		mergeRowId:
			typeof templateData.merge_row_id === "string"
				? templateData.merge_row_id
				: null,
		templateGroupId:
			typeof templateData.template_group_id === "string"
				? templateData.template_group_id
				: null,
		undoneKeys: [],
	});
}

export async function loadTemplateIntoStore(opts: {
	templateId: string;
	context: MediaEditorContext;
	/** When false, skip media fetch (rare: text/SVG-only decks). Default true. */
	hydrateMedia?: boolean;
	/**
	 * Runs right after the store holds the new project, before media hydration,
	 * which can take a minute. The editor on screen needs no word of it: it is
	 * told in the same step which template its saves go to from here on.
	 */
	onProjectLoaded?: () => void;
	/**
	 * Asked once the template is here, before it takes the place of what the
	 * store holds: false leaves that as it is, and nothing is loaded.
	 */
	onlyIf?: () => boolean;
	/**
	 * Put this in the template's place, which the editor on screen has open:
	 * changes to it that were kept in this browser and never saved
	 * (packages/actioneditor-editor/services/unsaved-copy.ts). Nothing is
	 * fetched, what the page knows of the saved template stands, and the project
	 * counts as changed until it is saved.
	 */
	restore?: { edit: Record<string, unknown>; name: string };
}): Promise<void> {
	const { templateId, context, hydrateMedia = true, restore } = opts;

	// A project kept on this device (a guest's, or one made before signing up)
	// is read from IndexedDB: there is no row on our servers to fetch, and a
	// guest loads nothing from them (services/guest-local-template.ts).
	const { isLocalTemplateId } = await import("@/lib/editor/session");
	const localOnly = !getEditorHost().storage.account;
	const device =
		isLocalTemplateId(templateId) || localOnly
			? await import("@/packages/actioneditor-editor/services/guest-local-template")
			: null;
	const templateData =
		restore ??
		(device ? await device.readTemplateOnThisDevice(templateId) : await fetchTemplateRow(templateId, context));
	const shotstackEdit = templateData.edit;
	if (!shotstackEdit) {
		throw new Error("Template has no edit data");
	}

	const { shotstackToOpenReel } = await import("@/lib/template/converter");
	const storedName =
		typeof templateData.name === "string" ? templateData.name.trim() : "";
	const project = shotstackToOpenReel(shotstackEdit, {
		projectName:
			storedName &&
			storedName !== "Untitled" &&
			storedName !== "Untitled Template"
				? storedName
				: undefined,
		projectId: templateId,
	});
	// Its media is in this browser too (`local://` srcs): the blobs go back on
	// before anything tries to fetch them, as the editor host's open does. In an
	// account's unsaved changes, the files that were not uploaded yet are.
	if (device || restore) {
		const { attachLocalMediaBlobs } = await import("@/packages/actioneditor-editor/services/local-projects");
		(project.mediaLibrary as { items: typeof project.mediaLibrary.items }).items =
			await attachLocalMediaBlobs(project.mediaLibrary.items);
		// And their names, which the edit does not hold (services/local-media-names.ts).
		const { nameLocalMedia } = await import("@/packages/actioneditor-editor/services/local-media-names");
		(project.mediaLibrary as { items: typeof project.mediaLibrary.items }).items =
			await nameLocalMedia(project.mediaLibrary.items, templateId);
	}
	// A guest's library media that no clip used is kept on This computer and
	// listed with the project: the items still there go back in the library,
	// as the editor host's open does (services/guest-library-keep.ts).
	if (device && localOnly) {
		const { restoreKeptLibrary } = await import("@/packages/actioneditor-editor/services/guest-library-keep");
		(project.mediaLibrary as { items: typeof project.mediaLibrary.items }).items =
			await restoreKeptLibrary(project.mediaLibrary.items, templateId);
	}

	// The reconstruction below reflows titles by measuring their wrapping, so it
	// needs the faces they draw with first: this page may have none of them yet
	// (lib/fonts/render-fonts.ts). Never throws; a font that fails is retried at
	// render, which names it.
	const { ensureTemplateFonts } = await import("@/lib/fonts/render-fonts");
	await ensureTemplateFonts(project, { timeoutMs: 5000 });

	// Before the engines get its graphics, which go by clip id: the version of the same template on screen has the same ids.
	if (opts.onlyIf?.() === false) return;

	// Rebuild TitleEngine / GraphicsEngine clips from the preserved ShotStack
	// side-band data (same reconstruction the editor host does on load), so live
	// text and vector graphics render in the preview.
	const { reconstructTemplateGraphics } = await import(
		"@/lib/editor/reconstruct-template-graphics"
	);
	await reconstructTemplateGraphics(project as never);
	if (restore) {
		const { drawHtmlClips } = await import("@/lib/editor/html-clip-raster");
		await drawHtmlClips(project);
	}

	// reconstructTemplateGraphics also unpacks `ext.particles` onto the project,
	// so the loadProject below hands them to the singleton ParticleEngine — which
	// is what clears a prior session's emitters. Without that reset, stale
	// particles render as stray dots over the freshly loaded template.

	const [
		{ useProjectStore },
		{ useShotstackMetadataStore },
		{ EDIT_HISTORY_MERGE_KEY, restoreEditHistory, savedHistoryJson },
		{ OPENREEL_EXT_MERGE_KEY },
		{ bindProjectToTemplate },
		{ autoSaveManager },
		{ noteHistoryBase },
		{ editorOnScreen, openTemplateMeta },
	] = await Promise.all([
		import("@/packages/actioneditor-editor/stores/project-store"),
		import("@/packages/actioneditor-editor/stores/shotstack-metadata-store"),
		import("@/packages/actioneditor-editor/stores/history-persistence"),
		import("@/lib/editor/extensions"),
		import("@/packages/actioneditor-editor/services/project-template-binding"),
		import("@/packages/actioneditor-editor/services/auto-save"),
		import("@/lib/template/sync"),
		import("@/packages/actioneditor-editor/editor/host-open-template"),
	]);
	if (restore && useProjectStore.getState().generationInProgress) {
		throw new Error("A Generate run holds the editor");
	}
	// What is open here and not saved yet is copied before it goes: nothing
	// saves it on the way of Back and Forward, or when an agent opens another one.
	if (!restore) autoSaveManager.keepCopyNow();
	// Together, with no await between: an autosave must never see one template's
	// clips beside another's metadata.
	adoptTemplateMetadata(useShotstackMetadataStore as never, (project as { _shotstack?: unknown })._shotstack, [
		OPENREEL_EXT_MERGE_KEY,
		EDIT_HISTORY_MERGE_KEY,
	]);
	// Bound in the same step: a save of this project may only go to this row.
	bindProjectToTemplate((project as { id?: string }).id, templateId);
	useProjectStore.getState().loadProject(project as never);
	// Nothing to save until it changes: a tick writing the untouched project
	// back moved the row's version under anyone else working on it. Marked in
	// the same step as the load, so an edit made while the media below arrives
	// is not counted with it. Not for a generation run's load: the run puts the
	// open project back when it ends, and that project is the one autosave
	// compares.
	const marked = !useProjectStore.getState().generationInProgress;
	if (marked && !restore) autoSaveManager.markProjectLoaded();
	// The undo steps saved with the template, in the same step too: every save
	// writes the undo stack as the template's history, so a save made before
	// they were back (a tick, a park, a render's) kept only the steps made since.
	// The later callers (restoreSavedEditHistory) then find them there. Not for
	// a generation run's load either: the run puts the open project's stack back.
	if (marked) {
		restoreEditHistory(useProjectStore.getState(), savedHistoryJson(shotstackEdit));
		if (!restore) noteHistoryBase(templateId, shotstackEdit);
	}
	opts.onProjectLoaded?.();
	// The editor on screen saves to this project from now on, and not over the
	// one it had open. In the same step, for the same reason. Not for a
	// generation run's load, which puts the open project back when it ends.
	if (marked && !restore) {
		const host = editorOnScreen();
		if (!host) device?.guestEditorHost()?.adopt({ id: templateId, name: templateData.name });
		else if (device) host.follow({ id: templateId, name: templateData.name, isBuiltin: false, isOwned: true });
		else host.follow(openTemplateMeta(templateId, templateData, host.userId));
	}

	if (!restore) await noteOpenedRow(templateId, templateData);

	if (hydrateMedia) {
		// Small media (images, audio) is awaited with timeouts; video sources
		// download in the background while Preview streams their URLs. Awaiting
		// a whole 400 MB source here held editor_open at 20% for good when that
		// download stalled. Export paths still hydrate every blob themselves.
		const { hydrateProjectMediaForPreview } = await import(
			"@/lib/media/hydrate-project-blobs"
		);
		await hydrateProjectMediaForPreview();
	}

	// Graphics the composer compiled server-side are recipes until the editor
	// keys them (lib/template/converter.ts `motionByClipId`). After the media so
	// the face box can be read where `avoidFace` is on.
	// The keying is part of the open. With no editor on screen a page's only
	// edits are jobs, run one at a time (this load is one), so none can land
	// while it runs and the keyed copy still counts as loaded. With the editor
	// on screen a person may edit meanwhile: the keying then reads as a change.
	const { visibleEditorOpen } = await import("@/lib/mcp/visible-editor");
	const keyedAsLoaded =
		marked && !visibleEditorOpen() && autoSaveManager.hasUnsavedProjectChanges() === false;
	let keyed = 0;
	try {
		const { applyPendingMotion } = await import(
			"@/packages/actioneditor-editor/editor/motion/pending-motion"
		);
		keyed = (await applyPendingMotion(project as never)).applied;
	} catch (err) {
		console.warn("[load-template-into-store] Motion graphics could not be keyed:", err);
	}
	if (keyedAsLoaded && keyed > 0) autoSaveManager.markProjectLoaded();
}
