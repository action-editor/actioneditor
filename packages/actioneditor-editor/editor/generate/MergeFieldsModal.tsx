"use client";

import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { useTranslations } from "use-intl";
import { askConfirm } from "@/lib/editor/web-confirm";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	Braces,
	Copy,
	EyeOff,
	Link2,
	Loader2,
	Plus,
	Trash2,
	Wand2,
} from "lucide-react";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@actioneditor/ui";
import {
	activeMergeRows,
	exampleIngestBody,
	importTableIntoMergeData,
	importJsonIntoMergeData,
	type MergeData,
	type MergeRow,
} from "@/lib/bulk-generate/merge-data";
import {
	addMergeImport,
	composeMergeData,
	createMergeImport,
	deleteMergeImport,
	ensureGroupMergeImports,
	setImportSelected,
	type MergeImport,
} from "@/lib/bulk-generate/merge-imports";
import {
	DEFAULT_DEFAULT_MERGE_FIELDS,
	emptyApiExport,
	type ApiExportConfig,
	type TemplateGroup,
} from "@/lib/bulk-generate/types";
import type { LikedClip } from "@/lib/bulk-generate/liked-clips";
import { toast } from "../../stores/notification-store";
import { ApiExportControls, ChipListEditor } from "./controls";
import { MergeDataTable } from "./MergeDataTable";
import {
	FromSourcesButton,
	type MergeSourceFile,
	TABLE_FILE_ACCEPT,
	useTableFileImport,
} from "./useTableFileImport";

const ALL_TAB = "all";

function formatImportWhen(iso: string): string {
	const ms = Date.parse(iso);
	if (Number.isNaN(ms)) return "";
	try {
		return new Date(ms).toLocaleString(undefined, {
			month: "short",
			day: "numeric",
			hour: "numeric",
			minute: "2-digit",
		});
	} catch {
		return iso.slice(0, 10);
	}
}

export const MergeFieldsModal: React.FC<{
	open: boolean;
	onOpenChange: (open: boolean) => void;
	pipelineId: string | null;
	group: TemplateGroup;
	boundKeys: string[];
	mergeData: MergeData;
	onPatchGroup: (
		patch: Partial<TemplateGroup> & {
			addImport?: boolean;
			selectImportIds?: string[];
			deleteImportId?: string;
		},
	) => void;
	generating: boolean;
	canGenerate: boolean;
	jobCount: number;
	onGenerate: (range?: { from: number; to: number }) => void;
	likedClips?: LikedClip[];
	storeReady?: boolean;
	defaultMergeFields?: string[];
	onRenameKeyEverywhere?: (from: string, to: string) => Promise<void> | void;
	onLoadRow?: (rowId: string | null) => void;
	onForkRow?: (rowId: string) => void;
	onUnforkRow?: (rowId: string) => void;
	activeImportId?: string | null;
	onActiveImportIdChange?: (id: string | null) => void;
	/** The pipeline's sources; its spreadsheets can be imported from From Sources. */
	sourceFiles?: readonly MergeSourceFile[];
}> = ({
	open,
	onOpenChange,
	pipelineId,
	group,
	boundKeys,
	onPatchGroup,
	generating,
	canGenerate,
	jobCount,
	onGenerate,
	likedClips = [],
	storeReady = false,
	defaultMergeFields = DEFAULT_DEFAULT_MERGE_FIELDS,
	onRenameKeyEverywhere,
	onLoadRow,
	onForkRow,
	onUnforkRow,
	activeImportId = null,
	onActiveImportIdChange,
	sourceFiles = [],
}) => {
	const t = useTranslations("editorMisc.mergeFields");
	const [ingestUrl, setIngestUrl] = useState("");
	const [ingestLoading, setIngestLoading] = useState(false);
	const [ingestError, setIngestError] = useState<string | null>(null);
	const [jsonText, setJsonText] = useState("");
	const [tab, setTab] = useState<string>(ALL_TAB);
	const [focusedRow, setFocusedRow] = useState(0);
	const csvRef = useRef<HTMLInputElement>(null);
	const tTable = useTranslations("pipelineGenerate.mergeDataTable");
	const { readPicked, sheetChooser } = useTableFileImport();

	const imports = useMemo(
		() => ensureGroupMergeImports(group),
		[group],
	);
	const composed = useMemo(() => composeMergeData(imports), [imports]);
	const composedActive = useMemo(() => activeMergeRows(composed), [composed]);
	const selectedCount = imports.filter((i) => i.selected).length;
	const generateEnabled = canGenerate && composedActive.length > 0 && !generating;

	const apiExport: ApiExportConfig = group.apiExport ?? emptyApiExport();

	const exampleJson = useMemo(
		() => JSON.stringify(exampleIngestBody(boundKeys), null, 2),
		[boundKeys],
	);

	useEffect(() => {
		if (!open) return;
		setJsonText("");
		setIngestError(null);
		if (!pipelineId) {
			setIngestUrl("");
			setIngestError(t("saveFirst"));
			return;
		}
		let cancelled = false;
		setIngestLoading(true);
		fetch(
			`/api/pipeline-merge-ingest?pipelineId=${encodeURIComponent(pipelineId)}&groupId=${encodeURIComponent(group.id)}`,
			{ credentials: "include" },
		)
			.then(async (res) => {
				const j = (await res.json().catch(() => ({}))) as {
					url?: string;
					error?: string;
				};
				if (!res.ok) throw new Error(j.error || res.statusText);
				return j.url ?? "";
			})
			.then((url) => {
				if (cancelled) return;
				setIngestUrl(url);
			})
			.catch((err) => {
				if (cancelled) return;
				setIngestUrl("");
				setIngestError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!cancelled) setIngestLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [open, pipelineId, group.id, t]);

	useEffect(() => {
		if (tab !== ALL_TAB && !imports.some((i) => i.id === tab)) {
			setTab(ALL_TAB);
			onActiveImportIdChange?.(null);
		}
	}, [imports, tab, onActiveImportIdChange]);

	const copyUrl = useCallback(async () => {
		if (!ingestUrl) return;
		try {
			await navigator.clipboard.writeText(ingestUrl);
			toast.success(t("copied"));
		} catch {
			toast.error(t("copyFailed"));
		}
	}, [ingestUrl, t]);

	const regenerateUrl = useCallback(async () => {
		if (!pipelineId) return;
		setIngestLoading(true);
		setIngestError(null);
		try {
			const res = await fetch(
				`/api/pipeline-merge-ingest?pipelineId=${encodeURIComponent(pipelineId)}&groupId=${encodeURIComponent(group.id)}&regenerate=1`,
				{ credentials: "include" },
			);
			const j = (await res.json().catch(() => ({}))) as {
				url?: string;
				error?: string;
			};
			if (!res.ok) throw new Error(j.error || res.statusText);
			setIngestUrl(j.url ?? "");
			toast.success(t("minted"));
		} catch (err) {
			setIngestError(err instanceof Error ? err.message : String(err));
		} finally {
			setIngestLoading(false);
		}
	}, [pipelineId, group.id, t]);

	const setImports = useCallback(
		(next: MergeImport[]) => {
			onPatchGroup({ mergeImports: next });
		},
		[onPatchGroup],
	);

	const openTab = useCallback(
		(id: string) => {
			setTab(id);
			onActiveImportIdChange?.(id === ALL_TAB ? null : id);
		},
		[onActiveImportIdChange],
	);

	const addImportFromData = useCallback(
		(data: MergeData, source: MergeImport["source"], label: string) => {
			try {
				const created = createMergeImport({ source, label, selected: true, data });
				setImports(addMergeImport(imports, created));
				openTab(created.id);
				toast.success(t("addedRows", { count: data.rows.length }));
				return created;
			} catch (err) {
				toast.error(err instanceof Error ? err.message : t("addFailed"));
				return null;
			}
		},
		[imports, openTab, setImports, t],
	);

	/** A CSV or Excel file, from the picker or from Sources, as a new import. */
	const importTableFile = useCallback(
		async (file: File) => {
			try {
				const picked = await readPicked(file);
				if (picked === null) return;
				if (picked === "empty") {
					toast.error(t("csvNoRows"));
					return;
				}
				const imported = importTableIntoMergeData(picked.table, boundKeys);
				if (imported.rowCount === 0) {
					toast.error(t("csvNoRows"));
					return;
				}
				addImportFromData(imported.data, "csv", picked.name || "CSV");
				if (picked.hiddenRows > 0) {
					toast.info(tTable("hiddenRowsSkipped", { count: picked.hiddenRows }));
				}
			} catch (err) {
				toast.error(err instanceof Error ? err.message : t("csvReadFailed"));
			} finally {
				if (csvRef.current) csvRef.current.value = "";
			}
		},
		[readPicked, boundKeys, addImportFromData, t, tTable],
	);

	const addEmptyImport = useCallback(() => {
		const created = createMergeImport({
			source: "manual",
			label: "Manual",
			selected: true,
			data: { rows: [] },
		});
		setImports(addMergeImport(imports, created));
		openTab(created.id);
	}, [imports, openTab, setImports]);

	const removeImport = useCallback(
		async (imp: MergeImport) => {
			if (imp.data.rows.length > 0) {
				const ok = await askConfirm(
					t("confirmDelete", { label: imp.label, count: imp.data.rows.length }),
					"delete",
				);
				if (!ok) return;
			}
			const next = deleteMergeImport(imports, imp.id);
			setImports(next);
			if (tab === imp.id) {
				openTab(ALL_TAB);
			}
		},
		[imports, openTab, setImports, tab, t],
	);

	const appendFromJson = useCallback(() => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(jsonText);
		} catch {
			toast.error(t("invalidJson"));
			return;
		}
		try {
			const imported = importJsonIntoMergeData(parsed, boundKeys);
			if (imported.rowCount === 0) {
				toast.warning(t("noJsonRows"));
				return;
			}
			addImportFromData(imported.data, "json", "JSON");
			setJsonText("");
		} catch (err) {
			toast.error(err instanceof Error ? err.message : t("importJsonFailed"));
		}
	}, [addImportFromData, boundKeys, jsonText, t]);

	const onKeyBrowse = useCallback(
		(e: React.KeyboardEvent) => {
			if (tab !== ALL_TAB) return;
			if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "j" && e.key !== "k") {
				return;
			}
			const target = e.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.tagName === "SELECT" ||
					target.isContentEditable)
			) {
				return;
			}
			e.preventDefault();
			const max = Math.max(0, composedActive.length - 1);
			setFocusedRow((n) => {
				if (e.key === "ArrowDown" || e.key === "j") return Math.min(max, n + 1);
				return Math.max(0, n - 1);
			});
		},
		[composedActive.length, tab],
	);

	const generateRow = useCallback(
		(row: MergeRow) => {
			const idx = composedActive.findIndex((r) => r.id === row.id);
			if (idx < 0) return;
			onGenerate({ from: idx + 1, to: idx + 1 });
		},
		[composedActive, onGenerate],
	);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="sm:max-w-3xl max-h-[85vh] bg-background flex flex-col overflow-hidden"
				onKeyDown={onKeyBrowse}
			>
				{sheetChooser}
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2">
						<Braces size={16} className="text-primary" />
						{t("title", { name: group.name })}
					</DialogTitle>
					<DialogDescription>
						{t("description")}
					</DialogDescription>
				</DialogHeader>

				<div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
					<section className="rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2">
						<div className="flex items-center justify-between gap-2">
							<span className="text-10px font-semibold text-text-secondary uppercase tracking-wider">
								{t("pastImports")}
							</span>
							<div className="flex items-center gap-1">
								<button
									type="button"
									disabled={generating}
									onClick={() => csvRef.current?.click()}
									className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-9px font-semibold text-text-secondary hover:text-text-primary disabled:opacity-50"
								>
									{t("importCsv")}
								</button>
								<input
									ref={csvRef}
									type="file"
									accept={TABLE_FILE_ACCEPT}
									className="hidden"
									onChange={(e) => {
										const file = e.target.files?.[0];
										if (file) void importTableFile(file);
									}}
								/>
								<FromSourcesButton
									sources={sourceFiles}
									onFile={importTableFile}
									disabled={generating}
									className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-9px font-semibold text-text-secondary hover:text-text-primary disabled:opacity-50"
								/>
								<button
									type="button"
									disabled={generating}
									onClick={addEmptyImport}
									className="inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-9px font-semibold text-text-secondary hover:text-text-primary disabled:opacity-50"
								>
									<Plus className="h-2.5 w-2.5" /> {t("addImport")}
								</button>
							</div>
						</div>
						{imports.length === 0 ? (
							<p className="text-9px text-text-muted leading-relaxed">
								{t("noImports")}
							</p>
						) : (
							<ul className="space-y-1">
								{imports.map((imp) => (
									<li
										key={imp.id}
										className="flex items-center gap-2 rounded border border-border bg-background-secondary px-2 py-1"
									>
										<input
											type="checkbox"
											checked={imp.selected}
											disabled={generating}
											aria-label={t("includeImport", { label: imp.label })}
											onChange={(e) =>
												setImports(
													setImportSelected(imports, imp.id, e.target.checked),
												)
											}
											className="h-3 w-3 accent-primary"
										/>
										<button
											type="button"
											onClick={() => openTab(imp.id)}
											className={`min-w-0 flex-1 text-left text-10px ${
												tab === imp.id
													? "font-semibold text-text-primary"
													: "text-text-secondary hover:text-text-primary"
											}`}
										>
											<span className="block truncate">{imp.label}</span>
											<span className="block text-8px text-text-muted">
												{formatImportWhen(imp.createdAt)}
												{" · "}
												{t("rows", { count: imp.data.rows.length })}
											</span>
										</button>
										<button
											type="button"
											aria-label={t("deleteImport", { label: imp.label })}
											disabled={generating}
											onClick={() => removeImport(imp)}
											className="shrink-0 rounded p-0.5 text-text-muted hover:text-red-11 disabled:opacity-50"
										>
											<Trash2 className="h-3 w-3" />
										</button>
									</li>
								))}
							</ul>
						)}
						<p className="text-8px text-text-muted">
							{composedActive.length > 0
								? t("selectedForGenerateRows", {
										selected: selectedCount,
										total: imports.length,
										count: composedActive.length,
									})
								: t("selectedForGenerate", {
										selected: selectedCount,
										total: imports.length,
									})}
						</p>
					</section>

					<div className="flex flex-wrap gap-1">
						<button
							type="button"
							onClick={() => openTab(ALL_TAB)}
							className={`rounded px-2 py-1 text-9px font-semibold ${
								tab === ALL_TAB
									? "bg-primary text-primary-foreground"
									: "bg-background-secondary text-text-secondary hover:text-text-primary"
							}`}
						>
							{t("allSelected")}
						</button>
						{imports.map((imp) => (
							<button
								key={imp.id}
								type="button"
								onClick={() => openTab(imp.id)}
								className={`rounded px-2 py-1 text-9px font-semibold ${
									tab === imp.id
										? "bg-primary text-primary-foreground"
										: "bg-background-secondary text-text-secondary hover:text-text-primary"
								}`}
							>
								{imp.label}
							</button>
						))}
					</div>

					{tab === ALL_TAB ? (
						<CompactRowBrowser
							rows={composed.rows}
							activeRows={composedActive}
							focusedIndex={focusedRow}
							onFocus={setFocusedRow}
							onToggleIgnored={(rowId, ignored) => {
								const owner = imports.find((i) =>
									i.data.rows.some((r) => r.id === rowId),
								);
								if (!owner) return;
								setImports(
									imports.map((i) =>
										i.id !== owner.id
											? i
											: {
													...i,
													data: {
														...i.data,
														rows: i.data.rows.map((r) =>
															r.id === rowId ? { ...r, ignored } : r,
														),
													},
												},
									),
								);
							}}
							onGenerateRow={generateRow}
							onAddRow={() => {
								if (imports.length === 0) {
									addEmptyImport();
									return;
								}
								const first = imports.find((i) => i.selected) ?? imports[0]!;
								openTab(first.id);
							}}
							disabled={generating}
							generateEnabled={generateEnabled}
						/>
					) : storeReady && activeImportId === tab ? (
						<MergeDataTable
							likedClips={likedClips}
							onRenameKeyEverywhere={onRenameKeyEverywhere}
							onLoadRow={onLoadRow}
							onForkRow={onForkRow}
							onUnforkRow={onUnforkRow}
							disabled={generating}
							onCreateImport={(data, fileName) => {
								addImportFromData(data, "csv", fileName || "CSV");
							}}
							sourceFiles={sourceFiles}
						/>
					) : (
						<p className="text-10px text-text-muted">{t("loadingRows")}</p>
					)}

					<div className="rounded-lg border border-border bg-background-tertiary p-2.5 space-y-1.5">
						<span className="text-9px font-bold text-text-muted uppercase tracking-wider">
							{t("defaultFields")}
						</span>
						<ChipListEditor
							values={defaultMergeFields}
							onChange={(next) => onPatchGroup({ defaultMergeFields: next })}
							placeholder={t("addField")}
						/>
						<p className="text-8px text-text-muted leading-relaxed">
							{t("defaultFieldsHint")}
						</p>
					</div>

					<section className="space-y-1.5">
						{/* The ingest address and the webhook are on the internet, which the Claude artifact cannot reach; pasted JSON below works anywhere. */}
						{isClaudeArtifact() ? null : (
						<>
						<span className="flex items-center gap-1.5 text-10px font-semibold uppercase tracking-wider text-text-secondary">
							<Link2 size={12} className="text-primary" /> {t("ingestUrl")}
						</span>
						<p className="text-10px leading-relaxed text-text-muted">
							{t.rich("ingestHelp", {
								rows: () => <code className="font-mono">{"{ rows: [...] }"}</code>,
								replace: () => <code className="font-mono">?replace=1</code>,
							})}
						</p>
						{ingestLoading ? (
							<p className="flex items-center gap-1.5 text-10px text-text-muted">
								<Loader2 className="h-3 w-3 animate-spin" /> {t("minting")}
							</p>
						) : ingestError ? (
							<p className="text-10px text-amber-11">{ingestError}</p>
						) : (
							<div className="flex items-center gap-1">
								<input
									readOnly
									value={ingestUrl}
									aria-label={t("ingestUrl")}
									className="min-w-0 flex-1 rounded border border-border bg-background-secondary px-2 py-1.5 font-mono text-10px text-text-primary"
								/>
								<button
									type="button"
									onClick={() => void copyUrl()}
									aria-label={t("copyIngest")}
									className="shrink-0 rounded border border-border px-2 py-1.5 text-10px font-medium text-text-secondary hover:text-text-primary"
								>
									<Copy className="h-3 w-3" />
								</button>
								<button
									type="button"
									onClick={() => void regenerateUrl()}
									className="shrink-0 rounded border border-border px-2 py-1.5 text-10px font-medium text-text-muted hover:text-text-primary"
								>
									{t("reset")}
								</button>
							</div>
						)}
						</>
						)}
						<pre className="overflow-x-auto rounded border border-border/60 bg-background-secondary px-2 py-1.5 font-mono text-9px leading-relaxed text-text-muted">
							{exampleJson}
						</pre>
						<textarea
							value={jsonText}
							onChange={(e) => setJsonText(e.target.value)}
							placeholder={exampleJson}
							rows={4}
							className="w-full rounded border border-border bg-background-secondary px-2 py-1.5 font-mono text-10px text-text-primary outline-none focus:border-primary"
						/>
						<button
							type="button"
							onClick={appendFromJson}
							className="rounded border border-primary/40 bg-primary/10 px-2 py-1 text-10px font-semibold text-primary hover:bg-primary/20"
						>
							{t("addJsonImport")}
						</button>
					</section>

					<div className="flex flex-wrap items-center gap-1.5">
						<button
							type="button"
							disabled={!generateEnabled}
							onClick={() => onGenerate()}
							className="inline-flex items-center gap-1 rounded border border-primary/40 bg-primary/10 px-2 py-1 text-10px font-semibold text-primary hover:bg-primary/20 disabled:opacity-40"
						>
							{generating ? (
								<Loader2 className="h-3 w-3 animate-spin" />
							) : (
								<Wand2 className="h-3 w-3" />
							)}
							{composedActive.length > 0
								? t("generateSelectedCount", {
										count: composedActive.length || jobCount,
									})
								: t("generateSelected")}
						</button>
					</div>

					{isClaudeArtifact() ? null : (
					<section>
						<ApiExportControls
							value={apiExport}
							onChange={(next) => onPatchGroup({ apiExport: next })}
							embedded
							title={t("webhookTitle")}
							hint={t("webhookHint", { example: '{ "9:16": url, "16:9": url }' })}
						/>
					</section>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
};

const CompactRowBrowser: React.FC<{
	rows: MergeRow[];
	activeRows: MergeRow[];
	focusedIndex: number;
	onFocus: (index: number) => void;
	onToggleIgnored: (rowId: string, ignored: boolean) => void;
	onGenerateRow: (row: MergeRow) => void;
	onAddRow: () => void;
	disabled?: boolean;
	generateEnabled: boolean;
}> = ({
	rows,
	activeRows,
	focusedIndex,
	onFocus,
	onToggleIgnored,
	onGenerateRow,
	onAddRow,
	disabled,
	generateEnabled,
}) => {
	const t = useTranslations("editorMisc.mergeFields");
	if (rows.length === 0) {
		return (
			<div className="rounded-lg border border-dashed border-border px-3 py-4 text-center space-y-2">
				<p className="text-10px text-text-muted">
					{t("noRows")}
				</p>
				<button
					type="button"
					onClick={onAddRow}
					className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-10px font-semibold text-text-secondary hover:text-text-primary"
				>
					<Plus className="h-3 w-3" /> {t("addRow")}
				</button>
			</div>
		);
	}

	return (
		<div className="space-y-1.5">
			<p className="text-8px text-text-muted">
				{t("browseHint")}
			</p>
			<ul className="space-y-1.5">
				{rows.map((row) => {
					const activeIdx = activeRows.findIndex((r) => r.id === row.id);
					const focused = activeIdx === focusedIndex && !row.ignored;
					const keys = Object.keys(row.values);
					return (
						<li key={row.id}>
							{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: click-to-focus is a mouse shortcut; from the keyboard Arrow / j / k move the focused row (the modal's keydown handler) and the row's own buttons are reachable by Tab */}
							<div
								className={`rounded-lg border px-2.5 py-2 space-y-1.5 ${
									focused
										? "border-primary bg-primary/5"
										: "border-border bg-background-tertiary"
								} ${row.ignored ? "opacity-60" : ""}`}
								onClick={() => {
									if (activeIdx >= 0) onFocus(activeIdx);
								}}
							>
								<div className="flex items-center justify-between gap-2">
									<span className="text-9px font-semibold text-text-muted uppercase">
										{row.ignored
											? t("skipped")
											: t("row", { number: activeIdx >= 0 ? String(activeIdx + 1) : "—" })}
									</span>
									<div className="flex items-center gap-1">
										<button
											type="button"
											disabled={disabled}
											title={row.ignored ? t("includeRow") : t("skipRow")}
											onClick={(e) => {
												e.stopPropagation();
												onToggleIgnored(row.id, !row.ignored);
											}}
											className="rounded border border-border p-0.5 text-text-muted hover:text-text-primary disabled:opacity-50"
										>
											<EyeOff className="h-3 w-3" />
										</button>
										<button
											type="button"
											disabled={disabled || row.ignored || !generateEnabled}
											onClick={(e) => {
												e.stopPropagation();
												onGenerateRow(row);
											}}
											className="inline-flex items-center gap-0.5 rounded border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-9px font-semibold text-primary hover:bg-primary/20 disabled:opacity-40"
										>
											<Wand2 className="h-2.5 w-2.5" /> {t("generate")}
										</button>
									</div>
								</div>
								{keys.length === 0 ? (
									<p className="text-9px text-text-muted">{t("emptyRow")}</p>
								) : (
									<dl className="space-y-0.5">
										{keys.map((key) => (
											<div key={key} className="flex gap-2 text-10px">
												<dt className="w-28 shrink-0 truncate font-mono text-text-muted">
													{key}
												</dt>
												<dd className="min-w-0 flex-1 truncate text-text-primary">
													{row.values[key] || "—"}
												</dd>
											</div>
										))}
									</dl>
								)}
							</div>
						</li>
					);
				})}
			</ul>
		</div>
	);
};
