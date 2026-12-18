/**
 * Open .xlsx in the browser with exceljs — no upload. Parsing lives in
 * lib/doc-parse/sheets.ts so server code reads the same way.
 */
import { type ParsedSheet, parseXlsxBytes } from "@/lib/doc-parse/sheets";
import { newId } from "../model/ids";
import { saveLocalAsset } from "../local/document-idb";
import { createBlankWorkbook, createBlankSheet, touchWorkbook } from "./create-workbook";
import { recomputeSheet } from "./formula/evaluate";
import type { SheetGrid, WorkbookModel } from "./types";

export type OpenXlsxProgress = {
	phase: "reading" | "parsing" | "done";
	message: string;
};

/** Sheets from lib/doc-parse as editor sheets, formulas computed. */
export function parsedSheetsToGrids(parsed: ParsedSheet[]): SheetGrid[] {
	return parsed.map((p, i) => {
		const sheet: SheetGrid = {
			...createBlankSheet(p.name || `Sheet${i + 1}`),
			cells: {},
			rowCount: Math.max(50, p.maxRow + 10),
			colCount: Math.max(26, p.maxCol + 2),
		};
		sheet.cells = recomputeSheet({ ...sheet, cells: { ...p.cells } });
		return sheet;
	});
}

export async function openLocalXlsxFile(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenXlsxProgress) => void;
	},
): Promise<WorkbookModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalXlsxFile must run in the browser");
	}
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local Excel file…" });
	const bytes = await file.arrayBuffer();

	onProgress?.({ phase: "parsing", message: "Parsing workbook in your browser…" });
	const parsed = await parseXlsxBytes(bytes);

	const wb = createBlankWorkbook({
		id: options?.documentId,
		title: file.name.replace(/\.xlsx$/i, "") || "Spreadsheet",
	});
	wb.sheets = parsedSheetsToGrids(parsed);

	if (wb.sheets.length === 0) {
		wb.sheets.push(createBlankSheet("Sheet1"));
	}
	wb.activeSheetId = wb.sheets[0]!.id;

	const sourceAssetId = newId("asset");
	wb.sourceAssetId = sourceAssetId;
	wb.sourceFileName = file.name;
	wb.sourceKind = "xlsx";
	await saveLocalAsset(wb.id, sourceAssetId, bytes);

	onProgress?.({ phase: "done", message: "Local workbook ready." });
	return touchWorkbook(wb);
}
