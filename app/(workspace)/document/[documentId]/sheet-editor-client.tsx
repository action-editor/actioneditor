"use client";

import Link from "@/src/web/link";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { LocalPrivacyBanner } from "../components/local-privacy-banner";
import { ExportRangeDialog } from "../components/sheet/export-range-dialog";
import { FormulaBar } from "../components/sheet/formula-bar";
import { SheetGrid } from "../components/sheet/sheet-grid";
import { downloadBlob } from "../lib/io/download-blob";
import { openLocalOfficeFile } from "../lib/io/open-local-file";
import {
	canSaveRemoteSource,
	remoteSaveFileName,
} from "../lib/io/remote-source";
import { uploadEditedFileToRemoteSource } from "../lib/io/save-remote-source";
import { saveLocalDocument } from "../lib/local/document-idb";
import { toA1 } from "../lib/sheet/a1";
import { exportTablePagesToDocxBlob } from "../lib/sheet/export-range-docx";
import { exportTablePagesToPdfBlob } from "../lib/sheet/export-range-pdf";
import { exportTablePagesToPptxBlob } from "../lib/sheet/export-range-pptx";
import { exportWorkbookToXlsxBlob } from "../lib/sheet/export-xlsx";
import { materializeRangePages } from "../lib/sheet/materialize-range";
import type { ExportRangeOptions } from "../lib/sheet/types";
import { useWorkbookStore } from "../lib/sheet/workbook-store";

type Props = { documentId: string };

export function SheetEditorClient({ documentId }: Props) {
	const t = useTranslations("editorMisc.sheetEditor");
	const [booting, setBooting] = useState(true);
	const [rangeOpen, setRangeOpen] = useState(false);
	const fileElRef = useRef<HTMLInputElement | null>(null);

	const workbook = useWorkbookStore((s) => s.workbook);
	const selection = useWorkbookStore((s) => s.selection);
	const editingValue = useWorkbookStore((s) => s.editingValue);
	const statusMessage = useWorkbookStore((s) => s.statusMessage);
	const busy = useWorkbookStore((s) => s.busy);
	const dirty = useWorkbookStore((s) => s.dirty);

	const setBusy = useWorkbookStore((s) => s.setBusy);
	const setStatus = useWorkbookStore((s) => s.setStatus);
	const setWorkbook = useWorkbookStore((s) => s.setWorkbook);
	const newBlank = useWorkbookStore((s) => s.newBlank);
	const loadFromIdb = useWorkbookStore((s) => s.loadFromIdb);
	const persist = useWorkbookStore((s) => s.persist);
	const setTitle = useWorkbookStore((s) => s.setTitle);
	const setActiveSheetId = useWorkbookStore((s) => s.setActiveSheetId);
	const setSelection = useWorkbookStore((s) => s.setSelection);
	const setEditingValue = useWorkbookStore((s) => s.setEditingValue);
	const commitActiveCell = useWorkbookStore((s) => s.commitActiveCell);
	const insertRows = useWorkbookStore((s) => s.insertRows);
	const deleteRows = useWorkbookStore((s) => s.deleteRows);
	const insertCols = useWorkbookStore((s) => s.insertCols);
	const deleteCols = useWorkbookStore((s) => s.deleteCols);
	const setColWidth = useWorkbookStore((s) => s.setColWidth);
	const setRowHeight = useWorkbookStore((s) => s.setRowHeight);
	const setFreezeFirstRow = useWorkbookStore((s) => s.setFreezeFirstRow);
	const addSheet = useWorkbookStore((s) => s.addSheet);
	const activeSheet = useWorkbookStore((s) => s.activeSheet);
	const activeCellA1 = useWorkbookStore((s) => s.activeCellA1);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			setBooting(true);
			const existing = await loadFromIdb(documentId);
			if (cancelled) return;
			if (!existing) newBlank(documentId);
			setBooting(false);
		})();
		return () => {
			cancelled = true;
		};
	}, [documentId, loadFromIdb, newBlank]);

	const onOpenLocal = useCallback(
		async (file: File) => {
			setBusy(true, t("opening", { name: file.name }));
			try {
				const result = await openLocalOfficeFile(file, {
					documentId,
					onProgress: (p) => setStatus(p.message),
				});
				if (result.kind !== "workbook") {
					setStatus(t("isPageDocument"));
					return;
				}
				setWorkbook(result.workbook, { dirty: true });
				await saveLocalDocument(result.workbook);
				setStatus(t("opened", { name: file.name }));
			} catch (err) {
				console.error(err);
				setStatus(
					err instanceof Error
						? t("openFailedWith", { message: err.message })
						: t("openFailed"),
				);
			} finally {
				setBusy(false);
			}
		},
		[documentId, setBusy, setStatus, setWorkbook, t],
	);

	const onSaveToMyFiles = useCallback(async () => {
		if (
			!workbook?.remoteSource ||
			!canSaveRemoteSource(workbook.remoteSource)
		) {
			return;
		}
		setBusy(true, t("savingMyFiles"));
		try {
			await persist();
			const blob = await exportWorkbookToXlsxBlob(workbook);
			const name = remoteSaveFileName(
				workbook.remoteSource,
				workbook.title,
				"xlsx",
			);
			const file = new File([blob], name, {
				type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			});
			let notice: string | undefined;
			const remoteSource = await uploadEditedFileToRemoteSource({
				file,
				remote: workbook.remoteSource,
				onNotice: (line) => {
					notice = line;
				},
			});
			const next = { ...workbook, remoteSource };
			setWorkbook(next, { dirty: false });
			await saveLocalDocument(next);
			setStatus(notice ?? t("savedMyFiles", { name }));
		} catch (err) {
			console.error(err);
			setStatus(
				err instanceof Error
					? err.message
					: t("saveMyFilesFailed"),
			);
		} finally {
			setBusy(false);
		}
	}, [persist, setBusy, setStatus, setWorkbook, t, workbook]);

	const onExportXlsx = useCallback(async () => {
		if (!workbook) return;
		setBusy(true, t("buildingXlsx"));
		try {
			const blob = await exportWorkbookToXlsxBlob(workbook);
			downloadBlob(blob, `${workbook.title || "spreadsheet"}.xlsx`);
			setStatus(t("downloadedXlsx"));
		} catch (err) {
			console.error(err);
			setStatus(err instanceof Error ? err.message : t("exportXlsxFailed"));
		} finally {
			setBusy(false);
		}
	}, [setBusy, setStatus, t, workbook]);

	const onExportRange = useCallback(
		async (opts: ExportRangeOptions) => {
			if (!workbook) return;
			setBusy(true, t("exporting", { format: opts.format.toUpperCase() }));
			try {
				const { pages, title } = materializeRangePages(workbook, opts);
				const pageOpts = {
					pageSize: opts.pageSize,
					orientation: opts.orientation,
				};
				let blob: Blob;
				if (opts.format === "pdf") {
					blob = await exportTablePagesToPdfBlob(pages, title, pageOpts);
				} else if (opts.format === "docx") {
					blob = await exportTablePagesToDocxBlob(pages, title);
				} else {
					blob = await exportTablePagesToPptxBlob(pages, title, {
						pageSize: opts.pageSize ?? "widescreen",
						orientation: opts.orientation,
					});
				}
				downloadBlob(blob, `${title || "spreadsheet"}.${opts.format}`);
				setRangeOpen(false);
				setStatus(t("downloadedRange", { format: opts.format }));
			} catch (err) {
				console.error(err);
				setStatus(err instanceof Error ? err.message : t("rangeFailed"));
			} finally {
				setBusy(false);
			}
		},
		[setBusy, setStatus, t, workbook],
	);

	const sheet = activeSheet();

	if (booting || !workbook || !sheet) {
		return (
			<div data-document-root>
				<LocalPrivacyBanner />
				<div className="document-index">
					<p className="document-muted">{t("loading")}</p>
				</div>
			</div>
		);
	}

	return (
		<div data-document-root>
			<div className="document-shell sheet-shell">
				<LocalPrivacyBanner />
				<header className="document-toolbar">
					<Link href="/document" className="document-btn ghost">
						{t("backLibrary")}
					</Link>
					<input
						aria-label={t("titleLabel")}
						value={workbook.title}
						onChange={(e) => setTitle(e.target.value)}
						style={{
							border: "1px solid var(--gray-8)",
							borderRadius: "var(--radius-3)",
							padding: "0.35rem 0.55rem",
							minWidth: "12rem",
							background: "var(--gray-1)",
						}}
					/>
					<span className="grow" />
					<input
						ref={fileElRef}
						type="file"
						accept=".csv,.tsv,.tab,.xls,.xlsx,text/csv,text/tab-separated-values,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
						hidden
						onChange={(e) => {
							const file = e.target.files?.[0];
							e.target.value = "";
							if (file) void onOpenLocal(file);
						}}
					/>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => fileElRef.current?.click()}
					>
						{t("openSheet")}
					</button>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => insertRows(selection.r0)}
					>
						{t("insertRow")}
					</button>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => deleteRows(selection.r0)}
					>
						{t("deleteRow")}
					</button>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => insertCols(selection.c0)}
					>
						{t("insertCol")}
					</button>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => deleteCols(selection.c0)}
					>
						{t("deleteCol")}
					</button>
					<button
						type="button"
						className={`document-btn ${sheet?.freezeFirstRow ? "active-toggle" : ""}`}
						disabled={busy}
						aria-pressed={Boolean(sheet?.freezeFirstRow)}
						onClick={() => setFreezeFirstRow(!sheet?.freezeFirstRow)}
						title={t("freezeHint")}
					>
						{sheet?.freezeFirstRow ? t("unfreeze") : t("freeze")}
					</button>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => void onExportXlsx()}
					>
						{t("exportXlsx")}
					</button>
					{canSaveRemoteSource(workbook.remoteSource) ? (
						<button
							type="button"
							className="document-btn"
							disabled={busy}
							onClick={() => void onSaveToMyFiles()}
						>
							{t("saveMyFiles")}
						</button>
					) : null}
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => setRangeOpen(true)}
					>
						{t("exportRange")}
					</button>
					<button
						type="button"
						className="document-btn primary"
						disabled={busy || !dirty}
						onClick={() => void persist()}
					>
						{t("saveOnDevice")}
					</button>
				</header>

				<FormulaBar
					a1={activeCellA1()}
					value={editingValue}
					onChange={setEditingValue}
					onCommit={() => commitActiveCell()}
					disabled={busy}
				/>

				<div className="sheet-workspace">
					<SheetGrid
						sheet={sheet}
						selection={selection}
						onSelect={setSelection}
						onColResize={setColWidth}
						onRowResize={setRowHeight}
						onCommit={(row, col, value) => {
							setSelection({ r0: row, c0: col, r1: row, c1: col });
							setEditingValue(value);
							// commit after state flush
							window.setTimeout(() => commitActiveCell(value), 0);
						}}
					/>
				</div>

				<div className="sheet-tabs" role="tablist" aria-label={t("sheets")}>
					{workbook.sheets.map((s) => (
						<button
							key={s.id}
							type="button"
							role="tab"
							aria-selected={s.id === workbook.activeSheetId}
							className={`sheet-tab ${
								s.id === workbook.activeSheetId ? "active" : ""
							}`}
							onClick={() => setActiveSheetId(s.id)}
						>
							{s.name}
						</button>
					))}
					<button
						type="button"
						className="sheet-tab add"
						aria-label={t("addSheet")}
						onClick={() => addSheet()}
					>
						+
					</button>
				</div>

				<p className="document-status" aria-live="polite">
					{busy ? t("working") : null}
					{statusMessage ??
						t("ready", { cell: toA1(selection.r0, selection.c0) })}
				</p>
			</div>

			<ExportRangeDialog
				workbook={workbook}
				open={rangeOpen}
				onClose={() => setRangeOpen(false)}
				onExport={(opts) => void onExportRange(opts)}
				busy={busy}
			/>
		</div>
	);
}
