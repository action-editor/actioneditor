/**
 * Copy-on-write for a video group's size slot: clone the shared wrap so
 * edits stay on this clip group and do not mutate the default wrap.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { cloneTemplateForUser } from "@/lib/editor/template-routes";
import type { TemplateLineage } from "./lineage";
import { findGroup, shouldForkGroupSlot } from "./template-groups";
import { type BulkGenerateConfig, normalizeBulkGenerate } from "./types";

export async function forkGroupSlotInDb(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string;
	groupId: string;
	ratioId?: string | null;
	templateId?: string | null;
}): Promise<{
	templateId: string;
	ratioId: string;
	forked: boolean;
	templatesByRatio: Record<string, string>;
	bulkGenerate: BulkGenerateConfig;
}> {
	const { data: existing, error } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.single();
	if (error || !existing)
		throw new Error(error?.message ?? "Pipeline not found");

	const gen = (existing.generation_settings as Record<string, unknown>) ?? {};
	const bulk = normalizeBulkGenerate(
		gen.bulkGenerate as BulkGenerateConfig | undefined,
	);
	const group = findGroup(bulk, opts.groupId);
	if (group.kind === "folder") {
		throw new Error("That id is a folder. Open a wrap on a video group.");
	}

	let ratioId = opts.ratioId?.trim() ?? "";
	if (!ratioId && opts.templateId?.trim()) {
		const want = opts.templateId.trim();
		for (const [ratio, raw] of Object.entries(group.templatesByRatio ?? {})) {
			if (raw?.trim() === want) {
				ratioId = ratio;
				break;
			}
		}
	}
	if (!ratioId) {
		throw new Error(
			"ratioId or a templateId assigned on that group is required",
		);
	}

	const currentId = group.templatesByRatio?.[ratioId]?.trim() ?? "";
	if (!currentId) {
		throw new Error(`Group ${group.id} has no template on ${ratioId}`);
	}
	if (!shouldForkGroupSlot(bulk, group.id, ratioId)) {
		return {
			templateId: currentId,
			ratioId,
			forked: false,
			templatesByRatio: group.templatesByRatio ?? {},
			bulkGenerate: bulk,
		};
	}

	const { data: src } = await opts.supabase
		.from("shotstack_templates")
		.select("id, name, edit, lineage")
		.eq("id", currentId)
		.maybeSingle();
	if (!src) throw new Error(`Template ${currentId} was not found`);

	const parentName = typeof src.name === "string" ? src.name : "Template";
	const lineage: TemplateLineage = {
		parentTemplateId: currentId,
		parentName,
		groupId: group.id,
		previous: (src.lineage as TemplateLineage | null) ?? undefined,
	};
	const cloned = await cloneTemplateForUser(opts.userId, currentId, {
		name: `${parentName} — ${group.name}`,
		kind: "fork",
		parentTemplateId: currentId,
		pipelineId: opts.pipelineId,
		templateGroupId: group.id,
		lineage: lineage as Record<string, unknown>,
	});
	if (!cloned.ok) throw new Error(cloned.error);

	const nextMap = {
		...(group.templatesByRatio ?? {}),
		[ratioId]: cloned.data.id as string,
	};
	const nextBulk = normalizeBulkGenerate({
		...bulk,
		groups: (bulk.groups ?? []).map((g) =>
			g.id === group.id ? { ...g, templatesByRatio: nextMap } : g,
		),
	});
	const { error: saveErr } = await opts.supabase
		.from("pipeline_configs")
		.update({
			generation_settings: { ...gen, bulkGenerate: nextBulk },
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
	if (saveErr) throw new Error(saveErr.message);

	return {
		templateId: cloned.data.id as string,
		ratioId,
		forked: true,
		templatesByRatio: nextMap,
		bulkGenerate: nextBulk,
	};
}
