import type { DocumentRemoteSource } from "../remote-source";

/** Browser-local spreadsheet (workbook) model. */

export type LocalRecordKind = "pages" | "workbook";

export type CellValue = string | number | boolean | null;

export type SheetCell = {
	/** Raw user input; formulas start with "=". */
	input: string;
	/** Last computed display value. */
	value?: CellValue;
	error?: string;
};

export type SheetGrid = {
	id: string;
	name: string;
	/** Sparse A1 → cell */
	cells: Record<string, SheetCell>;
	rowCount: number;
	colCount: number;
	colWidths?: Record<number, number>;
	rowHeights?: Record<number, number>;
	/** When true, row 1 (index 0) stays pinned under column headers while scrolling. */
	freezeFirstRow?: boolean;
};

export type WorkbookSourceKind = "blank" | "xlsx" | "xls" | "csv" | "tsv";

export type WorkbookModel = {
	id: string;
	version: 1;
	kind: "workbook";
	title: string;
	createdAt: string;
	updatedAt: string;
	processingLocale: "browser-local";
	sheets: SheetGrid[];
	activeSheetId: string;
	sourceKind?: WorkbookSourceKind;
	sourceAssetId?: string;
	sourceFileName?: string;
	/** Cloud file this local copy was opened from (save-back). */
	remoteSource?: DocumentRemoteSource;
};

export type LocalListItem = {
	id: string;
	kind: LocalRecordKind;
	title: string;
	updatedAt: string;
	/** Pages for documents; sheets for workbooks. */
	unitCount: number;
	sourceName?: string;
};

export type ExportPageSizePreset = "letter" | "a4" | "legal" | "widescreen";

export type ExportRangeOptions = {
	format: "pdf" | "docx" | "pptx";
	sheetId: string;
	columns: number[]; // 0-based
	rowStart: number; // 1-based inclusive
	rowEnd: number; // 1-based inclusive
	rowsPerPage: number;
	includeHeaderRow: boolean;
	/** Page/slide size for paginated table exports. */
	pageSize?: ExportPageSizePreset;
	orientation?: "portrait" | "landscape";
};
