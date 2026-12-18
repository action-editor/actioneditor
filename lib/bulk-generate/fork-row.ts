/**
 * Fork / unfork a Merge Data row: clone each group master, apply that row's
 * values as fallbacks, keep {{KEY}} bindings.
 */

import { applyRowValuesToMerge } from "./merge-keys";
import { lineageFromRow, type TemplateLineage } from "./lineage";
import { type MergeRow } from "./merge-data";
import {
	composeMergeData,
	ensureGroupMergeImports,
	writeRowThroughImports,
} from "./merge-imports";
import { setRowTemplatesByRatio } from "./template-groups";
import {
	normalizeBulkGenerate,
	selectedGroup,
	type BulkGenerateConfig,
} from "./types";

export function existingRowForks(row: MergeRow | undefined, masters: Record<string, string>): Record<string, string> | null {
	const map = row?.templatesByRatio ?? {};
	const assigned = Object.entries(masters).filter(([, id]) => id?.trim());
	if (assigned.length === 0) return null;
	const complete: Record<string, string> = {};
	for (const [ratio, master] of assigned) {
		const fork = map[ratio]?.trim();
		if (!fork || fork === master) return null;
		complete[ratio] = fork;
	}
	return complete;
}

export function applyForkFallbacks(
	edit: Record<string, unknown>,
	values: Record<string, string>,
): Record<string, unknown> {
	const next = structuredClone(edit);
	applyRowValuesToMerge(next as never, values);
	return next;
}

export function writeRowForks(
	config: BulkGenerateConfig,
	groupId: string,
	rowId: string,
	templatesByRatio: Record<string, string> | undefined,
): BulkGenerateConfig {
	const n = normalizeBulkGenerate(config);
	const group = n.groups?.find((g) => g.id === groupId) ?? selectedGroup(n);
	const imports = writeRowThroughImports(
		ensureGroupMergeImports(group),
		rowId,
		(row) => setRowTemplatesByRatio(row, templatesByRatio),
	);
	const groups = (n.groups ?? []).map((g) =>
		g.id === group.id
			? { ...g, mergeImports: imports, mergeData: composeMergeData(imports) }
			: g,
	);
	return normalizeBulkGenerate({ ...n, groups });
}

export function buildForkLineage(opts: {
	parentTemplateId: string;
	parentName?: string;
	values: Record<string, string>;
	previous?: TemplateLineage | null;
	groupId?: string;
	fallbacks?: Record<string, string>;
}): TemplateLineage {
	return lineageFromRow(opts);
}
