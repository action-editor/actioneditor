/**
 * History prefix actions for forks: open parent, unfork, undo/redo a merge apply.
 * These never write into EDIT_HISTORY.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";
import {
	findAppliedCell,
	getOpenTemplateLineage,
	persistableOpenLineage,
	setOpenTemplateLineage,
} from "./open-template-lineage";

export function openParentTemplate(): { ok: boolean; error?: string } {
	const parentId = getOpenTemplateLineage().parentTemplateId;
	if (!parentId) return { ok: false, error: "This template has no parent to open." };
	if (typeof window === "undefined") return { ok: false, error: "No browser window." };
	const next = window.location.pathname.replace(/[^/]+\/?$/, parentId);
	window.location.assign(next);
	return { ok: true };
}

export async function confirmUnforkRow(): Promise<{ ok: boolean; error?: string }> {
	const { pipelineId, mergeRowId, templateGroupId, parentTemplateId } =
		getOpenTemplateLineage();
	if (!pipelineId || !mergeRowId) {
		return { ok: false, error: "This template is not linked to a Merge Data row." };
	}
	if (
		typeof window !== "undefined" &&
		!(await askConfirm(libraryTextText("fork.confirmUnfork")))
	) {
		return { ok: false, error: "Cancelled" };
	}
	const res = await fetch("/api/pipeline-row-fork", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			pipelineId,
			groupId: templateGroupId ?? undefined,
			rowId: mergeRowId,
			unfork: true,
		}),
	});
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string };
		return { ok: false, error: body.error ?? res.statusText };
	}
	if (parentTemplateId) openParentTemplate();
	return { ok: true };
}

export function undoLineageMergeApply(key: string): { ok: boolean; error?: string } {
	const open = getOpenTemplateLineage();
	const cell = findAppliedCell(key);
	if (!cell) return { ok: false, error: `No applied ${key} on this fork.` };
	if (open.undoneKeys.includes(key)) return { ok: true };
	useShotstackMetadataStore.getState().updateMergeValue(key, cell.from ?? "");
	setOpenTemplateLineage({
		...open,
		undoneKeys: [...open.undoneKeys, key],
	});
	return { ok: true };
}

export function redoLineageMergeApply(key: string): { ok: boolean; error?: string } {
	const open = getOpenTemplateLineage();
	const cell = findAppliedCell(key);
	if (!cell) return { ok: false, error: `No applied ${key} on this fork.` };
	if (!open.undoneKeys.includes(key)) return { ok: true };
	useShotstackMetadataStore.getState().updateMergeValue(key, cell.value);
	setOpenTemplateLineage({
		...open,
		undoneKeys: open.undoneKeys.filter((k) => k !== key),
	});
	return { ok: true };
}

export function lineageForSave() {
	return persistableOpenLineage();
}
