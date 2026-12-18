/**
 * Carve gathered sources into one-video slices: chapters, RSS items, not footage
 * windows (those come from clip_generate_ideas). Cap with brandIdeasPerRun.
 */

import { chunkText } from "./chunk-text";
import type {
	PipelineAgentSettings,
	PlannerGathered,
	PlannerTextBlock,
	TeachingForm,
} from "./types";
import { type ChapterUnit, pickWatchableIdeas } from "./watchable-ideas";

export const SLICE_GROUP_ID_PREFIX = "slice_";

export function isSliceGroupId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(SLICE_GROUP_ID_PREFIX);
}

export type SourceSlice = {
	/** plannedItemIds key — next wake skips these. */
	id: string;
	groupId: string;
	groupName: string;
	kind: "rss" | "pdf" | "text" | "photos" | "website";
	title: string;
	text: string;
	enclosureUrl?: string;
	imageUrls?: string[];
	teachingForm: TeachingForm;
	sourceFolderName?: string;
};

function shortHash(value: string): string {
	let h = 0;
	for (let i = 0; i < value.length; i += 1) {
		h = (Math.imul(31, h) + value.charCodeAt(i)) | 0;
	}
	return Math.abs(h).toString(36);
}

export function sliceGroupId(sourceId: string, index: number): string {
	return `${SLICE_GROUP_ID_PREFIX}${shortHash(sourceId)}_${index}`;
}

/** Heading-aware split, else ~800–1400 char chunks. */
export function chapterSlices(
	text: string,
	title: string,
): Array<{ title: string; text: string }> {
	const plain = (text || "").replace(/\r\n/g, "\n").trim();
	if (!plain) return [];
	const headingSplits = plain.split(/\n(?=#{1,3}\s+\S)/);
	if (headingSplits.length > 1 && headingSplits.some((p) => p.length > 80)) {
		return headingSplits
			.map((part) => {
				const lines = part.trim().split("\n");
				const head = lines[0]?.replace(/^#+\s+/, "").trim() || title;
				const body = lines.slice(1).join("\n").trim() || part.trim();
				return { title: head.slice(0, 120), text: body };
			})
			.filter((p) => p.text.length > 40);
	}
	const chunks = chunkText(plain, 1200);
	if (chunks.length <= 1) {
		return [
			{ title: title.slice(0, 120) || "Untitled", text: chunks[0] ?? plain },
		];
	}
	return chunks.map((chunk, i) => ({
		title: `${title.slice(0, 80) || "Chapter"} ${i + 1}`,
		text: chunk,
	}));
}

function documentTreatment(
	agent: Pick<PipelineAgentSettings, "documentTreatment"> | undefined,
	block: PlannerTextBlock,
): TeachingForm {
	if (block.enclosureUrl) return "clip_wrap";
	return agent?.documentTreatment === "storyline"
		? "talking_avatar"
		: "slideshow";
}

export function slicePlannerSources(
	gathered: PlannerGathered,
	agent: Pick<
		PipelineAgentSettings,
		"brandIdeasPerRun" | "ideasPerRun" | "plannedItemIds" | "documentTreatment"
	>,
	opts?: { existingGroupIds?: readonly string[] },
): { slices: SourceSlice[]; nextPlannedIds: string[] } {
	const planned = new Set(agent.plannedItemIds ?? []);
	const cap = Math.max(
		0,
		typeof agent.brandIdeasPerRun === "number"
			? agent.brandIdeasPerRun
			: (agent.ideasPerRun ?? 0),
	);
	const slices: SourceSlice[] = [];
	if (cap <= 0) {
		return { slices, nextPlannedIds: [...planned] };
	}

	const rss = gathered.blocks.filter((b) => b.kind === "rss");
	for (const block of rss) {
		if (slices.length >= cap) break;
		if (planned.has(block.id)) continue;
		slices.push({
			id: block.id,
			groupId: sliceGroupId(block.id, 0),
			groupName: block.title.slice(0, 120) || "RSS item",
			kind: "rss",
			title: block.title.slice(0, 120) || "Untitled",
			text: block.text,
			enclosureUrl: block.enclosureUrl,
			imageUrls: block.imageUrls,
			teachingForm: documentTreatment(agent, block),
			sourceFolderName: block.title.slice(0, 80) || "RSS",
		});
	}

	const websites = gathered.blocks.filter((b) => b.kind === "website");
	for (const block of websites) {
		if (slices.length >= cap) break;
		if (block.enclosureUrl) {
			if (planned.has(block.id)) continue;
			slices.push({
				id: block.id,
				groupId: sliceGroupId(block.id, 0),
				groupName: block.title.slice(0, 120) || "Web page",
				kind: "website",
				title: block.title.slice(0, 120) || "Untitled",
				text: block.text,
				enclosureUrl: block.enclosureUrl,
				imageUrls: block.imageUrls,
				teachingForm: documentTreatment(agent, block),
				sourceFolderName: block.title.slice(0, 80) || "Website",
			});
			continue;
		}
		const parts = chapterSlices(block.text, block.title);
		const chapters =
			parts.length > 0
				? parts
				: block.imageUrls?.length
					? [
							{
								title: block.title.slice(0, 120) || "Web page",
								text: block.title || block.text,
							},
						]
					: [];
		chapters.forEach((chapter, i) => {
			if (slices.length >= cap) return;
			const chapterId = `${block.id}#${i}`;
			if (planned.has(chapterId) || planned.has(block.id)) return;
			slices.push({
				id: chapterId,
				groupId: sliceGroupId(chapterId, 0),
				groupName:
					chapter.title.slice(0, 120) ||
					block.title.slice(0, 120) ||
					"Web page",
				kind: "website",
				title: chapter.title.slice(0, 120) || "Untitled",
				text: chapter.text,
				imageUrls: block.imageUrls,
				teachingForm: documentTreatment(agent, block),
				sourceFolderName: block.title.slice(0, 80) || "Website",
			});
		});
	}

	const docs = gathered.blocks.filter(
		(b) => b.kind === "pdf" || b.kind === "text" || b.kind === "photos",
	);
	const chapters: ChapterUnit[] = [];
	for (const block of docs) {
		const parts = chapterSlices(block.text, block.title);
		parts.forEach((chapter, i) => {
			chapters.push({
				chapterId: `${block.id}#${i}`,
				sourceId: block.id,
				index: i,
				title: chapter.title,
				text: chapter.text,
				imageUrls: block.imageUrls,
				kind:
					block.kind === "photos"
						? "photos"
						: block.kind === "pdf"
							? "pdf"
							: "text",
			});
		});
	}
	const remaining = cap - slices.length;
	const { ideas, nextPlannedIds } = pickWatchableIdeas({
		chapters,
		cap: remaining,
		plannedItemIds: [...planned, ...slices.map((s) => s.id)],
		existingGroupIds: opts?.existingGroupIds,
		groupIdFor: (ideaId) => sliceGroupId(ideaId, 0),
	});
	for (const idea of ideas) {
		const formBlock = docs.find((b) =>
			idea.chapterIds.some((id) => id.startsWith(`${b.id}#`)),
		);
		const folderTitle =
			formBlock?.title.slice(0, 80) || idea.title.slice(0, 80);
		slices.push({
			id: idea.id,
			groupId: sliceGroupId(idea.id, 0),
			groupName: idea.groupName,
			kind: idea.kind,
			title: idea.title,
			text: idea.text,
			imageUrls: idea.imageUrls,
			teachingForm: documentTreatment(
				agent,
				formBlock ??
					docs[0] ?? {
						id: idea.id,
						kind: "text",
						title: idea.title,
						text: idea.text,
					},
			),
			sourceFolderName:
				idea.kind === "photos" ? `Photos · ${folderTitle}` : folderTitle,
		});
	}

	return {
		slices,
		nextPlannedIds,
	};
}
