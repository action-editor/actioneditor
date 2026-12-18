/**
 * Server fork/unfork: clone group masters, stamp kind=fork, write the row map.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { cloneTemplateForUser } from "@/lib/editor/template-routes";
import { mergeRowValues } from "./merge-data";
import {
	applyForkFallbacks,
	buildForkLineage,
	existingRowForks,
	writeRowForks,
} from "./fork-row";
import { findGroup, normalizeBulkGenerate } from "./template-groups";
import type { BulkGenerateConfig } from "./types";
import { mergeFallbacks, type TemplateLineage } from "./lineage";

export async function forkPipelineRowInDb(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string;
	groupId?: string | null;
	rowId: string;
}): Promise<{
	rowId: string;
	templatesByRatio: Record<string, string>;
	lineage: TemplateLineage | null;
	bulkGenerate: BulkGenerateConfig;
}> {
	const { data: existing, error } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.single();
	if (error || !existing) throw new Error(error?.message ?? "Pipeline not found");

	const gen = (existing.generation_settings as Record<string, unknown>) ?? {};
	const bulk = normalizeBulkGenerate(gen.bulkGenerate as BulkGenerateConfig | undefined);
	const group = findGroup(bulk, opts.groupId);
	if (group.kind === "folder") {
		throw new Error(
			"That id is a folder. Assign templates and merge rows on a video group.",
		);
	}
	const row = group.mergeData?.rows.find((r) => r.id === opts.rowId);
	if (!row) throw new Error(`Row ${opts.rowId} was not found in group ${group.id}`);

	const reused = existingRowForks(row, group.templatesByRatio);
	if (reused) {
		return {
			rowId: opts.rowId,
			templatesByRatio: reused,
			lineage: null,
			bulkGenerate: bulk,
		};
	}

	const nextMap: Record<string, string> = { ...(row.templatesByRatio ?? {}) };
	let lastLineage: TemplateLineage | null = null;
	const values = mergeRowValues(row);

	for (const [ratioId, masterId] of Object.entries(group.templatesByRatio)) {
		if (!masterId?.trim()) continue;
		if (nextMap[ratioId]?.trim() && nextMap[ratioId] !== masterId) continue;

		const { data: src } = await opts.supabase
			.from("shotstack_templates")
			.select("id, name, edit, lineage")
			.eq("id", masterId)
			.maybeSingle();
		if (!src) throw new Error(`Template ${masterId} was not found`);

		const srcEdit = (src.edit as { merge?: Array<{ find?: string; replace?: string }> } | null) ?? null;
		const lineage = buildForkLineage({
			parentTemplateId: masterId,
			parentName: typeof src.name === "string" ? src.name : undefined,
			values,
			previous: (src.lineage as TemplateLineage | null) ?? null,
			groupId: group.id,
			fallbacks: mergeFallbacks(srcEdit?.merge),
		});
		const cloned = await cloneTemplateForUser(opts.userId, masterId, {
			name: `${src.name ?? "Template"} — row`,
			kind: "fork",
			parentTemplateId: masterId,
			pipelineId: opts.pipelineId,
			mergeRowId: opts.rowId,
			templateGroupId: group.id,
			lineage: lineage as Record<string, unknown>,
		});
		if (!cloned.ok) throw new Error(cloned.error);
		const edit = applyForkFallbacks(
			((cloned.data as { edit?: Record<string, unknown> }).edit ??
				(src.edit as Record<string, unknown>) ??
				{}) as Record<string, unknown>,
			values,
		);
		await opts.supabase
			.from("shotstack_templates")
			.update({ edit, lineage, kind: "fork" })
			.eq("id", cloned.data.id);
		nextMap[ratioId] = cloned.data.id as string;
		lastLineage = lineage;
	}

	const nextBulk = writeRowForks(bulk, group.id, opts.rowId, nextMap);
	const { error: saveErr } = await opts.supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, bulkGenerate: nextBulk },
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
	if (saveErr) throw new Error(saveErr.message);

	return {
		rowId: opts.rowId,
		templatesByRatio: nextMap,
		lineage: lastLineage,
		bulkGenerate: nextBulk,
	};
}

export async function unforkPipelineRowInDb(opts: {
	supabase: SupabaseClient;
	pipelineId: string;
	groupId?: string | null;
	rowId: string;
}): Promise<{ rowId: string; bulkGenerate: BulkGenerateConfig }> {
	const { data: existing, error } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.single();
	if (error || !existing) throw new Error(error?.message ?? "Pipeline not found");
	const gen = (existing.generation_settings as Record<string, unknown>) ?? {};
	const bulk = normalizeBulkGenerate(gen.bulkGenerate as BulkGenerateConfig | undefined);
	const group = findGroup(bulk, opts.groupId);
	if (group.kind === "folder") {
		throw new Error(
			"That id is a folder. Assign templates and merge rows on a video group.",
		);
	}
	const nextBulk = writeRowForks(bulk, group.id, opts.rowId, undefined);
	const { error: saveErr } = await opts.supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, bulkGenerate: nextBulk },
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
	if (saveErr) throw new Error(saveErr.message);
	return { rowId: opts.rowId, bulkGenerate: nextBulk };
}
