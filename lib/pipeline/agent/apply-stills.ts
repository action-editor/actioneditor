/**
 * Match kit stills to slideshow headings (no round-robin) and apply
 * editor_generate_image URLs onto plannedSlides / MEDIA after the job lands.
 */

import { mayEditPipeline } from "@/lib/pipeline/access";
import type { SupabaseService } from "@/lib/mcp/types";
import type { TemplateGroup } from "@/lib/bulk-generate/types";
import { normalizeBulkGenerate } from "@/lib/bulk-generate/types";
import type { PlannedSlide } from "@/lib/video-template/types";
import { plannedSlidesFromGroup } from "./planned-slides";
import { applyPhotoTimeOfDay } from "./photo-time-of-day";
import type { PhotoTimeOfDay, PipelinePlanJob } from "./types";

export { plannedSlidesFromGroup };

export type StillCandidate = {
	url: string;
	labels?: string[];
	filename?: string;
};

const STOP = new Set([
	"the",
	"and",
	"for",
	"with",
	"from",
	"that",
	"this",
	"your",
	"our",
	"how",
	"why",
	"what",
]);

export function filenameFromUrl(url: string): string {
	try {
		const path = new URL(url).pathname;
		return decodeURIComponent(path.split("/").pop() ?? url);
	} catch {
		return url.split("/").pop() ?? url;
	}
}

export function headingTokens(heading: string): string[] {
	return heading
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, " ")
		.split(/\s+/)
		.filter((t) => t.length >= 3 && !STOP.has(t));
}

export function stillMatchScore(
	heading: string,
	candidate: StillCandidate,
): number {
	const tokens = headingTokens(heading);
	if (tokens.length === 0) return 0;
	const hay = [
		...(candidate.labels ?? []),
		candidate.filename ?? filenameFromUrl(candidate.url),
	]
		.join(" ")
		.toLowerCase();
	let hits = 0;
	for (const t of tokens) {
		if (hay.includes(t)) hits += 1;
	}
	return hits / tokens.length;
}

/** Prefer a still whose labels/filename overlap the heading. Skip cute-but-wrong. */
export function matchStillToSlide(
	heading: string,
	candidates: readonly StillCandidate[],
	used = new Set<string>(),
): string | undefined {
	let best: { url: string; score: number } | undefined;
	for (const c of candidates) {
		if (!c.url || used.has(c.url)) continue;
		const score = stillMatchScore(heading, c);
		if (score < 0.25) continue;
		if (!best || score > best.score) best = { url: c.url, score };
	}
	return best?.url;
}

export function assignStillsToSlides(
	slides: PlannedSlide[],
	candidates: readonly StillCandidate[],
): PlannedSlide[] {
	const used = new Set<string>();
	return slides.map((slide) => {
		if (slide.kind === "outro" || slide.imageUrl) return slide;
		const url = matchStillToSlide(slide.heading, candidates, used);
		if (!url) return slide;
		used.add(url);
		return { ...slide, imageUrl: url, layout: "image-top-text-bottom" };
	});
}

export function stillJobsForGroup(
	group: TemplateGroup,
	opts?: { footageFrameUrl?: string; timeOfDay?: PhotoTimeOfDay | null },
): PipelinePlanJob[] {
	const slides = plannedSlidesFromGroup(group);
	if (slides.length === 0) return [];
	const jobs: PipelinePlanJob[] = [];
	slides.forEach((slide, slideIndex) => {
		if (slide.kind === "outro" || slide.kind === "title") return;
		if (slide.imageUrl) return;
		const prompt = applyPhotoTimeOfDay(
			`Illustrate: ${slide.heading}. ${slide.body ?? ""}`.slice(0, 400),
			opts?.timeOfDay ?? null,
		);
		if (opts?.footageFrameUrl) {
			jobs.push({
				kind: "txt2img",
				prompt,
				groupId: group.id,
				slideIndex,
				imageUrl: opts.footageFrameUrl,
			});
			return;
		}
		jobs.push({
			kind: "txt2img",
			prompt,
			groupId: group.id,
			slideIndex,
		});
	});
	return jobs;
}

export function applyStillUrlToGroup(
	group: TemplateGroup,
	imageUrl: string,
	slideIndex?: number,
): TemplateGroup {
	const url = imageUrl.trim();
	if (!url) return group;
	const scenes = (group.componentScenes ?? []).map((scene) => {
		const planned = scene.expand?.plannedSlides;
		if (!Array.isArray(planned) || planned.length === 0) return scene;
		const next = planned.map((slide, i) => {
			if (typeof slideIndex === "number" && i !== slideIndex) return slide;
			if (typeof slideIndex !== "number" && slide.imageUrl) return slide;
			return { ...slide, imageUrl: url, layout: "image-top-text-bottom" as const };
		});
		const media = next.map((s) => s.imageUrl).filter((u): u is string => !!u);
		return {
			...scene,
			values: {
				...scene.values,
				...(media.length ? { MEDIA: media } : {}),
			},
			expand: { ...scene.expand, plannedSlides: next },
			motion: {
				...scene.motion,
				...(media.length === 1
					? { MEDIA: { recipe: "ken_burns" } }
					: media.length > 1
						? { MEDIA: { recipe: "crossfade", secondsPerItem: 3 } }
						: {}),
			},
		};
	});
	const rows = (group.mergeData?.rows ?? []).map((row, i) => {
		if (i !== 0) return row;
		const existing = (row.values.MEDIA ?? "").trim();
		const parts = existing ? existing.split(/\n+/).filter(Boolean) : [];
		if (!parts.includes(url)) parts.push(url);
		return { ...row, values: { ...row.values, MEDIA: parts.join("\n") } };
	});
	return {
		...group,
		componentScenes: scenes,
		mergeData: group.mergeData
			? { ...group.mergeData, rows }
			: group.mergeData,
	};
}

function imageUrlFromJobResult(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const r = result as Record<string, unknown>;
	if (typeof r.url === "string" && r.url.trim()) return r.url.trim();
	if (typeof r.imageUrl === "string" && r.imageUrl.trim()) return r.imageUrl.trim();
	const kept = Array.isArray(r.kept) ? r.kept : [];
	const first = kept[0] as { url?: unknown } | undefined;
	if (typeof first?.url === "string" && first.url.trim()) return first.url.trim();
	return undefined;
}

export async function applyStillsFromJob(opts: {
	supabase: SupabaseService;
	userId: string;
	args: Record<string, unknown>;
	result: unknown;
}): Promise<{ applied: boolean; groupId?: string }> {
	const pipelineId =
		typeof opts.args.pipelineId === "string" ? opts.args.pipelineId : "";
	const groupId =
		typeof opts.args.groupId === "string" ? opts.args.groupId : "";
	const url = imageUrlFromJobResult(opts.result);
	if (!pipelineId || !groupId || !url) return { applied: false };
	if (!(await mayEditPipeline(opts.supabase, pipelineId, opts.userId))) return { applied: false };
	const slideIndex =
		typeof opts.args.slideIndex === "number" && Number.isFinite(opts.args.slideIndex)
			? opts.args.slideIndex
			: undefined;
	const { data } = await opts.supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const gen = (data?.generation_settings ?? {}) as Record<string, unknown>;
	const bulk = normalizeBulkGenerate(gen.bulkGenerate as never);
	const group = (bulk.groups ?? []).find((g) => g.id === groupId);
	if (!group) return { applied: false };
	const next = applyStillUrlToGroup(group, url, slideIndex);
	const { persistPipelineBulkGenerate } = await import("./apply-clip-ideas");
	await persistPipelineBulkGenerate({
		supabase: opts.supabase,
		pipelineId,
		bulkGenerate: {
			...bulk,
			groups: (bulk.groups ?? []).map((g) => (g.id === groupId ? next : g)),
		},
	});
	return { applied: true, groupId };
}
