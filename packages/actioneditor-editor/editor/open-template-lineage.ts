import type { TemplateKind, TemplateLineage, TemplateLineageApplied } from "@/lib/bulk-generate/lineage";

let open: {
	templateId: string | null;
	kind: TemplateKind;
	lineage: TemplateLineage | null;
	parentTemplateId: string | null;
	pipelineId: string | null;
	mergeRowId: string | null;
	templateGroupId: string | null;
	/** Keys whose merge-apply step has been undone this session. */
	undoneKeys: string[];
} = {
	templateId: null,
	kind: "master",
	lineage: null,
	parentTemplateId: null,
	pipelineId: null,
	mergeRowId: null,
	templateGroupId: null,
	undoneKeys: [],
};

export function setOpenTemplateLineage(next: {
	templateId?: string | null;
	kind?: string | null;
	lineage?: TemplateLineage | null;
	parentTemplateId?: string | null;
	pipelineId?: string | null;
	mergeRowId?: string | null;
	templateGroupId?: string | null;
	undoneKeys?: string[];
}): void {
	const kind =
		next.kind === "fork" || next.kind === "instance" ? next.kind : "master";
	open = {
		templateId: next.templateId ?? null,
		kind,
		lineage: next.lineage ?? null,
		parentTemplateId: next.parentTemplateId ?? null,
		pipelineId: next.pipelineId ?? null,
		mergeRowId: next.mergeRowId ?? null,
		templateGroupId: next.templateGroupId ?? null,
		undoneKeys: next.undoneKeys ?? [],
	};
}

export function getOpenTemplateLineage() {
	return open;
}

export function isOpenTemplateFork(): boolean {
	return open.kind === "fork" || open.kind === "instance";
}

/** Whether the open template is this table row's own. Another row on it is a preview, as on any template. */
export function isRowsOwnTemplate(templateId: string, rowId: string | null | undefined): boolean {
	return isOpenTemplateFork() && open.templateId === templateId && (!open.mergeRowId || !rowId || open.mergeRowId === rowId);
}

export function persistableOpenLineage(): TemplateLineage | null {
	const lineage = open.lineage;
	if (!lineage) return null;
	if (open.undoneKeys.length === 0) return lineage;
	const skip = new Set(open.undoneKeys);
	return {
		...lineage,
		applied: (lineage.applied ?? []).filter((c) => !skip.has(c.key)),
	};
}

export function findAppliedCell(key: string): TemplateLineageApplied | undefined {
	return open.lineage?.applied?.find((c) => c.key === key);
}
