/**
 * Read a table file for Merge Data: CSV, TSV or an Excel workbook, as header
 * columns plus rows keyed by header (the shape parseCsv returns). A CSV is
 * read by parseCsv exactly as before; the spreadsheet readers load only when
 * someone picks a spreadsheet.
 */

import { type ParsedCsv, parseCsv } from "./csv";

export type TableFileKind = "csv" | "tsv" | "xlsx" | "xls";

/** For a file input's accept attribute. */
export const TABLE_FILE_ACCEPT = [
	".csv",
	".tsv",
	".tab",
	".xlsx",
	".xlsm",
	".xls",
	".ods",
	"text/csv",
	"text/tab-separated-values",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	"application/vnd.ms-excel",
	"application/vnd.oasis.opendocument.spreadsheet",
].join(",");

const EXT_KIND: Record<string, TableFileKind> = {
	csv: "csv",
	tsv: "tsv",
	tab: "tsv",
	xlsx: "xlsx",
	xlsm: "xlsx",
	xls: "xls",
	ods: "xls",
};

const MIME_KIND: Record<string, TableFileKind> = {
	"text/csv": "csv",
	"application/csv": "csv",
	"text/tab-separated-values": "tsv",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
	"application/vnd.ms-excel.sheet.macroenabled.12": "xlsx",
	"application/vnd.ms-excel": "xls",
	"application/vnd.oasis.opendocument.spreadsheet": "xls",
};

/** The kind of table a file holds, by extension first, then content type; null when it is not one. */
export function tableKindOf(name: string, contentType?: string): TableFileKind | null {
	const ext = /\.([a-z0-9]+)$/i.exec(name.split(/[?#]/)[0] ?? "")?.[1]?.toLowerCase();
	if (ext && EXT_KIND[ext]) return EXT_KIND[ext];
	const mime = contentType?.split(";")[0]?.trim().toLowerCase();
	return (mime && MIME_KIND[mime]) || null;
}

export type TableSheet = ParsedCsv & {
	/** The sheet's name; for a CSV or TSV, the file's own name. */
	name: string;
	/** Rows with content hidden in Excel (a filter, or by hand) and left out. */
	hiddenRows: number;
};

export type TableFile = {
	/** The file's name without its extension. */
	baseName: string;
	kind: TableFileKind;
	/** Sheets that have a header and at least one row, in workbook order. */
	sheets: TableSheet[];
};

/** Rows looked at to tell a title above the table from its header. */
const HEADER_SCAN_ROWS = 20;

function filledCount(row: string[]): number {
	return row.reduce((n, c) => (c.trim() ? n + 1 : n), 0);
}

/**
 * Where the header row is: the first row filled at least half as wide as the
 * widest of the first rows, so a report title or a note above the table (one
 * cell wide) is skipped, and so are blank rows.
 */
function headerRowIndex(grid: string[][]): number {
	const filled = grid
		.map((row, i) => ({ i, n: filledCount(row) }))
		.filter((r) => r.n > 0)
		.slice(0, HEADER_SCAN_ROWS);
	if (filled.length === 0) return -1;
	const widest = Math.max(...filled.map((r) => r.n));
	return filled.find((r) => r.n * 2 >= widest)!.i;
}

/**
 * A grid as a table. The header is found by {@link headerRowIndex}. Columns
 * with a blank header are dropped (nothing can bind to them); a repeated
 * header keeps its first column. Rows with every kept cell empty are dropped.
 */
export function gridToTable(grid: string[][]): ParsedCsv {
	const headerAt = headerRowIndex(grid);
	if (headerAt < 0) return { columns: [], rows: [] };
	const header = grid[headerAt]!.map((c) => c.trim());
	const keep: Array<{ col: number; name: string }> = [];
	for (let col = 0; col < header.length; col++) {
		const name = header[col]!;
		if (name && !keep.some((k) => k.name === name)) keep.push({ col, name });
	}
	const rows: Record<string, string>[] = [];
	for (const cells of grid.slice(headerAt + 1)) {
		if (!keep.some((k) => (cells[k.col] ?? "").trim())) continue;
		const row: Record<string, string> = {};
		for (const k of keep) row[k.name] = (cells[k.col] ?? "").trim();
		rows.push(row);
	}
	return { columns: keep.map((k) => k.name), rows };
}

type FileLike = {
	name: string;
	type?: string;
	text(): Promise<string>;
	arrayBuffer(): Promise<ArrayBuffer>;
};

/** Read a CSV, TSV or Excel file. Throws on a file that is none of those, or that cannot be read. */
export async function readTableFile(file: FileLike): Promise<TableFile> {
	const kind = tableKindOf(file.name, file.type);
	if (!kind) throw new Error("Pick a CSV, TSV or Excel file.");
	const baseName = file.name.replace(/\.[a-z0-9]+$/i, "") || file.name;

	if (kind === "csv") {
		const parsed = parseCsv(await file.text());
		const sheets = parsed.rows.length > 0 ? [{ ...parsed, name: baseName, hiddenRows: 0 }] : [];
		return { baseName, kind, sheets };
	}
	if (kind === "tsv") {
		const { default: Papa } = await import("papaparse");
		const grid = Papa.parse<string[]>(await file.text(), {
			delimiter: "\t",
			skipEmptyLines: true,
		}).data;
		const parsed = gridToTable(grid);
		const sheets = parsed.rows.length > 0 ? [{ ...parsed, name: baseName, hiddenRows: 0 }] : [];
		return { baseName, kind, sheets };
	}

	const { readWorkbookGrids } = await import("@/lib/doc-parse/table");
	const grids = await readWorkbookGrids(await file.arrayBuffer());
	const sheets: TableSheet[] = [];
	for (const g of grids) {
		const parsed = gridToTable(g.rows);
		if (parsed.rows.length > 0) sheets.push({ ...parsed, name: g.name, hiddenRows: g.hiddenRows });
	}
	return { baseName, kind, sheets };
}

/** The import's name: the file, plus the sheet when the workbook had more than one with rows. */
export function tableImportName(file: TableFile, sheet: TableSheet): string {
	return file.sheets.length > 1 ? `${file.baseName} – ${sheet.name}` : file.baseName;
}

/**
 * The sheet a caller named, case- and space-insensitively, or the first
 * sheet with rows. Throws naming the sheets there are, so an agent can retry.
 */
export function pickTableSheet(file: TableFile, sheet?: string): TableSheet {
	const names = file.sheets.map((s) => s.name);
	if (file.sheets.length === 0) throw new Error("That file has no rows under a header.");
	const want = sheet?.trim();
	if (!want) return file.sheets[0]!;
	const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
	const found = file.sheets.find((s) => norm(s.name) === norm(want));
	if (!found) throw new Error(`No sheet named "${want}" with rows. Sheets with rows: ${names.join(", ")}.`);
	return found;
}
