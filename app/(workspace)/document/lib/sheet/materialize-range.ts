import { toA1 } from "./a1";
import { displayCell } from "./formula/evaluate";
import type { ExportRangeOptions, SheetGrid, WorkbookModel } from "./types";

export type TablePage = {
	headers: string[];
	rows: string[][];
	pageIndex: number;
	pageCount: number;
};

export function materializeRangePages(
	wb: WorkbookModel,
	opts: ExportRangeOptions,
): { sheetName: string; pages: TablePage[]; title: string } {
	const sheet =
		wb.sheets.find((s) => s.id === opts.sheetId) ??
		(wb.sheets[0] as SheetGrid | undefined);
	if (!sheet) throw new Error("No sheet to export");

	const r0 = Math.max(0, opts.rowStart - 1);
	const r1 = Math.max(r0, opts.rowEnd - 1);
	const cols = opts.columns.length > 0 ? opts.columns : [0];

	const allRows: string[][] = [];
	for (let r = r0; r <= r1; r++) {
		allRows.push(
			cols.map((c) => displayCell(sheet.cells[toA1(r, c)])),
		);
	}

	let headers: string[] = cols.map((c) => toA1(0, c).replace(/\d+/, ""));
	let dataRows = allRows;
	if (opts.includeHeaderRow && allRows.length > 0) {
		headers = allRows[0]!;
		dataRows = allRows.slice(1);
	}

	const per = Math.max(1, opts.rowsPerPage);
	const pageCount = Math.max(1, Math.ceil(dataRows.length / per) || 1);
	const pages: TablePage[] = [];
	for (let i = 0; i < pageCount; i++) {
		pages.push({
			headers,
			rows: dataRows.slice(i * per, i * per + per),
			pageIndex: i,
			pageCount,
		});
	}

	return { sheetName: sheet.name, pages, title: wb.title };
}
