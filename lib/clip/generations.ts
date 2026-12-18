/**
 * Match pipeline_queue rows to a clip idea: same source video + same segment.
 *
 * Queue rows from other pipelines (or other files) often share similar
 * timestamps; a 50% overlap test then inflates the "Generated (N)" count.
 * Identity is the source file (provider id, else URL) plus start/end within
 * a small slop. Prefer social_meta.gen_start_sec / gen_end_sec — those are
 * the original idea bounds — over start_sec / end_sec, which can be the
 * rendered output length (e.g. bulk-generate writes 0 → duration).
 */

/** Start and end may drift by this many seconds after word-boundary edits. */
export const CLIP_BOUNDS_SLOP_SEC = 1;

export interface ClipIdeaBounds {
	start_sec: number;
	end_sec: number;
	/** SourceFileForClipping.id / social_meta.source_ref.providerFileId */
	sourceFileId?: string | null;
	/** Direct URL of the source file, when no provider id is available. */
	sourceUrl?: string | null;
}

export interface ClipGenerationRow {
	start_sec: number;
	end_sec: number;
	template_id: string;
	reframe_ratio: string | null;
	clip_group_id: string | null;
	created_at: string;
	source_video_url?: string | null;
	providerFileId?: string | null;
	gen_start_sec?: number | null;
	gen_end_sec?: number | null;
}

export interface ClipGenerationRatio<T = unknown> {
	label: string;
	templateId: string;
	href: string;
	item?: T;
}

export interface ClipGenerationEntry<T = unknown> {
	date: string;
	ratios: ClipGenerationRatio<T>[];
}

/** Preferred display order for common aspect ratios; unknown ratios sort last. */
const RATIO_DISPLAY_ORDER = ["9:16", "4:5", "3:4", "1:1", "4:3", "16:9"];

export function ratioSortKey(ratio: string | null): number {
	if (!ratio) return RATIO_DISPLAY_ORDER.length + 1;
	const i = RATIO_DISPLAY_ORDER.indexOf(ratio);
	return i === -1 ? RATIO_DISPLAY_ORDER.length : i;
}

/** Strip signed-query / hash so the same file compares equal across sessions. */
export function normalizeMediaUrl(url?: string | null): string | null {
	if (!url) return null;
	const trimmed = url.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		return `${parsed.origin}${parsed.pathname}`;
	} catch {
		const bare = trimmed.split("#")[0]?.split("?")[0] ?? trimmed;
		return bare || null;
	}
}

/**
 * True when the queue row was produced from the same source file as the idea.
 * Requires a positive identity on both sides — time-only matches are rejected.
 */
export function generationUsedSource(
	clip: Pick<ClipIdeaBounds, "sourceFileId" | "sourceUrl">,
	row: Pick<ClipGenerationRow, "providerFileId" | "source_video_url">,
): boolean {
	const clipFileId = clip.sourceFileId?.trim() || null;
	const rowFileId = row.providerFileId?.trim() || null;
	if (clipFileId && rowFileId) return clipFileId === rowFileId;

	const clipUrl = normalizeMediaUrl(clip.sourceUrl);
	const rowUrl = normalizeMediaUrl(row.source_video_url);
	if (clipUrl && rowUrl) return clipUrl === rowUrl;

	return false;
}

/** Original idea bounds when recorded; otherwise the row's stored trim. */
export function rowClipBounds(row: Pick<
	ClipGenerationRow,
	"start_sec" | "end_sec" | "gen_start_sec" | "gen_end_sec"
>): { start: number; end: number } {
	if (
		row.gen_start_sec != null &&
		Number.isFinite(row.gen_start_sec) &&
		row.gen_end_sec != null &&
		Number.isFinite(row.gen_end_sec)
	) {
		return { start: row.gen_start_sec, end: row.gen_end_sec };
	}
	return { start: row.start_sec, end: row.end_sec };
}

export function sameClipBounds(
	clipStart: number,
	clipEnd: number,
	rowStart: number,
	rowEnd: number,
	slop = CLIP_BOUNDS_SLOP_SEC,
): boolean {
	return (
		Math.abs(clipStart - rowStart) <= slop && Math.abs(clipEnd - rowEnd) <= slop
	);
}

export function rowMatchesClipIdea(
	clip: ClipIdeaBounds,
	row: ClipGenerationRow,
): boolean {
	if (!generationUsedSource(clip, row)) return false;
	const bounds = rowClipBounds(row);
	return sameClipBounds(clip.start_sec, clip.end_sec, bounds.start, bounds.end);
}

/**
 * Group matching queue rows into generations (clip_group_id, else template_id).
 * Each generation lists its aspect-ratio editor links.
 */
export function buildClipGenerations<T>(
	clip: ClipIdeaBounds,
	rows: ClipGenerationRow[],
	editorPrefix: string,
	reviewItemsByTemplateId?: Map<string, T>,
): ClipGenerationEntry<T>[] {
	if (clip.end_sec <= clip.start_sec) return [];

	const groups = new Map<string, { date: string; ratios: Map<string, string> }>();

	for (const row of rows) {
		if (!rowMatchesClipIdea(clip, row)) continue;

		const groupKey = row.clip_group_id ?? row.template_id;
		const existing = groups.get(groupKey);
		const ratioKey = row.reframe_ratio ?? "video";
		if (existing) {
			if (!existing.ratios.has(ratioKey)) existing.ratios.set(ratioKey, row.template_id);
			if (row.created_at < existing.date) existing.date = row.created_at;
		} else {
			groups.set(groupKey, {
				date: row.created_at,
				ratios: new Map([[ratioKey, row.template_id]]),
			});
		}
	}

	return Array.from(groups.values())
		.map((g) => ({
			date: g.date,
			ratios: Array.from(g.ratios, ([label, templateId]) => ({
				label: label === "video" ? "Video" : label,
				templateId,
				href: `${editorPrefix}/${templateId}`,
				item: reviewItemsByTemplateId?.get(templateId),
			})).sort(
				(a, b) =>
					ratioSortKey(a.label === "Video" ? null : a.label) -
					ratioSortKey(b.label === "Video" ? null : b.label),
			),
		}))
		.sort((a, b) => (a.date < b.date ? 1 : -1));
}
