/**
 * project-edit.ts — the open project as the edit that is saved, built in one
 * step from the stores and the live engines.
 *
 * Two places write it: the editor's save (editor-host.tsx), and the copy of
 * what is not saved yet, kept in this browser (services/unsaved-copy.ts). That
 * copy is made while the page closes, when nothing can be waited for. So the
 * modules are loaded ahead (`loadProjectEdit`) and the edit itself waits for
 * nothing, which also means that no change can land between its clips, its
 * undo steps and the hash a caller takes beside it.
 *
 * It only reads the project: what a save leaves in the stores (`mergeValues`),
 * the save puts there.
 */

import type { Project } from "@actioneditor/core";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import {
	type ClipNotice,
	openReelToShotstack,
	type ORProject,
	type ShotstackEdit,
} from "@/lib/template/converter";
import { assignLocalMediaUrls, heldOnlyByBlob } from "@/packages/actioneditor-editor/services/local-projects";
import {
	boundTemplateFor,
	saveTargetMismatch,
} from "@/packages/actioneditor-editor/services/project-template-binding";
import {
	EDIT_HISTORY_MERGE_KEY,
	serializeHistory,
} from "@/packages/actioneditor-editor/stores/history-persistence";
import { useShotstackMetadataStore } from "@/packages/actioneditor-editor/stores/shotstack-metadata-store";
import {
	buildExtensionsFromEngines,
	type ProjectLike,
	readExtensionsFromProject,
} from "./ext-sync";
import {
	OPENREEL_EXT_MERGE_KEY,
	type OpenReelExtensions,
	serializeExtensions,
} from "./extensions";
import {
	type LiveEngineModules,
	loadLiveEngineModules,
	readLiveEngines,
} from "./live-engines";
import { localMediaIdOf, localMediaUrl } from "./session";
import { syncShapeClipsIntoSideband } from "./sideband/shape-clip";
import { syncSvgClipsIntoSideband } from "./sideband/svg-clip";
import { textClipSidebandRecord } from "./sideband/text-clip";

interface Modules {
	store: typeof import("@/packages/actioneditor-editor/stores/project-store");
	engines: LiveEngineModules;
	files: typeof import("@/packages/actioneditor-editor/services/local-media-persist");
	rowPreview: typeof import("@/packages/actioneditor-editor/editor/generate/row-preview");
}

type Item = Project["mediaLibrary"]["items"][number];

let modules: Modules | null = null;

/** Load what building the edit needs. The editor does it as it opens, so that a page that closes has it. */
export async function loadProjectEdit(): Promise<void> {
	if (modules) return;
	const [store, engines, files, rowPreview] = await Promise.all([
		import("@/packages/actioneditor-editor/stores/project-store"),
		loadLiveEngineModules(),
		import("@/packages/actioneditor-editor/services/local-media-persist"),
		import("@/packages/actioneditor-editor/editor/generate/row-preview"),
	]);
	modules = { store, engines, files, rowPreview };
}

/**
 * Whether the store holds this template as the person edits it, a table row
 * shown on it or not: not the project of a Generate run, not another template
 * that is just being opened.
 */
export function holdsOwnProject(templateId: string): boolean {
	if (!modules) return false;
	const { project, generationInProgress } = modules.store.useProjectStore.getState();
	if (generationInProgress) return false;
	return boundTemplateFor(project.id) !== null && saveTargetMismatch(project.id, templateId) === null;
}

/**
 * Whether the open template is shown as a table row fills it. What is changed
 * then may suit that row alone, so nothing saves it into the template by
 * itself: it is kept beside it, and offered when the template is opened again.
 * Not a project that has no template yet: no other row is made from it, and
 * there is nothing to keep a copy beside. It is saved, without the row.
 */
export function rowShown(): boolean {
	if (!modules?.rowPreview.rowInTemplatesPlace()) return false;
	return boundTemplateFor(modules.store.useProjectStore.getState().project.id) !== null;
}

/** Whether the row on the canvas is this one of the table. */
export const isShownRow = (rowId: string): boolean => modules?.rowPreview.shownRowId() === rowId;

/** Take a table row off the canvas, in this step: the editor is left. Whether there was one in the template's place. */
export function takeRowOff(): boolean {
	const shown = rowShown();
	modules?.rowPreview.leaveRowPreview();
	return shown;
}

/** Whether a clip's file is only in this browser, so that the account's template is saved without it. */
export function hasFilesOnlyHere(): boolean {
	if (!modules) return false;
	const { rowPreview, files } = modules;
	return rowPreview.withoutRow((project) => files.mediaOnlyInThisBrowser(project).length > 0);
}

/**
 * Before a save to this device: each file the open project holds only as a
 * blob goes into IndexedDB, and its item in the store keeps the `local://` src
 * that names it there.
 */
export async function keepLocalFiles(): Promise<void> {
	const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
	const before = useProjectStore.getState().project;
	const local = await assignLocalMediaUrls(before.id, before.mediaLibrary.items);
	const live = useProjectStore.getState().project;
	if (!local.changed || live.id !== before.id) return;
	// By id: an item added while the blobs were written stays.
	const srcs = new Map(local.items.map((item) => [item.id, item.originalUrl]));
	const items = live.mediaLibrary.items.map((item) => {
		const src = srcs.get(item.id);
		return src && src !== item.originalUrl ? { ...item, originalUrl: src } : item;
	});
	useProjectStore.setState({ project: { ...live, mediaLibrary: { ...live.mediaLibrary, items } } });
}

export interface BuiltProjectEdit {
	/** The store's project it was built from, without a table row that is shown on it, unless it is for that row. */
	project: Project;
	/** Its library as the edit names it. */
	items: Item[];
	edit: ShotstackEdit;
	/** What the live engines hold beyond ShotStack's assets; null when they are not up. */
	extensions: OpenReelExtensions | null;
	/** The merge fields written for this edit (its undo steps, its extensions), by key. */
	mergeValues: Record<string, string>;
	notices: ClipNotice[];
	/** For `row`: a clip is in it without its file, which is only in this browser yet. */
	leavesFilesOut: boolean;
}

/**
 * Where the edit goes. `device`: a file that exists only in this browser is
 * named by the blob it is kept under (`local://`). `row`: the account's
 * template, which other computers open, so such a file is left out of it.
 */
export type ProjectEditFor = "row" | "device";

type ClipRecords = Record<string, Record<string, unknown>>;

const namedByBlob = (item: Item): Item =>
	heldOnlyByBlob(item) ? { ...item, originalUrl: localMediaUrl(item.id) } : item;

const withoutLocalSrc = (item: Item): Item =>
	localMediaIdOf(item.originalUrl) ? { ...item, originalUrl: undefined } : item;

/** The saved assets without a `local://` src, which the converter falls back to for a clip whose item has none. */
function withoutLocalAssetSrcs(raw: ClipRecords | undefined): ClipRecords | undefined {
	if (!raw) return raw;
	return Object.fromEntries(
		Object.entries(raw).map(([clipId, record]) => {
			const asset = record.originalAsset as { src?: unknown } | undefined;
			if (typeof asset?.src !== "string" || !localMediaIdOf(asset.src)) return [clipId, record];
			const { src: _here, ...rest } = asset;
			return [clipId, { ...record, originalAsset: rest }];
		}),
	);
}

function withMergeValues(
	merge: ReadonlyArray<{ find: string; replace: string }>,
	values: Record<string, string>,
): Array<{ find: string; replace: string }> {
	const left = new Map(Object.entries(values).map(([key, value]) => [normalizeMergeKey(key), { find: key, replace: value }]));
	const out = merge.map((entry) => {
		const key = normalizeMergeKey(entry.find);
		const own = left.get(key);
		left.delete(key);
		return own ? { ...entry, replace: own.replace } : entry;
	});
	return [...out, ...left.values()];
}

/**
 * The store's project as an edit, in one step, and without the table row that
 * may be shown on it. With that row, as it is shown, when the edit goes to the
 * own template of `forRow`. `loadProjectEdit` has to have run.
 */
export function buildProjectEdit(where: ProjectEditFor, forRow?: string): BuiltProjectEdit {
	if (!modules) throw new Error("The editor's modules are not loaded yet");
	// A property edit sits in a 600ms debounce before it reaches the undo stack,
	// and the last thing a person touches is exactly the edit most likely still
	// pending. Land it first, or the history written is missing the newest step.
	modules.store.commitPendingClipHistory();
	const loaded = modules;
	return loaded.rowPreview.withoutRow((project) => editOf(project, where, loaded), forRow);
}

function editOf(project: Project, where: ProjectEditFor, modules: Modules): BuiltProjectEdit {
	const { clipUndoStack } = modules.store.useProjectStore.getState();
	const shot = (project as unknown as ORProject)._shotstack ?? {};
	const metadata = useShotstackMetadataStore.getState().getMetadata();
	const items = project.mediaLibrary.items.map(where === "device" ? namedByBlob : withoutLocalSrc);

	// Live text, shape and SVG clips go back into their records, which are what
	// the export reads: position, text, scale, opacity and every style property
	// as they are now, not as they were opened.
	const textClipData = { ...(shot.textClipData ?? {}) } as ClipRecords;
	const shapeClipData = { ...(shot.shapeClipData ?? {}) } as ClipRecords;
	const svgClipData = { ...(shot.svgClipData ?? {}) } as ClipRecords;
	let extensions: OpenReelExtensions | null = null;
	try {
		const engines = modules.engines.store?.useEngineStore.getState();
		// Every clip the engine holds, a record or not: a title added from the
		// timeline used to have none and was dropped by the export.
		for (const tc of engines?.getTitleEngine()?.getAllTextClips() ?? []) {
			textClipData[tc.id] = textClipSidebandRecord(tc, textClipData[tc.id], project.settings);
		}
		const graphicsEngine = engines?.getGraphicsEngine();
		// Shared with saveProjectAsTemplate, so an agent or park save writes the same size.
		if (graphicsEngine?.getAllShapeClips) {
			syncShapeClipsIntoSideband(shapeClipData, graphicsEngine.getAllShapeClips(), project.settings);
		}
		// SVGs the same way: one added in the editor had no entry and was in no
		// save, and a move, resize or turn of an imported one was not read back.
		if (graphicsEngine?.getAllSVGClips) {
			syncSvgClipsIntoSideband(svgClipData, graphicsEngine.getAllSVGClips(), project.settings);
		}
		// What has no ShotStack equivalent rides in the __OPENREEL_EXT__ merge
		// field, built by the helper the pipeline's save uses too.
		extensions = buildExtensionsFromEngines({
			...readLiveEngines(modules.engines),
			project: {
				...project,
				mediaLibrary: { ...project.mediaLibrary, items },
			} as unknown as ProjectLike,
			existing: readExtensionsFromProject(project as unknown as ProjectLike),
		});
		if (where === "row") {
			extensions.object3dClips = extensions.object3dClips?.map((clip) =>
				localMediaIdOf(clip.modelSrc as string | undefined) ? { ...clip, modelSrc: undefined } : clip,
			);
		}
	} catch (err) {
		// An engine that is not up: the records as they were opened.
		console.warn("[project-edit] the live engines could not be read:", err);
	}

	// Into this edit's own merge fields, not the ones of the save before: read
	// from the store as it was, text animations, letter spacing, masks and crops
	// were one save behind, and lost if the tab closed.
	const mergeValues: Record<string, string> = {
		[EDIT_HISTORY_MERGE_KEY]: serializeHistory(clipUndoStack),
		...(extensions ? { [OPENREEL_EXT_MERGE_KEY]: serializeExtensions(extensions) } : {}),
	};
	const rawClipData = (metadata.rawClipData ?? shot.rawClipData) as ClipRecords | undefined;
	const notices: ClipNotice[] = [];
	const edit = openReelToShotstack(
		{
			...(project as unknown as ORProject),
			mediaLibrary: {
				...project.mediaLibrary,
				items: items as unknown as ORProject["mediaLibrary"]["items"],
			},
			_shotstack: {
				...shot,
				textClipData,
				shapeClipData,
				svgClipData,
				merge: withMergeValues((metadata.merge ?? []) as Array<{ find: string; replace: string }>, mergeValues),
				rawClipData: where === "row" ? withoutLocalAssetSrcs(rawClipData) : rawClipData,
				captionSourceBySubtitleId: (metadata.captionSourceBySubtitleId ??
					shot.captionSourceBySubtitleId) as NonNullable<ORProject["_shotstack"]>["captionSourceBySubtitleId"],
				backgroundClipData: metadata.backgroundClipData ?? shot.backgroundClipData,
				background: metadata.background ?? shot.background,
				fonts: metadata.fonts ?? shot.fonts,
				soundtrack: metadata.soundtrack ?? shot.soundtrack,
				outputOverrides: metadata.outputOverrides ?? shot.outputOverrides,
			},
		},
		{ onClipNotice: (notice) => notices.push(notice) },
	);
	const leavesFilesOut = where === "row" && modules.files.mediaOnlyInThisBrowser(project).length > 0;
	return { project, items, edit, extensions, mergeValues, notices, leavesFilesOut };
}
