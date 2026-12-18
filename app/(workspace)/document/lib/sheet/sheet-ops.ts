import { colIndexToLetters, parseA1, toA1 } from "./a1";
import type { SheetCell, SheetGrid } from "./types";

export function shiftCells(
	cells: SheetGrid["cells"],
	opts: {
		rowInsertAt?: number;
		rowDeleteAt?: number;
		colInsertAt?: number;
		colDeleteAt?: number;
		count: number;
	},
): SheetGrid["cells"] {
	const next: SheetGrid["cells"] = {};
	for (const [a1, cell] of Object.entries(cells)) {
		const addr = parseA1(a1);
		if (!addr) continue;
		let { row, col } = addr;
		const count = opts.count;

		if (opts.rowDeleteAt !== undefined) {
			if (row >= opts.rowDeleteAt && row < opts.rowDeleteAt + count) continue;
			if (row >= opts.rowDeleteAt + count) row -= count;
		}
		if (opts.rowInsertAt !== undefined && row >= opts.rowInsertAt) {
			row += count;
		}
		if (opts.colDeleteAt !== undefined) {
			if (col >= opts.colDeleteAt && col < opts.colDeleteAt + count) continue;
			if (col >= opts.colDeleteAt + count) col -= count;
		}
		if (opts.colInsertAt !== undefined && col >= opts.colInsertAt) {
			col += count;
		}
		next[toA1(row, col)] = adjustFormulaRefs(cell, opts);
	}
	return next;
}

/**
 * Best-effort A1 rewrite inside formulas when rows/cols are inserted/deleted.
 * Complex expressions may still yield #REF! at eval time.
 */
function adjustFormulaRefs(
	cell: SheetCell,
	opts: {
		rowInsertAt?: number;
		rowDeleteAt?: number;
		colInsertAt?: number;
		colDeleteAt?: number;
		count: number;
	},
): SheetCell {
	const input = cell.input;
	if (!input.startsWith("=")) return cell;
	const rewritten = input.replace(
		/\$?[A-Za-z]+\$?\d+(?::\$?[A-Za-z]+\$?\d+)?/g,
		(ref) => shiftRefToken(ref, opts),
	);
	return rewritten === input ? cell : { ...cell, input: rewritten };
}

function shiftRefToken(
	ref: string,
	opts: {
		rowInsertAt?: number;
		rowDeleteAt?: number;
		colInsertAt?: number;
		colDeleteAt?: number;
		count: number;
	},
): string {
	if (ref.includes(":")) {
		const [a, b] = ref.split(":");
		return `${shiftRefToken(a!, opts)}:${shiftRefToken(b!, opts)}`;
	}
	const m = /^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(ref);
	if (!m) return ref;
	const absCol = m[1] === "$";
	const absRow = m[3] === "$";
	let col = 0;
	const letters = m[2]!.toUpperCase();
	for (let i = 0; i < letters.length; i++) {
		col = col * 26 + (letters.charCodeAt(i) - 64);
	}
	col -= 1;
	let row = Number(m[4]) - 1;
	const count = opts.count;

	if (!absRow && opts.rowDeleteAt !== undefined) {
		if (row >= opts.rowDeleteAt && row < opts.rowDeleteAt + count) {
			return "#REF!";
		}
		if (row >= opts.rowDeleteAt + count) row -= count;
	}
	if (!absRow && opts.rowInsertAt !== undefined && row >= opts.rowInsertAt) {
		row += count;
	}
	if (!absCol && opts.colDeleteAt !== undefined) {
		if (col >= opts.colDeleteAt && col < opts.colDeleteAt + count) {
			return "#REF!";
		}
		if (col >= opts.colDeleteAt + count) col -= count;
	}
	if (!absCol && opts.colInsertAt !== undefined && col >= opts.colInsertAt) {
		col += count;
	}
	return `${absCol ? "$" : ""}${colIndexToLetters(col)}${absRow ? "$" : ""}${row + 1}`;
}

export function setColWidth(
	sheet: SheetGrid,
	col: number,
	widthPx: number,
): SheetGrid {
	return {
		...sheet,
		colWidths: {
			...(sheet.colWidths ?? {}),
			[col]: Math.max(40, Math.min(480, Math.round(widthPx))),
		},
	};
}

export function setRowHeight(
	sheet: SheetGrid,
	row: number,
	heightPx: number,
): SheetGrid {
	return {
		...sheet,
		rowHeights: {
			...(sheet.rowHeights ?? {}),
			[row]: Math.max(18, Math.min(240, Math.round(heightPx))),
		},
	};
}
