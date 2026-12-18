/**
 * Spreadsheet readers (.xlsx with exceljs, legacy .xls with SheetJS) that run
 * in a browser, Node and Workers. They return raw cell input per sheet; the
 * /document editor computes formulas and builds its workbook from this, and
 * the pipeline turns it into text.
 */
import { toA1 } from "./a1";

/** A cell as typed: formulas keep their leading "=". */
export type ParsedCell = { input: string };

export type ParsedSheet = {
	name: string;
	/** Sparse, keyed by A1 address. */
	cells: Record<string, ParsedCell>;
	/** 1-based extent of the used range (0 when the sheet is empty). */
	maxRow: number;
	maxCol: number;
	/**
	 * Last values the file saved for formula cells, keyed by A1. Lets a reader
	 * with no formula engine (the pipeline) show what Excel showed.
	 */
	cachedValues: Record<string, string>;
};

type Bytes = ArrayBuffer | Uint8Array;

function toArrayBuffer(bytes: Bytes): ArrayBuffer {
	if (bytes instanceof ArrayBuffer) return bytes;
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

type ExcelCellValue = {
	formula?: string;
	sharedFormula?: string;
	result?: unknown;
	richText?: Array<{ text: string }>;
	text?: string;
	hyperlink?: string;
	error?: string;
};

function excelCellToInput(cell: { formula?: string; value: unknown }): string {
	if (cell.formula) return `=${cell.formula}`;
	const value = cell.value;
	if (value === null || value === undefined) return "";
	if (value instanceof Date) return value.toISOString();
	if (typeof value === "object") {
		const v = value as ExcelCellValue;
		if (v.formula) return `=${v.formula}`;
		if (typeof v.result === "string" || typeof v.result === "number") {
			return String(v.result);
		}
		if (Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
		if (typeof v.text === "string") return v.text;
		return "";
	}
	if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
	return String(value);
}

function excelCachedResult(value: unknown): string | null {
	if (!value || typeof value !== "object" || value instanceof Date) return null;
	const result = (value as ExcelCellValue).result;
	if (result === null || result === undefined) return null;
	if (result instanceof Date) return result.toISOString();
	if (typeof result === "object") {
		const err = (result as { error?: string }).error;
		return typeof err === "string" ? err : null;
	}
	return String(result);
}

/** Read an .xlsx file. */
export async function parseXlsxBytes(bytes: Bytes): Promise<ParsedSheet[]> {
	const { default: ExcelJS } = await import("exceljs");
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(toArrayBuffer(bytes));

	const sheets: ParsedSheet[] = [];
	for (const ws of workbook.worksheets) {
		const cells: Record<string, ParsedCell> = {};
		const cachedValues: Record<string, string> = {};
		let maxRow = 0;
		let maxCol = 0;
		ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
			maxRow = Math.max(maxRow, rowNumber);
			row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
				maxCol = Math.max(maxCol, colNumber);
				const input = excelCellToInput(cell);
				if (!input) return;
				const a1 = toA1(rowNumber - 1, colNumber - 1);
				cells[a1] = { input };
				if (input.startsWith("=")) {
					const cached = excelCachedResult(cell.value);
					if (cached !== null) cachedValues[a1] = cached;
				}
			});
		});
		sheets.push({
			name: ws.name || `Sheet${sheets.length + 1}`,
			cells,
			maxRow,
			maxCol,
			cachedValues,
		});
	}
	return sheets;
}

/** Read a legacy .xls file (also reads .xlsx, .ods and others SheetJS knows). */
export async function parseXlsBytes(bytes: Bytes): Promise<ParsedSheet[]> {
	const XLSX = await import("xlsx");
	const wbX = XLSX.read(new Uint8Array(toArrayBuffer(bytes)), {
		type: "array",
		cellFormula: true,
	});

	const sheets: ParsedSheet[] = [];
	for (const name of wbX.SheetNames) {
		const sheetX = wbX.Sheets[name];
		if (!sheetX) continue;
		const ref = sheetX["!ref"];
		const range = ref ? XLSX.utils.decode_range(ref) : null;
		const cells: Record<string, ParsedCell> = {};
		const cachedValues: Record<string, string> = {};
		let maxRow = 0;
		let maxCol = 0;
		if (range) {
			for (let r = range.s.r; r <= range.e.r; r++) {
				for (let c = range.s.c; c <= range.e.c; c++) {
					const addr = XLSX.utils.encode_cell({ r, c });
					const cell = sheetX[addr] as
						| { f?: string; v?: unknown; w?: string }
						| undefined;
					if (!cell) continue;
					maxRow = Math.max(maxRow, r + 1);
					maxCol = Math.max(maxCol, c + 1);
					let input = "";
					if (cell.f) input = `=${cell.f}`;
					else if (cell.v !== undefined && cell.v !== null) input = String(cell.v);
					else if (cell.w) input = cell.w;
					if (!input) continue;
					const a1 = toA1(r, c);
					cells[a1] = { input };
					if (cell.f) {
						const cached = cell.w ?? (cell.v !== undefined && cell.v !== null ? String(cell.v) : null);
						if (cached !== null) cachedValues[a1] = cached;
					}
				}
			}
		}
		sheets.push({
			name: name || `Sheet${sheets.length + 1}`,
			cells,
			maxRow,
			maxCol,
			cachedValues,
		});
	}
	return sheets;
}
