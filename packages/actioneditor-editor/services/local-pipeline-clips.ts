/**
 * Clip on a pipeline saved in this browser: what the preview's Clip and Clip
 * all do for a guest, with no server. An account's clip goes to
 * /api/pipeline-apply-clip-ideas, which adds an idea group, composes its
 * templates and queues a render. Here the same idea group is added
 * (`addIdeaTemplateGroups`, so the ids match and a repeat is the same group),
 * and each of the pipeline's sizes gets a template saved on this device: the
 * source trimmed to the range, captions from its words when the pipeline has
 * karaoke captions on. The group's slots point at those templates, so the
 * Generate tab shows a finished clip that opens in the editor.
 */

import {
	addIdeaTemplateGroups,
	type ClipIdeaForGroup,
	ideaGroupIdFor,
} from "@/lib/bulk-generate/idea-template-groups";
import { pipelineRatioIds } from "@/lib/bulk-generate/template-groups";
import { type BulkGenerateConfig, normalizeBulkGenerate } from "@/lib/bulk-generate/types";
import { isLocalTemplateId } from "@/lib/editor/session";
import { DEFAULT_SUBTITLE_SETTINGS } from "@/lib/caption/subtitle-builder";

/** The size a clip gets when the pipeline has none yet: the one most posts use. */
export const LOCAL_CLIP_DEFAULT_SIZE = "9:16";

export interface LocalPipelineClipRange {
	startSec: number;
	endSec: number;
	text: string;
	title?: string;
	fullVideo?: boolean;
}

export interface LocalPipelineClipInput {
	pipelineId: string;
	/** The file on This computer. */
	file: { fileId: string; name: string; provider?: string };
	/** A URL this tab can play the file from (its `blob:` URL). */
	sourceUrl: string;
	ranges: LocalPipelineClipRange[];
	/** The file's words, in source seconds, for captions. */
	words: Array<{ text: string; start: number; end: number }>;
	/** The video's length, for a full-video clip with no end. */
	durationSec?: number;
}

export interface LocalPipelineClipResult {
	groupIds: string[];
	templates: number;
	failed: Array<{ title: string; error: string }>;
}

/** The ideas for these ranges, as the server would make them from the same request. */
export function localClipIdeas(input: Pick<LocalPipelineClipInput, "file" | "ranges" | "durationSec">): ClipIdeaForGroup[] {
	return input.ranges.map((range) => {
		const end = range.fullVideo && input.durationSec && input.durationSec > range.endSec ? input.durationSec : range.endSec;
		return {
			fileId: input.file.fileId,
			provider: input.file.provider ?? "Local",
			sourceName: input.file.name,
			startSec: range.fullVideo ? 0 : range.startSec,
			endSec: end,
			text: range.text,
			title: range.fullVideo ? input.file.name : (range.title ?? range.text.slice(0, 80)),
			isFullVideo: range.fullVideo === true,
		};
	});
}

/** Whether a group already has a template of its own on this device for every size. */
function hasOwnTemplates(group: { templatesByRatio?: Record<string, string> } | undefined, sizes: string[]): boolean {
	if (!group) return false;
	return sizes.every((size) => isLocalTemplateId(group.templatesByRatio?.[size]));
}

/**
 * Add the ranges to the pipeline as idea groups, build their templates on this
 * device, and save the pipeline. Groups that already had their templates
 * (the same range clipped twice) are left as they are.
 */
export async function clipToLocalPipeline(input: LocalPipelineClipInput): Promise<LocalPipelineClipResult> {
	const { patchLocalPipeline, readLocalPipeline } = await import("./local-pipelines");
	const { buildLocalClips } = await import("./local-clip-build");
	const { notifyAssignSavedTemplate } = await import("../editor/assign-saved-template-pipeline");

	const row = await readLocalPipeline(input.pipelineId);
	if (!row) throw new Error("This pipeline is not saved on this device");
	const gen = row.generation_settings ?? {};
	const before = normalizeBulkGenerate(gen.bulkGenerate as BulkGenerateConfig | undefined);
	const beforeById = new Map((before.groups ?? []).map((g) => [g.id, g]));
	const sizes = pipelineRatioIds(before);
	if (sizes.length === 0) sizes.push(LOCAL_CLIP_DEFAULT_SIZE);

	const ideas = localClipIdeas(input).filter((idea) => idea.isFullVideo || idea.endSec > idea.startSec);
	if (!ideas.length) throw new Error("Pick some words to clip");
	let next = addIdeaTemplateGroups(before, ideas);

	// Only ranges that are new, or whose group lost its templates, are built.
	const toBuild = ideas.filter((idea) => !hasOwnTemplates(beforeById.get(ideaGroupIdFor(idea)), sizes));
	const karaoke = (gen.agent as { karaokeCaptions?: boolean } | undefined)?.karaokeCaptions === true;
	const slots = new Map<string, Record<string, string>>();
	const failed: LocalPipelineClipResult["failed"] = [];
	let templates = 0;
	for (const size of sizes) {
		if (!toBuild.length) break;
		const built = await buildLocalClips({
			clips: toBuild.map((idea) => ({
				title: `${idea.title?.trim() || "Clip"} (${size})`,
				start_sec: idea.startSec,
				end_sec: idea.endSec,
				text: idea.text,
			})),
			sourceUrl: input.sourceUrl,
			sourceName: input.file.name,
			localSourceId: input.file.provider === "Local" ? input.file.fileId : null,
			transcriptWords: input.words,
			subtitleSettings: { ...DEFAULT_SUBTITLE_SETTINGS, enabled: karaoke },
			ratio: size,
		});
		for (const made of built.made) {
			const groupId = ideaGroupIdFor(toBuild[made.index]);
			slots.set(groupId, { ...(slots.get(groupId) ?? {}), [size]: made.id });
			templates += 1;
		}
		failed.push(...built.failed);
	}

	// A new group inherits other groups' templates (an account's clips share a
	// wrap filled from merge data). A template here is one finished clip, so
	// each group points at its own.
	next = {
		...next,
		groups: (next.groups ?? []).map((group) => {
			const own = slots.get(group.id);
			if (!own) return group;
			const byRatio: Record<string, string> = {};
			for (const size of sizes) byRatio[size] = own[size] ?? "";
			return { ...group, templatesByRatio: byRatio };
		}),
	};

	await patchLocalPipeline(input.pipelineId, { generationSettings: { bulkGenerate: next } });
	// The open Generate tab takes the groups before its own autosave runs.
	const groupIds = ideas.map((idea) => ideaGroupIdFor(idea));
	for (const groupId of groupIds) {
		const group = next.groups?.find((g) => g.id === groupId);
		if (group) notifyAssignSavedTemplate({ pipelineId: input.pipelineId, action: "new-group", groupId, group, bulk: next });
	}
	return { groupIds, templates, failed };
}
