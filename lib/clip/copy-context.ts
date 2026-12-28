/**
 * clip-copy-context.ts — What one review-queue clip's social copy follows:
 * which required-text rules apply to it, and which text grounds the copy.
 *
 * Pure: the server (lib/clip/copy-context-db.ts) and the tab relay both feed
 * it rows they loaded their own way.
 */

import type { RequiredTextRule } from "@/lib/posting/required-text-rules";

export interface QueueClipIdea {
	title?: string;
	text?: string;
	startSec?: number;
	endSec?: number;
	provider?: string;
	providerFileId?: string;
	sourceId?: string;
}

export interface ClipSpanRef {
	provider: string;
	providerFileId: string;
	fromSec: number;
	toSec: number;
}

interface GroupLike {
	id?: string;
	mergeData?: { rows?: Array<{ clipIdeas?: Record<string, QueueClipIdea> }> };
}

/** The bulk group a queue item was generated from (social_meta.group_id), if any. */
export function groupForQueueItem(
	social: Record<string, unknown>,
	groups: readonly GroupLike[] | undefined,
): GroupLike | null {
	const groupId = String(social.group_id ?? social.groupId ?? "");
	if (!groupId) return null;
	return (groups ?? []).find((g) => g.id === groupId) ?? null;
}

/** The clip idea pinned on the item's merge row (CLIP_SRC first), if any. */
export function clipIdeaForQueueItem(
	social: Record<string, unknown>,
	group: GroupLike | null,
): QueueClipIdea | null {
	const rows = group?.mergeData?.rows ?? [];
	if (rows.length === 0) return null;
	const index = Number(social.row_index);
	const row = Number.isInteger(index) && index >= 0 && index < rows.length ? rows[index] : rows[0];
	const ideas = row?.clipIdeas ?? {};
	return ideas.CLIP_SRC ?? Object.values(ideas)[0] ?? null;
}

/** The source span the clip was cut from: the idea's window, else the item's spans. */
export function clipSpanForQueueItem(
	social: Record<string, unknown>,
	idea: QueueClipIdea | null,
	sourceSpans: unknown,
): ClipSpanRef | null {
	if (idea?.provider && idea.providerFileId && Number(idea.endSec) > Number(idea.startSec)) {
		return {
			provider: idea.provider,
			providerFileId: idea.providerFileId,
			fromSec: Number(idea.startSec) || 0,
			toSec: Number(idea.endSec),
		};
	}
	if (Array.isArray(sourceSpans)) {
		const first = sourceSpans.find(
			(s) => s && typeof s === "object" && typeof (s as ClipSpanRef).provider === "string" && typeof (s as ClipSpanRef).providerFileId === "string",
		) as ClipSpanRef | undefined;
		if (first && Number(first.toSec) > Number(first.fromSec)) return { ...first };
	}
	// gen_start_sec / gen_end_sec without a file id cannot be looked up.
	void social;
	return null;
}

/**
 * Pipeline rules as stored (requiredText.rules). A rule saved with
 * `sources: { campaignIds }` followed only the clips of those campaigns, which
 * are gone, so it is left out; any other `sources` key is dropped.
 */
export function pipelineRulesFromSettings(gs: { requiredText?: unknown } | null | undefined): RequiredTextRule[] {
	const raw = (gs?.requiredText as { rules?: unknown } | undefined)?.rules;
	if (!Array.isArray(raw)) return [];
	const out: RequiredTextRule[] = [];
	for (const r of raw) {
		if (!r || typeof r !== "object" || typeof (r as RequiredTextRule).text !== "string") continue;
		const { sources, origin, ...rule } = r as RequiredTextRule & { sources?: unknown; origin?: unknown };
		if (origin === "campaign") continue;
		if (sources && typeof sources === "object") continue;
		out.push(rule);
	}
	return out;
}

export interface ClipRules {
	rules: RequiredTextRule[];
}
