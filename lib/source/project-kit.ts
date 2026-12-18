/**
 * A pipeline's source kit: the files, avatars, objects, voices, sets
 * and brand guide it generates from. All of it lives in the pipeline's own
 * `generation_settings` (`selectedFiles`, `avatars.avatarIds`,
 * `objectIds`, `voiceIds`, `setIds`, `brandGuide`).
 *
 * Until 2026-11-20 part of a kit could sit on a project attached to the
 * pipeline and was merged in at read time. Those
 * parts were written into each pipeline and the link removed; to reuse a kit,
 * duplicate the pipeline (lib/pipeline/duplicate.ts). The file keeps its name
 * until the rest of projects is removed.
 *
 * Avatar *policy* (requireInEveryVideo / requirePresence / uniqueness) and
 * object policy (requireInEveryVideo / requirePresence) are not part of the kit.
 */

import type { SourcePart } from "@/lib/bulk-generate/source-parts";
import {
	type BrandGuide,
	EMPTY_BRAND_GUIDE,
	parseBrandGuide,
} from "@/lib/pipeline/brand-guide";
import {
	normalizeSelectedFilesRecord,
	selectedFileCompositeKey,
} from "@/lib/pipeline/selected-files";

/**
 * Minimum shape of a selected source file — the structural subset of the
 * editor's `SelectedFile` that the kit rules need. Kept without an index
 * signature so a `Record<string, SelectedFile>` assigns straight into it.
 */
export interface SourceKitFile {
	fileId: string;
	sourceId: string;
	provider: string;
	name?: string;
	url?: string;
	contentType?: string;
	/** Chunk manifest for sources uploaded in parts; carried through untouched. */
	parts?: SourcePart[];
	totalDurationSec?: number;
}

export type SourceKitFiles = Record<string, SourceKitFile>;

/** A pipeline's kit, as read from its `generation_settings`. */
export interface ProjectSourceKit {
	selectedFiles: SourceKitFiles;
	avatarIds: string[];
	objectIds: string[];
	voiceIds: string[];
	setIds: string[];
	brandGuide: BrandGuide;
}

export type PipelineSourceKitExtras = ProjectSourceKit;

/** The kit generation consumes. */
export type EffectiveSourceKit = ProjectSourceKit;

export const EMPTY_PROJECT_SOURCE_KIT: ProjectSourceKit = {
	selectedFiles: {},
	avatarIds: [],
	objectIds: [],
	voiceIds: [],
	setIds: [],
	brandGuide: { ...EMPTY_BRAND_GUIDE },
};

/** Trimmed, de-duplicated string ids in first-seen order. */
export function parseIdList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const id = item.trim();
		if (!id || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return out;
}

/** Union of id lists, keeping first-seen order. */
export function mergeIdLists(
	...lists: (string[] | undefined | null)[]
): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const list of lists) {
		for (const id of list ?? []) {
			const trimmed = id?.trim();
			if (!trimmed || seen.has(trimmed)) continue;
			seen.add(trimmed);
			out.push(trimmed);
		}
	}
	return out;
}

/**
 * Read a pipeline's `generation_settings` into its kit. Avatar ids stay
 * nested under `avatars` (where `pipeline_set_avatars` already writes them);
 * objects and voices use flat `objectIds` / `voiceIds`. Object *policy*
 * (`generation_settings.objects`) is pipeline-only and is not part of the kit.
 */
export function parsePipelineSourceKitExtras(
	generationSettings: Record<string, unknown> | null | undefined,
): PipelineSourceKitExtras {
	const gs = generationSettings ?? {};
	const avatars = (gs.avatars ?? {}) as Record<string, unknown>;
	return {
		selectedFiles: normalizeSelectedFilesRecord(
			gs.selectedFiles as SourceKitFiles | undefined,
		),
		avatarIds: parseIdList(avatars.avatarIds),
		objectIds: parseIdList(gs.objectIds),
		voiceIds: parseIdList(gs.voiceIds),
		setIds: parseIdList(gs.setIds),
		brandGuide: parseBrandGuide(gs.brandGuide),
	};
}

/** The kit a pipeline generates from: what its settings say, nothing else. */
export function effectiveSourceKit(
	generationSettings: Record<string, unknown> | null | undefined,
): EffectiveSourceKit {
	return parsePipelineSourceKitExtras(generationSettings);
}

/** Composite key for a file, for callers that only hold the raw ids. */
export function sourceKitFileKey(file: SourceKitFile): string {
	return selectedFileCompositeKey(file.sourceId, file.fileId);
}

/**
 * Give every file a `name`, which the editor's own `SelectedFile` requires but
 * a kit row may have been persisted without.
 */
export function withFileNames<T extends SourceKitFile>(
	files: Record<string, T>,
): Record<string, T & { name: string }> {
	const out: Record<string, T & { name: string }> = {};
	for (const [key, file] of Object.entries(files)) {
		out[key] = { ...file, name: file.name ?? file.fileId };
	}
	return out;
}
