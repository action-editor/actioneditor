"use client";

/**
 * BulkGenerateSection — the Generate tab.
 *
 * The Template Planner used to live here: a second vertical timeline that
 * stacked separate templates into lanes, because one template could not express
 * "intro, then footage of unknown length, then an outro glued to the tail".
 * Clip timing policies can, so composition moved into the editor and this tab
 * is now just the things generate actually needs:
 *
 *  - target ratios, and one already-sized template per ratio,
 *  - the shared merge schema (union of keys those templates bind),
 *  - run the selected slots, plus the MCP relay handlers. Merge rows, liked
 *    clips, and CSV live on the per-group Merge fields modal. The pipeline-wide
 *    webhook lives on Auto generation (Send to API endpoint).
 *
 * The handlers stay registered here because `generate_*` needs a mounted tab to
 * do browser rendering, and this is the tab that owns a pipeline's run.
 */

import {
	Braces,
	ChevronDown,
	ChevronRight,
	Copy,
	Download,
	ExternalLink,
	FileJson,
	FolderPlus,
	GripVertical,
	Info,
	Layers,
	Loader2,
	MoreHorizontal,
	Plus,
	RefreshCw,
	Search,
	Trash2,
	Wand2,
	X,
} from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	BLANK_TEMPLATE_EDIT,
	GUEST_EDITOR_CONTEXT,
	isLocalPipelineId,
	isLocalTemplateId,
} from "@/lib/editor/session";
import { useUIStore } from "../stores/ui-store";
import {
	DEFAULT_REFRAME_SETTINGS,
	REFRAME_RATIO_PRESETS,
} from "@/lib/pipeline/pipeline-settings";
import {
	cloneTemplateViaApi,
	createBlankTemplateViaApi,
	deleteTemplateViaApi,
} from "@/app/(workspace)/workspace/media/components/gallery-actions";
import {
	slotTemplateName,
	templatePickerMeta,
	templateSlotUses,
	uniqueGroupName,
} from "@/lib/bulk-generate/assign-saved-template";
import {
	extractMergeKeys,
	publicMergeKeys,
	type ShotstackEdit,
} from "@/lib/bulk-generate/combine";
import { downloadCsv, serializeCsv } from "@/lib/bulk-generate/csv";
import {
	assignedSlotKeys,
	assignedSlotsForGroup,
	assignedSlotsForNode,
	type CheckState,
	countSelectedVideos,
	folderGenerateError,
	generateCtaHint,
	groupCheckState,
	pruneGenerateSelection,
	ratioCheckState,
	seedFocusedGroup,
	selectAllSlots,
	slotKey,
	runConfigSnapshot,
	slotsFromGenerateArgs,
	slotsFromKeys,
	toggleGroup,
	toggleRatio,
	toggleSlot,
	withAssignedSlot,
} from "@/lib/bulk-generate/generate-selection";
import {
	dropWhereAtY,
	GROUP_DROP_ROOT_ID,
	type GroupDropHint,
} from "@/lib/bulk-generate/group-tree-drag";
import {
	addIdeaTemplateGroups,
	isIdeaTemplateGroupId,
} from "@/lib/bulk-generate/idea-template-groups";
import type { LikedClip } from "@/lib/bulk-generate/liked-clips";
import {
	mergeRowRenderValues,
	resolveMergeAiSpec,
} from "@/lib/bulk-generate/merge-ai-spec";
import {
	importCsvIntoMergeData,
	importTableIntoMergeData,
	type MergeData,
} from "@/lib/bulk-generate/merge-data";
import { readTableFromUrl } from "../services/merge-table-url";
import { clipsNotLiked, NothingToRenderError, nothingMadeMessage } from "@/lib/bulk-generate/empty-run";
import {
	addMergeImport,
	assertCanAddImportRows,
	createMergeImport,
	ensureGroupMergeImports,
	patchImportData,
	renameKeyInImports,
	writeRowThroughImports,
} from "@/lib/bulk-generate/merge-imports";
import {
	describeLegacyPlan,
	migrateLegacyPlan,
	readLegacyPlan,
} from "@/lib/bulk-generate/migrate-legacy";
import { renameMergeKeyInDefaults } from "@/lib/bulk-generate/rename-merge-key";
import { sizeKeyFromPixels } from "@/lib/bulk-generate/row-templates";
import { parseShotstackPaste } from "@/lib/bulk-generate/import-shotstack-json";
import {
	expandGenerateJobs,
	mergeLikedClipsWithRows,
} from "@/lib/bulk-generate/run-merge";
import {
	addPipelineRatio,
	boundKeysForGroup,
	childrenOf,
	createFolderResult,
	deleteGroup,
	deleteGroupError,
	duplicateTemplateGroup,
	emptySlotsForPipelineRatios,
	findGroup,
	flattenVideosInTreeOrder,
	hasFolders,
	isFolder,
	isVideoGroup,
	moveGroup,
	nestParentId,
	newTemplateGroupId,
	nodeDepth,
	applyTemplateDeleted,
	patchGroup,
	pipelineRatioIds,
	placeGroupError,
	removePipelineRatio,
	renameGroup,
	selectGroup,
	setMasterGroupId,
	upsertGroup,
	videoGroups,
	visibleTreeNodes,
} from "@/lib/bulk-generate/template-groups";
import {
	assignedRatios,
	type BulkGenerateConfig,
	DEFAULT_DEFAULT_MERGE_FIELDS,
	missingRatioTemplates,
	normalizeBulkGenerate,
	OUTPUT_FIELD_KEYS,
	selectedGroup,
	setRenderTemplateVisible,
	type TemplateGroup,
	visibleRenderTemplateIds,
} from "@/lib/bulk-generate/types";
import type { MergeTableWrite } from "@/lib/bulk-generate/table-write";
import { isPipelineRenderTool } from "@/lib/pipeline/agent/render-tools";
import { isWebCodecsSupported } from "@/lib/render/use-export-capabilities";
import { parseShotstackTemplateList } from "@/lib/template/list";
import {
	getMcpRelayPipelineId,
	type McpProgress,
	registerMcpRelayHandler,
	setMcpRelayPipelineId,
} from "@/packages/actioneditor-editor/services/mcp-relay-client";
import { defaultMcpRelayHandlers } from "@/packages/actioneditor-editor/services/mcp-relay-handlers";
import { relayJobRuns } from "@/packages/actioneditor-editor/services/relay-job-context";
import { useMcpRelayActive } from "@/packages/actioneditor-editor/services/use-mcp-relay-activity";
import {
	describeRename,
	MergeKeyRenameError,
	renameMergeFieldEverywhere,
} from "../services/rename-merge-field";
import {
	readStoredPipeline,
	readStoredRunInputs,
	type StoredRunInputs,
} from "../services/stored-run-inputs";
import { useMergeDataStore } from "../stores/merge-data-store";
import { toast } from "../stores/notification-store";
import { requestRatioAdapt } from "./adapt-group-ratio";
import {
	buildEditorApiContext,
	buildFullEditorContext,
	ratioDimensions,
	resolveGenerateRatios,
	type TemplateOption,
} from "./generate/controls";
import { requestGroupSlotFork } from "./generate/ensure-group-slot-fork";
import { GenerateFootageNotices } from "./generate/FootageGapNotice";
import { GenerateFontNotices } from "./generate/GenerateFontNotices";
import { MergeFieldsModal } from "./generate/MergeFieldsModal";
import { registerOpenMergeFields } from "./open-merge-fields";
import { RatioTemplates } from "./generate/RatioTemplates";
import { loadRowIntoEditor } from "./generate/row-preview";
import { toGenerateClips, useGenerateRun } from "./generate/use-generate-run";
import { useGroupTreeTouchDrag } from "./generate/use-group-tree-touch-drag";
import { openTemplateInEditor } from "./host-open-template";
import { useEditorTemplateId } from "./editor-template-id";

export { ClipLengthControls } from "./generate/controls";

/** Sanitize a ratio id ("9:16") into a CSV-column-safe suffix ("9x16"). */
/** The guest editor's template base names no route (lib/editor/session.ts): its templates are in this browser. */
/** `generateCtaHint`'s English (lib) → `pipelineGenerate.bulkGenerate.cta.hints.<key>`. */
const CTA_HINT_KEYS: Record<string, string> = {
	"Open a template in the editor first": "openTemplateFirst",
	"Select a group or size": "selectGroupOrSize",
	"Assign a template on a selected size": "assignTemplate",
};

function templatesApiIsLocal(base: string | undefined): boolean {
	return !base || base.startsWith("/api/guest/");
}

function ratioColumnSuffix(ratioId: string): string {
	return ratioId.replace(/[^a-z0-9]+/gi, "x");
}

function withSelectedGroup(
	prev: BulkGenerateConfig,
	patch: Partial<import("@/lib/bulk-generate/types").TemplateGroup>,
): BulkGenerateConfig {
	const n = normalizeBulkGenerate(prev);
	return patchGroup(n, n.selectedGroupId ?? "", patch);
}

function MixedCheck({
	state,
	disabled,
	onToggle,
	label,
}: {
	state: CheckState;
	disabled?: boolean;
	onToggle: () => void;
	label: string;
}): React.ReactElement {
	return (
		<input
			type="checkbox"
			disabled={disabled}
			checked={state === "all"}
			aria-label={label}
			aria-checked={state === "some" ? "mixed" : state === "all"}
			ref={(el) => {
				if (el) el.indeterminate = state === "some";
			}}
			onChange={onToggle}
			onClick={(e) => e.stopPropagation()}
			className="rounded border-border"
		/>
	);
}

function GroupSizeLoadButtons({
	groupId,
	ratioIds,
	templatesByRatio,
	currentTemplateId,
	onLoad,
	disabled,
	selectedSlots,
	onToggleSlot,
	visibleRenderIds,
	onToggleRender,
}: {
	groupId: string;
	ratioIds: string[];
	templatesByRatio: Record<string, string>;
	currentTemplateId: string | null;
	onLoad: (templateId: string, groupId: string, ratioId: string) => void;
	disabled?: boolean;
	selectedSlots: ReadonlySet<string>;
	onToggleSlot: (groupId: string, ratioId: string) => void;
	visibleRenderIds: ReadonlySet<string>;
	onToggleRender: (templateId: string) => void;
}): React.ReactElement | null {
	const t = useTranslations("pipelineGenerate.bulkGenerate.sizeButtons");
	if (ratioIds.length === 0) return null;
	return (
		<div className="flex flex-wrap items-center gap-1 px-2 pb-1.5">
			{ratioIds.map((ratioId) => {
				const id = (templatesByRatio[ratioId] ?? "").trim();
				const active = !!id && id === currentTemplateId;
				const selected = selectedSlots.has(slotKey(groupId, ratioId));
				return (
					<span key={ratioId} className="inline-flex items-center gap-0.5">
						{id ? (
							<input
								type="checkbox"
								disabled={disabled}
								checked={selected}
								aria-label={t("generateRatio", { ratio: ratioId })}
								onChange={() => onToggleSlot(groupId, ratioId)}
								onClick={(e) => e.stopPropagation()}
								className="rounded border-border"
							/>
						) : null}
						<button
							type="button"
							disabled={disabled || !id || active}
							onClick={(e) => {
								e.stopPropagation();
								if (id) onLoad(id, groupId, ratioId);
							}}
							title={
								!id
									? t("noTemplate", { ratio: ratioId })
									: active
										? t("openInEditor", { ratio: ratioId })
										: t("loadTemplate", { ratio: ratioId })
							}
							className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-9px font-semibold transition-colors disabled:cursor-default ${
								active
									? "border-primary/50 bg-primary/15 text-primary"
									: id
										? "border-border bg-background-secondary text-text-secondary hover:border-primary/40 hover:text-text-primary disabled:opacity-50"
										: "border-border/50 bg-transparent text-text-muted disabled:opacity-40"
							}`}
						>
							<span className="font-mono font-bold">{ratioId}</span>
							{id ? (active ? t("open") : t("load")) : "—"}
						</button>
						{id ? (
							<label
								className="inline-flex items-center gap-0.5 text-9px text-text-muted"
								title={t("outputTitle")}
							>
								<input
									type="checkbox"
									disabled={disabled}
									checked={visibleRenderIds.has(id)}
									aria-label={t("outputAria", { ratio: ratioId })}
									onChange={() => onToggleRender(id)}
									onClick={(e) => e.stopPropagation()}
									className="rounded border-border"
								/>
								{t("output")}
							</label>
						) : null}
					</span>
				);
			})}
		</div>
	);
}

export const BulkGenerateSection: React.FC<{
	config: BulkGenerateConfig;
	onChange: (updater: (prev: BulkGenerateConfig) => BulkGenerateConfig) => void;
	/** Pipeline this section belongs to; rendered videos join its queue. */
	pipelineId?: string | null;
	pipelineName: string;
	/** Liked clips across the pipeline's sources, matched onto table rows. */
	likedClips?: LikedClip[];
	/** Apply persisted min/max clip length from pipeline_update_setting (MCP). */
	onClipLengthChange: (key: "min" | "max", value: number | undefined) => void;
	/**
	 * Fired once a run finishes and its videos have joined the review queue, so
	 * sibling sections (To Review on Publish, for social copy) can refetch. Without it
	 * they keep showing the queue as it was when the drawer mounted.
	 */
	onGenerated?: () => void;
	/** Publish → After videos. `review` keeps generate nextStep off auto-schedule. */
	publish?: string;
	/** Auto: speak slideshows with Kokoro before export. */
	narrateSlides?: boolean;
	/** Auto karaoke style; applied when the video has clip audio or a generated voice. */
	karaoke?: import("@/lib/caption/subtitle-builder").SubtitleSettings;
	/** Music under narrated slideshows that bring no soundtrack. */
	musicBed?: "auto" | "none";
	/** The pipeline's selected sources; Merge Data imports its spreadsheets. */
	sourceFiles?: readonly import("./generate/useTableFileImport").MergeSourceFile[];
	/**
	 * Keep an imported table on the pipeline, for a host that does not save what `onChange`
	 * gives it: a machine's page. The drawer saves the whole section, so it passes none.
	 */
	saveTable?: (write: MergeTableWrite) => Promise<void>;
}> = ({
	config,
	onChange,
	pipelineId,
	pipelineName,
	likedClips = [],
	onClipLengthChange,
	onGenerated,
	publish,
	narrateSlides = false,
	karaoke,
	musicBed,
	sourceFiles,
	saveTable,
}) => {
	const [templates, setTemplates] = useState<TemplateOption[]>([]);
	const [mergeKeysByTemplateId, setMergeKeysByTemplateId] = useState<
		Record<string, string[]>
	>({});
	const [refreshing, setRefreshing] = useState(false);
	const [deletingTemplateId, setDeletingTemplateId] = useState<string | null>(
		null,
	);
	const [renaming, setRenaming] = useState(false);
	const [groupQuery, setGroupQuery] = useState("");
	const [pendingDeleteGroupId, setPendingDeleteGroupId] = useState<
		string | null
	>(null);
	const [duplicatingGroupId, setDuplicatingGroupId] = useState<string | null>(
		null,
	);
	const [wrapMenuGroupId, setWrapMenuGroupId] = useState<string | null>(null);
	const [mergeModalGroupId, setMergeModalGroupId] = useState<string | null>(
		null,
	);
	useEffect(() => {
		registerOpenMergeFields(setMergeModalGroupId);
		return () => registerOpenMergeFields(null);
	}, []);
	const [customWidth, setCustomWidth] = useState("");
	const [customHeight, setCustomHeight] = useState("");
	const [customSizeError, setCustomSizeError] = useState<string | null>(null);
	const [showCustomSize, setShowCustomSize] = useState(false);
	const [expandedGroupIds, setExpandedGroupIds] = useState<Set<string>>(() => {
		const n = normalizeBulkGenerate(config);
		const ids = new Set([selectedGroup(n).id]);
		for (const g of n.groups ?? []) {
			if (isFolder(g)) ids.add(g.id);
		}
		return ids;
	});
	const [generateSlots, setGenerateSlots] = useState<Set<string>>(() => {
		const n = normalizeBulkGenerate(config);
		return seedFocusedGroup(new Set(), n.groups ?? [], selectedGroup(n).id);
	});
	const [dragGroupId, setDragGroupId] = useState<string | null>(null);
	const [dropHint, setDropHint] = useState<GroupDropHint | null>(null);
	const selectedGroupRowRef = useRef<HTMLDivElement | null>(null);
	const seenFolderIdsRef = useRef<Set<string>>(
		(() => {
			const ids = new Set<string>();
			for (const g of normalizeBulkGenerate(config).groups ?? []) {
				if (isFolder(g)) ids.add(g.id);
			}
			return ids;
		})(),
	);
	const mcpRelayActive = useMcpRelayActive();

	// The session decides where templates and renders go, not an experience
	// id (there are none any more). A guest's are in this browser.
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const tb = useTranslations("pipelineGenerate.bulkGenerate");
	const td = useTranslations("editorDialogs.bulkGenerate");
	// A guest's pipeline, and one kept on this device, live in this browser:
	// sizes and template picks are saved with its settings (onChange), and the
	// server has no copy to update or adapt.
	const pipelineOnDevice = guest || (!!pipelineId && isLocalPipelineId(pipelineId));
	const ctx = useMemo(
		() =>
			guest
				? {
						templatesApiBase: GUEST_EDITOR_CONTEXT.templatesApiBase,
						templatesApiQuery: GUEST_EDITOR_CONTEXT.templatesApiQuery ?? "",
						editorUrlPrefix: GUEST_EDITOR_CONTEXT.editorUrlPrefix,
					}
				: buildEditorApiContext(),
		[guest],
	);
	const fullCtx = useMemo(
		() => (guest ? GUEST_EDITOR_CONTEXT : buildFullEditorContext()),
		[guest],
	);
	const currentTemplateId = useEditorTemplateId();

	const normalized = useMemo(() => normalizeBulkGenerate(config), [config]);
	const visibleRenderIds = useMemo(
		() => new Set(visibleRenderTemplateIds(normalized)),
		[normalized],
	);
	const group = useMemo(() => selectedGroup(normalized), [normalized]);
	const groups = normalized.groups ?? [];
	const templateMetaById = useMemo(() => {
		const map: Record<string, { title: string; hint?: string }> = {};
		for (const t of templates) {
			map[t.id] = templatePickerMeta(t.name, templateSlotUses(groups, t.id));
		}
		return map;
	}, [templates, groups]);
	const treeMode = hasFolders(groups);
	const filterActive = groupQuery.trim().length > 0;
	const visibleGroups = useMemo(
		() =>
			visibleTreeNodes(
				groups,
				groupQuery,
				filterActive ? undefined : expandedGroupIds,
			),
		[groups, groupQuery, filterActive, expandedGroupIds],
	);
	const reframe = config.reframe ?? DEFAULT_REFRAME_SETTINGS;
	const pipelineSizes = useMemo(
		() => pipelineRatioIds(normalized),
		[normalized],
	);
	const ratios = useMemo(
		() => resolveGenerateRatios(pipelineSizes, reframe.outputQuality),
		[pipelineSizes, reframe.outputQuality],
	);
	const defaultMergeFields =
		group.defaultMergeFields ?? DEFAULT_DEFAULT_MERGE_FIELDS;
	const missingRatios = missingRatioTemplates(normalized);

	useEffect(() => {
		setExpandedGroupIds((prev) => {
			if (prev.has(group.id)) return prev;
			const next = new Set(prev);
			next.add(group.id);
			return next;
		});
	}, [group.id]);

	useEffect(() => {
		const fresh: string[] = [];
		for (const g of groups) {
			if (!isFolder(g) || seenFolderIdsRef.current.has(g.id)) continue;
			seenFolderIdsRef.current.add(g.id);
			fresh.push(g.id);
		}
		if (fresh.length === 0) return;
		setExpandedGroupIds((prev) => {
			const next = new Set(prev);
			for (const id of fresh) next.add(id);
			return next;
		});
	}, [groups]);

	useEffect(() => {
		selectedGroupRowRef.current?.scrollIntoView({ block: "nearest" });
	}, [group.id]);

	useEffect(() => {
		setPendingDeleteGroupId(null);
	}, [groupQuery, groups.length]);

	const assignedKey = assignedSlotKeys(groups).join("\n");
	const groupsRef = useRef(groups);
	groupsRef.current = groups;
	const focusedGroupIdRef = useRef(group.id);
	focusedGroupIdRef.current = group.id;
	useEffect(() => {
		setGenerateSlots((prev) => {
			const next = pruneGenerateSelection(prev, groupsRef.current);
			// Config swap / first hydrate dropped every old key — re-seed. Clear
			// leaves prev empty, so it stays empty.
			if (next.size === 0 && prev.size > 0) {
				return seedFocusedGroup(
					new Set(),
					groupsRef.current,
					focusedGroupIdRef.current,
				);
			}
			if (next.size === prev.size && [...next].every((k) => prev.has(k))) {
				return prev;
			}
			return next;
		});
	}, [assignedKey]);

	/* ── Merge Data store: the live copy both surfaces read ─────────── */

	const setStoreData = useMergeDataStore((s) => s.setData);
	const setStoreUsage = useMergeDataStore((s) => s.setUsage);
	const setStoreDefaults = useMergeDataStore((s) => s.setDefaultMergeFields);
	const setStoreFolder = useMergeDataStore((s) => s.setUploadFolder);
	const setStoreClipMatch = useMergeDataStore((s) => s.setClipMatch);
	const setStoreContext = useMergeDataStore((s) => s.setEditorContext);
	const storeData = useMergeDataStore((s) => s.data);
	const storeFolder = useMergeDataStore((s) => s.uploadFolder);
	const storeColumns = useMergeDataStore((s) => s.columns());

	// Which import the Merge fields table is editing. Null = composed selected
	// rows (editor picker / All selected). Never write compose back as mergeData.
	const [mergeEditorImportId, setMergeEditorImportId] = useState<string | null>(
		null,
	);
	const editorImport = (group.mergeImports ?? []).find(
		(i) => i.id === mergeEditorImportId,
	);
	const hydrateData = editorImport?.data ?? group.mergeData ?? { rows: [] };
	const rowsKey = `${group.id}:${mergeEditorImportId ?? "compose"}:${JSON.stringify(hydrateData)}`;
	const [hydratedGroupId, setHydratedGroupId] = useState(group.id);
	// The store's table just before the last load. The write-back below runs in
	// the same commit as that load and still sees this table; writing it back
	// would replace the rows just loaded, and the two effects would trade the
	// old and new tables until React gave up (an import in Merge fields did).
	const replacedStoreDataRef = useRef<MergeData | null>(null);
	useEffect(() => {
		if (isFolder(group)) return;
		replacedStoreDataRef.current = useMergeDataStore.getState().data;
		setStoreData(hydrateData);
		setHydratedGroupId(group.id);
	}, [rowsKey, group.id, hydrateData, group.kind, setStoreData]);

	useEffect(() => {
		setStoreContext({ pipelineId: pipelineId ?? null });
		return () => setStoreContext({ pipelineId: null });
	}, [pipelineId, setStoreContext]);

	useEffect(() => {
		if (isFolder(group)) return;
		const usage: Record<string, string[]> = {};
		for (const { ratioId, templateId } of assignedRatios(config)) {
			usage[ratioId] = mergeKeysByTemplateId[templateId] ?? [];
		}
		setStoreUsage(usage);
	}, [config, mergeKeysByTemplateId, setStoreUsage, group.kind]);

	useEffect(() => {
		if (isFolder(group)) return;
		setStoreDefaults(defaultMergeFields);
	}, [defaultMergeFields, setStoreDefaults, group.kind]);

	useEffect(() => {
		if (isFolder(group)) return;
		setStoreClipMatch(group.clipMatch ?? { expand: "rows" });
	}, [group.clipMatch, group.kind, setStoreClipMatch]);

	/* ── Retired planner plans ──────────────────────────────────────── */

	/**
	 * A pipeline saved under the planner still has its `slides` in the JSON.
	 * Nothing runs them, so the tab would otherwise open blank with no
	 * explanation. Carry the plan over when it was already one template, and say
	 * plainly what has to be authored when it was not.
	 */
	const [legacyNotice, setLegacyNotice] = useState<string | null>(null);
	const legacyHandledRef = useRef(false);
	useEffect(() => {
		if (legacyHandledRef.current) return;
		const verdict = readLegacyPlan(config);
		if (verdict.kind === "none") return;
		legacyHandledRef.current = true;
		setLegacyNotice(describeLegacyPlan(verdict));
		if (verdict.kind !== "mapped") return;
		onChange((prev) => migrateLegacyPlan(prev).config);
	}, [config, onChange]);

	useEffect(() => {
		if (config.mergeUploadFolder) setStoreFolder(config.mergeUploadFolder);
	}, [config.mergeUploadFolder, setStoreFolder]);

	// Write the store back into the active import. Composed view is derived.
	const storeRowsKey = JSON.stringify(storeData);
	useEffect(() => {
		if (isFolder(group)) return;
		if (hydratedGroupId !== group.id) return;
		if (!mergeEditorImportId) return;
		if (`${group.id}:${mergeEditorImportId}:${storeRowsKey}` === rowsKey)
			return;
		// The table the load above has just replaced: not an edit.
		if (storeData === replacedStoreDataRef.current) return;
		onChange((prev) => {
			const g = findGroup(prev, group.id);
			const imports = ensureGroupMergeImports(g);
			if (!imports.some((i) => i.id === mergeEditorImportId)) {
				return patchGroup(prev, group.id, { mergeData: storeData });
			}
			return patchGroup(prev, group.id, {
				mergeImports: patchImportData(imports, mergeEditorImportId, storeData),
			});
		});
	}, [
		storeRowsKey,
		rowsKey,
		storeData,
		onChange,
		group.id,
		group.kind,
		hydratedGroupId,
		mergeEditorImportId,
	]);

	const folderKey = JSON.stringify(storeFolder ?? null);
	useEffect(() => {
		if (!storeFolder) return;
		if (folderKey === JSON.stringify(config.mergeUploadFolder ?? null)) return;
		onChange((prev) => ({ ...prev, mergeUploadFolder: storeFolder }));
	}, [folderKey, storeFolder, config.mergeUploadFolder, onChange]);

	/* ── Templates ──────────────────────────────────────────────────── */

	const fetchEdit = useCallback(
		async (templateId: string): Promise<ShotstackEdit | null> => {
			// A template saved on this device is read from this browser.
			if (isLocalTemplateId(templateId)) {
				const { readLocalTemplate } = await import("../services/local-projects");
				const row = await readLocalTemplate(templateId).catch(() => null);
				return (row?.edit as ShotstackEdit | undefined) ?? null;
			}
			if (!ctx || templatesApiIsLocal(ctx.templatesApiBase)) return null;
			const q = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
			const res = await fetch(`${ctx.templatesApiBase}/${templateId}${q}`, {
				credentials: "include",
			});
			if (!res.ok) return null;
			const body = (await res.json().catch(() => null)) as {
				edit?: ShotstackEdit;
			} | null;
			return body?.edit ?? null;
		},
		[ctx],
	);

	const templatesReadRef = useRef(false);
	const loadTemplates = useCallback(async () => {
		try {
			// Templates saved on this device: all a guest has, and an account's
			// clips from a pipeline kept on this device.
			const { listLocalTemplates } = await import("../services/local-projects");
			const local: TemplateOption[] = (await listLocalTemplates().catch(() => [])).map((t) => ({
				id: t.id,
				name: t.name,
				is_builtin: false,
				user_id: "local",
			}));
			let remote: TemplateOption[] = [];
			if (ctx && !templatesApiIsLocal(ctx.templatesApiBase)) {
				const q = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
				const res = await fetch(`${ctx.templatesApiBase}${q}`, {
					credentials: "include",
				});
				if (!res.ok) return;
				const body = await res.json().catch(() => null);
				remote = parseShotstackTemplateList(body).filter((t) => t.kind !== "instance");
			}
			setTemplates([...remote, ...local]);
			templatesReadRef.current = true;
		} catch (err) {
			console.warn("[Generate] Failed to load templates:", err);
		}
	}, [ctx]);

	useEffect(() => {
		void loadTemplates();
	}, [loadTemplates]);

	// Re-read each assigned template's merge keys. This is the scan that makes a
	// bind in the editor show up here as a column, with no second mapping table.
	const assignedIds = groups
		.flatMap((g) => Object.values(g.templatesByRatio ?? {}))
		.filter(Boolean)
		.sort()
		.join(",");
	// A slot filled since the list was read (a clip built on this device, the
	// MCP) names a template the list does not have yet: read the list again,
	// once for each new set of slots.
	const reloadedForRef = useRef("");
	useEffect(() => {
		if (!templatesReadRef.current || !assignedIds || reloadedForRef.current === assignedIds) return;
		const known = new Set(templates.map((t) => t.id));
		if (assignedIds.split(",").every((id) => known.has(id))) return;
		reloadedForRef.current = assignedIds;
		void loadTemplates();
	}, [assignedIds, templates, loadTemplates]);

	useEffect(() => {
		if (!ctx || !assignedIds) {
			setMergeKeysByTemplateId({});
			return;
		}
		let cancelled = false;
		void (async () => {
			const next: Record<string, string[]> = {};
			for (const id of assignedIds.split(",")) {
				const edit = await fetchEdit(id);
				if (edit) next[id] = publicMergeKeys(extractMergeKeys(edit));
			}
			if (!cancelled) setMergeKeysByTemplateId(next);
		})();
		return () => {
			cancelled = true;
		};
	}, [ctx, assignedIds, fetchEdit]);

	const handleRefresh = useCallback(async () => {
		setRefreshing(true);
		try {
			await loadTemplates();
			// Force the merge-key scan to re-run by clearing what it cached.
			setMergeKeysByTemplateId({});
		} finally {
			setRefreshing(false);
		}
	}, [loadTemplates]);

	const openEditor = useCallback(
		(templateId: string, opts?: { groupId?: string; ratioId?: string }) => {
			void (async () => {
				let id = templateId;
				// A slot on a pipeline kept on this device, or a template saved on it, has no server copy to fork.
				const onDevice = isLocalPipelineId(pipelineId) || isLocalTemplateId(templateId);
				if (pipelineId && !onDevice && opts?.groupId && (opts.ratioId || templateId)) {
					try {
						const result = await requestGroupSlotFork({
							pipelineId,
							groupId: opts.groupId,
							ratioId: opts.ratioId,
							templateId,
						});
						if (result.forked) {
							onChange((prev) =>
								patchGroup(prev, opts.groupId!, {
									templatesByRatio: result.templatesByRatio,
								}),
							);
							toast.success(td("wrapCopied"));
						}
						id = result.templateId || id;
					} catch (err) {
						toast.error(
							td("wrapCopyFailed"),
							err instanceof Error ? err.message : String(err),
						);
					}
				}
				openTemplateInEditor(id, ctx?.editorUrlPrefix, {
					pipelineId,
				});
			})();
		},
		[ctx, pipelineId, onChange, td],
	);

	const persistTemplatesByRatio = useCallback(
		async (groupId: string, next: Record<string, string>) => {
			if (!pipelineId || pipelineOnDevice) return;
			const res = await fetch("/api/pipeline-configs", {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					id: pipelineId,
					generationSettings: {
						bulkGenerate: {
							selectedGroupId: groupId,
							templatesByRatio: next,
						},
					},
				}),
			});
			if (!res.ok) {
				const j = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(
					j.error || `Could not save template assignment (${res.status})`,
				);
			}
		},
		[pipelineId, pipelineOnDevice],
	);

	const assignRatio = useCallback(
		async (groupId: string, ratioId: string, templateId: string) => {
			const current = findGroup(normalized, groupId);
			if (isFolder(current)) return;
			const firstOnGroup = !Object.values(current.templatesByRatio ?? {}).some(
				(id) => id?.trim(),
			);
			const next = { ...current.templatesByRatio, [ratioId]: templateId };
			onChange((prev) =>
				patchGroup(prev, groupId, {
					templatesByRatio: {
						...findGroup(prev, groupId).templatesByRatio,
						[ratioId]: templateId,
					},
				}),
			);
			setGenerateSlots((prev) => {
				const updated: Pick<TemplateGroup, "id" | "templatesByRatio"> = {
					id: groupId,
					templatesByRatio: next,
				};
				let cur = withAssignedSlot(prev, updated, ratioId);
				if (cur.size === 0 && groupId === group.id) {
					cur = new Set([slotKey(groupId, ratioId)]);
				}
				return cur;
			});
			await persistTemplatesByRatio(groupId, next);
			if (!pipelineId || pipelineOnDevice || isIdeaTemplateGroupId(groupId) || !firstOnGroup)
				return;
			const result = await requestRatioAdapt({
				pipelineId,
				groupId,
				mode: "fill-missing",
				fromRatio: ratioId,
				sourceTemplateId: templateId,
			});
			if (result.ok && result.bulkGenerate) {
				const adaptedCfg = result.bulkGenerate as BulkGenerateConfig;
				onChange(() => adaptedCfg);
				const adapted = findGroup(adaptedCfg, groupId);
				setGenerateSlots((prev) => {
					let cur = pruneGenerateSelection(prev, adaptedCfg.groups ?? []);
					for (const s of assignedSlotsForGroup(adapted)) {
						cur = withAssignedSlot(cur, adapted, s.ratioId);
					}
					return cur;
				});
				await loadTemplates();
			}
		},
		[
			normalized,
			onChange,
			persistTemplatesByRatio,
			pipelineId,
			pipelineOnDevice,
			loadTemplates,
			group.id,
		],
	);

	const unassignRatio = useCallback(
		async (groupId: string, ratioId: string) => {
			const current = findGroup(normalized, groupId);
			const next = { ...current.templatesByRatio, [ratioId]: "" };
			onChange((prev) =>
				patchGroup(prev, groupId, {
					templatesByRatio: {
						...findGroup(prev, groupId).templatesByRatio,
						[ratioId]: "",
					},
				}),
			);
			await persistTemplatesByRatio(groupId, next);
		},
		[normalized, onChange, persistTemplatesByRatio],
	);

	const currentUserId = (() => {
		if (typeof window === "undefined") return null;
		const share = (window as unknown as Record<string, unknown>)
			.__mediaEditorShareContext as { userId?: string | null } | undefined;
		return typeof share?.userId === "string" && share.userId
			? share.userId
			: null;
	})();

	const deleteOwnedTemplate = useCallback(
		async (template: TemplateOption) => {
			if (!ctx) return;
			if (!(await askConfirm(`Delete "${template.name}"? This can't be undone.`, "delete")))
				return;
			setDeletingTemplateId(template.id);
			try {
				const removedGroups = await deleteTemplateViaApi(
					{
						templatesApiBase: ctx.templatesApiBase,
						templatesApiQuery: ctx.templatesApiQuery,
					},
					template.id,
				);
				setTemplates((prev) => prev.filter((t) => t.id !== template.id));
				onChange((prev) =>
					applyTemplateDeleted(
						prev,
						template.id,
						removedGroups
							.filter((group) => group.pipelineId === pipelineId)
							.map((group) => group.groupId),
					),
				);
			} catch (err) {
				toast.error(err instanceof Error ? err.message : "Delete failed.");
			} finally {
				setDeletingTemplateId(null);
			}
		},
		[ctx, onChange, pipelineId],
	);

	/** Persist an edit back onto a template that nobody has open. */
	const patchEdit = useCallback(
		async (templateId: string, edit: ShotstackEdit): Promise<void> => {
			if (isLocalTemplateId(templateId)) {
				const { readLocalTemplate, writeLocalTemplate } = await import("../services/local-projects");
				const row = await readLocalTemplate(templateId);
				if (!row) throw new Error("That template is not on this device any more.");
				await writeLocalTemplate({ id: templateId, name: row.name, edit: edit as Record<string, unknown>, background: true });
				return;
			}
			if (!ctx) throw new Error("No editor context");
			const q = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
			const res = await fetch(`${ctx.templatesApiBase}/${templateId}${q}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ edit }),
			});
			if (!res.ok) {
				const j = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(j.error || `Save failed (${res.status})`);
			}
		},
		[ctx],
	);

	/* ── Import: pasted ShotStack JSON → a template in a new group ──── */

	const [importOpen, setImportOpen] = useState(false);
	const [importText, setImportText] = useState("");
	const [importName, setImportName] = useState("");
	const [importError, setImportError] = useState<string | null>(null);
	const [importing, setImporting] = useState(false);
	const importPreview = useMemo(
		() => (importText.trim() ? parseShotstackPaste(importText) : null),
		[importText],
	);
	const closeImport = useCallback(() => {
		setImportOpen(false);
		setImportText("");
		setImportName("");
		setImportError(null);
	}, []);

	/**
	 * The pasted edit is saved as a template (in this browser for a guest or a
	 * pipeline kept on this device), then a new group holds it in the size slot
	 * its output fills. A size the pipeline lacks is added with empty slots in
	 * the other groups: nothing is made for them.
	 */
	const handleImportJson = useCallback(async () => {
		const parsed = parseShotstackPaste(importText);
		if (!parsed.ok) {
			setImportError(
				parsed.error === "invalid"
					? tb("templates.importInvalid", { message: parsed.message ?? "" })
					: parsed.error === "noTracks"
						? tb("templates.importNoTracks")
						: tb("templates.importEmpty"),
			);
			return;
		}
		if (!ctx) {
			setImportError(tb("templates.importFailed", { message: "No editor context" }));
			return;
		}
		const groupId = newTemplateGroupId();
		const size = parsed.sizeKey;
		{
			// Checked before anything is saved, so a refusal leaves no stray template.
			const n = normalizeBulkGenerate(addPipelineRatio(normalized, size));
			const err = placeGroupError(n, {
				id: groupId,
				kind: "video",
				parentId: nestParentId(n.groups ?? [], n.selectedGroupId),
			});
			if (err) {
				setImportError(err);
				return;
			}
		}
		setImporting(true);
		setImportError(null);
		try {
			const name = importName.trim() || parsed.name || tb("templates.importDefaultName");
			const edit = structuredClone(parsed.edit);
			let id: string;
			if (pipelineOnDevice || templatesApiIsLocal(ctx.templatesApiBase)) {
				const { newLocalTemplateId, writeLocalTemplate } = await import("../services/local-projects");
				const row = await writeLocalTemplate({ id: newLocalTemplateId(), name, edit, background: true });
				id = row.id;
			} else {
				({ id } = await createBlankTemplateViaApi(
					{ templatesApiBase: ctx.templatesApiBase, templatesApiQuery: ctx.templatesApiQuery },
					name,
				));
				await patchEdit(id, edit as ShotstackEdit);
			}
			onChange((prev) => {
				const withSize = addPipelineRatio(prev, size);
				const n = normalizeBulkGenerate(withSize);
				const parentId = nestParentId(n.groups ?? [], n.selectedGroupId);
				const err = placeGroupError(n, { id: groupId, kind: "video", parentId });
				if (err) {
					toast.error(err);
					return prev;
				}
				return upsertGroup(
					withSize,
					{
						id: groupId,
						name: uniqueGroupName(withSize, name),
						parentId,
						templatesByRatio: { ...emptySlotsForPipelineRatios(withSize), [size]: id },
					},
					true,
				);
			});
			setTemplates((prev) => (prev.some((t) => t.id === id) ? prev : [{ id, name }, ...prev]));
			void loadTemplates();
			setGroupQuery("");
			setExpandedGroupIds((ids) => new Set(ids).add(groupId));
			toast.success(tb("templates.importDone", { name, size }));
			closeImport();
		} catch (err) {
			setImportError(
				tb("templates.importFailed", { message: err instanceof Error ? err.message : String(err) }),
			);
		} finally {
			setImporting(false);
		}
	}, [importText, importName, normalized, ctx, pipelineOnDevice, patchEdit, onChange, loadTemplates, closeImport, tb]);

	/** A blank template already sized to that ratio's pixels. */
	const createForRatio = useCallback(
		async (groupId: string, ratioId: string): Promise<string> => {
			if (!ctx) throw new Error("No editor context");
			const cfg = {
				templatesApiBase: ctx.templatesApiBase,
				templatesApiQuery: ctx.templatesApiQuery,
			};
			const name = slotTemplateName(
				findGroup(normalized, groupId).name,
				ratioId,
			);
			// A guest has no template route: the blank is kept in this browser.
			const { id } =
				pipelineOnDevice || templatesApiIsLocal(ctx.templatesApiBase)
					? await (async () => {
							const { newLocalTemplateId, writeLocalTemplate } = await import("../services/local-projects");
							const row = await writeLocalTemplate({
								id: newLocalTemplateId(),
								name,
								edit: structuredClone(BLANK_TEMPLATE_EDIT),
								background: true,
							});
							return { id: row.id };
						})()
					: await createBlankTemplateViaApi(cfg, name);
			const dims =
				ratios.find((r) => r.id === ratioId) ??
				ratioDimensions(ratioId, reframe.outputQuality);
			if (dims) {
				const edit = (await fetchEdit(id)) ?? {};
				await patchEdit(id, {
					...edit,
					output: {
						...((edit.output ?? {}) as Record<string, unknown>),
						format:
							((edit.output ?? {}) as { format?: string }).format ?? "mp4",
						size: { width: dims.width, height: dims.height },
					},
				} as ShotstackEdit);
			}
			setTemplates((prev) =>
				prev.some((t) => t.id === id) ? prev : [{ id, name }, ...prev],
			);
			await loadTemplates();
			return id;
		},
		[
			ctx,
			normalized,
			ratios,
			reframe.outputQuality,
			fetchEdit,
			patchEdit,
			loadTemplates,
			pipelineOnDevice,
		],
	);

	/**
	 * "Make a 16:9 from this 9:16": template-component layout at the new size
	 * (not a squeezed clone). Opens in the editor so the new master can be
	 * laid out.
	 */
	const adaptToRatio = useCallback(
		async (
			groupId: string,
			fromRatio: string,
			toRatio: string,
		): Promise<string> => {
			if (!pipelineId) throw new Error("No pipeline selected");
			const sourceTemplateId = (
				findGroup(normalized, groupId).templatesByRatio[fromRatio] ?? ""
			).trim();
			if (pipelineOnDevice) {
				// The layout pass runs on the server: on this device the copy keeps
				// its layout at the new size, to arrange in the editor.
				const source = sourceTemplateId ? await fetchEdit(sourceTemplateId) : null;
				if (!source) throw new Error("Could not read the template to copy.");
				const dims = ratios.find((r) => r.id === toRatio) ?? ratioDimensions(toRatio, reframe.outputQuality);
				const edit = structuredClone(source) as ShotstackEdit;
				if (dims) {
					edit.output = {
						...((edit.output ?? {}) as Record<string, unknown>),
						size: { width: dims.width, height: dims.height },
					} as ShotstackEdit["output"];
				}
				const { newLocalTemplateId, writeLocalTemplate } = await import("../services/local-projects");
				const row = await writeLocalTemplate({
					id: newLocalTemplateId(),
					name: slotTemplateName(findGroup(normalized, groupId).name, toRatio),
					edit: edit as Record<string, unknown>,
					background: true,
				});
				await loadTemplates();
				return row.id;
			}
			const result = await requestRatioAdapt({
				pipelineId,
				groupId,
				mode: "make",
				ratio: toRatio,
				fromRatio,
				sourceTemplateId: sourceTemplateId || undefined,
			});
			if (!result.ok)
				throw new Error(result.error || "Could not make that size");
			if (result.bulkGenerate) {
				onChange(() => result.bulkGenerate as BulkGenerateConfig);
			}
			await loadTemplates();
			const id = (
				result.templatesByRatio?.[toRatio] ??
				result.adapted?.[0]?.templateId ??
				""
			).trim();
			if (!id) throw new Error("Could not create a template for that size.");
			return id;
		},
		[pipelineId, pipelineOnDevice, onChange, loadTemplates, normalized, fetchEdit, ratios, reframe.outputQuality],
	);

	const setRatioAutoUpdate = useCallback(
		(groupId: string, ratioId: string, autoUpdate: boolean) => {
			onChange((prev) => {
				const current = findGroup(prev, groupId);
				return patchGroup(prev, groupId, {
					ratioSync: {
						...(current.ratioSync ?? {}),
						[ratioId]: { autoUpdate },
					},
				});
			});
		},
		[onChange],
	);

	const addPipelineSize = useCallback(
		async (ratioId: string) => {
			let next = addPipelineRatio(normalized, ratioId);
			onChange(() => next);
			if (!pipelineId) return;
			if (pipelineOnDevice) {
				// No server copy: each group's new slot gets a template when it is picked or made blank.
				await loadTemplates();
				return;
			}
			const persist = await fetch("/api/pipeline-configs", {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					id: pipelineId,
					generationSettings: { bulkGenerate: { groups: next.groups } },
				}),
			});
			if (!persist.ok) {
				console.warn("[addPipelineSize] persist failed:", persist.status);
			}
			for (const g of next.groups ?? []) {
				if (isIdeaTemplateGroupId(g.id)) continue;
				const result = await requestRatioAdapt({
					pipelineId,
					groupId: g.id,
					mode: "fill-missing",
					ratio: ratioId,
				});
				if (result.ok && result.bulkGenerate) {
					next = result.bulkGenerate;
					onChange(() => next);
				}
			}
			await loadTemplates();
		},
		[normalized, onChange, pipelineId, pipelineOnDevice, loadTemplates],
	);

	const submitCustomSize = useCallback(() => {
		const w = Number(customWidth);
		const h = Number(customHeight);
		if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
			setCustomSizeError("Enter positive whole numbers for width and height.");
			return;
		}
		const key = sizeKeyFromPixels(w, h);
		if (pipelineSizes.includes(key)) {
			setCustomSizeError(`${key} is already on this pipeline.`);
			return;
		}
		setCustomSizeError(null);
		setShowCustomSize(false);
		setCustomWidth("");
		setCustomHeight("");
		void addPipelineSize(key);
	}, [customWidth, customHeight, pipelineSizes, addPipelineSize]);

	const copyToRatio = useCallback(
		async (
			groupId: string,
			fromTemplateId: string,
			toRatioId: string,
		): Promise<string> => {
			if (!ctx) throw new Error("No editor context");
			const cfg = {
				templatesApiBase: ctx.templatesApiBase,
				templatesApiQuery: ctx.templatesApiQuery,
			};
			const { id } = await cloneTemplateViaApi(cfg, fromTemplateId, {
				name: slotTemplateName(findGroup(normalized, groupId).name, toRatioId),
			});
			const dims =
				ratios.find((r) => r.id === toRatioId) ??
				ratioDimensions(toRatioId, reframe.outputQuality);
			const edit = (await fetchEdit(id)) ?? {};
			await patchEdit(id, {
				...edit,
				output: {
					...((edit.output ?? {}) as Record<string, unknown>),
					format: ((edit.output ?? {}) as { format?: string }).format ?? "mp4",
					...(dims ? { size: { width: dims.width, height: dims.height } } : {}),
				},
			} as ShotstackEdit);
			await loadTemplates();
			return id;
		},
		[
			ctx,
			normalized,
			ratios,
			reframe.outputQuality,
			fetchEdit,
			patchEdit,
			loadTemplates,
		],
	);

	const duplicateGroup = useCallback(
		async (groupId: string) => {
			if (!ctx) {
				toast.error(td("openToDuplicate"));
				return;
			}
			const source = findGroup(normalized, groupId);
			setDuplicatingGroupId(groupId);
			try {
				const cfg = {
					templatesApiBase: ctx.templatesApiBase,
					templatesApiQuery: ctx.templatesApiQuery,
				};
				const newGroupId = newTemplateGroupId();
				const name = uniqueGroupName(normalized, `${source.name} copy`);
				const cloned: Record<string, string> = {};
				for (const [ratio, raw] of Object.entries(
					source.templatesByRatio ?? {},
				)) {
					const id = raw?.trim() ?? "";
					if (!id || cloned[id]) continue;
					cloned[id] = (
						await cloneTemplateViaApi(cfg, id, {
							name: slotTemplateName(name, ratio),
						})
					).id;
				}
				const templatesByRatio: Record<string, string> = {};
				for (const [ratio, raw] of Object.entries(
					source.templatesByRatio ?? {},
				)) {
					const id = raw?.trim() ?? "";
					templatesByRatio[ratio] = id ? (cloned[id] ?? "") : "";
				}
				onChange((prev) =>
					duplicateTemplateGroup(prev, groupId, {
						newGroupId,
						name,
						clonedTemplateIds: cloned,
					}),
				);
				setExpandedGroupIds((prev) => new Set(prev).add(newGroupId));
				await persistTemplatesByRatio(newGroupId, templatesByRatio);
				await loadTemplates();
			} catch (err) {
				toast.error(err instanceof Error ? err.message : "Duplicate failed.");
			} finally {
				setDuplicatingGroupId(null);
			}
		},
		[ctx, normalized, onChange, persistTemplatesByRatio, loadTemplates, td],
	);

	const applyGroupDrop = useCallback(
		(sourceId: string, targetId: string, where: GroupDropHint["where"]) => {
			if (!sourceId || sourceId === targetId) return;
			if (targetId === GROUP_DROP_ROOT_ID) {
				onChange((prev) => moveGroup(prev, sourceId, { parentId: null }));
				return;
			}
			const target = findGroup(normalized, targetId);
			if (where === "into") {
				if (!isFolder(target)) return;
				onChange((prev) => moveGroup(prev, sourceId, { parentId: target.id }));
				setExpandedGroupIds((prev) => new Set(prev).add(target.id));
				return;
			}
			const parentId = target.parentId ?? null;
			const siblings = childrenOf(groups, parentId).filter(
				(g) => g.id !== sourceId,
			);
			let index = siblings.findIndex((g) => g.id === targetId);
			if (index < 0) index = siblings.length;
			if (where === "after") index += 1;
			onChange((prev) => moveGroup(prev, sourceId, { parentId, index }));
		},
		[groups, normalized, onChange],
	);

	const moveSibling = useCallback(
		(groupId: string, delta: number) => {
			const current = findGroup(normalized, groupId);
			const siblings = childrenOf(groups, current.parentId);
			const i = siblings.findIndex((g) => g.id === groupId);
			if (i < 0) return;
			const next = i + delta;
			if (next < 0 || next >= siblings.length) return;
			onChange((prev) =>
				moveGroup(prev, groupId, {
					parentId: current.parentId ?? null,
					index: next,
				}),
			);
		},
		[groups, normalized, onChange],
	);

	/* ── Rename a merge key everywhere ──────────────────────────────── */

	/**
	 * Renaming a column is the same pipeline-wide rewrite the inspector runs, so
	 * both go through one service: every ratio template, the table's cells, the
	 * default field list, and the open editor if there is one.
	 */
	const renameKeyEverywhere = useCallback(
		async (from: string, to: string, merge = false): Promise<void> => {
			setRenaming(true);
			try {
				const result = await renameMergeFieldEverywhere({
					from,
					to,
					merge,
					pipelineId,
				});
				// Re-run the merge-key scan: which columns are In use just changed.
				setMergeKeysByTemplateId({});
				onChange((prev) => {
					const g = selectedGroup(normalizeBulkGenerate(prev));
					const imports = renameKeyInImports(
						ensureGroupMergeImports(g),
						result.from,
						result.to,
					);
					return withSelectedGroup(prev, {
						defaultMergeFields: renameMergeKeyInDefaults(
							g.defaultMergeFields ?? defaultMergeFields,
							result.from,
							result.to,
						),
						mergeImports: imports,
					});
				});
				if (result.failures.length > 0) {
					toast.error(
						td("renamedWithProblems", { to: result.to }),
						td("couldNotUpdate", { list: result.failures.join("; ") }),
					);
				} else {
					toast.success(
						td("renamed", { from: result.from, to: result.to }),
						describeRename(result),
					);
				}
			} catch (err) {
				if (err instanceof MergeKeyRenameError) {
					toast.error(td("cantRename"), err.message);
					return;
				}
				toast.error(
					td("renameFailed"),
					err instanceof Error ? err.message : String(err),
				);
			} finally {
				setRenaming(false);
			}
		},
		[pipelineId, defaultMergeFields, onChange, td],
	);

	/**
	 * Selecting a row here previews it on the canvas beside the drawer — the same
	 * hydrate the editor's own row picker runs. Harmless when the canvas holds a
	 * different template: nothing is bound, so nothing is swapped.
	 */
	const loadRowPreview = useCallback(
		(rowId: string | null) => {
			const row = rowId
				? (storeData.rows.find((r) => r.id === rowId) ?? null)
				: null;
			const values = row ? mergeRowRenderValues(row) : null;
			const spec = row ? resolveMergeAiSpec(row) : null;
			void loadRowIntoEditor(values, {
				hops: row?.aiContent?.hops,
				targetKey: spec && spec.kind !== "invalid" ? spec.targetKey : undefined,
				storylineId: row?.aiContent?.storylineId,
				generationId: row?.aiContent?.generationId,
				storylineSpec: spec?.kind === "storyline" ? spec : undefined,
			}).catch((err) => {
				toast.error(
					td("previewFailed"),
					err instanceof Error ? err.message : String(err),
				);
			});
		},
		[storeData.rows, td],
	);

	/* ── Run ────────────────────────────────────────────────────────── */

	const runState = useGenerateRun({
		config,
		ctx,
		fullCtx,
		pipelineId,
		pipelineName,
		ratios,
		reframe,
		likedClips,
		narrateSlides,
		karaoke,
		musicBed,
		onPersistRow: (groupId, row) => {
			onChange((prev) => {
				const g = findGroup(prev, groupId);
				const imports = writeRowThroughImports(
					ensureGroupMergeImports(g),
					row.id,
					() => row,
				);
				return patchGroup(prev, groupId, { mergeImports: imports });
			});
		},
	});
	const {
		generating,
		progress,
		status,
		results,
		createdTemplates,
		errors,
		jobs,
		run: runRaw,
	} = runState;

	const touchDrag = useGroupTreeTouchDrag({
		enabled: !generating && !filterActive,
		onDragId: setDragGroupId,
		onHint: setDropHint,
		onDrop: applyGroupDrop,
		onExpand: (id) => setExpandedGroupIds((prev) => new Set(prev).add(id)),
	});

	// Every finished run — from a button here or from an MCP relay call — has put
	// new videos in the review queue, so tell the parent to refetch. Wrapped once
	// at the source rather than at each call site so a future button cannot
	// forget, and notified even on partial failure: the videos that did render
	// are queued and should be selectable.
	const run = useCallback(
		async (...args: Parameters<typeof runRaw>) => {
			try {
				return await runRaw(...args);
			} finally {
				onGenerated?.();
			}
		},
		[runRaw, onGenerated],
	);

	const jobCount = jobs.length;
	const composedActiveCount = (group.mergeData?.rows ?? []).filter(
		(r) => !r.ignored,
	).length;

	const canGenerate =
		!!ctx && !generating && jobCount > 0 && missingRatios.length === 0;

	const jobCountByGroup = useMemo(() => {
		const clips = toGenerateClips(likedClips);
		const out: Record<string, number> = {};
		for (const g of groups) {
			if (g.id === group.id) {
				out[g.id] = jobCount;
				continue;
			}
			const data = g.mergeData ?? { rows: [] };
			out[g.id] = expandGenerateJobs(
				data,
				g.clipMatch ?? { expand: "rows" },
				mergeLikedClipsWithRows(clips, data),
			).length;
		}
		return out;
	}, [groups, group.id, jobCount, likedClips]);

	const selectedVideoCount = countSelectedVideos(
		generateSlots,
		jobCountByGroup,
	);
	// lib's generateCtaLabel / generateCtaHint keep the English; shown here in the UI language.
	const templatesCtaLabel =
		selectedVideoCount > 0
			? tb("cta.labelCount", { count: selectedVideoCount })
			: tb("cta.label");
	const templatesCtaHintEnglish = generateCtaHint({
		hasCtx: !!ctx,
		generating,
		selected: generateSlots,
		groups,
		jobCountByGroup,
		videoCount: selectedVideoCount,
	});
	const templatesCtaHint = templatesCtaHintEnglish
		? CTA_HINT_KEYS[templatesCtaHintEnglish]
			? tb(`cta.hints.${CTA_HINT_KEYS[templatesCtaHintEnglish]}` as never)
			: templatesCtaHintEnglish
		: null;
	const canGenerateSelection =
		!!ctx && !generating && selectedVideoCount > 0 && generateSlots.size > 0;
	const assignedSlotCount = assignedSlotKeys(groups).length;

	const downloadResultsCsv = useCallback(() => {
		if (results.length === 0) return;
		const ids = assignedRatios(config).map((r) => r.ratioId);
		const multi = ids.length > 1;
		const urlColumns = multi
			? ids.map(
					(id) => `${OUTPUT_FIELD_KEYS.videoUrl}_${ratioColumnSuffix(id)}`,
				)
			: [OUTPUT_FIELD_KEYS.videoUrl];
		const columns = [...storeColumns, ...urlColumns];

		const byJob = new Map<
			number,
			{ values: Record<string, string>; urls: Record<string, string> }
		>();
		for (const r of results) {
			let entry = byJob.get(r.jobIndex);
			if (!entry) {
				entry = { values: r.values, urls: {} };
				byJob.set(r.jobIndex, entry);
			}
			const key = multi
				? `${OUTPUT_FIELD_KEYS.videoUrl}_${ratioColumnSuffix(r.ratioId ?? "")}`
				: OUTPUT_FIELD_KEYS.videoUrl;
			entry.urls[key] = r.videoUrl;
		}

		downloadCsv(
			`${(pipelineName || "generate").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}-results`,
			serializeCsv(
				columns,
				[...byJob.entries()]
					.sort((a, b) => a[0] - b[0])
					.map(([, entry]) => {
						const out: Record<string, string> = {};
						for (const col of storeColumns) out[col] = entry.values[col] ?? "";
						for (const col of urlColumns) out[col] = entry.urls[col] ?? "";
						return out;
					}),
			),
		);
	}, [results, config, storeColumns, pipelineName]);

	/* ── MCP relay ──────────────────────────────────────────────────── */

	// Refs keep the handlers pointed at the latest closures without
	// re-registering on every render.
	const mcpRef = useRef({ run });
	mcpRef.current = { run };
	const configRef = useRef(config);
	configRef.current = config;
	const publishRef = useRef(publish);
	publishRef.current = publish;
	const likedClipsRef = useRef(likedClips);
	likedClipsRef.current = likedClips;
	const saveTableRef = useRef(saveTable);
	saveTableRef.current = saveTable;
	const lastErrors = runState.lastErrors;
	const lastFraming = runState.lastFraming;
	const lastPlanned = runState.lastPlanned;

	/** Wait until what the last `onChange` wrote is what a run would read (a busy machine takes a while). */
	const waitForConfig = useCallback(async (landed: (c: BulkGenerateConfig) => boolean) => {
		const started = Date.now();
		while (Date.now() - started < 3000) {
			if (landed(normalizeBulkGenerate(configRef.current))) return;
			await new Promise((r) => setTimeout(r, 50));
		}
	}, []);

	/**
	 * Render against what the pipeline has *stored*, not whatever this page holds
	 * in memory. Without this a back-to-back `pipeline_set_generate_section →
	 * generate_run` can render against the stale config, because the live-sync
	 * broadcast has not landed yet, and a clip liked since the page opened is not
	 * in the run. Answers with the liked clips and Auto settings for the run.
	 */
	const syncSettingsFromDb = useCallback(async (): Promise<StoredRunInputs | undefined> => {
		// A guest's pipeline, and one saved on this device, are not in the database.
		if (!pipelineId || guest || isLocalPipelineId(pipelineId)) return undefined;
		// Unread, the run would go by what this page opened with, which can be days old: it ends here instead.
		const stored = await readStoredPipeline(pipelineId);
		const gs = stored?.generation_settings;
		if (!stored || !gs) return undefined;
		const inputs = readStoredRunInputs(stored);

		const nextBulk = gs.bulkGenerate
			? normalizeBulkGenerate(gs.bulkGenerate as BulkGenerateConfig)
			: undefined;
		if (nextBulk) onChange(() => nextBulk);
		if (typeof gs.minClipLength === "number")
			onClipLengthChange("min", gs.minClipLength);
		if (typeof gs.maxClipLength === "number")
			onClipLengthChange("max", gs.maxClipLength);

		// Wait for React to commit, snapshotting everything a run reads — a change
		// that only touches outputQuality would otherwise match immediately and
		// let the render use the old quality.
		if (nextBulk) {
			const want = runConfigSnapshot(nextBulk);
			await waitForConfig((c) => runConfigSnapshot(c) === want);
		}
		return await inputs;
	}, [pipelineId, guest, onChange, onClipLengthChange, waitForConfig]);
	const syncRef = useRef(syncSettingsFromDb);
	syncRef.current = syncSettingsFromDb;

	// Advertise which pipeline's Generate tab is mounted so the relay can
	// auto-switch before claiming a job for another of the user's pipelines.
	useEffect(() => {
		if (!pipelineId) return;
		setMcpRelayPipelineId(pipelineId);
		return () => {
			if (getMcpRelayPipelineId() === pipelineId) setMcpRelayPipelineId(null);
		};
	}, [pipelineId]);

	useEffect(() => {
		if (!pipelineId) return;
		const scoped = (args: Record<string, unknown>) => {
			if (args.pipelineId && args.pipelineId !== pipelineId) {
				throw new Error(
					"A different pipeline's Generate tab is targeted. Open that pipeline's Generate tab and retry.",
				);
			}
		};

		/**
		 * `generate_run`, `generate_videos_from_csv` and `generate_videos_from_clips`
		 * are the same engine now — the only difference is what they do to the table
		 * first (import a CSV, or switch to multiplying).
		 */
		const runRelay = async (
			args: Record<string, unknown>,
			onProgress?: McpProgress,
			mode?: "csv" | "clips",
		) => {
			scoped(args);
			// The in-page AI calls this too, with no job behind it.
			const queued = relayJobRuns(isPipelineRenderTool);
			const stored = await syncRef.current();
			// What went wrong beside the videos themselves; joins errors[] in the answer.
			const notes: string[] = [];

			const liveCfg = normalizeBulkGenerate(configRef.current);
			const slots = slotsFromGenerateArgs(args, liveCfg.groups ?? []);

			if (!slots && typeof args.groupId === "string" && args.groupId.trim()) {
				const wanted = args.groupId.trim();
				onChange((prev) => selectGroup(prev, wanted));
				if ((liveCfg.groups ?? []).some((g) => g.id === wanted)) {
					await waitForConfig((c) => c.selectedGroupId === wanted);
				}
			}

			const focused = selectedGroup(normalizeBulkGenerate(configRef.current));
			if ((mode === "csv" || mode === "clips") && isFolder(focused)) {
				throw new NothingToRenderError(
					"That id is a folder. Import CSV or clips on a video group.",
				);
			}
			if (!slots) {
				if (isFolder(focused)) {
					const folderErr = folderGenerateError(
						normalizeBulkGenerate(configRef.current).groups ?? [],
						focused.id,
					);
					if (folderErr) throw new NothingToRenderError(folderErr);
				} else {
					const missing = missingRatioTemplates(configRef.current);
					if (missing.length > 0) {
						throw new NothingToRenderError(
							missing[0] === "none"
								? "This group has no template assigned. Use pipeline_set_template_group or pipeline_set_generate_section to assign one size."
								: `Assign a template for ${missing.join(", ")} on the selected group. Each size needs its own template — use pipeline_set_generate_section with templatesByRatio (or pipeline_set_template_group).`,
						);
					}
				}
			}

			const csvText = typeof args.csv === "string" ? args.csv.trim() : "";
			const fileUrl = typeof args.fileUrl === "string" ? args.fileUrl.trim() : "";
			if (mode === "csv" && csvText && fileUrl) {
				throw new NothingToRenderError("Pass csv or fileUrl, not both.");
			}
			if (mode === "csv" && (csvText || fileUrl)) {
				const boundKeys = [
					...new Set(Object.values(mergeKeysByTemplateId).flat()),
				];
				let label = "CSV";
				let imported: ReturnType<typeof importCsvIntoMergeData>;
				if (fileUrl) {
					const table = await readTableFromUrl(
						fileUrl,
						typeof args.fileName === "string" ? args.fileName : undefined,
						typeof args.sheet === "string" ? args.sheet : undefined,
					);
					imported = importTableIntoMergeData(table.sheet, boundKeys);
					label = table.name;
				} else {
					imported = importCsvIntoMergeData(csvText, boundKeys);
				}
				if (fileUrl && imported.rowCount === 0) {
					throw new NothingToRenderError("That file has no rows under a header.");
				}
				const created = createMergeImport({
					source: "csv",
					label,
					selected: true,
					data: imported.data,
				});
				assertCanAddImportRows(ensureGroupMergeImports(focused), created.data.rows.length);
				onChange((prev) => {
					const g = selectedGroup(normalizeBulkGenerate(prev));
					return withSelectedGroup(prev, {
						mergeImports: addMergeImport(ensureGroupMergeImports(g), created, {
							selectOnly: true,
						}),
					});
				});
				setStoreData(imported.data);
				setMergeEditorImportId(created.id);
				// Kept before anything renders: the table is there whatever becomes of the run.
				try {
					await saveTableRef.current?.({ groupId: focused.id, addImport: created });
				} catch (err) {
					notes.push(`The table was not saved on the pipeline: ${err instanceof Error ? err.message : String(err)}`);
				}
				// Let the write land so the run below sees the imported rows.
				await waitForConfig((c) => (selectedGroup(c).mergeImports ?? []).some((i) => i.id === created.id));
			}
			if (mode === "clips") {
				const clipIds = Array.isArray(args.clipIds)
					? (args.clipIds as unknown[]).map(String)
					: undefined;
				onChange((prev) =>
					withSelectedGroup(prev, {
						clipMatch: {
							...selectedGroup(normalizeBulkGenerate(prev)).clipMatch,
							expand: "clips×rows",
							...(clipIds ? { clipIds } : {}),
						},
					}),
				);
				await waitForConfig((c) => {
					const match = selectedGroup(c).clipMatch;
					return match?.expand === "clips×rows" && (!clipIds || JSON.stringify(match.clipIds) === JSON.stringify(clipIds));
				});
				// With some clips unread, one that is missing may well be liked.
				for (const id of stored?.liked.unread ? [] : clipsNotLiked(clipIds, stored?.liked.clips ?? likedClipsRef.current)) {
					notes.push(`${id} is not a liked clip on this pipeline's selected files, so it was left out.`);
				}
			}

			const runMode = String(args.mode ?? "all");
			const from = Number(args.fromRow) || 1;
			const to = Number(args.toRow) || Number.MAX_SAFE_INTEGER;
			const range =
				runMode === "one"
					? { from, to: from }
					: runMode === "range"
						? { from, to }
						: undefined;
			const importIds = Array.isArray(args.importIds)
				? (args.importIds as unknown[]).map(String).filter(Boolean)
				: undefined;
			const videos = await mcpRef.current.run(
				{
					...range,
					...(slots ? { slots } : {}),
					narrateSlides:
						typeof args.narrateSlides === "boolean"
							? args.narrateSlides
							: undefined,
					voiceId:
						typeof args.voiceId === "string" && args.voiceId.trim()
							? args.voiceId.trim()
							: undefined,
					...(importIds?.length ? { importIds } : {}),
					...(stored ? { stored } : {}),
					queued,
				},
				onProgress,
			);
			const errors = [...lastErrors(), ...notes];
			// Answered ok, a run that made nothing sends its caller on to check and post a video there is not.
			if (videos.length === 0) {
				const why = nothingMadeMessage(errors);
				// No video was tried, so none failed here, unless this browser cannot make one at all.
				throw lastPlanned() === 0 && isWebCodecsSupported() ? new NothingToRenderError(why) : new Error(why);
			}
			const payload = {
				ok: true,
				mode: runMode,
				jobs: lastPlanned(),
				count: videos.length,
				videos,
				errors,
				// How each clip's footage was framed and why (lib/bulk-generate/reframe-framing.ts).
				framing: lastFraming(),
			};
			const { enrichToolResult } = await import("@/lib/mcp/workflow");
			return enrichToolResult(
				mode === "clips" ? "generate_videos_from_clips" : "generate_run",
				{
					...payload,
					publish: stored?.agent.posting.publish ?? publishRef.current,
				},
			);
		};

		registerMcpRelayHandler("generate_run", (args, onProgress) =>
			runRelay(args, onProgress),
		);
		registerMcpRelayHandler("generate_videos_from_csv", (args, onProgress) =>
			runRelay(
				{ ...args, mode: args.fromRow || args.toRow ? "range" : "all" },
				onProgress,
				"csv",
			),
		);
		registerMcpRelayHandler("generate_videos_from_clips", (args, onProgress) =>
			runRelay(args, onProgress, "clips"),
		);
		registerMcpRelayHandler("clip_generate_ideas", async (args, onProgress) => {
			const base = defaultMcpRelayHandlers.clip_generate_ideas;
			if (!base) throw new Error("clip_generate_ideas handler missing");
			const result = (await base(args, onProgress)) as {
				ideas?: Array<{
					title?: string;
					start_sec?: number;
					end_sec?: number;
					text?: string;
				}>;
			};
			const fileId = String(args.fileId ?? "");
			const ideas = (result.ideas ?? []).map((idea) => ({
				fileId,
				provider: typeof args.provider === "string" ? args.provider : undefined,
				sourceName:
					typeof args.sourceVideoName === "string"
						? args.sourceVideoName
						: undefined,
				sourceUrl:
					typeof args.sourceVideoUrl === "string"
						? args.sourceVideoUrl
						: undefined,
				startSec: Number(idea.start_sec) || 0,
				endSec: Number(idea.end_sec) || 0,
				title: idea.title,
				text: idea.text,
			}));
			if (ideas.length > 0) {
				onChange((prev) => addIdeaTemplateGroups(prev, ideas));
			}
			return result;
		});
	}, [pipelineId, mergeKeysByTemplateId, setStoreData, onChange, lastErrors, lastFraming]);

	return (
		<div data-tour="bulk-generate" className="space-y-2.5">
			{mcpRelayActive && (
				<div className="flex items-start gap-2 rounded-lg border border-amber-8/30 bg-amber-9/10 px-2.5 py-2 text-11px leading-snug text-amber-12">
					<Loader2 className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 animate-spin text-amber-11" />
					<span>
						{tb.rich("notices.renderingInTab", {
							b: (chunks) => <span className="font-semibold">{chunks}</span>,
						})}
					</span>
				</div>
			)}

			{legacyNotice && (
				<div className="flex items-start gap-2 rounded-lg border border-border bg-background-tertiary px-2.5 py-2 text-11px leading-snug text-text-secondary">
					<Info className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-text-muted" />
					<span className="flex-1">
						<span className="font-semibold text-text-primary">
							{tb("notices.oldPlanner")}
						</span>{" "}
						{legacyNotice}
					</span>
					<button
						type="button"
						onClick={() => setLegacyNotice(null)}
						title={tb("notices.dismiss")}
						className="text-text-muted transition-colors hover:text-text-primary"
					>
						<X size={12} />
					</button>
				</div>
			)}

			{/* Templates — pipeline sizes, then collapsible groups */}
			<div data-tour="templates-section" className="min-w-0 overflow-x-hidden rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2">
				<div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
					<span className="flex items-center gap-1.5 text-10px font-semibold text-text-secondary uppercase tracking-wider">
						<Layers size={12} className="text-primary" /> {tb("templates.heading")}
						{groups.length > 1 ? (
							<span className="font-normal text-text-muted">
								{groups.length}
							</span>
						) : null}
					</span>
					<div className="flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1">
						{assignedSlotCount > 1 ? (
							<>
								<button
									type="button"
									disabled={generating}
									onClick={() => setGenerateSlots(selectAllSlots(groups))}
									className="text-9px font-semibold text-text-muted hover:text-text-primary disabled:opacity-50"
								>
									{tb("templates.selectAll")}
								</button>
								<button
									type="button"
									disabled={generating || generateSlots.size === 0}
									onClick={() => setGenerateSlots(new Set())}
									className="text-9px font-semibold text-text-muted hover:text-text-primary disabled:opacity-50"
								>
									{tb("templates.clear")}
								</button>
							</>
						) : null}
						<button
							type="button"
							onClick={() => void handleRefresh()}
							disabled={refreshing || generating}
							className="flex items-center gap-1 text-9px font-semibold text-text-muted hover:text-text-primary disabled:opacity-50 transition-colors"
							title={tb("templates.refreshTitle")}
						>
							{refreshing ? (
								<Loader2 className="w-3 h-3 animate-spin" />
							) : (
								<RefreshCw className="w-3 h-3" />
							)}
							{tb("templates.refresh")}
						</button>
						<button
							type="button"
							disabled={generating}
							onClick={() => {
								const id = newTemplateGroupId();
								setGroupQuery("");
								onChange((prev) => {
									const n = normalizeBulkGenerate(prev);
									const parentId = nestParentId(
										n.groups ?? [],
										n.selectedGroupId,
									);
									const err = placeGroupError(n, {
										id,
										kind: "video",
										parentId,
									});
									if (err) {
										toast.error(err);
										return prev;
									}
									setExpandedGroupIds((ids) => new Set(ids).add(id));
									return upsertGroup(
										prev,
										{
											id,
											name: `Group ${videoGroups(n.groups ?? []).length + 1}`,
											parentId,
											templatesByRatio: emptySlotsForPipelineRatios(prev),
										},
										true,
									);
								});
							}}
							data-tour="template-group-new"
							className="flex items-center gap-1 text-9px font-semibold text-primary hover:underline disabled:opacity-50"
						>
							<Plus className="w-3 h-3" /> {tb("templates.new")}
						</button>
						<button
							type="button"
							disabled={generating}
							title={tb("templates.folderTitle")}
							onClick={() => {
								setGroupQuery("");
								onChange((prev) => {
									const result = createFolderResult(prev, {
										name: uniqueGroupName(prev, "Folder"),
									});
									if (!result.ok) {
										toast.error(result.error);
										return prev;
									}
									const created = result.config.groups?.find(
										(g) =>
											isFolder(g) &&
											!(prev.groups ?? []).some((x) => x.id === g.id),
									);
									if (created) {
										setExpandedGroupIds((ids) => new Set(ids).add(created.id));
									}
									return result.config;
								});
							}}
							className="flex items-center gap-1 text-9px font-semibold text-text-muted hover:text-primary disabled:opacity-50"
						>
							<FolderPlus className="w-3 h-3" /> {tb("templates.folder")}
						</button>
						<button
							type="button"
							disabled={generating}
							title={tb("templates.importTitle")}
							aria-expanded={importOpen}
							onClick={() => (importOpen ? closeImport() : setImportOpen(true))}
							className="flex items-center gap-1 text-9px font-semibold text-text-muted hover:text-primary disabled:opacity-50"
						>
							<FileJson className="w-3 h-3" /> {tb("templates.import")}
						</button>
					</div>
				</div>
				{importOpen ? (
					<div className="space-y-1.5 rounded-lg border border-border bg-background p-2">
						<label className="block text-9px font-semibold text-text-secondary">
							{tb("templates.importLabel")}
							<textarea
								// biome-ignore lint/a11y/noAutofocus: opened by the Import link to paste into at once
								autoFocus
								value={importText}
								onChange={(e) => {
									setImportText(e.target.value);
									setImportError(null);
								}}
								onKeyDown={(e) => {
									if (e.key === "Escape") {
										e.stopPropagation();
										closeImport();
									}
								}}
								rows={6}
								spellCheck={false}
								placeholder={tb("templates.importPlaceholder")}
								className="mt-1 w-full resize-y rounded border border-border bg-background-secondary px-1.5 py-1 font-mono text-10px text-text-primary outline-none focus:border-primary"
							/>
						</label>
						<input
							type="text"
							value={importName}
							onChange={(e) => setImportName(e.target.value)}
							placeholder={
								importPreview?.ok && importPreview.name
									? importPreview.name
									: tb("templates.importNamePlaceholder")
							}
							aria-label={tb("templates.importNameLabel")}
							className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-10px text-text-primary outline-none focus:border-primary"
						/>
						{importError ? (
							<p role="alert" className="text-9px text-red-11">
								{importError}
							</p>
						) : importPreview?.ok ? (
							<p className="text-9px text-text-muted">
								{tb("templates.importSummary", {
									tracks: importPreview.tracks,
									clips: importPreview.clips,
									size: importPreview.sizeKey,
								})}
							</p>
						) : null}
						<div className="flex items-center gap-1.5">
							<button
								type="button"
								disabled={importing || generating || !importPreview?.ok}
								onClick={() => void handleImportJson()}
								className="flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 py-1 text-9px font-semibold text-primary hover:bg-primary/20 disabled:opacity-50"
							>
								{importing ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
								{importing ? tb("templates.importing") : tb("templates.importAction")}
							</button>
							<button
								type="button"
								onClick={closeImport}
								className="rounded px-2 py-1 text-9px text-text-muted hover:text-text-primary"
							>
								{tb("templates.cancel")}
							</button>
						</div>
					</div>
				) : null}

				<div className="min-w-0 space-y-1.5">
					<span className="text-9px font-semibold text-text-muted uppercase tracking-wider">
						{tb("templates.sizes")}
					</span>
					<div className="flex min-w-0 flex-wrap items-center gap-1">
						{pipelineSizes.map((id) => {
							const sizeState = ratioCheckState(generateSlots, groups, id);
							const hasAssigned = groups.some((g) =>
								assignedSlotsForGroup(g).some((s) => s.ratioId === id),
							);
							return (
								<span
									key={id}
									className="inline-flex items-center gap-1 rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-10px font-mono font-semibold text-text-primary"
								>
									<MixedCheck
										state={sizeState}
										disabled={generating || !hasAssigned}
										label={tb("templates.generateEveryRatio", { ratio: id })}
										onToggle={() =>
											setGenerateSlots((prev) => toggleRatio(prev, groups, id))
										}
									/>
									{id}
									<button
										type="button"
										disabled={generating}
										aria-label={tb("templates.removeRatio", { ratio: id })}
										title={tb("templates.removeRatioTitle", { ratio: id })}
										onClick={() =>
											onChange((prev) => removePipelineRatio(prev, id))
										}
										className="text-text-muted hover:text-red-11 disabled:opacity-50"
									>
										<X className="w-2.5 h-2.5" />
									</button>
								</span>
							);
						})}
					</div>
					<select
						value=""
						disabled={generating}
						aria-label={tb("templates.addSizeAria")}
						onChange={(e) => {
							const id = e.target.value;
							if (!id) return;
							if (id === "__custom") {
								setShowCustomSize(true);
								setCustomSizeError(null);
								return;
							}
							void addPipelineSize(id);
						}}
						data-tour="template-sizes"
						className="w-full min-w-0 max-w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-10px text-text-primary outline-none focus:border-primary disabled:opacity-50"
					>
						<option value="">
							{pipelineSizes.length
								? tb("templates.addSize")
								: tb("templates.chooseSize")}
						</option>
						{REFRAME_RATIO_PRESETS.filter(
							(p) => !pipelineSizes.includes(p.id),
						).map((preset) => (
							<option key={preset.id} value={preset.id}>
								{preset.label} · {preset.desc}
							</option>
						))}
						<option value="__custom">{tb("templates.custom")}</option>
					</select>
					{showCustomSize && (
						<div className="flex flex-wrap items-end gap-1.5">
							<label className="text-9px text-text-secondary">
								{tb("templates.width")}
								<input
									type="number"
									min={1}
									step={1}
									value={customWidth}
									onChange={(e) => setCustomWidth(e.target.value)}
									className="mt-0.5 w-20 rounded border border-border bg-background-secondary px-1.5 py-1 text-10px text-text-primary"
								/>
							</label>
							<label className="text-9px text-text-secondary">
								{tb("templates.height")}
								<input
									type="number"
									min={1}
									step={1}
									value={customHeight}
									onChange={(e) => setCustomHeight(e.target.value)}
									className="mt-0.5 w-20 rounded border border-border bg-background-secondary px-1.5 py-1 text-10px text-text-primary"
								/>
							</label>
							{Number(customWidth) > 0 && Number(customHeight) > 0 ? (
								<span className="pb-1 text-9px text-text-muted">
									{sizeKeyFromPixels(Number(customWidth), Number(customHeight))}
								</span>
							) : null}
							<button
								type="button"
								disabled={generating}
								onClick={submitCustomSize}
								className="rounded border border-primary/40 bg-primary/10 px-1.5 py-1 text-9px font-semibold text-primary hover:bg-primary/20 disabled:opacity-50"
							>
								{tb("templates.add")}
							</button>
							<button
								type="button"
								onClick={() => {
									setShowCustomSize(false);
									setCustomSizeError(null);
								}}
								className="text-9px text-text-muted hover:text-text-primary"
							>
								{tb("templates.cancel")}
							</button>
						</div>
					)}
					{customSizeError && (
						<p className="text-9px text-red-11 leading-relaxed">
							{customSizeError}
						</p>
					)}
					<p className="text-9px text-text-muted leading-relaxed break-words">
						{tb("templates.sizesHelp")}
					</p>
				</div>

				{groups.length > 6 && (
					<label className="relative block">
						<Search className="pointer-events-none absolute left-1.5 top-1/2 h-3 w-3 -translate-y-1/2 text-text-muted" />
						<input
							value={groupQuery}
							onChange={(e) => setGroupQuery(e.target.value)}
							placeholder={tb("templates.filterGroups")}
							disabled={generating}
							className="w-full rounded border border-border bg-background-secondary py-1 pl-6 pr-1.5 text-11px text-text-primary outline-none focus:border-primary disabled:opacity-50"
						/>
					</label>
				)}

				<div className={`space-y-1.5 ${dragGroupId ? "select-none" : ""}`}>
					{visibleGroups.length === 0 ? (
						<p className="px-2 py-2 text-10px text-text-muted">
							{groupQuery.trim()
								? tb("templates.noMatch")
								: tb("templates.noGroups")}
						</p>
					) : (
						visibleGroups.map((g) => {
							const selected = g.id === group.id;
							const expanded = expandedGroupIds.has(g.id);
							const folder = isFolder(g);
							const depth = nodeDepth(groups, g.id);
							const assigned = Object.values(g.templatesByRatio ?? {}).filter(
								Boolean,
							).length;
							const nodeSlots = assignedSlotsForNode(g, groups);
							const hint = dropHint?.id === g.id ? dropHint.where : null;
							const lastVideo =
								isVideoGroup(g) && videoGroups(groups).length <= 1;
							return (
								// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: drop target for dragging a group row; from the keyboard the row's Move up / Move down buttons reorder it
								<div
									key={g.id}
									ref={selected ? selectedGroupRowRef : undefined}
									data-group-drop-id={g.id}
									data-group-drop-folder={folder ? "true" : undefined}
									onDragOver={(e) => {
										if (!dragGroupId || filterActive) return;
										e.preventDefault();
										const rect = e.currentTarget.getBoundingClientRect();
										const where = dropWhereAtY(e.clientY, rect, folder);
										setDropHint({ id: g.id, where });
										if (folder && where === "into") {
											setExpandedGroupIds((prev) => new Set(prev).add(g.id));
										}
									}}
									onDrop={(e) => {
										e.preventDefault();
										if (dropHint && dropHint.id === g.id && dragGroupId) {
											applyGroupDrop(dragGroupId, g.id, dropHint.where);
										}
										setDragGroupId(null);
										setDropHint(null);
									}}
									onDragLeave={() => {
										setDropHint((prev) => (prev?.id === g.id ? null : prev));
									}}
									className={`rounded-md border ${
										selected
											? "border-primary/40 bg-primary/5"
											: "border-border/60 bg-background-secondary/40"
									} ${hint === "into" ? "ring-1 ring-primary/50" : ""} ${
										dragGroupId === g.id ? "opacity-60" : ""
									}`}
									style={{ marginLeft: treeMode ? depth * 12 : 0 }}
								>
									{hint === "before" ? (
										<div className="h-0.5 bg-primary" />
									) : null}
									<div className="group/row flex min-w-0 items-center gap-0.5 px-1 py-0.5">
										<button
											type="button"
											disabled={generating}
											title={tb("group.moveUp")}
											aria-label={tb("group.moveUpAria", { name: g.name })}
											onClick={() => moveSibling(g.id, -1)}
											className="shrink-0 p-0.5 text-text-muted hover:text-text-primary disabled:opacity-40 opacity-0 group-hover/row:opacity-100 focus:opacity-100"
										>
											<span className="block text-8px leading-none">▲</span>
										</button>
										<button
											type="button"
											disabled={generating}
											title={tb("group.moveDown")}
											aria-label={tb("group.moveDownAria", { name: g.name })}
											onClick={() => moveSibling(g.id, 1)}
											className="shrink-0 p-0.5 text-text-muted hover:text-text-primary disabled:opacity-40 opacity-0 group-hover/row:opacity-100 focus:opacity-100"
										>
											<span className="block text-8px leading-none">▼</span>
										</button>
										<button
											type="button"
											draggable={!generating && !filterActive}
											aria-label={tb("group.dragAria", { name: g.name })}
											onDragStart={(e) => {
												e.dataTransfer.effectAllowed = "move";
												setDragGroupId(g.id);
											}}
											onDragEnd={() => {
												setDragGroupId(null);
												setDropHint(null);
											}}
											onPointerDown={touchDrag.onPointerDown(g.id)}
											onPointerMove={touchDrag.onPointerMove}
											onPointerUp={touchDrag.onPointerUp}
											onPointerCancel={touchDrag.onPointerCancel}
											className="shrink-0 cursor-grab touch-none p-0.5 text-text-muted hover:text-text-primary active:cursor-grabbing"
										>
											<GripVertical className="w-3 h-3" />
										</button>
										<MixedCheck
											state={groupCheckState(generateSlots, g, groups)}
											disabled={generating || nodeSlots.length === 0}
											label={tb("group.generateAria", { name: g.name })}
											onToggle={() =>
												setGenerateSlots((prev) => toggleGroup(prev, g, groups))
											}
										/>
										<button
											type="button"
											disabled={generating}
											aria-expanded={expanded}
											aria-label={
												expanded
													? tb("group.collapseAria", { name: g.name })
													: tb("group.expandAria", { name: g.name })
											}
											onClick={() => {
												setExpandedGroupIds((prev) => {
													const next = new Set(prev);
													if (next.has(g.id)) next.delete(g.id);
													else next.add(g.id);
													return next;
												});
												if (!expanded) {
													onChange((prev) => selectGroup(prev, g.id));
												}
											}}
											className="shrink-0 p-1 text-text-muted hover:text-text-primary disabled:opacity-50"
										>
											{expanded ? (
												<ChevronDown className="w-3.5 h-3.5" />
											) : (
												<ChevronRight className="w-3.5 h-3.5" />
											)}
										</button>
										<div className="flex min-w-0 flex-1 items-center gap-1">
											{expanded ? (
												<input
													value={g.name}
													disabled={generating}
													aria-label={tb("group.nameAria")}
													onFocus={() =>
														onChange((prev) => selectGroup(prev, g.id))
													}
													onChange={(e) =>
														onChange((prev) =>
															renameGroup(prev, g.id, e.target.value),
														)
													}
													className="min-w-0 flex-1 rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary outline-none focus:border-primary disabled:opacity-50"
												/>
											) : (
												<button
													type="button"
													disabled={generating}
													onClick={() => {
														setExpandedGroupIds((prev) =>
															new Set(prev).add(g.id),
														);
														onChange((prev) => selectGroup(prev, g.id));
													}}
													className="min-w-0 flex-1 truncate px-1.5 py-1 text-left text-11px font-medium text-text-secondary hover:text-text-primary disabled:opacity-50"
													title={g.name}
												>
													{g.name}
													{g.composeError ? (
														<span
															className="ml-1 font-normal text-red-11"
															title={g.composeError}
														>
															{tb("group.composeFailed")}
														</span>
													) : null}
													<span className="ml-1 font-normal text-text-muted">
														{folder
															? tb("group.videosCount", {
																	count: flattenVideosInTreeOrder(groups, g.id).length,
																})
															: assigned > 0
																? `${assigned}/${pipelineSizes.length || assigned}`
																: pipelineSizes.length
																	? `0/${pipelineSizes.length}`
																	: tb("group.empty")}
													</span>
												</button>
											)}
											{!folder && normalized.masterGroupId === g.id ? (
												<span
													className="shrink-0 rounded bg-primary/15 px-1 py-px text-8px font-semibold uppercase tracking-wide text-primary"
													title={tb("group.defaultWrapTitle")}
												>
													{tb("group.defaultWrap")}
												</span>
											) : null}
										</div>
										{pendingDeleteGroupId === g.id ? (
											// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: only keeps clicks on the Remove/Cancel buttons from reaching the row; those buttons are the controls
											<div
												className="flex shrink-0 items-center gap-1"
												onClick={(e) => e.stopPropagation()}
											>
												<button
													type="button"
													disabled={generating}
													title={tb("group.removeConfirmTitle")}
													onClick={(e) => {
														e.stopPropagation();
														onChange((prev) => deleteGroup(prev, g.id));
														setPendingDeleteGroupId(null);
													}}
													className="rounded bg-red-9 px-1.5 py-0.5 text-10px font-medium text-white hover:bg-red-10 disabled:opacity-60"
												>
													{tb("group.remove")}
												</button>
												<button
													type="button"
													disabled={generating}
													onClick={(e) => {
														e.stopPropagation();
														setPendingDeleteGroupId(null);
													}}
													className="rounded border border-border bg-background-tertiary px-1.5 py-0.5 text-10px font-medium text-text-secondary hover:text-text-primary disabled:opacity-60"
												>
													{tb("group.cancel")}
												</button>
											</div>
										) : (
											<>
												{!folder ? (
													<button
														type="button"
														disabled={generating}
														title={tb("group.mergeFieldsTitle")}
														aria-label={tb("group.mergeFieldsAria", { name: g.name })}
														onClick={(e) => {
															e.stopPropagation();
															onChange((prev) => selectGroup(prev, g.id));
															setMergeModalGroupId(g.id);
														}}
														className="shrink-0 p-1 text-text-muted hover:text-primary disabled:opacity-40"
													>
														<Braces className="w-3 h-3" />
													</button>
												) : null}
												{folder ? (
													<>
														<button
															type="button"
															disabled={generating}
															title={tb("group.newGroupUnderTitle", { name: g.name })}
															aria-label={tb("group.newGroupUnderAria", { name: g.name })}
															onClick={(e) => {
																e.stopPropagation();
																const id = newTemplateGroupId();
																setGroupQuery("");
																onChange((prev) => {
																	const n = normalizeBulkGenerate(prev);
																	const err = placeGroupError(n, {
																		id,
																		kind: "video",
																		parentId: g.id,
																	});
																	if (err) {
																		toast.error(err);
																		return prev;
																	}
																	setExpandedGroupIds((ids) =>
																		new Set(ids).add(g.id).add(id),
																	);
																	return upsertGroup(
																		prev,
																		{
																			id,
																			name: `Group ${videoGroups(n.groups ?? []).length + 1}`,
																			parentId: g.id,
																			templatesByRatio:
																				emptySlotsForPipelineRatios(prev),
																		},
																		true,
																	);
																});
															}}
															className="shrink-0 p-1 text-text-muted hover:text-primary disabled:opacity-40"
														>
															<Plus className="w-3 h-3" />
														</button>
														<button
															type="button"
															disabled={generating}
															title={tb("group.newFolderUnderTitle", { name: g.name })}
															aria-label={tb("group.newFolderUnderAria", { name: g.name })}
															onClick={(e) => {
																e.stopPropagation();
																setGroupQuery("");
																onChange((prev) => {
																	const result = createFolderResult(prev, {
																		name: uniqueGroupName(prev, "Folder"),
																		parentId: g.id,
																	});
																	if (!result.ok) {
																		toast.error(result.error);
																		return prev;
																	}
																	const created = result.config.groups?.find(
																		(x) =>
																			isFolder(x) &&
																			!(prev.groups ?? []).some(
																				(y) => y.id === x.id,
																			),
																	);
																	if (created) {
																		setExpandedGroupIds((ids) =>
																			new Set(ids).add(g.id).add(created.id),
																		);
																	}
																	return result.config;
																});
															}}
															className="shrink-0 p-1 text-text-muted hover:text-primary disabled:opacity-40"
														>
															<FolderPlus className="w-3 h-3" />
														</button>
													</>
												) : null}
												{!folder ? (
													// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: only keeps clicks on the actions menu button and its items from reaching the row; those buttons are the controls
													<div
														className="relative shrink-0"
														onClick={(e) => e.stopPropagation()}
													>
														<button
															type="button"
															disabled={generating}
															title={tb("group.actionsTitle")}
															aria-label={tb("group.moreActionsAria", { name: g.name })}
															aria-expanded={wrapMenuGroupId === g.id}
															onClick={() =>
																setWrapMenuGroupId((prev) =>
																	prev === g.id ? null : g.id,
																)
															}
															className={`p-1 text-text-muted hover:text-primary disabled:opacity-40 ${
																selected || expanded || wrapMenuGroupId === g.id
																	? ""
																	: "opacity-0 group-hover/row:opacity-100 focus:opacity-100"
															}`}
														>
															<MoreHorizontal className="w-3 h-3" />
														</button>
														{wrapMenuGroupId === g.id ? (
															<div className="absolute right-0 z-20 mt-0.5 min-w-[11rem] rounded border border-border bg-background-secondary py-0.5 shadow-lg">
																<button
																	type="button"
																	className="block w-full px-2 py-1 text-left text-10px text-text-secondary hover:bg-background-tertiary hover:text-text-primary"
																	onClick={() => {
																		onChange((prev) =>
																			setMasterGroupId(
																				prev,
																				normalized.masterGroupId === g.id
																					? null
																					: g.id,
																			),
																		);
																		setWrapMenuGroupId(null);
																	}}
																>
																	{normalized.masterGroupId === g.id
																		? tb("group.stopDefaultWrap")
																		: tb("group.useDefaultWrap")}
																</button>
															</div>
														) : null}
													</div>
												) : null}
												{!folder ? (
													<button
														type="button"
														disabled={generating || duplicatingGroupId !== null}
														title={tb("group.duplicateTitle")}
														aria-label={tb("group.duplicateAria", { name: g.name })}
														onClick={(e) => {
															e.stopPropagation();
															void duplicateGroup(g.id);
														}}
														className="shrink-0 p-1 text-text-muted hover:text-primary disabled:opacity-40"
													>
														{duplicatingGroupId === g.id ? (
															<Loader2 className="w-3 h-3 animate-spin" />
														) : (
															<Copy className="w-3 h-3" />
														)}
													</button>
												) : null}
												<button
													type="button"
													disabled={generating || lastVideo}
													title={
														lastVideo
															? tb("group.lastVideoGroup")
															: folder
																? tb("group.removeFolderTitle", { name: g.name })
																: tb("group.removeGroupTitle", { name: g.name })
													}
													onClick={(e) => {
														e.stopPropagation();
														if (deleteGroupError(normalized, g.id)) return;
														setPendingDeleteGroupId(g.id);
													}}
													className="shrink-0 p-1 text-text-muted hover:text-red-11 disabled:opacity-40"
												>
													<Trash2 className="w-3 h-3" />
												</button>
											</>
										)}
									</div>
									{!folder ? (
										<GroupSizeLoadButtons
											groupId={g.id}
											ratioIds={pipelineSizes}
											templatesByRatio={g.templatesByRatio ?? {}}
											currentTemplateId={currentTemplateId}
											onLoad={(id, gid, rid) =>
												openEditor(id, { groupId: gid, ratioId: rid })
											}
											disabled={generating}
											selectedSlots={generateSlots}
											onToggleSlot={(gid, rid) =>
												setGenerateSlots((prev) => toggleSlot(prev, gid, rid))
											}
											visibleRenderIds={visibleRenderIds}
											onToggleRender={(templateId) =>
												onChange((prev) =>
													setRenderTemplateVisible(prev, templateId),
												)
											}
										/>
									) : null}
									{expanded && !folder ? (
										<div className="border-t border-border/50 px-2 py-2">
											<RatioTemplates
												embedded
												ratioIds={pipelineSizes}
												templatesByRatio={g.templatesByRatio ?? {}}
												templates={templates}
												mergeKeysByTemplateId={mergeKeysByTemplateId}
												onRefresh={handleRefresh}
												onAssign={(ratioId, templateId) =>
													assignRatio(g.id, ratioId, templateId)
												}
												onUnassign={(ratioId) => unassignRatio(g.id, ratioId)}
												onCreateForRatio={(ratioId) =>
													createForRatio(g.id, ratioId)
												}
												onCopyToRatio={(fromId, toRatioId) =>
													copyToRatio(g.id, fromId, toRatioId)
												}
												templateMetaById={templateMetaById}
												onAdaptToRatio={(fromRatio, toRatio) =>
													adaptToRatio(g.id, fromRatio, toRatio)
												}
												ratioSync={g.ratioSync}
												onSetAutoUpdate={(ratioId, autoUpdate) =>
													setRatioAutoUpdate(g.id, ratioId, autoUpdate)
												}
												onOpenEditor={(id, rid) =>
													openEditor(id, { groupId: g.id, ratioId: rid })
												}
												disabled={generating}
												currentUserId={currentUserId}
												onDeleteTemplate={deleteOwnedTemplate}
												deletingTemplateId={deletingTemplateId}
											/>
										</div>
									) : null}
									{hint === "after" ? (
										<div className="h-0.5 bg-primary" />
									) : null}
								</div>
							);
						})
					)}
					{treeMode && dragGroupId && !filterActive ? (
						<button
							type="button"
							data-group-drop-id={GROUP_DROP_ROOT_ID}
							onDragOver={(e) => {
								e.preventDefault();
								setDropHint({ id: GROUP_DROP_ROOT_ID, where: "after" });
							}}
							onDrop={(e) => {
								e.preventDefault();
								if (dragGroupId) {
									applyGroupDrop(dragGroupId, GROUP_DROP_ROOT_ID, "after");
								}
								setDragGroupId(null);
								setDropHint(null);
							}}
							className={`w-full rounded border border-dashed px-2 py-1 text-9px text-text-muted ${
								dropHint?.id === GROUP_DROP_ROOT_ID
									? "border-primary text-primary"
									: "border-border"
							}`}
						>
							{tb("templates.dropToRoot")}
						</button>
					) : null}
				</div>

				<div className="sticky bottom-0 z-10 -mx-2.5 -mb-2.5 mt-2 space-y-1.5 border-t border-border bg-background-tertiary px-2.5 py-2">
					<button
						type="button"
						disabled={!canGenerateSelection}
						title={templatesCtaHint ?? templatesCtaLabel}
						onClick={() => void run({ slots: slotsFromKeys(generateSlots) })}
						className={`w-full flex items-center justify-center gap-1.5 px-2 py-2 rounded-md text-11px font-semibold transition-colors ${
							canGenerateSelection
								? "bg-primary text-primary-foreground hover:bg-primary/90"
								: "bg-background-secondary text-text-muted cursor-not-allowed"
						}`}
					>
						{generating ? (
							<>
								<Loader2 className="w-3.5 h-3.5 animate-spin" />
								{tb("cta.generating", {
									progress: progress ? `${progress.done}/${progress.total}` : "…",
								})}
							</>
						) : (
							<>
								<Wand2 className="w-3.5 h-3.5" />
								{templatesCtaLabel}
							</>
						)}
					</button>
					{templatesCtaHint ? (
						<p className="text-9px leading-relaxed text-text-muted">
							{templatesCtaHint}
						</p>
					) : null}
					{generating && status ? (
						<p className="flex items-center gap-1.5 text-10px text-text-muted">
							<Loader2 className="w-3 h-3 animate-spin" />
							{status}
						</p>
					) : null}
				</div>
			</div>

			{results.length > 0 && (guest || (pipelineId && isLocalPipelineId(pipelineId))) && (
				<div className="rounded-lg border border-primary/40 bg-primary/5 p-2.5 space-y-2">
					<p className="text-10px font-semibold text-primary">
						{tb("results.renderedLocal", { count: results.length })}
					</p>
					<button
						type="button"
						onClick={() =>
							window.dispatchEvent(
								new CustomEvent("open-pipeline-tab", { detail: { pipelineId, tab: "publish" } }),
							)
						}
						className="w-full px-2 py-1.5 rounded border border-primary/40 bg-background-secondary text-text-secondary hover:text-text-primary text-10px font-semibold"
					>
						{tb("results.openToReview")}
					</button>
					<GenerateFootageNotices results={results} />
				</div>
			)}
			{results.length > 0 && !guest && !(pipelineId && isLocalPipelineId(pipelineId)) && (
				<div className="rounded-lg border border-primary/40 bg-primary/5 p-2.5 space-y-2">
					<p className="text-10px font-semibold text-primary">
						{tb("results.rendered", { count: results.length })}
					</p>
					<button
						type="button"
						onClick={downloadResultsCsv}
						className="w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded border border-primary/40 bg-background-secondary text-text-secondary hover:text-text-primary hover:border-primary/60 text-10px font-semibold transition-colors"
					>
						<Download className="w-3 h-3" /> {tb("results.downloadCsv")}
					</button>
					<GenerateFontNotices results={results} />
					<GenerateFootageNotices results={results} />
				</div>
			)}

			{createdTemplates.length > 0 && ctx && (
				<div className="rounded-lg border border-primary/40 bg-primary/5 p-2.5 space-y-1">
					<p className="text-10px font-semibold text-primary">
						{tb("results.created", { count: createdTemplates.length })}
					</p>
					<div className="flex flex-col gap-0.5 max-h-32 overflow-y-auto scrollbar-thin">
						{createdTemplates.map(({ id, label }) => (
							<a
								key={id}
								href={`${ctx.editorUrlPrefix}/${id}`}
								target="_blank"
								rel="noreferrer"
								className="text-9px text-text-secondary hover:text-primary flex items-center gap-1 truncate"
							>
								<ExternalLink className="w-2.5 h-2.5 shrink-0" /> {label}
							</a>
						))}
					</div>
				</div>
			)}

			{errors.length > 0 && (
				<div className="rounded-lg border border-red-8/30 bg-red-9/5 p-2.5 space-y-0.5">
					{errors.map((msg, i) => (
						<p key={i} className="text-9px text-red-11 leading-relaxed">
							{msg}
						</p>
					))}
				</div>
			)}

			{mergeModalGroupId && (
				<MergeFieldsModal
					open
					onOpenChange={(next) => {
						if (!next) {
							setMergeModalGroupId(null);
							setMergeEditorImportId(null);
						}
					}}
					pipelineId={pipelineId ?? null}
					group={findGroup(normalized, mergeModalGroupId)}
					boundKeys={boundKeysForGroup(
						findGroup(normalized, mergeModalGroupId),
						mergeKeysByTemplateId,
					)}
					mergeData={
						findGroup(normalized, mergeModalGroupId).mergeData ?? { rows: [] }
					}
					onPatchGroup={(patch) => {
						const gid = mergeModalGroupId;
						onChange((prev) => patchGroup(prev, gid, patch));
					}}
					generating={generating || renaming}
					canGenerate={canGenerate && composedActiveCount > 0}
					jobCount={Math.max(jobCount, composedActiveCount)}
					onGenerate={(range) => {
						void run(range);
					}}
					likedClips={likedClips}
					activeImportId={mergeEditorImportId}
					onActiveImportIdChange={setMergeEditorImportId}
					sourceFiles={sourceFiles}
					storeReady={
						findGroup(normalized, mergeModalGroupId).id === group.id &&
						hydratedGroupId === mergeModalGroupId
					}
					defaultMergeFields={
						findGroup(normalized, mergeModalGroupId).defaultMergeFields ??
						DEFAULT_DEFAULT_MERGE_FIELDS
					}
					onRenameKeyEverywhere={(from, to) => renameKeyEverywhere(from, to)}
					onLoadRow={loadRowPreview}
					onForkRow={(rowId) => {
						if (!pipelineId) return;
						void fetch("/api/pipeline-row-fork", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								pipelineId,
								groupId: mergeModalGroupId,
								rowId,
							}),
						}).then(async (res) => {
							if (!res.ok) {
								const j = (await res.json().catch(() => ({}))) as {
									error?: string;
								};
								toast.error(
									td("forkFailed"),
									j.error ?? res.statusText,
								);
								return;
							}
							const body = (await res.json()) as {
								templatesByRatio?: Record<string, string>;
							};
							const first = Object.values(body.templatesByRatio ?? {})[0];
							if (first) openEditor(first);
						});
					}}
					onUnforkRow={(rowId) => {
						if (!pipelineId) return;
						void fetch("/api/pipeline-row-fork", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								pipelineId,
								groupId: mergeModalGroupId,
								rowId,
								unfork: true,
							}),
						}).then(async (res) => {
							if (!res.ok) {
								const j = (await res.json().catch(() => ({}))) as {
									error?: string;
								};
								toast.error(
									td("unforkFailed"),
									j.error ?? res.statusText,
								);
							}
						});
					}}
				/>
			)}
		</div>
	);
};

export default BulkGenerateSection;
