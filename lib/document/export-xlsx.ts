/**
 * A WorkbookModel to .xlsx bytes (exceljs). Runs in the browser and on the server. `display` is
 * what a cell with no typed input shows (the editor passes its formula engine's).
 * The document editor's own export is app/(workspace)/document/lib/sheet/export-xlsx.ts.
 */
import ExcelJS from "exceljs";
import { parseA1 } from "@/lib/doc-parse/a1";
import type { SheetCell, WorkbookModel } from "./sheet/types";

export async function exportWorkbookToXlsxBytes(
	wb: WorkbookModel,
	display?: (cell: SheetCell) => string,
): Promise<ArrayBuffer> {
	const book = new ExcelJS.Workbook();
	book.creator = "Local document editor";
	book.created = new Date();

	for (const sheet of wb.sheets) {
		const ws = book.addWorksheet(sheet.name || "Sheet");
		for (const [a1, cell] of Object.entries(sheet.cells)) {
			const addr = parseA1(a1);
			if (!addr) continue;
			const excelCell = ws.getCell(addr.row + 1, addr.col + 1);
			const input = cell.input ?? "";
			if (input.startsWith("=")) {
				excelCell.value = { formula: input.slice(1), result: cell.value ?? undefined };
			} else if (typeof cell.value === "number") {
				excelCell.value = cell.value;
			} else if (typeof cell.value === "boolean") {
				excelCell.value = cell.value;
			} else if (input !== "") {
				excelCell.value = input;
			} else {
				const shown = display?.(cell);
				if (shown) excelCell.value = shown;
			}
		}
		if (sheet.colWidths) {
			for (const [idx, width] of Object.entries(sheet.colWidths)) {
				const col = ws.getColumn(Number(idx) + 1);
				col.width = Math.max(4, Math.round((width as number) / 8));
			}
		}
	}

	const buffer = new Uint8Array((await book.xlsx.writeBuffer()) as ArrayBuffer);
	return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}
