/**
 * Minimal CSV helpers for the Bulk Generate flow.
 *
 * Bulk Generate maps CSV columns to template merge-field keys: each row becomes
 * one generated template, with `{{ COLUMN }}` tokens replaced by the row value.
 * These helpers stay dependency-free (no papaparse) and only need to cover the
 * shapes we produce/consume here: a header row plus quoted-or-plain values.
 */

export interface ParsedCsv {
	columns: string[];
	rows: Record<string, string>[];
}

/** Escape a single value for CSV output, quoting when it contains delimiters. */
function escapeCell(value: string): string {
	if (/[",\r\n]/.test(value)) {
		return `"${value.replace(/"/g, '""')}"`;
	}
	return value;
}

/**
 * Serialize columns + rows into a CSV string. When `rows` is empty, a single
 * blank data row is emitted so the downloaded template is easy to fill in.
 */
export function serializeCsv(
	columns: string[],
	rows: Record<string, string>[] = [],
): string {
	const header = columns.map(escapeCell).join(",");
	const dataRows =
		rows.length > 0
			? rows.map((row) => columns.map((c) => escapeCell(row[c] ?? "")).join(","))
			: [columns.map(() => "").join(",")];
	return [header, ...dataRows].join("\r\n");
}

/**
 * Tokenize a single CSV line, honoring double-quoted fields (with `""` escapes).
 */
function parseLine(line: string): string[] {
	const cells: string[] = [];
	let current = "";
	let inQuotes = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (inQuotes) {
			if (ch === '"') {
				if (line[i + 1] === '"') {
					current += '"';
					i++;
				} else {
					inQuotes = false;
				}
			} else {
				current += ch;
			}
		} else if (ch === '"') {
			inQuotes = true;
		} else if (ch === ",") {
			cells.push(current);
			current = "";
		} else {
			current += ch;
		}
	}
	cells.push(current);
	return cells;
}

/**
 * Parse CSV text into a header list + array of row objects keyed by column.
 * Blank lines are skipped; short rows pad missing columns with empty strings.
 */
export function parseCsv(text: string): ParsedCsv {
	const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/g, "");
	const lines = normalized.split("\n").filter((l) => l.trim().length > 0);
	if (lines.length === 0) return { columns: [], rows: [] };

	const columns = parseLine(lines[0]).map((c) => c.trim());
	const rows: Record<string, string>[] = [];
	for (let i = 1; i < lines.length; i++) {
		const cells = parseLine(lines[i]);
		const row: Record<string, string> = {};
		columns.forEach((col, idx) => {
			row[col] = (cells[idx] ?? "").trim();
		});
		rows.push(row);
	}
	return { columns, rows };
}

/** Trigger a browser download of `content` as a `.csv` file. */
export function downloadCsv(filename: string, content: string): void {
	if (typeof window === "undefined") return;
	const blob = new Blob([content], { type: "text/csv;charset=utf-8;" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}
