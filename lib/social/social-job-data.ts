/**
 * The stored data a social-copy job reads and writes, on the server: the clip's
 * queue row, the pipeline's brand guide and rules, what grounds the copy, and
 * the save into the copy layers. The model is asked in between by whatever
 * runs the job: the server's own run (lib/fleet/qwen38-text-job.ts) or a
 * browser machine through `POST /api/social-meta/job`.
 *
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeBulkGenerate } from "@/lib/bulk-generate/types";
import { loadClipCopyContext, loadSpanTranscript } from "@/lib/clip/copy-context-db";
import { nextStepAfterGenerateSocialMeta } from "@/lib/mcp/workflow";
import { claimStrengthDirectiveFromAgent } from "@/lib/pipeline/agent/claim-strength";
import { plannedSlidesFromGroup } from "@/lib/pipeline/agent/planned-slides";
import { silentSlideshowTranscript } from "@/lib/pipeline/agent/silent-copy";
import { socialCopyHintsFromAgent } from "@/lib/pipeline/agent/social-copy-context";
import { formatBrandGuideForCopy } from "@/lib/pipeline/brand-guide";
import { adoptAiCopy, settleCopy } from "@/lib/posting/copy";
import { chooseCopyGrounding, MIN_GROUNDING_WORDS } from "@/lib/social/copy-text";
import type { GenerateSocialMetaOptions } from "@/lib/social/meta-llm";
import { sourceSpansOf } from "@/lib/social/visual-block";
import { loadVisualBlockFromDb } from "@/lib/social/visual-block-db";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { detectNoSpeech } from "@/lib/transcript/no-speech";
import { RunningJobError, runningJobFor } from "@/lib/mcp/running-job";

function transcriptWordCount(text: string): number {
	return text.split(/\s+/).filter(Boolean).length;
}

function sceneTextFromGroup(group: { mergeData?: { rows?: Array<{ clipIdeas?: Record<string, { text?: string }> }> } } | undefined): string {
	const idea = group?.mergeData?.rows?.[0]?.clipIdeas?.CLIP_SRC;
	return typeof idea?.text === "string" ? idea.text.trim() : "";
}

export interface PreparedSocialMeta {
	queueItemId: string;
	platforms: string[] | undefined;
	item: Record<string, unknown>;
	grounding: ReturnType<typeof chooseCopyGrounding>;
	/** What to ask the model (lib/social/meta-llm.ts generateSocialMeta). */
	options: GenerateSocialMetaOptions & { targetPlatforms?: string[] };
}

/** Everything the copy is written from, for one queue item of this account. */
export async function prepareSocialMetaJob(
	db: SupabaseClient | ReturnType<typeof import("@/lib/supabase/service").getServiceSupabase>,
	userId: string,
	args: Record<string, unknown>,
): Promise<PreparedSocialMeta> {
	const supabase = db as SupabaseClient;
	const queueItemId = String(args.queueItemId ?? "");
	if (!queueItemId) throw new Error("queueItemId is required");
	const platforms = Array.isArray(args.platforms)
		? args.platforms.map((platform) => String(platform))
		: undefined;
	const { data: item } = await supabase
		.from("pipeline_queue")
		.select("*")
		.eq("id", queueItemId)
		.eq("user_id", userId)
		.maybeSingle();
	if (!item) throw new Error("Queue item not found");

	const startSec = Number(item.start_sec) || 0;
	const endSec = Number(item.end_sec) || 0;
	const social = (item.social_meta ?? {}) as Record<string, unknown>;
	const savedTranscript =
		typeof social.transcript === "string" ? social.transcript.trim() : "";
	const words = Array.isArray(social.generation_words)
		? (social.generation_words as Array<{ text?: string }>)
		: [];
	const clipTranscript =
		savedTranscript ||
		(words.length
			? words
					.map((word) => word?.text ?? "")
					.join(" ")
					.replace(/\s+/g, " ")
					.trim()
			: "");

	const pipelineId = String(item.pipeline_id ?? "");
	let aiSettings: GenerateSocialMetaOptions["aiSettings"];
	let agentRaw: unknown;
	let brandCopy = "";
	const kit = pipelineId ? await loadPipelineSourceKit(supabase, pipelineId) : null;
	if (kit) {
		const gs = kit.generationSettings;
		agentRaw = gs.agent;
		aiSettings = gs.aiSettings as GenerateSocialMetaOptions["aiSettings"];
		brandCopy = formatBrandGuideForCopy(kit.effectiveBrandGuide);
	}

	// The clip's required-text rules and the span it was cut from (lib/clip/copy-context.ts).
	const copyCtx = await loadClipCopyContext(supabase, item as Record<string, unknown>, kit);
	const requiredTextRules: GenerateSocialMetaOptions["requiredTextRules"] = copyCtx.clip.rules;
	const copyHints = socialCopyHintsFromAgent(agentRaw);
	const agentCta =
		copyHints.cta.source !== "default" || copyHints.cta.url
			? {
					line: copyHints.cta.line,
					url: copyHints.cta.url,
					source: copyHints.cta.source,
				}
			: undefined;

	// Ground the copy in what the clip says. A silent or broken render ("you")
	// falls back to the source transcript over the clip's span, then the clip
	// idea; with nothing substantive the copy is not invented.
	const clipNoSpeech =
		social.noSpeech === true ||
		detectNoSpeech({ text: clipTranscript, words, duration_sec: Math.max(0, endSec - startSec) }).noSpeech;
	const needSource = clipNoSpeech || transcriptWordCount(clipTranscript) < MIN_GROUNDING_WORDS;
	const sourceSpanTranscript = needSource
		? (await loadSpanTranscript(supabase, copyCtx.span).catch(() => "")) || copyCtx.idea?.text?.trim() || ""
		: "";
	let grounding = chooseCopyGrounding({
		clipTranscript,
		clipNoSpeech,
		sourceSpanTranscript,
		ideaTitle: copyCtx.idea?.title || (item.clip_title as string) || "",
		ideaSummary: String(item.clip_reason ?? ""),
	});
	if (grounding.basis === "none" && kit) {
		// A silent slideshow still has its planned slides to write from.
		const bulk = normalizeBulkGenerate(kit.generationSettings.bulkGenerate as never);
		const groupId = String(social.group_id ?? social.groupId ?? bulk.selectedGroupId ?? "");
		const group = (bulk.groups ?? []).find((entry) => entry.id === groupId);
		const scene = sceneTextFromGroup(group);
		const seeded = scene || silentSlideshowTranscript(group ? plannedSlidesFromGroup(group) : [], copyHints.cta.line);
		if (seeded) grounding = { text: seeded, basis: "idea", lowConfidence: true, note: "No transcript for this clip; the copy was written from its planned slides." };
	}
	const transcript = grounding.text;

	const visual = await loadVisualBlockFromDb(supabase, sourceSpansOf(item.source_spans)).catch(() => "");
	const options: GenerateSocialMetaOptions & { targetPlatforms?: string[] } = {
		transcript,
		...(visual ? { visual } : {}),
		durationSec: Math.max(0, endSec - startSec),
		clipTitle: (item.clip_title as string) || undefined,
		aspectRatio: typeof social.reframe_ratio === "string" ? social.reframe_ratio : undefined,
		grounding: { basis: grounding.basis, lowConfidence: grounding.lowConfidence, note: grounding.note },
		suggestedPlatform: (item.suggested_platform as string) || undefined,
		targetPlatforms: platforms,
		aiSettings,
		requiredTextRules,
		agentCta,
		brandCopy: brandCopy || undefined,
		claimTone: claimStrengthDirectiveFromAgent(agentRaw) || undefined,
	};
	return { queueItemId, platforms, item: item as Record<string, unknown>, grounding, options };
}

/** Saves the model's copy into the item's layers and answers as the job's result. */
export async function saveSocialMetaJob(
	db: SupabaseClient | ReturnType<typeof import("@/lib/supabase/service").getServiceSupabase>,
	userId: string,
	prepared: Pick<PreparedSocialMeta, "queueItemId" | "platforms" | "item" | "grounding">,
	raw: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const supabase = db as SupabaseClient;
	const { queueItemId, platforms, item, grounding } = prepared;
	const meta = raw as unknown as { platforms: Array<{ platform: string }> };
	if (!Array.isArray(meta?.platforms)) throw new Error("The AI returned no copy.");
	// Into the layers: General plus the platforms
	// and accounts whose text differs; a person's own layers stay. Asked for
	// some platforms only, the AI writes just those platform layers.
	const previousMeta = item.social_meta && typeof item.social_meta === "object" ? (item.social_meta as Record<string, unknown>) : {};
	const previousPlatforms = (Array.isArray(previousMeta.platforms) ? previousMeta.platforms : []) as Array<{ platform?: string }>;
	const onlyPlatforms = Boolean(platforms?.length) && previousPlatforms.some((p) => p?.platform && p.platform !== "all" && !platforms?.includes(p.platform));
	const socialMeta: Record<string, unknown> = settleCopy(
		adoptAiCopy(previousMeta, meta as unknown as Record<string, unknown>, { onlyPlatforms, clipTitle: (item.clip_title as string) || null }),
		(item.clip_title as string) || null,
	);
	await supabase
		.from("pipeline_queue")
		.update({ social_meta: socialMeta })
		.eq("id", queueItemId)
		.eq("user_id", userId);

	return {
		ok: true,
		queueItemId,
		platforms: meta.platforms.map((platform) => platform.platform),
		socialMeta,
		groundedIn: grounding.basis,
		...(grounding.lowConfidence ? { lowConfidence: true } : {}),
		...(grounding.note ? { note: grounding.note } : {}),
		nextStep: nextStepAfterGenerateSocialMeta(queueItemId),
	};
}

/** The most one page's copy may weigh when it is saved (a few platforms of text). */
const MAX_COPY_BYTES = 256 * 1024;

/**
 * One data call of a social-copy job a browser machine runs
 * (`POST /api/social-meta/job`): "start" answers what to ask the model, "save"
 * keeps its answer in the clip's copy layers. The clip comes from the job.
 */
export async function socialMetaJobAction(
	db: SupabaseClient,
	userId: string,
	body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	if (body.action !== "start" && body.action !== "save") throw new RunningJobError("Unknown action.", 400);
	const row = await runningJobFor(db, userId, body.jobId, "generate_social_meta");
	const args = row.args ?? {};
	if (args.inline === true) throw new RunningJobError("This job brings its own text; it reads nothing from here.", 400);
	if (!args.queueItemId) throw new RunningJobError("This job names no clip.", 400);
	const prepared = await prepareSocialMetaJob(db, userId, args);
	if (body.action === "start") {
		return { options: prepared.options, groundedIn: prepared.grounding.basis };
	}
	const meta = body.meta;
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new RunningJobError("meta is required", 400);
	if (JSON.stringify(meta).length > MAX_COPY_BYTES) throw new RunningJobError("The copy is too long to save.", 400);
	try {
		return await saveSocialMetaJob(db, userId, prepared, meta as Record<string, unknown>);
	} catch (err) {
		if (err instanceof Error && err.message === "The AI returned no copy.") throw new RunningJobError(err.message, 400);
		throw err;
	}
}

