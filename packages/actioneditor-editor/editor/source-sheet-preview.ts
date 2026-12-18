/**
 * Read a CSV/TSV/XLSX into a small grid for the source preview dialog.
 * Caps rows so a 200k-row sheet does not freeze the tab.
 */

export const SHEET_PREVIEW_MAX_ROWS = 200;
export const SHEET_PREVIEW_MAX_COLS = 40;

export type SheetPreviewGrid = {
	name: string;
	rows: string[][];
};

function splitDelimitedLine(line: string, delimiter: "," | "\t"): string[] {
	if (delimiter === "\t") return line.split("\t");
	const out: string[] = [];
	let cur = "";
	let inQuotes = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === '"') {
			if (inQuotes && line[i + 1] === '"') {
				cur += '"';
				i += 1;
			} else {
				inQuotes = !inQuotes;
			}
			continue;
		}
		if (ch === "," && !inQuotes) {
			out.push(cur);
			cur = "";
			continue;
		}
		cur += ch;
	}
	out.push(cur);
	return out;
}

export function parseDelimitedPreview(
	text: string,
	delimiter: "," | "\t" = ",",
	name = "Sheet",
): SheetPreviewGrid {
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	const rows: string[][] = [];
	let maxCols = 0;
	for (const line of lines) {
		if (rows.length >= SHEET_PREVIEW_MAX_ROWS) break;
		if (line === "" && rows.length === 0) continue;
		const cells = splitDelimitedLine(line, delimiter).slice(
			0,
			SHEET_PREVIEW_MAX_COLS,
		);
		maxCols = Math.max(maxCols, cells.length);
		rows.push(cells);
	}
	for (const row of rows) {
		while (row.length < maxCols) row.push("");
	}
	return { name, rows };
}

export function delimiterForSheetFile(name: string): "," | "\t" {
	const ext = (name.split(".").pop() || "").toLowerCase();
	return ext === "tsv" || ext === "tab" ? "\t" : ",";
}

export async function parseXlsxPreview(
	bytes: ArrayBuffer,
): Promise<SheetPreviewGrid[]> {
	const ExcelJS = (await import("exceljs")).default;
	const wb = new ExcelJS.Workbook();
	await wb.xlsx.load(bytes);
	const sheets: SheetPreviewGrid[] = [];
	wb.eachSheet((ws) => {
		const rows: string[][] = [];
		let maxCols = 0;
		ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
			if (rowNumber > SHEET_PREVIEW_MAX_ROWS) return;
			if (rows.length >= SHEET_PREVIEW_MAX_ROWS) return;
			const cells: string[] = [];
			row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
				if (colNumber > SHEET_PREVIEW_MAX_COLS) return;
				while (cells.length < colNumber - 1) cells.push("");
				const text =
					cell.text != null && String(cell.text) !== ""
						? String(cell.text)
						: cell.value == null
							? ""
							: String(cell.value);
				cells.push(text);
			});
			maxCols = Math.max(maxCols, cells.length);
			rows.push(cells);
		});
		for (const row of rows) {
			while (row.length < maxCols) row.push("");
		}
		sheets.push({ name: ws.name || `Sheet${sheets.length + 1}`, rows });
	});
	return sheets.length > 0 ? sheets : [{ name: "Sheet1", rows: [] }];
}
