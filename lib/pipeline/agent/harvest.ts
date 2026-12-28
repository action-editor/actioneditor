/**
 * Harvest-wake publish gates. Auto-approve only after copy + QC pass.
 */

import { hasOwnText, readCopy } from "@/lib/posting/copy";
import { postKindOf } from "@/lib/posting/post-kind";
import { accountIdsFromPublishingProfiles, type PublishingPostTarget } from "./posting-accounts";
import { normalizePipelineAgent } from "./settings";
import type { PipelineAgentPostingSettings, PipelineAgentPublish } from "./types";

/** What a pipeline's settings say about posting with nobody looking. */
export interface AutoPostSettings {
	posting: PipelineAgentPostingSettings;
	/** After videos is on one of the automatic choices. */
	on: boolean;
	paused: boolean;
	/** The accounts whose Auto post switch is on. */
	accountIds: string[];
	/** A finished video goes out by itself, once it has its text and passed its check. */
	goesOut: boolean;
}

export function autoPostSettings(generationSettings: unknown): AutoPostSettings {
	const gen = (generationSettings ?? {}) as Record<string, unknown>;
	const agent = normalizePipelineAgent(gen.agent);
	const { posting } = agent;
	const accountIds = accountIdsFromPublishingProfiles(
		(Array.isArray(gen.publishingProfiles) ? gen.publishingProfiles : []) as PublishingPostTarget[],
	);
	const on = posting.autoApprove && posting.publish !== "review";
	const paused = agent.pausedWakes?.post === true;
	return { posting, on, paused, accountIds, goesOut: on && !paused && accountIds.length > 0 };
}

/** The clip has words to post: a title or a caption somewhere, not only the platforms they were to be written for. */
export function socialMetaHasCopy(meta: unknown): boolean {
	if (!meta || typeof meta !== "object") return false;
	const r = meta as Record<string, unknown>;
	if (typeof r.title === "string" && r.title.trim()) return true;
	if (typeof r.description === "string" && r.description.trim()) return true;
	const copy = readCopy(r);
	return [copy.general, ...Object.values(copy.platforms ?? {}), ...Object.values(copy.accounts ?? {})].some(hasOwnText);
}

/** A video that still needs its text. An image or text post says what it says: an image left without text goes out without it. */
export function lacksCopy(item: Parameters<typeof postKindOf>[0]): boolean {
	return postKindOf(item) === "video" && !socialMetaHasCopy(item.social_meta);
}

/** The text writer has answered for this clip, if only that there was nothing to write from. A wake does not ask it again. */
export function copyWasTried(meta: unknown): boolean {
	const r = (meta && typeof meta === "object" ? meta : {}) as Record<string, unknown>;
	return typeof r.grounding_basis === "string" || (Array.isArray(r.platforms) && r.platforms.length > 0);
}

/** A finished check's result passed. `inFull`: it looked at the pictures too, not the quick check (lib/render/qc.ts QC_QUICK_ARG). */
export function qcResultPassed(result: unknown, inFull = false): boolean {
	if (!result || typeof result !== "object") return false;
	const r = result as Record<string, unknown>;
	const verdict =
		r.verdict && typeof r.verdict === "object"
			? (r.verdict as Record<string, unknown>)
			: null;
	return verdict?.pass === true && !(inFull && verdict.quick === true);
}

export function qcQuestionForCta(ctaLine: string): string {
	const parts = [ctaLine.trim()].filter(Boolean);
	if (parts.length === 0) return "";
	return `Do the last frames show these on-screen in the safe area: ${parts.join(", ")}? Reply JSON with onScreen:true/false.`;
}

export function qcJobMatchesItem(
	args: unknown,
	queueItemId: string,
): boolean {
	if (!args || typeof args !== "object") return false;
	const r = args as Record<string, unknown>;
	const id = String(r.queueItemId ?? r.id ?? "");
	return id === queueItemId;
}

export function shouldAutoApproveItem(opts: {
	status: string;
	hasCopy: boolean;
	qcPass: boolean;
	autoApprove: boolean;
	publish: PipelineAgentPublish;
	/** Auto-post destination. Without one, After videos still leaves clips in review. */
	hasAutoPostDestination?: boolean;
	/** Its text was written with too little to go on (lib/posting/copy.ts copyIsWeak): a person reads it first. */
	weakCopy?: boolean;
	/** Its video goes on where its footage was over (lib/render/gate.ts footageGapsFromSocialMeta): a person looks at it first. */
	missesFootage?: boolean;
}): boolean {
	if (!opts.autoApprove || opts.publish === "review") return false;
	if (opts.hasAutoPostDestination === false) return false;
	if (opts.weakCopy || opts.missesFootage) return false;
	if (opts.status !== "reviewing") return false;
	return opts.hasCopy && opts.qcPass;
}
