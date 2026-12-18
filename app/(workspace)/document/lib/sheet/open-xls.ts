/**
 * Open legacy .xls in the browser via SheetJS community (Apache-2.0).
 * Values-first; formulas preserved when SheetJS exposes them.
 */
import { parseXlsBytes } from "@/lib/doc-parse/sheets";
import { newId } from "../model/ids";
import { saveLocalAsset } from "../local/document-idb";
import { createBlankSheet, createBlankWorkbook, touchWorkbook } from "./create-workbook";
import { parsedSheetsToGrids } from "./open-xlsx";
import type { WorkbookModel } from "./types";

export type OpenXlsProgress = {
	phase: "reading" | "parsing" | "done";
	message: string;
};

export async function openLocalXlsFile(
	file: File,
	options?: {
		documentId?: string;
		onProgress?: (p: OpenXlsProgress) => void;
	},
): Promise<WorkbookModel> {
	if (typeof window === "undefined") {
		throw new Error("openLocalXlsFile must run in the browser");
	}
	const onProgress = options?.onProgress;
	onProgress?.({ phase: "reading", message: "Reading local .xls file…" });
	const bytes = await file.arrayBuffer();

	onProgress?.({
		phase: "parsing",
		message: "Parsing legacy Excel workbook locally…",
	});
	const parsed = await parseXlsBytes(bytes);

	const wb = createBlankWorkbook({
		id: options?.documentId,
		title: file.name.replace(/\.xls$/i, "") || "Spreadsheet",
	});
	wb.sheets = parsedSheetsToGrids(parsed);

	if (wb.sheets.length === 0) wb.sheets.push(createBlankSheet("Sheet1"));
	wb.activeSheetId = wb.sheets[0]!.id;

	const sourceAssetId = newId("asset");
	wb.sourceAssetId = sourceAssetId;
	wb.sourceFileName = file.name;
	wb.sourceKind = "xls";
	await saveLocalAsset(wb.id, sourceAssetId, bytes);

	onProgress?.({
		phase: "done",
		message: "Legacy .xls opened locally (export will be .xlsx).",
	});
	return touchWorkbook(wb);
}
