/**
 * lib/mcp/pipeline-list-summary.ts — the compact row pipeline_list returns by
 * default. The full generation_settings ran to 387 KB for one account
 * (selectedFiles maps, every group's merge rows, agent work graphs), which is
 * more than a caller needs to pick a pipeline. A summary row carries what
 * picking needs; pipeline_get_settings returns the rest for one pipeline.
 */

import { type BulkGenerateConfig, normalizeBulkGenerate, selectedGroup } from "@/lib/bulk-generate/types";
import type { PipelineAgentPublish } from "@/lib/pipeline/agent/types";
import { normalizePipelinePosting } from "@/lib/pipeline/agent/settings";
import type { JsonSchemaNode } from "./types";

export const PIPELINE_LIST_DEFAULT = 25;
export const PIPELINE_LIST_MAX = 100;
/** `detail: "full"` rows average ~14 KB and reach 125 KB, so its pages are smaller. */
export const PIPELINE_LIST_FULL_DEFAULT = 5;
export const PIPELINE_LIST_FULL_MAX = 20;

/** The pipeline_configs columns a listing reads before it pages (no settings). */
export const PIPELINE_LIST_COLUMNS = "id, name, sort_order, created_at, updated_at";

export type PipelineListRow = {
	id: string;
	name: string;
	sort_order?: number | null;
	created_at?: string | null;
	updated_at?: string | null;
	shared: boolean;
	role: string;
};

export type PipelineSummary = {
	id: string;
	name: string;
	updated_at: string | null;
	created_at: string | null;
	shared: boolean;
	role: string;
	/** Video template groups (folders not counted). */
	groups: number;
	/** Distinct templates assigned across every group. */
	templates: number;
	/** The group generate_run renders, and the ratios it has a template for. */
	selectedGroup: { id: string; name: string; ratios: string[] } | null;
	/** Selected sources (files, links). */
	sources: number;
	/** After videos: review (Leave in review), post_now, next_slot or scheduled_for. */
	afterVideos: PipelineAgentPublish;
	/** Auto generation runs on its schedule. */
	autoGenerate: boolean;
};

export const PIPELINE_SUMMARY_SCHEMA: JsonSchemaNode = {
	type: "object",
	properties: {
		id: { type: "string" },
		name: { type: "string" },
		updated_at: { type: ["string", "null"] },
		created_at: { type: ["string", "null"] },
		shared: { type: "boolean" },
		role: { type: "string" },
		groups: { type: "number" },
		templates: { type: "number" },
		selectedGroup: {
			type: ["object", "null"],
			properties: {
				id: { type: "string" },
				name: { type: "string" },
				ratios: { type: "array", items: { type: "string" } },
			},
		},
		sources: { type: "number" },
		afterVideos: { type: "string" },
		autoGenerate: { type: "boolean" },
		/** Present only with detail: "full". */
		generation_settings: { type: "object", additionalProperties: true },
	},
	required: ["id", "name"],
	additionalProperties: true,
};

const asRecord = (v: unknown): Record<string, unknown> =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function countSelected(raw: unknown): number {
	if (Array.isArray(raw)) return raw.length;
	return Object.keys(asRecord(raw)).length;
}

/** The compact row for one pipeline, from its listing columns and generation_settings. */
export function summarizePipeline(row: PipelineListRow, generationSettings: unknown): PipelineSummary {
	const gen = asRecord(generationSettings);
	const rawBulk = gen.bulkGenerate as BulkGenerateConfig | undefined;
	const bulk = normalizeBulkGenerate(rawBulk);
	const videoGroups = (bulk.groups ?? []).filter((g) => g.kind !== "folder");
	const templateIds = new Set(
		videoGroups.flatMap((g) =>
			Object.values(g.templatesByRatio ?? {})
				.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
				.map((id) => id.trim()),
		),
	);
	const hasGroups = videoGroups.length > 0;
	const sel = hasGroups ? selectedGroup(bulk) : null;
	const agent = asRecord(gen.agent);
	return {
		id: row.id,
		name: row.name,
		updated_at: row.updated_at ?? null,
		created_at: row.created_at ?? null,
		shared: row.shared,
		role: row.role,
		groups: videoGroups.length,
		templates: templateIds.size,
		selectedGroup: sel
			? {
					id: sel.id,
					name: sel.name,
					ratios: Object.entries(sel.templatesByRatio ?? {})
						.filter(([, id]) => typeof id === "string" && id.trim().length > 0)
						.map(([ratio]) => ratio),
				}
			: null,
		sources: countSelected(gen.selectedFiles),
		afterVideos: normalizePipelinePosting(agent.posting, agent).publish,
		autoGenerate: agent.enabled === true,
	};
}

/** Case-insensitive name filter; an empty query keeps every row. */
export function filterPipelinesByName<T extends { name: string }>(rows: T[], query: string | undefined): T[] {
	const q = query?.trim().toLowerCase();
	if (!q) return rows;
	return rows.filter((r) => (r.name ?? "").toLowerCase().includes(q));
}
