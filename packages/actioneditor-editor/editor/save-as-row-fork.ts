/**
 * Give the Merge Data row on the canvas a template of its own, and save the
 * open project onto it.
 *
 * That template is saved as the row is shown, with its texts and files, and
 * opens when the save is through. The row stays on the canvas until then. Taken
 * off here, until 2027-01, it left what was changed under it an ordinary change,
 * which went into the template every row is made from while the server and the
 * save took their time, and for good when that save failed.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { askConfirm } from "@/lib/editor/web-confirm";
import { canvasRatioId, pickForkId } from "@/lib/bulk-generate/row-templates";
import { useMergeDataStore } from "../stores/merge-data-store";
import { useProjectStore } from "../stores/project-store";

export { canvasRatioId, pickForkId };

/** What the next save writes is still the project the row is shown on: a run has one of its own in the store until it ends, and another template may be opened. */
function assertStillOpen(projectId: string): void {
	const { generationInProgress, project } = useProjectStore.getState();
	if (generationInProgress) throw new Error(libraryTextText("rowPreview.duringRun"));
	if (project.id !== projectId) throw new Error(libraryTextText("rowPreview.anotherOpened"));
}

/** The id of the row's template, made now or there before. */
async function templateOfRow(rowId: string): Promise<string> {
	const merge = useMergeDataStore.getState();
	const pipelineId = merge.pipelineId?.trim() ?? "";
	if (!pipelineId || !rowId) {
		throw new Error("Load a Merge Data row on a pipeline before saving it as its own template.");
	}
	const openId = useProjectStore.getState().project.id;
	assertStillOpen(openId);
	const res = await fetch("/api/pipeline-row-fork", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ pipelineId, rowId }),
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		throw new Error(body.error ?? res.statusText);
	}
	const body = (await res.json()) as { templatesByRatio?: Record<string, string> };
	assertStillOpen(openId);
	const { width, height } = useProjectStore.getState().project.settings;
	const forkId = pickForkId(body.templatesByRatio, width, height);
	if (!forkId) throw new Error("Fork created but no template id was returned.");
	merge.patchRow(rowId, { templatesByRatio: body.templatesByRatio ?? { [canvasRatioId(width, height)]: forkId } });
	return forkId;
}

let underWay: { rowId: string; saved: Promise<void> } | null = null;

/**
 * Save the open project as the shown row's own template. Asked for again while
 * that is on its way (a double click, the other button for it) it is the same
 * save: a second one made a second template. Not for another row, which waits
 * until the page is on the first one's template.
 */
export async function saveAsRowsTemplate(): Promise<void> {
	const rowId = useMergeDataStore.getState().loadedRowId?.trim() ?? "";
	if (underWay && underWay.rowId !== rowId) throw new Error(libraryTextText("rowPreview.anotherRowSaving"));
	underWay ??= { rowId, saved: saveFor(rowId).finally(() => (underWay = null)) };
	return underWay.saved;
}

async function saveFor(rowId: string): Promise<void> {
	const host = window as unknown as {
		__mediaEditorHostSave?: (save: { targetTemplateId: string; forRow: string; attach: boolean }) => Promise<unknown>;
	};
	const targetTemplateId = await templateOfRow(rowId);
	await host.__mediaEditorHostSave?.({ targetTemplateId, forRow: rowId, attach: false });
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
