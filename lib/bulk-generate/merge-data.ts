/**
 * merge-data.ts — the row table that drives bulk generation.
 *
 * One row is one job: its cells fill the merge fields bound on each ratio
 * template, and generate renders every target size for that row before moving to
 * the next. Rows live on `generation_settings.bulkGenerate.mergeData` so they
 * survive a refresh — they used to be React state, which is why you could not
 * see or edit what a run was about to produce.
 *
 * Cells are always strings (a CSV round-trips losslessly). Media cells hold
 * URLs when the user pasted or uploaded a file. Clip ideas live on
 * `clipIdeas` (parent + window + transcript) and do not need a per-clip URL.
 */

import { type ParsedCsv, parseCsv, serializeCsv } from "./csv";
import {
	normalizeMergeRowAiContent,
	type MergeRowAiContent,
} from "./merge-ai-spec";
import { normalizeMergeKey } from "./merge-keys";
import { type ClipSpan, normalizeClipSpans } from "./clip-spans";

/** Reserved column that marks a row as skipped, so a CSV round-trip is lossless. */
export const IGNORED_COLUMN = "IGNORED";

/**
 * A clip idea pinned to a row field: a window on a parent source, not its own
 * exported file. Generate trims the parent at run time. `sourceUrl` is optional
 * — some library picks only resolve a URL when the run starts.
 */
export interface MergeClipIdea {
	id: string;
	title?: string;
	/** Transcript (or edited text) shown in the table when the cell has no URL. */
	text?: string;
	startSec: number;
	endSec: number;
	provider?: string;
	providerFileId?: string;
	sourceName?: string;
	sourceUrl?: string;
	sourceId?: string;
	/** A joined clip's stretches in play order (clip-spans.ts). Absent on an ordinary idea. */
	spans?: ClipSpan[];
}

export interface MergeRow {
	id: string;
	/** Cell values keyed by normalized merge key. */
	values: Record<string, string>;
	/** Skipped by generate, but still visible and still loadable in the editor. */
	ignored?: boolean;
	/**
	 * Liked-clip pick per media field, for rows whose footage is chosen from the
	 * palette rather than pasted as a URL.
	 */
	clipBindings?: Record<string, string>;
	/**
	 * Snapshot of each bound clip idea (window + transcript + parent). Survives
	 * a refresh even when the Clip Ideas palette has not loaded yet, and is what
	 * lets a row represent an idea that has no shortened-video URL.
	 */
	clipIdeas?: Record<string, MergeClipIdea>;
	/**
	 * Per-row AI generation (compose / T2I / storyline hops). Not a CSV cell —
	 * status and output URLs live here so a re-run can skip finished GPU work.
	 */
	aiContent?: MergeRowAiContent;
	/**
	 * Optional per-ratio forks for this row. Generate uses
	 * `row.templatesByRatio[ratio] ?? group.templatesByRatio[ratio]`.
	 */
	templatesByRatio?: Record<string, string>;
}

export interface MergeData {
	rows: MergeRow[];
	/**
	 * Columns that exist because the user made or imported them, independent of
	 * what the templates bind. Keeps a CRM dump from being stripped on import and
	 * is what makes an "Unused" column possible.
	 */
	columns?: string[];
}

export const EMPTY_MERGE_DATA: MergeData = { rows: [] };

/** How liked clips fan out across the table. */
export interface ClipMatchSettings {
	/**
	 * "rows" (default): one job per row, footage resolved per row.
	 * "clips×rows": every liked clip against every row.
	 */
	expand?: "rows" | "clips×rows";
	/** Fills any media field a row did not otherwise resolve. */
	defaultClipId?: string;
	/** Liked clips to use when multiplying; empty means all of them. */
	clipIds?: string[];
}

let rowSeq = 0;

/** Ids only have to be unique within one table, and must be stable across saves. */
export function newMergeRowId(): string {
	rowSeq += 1;
	return `row_${Date.now().toString(36)}_${rowSeq.toString(36)}`;
}

export function createMergeRow(values: Record<string, string> = {}): MergeRow {
	return { id: newMergeRowId(), values: { ...values } };
}

/** Coerce a persisted clip-idea snapshot. Missing start/end is not an idea. */
export function normalizeClipIdea(raw: unknown): MergeClipIdea | null {
	if (!raw || typeof raw !== "object") return null;
	const r = raw as Record<string, unknown>;
	const id = typeof r.id === "string" ? r.id.trim() : "";
	if (!id) return null;
	const startSec = Number(r.startSec);
	const endSec = Number(r.endSec);
	if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return null;
	const opt = (key: keyof MergeClipIdea) => {
		const v = r[key];
		return typeof v === "string" && v.trim() ? v.trim() : undefined;
	};
	return {
		id,
		startSec,
		endSec,
		title: opt("title"),
		text: opt("text"),
		provider: opt("provider"),
		providerFileId: opt("providerFileId"),
		sourceName: opt("sourceName"),
		sourceUrl: opt("sourceUrl"),
		sourceId: opt("sourceId"),
		...(normalizeClipSpans(r.spans) ? { spans: normalizeClipSpans(r.spans) } : {}),
	};
}

/** Snapshot a liked clip (or anything with the same fields) onto a row. */
export function clipIdeaFromLiked(clip: {
	id: string;
	title?: string;
	text?: string;
	startSec?: number;
	endSec?: number;
	provider?: string;
	providerFileId?: string;
	sourceName?: string;
	sourceUrl?: string;
	sourceId?: string;
	spans?: ClipSpan[];
}): MergeClipIdea | null {
	if (!clip.id) return null;
	const startSec = typeof clip.startSec === "number" && Number.isFinite(clip.startSec)
		? clip.startSec
		: 0;
	const endSec = typeof clip.endSec === "number" && Number.isFinite(clip.endSec)
		? clip.endSec
		: startSec;
	return normalizeClipIdea({
		id: clip.id,
		startSec,
		endSec,
		title: clip.title,
		text: clip.text,
		provider: clip.provider,
		providerFileId: clip.providerFileId,
		sourceName: clip.sourceName,
		sourceUrl: clip.sourceUrl,
		sourceId: clip.sourceId,
		spans: clip.spans,
	});
}

function normalizeClipIdeas(
	raw: unknown,
): Record<string, MergeClipIdea> | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const out: Record<string, MergeClipIdea> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const key = normalizeMergeKey(k);
		const idea = normalizeClipIdea(v);
		if (!key || !idea) continue;
		out[key] = idea;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Coerce arbitrary persisted JSON into a usable table. */
export function normalizeMergeData(raw: unknown): MergeData {
	if (!raw || typeof raw !== "object") return { rows: [] };
	const rec = raw as Record<string, unknown>;
	const rows: MergeRow[] = [];
	for (const item of Array.isArray(rec.rows) ? rec.rows : []) {
		if (!item || typeof item !== "object") continue;
		const r = item as Record<string, unknown>;
		const values: Record<string, string> = {};
		for (const [k, v] of Object.entries(
			(r.values as Record<string, unknown>) ?? {},
		)) {
			const key = normalizeMergeKey(k);
			if (!key) continue;
			values[key] = v == null ? "" : String(v);
		}
		const clipBindings: Record<string, string> = {};
		for (const [k, v] of Object.entries(
			(r.clipBindings as Record<string, unknown>) ?? {},
		)) {
			const key = normalizeMergeKey(k);
			if (!key || !v) continue;
			clipBindings[key] = String(v);
		}
		const clipIdeas = normalizeClipIdeas(r.clipIdeas);
		const aiContent = normalizeMergeRowAiContent(r.aiContent);
		const templatesByRatio: Record<string, string> = {};
		for (const [k, v] of Object.entries(
			(r.templatesByRatio as Record<string, unknown>) ?? {},
		)) {
			if (typeof k === "string" && k && typeof v === "string" && v.trim()) {
				templatesByRatio[k] = v.trim();
			}
		}
		rows.push({
			id: typeof r.id === "string" && r.id ? r.id : newMergeRowId(),
			values,
			...(r.ignored ? { ignored: true } : {}),
			...(Object.keys(clipBindings).length > 0 ? { clipBindings } : {}),
			...(clipIdeas ? { clipIdeas } : {}),
			...(aiContent ? { aiContent } : {}),
			...(Object.keys(templatesByRatio).length > 0 ? { templatesByRatio } : {}),
		});
	}
	const columns: string[] = [];
	for (const c of Array.isArray(rec.columns) ? rec.columns : []) {
		const key = normalizeMergeKey(c);
		if (key && !columns.includes(key)) columns.push(key);
	}
	return { rows, ...(columns.length > 0 ? { columns } : {}) };
}

/**
 * Every column the table should show: keys bound on the templates first (that is
 * the order the author built), then anything the table itself carries.
 */
export function mergeDataColumns(
	data: MergeData | null | undefined,
	boundKeys: string[] = [],
): string[] {
	const out: string[] = [];
	const push = (raw: string) => {
		const key = normalizeMergeKey(raw);
		if (key && !out.includes(key)) out.push(key);
	};
	for (const k of boundKeys) push(k);
	for (const k of data?.columns ?? []) push(k);
	for (const row of data?.rows ?? []) {
		for (const k of Object.keys(row.values)) push(k);
		for (const k of Object.keys(row.clipBindings ?? {})) push(k);
		for (const k of Object.keys(row.clipIdeas ?? {})) push(k);
	}
	return out;
}

/** Move or drop a field's clip binding + idea snapshot together. */
export function remapRowClipFields(
	row: Pick<MergeRow, "clipBindings" | "clipIdeas">,
	fromKey: string,
	toKey: string | null,
): Pick<MergeRow, "clipBindings" | "clipIdeas"> {
	const bindings = { ...(row.clipBindings ?? {}) };
	const ideas = { ...(row.clipIdeas ?? {}) };
	const fromBinding = bindings[fromKey];
	const fromIdea = ideas[fromKey];
	delete bindings[fromKey];
	delete ideas[fromKey];
	if (toKey) {
		if (fromBinding && !bindings[toKey]) bindings[toKey] = fromBinding;
		if (fromIdea && !ideas[toKey]) ideas[toKey] = fromIdea;
	}
	return {
		...(Object.keys(bindings).length > 0 ? { clipBindings: bindings } : { clipBindings: undefined }),
		...(Object.keys(ideas).length > 0 ? { clipIdeas: ideas } : { clipIdeas: undefined }),
	};
}

/**
 * One Merge Data row per liked clip, bound to `CLIP_SRC`.
 *
 * The cell does not need a shortened-video URL. The row stores the idea
 * (parent + start/end + transcript) and generate trims the parent at run time.
 */
export function rowsFromLikedClips(
	clips: ReadonlyArray<{
		id: string;
		title?: string;
		text?: string;
		startSec?: number;
		endSec?: number;
		provider?: string;
		providerFileId?: string;
		sourceName?: string;
		sourceUrl?: string;
		sourceId?: string;
		spans?: ClipSpan[];
	}>,
	existing?: MergeData | null,
): MergeData {
	const columns = [...(existing?.columns ?? [])];
	if (!columns.includes("CLIP_SRC")) columns.push("CLIP_SRC");
	if (!columns.includes("HEADLINE")) columns.push("HEADLINE");
	return {
		columns,
		rows: clips.map((clip) => {
			const idea = clipIdeaFromLiked(clip);
			const headline = (clip.title ?? "").trim();
			return {
				...createMergeRow(headline ? { HEADLINE: headline } : {}),
				clipBindings: { CLIP_SRC: clip.id },
				...(idea ? { clipIdeas: { CLIP_SRC: idea } } : {}),
			};
		}),
	};
}

/** Rows generate will actually run, in table order. */
export function activeMergeRows(data: MergeData | null | undefined): MergeRow[] {
	return (data?.rows ?? []).filter((r) => !r.ignored);
}

/** A row's value for a key, or "" when it should fall back to the template. */
export function mergeRowValue(row: MergeRow | null | undefined, key: string): string {
	if (!row) return "";
	const want = normalizeMergeKey(key);
	const raw = row.values[want];
	return typeof raw === "string" ? raw.trim() : "";
}

/** The row's cells as generate wants them: normalized keys, blanks dropped. */
export function mergeRowValues(row: MergeRow | null | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(row?.values ?? {})) {
		const key = normalizeMergeKey(k);
		const value = typeof v === "string" ? v.trim() : "";
		if (key && value) out[key] = value;
	}
	return out;
}

/* ------------------------------------------------------------------ */
/*  Import / export                                                    */
/* ------------------------------------------------------------------ */

export interface MergeDataImportResult {
	data: MergeData;
	/** Columns the file had that no template binds — kept, shown as Unused. */
	unknownColumns: string[];
	/** Template keys the file had no column for — those clips keep their fallback. */
	missingColumns: string[];
	rowCount: number;
}

/**
 * Merge a CSV into a table by header name.
 *
 * A missing template key is a warning, never a hard failure: those clips render
 * their authored fallback, and refusing the whole file over one absent column
 * would make a CRM export unusable.
 */
export function importCsvIntoMergeData(
	text: string,
	boundKeys: string[] = [],
): MergeDataImportResult {
	return importTableIntoMergeData(parseCsv(text), boundKeys);
}

/**
 * Merge a table already read from a file (CSV, TSV or a spreadsheet sheet;
 * lib/bulk-generate/read-table.ts) by header name, as {@link importCsvIntoMergeData}.
 */
export function importTableIntoMergeData(
	parsed: ParsedCsv,
	boundKeys: string[] = [],
): MergeDataImportResult {
	const headers = parsed.columns.map((c) => ({ raw: c, key: normalizeMergeKey(c) }));
	const seen: string[] = [];
	for (const h of headers) {
		if (h.key && h.key !== IGNORED_COLUMN && !seen.includes(h.key)) seen.push(h.key);
	}
	const bound = boundKeys.map(normalizeMergeKey).filter(Boolean);

	const rows: MergeRow[] = parsed.rows.map((raw) => {
		const values: Record<string, string> = {};
		let ignored = false;
		for (const h of headers) {
			if (!h.key) continue;
			const cell = raw[h.raw] ?? "";
			if (h.key === IGNORED_COLUMN) {
				ignored = /^(1|true|yes|y|ignored)$/i.test(cell.trim());
				continue;
			}
			values[h.key] = cell;
		}
		return { id: newMergeRowId(), values, ...(ignored ? { ignored: true } : {}) };
	});

	return {
		data: { rows, columns: seen },
		unknownColumns: seen.filter((k) => !bound.includes(k)),
		missingColumns: bound.filter((k) => !seen.includes(k)),
		rowCount: rows.length,
	};
}

/**
 * Serialize the table, including ignored rows plus an `IGNORED` column, so
 * export → edit → import does not silently un-skip anything.
 */
export function exportMergeDataCsv(
	data: MergeData | null | undefined,
	boundKeys: string[] = [],
): string {
	const columns = mergeDataColumns(data, boundKeys);
	const rows = data?.rows ?? [];
	const anyIgnored = rows.some((r) => r.ignored);
	const header = anyIgnored ? [...columns, IGNORED_COLUMN] : columns;
	return serializeCsv(
		header,
		rows.map((r) => {
			const out: Record<string, string> = {};
			for (const c of columns) out[c] = r.values[c] ?? "";
			if (anyIgnored) out[IGNORED_COLUMN] = r.ignored ? "true" : "";
			return out;
		}),
	);
}

const JSON_LIST_KEYS = ["rows", "records", "data"] as const;
const JSON_WRAPPER_KEYS = new Set([
	...JSON_LIST_KEYS,
	"replace",
	"token",
	"pipelineId",
	"groupId",
]);

/**
 * Accept `[{ KEY: value }, ...]`, `{ rows|records|data: [...] }`, or a single
 * object of merge keys. Wrapper keys (`replace`, `token`, …) are not columns.
 */
export function parseMergeJsonRecords(raw: unknown): Record<string, string>[] {
	let list: unknown[] | null = null;
	if (Array.isArray(raw)) {
		list = raw;
	} else if (raw && typeof raw === "object") {
		const obj = raw as Record<string, unknown>;
		for (const key of JSON_LIST_KEYS) {
			if (Array.isArray(obj[key])) {
				list = obj[key] as unknown[];
				break;
			}
		}
		if (!list) list = [obj];
	}
	if (!list) {
		throw new Error("JSON must be an array of objects, or { rows: [...] }");
	}
	const records: Record<string, string>[] = [];
	for (const item of list) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const values: Record<string, string> = {};
		for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
			if (JSON_WRAPPER_KEYS.has(k)) continue;
			const key = normalizeMergeKey(k);
			if (!key || key === IGNORED_COLUMN) continue;
			values[key] = v == null ? "" : String(v);
		}
		records.push(values);
	}
	return records;
}

export const MAX_MERGE_INGEST_ROWS = 500;

/** Sample JSON body for the group's ingest URL / paste box. */
export function exampleIngestBody(keys: string[]): Record<string, string>[] {
	const sample: Record<string, string> = {};
	for (const k of keys) sample[k] = "";
	return keys.length > 0
		? [sample]
		: [{ FIRST_NAME: "Jane", EMAIL: "jane@example.com" }];
}

/**
 * Append JSON records onto a table (or start a new one when `existing` is omitted).
 */
export function importJsonIntoMergeData(
	raw: unknown,
	boundKeys: string[] = [],
	existing?: MergeData | null,
): MergeDataImportResult {
	const records = parseMergeJsonRecords(raw);
	if (records.length > MAX_MERGE_INGEST_ROWS) {
		throw new Error(`At most ${MAX_MERGE_INGEST_ROWS} rows per request`);
	}
	const seen = [...(existing?.columns ?? [])];
	const rows = records.map((values) => {
		for (const k of Object.keys(values)) {
			if (!seen.includes(k)) seen.push(k);
		}
		return createMergeRow(values);
	});
	const bound = boundKeys.map(normalizeMergeKey).filter(Boolean);
	return {
		data: {
			rows: [...(existing?.rows ?? []), ...rows],
			columns: seen,
		},
		unknownColumns: seen.filter((k) => !bound.includes(k)),
		missingColumns: bound.filter((k) => !seen.includes(k)),
		rowCount: rows.length,
	};
}
