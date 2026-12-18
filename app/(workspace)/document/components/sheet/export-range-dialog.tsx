"use client";

import { useTranslations } from "use-intl";
import { useEffect, useMemo, useState } from "react";
import { colIndexToLetters } from "../../lib/sheet/a1";
import type {
	ExportPageSizePreset,
	ExportRangeOptions,
	SheetGrid,
	WorkbookModel,
} from "../../lib/sheet/types";

export type { ExportRangeOptions };

type Props = {
	workbook: WorkbookModel;
	open: boolean;
	onClose: () => void;
	onExport: (opts: ExportRangeOptions) => void;
	busy?: boolean;
};

export function ExportRangeDialog({
	workbook,
	open,
	onClose,
	onExport,
	busy,
}: Props) {
	const t = useTranslations("editorMisc.exportRange");
	const sheet =
		workbook.sheets.find((s) => s.id === workbook.activeSheetId) ??
		workbook.sheets[0]!;
	const [format, setFormat] = useState<"pdf" | "docx" | "pptx">("pdf");
	const [sheetId, setSheetId] = useState(sheet.id);
	const active: SheetGrid =
		workbook.sheets.find((s) => s.id === sheetId) ?? sheet;
	const colCount = Math.max(1, active.colCount);
	const [selectedCols, setSelectedCols] = useState<number[]>(
		Array.from({ length: Math.min(colCount, 8) }, (_, i) => i),
	);
	const [rowStart, setRowStart] = useState(1);
	const [rowEnd, setRowEnd] = useState(Math.min(50, active.rowCount));
	const [rowsPerPage, setRowsPerPage] = useState(10);
	const [includeHeaderRow, setIncludeHeaderRow] = useState(true);
	const [pageSize, setPageSize] = useState<ExportPageSizePreset>("letter");
	const [orientation, setOrientation] = useState<"portrait" | "landscape">(
		"portrait",
	);

	const colLabels = useMemo(
		() => Array.from({ length: colCount }, (_, i) => colIndexToLetters(i)),
		[colCount],
	);

	// Escape closes the dialog, like a click on its backdrop
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [open, onClose]);

	if (!open) return null;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: backdrop click closes the dialog; Escape (document keydown above) and the Cancel button are the keyboard paths
		<div className="sheet-modal-backdrop" role="presentation" onClick={onClose}>
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: stopPropagation only, so a click inside the dialog does not reach the closing backdrop */}
			{/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: stopPropagation only, so a click inside the dialog does not reach the closing backdrop */}
			<div
				className="sheet-modal"
				role="dialog"
				aria-label={t("dialogLabel")}
				onClick={(e) => e.stopPropagation()}
			>
				<h2>{t("title")}</h2>
				<p className="document-muted">
					{t("intro")}
				</p>

				<label className="document-field">
					<span>{t("format")}</span>
					<select
						value={format}
						onChange={(e) =>
							setFormat(e.target.value as "pdf" | "docx" | "pptx")
						}
					>
						<option value="pdf">PDF</option>
						<option value="docx">Word (.docx)</option>
						<option value="pptx">PowerPoint (.pptx)</option>
					</select>
				</label>

				<label className="document-field">
					<span>{t("sheet")}</span>
					<select
						value={sheetId}
						onChange={(e) => {
							setSheetId(e.target.value);
							const s = workbook.sheets.find((x) => x.id === e.target.value);
							if (s) {
								setSelectedCols(
									Array.from({ length: Math.min(s.colCount, 8) }, (_, i) => i),
								);
								setRowEnd(Math.min(50, s.rowCount));
							}
						}}
					>
						{workbook.sheets.map((s) => (
							<option key={s.id} value={s.id}>
								{s.name}
							</option>
						))}
					</select>
				</label>

				<fieldset className="document-field">
					<legend>{t("columns")}</legend>
					<div className="sheet-col-checks">
						{colLabels.map((label, idx) => (
							<label key={label}>
								<input
									type="checkbox"
									checked={selectedCols.includes(idx)}
									onChange={(e) => {
										setSelectedCols((prev) =>
											e.target.checked
												? [...prev, idx].sort((a, b) => a - b)
												: prev.filter((c) => c !== idx),
										);
									}}
								/>
								{label}
							</label>
						))}
					</div>
				</fieldset>

				<div className="sheet-range-row">
					<label className="document-field">
						<span>{t("rowStart")}</span>
						<input
							type="number"
							min={1}
							value={rowStart}
							onChange={(e) => setRowStart(Number(e.target.value) || 1)}
						/>
					</label>
					<label className="document-field">
						<span>{t("rowEnd")}</span>
						<input
							type="number"
							min={1}
							value={rowEnd}
							onChange={(e) => setRowEnd(Number(e.target.value) || 1)}
						/>
					</label>
					<label className="document-field">
						<span>{t("rowsPerPage")}</span>
						<input
							type="number"
							min={1}
							max={100}
							value={rowsPerPage}
							onChange={(e) => setRowsPerPage(Number(e.target.value) || 10)}
						/>
					</label>
				</div>

				<div className="sheet-range-row">
					<label className="document-field">
						<span>{t("pageSize")}</span>
						<select
							value={pageSize}
							onChange={(e) =>
								setPageSize(e.target.value as ExportPageSizePreset)
							}
						>
							<option value="letter">{t("letter")}</option>
							<option value="a4">A4</option>
							<option value="legal">{t("legal")}</option>
							<option value="widescreen">{t("widescreen")}</option>
						</select>
					</label>
					<label className="document-field">
						<span>{t("orientation")}</span>
						<select
							value={orientation}
							onChange={(e) =>
								setOrientation(e.target.value as "portrait" | "landscape")
							}
						>
							<option value="portrait">{t("portrait")}</option>
							<option value="landscape">{t("landscape")}</option>
						</select>
					</label>
				</div>

				<label className="sheet-check">
					<input
						type="checkbox"
						checked={includeHeaderRow}
						onChange={(e) => setIncludeHeaderRow(e.target.checked)}
					/>
					{t("header")}
				</label>

				<div className="document-actions" style={{ marginTop: "1rem" }}>
					<button type="button" className="document-btn" onClick={onClose}>
						{t("cancel")}
					</button>
					<button
						type="button"
						className="document-btn primary"
						disabled={busy || selectedCols.length === 0}
						onClick={() =>
							onExport({
								format,
								sheetId,
								columns: selectedCols,
								rowStart,
								rowEnd,
								rowsPerPage,
								includeHeaderRow,
								pageSize,
								orientation,
							})
						}
					>
						{t("export")}
					</button>
				</div>
			</div>
		</div>
	);
}
