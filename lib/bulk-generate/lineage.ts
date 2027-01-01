/**
 * Pinned History prefix for forks and generate instances.
 * Never stored in EDIT_HISTORY (that stack truncates).
 */

export type TemplateKind = "master" | "fork" | "instance";

export interface TemplateLineageApplied {
	key: string;
	value: string;
	/** Master fallback before this cell was applied. Undo restores it. */
	from?: string;
}

export interface TemplateLineage {
	parentTemplateId?: string;
	parentName?: string;
	applied?: TemplateLineageApplied[];
	/** Previous hop when this template is a fork of a fork. */
	previous?: TemplateLineage;
	groupId?: string;
}

/** Where a template comes from: a table row's own ("fork") names the row, the pipeline and the template it is made from. */
export interface TemplateOrigin {
	kind: TemplateKind;
	lineage: TemplateLineage | null;
	parentTemplateId: string | null;
	pipelineId: string | null;
	mergeRowId: string | null;
	templateGroupId: string | null;
}

/** As the template's row in the database says it. */
export function originOf(row: Record<string, unknown>): TemplateOrigin {
	const id = (value: unknown) => (typeof value === "string" ? value : null);
	return {
		kind: row.kind === "fork" || row.kind === "instance" ? row.kind : "master",
		lineage: row.lineage && typeof row.lineage === "object" ? (row.lineage as TemplateLineage) : null,
		parentTemplateId: id(row.parent_template_id),
		pipelineId: id(row.pipeline_id),
		mergeRowId: id(row.merge_row_id),
		templateGroupId: id(row.template_group_id),
	};
}

export function mergeFallbacks(
	merge: Array<{ find?: string; replace?: string }> | undefined,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of merge ?? []) {
		const key = String(entry.find ?? "").trim();
		if (!key) continue;
		out[key] = String(entry.replace ?? "");
	}
	return out;
}

export function lineageFromRow(opts: {
	parentTemplateId: string;
	parentName?: string;
	values: Record<string, string>;
	previous?: TemplateLineage | null;
	groupId?: string;
	fallbacks?: Record<string, string>;
}): TemplateLineage {
	const applied: TemplateLineageApplied[] = [];
	for (const [key, raw] of Object.entries(opts.values)) {
		const value = String(raw ?? "").trim();
		if (!value) continue;
		const from = opts.fallbacks?.[key];
		applied.push(from !== undefined ? { key, value, from } : { key, value });
	}
	return {
		parentTemplateId: opts.parentTemplateId,
		parentName: opts.parentName,
		applied,
		groupId: opts.groupId,
		...(opts.previous ? { previous: opts.previous } : {}),
	};
}

export function flattenLineageHops(lineage: TemplateLineage | null | undefined): TemplateLineage[] {
	const hops: TemplateLineage[] = [];
	let cur: TemplateLineage | undefined = lineage ?? undefined;
	while (cur) {
		hops.unshift(cur);
		cur = cur.previous;
	}
	return hops;
}

/** Pinned History rows (oldest first). Timestamps stay below real edits. */
export function lineageHistoryPrefix(lineage: TemplateLineage | null | undefined): Array<{
	timestamp: number;
	description: string;
	kind: "fork-origin" | "merge-apply";
	source: "lineage";
	parentTemplateId?: string;
	key?: string;
	value?: string;
	from?: string;
}> {
	const hops = flattenLineageHops(lineage);
	const rows: Array<{
		timestamp: number;
		description: string;
		kind: "fork-origin" | "merge-apply";
		source: "lineage";
		parentTemplateId?: string;
		key?: string;
		value?: string;
		from?: string;
	}> = [];
	let ts = 1;
	for (const hop of hops) {
		const name = hop.parentName?.trim() || hop.parentTemplateId || "template";
		rows.push({
			timestamp: ts++,
			description: `From ${name}`,
			kind: "fork-origin",
			source: "lineage",
			parentTemplateId: hop.parentTemplateId,
		});
		for (const cell of hop.applied ?? []) {
			rows.push({
				timestamp: ts++,
				description: `Apply ${cell.key} = ${cell.value}`,
				kind: "merge-apply",
				source: "lineage",
				key: cell.key,
				value: cell.value,
				from: cell.from,
			});
		}
	}
	return rows;
}

/** Remove one applied cell from this fork hop. Stays on the fork. */
export function undoMergeApply(
	lineage: TemplateLineage,
	key: string,
): { lineage: TemplateLineage; cell: TemplateLineageApplied | null } {
	const idx = (lineage.applied ?? []).findIndex((c) => c.key === key);
	if (idx < 0) return { lineage, cell: null };
	const cell = lineage.applied![idx]!;
	return {
		lineage: { ...lineage, applied: lineage.applied!.filter((_, i) => i !== idx) },
		cell,
	};
}

export function redoMergeApply(
	lineage: TemplateLineage,
	cell: TemplateLineageApplied,
): TemplateLineage {
	const applied = [...(lineage.applied ?? []).filter((c) => c.key !== cell.key), cell];
	return { ...lineage, applied };
}
