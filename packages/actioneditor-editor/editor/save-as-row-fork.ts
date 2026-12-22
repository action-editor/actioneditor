/**
 * Fork the previewed Merge Data row and leave the canvas ready to save onto
 * that fork (authored tokens restored; layout edits stay).
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { askConfirm } from "@/lib/editor/web-confirm";
import { canvasRatioId, pickForkId } from "@/lib/bulk-generate/row-templates";
import { restoreAuthoredContent } from "./generate/row-preview";
import { useMergeDataStore } from "../stores/merge-data-store";
import { useProjectStore } from "../stores/project-store";

export { canvasRatioId, pickForkId };

export async function prepareSaveOntoRowFork(): Promise<{
	forkId: string;
	templatesByRatio: Record<string, string>;
	pipelineId: string;
	rowId: string;
}> {
	const merge = useMergeDataStore.getState();
	const pipelineId = merge.pipelineId?.trim() ?? "";
	const rowId = merge.loadedRowId?.trim() ?? "";
	if (!pipelineId || !rowId) {
		throw new Error("Load a Merge Data row on a pipeline before saving it as its own template.");
	}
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
	const { width, height } = useProjectStore.getState().project.settings;
	const forkId = pickForkId(body.templatesByRatio, width, height);
	if (!forkId) throw new Error("Fork created but no template id was returned.");
	merge.patchRow(rowId, { templatesByRatio: body.templatesByRatio ?? { [canvasRatioId(width, height)]: forkId } });
	restoreAuthoredContent();
	merge.loadRow(null);
	return {
		forkId,
		templatesByRatio: body.templatesByRatio ?? { [canvasRatioId(width, height)]: forkId },
		pipelineId,
		rowId,
	};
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
