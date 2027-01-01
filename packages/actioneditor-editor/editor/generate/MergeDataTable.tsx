"use client";

import { useTranslations } from "use-intl";
import React, { useCallback, useMemo, useRef, useState } from "react";
import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronDown,
	Download,
	EyeOff,
	Film,
	FolderOpen,
	Loader2,
	Pencil,
	Plus,
	Sheet,
	Trash2,
	Upload,
	X,
} from "lucide-react";
import {
	clipIdeaExcerpt,
	formatTime,
	type LikedClip,
} from "@/lib/bulk-generate/liked-clips";
import {
	clipIdeaFromLiked,
	exportMergeDataCsv,
	importTableIntoMergeData,
	type MergeData,
	type MergeRow,
} from "@/lib/bulk-generate/merge-data";
import {
	AI_STORYLINE_KEY,
	MERGE_AI_FLAT_COLUMNS,
	aiStorylineJsonError,
	isAiAvatarKey,
	isAiImageKey,
	isAiStorylineKey,
	mergeAiStatusLabel,
	parseAiStorylineDraft,
} from "@/lib/bulk-generate/merge-ai-spec";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import { AvatarLibrarySelect, MergeAiStorylineEditor } from "./MergeAiStorylineEditor";
import { downloadCsv } from "@/lib/bulk-generate/csv";
import {
	FromSourcesButton,
	type MergeSourceFile,
	TABLE_FILE_ACCEPT,
	useTableFileImport,
} from "./useTableFileImport";
import { useMergeDataStore } from "../../stores/merge-data-store";
import { useProjectStore } from "../../stores/project-store";
import { uploadToSource } from "../../services/pipeline-source-upload";
import { toast } from "../../stores/notification-store";
import { LibraryFilePicker } from "../LibraryFilePicker";
import { formatLibraryFolderLabel, type LibraryFolderPick } from "../library-folder-pick";

/**
 * The Merge Data table — one row per video, one column per merge field.
 *
 * This is the only input to generate. It used to be a CSV parsed into React
 * state, which meant a refresh lost the run and there was no way to see what a
 * batch was about to produce; the rows now live on the pipeline's settings, so
 * this is a persisted, editable spreadsheet.
 *
 * A column whose key no template binds is kept and greyed out rather than
 * dropped — a CRM export carries fields nothing uses yet, and silently deleting
 * a user's data to tidy a header is not a trade worth making. Removing one is
 * always an explicit act.
 */

/** How wide a media cell's URL preview may get before it truncates. */
const CELL_CLASS =
	"w-full bg-transparent px-1.5 py-1 text-10px text-text-primary outline-none focus:bg-background-secondary rounded";

function isMediaValue(value: string): boolean {
	return /^https?:\/\//i.test(value.trim());
}

/** Media fields get the upload + clip controls; everything else is plain text. */
function looksLikeMediaColumn(key: string): boolean {
	return (
		isAiImageKey(key) ||
		/(^|_)(CLIP|VIDEO|IMAGE|IMG|PHOTO|AUDIO|MEDIA|LOGO|SRC|URL)(_|$)/.test(key)
	);
}

const StorylineCell: React.FC<{
	row: MergeRow;
	disabled?: boolean;
}> = ({ row, disabled }) => {
	const t = useTranslations("pipelineGenerate.mergeDataTable");
	const setCell = useMergeDataStore((s) => s.setCell);
	const [open, setOpen] = useState(false);
	const value = row.values[AI_STORYLINE_KEY] ?? "";
	const draft = value.trim() ? parseAiStorylineDraft(value) : null;
	const sceneCount = draft?.scenes.length ?? 0;
	const jsonError = aiStorylineJsonError(value);
	const invalid = Boolean(jsonError || (value.trim() && !draft));
	const status = mergeAiStatusLabel(row.aiContent);
	const label = invalid
		? t("invalidJson")
		: [sceneCount > 0 ? t("sceneCount", { count: sceneCount }) : t("editScenes"), status]
				.filter(Boolean)
				.join(" · ");

	return (
		<div className="relative">
			<button
				type="button"
				disabled={disabled}
				onClick={() => setOpen(true)}
				className="w-full truncate rounded px-1.5 py-1 text-left text-10px text-text-primary hover:bg-background-secondary disabled:opacity-50"
				title={jsonError || (invalid ? t("invalidStorylineJson") : value || t("editStorylineScenes"))}
			>
				{label}
			</button>
			{open && (
				<MergeAiStorylineEditor
					value={value}
					statusLabel={status}
					onSave={(next) => {
						const err = aiStorylineJsonError(next);
						if (err) {
							toast.error(t("saveStorylineFailed"), err);
							return;
						}
						setCell(row.id, AI_STORYLINE_KEY, next);
					}}
					onClose={() => setOpen(false)}
				/>
			)}
		</div>
	);
};

const MergeCell: React.FC<{
	row: MergeRow;
	column: string;
	likedClips: LikedClip[];
	uploadFolder: LibraryFolderPick | null;
	onRequestFolder: () => void;
	disabled?: boolean;
}> = ({ row, column, likedClips, uploadFolder, onRequestFolder, disabled }) => {
	const t = useTranslations("pipelineGenerate.mergeDataTable");
	const setCell = useMergeDataStore((s) => s.setCell);
	const setRowClipBinding = useMergeDataStore((s) => s.setRowClipBinding);
	const [uploading, setUploading] = useState(false);
	const fileRef = useRef<HTMLInputElement>(null);

	const value = row.values[column] ?? "";
	const boundClipId = row.clipBindings?.[column] ?? row.clipIdeas?.[column]?.id;
	const boundClip = boundClipId
		? likedClips.find((c) => c.id === boundClipId)
		: undefined;
	const idea = row.clipIdeas?.[column];
	const displayClip = boundClip ?? (idea
		? {
				id: idea.id,
				title: idea.title ?? idea.id,
				text: idea.text,
				startSec: idea.startSec,
				endSec: idea.endSec,
				sourceName: idea.sourceName ?? "",
				provider: idea.provider ?? "",
				providerFileId: idea.providerFileId ?? "",
				sourceUrl: idea.sourceUrl,
			}
		: undefined);
	if (isAiStorylineKey(column)) {
		return <StorylineCell row={row} disabled={disabled} />;
	}
	if (isAiAvatarKey(column)) {
		return (
			<AvatarLibrarySelect
				value={value}
				disabled={disabled}
				noneLabel={t("libraryAvatar")}
				className={CELL_CLASS}
				onChange={(avatarId) => setCell(row.id, column, avatarId)}
			/>
		);
	}

	const isMedia = looksLikeMediaColumn(column) || isMediaValue(value);
	const showIdea = !!displayClip && !value.trim();

	const upload = useCallback(
		async (file: File) => {
			if (!uploadFolder) {
				onRequestFolder();
				return;
			}
			setUploading(true);
			try {
				const up = await uploadToSource({
					provider: uploadFolder.provider,
					sourceId: uploadFolder.sourceId,
					parentFolderId: uploadFolder.folderId,
					file,
				});
				if (!up.url) {
					// An upload that comes back with no URL leaves the cell nothing a
					// render can fetch.
					toast.error(
						t("noDirectLink"),
						t("noDirectLinkHint"),
					);
					return;
				}
				setCell(row.id, column, up.url);
				// An uploaded file is the footage, so drop any clip idea pinned here.
				setRowClipBinding(row.id, column, null);
				toast.success(t("uploaded", { name: up.name }), formatLibraryFolderLabel(uploadFolder));
			} catch (err) {
				toast.error(
					t("uploadFailed"),
					err instanceof Error ? err.message : String(err),
				);
			} finally {
				setUploading(false);
				if (fileRef.current) fileRef.current.value = "";
			}
		},
		[uploadFolder, onRequestFolder, setCell, setRowClipBinding, row.id, column, t],
	);

	return (
		<div className="flex items-center gap-0.5">
			{showIdea && displayClip ? (
				<div
					className="min-w-0 flex-1 px-1.5 py-1 rounded bg-primary/5"
					title={displayClip.text || displayClip.title}
				>
					<div className="text-10px text-primary truncate">
						{displayClip.title}
					</div>
					<div className="text-8px text-text-muted truncate">
						{formatTime(displayClip.startSec)}–{formatTime(displayClip.endSec)}
						{displayClip.endSec > displayClip.startSec
							? ` · ${(displayClip.endSec - displayClip.startSec).toFixed(1)}s`
							: ""}
						{clipIdeaExcerpt(displayClip.text)
							? ` · ${clipIdeaExcerpt(displayClip.text)}`
							: ""}
					</div>
				</div>
			) : (
				<input
					type="text"
					value={value}
					disabled={disabled}
					placeholder={displayClip ? displayClip.title : ""}
					onChange={(e) => setCell(row.id, column, e.target.value)}
					title={value || displayClip?.title}
					className={`${CELL_CLASS} ${displayClip && !value ? "placeholder:text-primary/70 placeholder:italic" : ""}`}
				/>
			)}
			{isMedia && (
				<>
					{likedClips.length > 0 && (
						<div className="relative shrink-0">
							<select
								value={boundClipId ?? ""}
								disabled={disabled}
								onChange={(e) => {
									const id = e.target.value || null;
									const picked = id
										? likedClips.find((c) => c.id === id)
										: undefined;
									setRowClipBinding(
										row.id,
										column,
										id,
										picked ? clipIdeaFromLiked(picked) : null,
									);
								}}
								title={t("likedClipTitle")}
								className="w-6 appearance-none bg-transparent text-9px text-transparent outline-none cursor-pointer"
							>
								<option value="">{t("noClip")}</option>
								{likedClips.map((c, i) => (
									<option key={c.id} value={c.id}>
										{i + 1}. {c.title}
									</option>
								))}
							</select>
							<Film
								size={11}
								className={`pointer-events-none absolute left-0.5 top-0.5 ${
									displayClip ? "text-primary" : "text-text-muted"
								}`}
							/>
						</div>
					)}
					<button
						type="button"
						disabled={disabled || uploading}
						onClick={() => fileRef.current?.click()}
						title={
							uploadFolder
								? t("uploadInto", { folder: formatLibraryFolderLabel(uploadFolder) })
								: t("chooseFolderFirst")
						}
						className="shrink-0 p-0.5 rounded text-text-muted hover:text-text-primary disabled:opacity-50 transition-colors"
					>
						{uploading ? (
							<Loader2 size={11} className="animate-spin" />
						) : (
							<Upload size={11} />
						)}
					</button>
					<input
						ref={fileRef}
						type="file"
						accept="video/*,image/*,audio/*"
						className="hidden"
						onChange={(e) => {
							const file = e.target.files?.[0];
							if (file) void upload(file);
						}}
					/>
				</>
			)}
		</div>
	);
};

export const MergeDataTable: React.FC<{
	likedClips?: LikedClip[];
	/** Rename this key across every ratio template, not just the table. */
	onRenameKeyEverywhere?: (from: string, to: string) => Promise<void> | void;
	/** Hydrate a row into the editor canvas so `//` gutters resolve. */
	onLoadRow?: (rowId: string | null) => void;
	onForkRow?: (rowId: string) => void;
	onUnforkRow?: (rowId: string) => void;
	disabled?: boolean;
	/** CSV becomes a new import instead of replacing the open table. */
	onCreateImport?: (data: MergeData, fileName?: string) => void;
	/** The pipeline's sources; its spreadsheets can be imported from From Sources. */
	sourceFiles?: readonly MergeSourceFile[];
}> = ({
	likedClips = [],
	onRenameKeyEverywhere,
	onLoadRow,
	onForkRow,
	onUnforkRow,
	disabled,
	onCreateImport,
	sourceFiles = [],
}) => {
	const t = useTranslations("pipelineGenerate.mergeDataTable");
	const data = useMergeDataStore((s) => s.data);
	const columns = useMergeDataStore((s) => s.columns());
	const usageByRatio = useMergeDataStore((s) => s.usageByRatio);
	const uploadFolder = useMergeDataStore((s) => s.uploadFolder);
	const setUploadFolder = useMergeDataStore((s) => s.setUploadFolder);
	const loadedRowId = useMergeDataStore((s) => s.loadedRowId);
	/** A run has its own project on the canvas: no row can be shown on the template's. */
	const runOnCanvas = useProjectStore((s) => s.generationInProgress);
	const addRow = useMergeDataStore((s) => s.addRow);
	const deleteRow = useMergeDataStore((s) => s.deleteRow);
	const moveRow = useMergeDataStore((s) => s.moveRow);
	const setRowIgnored = useMergeDataStore((s) => s.setRowIgnored);
	const addColumn = useMergeDataStore((s) => s.addColumn);
	const removeColumn = useMergeDataStore((s) => s.removeColumn);
	const renameColumn = useMergeDataStore((s) => s.renameColumn);
	const setData = useMergeDataStore((s) => s.setData);
	const loadRow = useMergeDataStore((s) => s.loadRow);

	const [pickingFolder, setPickingFolder] = useState(false);
	const [newColumn, setNewColumn] = useState("");
	const [renaming, setRenaming] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [expanded, setExpanded] = useState(true);
	const csvRef = useRef<HTMLInputElement>(null);
	const { readPicked, sheetChooser } = useTableFileImport();

	const boundKeys = useMemo(
		() => [...new Set(Object.values(usageByRatio).flat())],
		[usageByRatio],
	);
	const usageFor = useCallback(
		(key: string) =>
			Object.entries(usageByRatio)
				.filter(([, keys]) => keys.includes(key))
				.map(([ratio]) => ratio),
		[usageByRatio],
	);

	const rows = data.rows;

	const handleImport = useCallback(
		async (file: File) => {
			try {
				const picked = await readPicked(file);
				if (picked === null) return;
				if (picked === "empty") {
					toast.error(t("csvNoRows"));
					return;
				}
				const result = importTableIntoMergeData(picked.table, boundKeys);
				if (result.rowCount === 0) {
					toast.error(t("csvNoRows"));
					return;
				}
				if (onCreateImport) {
					onCreateImport(result.data, picked.name || "CSV");
				} else {
					setData(result.data);
				}
				const notes: string[] = [];
				if (picked.hiddenRows > 0) {
					notes.push(t("hiddenRowsSkipped", { count: picked.hiddenRows }));
				}
				if (result.unknownColumns.length > 0) {
					notes.push(
						t("csvUnknownColumns", {
							columns: result.unknownColumns.join(", "),
							count: result.unknownColumns.length,
						}),
					);
				}
				if (result.missingColumns.length > 0) {
					notes.push(
						t("csvMissingColumns", { columns: result.missingColumns.join(", ") }),
					);
				}
				toast.success(
					t("csvImported", { count: result.rowCount }),
					notes.join(" ") || undefined,
				);
			} catch (err) {
				toast.error(
					t("csvReadFailed"),
					err instanceof Error ? err.message : String(err),
				);
			} finally {
				if (csvRef.current) csvRef.current.value = "";
			}
		},
		[boundKeys, setData, onCreateImport, t, readPicked],
	);

	const commitRename = useCallback(
		async (from: string) => {
			const to = normalizeMergeKey(renameDraft);
			setRenaming(null);
			if (!to || to === from) return;
			if (columns.includes(to)) {
				toast.error(t("columnExists", { name: to }), t("pickAnotherName"));
				return;
			}
			renameColumn(from, to);
			// Templates are where the key actually does something, so the table is
			// only half the rename; the caller rewrites every ratio's clips.
			await onRenameKeyEverywhere?.(from, to);
		},
		[renameDraft, columns, renameColumn, onRenameKeyEverywhere, t],
	);

	const selectRow = useCallback(
		(rowId: string) => {
			const next = loadedRowId === rowId ? null : rowId;
			loadRow(next);
			onLoadRow?.(next);
		},
		[loadedRowId, loadRow, onLoadRow],
	);

	const activeCount = rows.filter((r) => !r.ignored).length;

	return (
		<div className="rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2">
			{sheetChooser}
			<div className="flex items-center justify-between gap-2">
				<button
					type="button"
					onClick={() => setExpanded(!expanded)}
					className="flex items-center gap-2 text-10px font-semibold text-text-secondary uppercase tracking-wider hover:text-text-primary transition-colors"
				>
					<Sheet size={12} className="text-primary" /> {t("title")}
					<ChevronDown
						size={11}
						className={`transition-transform ${expanded ? "rotate-180" : ""}`}
					/>
				</button>
				<span className="text-9px text-text-muted">
					{t("willRun", { active: activeCount, count: rows.length })}
				</span>
			</div>

			{expanded && (
				<>
					<div className="flex flex-wrap items-center gap-1">
						<button
							type="button"
							onClick={() => csvRef.current?.click()}
							disabled={disabled}
							className="flex items-center gap-1 px-1.5 py-1 rounded border border-border bg-background-secondary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-50"
						>
							<Upload className="w-2.5 h-2.5" /> {t("importCsv")}
						</button>
						<FromSourcesButton
							sources={sourceFiles}
							onFile={handleImport}
							disabled={disabled}
							className="flex items-center gap-1 px-1.5 py-1 rounded border border-border bg-background-secondary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-50"
						/>
						<input
							ref={csvRef}
							type="file"
							accept={TABLE_FILE_ACCEPT}
							className="hidden"
							onChange={(e) => {
								const file = e.target.files?.[0];
								if (file) void handleImport(file);
							}}
						/>
						<button
							type="button"
							onClick={() =>
								downloadCsv("merge-data", exportMergeDataCsv(data, boundKeys))
							}
							className="flex items-center gap-1 px-1.5 py-1 rounded border border-border bg-background-secondary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors"
							title={t("exportCsvTitle")}
						>
							<Download className="w-2.5 h-2.5" /> {t("exportCsv")}
						</button>
						<button
							type="button"
							onClick={() => setPickingFolder(true)}
							className="flex items-center gap-1 px-1.5 py-1 rounded border border-border bg-background-secondary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors"
							title={t("uploadFolderTitle")}
						>
							<FolderOpen className="w-2.5 h-2.5" />
							{uploadFolder ? formatLibraryFolderLabel(uploadFolder) : t("uploadFolder")}
						</button>
					</div>

					{columns.length === 0 ? (
						<p className="text-9px text-text-muted leading-relaxed">
							{likedClips.length > 0
								? t("emptyWithClips")
								: t("empty")}
						</p>
					) : (
						<div className="overflow-x-auto scrollbar-thin -mx-2.5 px-2.5">
							<table className="w-full border-collapse text-left">
								<thead>
									<tr>
										<th className="w-16 pb-1 text-8px font-bold text-text-muted uppercase tracking-wider">
											{t("row")}
										</th>
										{columns.map((column) => {
											const usage = usageFor(column);
											const unused = usage.length === 0;
											return (
												<th
													key={column}
													className="min-w-ui-120 pb-1 pr-1 align-bottom"
												>
													{renaming === column ? (
														<div className="flex items-center gap-0.5">
															<input
																type="text"
																autoFocus
																value={renameDraft}
																onChange={(e) => setRenameDraft(e.target.value)}
																onKeyDown={(e) => {
																	if (e.key === "Enter") {
																		e.preventDefault();
																		void commitRename(column);
																	}
																	if (e.key === "Escape") setRenaming(null);
																}}
																className="w-full min-w-0 rounded border border-border bg-background-secondary px-1 py-0.5 text-9px font-mono text-text-primary outline-none focus:border-primary"
															/>
															<button
																type="button"
																onClick={() => void commitRename(column)}
																className="shrink-0 p-0.5 text-text-muted hover:text-text-primary"
																title={t("renameEverywhere")}
															>
																<Check size={10} />
															</button>
														</div>
													) : (
														<div className="space-y-0.5">
															<div className="flex items-center gap-0.5">
																<span
																	className={`truncate text-9px font-mono font-semibold ${
																		unused ? "text-text-muted" : "text-amber-11"
																	}`}
																	title={column}
																>
																	{column}
																</span>
																<button
																	type="button"
																	onClick={() => {
																		setRenameDraft(column);
																		setRenaming(column);
																	}}
																	className="shrink-0 p-0.5 text-text-muted hover:text-text-primary transition-colors"
																	title={t("renameField")}
																>
																	<Pencil size={9} />
																</button>
																<button
																	type="button"
																	onClick={() => removeColumn(column)}
																	className="shrink-0 p-0.5 text-text-muted hover:text-red-11 transition-colors"
																	title={t("deleteColumn", { column })}
																>
																	<X size={10} />
																</button>
															</div>
															<div className="flex flex-wrap gap-0.5">
																{unused ? (
																	<span
																		className="rounded bg-background-secondary px-1 text-8px text-text-muted"
																		title={t("unusedTitle")}
																	>
																		{t("unused")}
																	</span>
																) : (
																	usage.map((ratio) => (
																		<span
																			key={ratio}
																			className="rounded bg-primary/15 px-1 text-8px font-mono text-primary"
																		>
																			{ratio}
																		</span>
																	))
																)}
															</div>
														</div>
													)}
												</th>
											);
										})}
										<th className="w-20 pb-1" />
									</tr>
								</thead>
								<tbody>
									{rows.map((row, index) => {
										const loaded = loadedRowId === row.id;
										return (
											<tr
												key={row.id}
												className={`border-t border-border/60 ${
													row.ignored ? "opacity-45" : ""
												} ${loaded ? "bg-primary/5" : ""}`}
											>
												<td className="py-0.5 pr-1">
													<div className="space-y-0.5">
														<button
															type="button"
															disabled={runOnCanvas}
															onClick={() => selectRow(row.id)}
															title={
																loaded
																	? t("stopPreview")
																	: t("previewRow")
															}
															className={`flex w-full items-center gap-1 rounded px-1 py-0.5 text-9px font-mono disabled:opacity-50 transition-colors ${
																loaded
																	? "bg-primary/20 text-primary"
																	: "text-text-muted hover:text-text-primary"
															}`}
														>
															{index + 1}
															{loaded && <Check size={9} />}
														</button>
														{mergeAiStatusLabel(row.aiContent) && (
															<div
																className={`px-1 text-8px truncate ${
																	row.aiContent?.status === "error"
																		? "text-red-11"
																		: row.aiContent?.status === "ready"
																			? "text-primary"
																			: "text-amber-11"
																}`}
																title={row.aiContent?.error || mergeAiStatusLabel(row.aiContent) || ""}
															>
																{mergeAiStatusLabel(row.aiContent)}
															</div>
														)}
													</div>
												</td>
												{columns.map((column) => (
													<td key={column} className="py-0.5 pr-1">
														<MergeCell
															row={row}
															column={column}
															likedClips={likedClips}
															uploadFolder={uploadFolder}
															onRequestFolder={() => setPickingFolder(true)}
															disabled={disabled}
														/>
													</td>
												))}
												<td className="py-0.5">
													<div className="flex items-center justify-end gap-0.5">
														<button
															type="button"
															disabled={index === 0 || disabled}
															onClick={() => moveRow(row.id, index - 1)}
															className="p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30 transition-colors"
															title={t("moveUp")}
														>
															<ArrowUp size={10} />
														</button>
														<button
															type="button"
															disabled={index === rows.length - 1 || disabled}
															onClick={() => moveRow(row.id, index + 1)}
															className="p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30 transition-colors"
															title={t("moveDown")}
														>
															<ArrowDown size={10} />
														</button>
														<button
															type="button"
															disabled={disabled}
															onClick={() => setRowIgnored(row.id, !row.ignored)}
															className={`p-0.5 transition-colors disabled:opacity-30 ${
																row.ignored
																	? "text-amber-11"
																	: "text-text-muted hover:text-amber-11"
															}`}
															title={row.ignored ? t("includeRow") : t("skipRow")}
														>
															<EyeOff size={10} />
														</button>
														{Object.keys(row.templatesByRatio ?? {}).length > 0 ? (
															<button
																type="button"
																disabled={disabled}
																onClick={() => onUnforkRow?.(row.id)}
																className="p-0.5 text-amber-11 hover:text-text-primary disabled:opacity-30 transition-colors"
																title={t("usePipelineTemplate")}
															>
																↺
															</button>
														) : (
															<button
																type="button"
																disabled={disabled}
																onClick={() => onForkRow?.(row.id)}
																className="p-0.5 text-text-muted hover:text-primary disabled:opacity-30 transition-colors"
																title={t("editAsOwn")}
															>
																✎
															</button>
														)}
														<button
															type="button"
															disabled={disabled}
															onClick={() => deleteRow(row.id)}
															className="p-0.5 text-text-muted hover:text-red-11 disabled:opacity-30 transition-colors"
															title={t("deleteRow")}
														>
															<Trash2 size={10} />
														</button>
													</div>
												</td>
											</tr>
										);
									})}
								</tbody>
							</table>
						</div>
					)}

					<div className="flex flex-wrap items-center gap-1">
						<button
							type="button"
							disabled={disabled}
							onClick={() => addRow()}
							className="flex items-center gap-1 px-1.5 py-1 rounded border border-border bg-background-secondary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-50"
						>
							<Plus className="w-2.5 h-2.5" /> {t("addRow")}
						</button>
						<div className="flex items-center gap-0.5">
							<input
								type="text"
								value={newColumn}
								placeholder={t("newColumn")}
								onChange={(e) => setNewColumn(e.target.value)}
								onKeyDown={(e) => {
									if (e.key !== "Enter") return;
									e.preventDefault();
									if (!normalizeMergeKey(newColumn)) return;
									addColumn(newColumn);
									setNewColumn("");
								}}
								className="w-28 rounded border border-border bg-background-secondary px-1.5 py-1 text-9px font-mono text-text-primary outline-none focus:border-primary"
							/>
							<button
								type="button"
								disabled={!normalizeMergeKey(newColumn)}
								onClick={() => {
									addColumn(newColumn);
									setNewColumn("");
								}}
								className="px-1.5 py-1 rounded border border-border bg-background-secondary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-40"
							>
								{t("addColumn")}
							</button>
							<button
								type="button"
								disabled={disabled}
								onClick={() => {
									for (const key of MERGE_AI_FLAT_COLUMNS) addColumn(key);
								}}
								className="px-1.5 py-1 rounded border border-border bg-background-secondary text-9px font-semibold text-text-secondary hover:text-text-primary hover:border-primary/40 transition-colors disabled:opacity-50"
								title={t("addAiColumnsTitle")}
							>
								{t("addAiColumns")}
							</button>
						</div>
					</div>

					{rows.length > 0 && (
						<p className="text-8px text-text-muted leading-relaxed">
							{t.rich("rowHint", {
								code: (chunks) => <span className="font-mono">{chunks}</span>,
							})}
						</p>
					)}
				</>
			)}

			{pickingFolder && (
				<LibraryFilePicker
					title={t("pickFolderTitle")}
					accept={["video", "image", "audio"]}
					mode="folder"
					folderConfirmLabel={t("uploadHere")}
					onClose={() => setPickingFolder(false)}
					onPickFolder={(folder) => {
						setUploadFolder(folder);
						setPickingFolder(false);
					}}
				/>
			)}
		</div>
	);
};

export default MergeDataTable;
