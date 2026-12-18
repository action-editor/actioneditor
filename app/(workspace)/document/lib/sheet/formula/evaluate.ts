/**
 * MIT-safe local formula evaluator.
 * Uses @formulajs/formulajs for Excel function implementations + a small
 * expression parser with A1 / range support and cycle detection.
 */
import * as formulajs from "@formulajs/formulajs";
import { parseA1, parseA1Range, toA1 } from "../a1";
import type { CellValue, SheetCell, SheetGrid } from "../types";

type GetCell = (a1: string) => SheetCell | undefined;

const FN_MAP: Record<string, (...args: unknown[]) => unknown> = {
	SUM: formulajs.SUM as (...args: unknown[]) => unknown,
	AVERAGE: formulajs.AVERAGE as (...args: unknown[]) => unknown,
	AVG: formulajs.AVERAGE as (...args: unknown[]) => unknown,
	MIN: formulajs.MIN as (...args: unknown[]) => unknown,
	MAX: formulajs.MAX as (...args: unknown[]) => unknown,
	COUNT: formulajs.COUNT as (...args: unknown[]) => unknown,
	COUNTA: formulajs.COUNTA as (...args: unknown[]) => unknown,
	IF: formulajs.IF as (...args: unknown[]) => unknown,
	ROUND: formulajs.ROUND as (...args: unknown[]) => unknown,
	ABS: formulajs.ABS as (...args: unknown[]) => unknown,
	SQRT: formulajs.SQRT as (...args: unknown[]) => unknown,
	POWER: formulajs.POWER as (...args: unknown[]) => unknown,
	CONCAT: formulajs.CONCAT as (...args: unknown[]) => unknown,
	CONCATENATE: formulajs.CONCATENATE as (...args: unknown[]) => unknown,
	LEFT: formulajs.LEFT as (...args: unknown[]) => unknown,
	RIGHT: formulajs.RIGHT as (...args: unknown[]) => unknown,
	MID: formulajs.MID as (...args: unknown[]) => unknown,
	LEN: formulajs.LEN as (...args: unknown[]) => unknown,
	UPPER: formulajs.UPPER as (...args: unknown[]) => unknown,
	LOWER: formulajs.LOWER as (...args: unknown[]) => unknown,
	TRIM: formulajs.TRIM as (...args: unknown[]) => unknown,
	AND: formulajs.AND as (...args: unknown[]) => unknown,
	OR: formulajs.OR as (...args: unknown[]) => unknown,
	NOT: formulajs.NOT as (...args: unknown[]) => unknown,
	TRUE: () => true,
	FALSE: () => false,
};

function coerceNumber(v: CellValue): number | null {
	if (typeof v === "number" && Number.isFinite(v)) return v;
	if (typeof v === "boolean") return v ? 1 : 0;
	if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) {
		return Number(v);
	}
	return null;
}

function tokenize(expr: string): string[] {
	const tokens: string[] = [];
	const re =
		/\s*([A-Za-z]+[0-9]+(?::[A-Za-z]+[0-9]+)?|[A-Za-z]{1,10}(?=\()|[0-9]+(?:\.[0-9]+)?|"[^"]*"|'[^']*'|[(),]|<=|>=|<>|<|>|=|\^|\+|\-|\*|\/)/g;
	let m: RegExpExecArray | null;
	let last = 0;
	while ((m = re.exec(expr))) {
		if (m.index > last && expr.slice(last, m.index).trim()) {
			throw new Error("#VALUE!");
		}
		tokens.push(m[1]);
		last = m.index + m[0].length;
	}
	if (expr.slice(last).trim()) throw new Error("#VALUE!");
	return tokens;
}

type EvalCtx = {
	getCell: GetCell;
	stack: Set<string>;
	evalCell: (a1: string) => CellValue;
};

function resolveRef(token: string, ctx: EvalCtx): unknown {
	if (token.includes(":")) {
		const range = parseA1Range(token);
		if (!range) throw new Error("#REF!");
		const values: CellValue[] = [];
		for (let r = range.r0; r <= range.r1; r++) {
			for (let c = range.c0; c <= range.c1; c++) {
				values.push(ctx.evalCell(toA1(r, c)));
			}
		}
		return values;
	}
	const one = parseA1(token);
	if (!one) throw new Error("#REF!");
	return ctx.evalCell(toA1(one.row, one.col));
}

function parseArgs(tokens: string[], start: number, ctx: EvalCtx): {
	args: unknown[];
	next: number;
} {
	const args: unknown[] = [];
	let i = start;
	if (tokens[i] === ")") return { args, next: i + 1 };
	while (i < tokens.length) {
		const { value, next } = parseExpr(tokens, i, ctx);
		args.push(value);
		i = next;
		if (tokens[i] === ",") {
			i++;
			continue;
		}
		if (tokens[i] === ")") return { args, next: i + 1 };
		throw new Error("#VALUE!");
	}
	throw new Error("#VALUE!");
}

function parsePrimary(tokens: string[], i: number, ctx: EvalCtx): {
	value: unknown;
	next: number;
} {
	const t = tokens[i];
	if (t === undefined) throw new Error("#VALUE!");
	if (t === "(") {
		const inner = parseExpr(tokens, i + 1, ctx);
		if (tokens[inner.next] !== ")") throw new Error("#VALUE!");
		return { value: inner.value, next: inner.next + 1 };
	}
	if (t === "-") {
		const inner = parsePrimary(tokens, i + 1, ctx);
		const n = coerceNumber(inner.value as CellValue);
		if (n === null) throw new Error("#VALUE!");
		return { value: -n, next: inner.next };
	}
	if (/^[0-9]/.test(t)) return { value: Number(t), next: i + 1 };
	if (t.startsWith('"') || t.startsWith("'")) {
		return { value: t.slice(1, -1), next: i + 1 };
	}
	if (/^[A-Za-z]{1,10}$/.test(t) && tokens[i + 1] === "(") {
		const name = t.toUpperCase();
		const fn = FN_MAP[name];
		if (!fn) throw new Error("#NAME?");
		const { args, next } = parseArgs(tokens, i + 2, ctx);
		const flat = args.flatMap((a) => (Array.isArray(a) ? a : [a]));
		try {
			return { value: fn(...flat), next };
		} catch {
			throw new Error("#VALUE!");
		}
	}
	if (/^[A-Za-z]+[0-9]/.test(t)) {
		return { value: resolveRef(t, ctx), next: i + 1 };
	}
	throw new Error("#VALUE!");
}

function parsePower(tokens: string[], i: number, ctx: EvalCtx) {
	let { value, next } = parsePrimary(tokens, i, ctx);
	while (tokens[next] === "^") {
		const rhs = parsePrimary(tokens, next + 1, ctx);
		const a = coerceNumber(value as CellValue);
		const b = coerceNumber(rhs.value as CellValue);
		if (a === null || b === null) throw new Error("#VALUE!");
		value = a ** b;
		next = rhs.next;
	}
	return { value, next };
}

function parseTerm(tokens: string[], i: number, ctx: EvalCtx) {
	let { value, next } = parsePower(tokens, i, ctx);
	while (tokens[next] === "*" || tokens[next] === "/") {
		const op = tokens[next];
		const rhs = parsePower(tokens, next + 1, ctx);
		const a = coerceNumber(value as CellValue);
		const b = coerceNumber(rhs.value as CellValue);
		if (a === null || b === null) throw new Error("#VALUE!");
		if (op === "/" && b === 0) throw new Error("#DIV/0!");
		value = op === "*" ? a * b : a / b;
		next = rhs.next;
	}
	return { value, next };
}

function parseAdd(tokens: string[], i: number, ctx: EvalCtx) {
	let { value, next } = parseTerm(tokens, i, ctx);
	while (tokens[next] === "+" || tokens[next] === "-") {
		const op = tokens[next];
		const rhs = parseTerm(tokens, next + 1, ctx);
		const a = coerceNumber(value as CellValue);
		const b = coerceNumber(rhs.value as CellValue);
		if (a === null || b === null) throw new Error("#VALUE!");
		value = op === "+" ? a + b : a - b;
		next = rhs.next;
	}
	return { value, next };
}

function parseCompare(tokens: string[], i: number, ctx: EvalCtx) {
	let { value, next } = parseAdd(tokens, i, ctx);
	const ops = new Set(["=", "<>", "<", ">", "<=", ">="]);
	if (ops.has(tokens[next] ?? "")) {
		const op = tokens[next];
		const rhs = parseAdd(tokens, next + 1, ctx);
		const a = value;
		const b = rhs.value;
		const an = coerceNumber(a as CellValue);
		const bn = coerceNumber(b as CellValue);
		const cmp =
			an !== null && bn !== null
				? an - bn
				: String(a).localeCompare(String(b));
		switch (op) {
			case "=":
				value = cmp === 0;
				break;
			case "<>":
				value = cmp !== 0;
				break;
			case "<":
				value = cmp < 0;
				break;
			case ">":
				value = cmp > 0;
				break;
			case "<=":
				value = cmp <= 0;
				break;
			case ">=":
				value = cmp >= 0;
				break;
		}
		next = rhs.next;
	}
	return { value, next };
}

function parseExpr(tokens: string[], i: number, ctx: EvalCtx) {
	return parseCompare(tokens, i, ctx);
}

function parseLiteralInput(input: string): CellValue {
	const t = input.trim();
	if (t === "") return null;
	if (t === "TRUE" || t === "true") return true;
	if (t === "FALSE" || t === "false") return false;
	if (!Number.isNaN(Number(t)) && t !== "") return Number(t);
	return input;
}

export function evaluateCellInput(
	input: string,
	a1: string,
	ctx: Omit<EvalCtx, "evalCell" | "stack"> & { stack?: Set<string> },
): { value?: CellValue; error?: string } {
	const stack = ctx.stack ?? new Set<string>();
	const evalCell = (ref: string): CellValue => {
		if (stack.has(ref)) throw new Error("#CYCLE!");
		stack.add(ref);
		try {
			const cell = ctx.getCell(ref);
			if (!cell || !cell.input) return null;
			const res = evaluateCellInput(cell.input, ref, {
				getCell: ctx.getCell,
				stack,
			});
			if (res.error) throw new Error(res.error);
			return res.value ?? null;
		} finally {
			stack.delete(ref);
		}
	};

	const trimmed = input.trim();
	if (!trimmed.startsWith("=")) {
		return { value: parseLiteralInput(input) };
	}

	try {
		const tokens = tokenize(trimmed.slice(1));
		if (tokens.length === 0) return { value: null };
		const fullCtx: EvalCtx = { getCell: ctx.getCell, stack, evalCell };
		// Seed stack with current cell for direct self-ref detection.
		stack.add(a1);
		const { value, next } = parseExpr(tokens, 0, fullCtx);
		stack.delete(a1);
		if (next !== tokens.length) return { error: "#VALUE!" };
		if (typeof value === "number" && !Number.isFinite(value)) {
			return { error: "#NUM!" };
		}
		if (
			typeof value === "string" ||
			typeof value === "number" ||
			typeof value === "boolean" ||
			value === null
		) {
			return { value };
		}
		if (Array.isArray(value)) {
			const first = value[0];
			return {
				value:
					typeof first === "string" ||
					typeof first === "number" ||
					typeof first === "boolean" ||
					first === null ||
					first === undefined
						? ((first ?? null) as CellValue)
						: String(first),
			};
		}
		return { value: String(value) };
	} catch (err) {
		stack.delete(a1);
		const msg = err instanceof Error ? err.message : "#VALUE!";
		return { error: msg.startsWith("#") ? msg : "#VALUE!" };
	}
}

/** Recompute all formula cells on a sheet; returns a new cells map. */
export function recomputeSheet(sheet: SheetGrid): Record<string, SheetCell> {
	const next: Record<string, SheetCell> = { ...sheet.cells };
	const getCell = (a1: string) => next[a1] ?? sheet.cells[a1];

	for (const [a1, cell] of Object.entries(sheet.cells)) {
		const result = evaluateCellInput(cell.input, a1, { getCell });
		next[a1] = {
			input: cell.input,
			value: result.error ? undefined : result.value,
			error: result.error,
		};
	}
	return next;
}

export function displayCell(cell: SheetCell | undefined): string {
	if (!cell) return "";
	if (cell.error) return cell.error;
	if (cell.value === null || cell.value === undefined) {
		return cell.input.startsWith("=") ? "" : cell.input;
	}
	if (typeof cell.value === "boolean") return cell.value ? "TRUE" : "FALSE";
	return String(cell.value);
}
