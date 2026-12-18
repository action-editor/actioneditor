/**
 * Per-group history of merge-field supplies (CSV, JSON, ingest, manual, MCP).
 *
 * `mergeImports` is the source of truth. `mergeData` is the compose of the
 * checked imports — generate and older readers still look at that table.
 */

import {
	EMPTY_MERGE_DATA,
	normalizeMergeData,
	remapRowClipFields,
	type MergeData,
	type MergeRow,
} from "./merge-data";
import { normalizeMergeKey } from "./merge-keys";

export type MergeImportSource = "csv" | "json" | "ingest" | "manual" | "mcp";

export interface MergeImport {
	id: string;
	label: string;
	source: MergeImportSource;
	createdAt: string;
	selected: boolean;
	data: MergeData;
}

export const MAX_MERGE_IMPORT_ROWS = 2000;

/** Stable id for a legacy table wrapped on read — must not churn every normalize. */
export const LEGACY_IMPORT_ID = "imp_current";
/** Epoch timestamp so a wrap of the same table compares equal across clock ticks. */
export const LEGACY_IMPORT_CREATED_AT = new Date(0).toISOString();

const SOURCES: ReadonlySet<string> = new Set([
	"csv",
	"json",
	"ingest",
	"manual",
	"mcp",
]);

let importSeq = 0;

export function newMergeImportId(): string {
	importSeq += 1;
	return `imp_${Date.now().toString(36)}_${importSeq.toString(36)}`;
}

export function createMergeImport(opts: {
	id?: string;
	label?: string;
	source?: MergeImportSource;
	createdAt?: string;
	selected?: boolean;
	data?: MergeData | null;
}): MergeImport {
	const source = opts.source && SOURCES.has(opts.source) ? opts.source : "manual";
	const label = (opts.label ?? defaultImportLabel(source)).trim() || defaultImportLabel(source);
	return {
		id: opts.id?.trim() || newMergeImportId(),
		label,
		source,
		createdAt: opts.createdAt && !Number.isNaN(Date.parse(opts.createdAt))
			? opts.createdAt
			: new Date().toISOString(),
		selected: opts.selected !== false,
		data: normalizeMergeData(opts.data ?? EMPTY_MERGE_DATA),
	};
}

function defaultImportLabel(source: MergeImportSource): string {
	switch (source) {
		case "csv":
			return "CSV";
		case "json":
			return "JSON";
		case "ingest":
			return "Ingest";
		case "mcp":
			return "MCP";
		default:
			return "Manual";
	}
}

export function normalizeMergeImport(raw: unknown): MergeImport | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const id = typeof r.id === "string" ? r.id.trim() : "";
	if (!id) return null;
	const source = typeof r.source === "string" && SOURCES.has(r.source)
		? (r.source as MergeImportSource)
		: "manual";
	const label = typeof r.label === "string" && r.label.trim()
		? r.label.trim()
		: defaultImportLabel(source);
	const createdAt = typeof r.createdAt === "string" && !Number.isNaN(Date.parse(r.createdAt))
		? r.createdAt
		: new Date(0).toISOString();
	return {
		id,
		label,
		source,
		createdAt,
		selected: r.selected !== false,
		data: normalizeMergeData(r.data),
	};
}

export function normalizeMergeImports(raw: unknown): MergeImport[] {
	if (!Array.isArray(raw)) return [];
	const out: MergeImport[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		const imp = normalizeMergeImport(item);
		if (!imp || seen.has(imp.id)) continue;
		seen.add(imp.id);
		out.push(imp);
	}
	return out;
}

/**
 * If the group already has imports, use them. If it only has a populated
 * `mergeData` table (legacy), wrap that table once. An empty table stays
 * import-less so we do not mint a dummy "Current table" on every normalize.
 */
export function ensureGroupMergeImports(opts: {
	mergeImports?: unknown;
	mergeData?: MergeData | null;
}): MergeImport[] {
	const imports = normalizeMergeImports(opts.mergeImports);
	if (imports.length > 0) return imports;
	const data = normalizeMergeData(opts.mergeData);
	if (data.rows.length === 0) return [];
	return [
		createMergeImport({
			id: LEGACY_IMPORT_ID,
			label: "Current table",
			source: "manual",
			selected: true,
			createdAt: LEGACY_IMPORT_CREATED_AT,
			data,
		}),
	];
}

export function composeMergeData(imports: readonly MergeImport[]): MergeData {
	const selected = imports.filter((i) => i.selected);
	const columns: string[] = [];
	const rows: MergeRow[] = [];
	const seenIds = new Set<string>();
	const pushCol = (raw: string) => {
		const key = normalizeMergeKey(raw);
		if (key && !columns.includes(key)) columns.push(key);
	};
	for (const imp of selected) {
		for (const c of imp.data.columns ?? []) pushCol(c);
		for (const row of imp.data.rows) {
			if (seenIds.has(row.id)) continue;
			seenIds.add(row.id);
			rows.push(row);
			for (const k of Object.keys(row.values)) pushCol(k);
			for (const k of Object.keys(row.clipBindings ?? {})) pushCol(k);
			for (const k of Object.keys(row.clipIdeas ?? {})) pushCol(k);
		}
	}
	return { rows, ...(columns.length > 0 ? { columns } : {}) };
}

export function composeMergeDataForIds(
	imports: readonly MergeImport[],
	ids: readonly string[],
): MergeData {
	const want = new Set(ids.filter((id) => typeof id === "string" && id.trim()));
	return composeMergeData(imports.map((i) => ({ ...i, selected: want.has(i.id) })));
}

export function mergeImportRowCount(imports: readonly MergeImport[]): number {
	return imports.reduce((n, i) => n + (i.data.rows?.length ?? 0), 0);
}

export function assertCanAddImportRows(
	imports: readonly MergeImport[],
	additional: number,
): void {
	if (mergeImportRowCount(imports) + additional > MAX_MERGE_IMPORT_ROWS) {
		throw new Error(
			`At most ${MAX_MERGE_IMPORT_ROWS} merge rows per group across all imports`,
		);
	}
}

export function addMergeImport(
	imports: readonly MergeImport[],
	incoming: MergeImport,
	opts?: { selectOnly?: boolean },
): MergeImport[] {
	assertCanAddImportRows(imports, incoming.data.rows.length);
	const next = { ...incoming, selected: incoming.selected !== false };
	if (opts?.selectOnly) {
		return [...imports.map((i) => ({ ...i, selected: false })), { ...next, selected: true }];
	}
	return [...imports, next];
}

export function deleteMergeImport(
	imports: readonly MergeImport[],
	id: string,
): MergeImport[] {
	return imports.filter((i) => i.id !== id);
}

export function selectMergeImports(
	imports: readonly MergeImport[],
	ids: readonly string[],
): MergeImport[] {
	const want = new Set(ids);
	return imports.map((i) => ({ ...i, selected: want.has(i.id) }));
}

export function setImportSelected(
	imports: readonly MergeImport[],
	id: string,
	selected: boolean,
): MergeImport[] {
	return imports.map((i) => (i.id === id ? { ...i, selected } : i));
}

export function patchImportData(
	imports: readonly MergeImport[],
	id: string,
	data: MergeData,
): MergeImport[] {
	const normalized = normalizeMergeData(data);
	return imports.map((i) => (i.id === id ? { ...i, data: normalized } : i));
}

/** Replace the working table without creating a history snapshot. */
export function writeMergeDataInPlace(
	imports: readonly MergeImport[],
	data: MergeData,
): MergeImport[] {
	const normalized = normalizeMergeData(data);
	const selected = imports.filter((i) => i.selected);
	if (selected.length === 1) {
		const id = selected[0]!.id;
		return imports.map((i) => (i.id === id ? { ...i, data: normalized } : i));
	}
	const manual = imports.find((i) => i.source === "manual");
	if (manual) {
		return imports.map((i) => ({
			...i,
			selected: i.id === manual.id,
			data: i.id === manual.id ? normalized : i.data,
		}));
	}
	if (normalized.rows.length === 0 && imports.length === 0) return [];
	const created = createMergeImport({
		source: "manual",
		label: "Manual",
		selected: true,
		data: normalized,
	});
	return [...imports.map((i) => ({ ...i, selected: false })), created];
}

export function writeRowThroughImports(
	imports: readonly MergeImport[],
	rowId: string,
	update: (row: MergeRow) => MergeRow,
): MergeImport[] {
	return imports.map((imp) => {
		if (!imp.data.rows.some((r) => r.id === rowId)) return imp;
		return {
			...imp,
			data: {
				...imp.data,
				rows: imp.data.rows.map((r) => (r.id === rowId ? update(r) : r)),
			},
		};
	});
}

export function findImportForRow(
	imports: readonly MergeImport[],
	rowId: string,
): MergeImport | undefined {
	return imports.find((i) => i.data.rows.some((r) => r.id === rowId));
}

export function renameKeyInMergeData(
	data: MergeData,
	from: string,
	to: string,
): MergeData {
	const fromKey = normalizeMergeKey(from);
	const toKey = normalizeMergeKey(to);
	if (!fromKey || !toKey || fromKey === toKey) return data;
	const columns = (data.columns ?? []).map((c) => (c === fromKey ? toKey : c));
	if (data.columns?.includes(fromKey) && !columns.includes(toKey)) {
		columns.push(toKey);
	}
	return {
		...data,
		...(data.columns ? { columns: [...new Set(columns)] } : {}),
		rows: data.rows.map((r) => {
			const { [fromKey]: fromVal, ...rest } = r.values;
			const values = { ...rest };
			const existing = values[toKey];
			const winner = (existing ?? "").trim() || (fromVal ?? "");
			if (winner || toKey in values) values[toKey] = winner;
			else if (fromVal !== undefined) values[toKey] = fromVal;
			return { ...r, values, ...remapRowClipFields(r, fromKey, toKey) };
		}),
	};
}

export function renameKeyInImports(
	imports: readonly MergeImport[],
	from: string,
	to: string,
): MergeImport[] {
	return imports.map((imp) => ({
		...imp,
		data: renameKeyInMergeData(imp.data, from, to),
	}));
}

export function mergeImportsKey(imports: readonly MergeImport[] | undefined): string {
	if (!imports) return JSON.stringify(null);
	// createdAt is wrap metadata — a later normalize of the same table must not
	// look like an edit, or bulkGenerateToSave would send stale mergeData.
	return JSON.stringify(imports.map(({ createdAt: _createdAt, ...rest }) => rest));
}

export interface GroupMergeFields {
	mergeImports?: MergeImport[];
	mergeData?: MergeData;
}

export interface GroupMergePatch extends GroupMergeFields {
	addImport?: boolean;
	selectImportIds?: string[];
	deleteImportId?: string;
}

/**
 * Apply a merge-table write. `mergeImports` replaces the list. `mergeData`
 * writes in place unless `addImport` is set. `selectImportIds` / `deleteImportId`
 * run after that.
 */
export function applyGroupMergeState(
	prev: GroupMergeFields,
	patch: GroupMergePatch,
): { mergeImports: MergeImport[]; mergeData: MergeData } {
	let imports = ensureGroupMergeImports(prev);

	if (patch.mergeImports !== undefined) {
		imports = normalizeMergeImports(patch.mergeImports);
		if (patch.mergeData !== undefined && !patch.addImport) {
			const data = normalizeMergeData(patch.mergeData);
			const composed = composeMergeData(imports);
			if (JSON.stringify(composed) !== JSON.stringify(data)) {
				imports = writeMergeDataInPlace(imports, data);
			}
		}
	} else if (patch.mergeData !== undefined) {
		const data = normalizeMergeData(patch.mergeData);
		if (patch.addImport) {
			imports = addMergeImport(
				imports,
				createMergeImport({
					source: "mcp",
					label: "MCP",
					selected: true,
					data,
				}),
			);
		} else {
			imports = writeMergeDataInPlace(imports, data);
		}
	}

	if (typeof patch.deleteImportId === "string" && patch.deleteImportId.trim()) {
		imports = deleteMergeImport(imports, patch.deleteImportId.trim());
	}
	if (Array.isArray(patch.selectImportIds)) {
		imports = selectMergeImports(
			imports,
			patch.selectImportIds.map(String).filter(Boolean),
		);
	}

	return { mergeImports: imports, mergeData: composeMergeData(imports) };
}
