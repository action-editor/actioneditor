/**
 * Find templates and template groups the support account already named
 * in the full editor, so a social plan can play those edits.
 */

import { ratioVariantsForGroup } from "@/lib/bulk-generate/template-groups";
import {
	normalizeBulkGenerate,
	visibleRenderTemplateIds,
} from "@/lib/bulk-generate/types";
import {
	clipTemplateIds,
	finishedVideosForClips,
	type SocialBoardData,
	type SocialClipRatio,
} from "@/lib/social/board";
import { getServiceSupabase } from "@/lib/supabase/service";

export interface SocialTemplateHit {
	id: string;
	name: string;
	ratio: string | null;
}

export interface SocialTemplateGroupHit {
	pipelineId: string;
	pipelineName: string;
	groupId: string;
	name: string;
	ratios: SocialClipRatio[];
}

const RATIO_TARGETS: { ratio: string; value: number }[] = [
	{ ratio: "9:16", value: 9 / 16 },
	{ ratio: "1:1", value: 1 },
	{ ratio: "4:5", value: 4 / 5 },
	{ ratio: "4:3", value: 4 / 3 },
	{ ratio: "16:9", value: 16 / 9 },
	{ ratio: "21:9", value: 21 / 9 },
];

export function ratioFromSize(
	width: number | null | undefined,
	height: number | null | undefined,
): string | null {
	if (!width || !height || width <= 0 || height <= 0) return null;
	const value = width / height;
	let best: string | null = null;
	let error = 0.08;
	for (const target of RATIO_TARGETS) {
		const delta = Math.abs(value - target.value);
		if (delta < error) {
			error = delta;
			best = target.ratio;
		}
	}
	return best;
}

function safeQuery(raw: string): string {
	return raw
		.replace(/[%_\\]/g, "")
		.trim()
		.slice(0, 80);
}

export async function findSocialTemplateGroup(opts: {
	userId: string;
	pipelineId: string;
	groupId: string;
}): Promise<SocialTemplateGroupHit | null> {
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("pipeline_configs")
		.select("id, name, generation_settings")
		.eq("user_id", opts.userId)
		.eq("id", opts.pipelineId)
		.maybeSingle();
	if (!data) return null;
	const settings = data.generation_settings as {
		bulkGenerate?: unknown;
	} | null;
	const bulk = normalizeBulkGenerate(
		settings?.bulkGenerate as Parameters<typeof normalizeBulkGenerate>[0],
	);
	const group = (bulk.groups ?? []).find(
		(item) => item.id === opts.groupId && item.kind !== "folder",
	);
	if (!group) return null;
	const ratios = ratioVariantsForGroup(group)
		.filter((item) => item.templateId)
		.map((item) => ({ ratio: item.ratio, templateId: item.templateId }));
	if (ratios.length === 0) return null;
	return {
		pipelineId: data.id as string,
		pipelineName: (data.name as string) || "Pipeline",
		groupId: group.id,
		name: group.name,
		ratios,
	};
}

export async function lookupSocialTemplates(opts: {
	userId: string;
	query: string;
}): Promise<{
	templates: SocialTemplateHit[];
	groups: SocialTemplateGroupHit[];
}> {
	const query = safeQuery(opts.query);
	if (query.length < 2) return { templates: [], groups: [] };
	const needle = query.toLowerCase();
	const supabase = getServiceSupabase();
	const [{ data: templates }, { data: pipelines }] = await Promise.all([
		supabase
			.from("shotstack_templates")
			.select("id, name, edit")
			.eq("user_id", opts.userId)
			.ilike("name", `%${query}%`)
			.order("updated_at", { ascending: false })
			.limit(12),
		supabase
			.from("pipeline_configs")
			.select("id, name, generation_settings")
			.eq("user_id", opts.userId)
			.order("updated_at", { ascending: false })
			.limit(40),
	]);
	const templateHits: SocialTemplateHit[] = (templates ?? []).map((row) => {
		const size = (
			row.edit as {
				output?: { size?: { width?: number; height?: number } };
			} | null
		)?.output?.size;
		return {
			id: row.id as string,
			name: (row.name as string) || "Template",
			ratio: ratioFromSize(size?.width, size?.height),
		};
	});
	const groups: SocialTemplateGroupHit[] = [];
	for (const pipeline of pipelines ?? []) {
		const settings = pipeline.generation_settings as {
			bulkGenerate?: unknown;
		} | null;
		const bulk = normalizeBulkGenerate(
			settings?.bulkGenerate as Parameters<typeof normalizeBulkGenerate>[0],
		);
		for (const group of bulk.groups ?? []) {
			if (group.kind === "folder") continue;
			if (!group.name.toLowerCase().includes(needle)) continue;
			const ratios = ratioVariantsForGroup(group)
				.filter((item) => item.templateId)
				.map((item) => ({
					ratio: item.ratio,
					templateId: item.templateId,
				}));
			if (ratios.length === 0) continue;
			groups.push({
				pipelineId: pipeline.id as string,
				pipelineName: (pipeline.name as string) || "Pipeline",
				groupId: group.id,
				name: group.name,
				ratios,
			});
			if (groups.length === 12) break;
		}
		if (groups.length === 12) break;
	}
	return { templates: templateHits, groups };
}

export interface SocialFinishedRender {
	templateId: string;
	ratio: string | null;
	url: string;
	title: string;
	createdAt: string;
}

/** Newest finished render for each template the support account already exported. */
export async function findFinishedRenders(opts: {
	userId: string;
	templateIds: string[];
}): Promise<SocialFinishedRender[]> {
	const ids = [
		...new Set(opts.templateIds.map((id) => id.trim()).filter(Boolean)),
	].slice(0, 12);
	if (ids.length === 0) return [];
	const supabase = getServiceSupabase();
	const { data, error } = await supabase
		.from("pipeline_queue")
		.select(
			"template_id, trimmed_video_url, clip_title, social_meta, created_at",
		)
		.eq("user_id", opts.userId)
		.in("template_id", ids)
		.not("trimmed_video_url", "is", null)
		.order("created_at", { ascending: false })
		.limit(40);
	if (error) throw new Error(error.message);
	const seen = new Set<string>();
	const videos: SocialFinishedRender[] = [];
	for (const row of data ?? []) {
		const templateId =
			typeof row.template_id === "string" ? row.template_id : "";
		const url =
			typeof row.trimmed_video_url === "string"
				? row.trimmed_video_url.trim()
				: "";
		if (!templateId || !url.startsWith("http")) continue;
		const meta =
			row.social_meta && typeof row.social_meta === "object"
				? (row.social_meta as { reframe_ratio?: unknown })
				: {};
		const ratio =
			typeof meta.reframe_ratio === "string" && meta.reframe_ratio.trim()
				? meta.reframe_ratio.trim()
				: null;
		const key = `${templateId}:${ratio ?? ""}`;
		if (seen.has(key)) continue;
		seen.add(key);
		videos.push({
			templateId,
			ratio,
			url,
			title:
				typeof row.clip_title === "string" && row.clip_title.trim()
					? row.clip_title.trim()
					: "Finished video",
			createdAt: typeof row.created_at === "string" ? row.created_at : "",
		});
		if (videos.length === 8) break;
	}
	return videos;
}

/**
 * Finished renders the plan may play. Each linked pipeline contributes only the
 * template ids a paying user enabled there. Everything else stays hidden.
 */
export async function visibleFinishedVideosForPlan(
	data: SocialBoardData,
): Promise<Record<string, SocialFinishedRender[]>> {
	const links = data.pipelineLinks ?? [];
	if (links.length === 0 || data.clips.length === 0) return {};
	const supabase = getServiceSupabase();
	const renders: SocialFinishedRender[] = [];
	const enabled: string[] = [];
	for (const link of links) {
		const { data: row, error } = await supabase
			.from("pipeline_configs")
			.select("user_id, generation_settings")
			.eq("id", link.pipelineId)
			.maybeSingle();
		if (error || !row) continue;
		const settings =
			row.generation_settings && typeof row.generation_settings === "object"
				? (row.generation_settings as { bulkGenerate?: unknown })
				: {};
		const ids = visibleRenderTemplateIds(
			normalizeBulkGenerate(
				(settings.bulkGenerate ?? {}) as Parameters<
					typeof normalizeBulkGenerate
				>[0],
			),
		).filter((id) =>
			data.clips.some((clip) => clipTemplateIds(clip).includes(id)),
		);
		if (ids.length === 0) continue;
		enabled.push(...ids);
		const ownerId =
			typeof row.user_id === "string" && row.user_id
				? row.user_id
				: link.userId;
		const found = await findFinishedRenders({
			userId: ownerId,
			templateIds: ids.slice(0, 12),
		});
		renders.push(...found);
	}
	const seen = new Set<string>();
	const unique = renders.filter((render) => {
		const key = `${render.templateId}:${render.ratio ?? ""}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
	return finishedVideosForClips(data.clips, enabled, unique);
}
