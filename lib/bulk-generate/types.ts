/**
 * Shared types for the Bulk Generate feature: the vertical planner spec and the
 * persisted config that rides inside a pipeline's `generation_settings`.
 */

// Type-only import (erased at build) — reuse the pipeline's reframe/aspect-ratio
// model so Bulk Generate shares the exact same shape.
import type { ReframeSettings } from "@/lib/pipeline/pipeline-settings";
import type { ComposeScene } from "@/lib/template/components/types";
import type { ClipMatchSettings, MergeData } from "./merge-data";
import {
	composeMergeData,
	ensureGroupMergeImports,
	type MergeImport,
} from "./merge-imports";
import {
	firstVideoInTreeOrder,
	isFolder,
	sanitizeAndReindexGroups,
} from "./template-group-tree";

export type { ReframeSettings, ClipMatchSettings, MergeData, MergeImport };
export type { TemplateGroupKind } from "./template-group-tree";

/**
 * One “video” in every size we care about, or an optional folder that nests
 * other groups. At most one template per ratio on a video group.
 * A pipeline can have many of these; generate uses `selectedGroupId`.
 */
export interface TemplateGroup {
	id: string;
	name: string;
	/** Sibling-local display / generate order. */
	sortOrder?: number;
	/** Missing / `"video"` is a leaf. `"folder"` organizes children. */
	kind?: import("./template-group-tree").TemplateGroupKind;
	/** Missing / null is root. Must point at a folder when set. */
	parentId?: string | null;
	/** One template id per ratio id (`"9:16"`). Empty values are unassigned slots. */
	templatesByRatio: Record<string, string>;
	mergeData?: MergeData;
	/** History of CSV / JSON / ingest / manual supplies. Source of truth for rows. */
	mergeImports?: MergeImport[];
	clipMatch?: ClipMatchSettings;
	defaultMergeFields?: string[];
	/**
	 * Per-row webhook for this group. When unset, generate falls back to the
	 * pipeline-wide {@link BulkGenerateConfig.apiExport}.
	 */
	apiExport?: ApiExportConfig;
	/**
	 * Secret on the group's ingest URL so Zapier/Make can POST rows without a
	 * login. Minted on first open of Merge fields; regenerating revokes the old URL.
	 */
	ingestToken?: string;
	/**
	 * Shared template-component scene list for sibling-ratio compose. When set,
	 * adding or auto-updating a size rebuilds that master from these scenes.
	 */
	componentScenes?: ComposeScene[];
	/**
	 * Per-size auto-update. Missing keys default **false** so existing groups
	 * are not rebuilt on the next save. Newly adapted / composed siblings set
	 * `autoUpdate: true`.
	 */
	ratioSync?: Record<string, { autoUpdate: boolean }>;
	/** Last composeGroupIfEmpty failure — shown on the group card. */
	composeError?: string;
}

/** True only when this size opted in. Missing `ratioSync` entry = grandfather off. */
export function ratioAutoUpdate(
	group: Pick<TemplateGroup, "ratioSync"> | null | undefined,
	ratioId: string,
): boolean {
	const id = ratioId.trim();
	if (!id) return false;
	return group?.ratioSync?.[id]?.autoUpdate === true;
}

export function coerceComponentScenes(
	raw: unknown,
): ComposeScene[] | undefined {
	if (!Array.isArray(raw) || raw.length === 0) return undefined;
	const scenes: ComposeScene[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		if (typeof r.kind !== "string" || !r.kind.trim()) continue;
		const values: Record<string, string | string[]> = {};
		if (r.values && typeof r.values === "object" && !Array.isArray(r.values)) {
			for (const [key, val] of Object.entries(
				r.values as Record<string, unknown>,
			)) {
				if (typeof val === "string") values[key] = val;
				else if (
					Array.isArray(val) &&
					val.every((x) => typeof x === "string")
				) {
					values[key] = val as string[];
				}
			}
		}
		const scene: ComposeScene = { kind: r.kind.trim(), values };
		if (typeof r.duration === "number" && Number.isFinite(r.duration)) {
			scene.duration = r.duration;
		}
		if (r.motion && typeof r.motion === "object" && !Array.isArray(r.motion)) {
			scene.motion = r.motion as ComposeScene["motion"];
		}
		if (r.expand && typeof r.expand === "object" && !Array.isArray(r.expand)) {
			scene.expand = r.expand as ComposeScene["expand"];
		}
		if (typeof r.sourceRatio === "string" && r.sourceRatio.trim()) {
			scene.sourceRatio = r.sourceRatio.trim();
		}
		scenes.push(scene);
	}
	return scenes.length ? scenes : undefined;
}

export function coerceRatioSync(
	raw: unknown,
): Record<string, { autoUpdate: boolean }> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, { autoUpdate: boolean }> = {};
	for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
		const ratio = key.trim();
		if (!ratio || !val || typeof val !== "object" || Array.isArray(val))
			continue;
		const flag = val as Record<string, unknown>;
		if (typeof flag.autoUpdate !== "boolean") continue;
		out[ratio] = { autoUpdate: flag.autoUpdate };
	}
	return Object.keys(out).length ? out : undefined;
}

/**
 * Where in-table uploads land: a folder the user picked in Sources.
 *
 * Structurally the editor's `LibraryFolderPick`, restated here so the persisted
 * settings type does not drag a UI module into the server bundle.
 */
export interface MergeUploadFolder {
	provider: "HighLevel" | "SharedStorage";
	sourceId: string;
	sourceName: string;
	/** Empty or `"0"` is that source's root. */
	folderId: string;
	folderName: string;
}

export type TimingMode = "absolute" | "relative";

/**
 * How a template's media is fitted into a reframed output:
 * - "inherit"   → use the global reframe settings (Force Zoom Out vs face-track)
 * - "zoomOut"   → contain (letterbox, never crop this template)
 * - "faceTrack" → cover (crop-to-fill)
 */
export type ReframeMode = "inherit" | "zoomOut" | "faceTrack";

/** Per-ratio override for a single planner slide. */
export interface RatioOverride {
	mode?: ReframeMode;
	/** Uniform scale applied to the template's clips for this ratio (1 = none). */
	scale?: number;
	/** Composition nudge (fractions of the canvas) for this ratio. */
	offsetX?: number;
	offsetY?: number;
}

/**
 * One planned element in the vertical planner. Mirrors the timeline-authoring
 * shape used by the planner UI. Each slide references an OpenReel template by id
 * and carries the merge fields it expects from the CSV.
 */
export interface PlannerSlide {
	id: string;
	/** Referenced OpenReel (shotstack) template id. */
	templateId: string;
	title: string;
	/**
	 * Element kind. Regular content slides omit this (treated as "template").
	 * A "caption" slide is the auto-managed, full-length caption track added when
	 * pipeline-wide Captions are enabled: it references a caption-only template
	 * (a single rich-caption clip) that is stretched to the full combined
	 * duration at generation time, and whose per-ratio position is edited in the
	 * OpenReel editor via the dedicated per-ratio templates.
	 *
	 * A "presenter" slide is the auto-managed AI-presenter overlay added when the
	 * pipeline-wide AI presenter is enabled: it references a presenter-only
	 * template (a single positioned/sized avatar or talking-object overlay clip)
	 * and, at generation time, is replaced per row by a freshly baked avatar that
	 * lip-syncs the row's transcript. It lives on its own dedicated track (never
	 * the caption track 0) so the two auto-managed overlays never collide.
	 *
	 * A "clip" slide is a first-class source-footage band on the timeline. It
	 * carries the trimmed clip footage (reframed per output ratio) and its length
	 * resolves at generation time from that footage. Two `clipMode`s:
	 *   - "placeholder": filled per output by the run's current item (fan-out over
	 *     the selected liked clips, or per CSV row via `csvSrcKeys`).
	 *   - "pinned": a specific `pinnedClip` segment (same footage across outputs),
	 *     e.g. a fixed brand intro/outro clip concatenated around the placeholder.
	 * Multiple clip bands are concatenated in `startTime` order along the sequence
	 * lane. Captions / presenter / overlay slides composite on top.
	 */
	kind?: "template" | "caption" | "presenter" | "clip";
	/**
	 * How this slide is laid out on the timeline:
	 *   - "overlay"  (default): concurrent — layered above the sequence lane at
	 *     its own `startTime`/`track` (the classic behavior).
	 *   - "sequence": part of the main lane — laid end-to-end (in `startTime`
	 *     order) with the clip bands, so intros/outros play before/after the clip.
	 * Existing slides omit this and are treated as "overlay" for back-compat.
	 */
	placement?: "overlay" | "sequence";
	/**
	 * For clip slides: whether the footage is a per-output placeholder (fan-out)
	 * or a fixed pinned segment. Defaults to "placeholder".
	 */
	clipMode?: "placeholder" | "pinned";
	/**
	 * For a pinned clip slide: the specific source + window to reframe and
	 * concatenate. Also the fallback footage for a CSV-mode band when a row lacks
	 * its `csvSrcKeys` columns.
	 */
	pinnedClip?: {
		provider?: string;
		fileId?: string;
		sourceUrl?: string;
		startSec: number;
		endSec: number;
		title?: string;
	};
	/**
	 * For a clip band in CSV mode: which CSV column names supply this band's
	 * per-row footage URL + start/end. Defaults to CLIP_SRC / CLIP_START /
	 * CLIP_END (suffixed per band when a plan has multiple clip bands). A row
	 * without these columns falls back to `pinnedClip`.
	 */
	csvSrcKeys?: { src: string; start: string; end: string };
	/**
	 * For overlay slides: how the overlay is positioned on the timeline.
	 *   - "composition" (default): spans / starts within the whole composition at
	 *     its own `startTime`/`startOffset`.
	 *   - "clip": offset by the first clip band's start so it rides only over the
	 *     footage.
	 *   - "end": anchored to the END of the composition — it begins `fromEndSec`
	 *     seconds before the composition ends (an outro/CTA that plays over the
	 *     tail, e.g. the last 5 seconds). See `fromEndSec`.
	 * Ignored for sequence slides.
	 */
	overlayAnchor?: "composition" | "clip" | "end";
	/**
	 * For an end-anchored overlay (`overlayAnchor: "end"`): how many seconds
	 * before the composition end the overlay begins. Defaults to the slide's
	 * `minDuration` (so it fills exactly the tail). Resolved to a concrete
	 * `start` at generation time — Shotstack has no native "start X from end"
	 * keyword and our in-browser renderer needs concrete times either way.
	 */
	fromEndSec?: number;
	/** Zero-based track/column index in the planner. */
	track: number;
	repeats: boolean;
	minRepeats: number;
	maxRepeats: number;
	/** Comma-separated merge field keys expected from the CSV. */
	mergeFields: string;
	timingMode: TimingMode;
	startTime: number;
	minDuration: number;
	maxDuration: number;
	startOffset?: number;
	endOffset?: number;
	/** Default reframe behavior for this template's media (defaults to "inherit"). */
	reframeMode?: ReframeMode;
	/** Per-ratio overrides keyed by ratio id (e.g. "9:16"). */
	ratioOverrides?: Record<string, RatioOverride>;
	/**
	 * Per-ratio dedicated template ids keyed by ratio id (e.g. "9:16"). When a
	 * ratio has its own template here, generation uses that template's edit as-is
	 * (already laid out + sized for the ratio) instead of applying reframe
	 * transforms to `templateId`. Created on demand when the user edits a ratio.
	 */
	ratioTemplates?: Record<string, string>;
}

/** Default CSV column names a clip band reads its per-row footage from. */
export const DEFAULT_CLIP_CSV_KEYS = {
	src: "CLIP_SRC",
	start: "CLIP_START",
	end: "CLIP_END",
} as const;

/**
 * Resolve the CSV column names a clip band reads from: its explicit `csvSrcKeys`
 * when set, otherwise the defaults suffixed by `bandIndex` (1-based) when a plan
 * has more than one clip band, so multiple bands map to distinct columns
 * (CLIP_SRC, CLIP_SRC_2, ...). `bandIndex` 0 uses the unsuffixed defaults.
 */
export function resolveClipCsvKeys(
	slide: PlannerSlide,
	bandIndex: number,
): { src: string; start: string; end: string } {
	if (slide.csvSrcKeys) return slide.csvSrcKeys;
	const suffix = bandIndex > 0 ? `_${bandIndex + 1}` : "";
	return {
		src: `${DEFAULT_CLIP_CSV_KEYS.src}${suffix}`,
		start: `${DEFAULT_CLIP_CSV_KEYS.start}${suffix}`,
		end: `${DEFAULT_CLIP_CSV_KEYS.end}${suffix}`,
	};
}

/**
 * Resolve which template id to use for a slide at a given ratio: the dedicated
 * per-ratio template when present, otherwise the base template (which generation
 * reframes with transforms as a fallback). Omitting `ratioId` returns the base.
 */
export function resolveSlideTemplateId(
	slide: PlannerSlide,
	ratioId?: string,
): string {
	if (ratioId) {
		const dedicated = slide.ratioTemplates?.[ratioId];
		if (dedicated) return dedicated;
	}
	return slide.templateId;
}

/** True when the slide has a dedicated (already laid-out) template for this ratio. */
export function hasDedicatedRatioTemplate(
	slide: PlannerSlide,
	ratioId?: string,
): boolean {
	return !!(ratioId && slide.ratioTemplates?.[ratioId]);
}

/**
 * Configuration for posting finished merge rows to an external webhook / API
 * (e.g. a make.com or Zapier catch hook). One POST per row, after every size
 * in the group has a video URL — `videos` is `{ "9:16": url, "16:9": url }`.
 */
export interface ApiExportConfig {
	enabled: boolean;
	/** Destination URL that each per-row JSON payload is POSTed to. */
	endpointUrl: string;
	/** Which field keys to include in the JSON payload (see OUTPUT_FIELD_KEYS). */
	fields: string[];
	/** Route the POST through our own server to bypass browser CORS. Off by default. */
	useServerProxy?: boolean;
}

export function emptyApiExport(): ApiExportConfig {
	return { enabled: false, endpointUrl: "", fields: [], useServerProxy: false };
}

/** Coerce persisted JSON into an {@link ApiExportConfig}, or omit junk. */
export function coerceApiExport(raw: unknown): ApiExportConfig | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	const endpointUrl = typeof r.endpointUrl === "string" ? r.endpointUrl : "";
	return {
		enabled: !!r.enabled && endpointUrl.trim().length > 0,
		endpointUrl,
		fields: Array.isArray(r.fields)
			? r.fields.filter((f): f is string => typeof f === "string")
			: [],
		useServerProxy: r.useServerProxy === true,
	};
}

/**
 * @deprecated Generate has one input: the Merge Data table. Liked clips are a
 * palette you match onto its rows (`clipMatch`), not a parallel mode. Kept so
 * older saved settings still parse.
 */
export type BulkGenerateInputMode = "csv" | "clips";

/** Persisted Bulk Generate configuration (stored in generation_settings). */
export interface BulkGenerateConfig {
	/**
	 * Named template groups. Each is one video in every size (one template per
	 * ratio). Generate uses {@link selectedGroupId}. Older pipelines have no
	 * `groups` — {@link normalizeBulkGenerate} wraps root `templatesByRatio` +
	 * `mergeData` into the first group on read.
	 */
	groups?: TemplateGroup[];
	/** Which group generate and the Generate tab edit. */
	selectedGroupId?: string;
	/**
	 * @deprecated Root copy of the selected group's map. Still read on migrate;
	 * new writes go on `groups[].templatesByRatio`.
	 */
	templatesByRatio?: Record<string, string>;
	/**
	 * @deprecated Root copy of the selected group's table. Still read on migrate;
	 * new writes go on `groups[].mergeData`.
	 */
	mergeData?: MergeData;
	/**
	 * @deprecated Root copy is not stored. Group history lives on
	 * `groups[].mergeImports`. Accepted on a Generate-section patch.
	 */
	mergeImports?: MergeImport[];
	/** How liked clips are matched onto those rows (pin / index / multiply). */
	clipMatch?: ClipMatchSettings;
	/** Where in-table media uploads land, so a cell can hold a real URL. */
	mergeUploadFolder?: MergeUploadFolder;
	/**
	 * @deprecated Planner track count. Nothing reads it; the Generate tab has no
	 * second timeline.
	 */
	trackCount?: number;
	/**
	 * @deprecated Planner slides. Left in the JSON of existing pipelines but never
	 * run — generate requires `templatesByRatio`.
	 */
	slides?: PlannerSlide[];
	/**
	 * @deprecated There is one input (the Merge Data table). Rejected on write.
	 */
	inputMode?: BulkGenerateInputMode;
	/**
	 * Aspect-ratio / resize settings (same model as the pipeline's reframe). When
	 * enabled with one or more target ratios, generation produces one combined
	 * template per selected ratio per CSV row. Optional for backward compat.
	 */
	reframe?: ReframeSettings;
	/**
	 * Merge-field keys that are always present as CSV columns and always available
	 * as pass-through values in the results CSV / API payload, whether or not any
	 * template actually uses them. Seeded from DEFAULT_DEFAULT_MERGE_FIELDS.
	 */
	defaultMergeFields?: string[];
	/**
	 * @deprecated Write alias for `reframe.targetRatios`. Generate no longer
	 * keeps a separate "export subset" — every selected target ratio is rendered.
	 * Incoming MCP writes are folded into `reframe.targetRatios` and dropped.
	 */
	exportRatios?: string[];
	/**
	 * Pipeline-wide webhook fallback. A group's own `apiExport` wins when set.
	 */
	apiExport?: ApiExportConfig;
	/**
	 * Group ids that were deleted. A stale tab's save listing one does not bring
	 * it back (see `mergeBulkGeneratePatch`).
	 */
	deletedGroupIds?: string[];
	/**
	 * On a save only, never stored: deleted ids this tab knowingly brought back.
	 * Any other listed id on `deletedGroupIds` is a stale tab's copy and stays gone.
	 */
	restoredGroupIds?: string[];
	/**
	 * Video group whose `templatesByRatio` new `idea_*` groups copy.
	 * Optional. Missing / a deleted or folder id is treated as unset.
	 */
	masterGroupId?: string | null;
	/**
	 * Template ids whose finished renders may play on a plan. Missing or empty
	 * means none of them are viewable. Each id is turned on by itself.
	 */
	visibleRenderTemplateIds?: string[];
}

/** Default always-present merge fields for CRM-style personalization. */
export const DEFAULT_DEFAULT_MERGE_FIELDS = [
	"FIRST_NAME",
	"LAST_NAME",
	"EMAIL",
	"ID",
];

/**
 * Special (non-merge) output keys available to the results CSV and webhook
 * payload. These are populated from the generation/render output rather than
 * from the source CSV row.
 */
export const OUTPUT_FIELD_KEYS = {
	videoUrl: "VIDEO_URL",
	ratio: "RATIO",
	templateId: "TEMPLATE_ID",
	rowIndex: "ROW_INDEX",
	pipelineName: "PIPELINE_NAME",
} as const;

export const DEFAULT_GROUP_ID = "default";

export function emptyTemplateGroup(
	overrides: Partial<TemplateGroup> = {},
): TemplateGroup {
	const kind = overrides.kind === "folder" ? "folder" : "video";
	const parentId =
		typeof overrides.parentId === "string" && overrides.parentId.trim()
			? overrides.parentId.trim()
			: undefined;
	if (kind === "folder") {
		return {
			id: overrides.id ?? DEFAULT_GROUP_ID,
			name: overrides.name ?? "Untitled",
			...(typeof overrides.sortOrder === "number"
				? { sortOrder: overrides.sortOrder }
				: {}),
			kind: "folder",
			...(parentId ? { parentId } : {}),
			templatesByRatio: {},
		};
	}
	return {
		id: overrides.id ?? DEFAULT_GROUP_ID,
		name: overrides.name ?? "Default",
		...(typeof overrides.sortOrder === "number"
			? { sortOrder: overrides.sortOrder }
			: {}),
		kind: "video",
		...(parentId ? { parentId } : {}),
		templatesByRatio: { ...(overrides.templatesByRatio ?? {}) },
		mergeData: overrides.mergeData ?? { rows: [] },
		...(Array.isArray(overrides.mergeImports)
			? { mergeImports: overrides.mergeImports }
			: {}),
		clipMatch: overrides.clipMatch ?? { expand: "rows" },
		defaultMergeFields: overrides.defaultMergeFields ?? [
			...DEFAULT_DEFAULT_MERGE_FIELDS,
		],
		...(overrides.apiExport
			? { apiExport: coerceApiExport(overrides.apiExport) }
			: {}),
		...(typeof overrides.ingestToken === "string" &&
		overrides.ingestToken.trim()
			? { ingestToken: overrides.ingestToken.trim() }
			: {}),
		...(overrides.componentScenes?.length
			? { componentScenes: overrides.componentScenes }
			: {}),
		...(overrides.ratioSync && Object.keys(overrides.ratioSync).length
			? { ratioSync: { ...overrides.ratioSync } }
			: {}),
		...(typeof overrides.composeError === "string" &&
		overrides.composeError.trim()
			? { composeError: overrides.composeError.trim() }
			: {}),
	};
}

export const DEFAULT_BULK_GENERATE: BulkGenerateConfig = {
	groups: [emptyTemplateGroup()],
	selectedGroupId: DEFAULT_GROUP_ID,
	templatesByRatio: {},
	mergeData: { rows: [] },
	clipMatch: { expand: "rows" },
	defaultMergeFields: [...DEFAULT_DEFAULT_MERGE_FIELDS],
};

/**
 * Ratios on the selected group that still need a template.
 *
 * The selected group's assigned keys *are* the run — pipeline
 * `reframe.targetRatios` is ignored so a 16:9-only VSL is not refused for
 * a leftover 9:16 on the pipeline. An empty group reports `"none"`.
 */
export function missingRatioTemplates(
	config: BulkGenerateConfig | null | undefined,
): string[] {
	const group = selectedGroup(config);
	const assigned = Object.entries(group.templatesByRatio).filter(
		([, id]) => typeof id === "string" && id.trim().length > 0,
	);
	if (assigned.length === 0) return ["none"];
	return assigned.filter(([, id]) => !id.trim()).map(([ratio]) => ratio);
}

/** Every ratio on the selected group that has a template. */
export function assignedRatios(
	config: BulkGenerateConfig | null | undefined,
): Array<{ ratioId: string; templateId: string }> {
	const group = selectedGroup(config);
	return Object.entries(group.templatesByRatio)
		.filter(([, id]) => typeof id === "string" && id.trim().length > 0)
		.map(([ratioId, templateId]) => ({
			ratioId,
			templateId: templateId.trim(),
		}));
}

/** The group generate and the Generate tab edit. Always returns a group. */
export function selectedGroup(
	config: BulkGenerateConfig | null | undefined,
): TemplateGroup {
	const normalized = normalizeBulkGenerate(config);
	const id = normalized.selectedGroupId;
	const found = (normalized.groups ?? []).find((g) => g.id === id);
	return (
		found ??
		firstVideoInTreeOrder(normalized.groups ?? []) ??
		normalized.groups?.[0] ??
		emptyTemplateGroup()
	);
}

/**
 * Coerce persisted JSON into groups. An old pipeline with only root
 * `templatesByRatio` / `mergeData` becomes one Default group. Mirrors the
 * selected group back onto the root fields so older readers still work.
 */
export function normalizeBulkGenerate(
	raw: BulkGenerateConfig | null | undefined,
): BulkGenerateConfig {
	const config = raw ?? {};
	const fromList = Array.isArray(config.groups)
		? config.groups
				.filter(
					(g) => g && typeof g === "object" && typeof g.id === "string" && g.id,
				)
				.map((g, i) => {
					const imports = ensureGroupMergeImports({
						mergeImports: g.mergeImports,
						mergeData: g.mergeData,
					});
					return emptyTemplateGroup({
						id: g.id,
						name:
							typeof g.name === "string" && g.name.trim()
								? g.name.trim()
								: "Untitled",
						sortOrder: typeof g.sortOrder === "number" ? g.sortOrder : i,
						kind: g.kind === "folder" ? "folder" : "video",
						parentId:
							typeof g.parentId === "string" && g.parentId.trim()
								? g.parentId.trim()
								: undefined,
						templatesByRatio: { ...(g.templatesByRatio ?? {}) },
						mergeData: composeMergeData(imports),
						mergeImports: imports,
						clipMatch: g.clipMatch ?? { expand: "rows" },
						defaultMergeFields: g.defaultMergeFields ??
							config.defaultMergeFields ?? [...DEFAULT_DEFAULT_MERGE_FIELDS],
						apiExport: coerceApiExport(g.apiExport),
						ingestToken:
							typeof g.ingestToken === "string" ? g.ingestToken : undefined,
						componentScenes: coerceComponentScenes(g.componentScenes),
						ratioSync: coerceRatioSync(g.ratioSync),
						composeError:
							typeof g.composeError === "string" && g.composeError.trim()
								? g.composeError.trim()
								: undefined,
					});
				})
		: [];
	const groups = sanitizeAndReindexGroups(
		fromList.length > 0
			? fromList
			: [
					emptyTemplateGroup({
						templatesByRatio: { ...(config.templatesByRatio ?? {}) },
						...(() => {
							const imports = ensureGroupMergeImports({
								mergeImports: undefined,
								mergeData: config.mergeData,
							});
							return {
								mergeData: composeMergeData(imports),
								mergeImports: imports,
							};
						})(),
						clipMatch: config.clipMatch ?? { expand: "rows" },
						defaultMergeFields: config.defaultMergeFields ?? [
							...DEFAULT_DEFAULT_MERGE_FIELDS,
						],
					}),
				],
	);
	const selectedGroupId =
		(typeof config.selectedGroupId === "string" &&
			groups.some((g) => g.id === config.selectedGroupId) &&
			config.selectedGroupId) ||
		firstVideoInTreeOrder(groups)?.id ||
		groups[0]!.id;
	const selected = groups.find((g) => g.id === selectedGroupId) ?? groups[0]!;
	const { preset: _legacyPreset, ...rest } = config as BulkGenerateConfig & {
		preset?: unknown;
	};
	void _legacyPreset;
	const deletedGroupIds = coerceDeletedGroupIds(config.deletedGroupIds);
	const masterGroupId = coerceMasterGroupId(config.masterGroupId, groups);
	return {
		...rest,
		groups,
		selectedGroupId,
		templatesByRatio: { ...selected.templatesByRatio },
		mergeData: selected.mergeData ?? { rows: [] },
		clipMatch: selected.clipMatch ?? { expand: "rows" },
		defaultMergeFields: selected.defaultMergeFields ?? [
			...DEFAULT_DEFAULT_MERGE_FIELDS,
		],
		...(deletedGroupIds.length
			? { deletedGroupIds }
			: { deletedGroupIds: undefined }),
		...(masterGroupId ? { masterGroupId } : { masterGroupId: undefined }),
		visibleRenderTemplateIds: visibleRenderTemplateIds(config),
	};
}

/** Template ids allowed to show a finished render. Empty means none. */
export function visibleRenderTemplateIds(
	config: { visibleRenderTemplateIds?: unknown } | null | undefined,
): string[] {
	const raw = config?.visibleRenderTemplateIds;
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const id = item.trim();
		if (!id || id.length > 80 || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
		if (out.length === 200) break;
	}
	return out;
}

/** Turn one template's finished render on or off. Other ids stay as they are. */
export function setRenderTemplateVisible(
	config: BulkGenerateConfig,
	templateId: string,
	visible?: boolean,
): BulkGenerateConfig {
	const id = templateId.trim();
	const current = visibleRenderTemplateIds(config);
	const on = visible ?? !current.includes(id);
	const next = !id
		? current
		: on
			? current.includes(id)
				? current
				: [...current, id]
			: current.filter((item) => item !== id);
	return normalizeBulkGenerate({ ...config, visibleRenderTemplateIds: next });
}

export function coerceMasterGroupId(
	raw: unknown,
	groups: readonly TemplateGroup[],
): string | undefined {
	if (typeof raw !== "string") return undefined;
	const id = raw.trim();
	if (!id) return undefined;
	const group = groups.find((g) => g.id === id);
	if (!group || group.kind === "folder") return undefined;
	return id;
}

export function coerceDeletedGroupIds(raw: unknown): string[] {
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

/**
 * Legacy pipeline-wide AI presenter settings. These used to live on the
 * Generate tab (`generation_settings.aiPresenter`) and bake an avatar /
 * talking-object overlay onto every generated clip. Presenters are authored
 * on the template in the editor instead; this shape is kept so older saved
 * settings still parse.
 */
export interface AiPresenterSettings {
	enabled: boolean;
	/** Presenter kind. "avatar" = 3D VRM avatar; "talking-object" = 2D/3D character. */
	mode: "avatar" | "talking-object";
	/** Where the avatar asset comes from (avatar mode). */
	source: "preset" | "custom";
	/** Preset avatar id (from /avatars/manifest.json). Blank = first available. */
	presetId?: string;
	/** Custom GLB/VRM url when source === "custom" (or the 3D talking-object glb). */
	customGlbUrl?: string;
	/** Kokoro TTS voice id (e.g. "af_heart") or `clone:{uuid}`. Blank = provider default. */
	voiceId?: string;
	/** Kokoro voice language code (e.g. "en-US"), used to filter the voice list. */
	voiceLang?: string;
	/** Chatterbox clone expressiveness (0–1.5). Ignored for Kokoro. */
	voiceExaggeration?: number;
	/** Placement on the canvas. */
	position: "corner" | "side" | "center" | "full";
	/** Relative size (0..1 fraction of the canvas short side). */
	size: number;
	/** For talking-object mode: 2D puppet vs 3D character. */
	talkingObjectMode?: "2d" | "3d";
	/** Talking-object asset source: AI-generated prop vs an uploaded character image. */
	talkingObjectSource?: "ai" | "upload";
	/** AI prop subject prompt (talking-object, source === "ai"). */
	talkingObjectSubject?: string;
	/** Uploaded character image url (talking-object, source === "upload"). */
	uploadedCharacterUrl?: string;
	/** Mouth kit id for the 2.5D talking-object puppet. */
	talkingObjectMouthSet?: string;
	/**
	 * Fallback card color painted behind the presenter (CSS color), used only
	 * where the bake cannot pack its alpha into the frames. Normally unset: the
	 * presenter composites over the footage. Defaults to a neutral dark.
	 */
	background?: string;
}

/**
 * Merge-field token the presenter-only template uses for its overlay clip `src`.
 * At generation time the per-row baked avatar/talking-object webm URL is written
 * to this merge key so the combined edit resolves to the row's presenter video.
 */
export const PRESENTER_OVERLAY_MERGE_KEY = "PRESENTER_OVERLAY";

/**
 * Merge-field token the clip-source template uses for its footage clip `src`.
 * At generation time each liked clip's reframed footage URL is written to this
 * merge key so the combined edit resolves to that clip's video (see combine.ts).
 */
export const CLIP_SRC_MERGE_KEY = "CLIP_SRC";

export const DEFAULT_AI_PRESENTER: AiPresenterSettings = {
	enabled: false,
	mode: "avatar",
	source: "preset",
	presetId: "",
	customGlbUrl: "",
	voiceId: "af_heart",
	voiceExaggeration: 0.5,
	voiceLang: "en-US",
	position: "corner",
	size: 0.3,
	talkingObjectMode: "2d",
	talkingObjectSource: "ai",
	talkingObjectSubject: "",
	uploadedCharacterUrl: "",
	talkingObjectMouthSet: "default",
	background: "#0b0b12",
};

/**
 * Legacy pipeline-wide whiteboard hand-drawing settings. These used to live on
 * the Generate tab (`generation_settings.whiteboard`) and stamp a `draw`
 * animation onto every generated SVG. Whiteboard hand animation is authored on
 * the template in the editor instead; this shape is kept so older saved
 * settings still parse.
 */
export interface BulkWhiteboardSettings {
	enabled: boolean;
	/** Apply the draw + overlay to every SVG image; when false, only the first. */
	applyAll: boolean;
	/** Seconds each SVG takes to draw in. */
	drawSeconds: number;
	/** Whether to show a hand/marker overlay following the stroke. */
	handOverlayEnabled: boolean;
	/** Resolved overlay id from public/whiteboard-hands/manifest.json. */
	handStyle: string;
}

export const DEFAULT_BULK_WHITEBOARD: BulkWhiteboardSettings = {
	enabled: false,
	applyAll: true,
	drawSeconds: 4,
	handOverlayEnabled: true,
	handStyle: "realistic-hand",
};

/**
 * Legacy pipeline-wide backdrop. These used to live on the Generate tab
 * (`generation_settings.background`) and stamp a full-canvas backdrop behind
 * every generated video. Backdrops are authored on the template in the editor
 * instead; this shape is kept so older saved settings still parse.
 */
export interface BulkBackgroundSettings {
	enabled: boolean;
	/** Id from BACKGROUND_PRESETS, e.g. "solid-black". */
	presetId: string;
}

export const DEFAULT_BULK_BACKGROUND: BulkBackgroundSettings = {
	enabled: false,
	presetId: "solid-black",
};

/** Concrete pixel dimensions for a target aspect ratio. */
export interface RatioOutput {
	id: string;
	width: number;
	height: number;
}

/** Short-side pixel target for each output-quality option ("auto" = no scaling). */
const QUALITY_SHORT_SIDE: Record<string, number> = {
	"4k": 2160,
	"1440p": 1440,
	"1080p": 1080,
	"720p": 720,
};

/**
 * Scale a preset ratio's base dimensions to the chosen output quality, keeping
 * the aspect ratio and forcing even dimensions (encoder-friendly). "auto" keeps
 * the preset's native size.
 */
export function scaleRatioToQuality(
	width: number,
	height: number,
	quality: string | undefined,
): { width: number; height: number } {
	const target = quality ? QUALITY_SHORT_SIDE[quality] : undefined;
	if (!target) return { width, height };
	const shortSide = Math.min(width, height);
	const factor = target / shortSide;
	const even = (n: number) => {
		const r = Math.round(n * factor);
		return r % 2 === 0 ? r : r + 1;
	};
	return { width: even(width), height: even(height) };
}

/**
 * Union of every merge field referenced across the planner slides, deduped and
 * order-preserving. These become the CSV columns for the row-per-video flow.
 */
export function collectMergeFields(slides: PlannerSlide[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const slide of slides) {
		for (const raw of (slide.mergeFields ?? "").split(",")) {
			const key = raw.trim();
			if (!key) continue;
			const norm = key.toUpperCase();
			if (seen.has(norm)) continue;
			seen.add(norm);
			out.push(key);
		}
	}
	return out;
}

/**
 * The Merge Data table's columns are the union of keys bound on every ratio
 * template plus `defaultMergeFields` — read from the templates themselves, not
 * derived from config. See `mergeDataColumns` in `merge-data.ts`.
 *
 * The old `resolveCsvColumns(config)` built that list out of planner slides and
 * per-band `CLIP_SRC` / `CLIP_START` / `CLIP_END` columns; there are no slides
 * and no bands now, so there is nothing for it to read.
 */
