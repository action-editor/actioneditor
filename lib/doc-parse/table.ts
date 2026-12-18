/**
 * A workbook's sheets as grids of the text Excel shows: a date as 12/2/2026,
 * a price as $9.00, 0.2 as 20%, a formula as the value it last saved. Merge
 * fields put text on screen, so they want what the person saw in Excel, not
 * the number underneath. SheetJS applies the file's number formats (exceljs
 * does not), and reads both .xlsx and legacy .xls. Runs in a browser, Node
 * and Workers.
 */

import { MAX_OFFICE_BYTES } from "./kinds";

export type SheetGridText = {
	name: string;
	/** Rows top to bottom, each as wide as the sheet's used range. Hidden rows left out. */
	rows: string[][];
	/** Rows with content that were hidden (a filter, or hidden by hand) and left out. */
	hiddenRows: number;
};

type SheetCell = { v?: unknown; w?: string; l?: { Target?: string } };

function cellText(cell: SheetCell | undefined): string {
	if (!cell) return "";
	const shown =
		typeof cell.w === "string"
			? cell.w
			: cell.v === undefined || cell.v === null
				? ""
				: String(cell.v);
	const text = shown.trim();
	// A link with no text of its own: the address is all there is.
	return text || cell.l?.Target?.trim() || "";
}

/** Read every sheet of an .xlsx, .xlsm, .xls or .ods as display text. */
export async function readWorkbookGrids(
	bytes: ArrayBuffer | Uint8Array,
): Promise<SheetGridText[]> {
	if (bytes.byteLength > MAX_OFFICE_BYTES) {
		throw new Error(
			`File is ${Math.round(bytes.byteLength / 1024 / 1024)} MB; the limit is ${MAX_OFFICE_BYTES / 1024 / 1024} MB`,
		);
	}
	const XLSX = await import("xlsx");
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	// cellStyles is what makes SheetJS report hidden rows.
	const book = XLSX.read(view, { type: "array", cellStyles: true });

	const sheets: SheetGridText[] = [];
	for (const name of book.SheetNames) {
		const sheet = book.Sheets[name];
		const ref = sheet?.["!ref"];
		if (!sheet || !ref) {
			sheets.push({ name, rows: [], hiddenRows: 0 });
			continue;
		}
		const range = XLSX.utils.decode_range(ref);
		const rowInfo = (sheet["!rows"] ?? []) as Array<{ hidden?: boolean } | undefined>;
		const rows: string[][] = [];
		let hiddenRows = 0;
		for (let r = range.s.r; r <= range.e.r; r++) {
			const cells: string[] = [];
			for (let c = range.s.c; c <= range.e.c; c++) {
				cells.push(cellText(sheet[XLSX.utils.encode_cell({ r, c })] as SheetCell | undefined));
			}
			if (rowInfo[r]?.hidden) {
				if (cells.some(Boolean)) hiddenRows++;
				continue;
			}
			rows.push(cells);
		}
		sheets.push({ name, rows, hiddenRows });
	}
	return sheets;
}
