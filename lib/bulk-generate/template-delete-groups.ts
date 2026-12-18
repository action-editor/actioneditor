/**
 * After a template row is deleted: take it out of the pipelines that hold it and
 * delete any group that leaves empty (see removeTemplateFromGroups).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { absorbDeprecatedPreset } from "./absorb-preset";
import {
	removeTemplateFromGroups,
	templateIdsBesideDeleted,
} from "./template-groups";
import type { BulkGenerateConfig } from "./types";

/** A save from another tab can land between the read and the write. */
const WRITE_ATTEMPTS = 3;

const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RemovedTemplateGroup {
	pipelineId: string;
	groupId: string;
	name: string;
}

interface PipelineRow {
	id: string;
	user_id: string;
	updated_at: string;
	generation_settings: Record<string, unknown> | null;
}

const PIPELINE_SELECT = "id, user_id, updated_at, generation_settings";

function bulkOf(row: PipelineRow): BulkGenerateConfig | undefined {
	return row.generation_settings?.bulkGenerate as
		| BulkGenerateConfig
		| undefined;
}

/** Pipelines this user may change: their own and those shared with edit rights. */
async function editablePipelines(
	supabase: SupabaseClient,
	userId: string,
): Promise<PipelineRow[]> {
	const { data: shares, error: shareErr } = await supabase
		.from("pipeline_shares")
		.select("pipeline_id, role")
		.eq("user_id", userId);
	if (shareErr) throw new Error(shareErr.message);
	const sharedIds = (shares ?? [])
		.filter((row) => row.role === "owner" || row.role === "editor")
		.map((row) => row.pipeline_id as string)
		.filter(Boolean);
	const { data, error } = await supabase
		.from("pipeline_configs")
		.select(PIPELINE_SELECT)
		.or(
			sharedIds.length > 0
				? `user_id.eq.${userId},id.in.(${sharedIds.join(",")})`
				: `user_id.eq.${userId}`,
		);
	if (error) throw new Error(error.message);
	return (data ?? []) as PipelineRow[];
}

/** Groups with a live template filed under them, slot or no slot. */
async function occupiedGroupIds(
	supabase: SupabaseClient,
	pipelineId: string,
): Promise<string[]> {
	const { data, error } = await supabase
		.from("shotstack_templates")
		.select("template_group_id")
		.eq("pipeline_id", pipelineId)
		.not("template_group_id", "is", null);
	if (error) throw new Error(error.message);
	return (data ?? []).map((row) => row.template_group_id as string);
}

/**
 * Ids beside the deleted template that no longer exist, so an earlier failed
 * cleanup or a stale tab's save cannot hold the group open. A failed look counts
 * them all as live.
 */
async function deadTemplateIds(
	supabase: SupabaseClient,
	ids: string[],
): Promise<string[]> {
	const candidates = ids.filter((id) => UUID.test(id));
	if (candidates.length === 0) return [];
	const { data, error } = await supabase
		.from("shotstack_templates")
		.select("id")
		.in("id", candidates);
	if (error || !data) return [];
	const live = new Set(data.map((row) => row.id as string));
	return candidates.filter((id) => !live.has(id));
}

async function updatePipeline(
	supabase: SupabaseClient,
	first: PipelineRow,
	templateId: string,
	lineageGroupId: string | null,
): Promise<RemovedTemplateGroup[]> {
	let row: PipelineRow = first;
	for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
		const deadIds = await deadTemplateIds(
			supabase,
			templateIdsBesideDeleted(bulkOf(row), templateId, lineageGroupId),
		);
		let result = removeTemplateFromGroups(bulkOf(row), templateId, {
			lineageGroupId,
			deadTemplateIds: deadIds,
		});
		if (!result.changed) return [];
		if (result.removedGroups.length > 0) {
			// Only a group that looks empty needs the look at what is filed under it,
			// and a failed look must not read as empty, so it throws.
			result = removeTemplateFromGroups(bulkOf(row), templateId, {
				lineageGroupId,
				deadTemplateIds: deadIds,
				occupiedGroupIds: await occupiedGroupIds(supabase, row.id),
			});
			if (!result.changed) return [];
		}
		const { data: written, error } = await supabase
			.from("pipeline_configs")
			.update({
				generation_settings: absorbDeprecatedPreset({
					...(row.generation_settings ?? {}),
					bulkGenerate: result.config,
				}).gen,
				updated_at: new Date().toISOString(),
			})
			.eq("id", row.id)
			.eq("updated_at", row.updated_at)
			.select("id");
		if (error) throw new Error(error.message);
		if (written && written.length > 0) {
			return result.removedGroups.map((group) => ({
				pipelineId: row.id,
				groupId: group.id,
				name: group.name,
			}));
		}
		const { data: fresh, error: readErr } = await supabase
			.from("pipeline_configs")
			.select(PIPELINE_SELECT)
			.eq("id", row.id)
			.maybeSingle();
		if (readErr) throw new Error(readErr.message);
		if (!fresh) return [];
		row = fresh as PipelineRow;
	}
	throw new Error(`pipeline ${row.id} kept changing`);
}

/**
 * The delete has already happened, so a failure here is logged and does not fail
 * it: the worst left behind is the dangling slot that used to be left every time.
 */
export async function removeDeletedTemplateFromPipelines(
	supabase: SupabaseClient,
	userId: string,
	deleted: {
		id: string;
		pipeline_id?: string | null;
		template_group_id?: string | null;
	},
): Promise<RemovedTemplateGroup[]> {
	const removed: RemovedTemplateGroup[] = [];
	let pipelines: PipelineRow[];
	try {
		pipelines = await editablePipelines(supabase, userId);
	} catch (err) {
		console.error("[template delete] could not list pipelines", deleted.id, err);
		return removed;
	}
	for (const pipeline of pipelines) {
		try {
			const lineageGroupId =
				deleted.pipeline_id === pipeline.id
					? (deleted.template_group_id ?? null)
					: null;
			const probe = removeTemplateFromGroups(bulkOf(pipeline), deleted.id, {
				lineageGroupId,
			});
			if (
				!probe.changed &&
				templateIdsBesideDeleted(bulkOf(pipeline), deleted.id, lineageGroupId)
					.length === 0
			) {
				continue;
			}
			removed.push(
				...(await updatePipeline(supabase, pipeline, deleted.id, lineageGroupId)),
			);
		} catch (err) {
			console.error(
				"[template delete] could not update pipeline",
				pipeline.id,
				deleted.id,
				err,
			);
		}
	}
	return removed;
}
