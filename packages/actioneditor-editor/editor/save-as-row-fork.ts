/**
 * Give the Merge Data row on the canvas a template of its own, and save the
 * open project onto it.
 *
 * That template is saved as the row is shown, with its texts and files, and
 * opens when the save is through. The row stays on the canvas until then. Taken
 * off here, until 2027-01, it left what was changed under it an ordinary change,
 * which went into the template every row is made from while the server and the
 * save took their time, and for good when that save failed.
 *
 * A row that has a template of its own already may have hours of work in it,
 * which picking the row does not show and nothing brings back once it is saved
 * over: the person is asked first.
 */

import { libraryTextText, pageLocale } from "@/lib/i18n/page-text";
import { askConfirm } from "@/lib/editor/web-confirm";
import { TemplateConflictError } from "@/lib/template/sync";
import { canvasRatioId, pickForkId, type RowTemplate } from "@/lib/bulk-generate/row-templates";
import { useMergeDataStore } from "../stores/merge-data-store";
import { useProjectStore } from "../stores/project-store";
import { shownRowId } from "./generate/row-preview";

export { canvasRatioId, pickForkId };

/** What the next save writes is still the project the row is shown on: a run has one of its own in the store until it ends, and another template may be opened. */
function assertStillOpen(projectId: string): void {
	const { generationInProgress, project } = useProjectStore.getState();
	if (generationInProgress) throw new Error(libraryTextText("rowPreview.duringRun"));
	if (project.id !== projectId) throw new Error(libraryTextText("rowPreview.anotherOpened"));
}

/** The row's template for the shape of the canvas, made now or there before. */
async function templateOfRow(rowId: string, openId: string): Promise<RowTemplate> {
	const merge = useMergeDataStore.getState();
	const pipelineId = merge.pipelineId?.trim() ?? "";
	if (!pipelineId || !rowId) {
		throw new Error("Load a Merge Data row on a pipeline before saving it as its own template.");
	}
	assertStillOpen(openId);
	const { width, height } = useProjectStore.getState().project.settings;
	const res = await fetch("/api/pipeline-row-fork", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ pipelineId, rowId, ratioId: canvasRatioId(width, height) }),
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(body.error ?? res.statusText);
	}
	const { templatesByRatio, templates } = (await res.json()) as { templatesByRatio?: Record<string, string>; templates?: RowTemplate[] };
	assertStillOpen(openId);
	const forkId = pickForkId(templatesByRatio, width, height);
	const template = templates?.find(({ id }) => id === forkId);
	if (!template) throw new Error("Fork created but no template id was returned.");
	merge.patchRow(rowId, { templatesByRatio });
	return template;
}

/** What is on the canvas takes the place of what this template has: the person decides, unless nobody has worked in it or it is the open one. */
async function mayReplace({ id, name, updatedAt, untouched }: RowTemplate, rowId: string, openId: string): Promise<boolean> {
	if (untouched || id === openId) return true;
	const when = new Intl.DateTimeFormat(pageLocale(), { dateStyle: "medium", timeStyle: "short" }).format(new Date(updatedAt));
	if (!(await askConfirm(libraryTextText("rowPreview.replaceTitle"), "replace", libraryTextText("rowPreview.replaceDetail", { name, when })))) return false;
	// An AI app may have gone on while the question was there.
	assertStillOpen(openId);
	if (shownRowId() !== rowId) throw new Error(libraryTextText("rowPreview.notShown"));
	return true;
}

let underWay: { rowId: string; saved: Promise<boolean> } | null = null;

/**
 * Save the open project as the shown row's own template. Asked for again while
 * that is on its way (a double click, the other button for it) it is the same
 * save: a second one made a second template. Not for another row, which waits
 * until the page is on the first one's template. False when the row has one
 * that the person would rather keep.
 */
export async function saveAsRowsTemplate(): Promise<boolean> {
	const rowId = useMergeDataStore.getState().loadedRowId?.trim() ?? "";
	if (underWay && underWay.rowId !== rowId) throw new Error(libraryTextText("rowPreview.anotherRowSaving"));
	underWay ??= { rowId, saved: saveFor(rowId).finally(() => (underWay = null)) };
	return underWay.saved;
}

async function saveFor(rowId: string): Promise<boolean> {
	const host = window as unknown as {
		__mediaEditorHostSave?: (save: { targetTemplateId: string; forRow: string; attach: boolean; expectedVersion?: string }) => Promise<unknown>;
	};
	const openId = useProjectStore.getState().project.id;
	const template = await templateOfRow(rowId, openId);
	if (!(await mayReplace(template, rowId, openId))) return false;
	try {
		await host.__mediaEditorHostSave?.({
			targetTemplateId: template.id,
			forRow: rowId,
			attach: false,
			// As it was when the person was asked.
			expectedVersion: template.updatedAt,
		});
	} catch (err) {
		if (err instanceof TemplateConflictError && !err.open) throw new Error(libraryTextText("rowPreview.savedMeanwhile"), { cause: err });
		throw err;
	}
	return true;
}

export async function unforkLoadedRow(): Promise<void> {
	const merge = useMergeDataStore.getState();
	const pipelineId = merge.pipelineId?.trim() ?? "";
	const rowId = merge.loadedRowId?.trim() ?? "";
	if (!pipelineId || !rowId) {
		throw new Error("Load a Merge Data row on a pipeline before unforking.");
	}
	if (
		typeof window !== "undefined" &&
		!(await askConfirm(libraryTextText("fork.confirmUnfork")))
	) {
		throw new Error("Cancelled");
	}
	const res = await fetch("/api/pipeline-row-fork", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ pipelineId, rowId, unfork: true }),
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(body.error ?? res.statusText);
	}
	merge.patchRow(rowId, { templatesByRatio: undefined });
}
