"use client";

/**
 * rename-merge-field.ts — one pipeline-wide rename, driven from anywhere.
 *
 * A merge key is not stored in one place: it is a token and a marker on clips in
 * every ratio template, an `edit.merge` entry holding the fallback, a Merge Data
 * column, a cell key on every row, a per-row clip selection, and possibly an
 * entry in `defaultMergeFields`. Renaming half of those silently breaks the
 * template's link to its own spreadsheet, so this does all of them or reports
 * what it could not reach.
 *
 * The editor's inspector and the Generate tab's column header both call this, so
 * "rename everywhere" means the same thing from either side. Note the order: the
 * **open** project is rewritten from memory, never re-read from disk, because the
 * template on disk is one autosave behind whatever the user is looking at.
 */

import {
	MergeKeyRenameError,
	normalizeRename,
	renameMergeKeyInDefaults,
	renameMergeKeyInEdit,
	renameMergeKeyInMergeData,
} from "@/lib/bulk-generate/rename-merge-key";
import { isLocalPipelineId } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import { libraryTextText } from "@/lib/i18n/page-text";
import type { BulkGenerateConfig } from "@/lib/bulk-generate/types";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";
import { useMergeDataStore } from "../stores/merge-data-store";

export { MergeKeyRenameError };

export interface RenameMergeFieldOptions {
	from: string;
	to: string;
	/** Fold into an existing `to` column rather than refusing. */
	merge?: boolean;
	pipelineId?: string | null;
	/**
	 * Template currently open in this tab, if any. It is rewritten in memory and
	 * deliberately **not** PATCHed from disk.
	 */
	openTemplateId?: string | null;
}

export interface RenameMergeFieldResult {
	from: string;
	to: string;
	/** Clips rewritten in the open project. */
	openClips: number;
	/** Ratio templates saved with the new key. */
	templates: string[];
	/** Merge Data rows whose cells moved. */
	rows: number;
	/** Anything that could not be rewritten, in words a toast can show. */
	failures: string[];
}

interface EditResponse {
	edit?: Record<string, unknown>;
}

/** The template routes take no experience id. */
function templatesUrl(path = ""): string {
	return `/api/editor/shotstack-templates${path}`;
}

async function fetchPipelineSettings(
	pipelineId: string,
): Promise<Record<string, unknown> | null> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return null;
	const body = (await res.json().catch(() => null)) as {
		configs?: Array<{ id: string; generation_settings?: Record<string, unknown> }>;
	} | null;
	return (
		body?.configs?.find((c) => c.id === pipelineId)?.generation_settings ?? null
	);
}

/**
 * Rewrite one key to another across the whole pipeline.
 *
 * Throws `MergeKeyRenameError` when the rename is invalid, reserved, or would
 * collide — a refusal, not a partial write. Anything that fails *after* that
 * (an unreachable template) lands in `failures` so the caller can say which
 * surfaces are now out of step instead of pretending the whole thing worked.
 */
export async function renameMergeFieldEverywhere(
	options: RenameMergeFieldOptions,
): Promise<RenameMergeFieldResult> {
	const mergeStore = useMergeDataStore.getState();
	const metadataStore = useShotstackMetadataStore.getState();
	const projectStore = useProjectStore.getState();

	const pipelineId = options.pipelineId ?? mergeStore.pipelineId;

	const known = [
		...mergeStore.columns(),
		...(metadataStore.metadata.merge ?? []).map((m) =>
			normalizeMergeKey(m.find),
		),
	];
	const plan = normalizeRename(
		{ from: options.from, to: options.to, merge: options.merge },
		known,
	);

	const failures: string[] = [];

	// 1. The open project, from memory.
	const openClips = projectStore.renameClipMergeKeys(plan.from, plan.to);
	// The store already folds a collision by keeping whichever fallback has
	// content, which is what `merge` asks for.
	metadataStore.renameMergeEntry(plan.from, plan.to);

	// 2. The table, so the column and every cell follow immediately.
	const nextData = renameMergeKeyInMergeData(
		mergeStore.data,
		plan.from,
		plan.to,
		{ merge: plan.merge },
	);
	mergeStore.setData(nextData);

	// 3. Every other ratio template, plus the persisted settings.
	const templates: string[] = [];
	// Only an account pipeline's other ratio templates are rewritten.
	if (pipelineId && getEditorHost().libraries.account && !isLocalPipelineId(pipelineId)) {
		let settings: Record<string, unknown> | null = null;
		try {
			settings = await fetchPipelineSettings(pipelineId);
		} catch (err) {
			failures.push(
				`pipeline settings: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		const bulk = (settings?.bulkGenerate ?? {}) as BulkGenerateConfig;
		const { normalizeBulkGenerate, selectedGroup } = await import(
			"@/lib/bulk-generate/types"
		);
		const normalized = normalizeBulkGenerate(bulk);
		const group = selectedGroup(normalized);
		const byRatio = { ...group.templatesByRatio };
		for (const row of group.mergeData?.rows ?? []) {
			for (const [ratioId, templateId] of Object.entries(row.templatesByRatio ?? {})) {
				if (templateId) byRatio[`${ratioId}:${row.id}`] = templateId;
			}
		}

		for (const [ratioId, templateId] of Object.entries(byRatio)) {
			// The open one was already rewritten in memory; re-reading it from disk
			// would resurrect the pre-autosave copy.
			if (!templateId || templateId === options.openTemplateId) continue;
			try {
				const res = await fetch(templatesUrl(`/${templateId}`), {
					credentials: "include",
				});
				if (!res.ok) throw new Error(`load failed (${res.status})`);
				const body = (await res.json().catch(() => null)) as EditResponse | null;
				const edit = body?.edit;
				if (!edit) continue;

				const touched = renameMergeKeyInEdit(edit, plan.from, plan.to, {
					merge: plan.merge,
				});
				if (touched.touched === 0) continue;

				const patch = await fetch(templatesUrl(`/${templateId}`), {
					method: "PATCH",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ edit }),
				});
				if (!patch.ok) throw new Error(`save failed (${patch.status})`);
				templates.push(ratioId);
			} catch (err) {
				failures.push(
					`${ratioId}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		if (settings) {
			try {
				const nextSettings = {
					...settings,
					bulkGenerate: {
						...normalized,
						groups: (normalized.groups ?? []).map((g) =>
							g.id === group.id
								? {
										...g,
										mergeData: nextData,
										defaultMergeFields: renameMergeKeyInDefaults(
											g.defaultMergeFields,
											plan.from,
											plan.to,
										),
									}
								: g,
						),
					},
				};
				const res = await fetch("/api/pipeline-configs", {
					method: "PATCH",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ id: pipelineId, generationSettings: nextSettings }),
				});
				if (!res.ok) throw new Error(`settings save failed (${res.status})`);
			} catch (err) {
				failures.push(
					`merge data: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}
	}

	return {
		from: plan.from,
		to: plan.to,
		openClips,
		templates,
		rows: nextData.rows.length,
		failures,
	};
}

/** One sentence describing what a rename moved, for a toast, in the page's language. */
export function describeRename(result: RenameMergeFieldResult): string {
	const parts: string[] = [];
	if (result.openClips > 0) {
		parts.push(libraryTextText("rename.clips", { count: result.openClips }));
	}
	if (result.templates.length > 0) {
		parts.push(result.templates.join(", "));
	}
	if (result.rows > 0) {
		parts.push(libraryTextText("rename.rows", { count: result.rows }));
	}
	return parts.length > 0
		? libraryTextText("rename.updated", { list: parts.join(", ") })
		: libraryTextText("rename.nothing");
}
