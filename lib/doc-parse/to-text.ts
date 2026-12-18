/**
 * Office files and spreadsheets as plain text, for a reader with no editor:
 * the pipeline planner and other server code. Runs in a browser, Node and
 * Workers.
 */
import { lettersToColIndex } from "./a1";
import { parseDelimitedText } from "./delimited";
import { parseDocxBytes, parsePptxBytes } from "./office";
import type { OfficeKind } from "./kinds";
import type { ParsedCell, ParsedSheet } from "./sheets";

import { MAX_OFFICE_BYTES } from "./kinds";

export { MAX_OFFICE_BYTES, type OfficeKind, officeKindOf } from "./kinds";

/** Rows written per sheet before the rest are summarized. */
const MAX_ROWS_PER_SHEET = 500;

function cellText(sheet: ParsedSheet, a1: string, cell: ParsedCell): string {
	const shown = cell.input.startsWith("=") ? (sheet.cachedValues[a1] ?? cell.input) : cell.input;
	return shown.replace(/\s+/g, " ").trim();
}

/** A sheet as rows of " | "-separated cells, first row first. */
export function sheetToText(sheet: ParsedSheet, maxRows = MAX_ROWS_PER_SHEET): string {
	const rows = new Map<number, Map<number, string>>();
	for (const [a1, cell] of Object.entries(sheet.cells)) {
		const m = /^([A-Z]+)(\d+)$/.exec(a1);
		if (!m) continue;
		const row = Number(m[2]) - 1;
		const col = lettersToColIndex(m[1]!);
		const text = cellText(sheet, a1, cell);
		if (!text) continue;
		const r = rows.get(row) ?? new Map<number, string>();
		rows.set(row, r);
		r.set(col, text);
	}
	const order = [...rows.keys()].sort((a, b) => a - b);
	const lines: string[] = [];
	for (const row of order.slice(0, maxRows)) {
		const cols = rows.get(row)!;
		const last = Math.max(...cols.keys());
		const cells: string[] = [];
		for (let c = 0; c <= last; c++) cells.push(cols.get(c) ?? "");
		lines.push(cells.join(" | "));
	}
	if (order.length > maxRows) {
		lines.push(`… ${order.length - maxRows} more rows`);
	}
	return lines.join("\n");
}

/**
 * A workbook as the person sees it in Excel (lib/doc-parse/table.ts: $9.00,
 * 20%, a formula's saved value; rows hidden in Excel left out), the same
 * reading Merge Data imports. One line per row, cells joined by " | ".
 */
async function workbookToText(bytes: ArrayBuffer | Uint8Array): Promise<string> {
	const { readWorkbookGrids } = await import("./table");
	const sheets = (await readWorkbookGrids(bytes))
		.map((sheet) => {
			const lines: string[] = [];
			for (const row of sheet.rows) {
				let last = row.length - 1;
				while (last >= 0 && !row[last]) last--;
				if (last >= 0) lines.push(row.slice(0, last + 1).map((c) => c.replace(/\s+/g, " ")).join(" | "));
			}
			return { name: sheet.name, lines, hiddenRows: sheet.hiddenRows };
		})
		.filter((sheet) => sheet.lines.length > 0);
	const text = (sheet: (typeof sheets)[number]) => {
		const shown = sheet.lines.slice(0, MAX_ROWS_PER_SHEET);
		if (sheet.lines.length > MAX_ROWS_PER_SHEET) {
			shown.push(`… ${sheet.lines.length - MAX_ROWS_PER_SHEET} more rows`);
		}
		return shown.join("\n");
	};
	if (sheets.length === 1) return text(sheets[0]!);
	return sheets.map((sheet) => `## Sheet: ${sheet.name}\n${text(sheet)}`).join("\n\n");
}

function delimitedToSheet(text: string, delimiter: "," | "\t"): ParsedSheet {
	const grid = parseDelimitedText(text, delimiter);
	return { name: "Sheet1", cells: grid.cells, maxRow: 0, maxCol: 0, cachedValues: {} };
}

/**
 * The text of an Office file or spreadsheet. Throws on a file it cannot read
 * or one past {@link MAX_OFFICE_BYTES}.
 */
export async function officeFileToText(
	bytes: ArrayBuffer | Uint8Array,
	kind: OfficeKind,
): Promise<string> {
	if (bytes.byteLength > MAX_OFFICE_BYTES) {
		throw new Error(
			`File is ${Math.round(bytes.byteLength / 1024 / 1024)} MB; the limit for reading it here is ${MAX_OFFICE_BYTES / 1024 / 1024} MB`,
		);
	}
	switch (kind) {
		case "xlsx": {
			// SheetJS reads any bytes as text; an .xlsx is a zip.
			const head = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
			if (head[0] !== 0x50 || head[1] !== 0x4b) throw new Error("This is not a readable Excel (.xlsx) file.");
			return workbookToText(bytes);
		}
		case "xls":
			return workbookToText(bytes);
		case "csv":
		case "tsv":
			return sheetToText(
				delimitedToSheet(new TextDecoder().decode(bytes), kind === "tsv" ? "\t" : ","),
			);
		case "docx": {
			const blocks = await parseDocxBytes(bytes);
			return blocks
				.map((b) => (b.type === "paragraph" ? b.text.trim() : ""))
				.join("\n")
				.replace(/\n{3,}/g, "\n\n")
				.trim();
		}
		case "doc": {
			const { docBytesToText } = await import("./legacy");
			return docBytesToText(bytes);
		}
		case "ppt": {
			const { pptBytesToText } = await import("./legacy");
			return pptBytesToText(bytes);
		}
		case "rtf": {
			const { rtfToText } = await import("./legacy");
			return rtfToText(bytes);
		}
		case "pptx": {
			const { slides } = await parsePptxBytes(bytes);
			return slides
				.map((boxes, i) => {
					const sorted = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x);
					return `## Slide ${i + 1}\n${sorted.map((b) => b.text).join("\n")}`;
				})
				.join("\n\n");
		}
	}
}
