/**
 * Persist clip ideas as template groups on the server so Auto works with no tab.
 */

import { mayEditPipeline } from "@/lib/pipeline/access";
import {
	addIdeaTemplateGroups,
	type ClipIdeaForGroup,
	ideaGroupIdFor,
	isIdeaTemplateGroupId,
} from "@/lib/bulk-generate/idea-template-groups";
import { normalizeClipSpans } from "@/lib/bulk-generate/clip-spans";
import { mergeBulkGeneratePatch } from "@/lib/bulk-generate/template-groups";
import {
	type BulkGenerateConfig,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import type { SupabaseService } from "@/lib/mcp/types";
import { isBrandGuideEmpty } from "@/lib/pipeline/brand-guide";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { composeGroupIfEmpty } from "./compose-group";
import { resolveAgentCta } from "./cta";
import { enqueueGenerateRun } from "./enqueue-generate-run";
import { takeNewClipIdeas } from "./ideas-quota";
import {
	generateSlotsForReadyGroups,
	isReadyToGenerate,
} from "./ready-to-generate";
import { normalizePipelineAgent } from "./settings";

export function ideasFromClipJob(
	args: Record<string, unknown>,
	result: unknown,
): ClipIdeaForGroup[] {
	const fileId = String(args.fileId ?? "");
	if (!fileId) return [];
	const raw =
		result && typeof result === "object"
			? (result as { ideas?: unknown }).ideas
			: null;
	if (!Array.isArray(raw)) return [];
	return raw.map((idea) => {
		const r = (idea ?? {}) as Record<string, unknown>;
		return {
			fileId,
			provider: typeof args.provider === "string" ? args.provider : undefined,
			sourceName:
				typeof args.sourceVideoName === "string"
					? args.sourceVideoName
					: undefined,
			sourceUrl:
				typeof args.sourceVideoUrl === "string"
					? args.sourceVideoUrl
					: undefined,
			sourceId: typeof args.sourceId === "string" ? args.sourceId : undefined,
			startSec: Number(r.start_sec) || 0,
			endSec: Number(r.end_sec) || 0,
			title: typeof r.title === "string" ? r.title : undefined,
			text: typeof r.text === "string" ? r.text : undefined,
			isFullVideo: r.isFullVideo === true,
			...(normalizeClipSpans(r.spans) ? { spans: normalizeClipSpans(r.spans) } : {}),
		};
	});
}

export async function persistPipelineBulkGenerate(opts: {
	supabase: SupabaseService;
	pipelineId: string;
	bulkGenerate: BulkGenerateConfig;
	agent?: Record<string, unknown>;
}): Promise<BulkGenerateConfig> {
	const { data } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	const gen =
		((data?.generation_settings ?? {}) as Record<string, unknown>) ?? {};
	const merged = mergeBulkGeneratePatch(
		(gen.bulkGenerate ?? {}) as BulkGenerateConfig,
		opts.bulkGenerate,
	);
	const nextGen: Record<string, unknown> = { ...gen, bulkGenerate: merged };
	if (opts.agent) nextGen.agent = { ...(gen.agent as object), ...opts.agent };
	const { error } = await opts.supabase
		.from("pipeline_configs")
		.update({
			generation_settings: nextGen,
			updated_at: new Date().toISOString(),
		})
		.eq("id", opts.pipelineId);
	if (error) throw new Error(error.message);
	return merged;
}

export async function applyClipIdeasToPipeline(opts: {
	supabase: SupabaseService;
	pipelineId: string;
	userId: string;
	ideas: ReadonlyArray<ClipIdeaForGroup>;
	enqueueGenerate?: boolean;
	/** A person picked this range. Skip the ideas quota. */
	force?: boolean;
}): Promise<{
	bulkGenerate: BulkGenerateConfig;
	ready: boolean;
	added: number;
	generateJobId?: string;
}> {
	const { data } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	const gen =
		((data?.generation_settings ?? {}) as Record<string, unknown>) ?? {};
	const prevBulk = normalizeBulkGenerate(
		gen.bulkGenerate as BulkGenerateConfig | undefined,
	);
	const agent = normalizePipelineAgent(gen.agent);
	const existingIds = (prevBulk.groups ?? []).map((g) => g.id);
	const kit = await loadPipelineSourceKit(opts.supabase, opts.pipelineId);
	const brandQuota =
		typeof agent.workGraph?.brandIdeasQuota === "number"
			? agent.workGraph.brandIdeasQuota
			: agent.brandIdeasPerRun;
	const taken = opts.force
		? opts.ideas.filter(
				(idea) =>
					idea.isFullVideo ||
					(Number.isFinite(idea.endSec) && idea.endSec > idea.startSec),
			)
		: takeNewClipIdeas(existingIds, opts.ideas, brandQuota);
	if (taken.length === 0) {
		return {
			bulkGenerate: prevBulk,
			ready: isReadyToGenerate(prevBulk),
			added: 0,
		};
	}
	const next = addIdeaTemplateGroups(prevBulk, taken);
	let composed = next;
	const pipelineGuide = kit?.effectiveBrandGuide;
	for (const group of next.groups ?? []) {
		if (!isIdeaTemplateGroupId(group.id)) continue;
		const idea = taken.find((i) => ideaGroupIdFor(i) === group.id);
		// Only the groups this apply added. Composing every idea group filled
		// the older ones' empty size slots too: a 16:9 saved into the pipeline
		// gave an existing clip a new 16:9 render (QA 2026-11-09).
		if (!idea) continue;
		const cta = resolveAgentCta(agent);
		const row = group.mergeData?.rows?.[0];
		const filled = await composeGroupIfEmpty({
			userId: opts.userId,
			pipelineId: opts.pipelineId,
			group,
			config: composed,
			title: row?.values.HEADLINE || group.name,
			text: row?.values.BODY || row?.values.HEADLINE || "",
			teachingForm: "clip_wrap",
			hasFootage: true,
			cta,
			narrateSlides: false,
			karaokeCaptions: agent.karaokeCaptions === true,
			brandGuide: pipelineGuide && !isBrandGuideEmpty(pipelineGuide) ? pipelineGuide : undefined,
		});
		composed = {
			...composed,
			groups: (composed.groups ?? []).map((g) =>
				g.id === filled.id ? filled : g,
			),
		};
	}
	// A person picked this range. Leave Auto's remaining idea counts alone.
	const nextBrandQuota = opts.force
		? brandQuota
		: Math.max(0, brandQuota - taken.length);
	const saved = await persistPipelineBulkGenerate({
		supabase: opts.supabase,
		pipelineId: opts.pipelineId,
		bulkGenerate: composed,
		...(agent.workGraph
			? {
					agent: {
						workGraph: {
							...agent.workGraph,
							ideasQuota: nextBrandQuota,
							brandIdeasQuota: nextBrandQuota,
						},
					},
				}
			: {}),
	});
	const ideaIds = taken.map((idea) => ideaGroupIdFor(idea));
	const slots = generateSlotsForReadyGroups(saved, ideaIds);
	const ready = slots.length > 0 || isReadyToGenerate(saved);
	let generateJobId: string | undefined;
	if (opts.enqueueGenerate && slots.length > 0) {
		generateJobId = await enqueueGenerateRun({
			supabase: opts.supabase,
			userId: opts.userId,
			pipelineId: opts.pipelineId,
			slots,
		});
	}
	return { bulkGenerate: saved, ready, added: taken.length, generateJobId };
}

export async function applyClipIdeasFromJob(opts: {
	supabase: SupabaseService;
	userId: string;
	args: Record<string, unknown>;
	result: unknown;
}): Promise<{ applied: boolean; added: number; generateJobId?: string }> {
	const pipelineId =
		typeof opts.args.pipelineId === "string" ? opts.args.pipelineId : "";
	if (!pipelineId || !(await mayEditPipeline(opts.supabase, pipelineId, opts.userId))) return { applied: false, added: 0 };
	const ideas = ideasFromClipJob(opts.args, opts.result);
	const background = opts.args.__background === true;
	const finishedFileId =
		typeof opts.args.fileId === "string" ? opts.args.fileId : "";
	const followUp = () =>
		background
			? import("./continue-footage").then(({ continueFootageClip }) =>
					continueFootageClip({
						supabase: opts.supabase,
						userId: opts.userId,
						pipelineId,
						finishedFileId,
					}),
				)
			: Promise.resolve();
	if (ideas.length === 0) {
		await followUp().catch((err) => {
			console.warn("[clip-ideas] next file was not queued", err);
		});
		return { applied: false, added: 0 };
	}
	const out = await applyClipIdeasToPipeline({
		supabase: opts.supabase,
		pipelineId,
		userId: opts.userId,
		ideas,
		enqueueGenerate: background,
	});
	await followUp().catch((err) => {
		console.warn("[clip-ideas] next file was not queued", err);
	});
	return { applied: true, added: out.added, generateJobId: out.generateJobId };
}
