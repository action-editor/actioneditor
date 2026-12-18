/**
 * Pure CSV/TSV → sparse cell map (no IDB / DOM). Used by the /document editor, the pipeline and tests; runs in a browser, Node and Workers.
 */
import Papa from "papaparse";
import { toA1 } from "./a1";
import type { ParsedCell } from "./sheets";

export type ParsedDelimitedGrid = {
	cells: Record<string, ParsedCell>;
	rowCount: number;
	colCount: number;
	warnings: string[];
};

const SOFT_ROW_WARN = 100_000;

export function parseDelimitedText(
	text: string,
	delimiter: "," | "\t" = ",",
): ParsedDelimitedGrid {
	const parsed = Papa.parse<string[]>(text, {
		delimiter,
		skipEmptyLines: false,
	});
	if (parsed.errors.length > 0 && (!parsed.data || parsed.data.length === 0)) {
		throw new Error(parsed.errors[0]?.message || "Failed to parse delimited file");
	}

	const rows = parsed.data;
	const cells: Record<string, ParsedCell> = {};
	let maxCol = 0;
	for (let r = 0; r < rows.length; r++) {
		const row = rows[r] ?? [];
		maxCol = Math.max(maxCol, row.length);
		for (let c = 0; c < row.length; c++) {
			const raw = row[c] ?? "";
			if (raw === "") continue;
			cells[toA1(r, c)] = { input: String(raw) };
		}
	}

	const warnings: string[] = [];
	if (rows.length >= SOFT_ROW_WARN) {
		warnings.push(
			`Large file (${rows.length.toLocaleString()} rows). Grid is virtualized; editing stays local but may be slower.`,
		);
	}

	return {
		cells,
		rowCount: Math.max(50, rows.length + 10),
		colCount: Math.max(26, maxCol + 2),
		warnings,
	};
}
