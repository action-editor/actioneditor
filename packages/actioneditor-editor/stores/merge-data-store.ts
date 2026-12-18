/**
 * merge-data-store.ts — the Merge Data table, shared by the Generate tab and the
 * editor.
 *
 * The editor needs it for two things: the inspector's column picker (so binding a
 * clip means choosing a real column rather than inventing a name), and the
 * "load a row" preview that turns `//` gutters into a concrete 0→T timeline.
 * The Generate tab owns editing and persistence; this store is the live copy both
 * surfaces read.
 */

import { create } from "zustand";
import {
	EMPTY_MERGE_DATA,
	activeMergeRows,
	createMergeRow,
	mergeDataColumns,
	normalizeMergeData,
	remapRowClipFields,
	type ClipMatchSettings,
	type MergeClipIdea,
	type MergeData,
	type MergeRow,
} from "@/lib/bulk-generate/merge-data";
import {
	AI_STORYLINE_KEY,
	aiStorylineJsonError,
	mergeRowRenderValues,
} from "@/lib/bulk-generate/merge-ai-spec";
import { normalizeMergeKey } from "@/lib/bulk-generate/merge-keys";
import type { LibraryFolderPick } from "../editor/library-folder-pick";

/** Which ratio templates bind a given key, for the column header chips. */
export type MergeKeyUsage = Record<string, string[]>;

export interface MergeDataState {
	data: MergeData;
	/** Keys bound on each ratio template: `{ "9:16": ["FIRST_NAME"] }`. */
	usageByRatio: Record<string, string[]>;
	/** Extra columns the pipeline always offers (e.g. FIRST_NAME, EMAIL). */
	defaultMergeFields: string[];
	/** Where in-table uploads land. Null means "not chosen yet". */
	uploadFolder: LibraryFolderPick | null;
	clipMatch: ClipMatchSettings;
	/** The row currently hydrated into the editor preview, if any. */
	loadedRowId: string | null;
	/** Set when a pipeline owns this table; null in the standalone editor. */
	pipelineId: string | null;
	/**
	 * Whose pipeline, and which template is open here.
	 *
	 * A rename has to reach the pipeline's *other* ratio templates, which means an
	 * API call — so the surfaces that trigger one (the inspector, the column
	 * header) need to know where they are. `templateId` is what tells the rename to
	 * rewrite the open template from memory rather than re-reading a stale copy.
	 */
	templateId: string | null;

	setPipelineId: (pipelineId: string | null) => void;
	setEditorContext: (context: {
		pipelineId?: string | null;
		templateId?: string | null;
	}) => void;
	setData: (data: unknown) => void;
	setUsage: (usageByRatio: Record<string, string[]>) => void;
	setDefaultMergeFields: (keys: string[]) => void;
	setUploadFolder: (folder: LibraryFolderPick | null) => void;
	setClipMatch: (clipMatch: ClipMatchSettings) => void;

	addRow: () => MergeRow;
	deleteRow: (rowId: string) => void;
	moveRow: (rowId: string, toIndex: number) => void;
	setRowIgnored: (rowId: string, ignored: boolean) => void;
	setCell: (rowId: string, key: string, value: string) => void;
	patchRow: (rowId: string, patch: Partial<MergeRow>) => void;
	setRowClipBinding: (
		rowId: string,
		key: string,
		clipId: string | null,
		idea?: MergeClipIdea | null,
	) => void;

	/** Register a column with no value yet, so a new bind shows up immediately. */
	addColumn: (key: string) => void;
	removeColumn: (key: string) => void;
	renameColumn: (from: string, to: string, options?: { merge?: boolean }) => void;

	loadRow: (rowId: string | null) => void;

	/** Column list in display order. */
	columns: () => string[];
	/** Which ratios bind each key; empty array means the column is Unused. */
	usageFor: (key: string) => string[];
	getRow: (rowId: string | null) => MergeRow | null;
	/** The loaded row's cells, ready to hydrate a template. */
	loadedValues: () => Record<string, string>;
	activeRows: () => MergeRow[];
	clear: () => void;
}

const INITIAL = {
	data: EMPTY_MERGE_DATA,
	usageByRatio: {} as Record<string, string[]>,
	defaultMergeFields: [] as string[],
	uploadFolder: null as LibraryFolderPick | null,
	clipMatch: {} as ClipMatchSettings,
	loadedRowId: null as string | null,
	pipelineId: null as string | null,
	templateId: null as string | null,
};

export const useMergeDataStore = create<MergeDataState>()((set, get) => ({
	...INITIAL,

	setPipelineId: (pipelineId) => set({ pipelineId }),

	setEditorContext: ({ pipelineId, templateId }) =>
		set((state) => ({
			pipelineId: pipelineId === undefined ? state.pipelineId : pipelineId,
			templateId: templateId === undefined ? state.templateId : templateId,
		})),

	setData: (data) => {
		const next = normalizeMergeData(data);
		const { loadedRowId } = get();
		set({
			data: next,
			// A reload that drops the previewed row must not leave the editor
			// hydrated against a row that no longer exists.
			loadedRowId: next.rows.some((r) => r.id === loadedRowId) ? loadedRowId : null,
		});
	},

	setUsage: (usageByRatio) => {
		const normalized: Record<string, string[]> = {};
		for (const [ratio, keys] of Object.entries(usageByRatio ?? {})) {
			normalized[ratio] = [...new Set(keys.map(normalizeMergeKey).filter(Boolean))];
		}
		set({ usageByRatio: normalized });
	},

	setDefaultMergeFields: (keys) =>
		set({
			defaultMergeFields: [
				...new Set((keys ?? []).map(normalizeMergeKey).filter(Boolean)),
			],
		}),

	setUploadFolder: (uploadFolder) => set({ uploadFolder }),

	setClipMatch: (clipMatch) => set({ clipMatch: clipMatch ?? {} }),

	addRow: () => {
		const row = createMergeRow();
		set(({ data }) => ({ data: { ...data, rows: [...data.rows, row] } }));
		return row;
	},

	deleteRow: (rowId) =>
		set(({ data, loadedRowId }) => ({
			data: { ...data, rows: data.rows.filter((r) => r.id !== rowId) },
			loadedRowId: loadedRowId === rowId ? null : loadedRowId,
		})),

	moveRow: (rowId, toIndex) =>
		set(({ data }) => {
			const from = data.rows.findIndex((r) => r.id === rowId);
			if (from === -1) return { data };
			const rows = [...data.rows];
			const [row] = rows.splice(from, 1);
			rows.splice(Math.max(0, Math.min(rows.length, toIndex)), 0, row);
			return { data: { ...data, rows } };
		}),

	setRowIgnored: (rowId, ignored) =>
		set(({ data }) => ({
			data: {
				...data,
				rows: data.rows.map((r) => (r.id === rowId ? { ...r, ignored } : r)),
			},
		})),

	setCell: (rowId, key, value) => {
		const col = normalizeMergeKey(key);
		if (!col) return;
		if (col === AI_STORYLINE_KEY && aiStorylineJsonError(value)) return;
		set(({ data }) => ({
			data: {
				...data,
				rows: data.rows.map((r) =>
					r.id === rowId ? { ...r, values: { ...r.values, [col]: value } } : r,
				),
			},
		}));
	},

	patchRow: (rowId, patch) => {
		set(({ data }) => ({
			data: {
				...data,
				rows: data.rows.map((r) => (r.id === rowId ? { ...r, ...patch, id: r.id } : r)),
			},
		}));
	},

	setRowClipBinding: (rowId, key, clipId, idea) => {
		const col = normalizeMergeKey(key);
		if (!col) return;
		set(({ data }) => ({
			data: {
				...data,
				rows: data.rows.map((r) => {
					if (r.id !== rowId) return r;
					const bindings = { ...(r.clipBindings ?? {}) };
					const ideas = { ...(r.clipIdeas ?? {}) };
					if (clipId) {
						bindings[col] = clipId;
						const snapshot =
							idea ?? (ideas[col]?.id === clipId ? ideas[col] : undefined);
						if (snapshot) ideas[col] = snapshot;
						else delete ideas[col];
					} else {
						delete bindings[col];
						delete ideas[col];
					}
					return {
						...r,
						clipBindings: Object.keys(bindings).length > 0 ? bindings : undefined,
						clipIdeas: Object.keys(ideas).length > 0 ? ideas : undefined,
					};
				}),
			},
		}));
	},

	addColumn: (key) => {
		const col = normalizeMergeKey(key);
		if (!col) return;
		set(({ data }) => {
			const columns = data.columns ?? [];
			if (columns.includes(col)) return { data };
			return { data: { ...data, columns: [...columns, col] } };
		});
	},

	removeColumn: (key) => {
		const col = normalizeMergeKey(key);
		if (!col) return;
		set(({ data }) => ({
			data: {
				...data,
				columns: (data.columns ?? []).filter((c) => c !== col),
				rows: data.rows.map((r) => {
					const { [col]: _drop, ...values } = r.values;
					return { ...r, values, ...remapRowClipFields(r, col, null) };
				}),
			},
		}));
	},

	renameColumn: (from, to, options) => {
		const fromKey = normalizeMergeKey(from);
		const toKey = normalizeMergeKey(to);
		if (!fromKey || !toKey || fromKey === toKey) return;
		set(({ data }) => {
			const columns = data.columns ?? [];
			const nextColumns: string[] = [];
			for (const c of columns) {
				if (c === toKey && !options?.merge) return { data };
				if (c === toKey) continue;
				nextColumns.push(c === fromKey ? toKey : c);
			}
			if (!nextColumns.includes(toKey)) nextColumns.push(toKey);
			return {
				data: {
					...data,
					columns: nextColumns,
					rows: data.rows.map((r) => {
						const { [fromKey]: fromVal, ...restValues } = r.values;
						// Merging into an occupied column keeps whichever cell has content.
						const existing = restValues[toKey];
						const values = { ...restValues };
						const winner = (existing ?? "").trim() || (fromVal ?? "");
						if (winner || toKey in values) values[toKey] = winner;
						else if (fromVal !== undefined) values[toKey] = fromVal;

						return { ...r, values, ...remapRowClipFields(r, fromKey, toKey) };
					}),
				},
			};
		});
	},

	loadRow: (rowId) => {
		if (!rowId) return set({ loadedRowId: null });
		const exists = get().data.rows.some((r) => r.id === rowId);
		set({ loadedRowId: exists ? rowId : null });
	},

	columns: () => {
		const { data, usageByRatio, defaultMergeFields } = get();
		const bound = [
			...new Set(Object.values(usageByRatio).flat()),
			...defaultMergeFields,
		];
		return mergeDataColumns(data, bound);
	},

	usageFor: (key) => {
		const want = normalizeMergeKey(key);
		const { usageByRatio } = get();
		return Object.entries(usageByRatio)
			.filter(([, keys]) => keys.includes(want))
			.map(([ratio]) => ratio);
	},

	getRow: (rowId) => get().data.rows.find((r) => r.id === rowId) ?? null,

	loadedValues: () => {
		const { loadedRowId } = get();
		const row = get().getRow(loadedRowId);
		if (!row) return {};
		return mergeRowRenderValues(row);
	},

	activeRows: () => activeMergeRows(get().data),

	clear: () => set({ ...INITIAL, data: { rows: [] } }),
}));

/** Read the loaded row's values without subscribing (for imperative callers). */
export function currentMergeValues(): Record<string, string> {
	return useMergeDataStore.getState().loadedValues();
}
