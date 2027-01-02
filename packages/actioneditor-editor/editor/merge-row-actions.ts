"use client";

/**
 * Load a Merge Data row onto the open canvas, and add a row to the group's table.
 *
 * The preview row control and `editor_preview_merge_row` both go through here so
 * an agent and the tab dropdown swap in the same values.
 */

import {
	mergeRowRenderValues,
	resolveMergeAiSpec,
} from "@/lib/bulk-generate/merge-ai-spec";
import {
	type MergeData,
	type MergeRow,
	mergeRowValues,
} from "@/lib/bulk-generate/merge-data";
import {
	patchGroup,
	templateIdsInGroup,
} from "@/lib/bulk-generate/template-groups";
import {
	type BulkGenerateConfig,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import { getEditorHost } from "@/packages/editor-host";
import { mcpRowChangedMessage } from "@/lib/template/sync";
import { autoSaveManager } from "../services/auto-save";
import { useMergeDataStore } from "../stores/merge-data-store";
import { loadRowIntoEditor, type PutIntoRowsClip, putIntoRowsClips, rowInTemplatesPlace, shownRowId } from "./generate/row-preview";

export interface MergeRowSummary {
	rowId: string;
	index: number;
	label: string;
	ignored: boolean;
	values: Record<string, string>;
}

function labelOf(values: Record<string, string>, index: number): string {
	return values.TITLE || values.FIRST_NAME || `Row ${index + 1}`;
}

export function summarizeMergeRows(rows: MergeRow[]): MergeRowSummary[] {
	return rows.map((row, index) => {
		const values = mergeRowValues(row);
		return {
			rowId: row.id,
			index: index + 1,
			label: labelOf(values, index),
			ignored: row.ignored === true,
			values,
		};
	});
}

/** The row on the canvas, as an AI app is told of it. */
export interface ShownMergeRow {
	rowId: string;
	index?: number;
	label?: string;
}

/** Null when the template is shown as it is. */
export function shownMergeRow(): ShownMergeRow | null {
	const rowId = shownRowId();
	if (!rowId) return null;
	const row = summarizeMergeRows(useMergeDataStore.getState().data.rows).find((r) => r.rowId === rowId);
	return row ? { rowId, index: row.index, label: row.label } : { rowId };
}

async function fetchBulk(pipelineId: string): Promise<BulkGenerateConfig | null> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return null;
	const data = (await res.json()) as {
		configs?: Array<{
			id?: string;
			generation_settings?: { bulkGenerate?: BulkGenerateConfig };
		}>;
	};
	const cfg = (data.configs ?? []).find((c) => c.id === pipelineId);
	if (!cfg) return null;
	return normalizeBulkGenerate(cfg.generation_settings?.bulkGenerate);
}

/** Fill the merge store from the pipeline when the Generate table is not open. */
export async function ensureMergeRowsLoaded(opts: {
	pipelineId: string;
	groupId: string;
}): Promise<void> {
	if (useMergeDataStore.getState().data.rows.length > 0) return;
	const bulk = await fetchBulk(opts.pipelineId);
	const group = bulk?.groups?.find((g) => g.id === opts.groupId);
	if (group?.mergeData) {
		useMergeDataStore.getState().setData(group.mergeData);
	}
}

export async function previewMergeRow(row: MergeRow | null): Promise<void> {
	const values = row ? mergeRowRenderValues(row) : null;
	const spec = row ? resolveMergeAiSpec(row) : null;
	const shown = await loadRowIntoEditor(values, {
		rowId: row?.id,
		hops: row?.aiContent?.hops,
		targetKey: spec && spec.kind !== "invalid" ? spec.targetKey : undefined,
		storylineId: row?.aiContent?.storylineId,
		generationId: row?.aiContent?.generationId,
		storylineSpec: spec?.kind === "storyline" ? spec : undefined,
	});
	if (shown) useMergeDataStore.getState().loadRow(row?.id ?? null);
}

export async function persistMergeRows(opts: {
	pipelineId: string;
	groupId: string;
	data: MergeData;
}): Promise<void> {
	const bulk = await fetchBulk(opts.pipelineId);
	if (!bulk)
		throw new Error("Could not read the pipeline to save this merge row");
	const next = patchGroup(bulk, opts.groupId, { mergeData: opts.data });
	const res = await fetch("/api/pipeline-configs", {
		method: "PATCH",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			id: opts.pipelineId,
			generationSettings: { bulkGenerate: next },
		}),
	});
	if (!res.ok) {
		throw new Error(`Could not save the merge row (${res.status})`);
	}
}

export async function runEditorPreviewMergeRow(args: {
	pipelineId?: string | null;
	groupId?: string | null;
	templateId?: string | null;
	rowId?: string | null;
	index?: number | null;
	add?: boolean;
	values?: Record<string, string> | null;
	/** Take the row off that is shown. */
	off?: boolean;
	/** What was changed while it was shown is meant for every row. */
	forEveryRow?: boolean;
}): Promise<{
	ok: true;
	/** The row on the canvas now. */
	shownRow: ShownMergeRow | null;
	/** What went with the row that was taken off, though somebody else than the table had put it there. */
	wentWithRow?: PutIntoRowsClip[];
	rows?: MergeRowSummary[];
	rowId?: string;
	index?: number;
	label?: string;
	values?: Record<string, string>;
	added?: boolean;
}> {
	if (args.off === true) {
		// What somebody changes while a row is shown may suit that row alone, and is every row's without it.
		if (args.forEveryRow !== true && rowInTemplatesPlace() && autoSaveManager.changedUnderRow()) {
			throw new Error(mcpRowChangedMessage(getEditorHost().storage.account));
		}
		const wentWithRow = putIntoRowsClips();
		await previewMergeRow(null);
		return { ok: true, shownRow: shownMergeRow(), ...(wentWithRow.length > 0 ? { wentWithRow } : {}) };
	}
	// A merge row is saved on a pipeline in an account (/api/pipeline-configs).
	// A guest has none: an add is refused before a row is made, and nothing
	// here reads a pipeline, so a guest lists and previews only this tab's rows.
	if (!getEditorHost().storage.account && args.add === true) {
		throw new Error(
			"Adding a merge row needs a free account: a merge row is saved on a pipeline in the account. Listing and previewing the rows this tab holds still works; the person can sign up from the account button.",
		);
	}
	const pipelineId = !getEditorHost().libraries.account ? null : args.pipelineId?.trim() || null;
	const templateId = args.templateId?.trim() || null;
	let groupId = args.groupId?.trim() || null;
	if (!groupId && pipelineId && templateId) {
		groupId = await groupIdForTemplate({ pipelineId, templateId });
	}
	if (pipelineId && groupId) {
		await ensureMergeRowsLoaded({ pipelineId, groupId });
	}
	const store = useMergeDataStore.getState();
	if (args.add === true) {
		if (!pipelineId || !groupId) {
			throw new Error(
				"Pass pipelineId (and groupId, or have this template on a group) to add a merge row.",
			);
		}
		const row = store.addRow();
		for (const [key, value] of Object.entries(args.values ?? {})) {
			if (typeof value === "string" && value.trim()) {
				useMergeDataStore.getState().setCell(row.id, key, value);
			}
		}
		await persistMergeRows({
			pipelineId,
			groupId,
			data: useMergeDataStore.getState().data,
		});
		const saved = useMergeDataStore.getState().getRow(row.id);
		await previewMergeRow(saved);
		const summary = summarizeMergeRows(
			useMergeDataStore.getState().data.rows,
		).find((r) => r.rowId === row.id);
		return {
			ok: true,
			shownRow: shownMergeRow(),
			added: true,
			rowId: row.id,
			index: summary?.index,
			label: summary?.label,
			values: summary?.values,
		};
	}
	const rows = useMergeDataStore.getState().data.rows;
	const summaries = summarizeMergeRows(rows);
	const rowId = args.rowId?.trim() || null;
	const index =
		typeof args.index === "number" && Number.isFinite(args.index)
			? args.index
			: null;
	if (!rowId && index == null) {
		return { ok: true, shownRow: shownMergeRow(), rows: summaries };
	}
	const row =
		(rowId ? rows.find((r) => r.id === rowId) : null) ??
		(index != null ? rows[index - 1] : null) ??
		null;
	if (!row) {
		throw new Error(
			`No merge row ${rowId ?? `at index ${index}`}. Open rows: ${
				summaries.map((r) => `${r.index} ${r.label} (${r.rowId})`).join("; ") ||
				"none"
			}.`,
		);
	}
	await previewMergeRow(row);
	const summary = summaries.find((r) => r.rowId === row.id);
	return {
		ok: true,
		shownRow: shownMergeRow(),
		rowId: row.id,
		index: summary?.index,
		label: summary?.label,
		values: summary?.values,
	};
}

/** Group on this pipeline that owns the open template, if any. */
export async function groupIdForTemplate(opts: {
	pipelineId: string;
	templateId: string;
}): Promise<string | null> {
	const bulk = await fetchBulk(opts.pipelineId);
	const group = bulk?.groups?.find((g) =>
		templateIdsInGroup(g).includes(opts.templateId),
	);
	return group?.id ?? null;
}
