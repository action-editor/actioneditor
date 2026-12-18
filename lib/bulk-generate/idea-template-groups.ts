/**
 * One template group per clip idea. Generate Ideas upserts these so each
 * moment is its own video (one group, that group's wrap template, that clip
 * on CLIP_SRC). Re-running updates existing idea groups in place and does not
 * delete user-made groups.
 */

import { uniqueGroupName } from "./assign-saved-template";
import { rowsFromLikedClips } from "./merge-data";
import { applyGroupMergeState } from "./merge-imports";
import {
	forgetDeletedGroupIds,
	resolveNestParentId,
	slotsForIdeaGroups,
	upsertGroup,
} from "./template-groups";
import { type ClipSpan, normalizeClipSpans, spansKey } from "./clip-spans";
import {
	type BulkGenerateConfig,
	emptyTemplateGroup,
	normalizeBulkGenerate,
	selectedGroup,
	type TemplateGroup,
} from "./types";

export const IDEA_GROUP_ID_PREFIX = "idea_";

export function ideaTemplateGroupId(
	fileId: string,
	startSec: number,
	endSec: number,
): string {
	const startMs = Math.round(startSec * 1000);
	const endMs = Math.round(endSec * 1000);
	return `${IDEA_GROUP_ID_PREFIX}${shortHash(fileId)}_${startMs}_${endMs}`;
}

export function isIdeaTemplateGroupId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(IDEA_GROUP_ID_PREFIX);
}

/** Server-minted groups a stale drawer PATCH must not drop. */
export function isServerMintedGroupId(id: string | null | undefined): boolean {
	return (
		isIdeaTemplateGroupId(id) ||
		(typeof id === "string" && id.startsWith("slice_"))
	);
}

export type ClipIdeaForGroup = {
	fileId: string;
	provider?: string;
	sourceName?: string;
	sourceUrl?: string;
	sourceId?: string;
	startSec: number;
	endSec: number;
	title?: string;
	text?: string;
	isFullVideo?: boolean;
	/** A joined idea's stretches in play order (clip-spans.ts); startSec/endSec are its body. */
	spans?: ClipSpan[];
};

/** The group id for an idea: a joined idea's also carries its spans, so it never collides with its body's own idea. */
export function ideaGroupIdFor(idea: ClipIdeaForGroup): string {
	const spans = normalizeClipSpans(idea.spans);
	const id = ideaTemplateGroupId(idea.fileId, idea.startSec, idea.endSec);
	if (!spans) return id;
	return `${id}_j${shortHash(spansKey(spans))}`;
}

export function addIdeaTemplateGroups(
	config: BulkGenerateConfig | null | undefined,
	ideas: ReadonlyArray<ClipIdeaForGroup>,
): BulkGenerateConfig {
	let next = normalizeBulkGenerate(config);
	const inherit = slotsForIdeaGroups(next);
	const usable = ideas.filter((idea) => {
		if (idea.isFullVideo) return true;
		return Number.isFinite(idea.endSec) && idea.endSec > idea.startSec;
	});
	if (!usable.length) return next;

	const maxOrder = Math.max(
		0,
		...(next.groups ?? []).map((g) => g.sortOrder ?? 0),
	);
	const existingById = new Map((next.groups ?? []).map((g) => [g.id, g]));
	let created = 0;
	for (const idea of usable) {
		const id = ideaGroupIdFor(idea);
		const prev = existingById.get(id);
		const spans = normalizeClipSpans(idea.spans);
		const clipId = `${idea.provider ?? "src"}:${idea.fileId}:${spans ? spansKey(spans) : `${Math.round(idea.startSec * 1000)}-${Math.round(idea.endSec * 1000)}`}`;
		const title =
			idea.title?.trim() ||
			`${idea.sourceName || "Clip"} — ${formatIdeaTime(idea.startSec)}`;
		const mergeData = rowsFromLikedClips(
			[
				{
					id: clipId,
					title,
					text: idea.text,
					startSec: idea.startSec,
					endSec: idea.endSec,
					provider: idea.provider,
					providerFileId: idea.fileId,
					sourceName: idea.sourceName,
					sourceUrl: idea.sourceUrl,
					sourceId: idea.sourceId,
					...(spans ? { spans } : {}),
				},
			],
			prev?.mergeData,
		);
		const templatesByRatio =
			prev && Object.values(prev.templatesByRatio ?? {}).some((v) => v?.trim())
				? prev.templatesByRatio
				: inherit;
		const parentId = resolveNestParentId(
			next,
			prev?.parentId ??
				(selectedGroup(next).kind === "folder"
					? selectedGroup(next).id
					: undefined),
			id,
		);
		const applied = applyGroupMergeState(prev ?? {}, { mergeData });
		const group: TemplateGroup = emptyTemplateGroup({
			...(prev ?? {}),
			id,
			name: prev?.name ?? uniqueGroupName(next, title),
			parentId,
			templatesByRatio,
			mergeData: applied.mergeData,
			mergeImports: applied.mergeImports,
			sortOrder: prev?.sortOrder ?? maxOrder + created + 1,
		});
		if (!prev) created += 1;
		next = upsertGroup(next, group, false);
		existingById.set(id, group);
	}
	return forgetDeletedGroupIds(
		next,
		usable.map((idea) => ideaGroupIdFor(idea)),
	);
}

function shortHash(value: string): string {
	let h = 0;
	for (let i = 0; i < value.length; i += 1) {
		h = (Math.imul(31, h) + value.charCodeAt(i)) | 0;
	}
	return Math.abs(h).toString(36);
}

function formatIdeaTime(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	const m = Math.floor(s / 60);
	return `${m}:${(s % 60).toString().padStart(2, "0")}`;
}
