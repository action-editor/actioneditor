import { newId } from "../model/ids";
import type { SheetGrid, WorkbookModel } from "./types";

export function createBlankSheet(name = "Sheet1"): SheetGrid {
	return {
		id: newId("sheet"),
		name,
		cells: {},
		rowCount: 50,
		colCount: 26,
	};
}

export function createBlankWorkbook(options?: {
	id?: string;
	title?: string;
}): WorkbookModel {
	const now = new Date().toISOString();
	const sheet = createBlankSheet("Sheet1");
	return {
		id: options?.id ?? newId("workbook"),
		version: 1,
		kind: "workbook",
		title: options?.title ?? "Untitled spreadsheet",
		createdAt: now,
		updatedAt: now,
		processingLocale: "browser-local",
		sheets: [sheet],
		activeSheetId: sheet.id,
		sourceKind: "blank",
	};
}

export function touchWorkbook(wb: WorkbookModel): WorkbookModel {
	return { ...wb, updatedAt: new Date().toISOString() };
}
