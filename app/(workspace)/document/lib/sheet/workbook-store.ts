"use client";

import { create } from "zustand";
import {
	loadLocalDocument,
	saveLocalDocument,
} from "../local/document-idb";
import { toA1 } from "./a1";
import { createBlankSheet, createBlankWorkbook, touchWorkbook } from "./create-workbook";
import { displayCell, recomputeSheet } from "./formula/evaluate";
import {
	setColWidth as applyColWidth,
	setRowHeight as applyRowHeight,
	shiftCells,
} from "./sheet-ops";
import type { SheetGrid, WorkbookModel } from "./types";

type Selection = {
	r0: number;
	c0: number;
	r1: number;
	c1: number;
};

type WorkbookStore = {
	workbook: WorkbookModel | null;
	selection: Selection;
	statusMessage: string | null;
	busy: boolean;
	dirty: boolean;
	editingValue: string;

	setBusy: (busy: boolean, message?: string | null) => void;
	setStatus: (message: string | null) => void;
	setWorkbook: (wb: WorkbookModel, options?: { dirty?: boolean }) => void;
	newBlank: (id?: string) => WorkbookModel;
	loadFromIdb: (id: string) => Promise<WorkbookModel | null>;
	persist: () => Promise<void>;
	setTitle: (title: string) => void;
	setActiveSheetId: (sheetId: string) => void;
	setSelection: (sel: Selection) => void;
	setEditingValue: (value: string) => void;
	commitActiveCell: (raw?: string) => void;
	insertRows: (index: number, count?: number) => void;
	deleteRows: (index: number, count?: number) => void;
	insertCols: (index: number, count?: number) => void;
	deleteCols: (index: number, count?: number) => void;
	setColWidth: (col: number, widthPx: number) => void;
	setRowHeight: (row: number, heightPx: number) => void;
	setFreezeFirstRow: (freeze: boolean) => void;
	addSheet: () => void;
	activeSheet: () => SheetGrid | null;
	activeCellA1: () => string;
	activeCellDisplay: () => string;
};

function updateActiveSheet(
	wb: WorkbookModel,
	mutator: (sheet: SheetGrid) => SheetGrid,
): WorkbookModel {
	return {
		...wb,
		sheets: wb.sheets.map((s) =>
			s.id === wb.activeSheetId ? mutator(s) : s,
		),
	};
}

function withShiftedSheet(
	sheet: SheetGrid,
	opts: Parameters<typeof shiftCells>[1] & {
		rowCount?: number;
		colCount?: number;
	},
): SheetGrid {
	const cells = shiftCells(sheet.cells, opts);
	const next = {
		...sheet,
		cells,
		rowCount: opts.rowCount ?? sheet.rowCount,
		colCount: opts.colCount ?? sheet.colCount,
	};
	return { ...next, cells: recomputeSheet(next) };
}

export const useWorkbookStore = create<WorkbookStore>((set, get) => ({
	workbook: null,
	selection: { r0: 0, c0: 0, r1: 0, c1: 0 },
	statusMessage: null,
	busy: false,
	dirty: false,
	editingValue: "",

	setBusy: (busy, message = null) =>
		set({
			busy,
			statusMessage: message === undefined ? get().statusMessage : message,
		}),

	setStatus: (message) => set({ statusMessage: message }),

	setWorkbook: (wb, options) => {
		const sheet = wb.sheets.find((s) => s.id === wb.activeSheetId) ?? wb.sheets[0];
		const a1 = toA1(0, 0);
		set({
			workbook: wb,
			selection: { r0: 0, c0: 0, r1: 0, c1: 0 },
			editingValue: sheet?.cells[a1]?.input ?? "",
			dirty: options?.dirty ?? false,
		});
	},

	newBlank: (id) => {
		const wb = createBlankWorkbook({ id });
		set({
			workbook: wb,
			selection: { r0: 0, c0: 0, r1: 0, c1: 0 },
			editingValue: "",
			dirty: true,
			statusMessage: "Blank spreadsheet — edits stay on this device.",
		});
		return wb;
	},

	loadFromIdb: async (id) => {
		const rec = await loadLocalDocument(id);
		if (!rec || (rec as WorkbookModel).kind !== "workbook") return null;
		const wb = rec as WorkbookModel;
		get().setWorkbook(wb, { dirty: false });
		set({ statusMessage: "Loaded spreadsheet from on-device storage." });
		return wb;
	},

	persist: async () => {
		const wb = get().workbook;
		if (!wb) return;
		const next = touchWorkbook(wb);
		await saveLocalDocument(next);
		set({ workbook: next, dirty: false, statusMessage: "Saved on this device." });
	},

	setTitle: (title) => {
		const wb = get().workbook;
		if (!wb) return;
		set({ workbook: touchWorkbook({ ...wb, title }), dirty: true });
	},

	setActiveSheetId: (sheetId) => {
		const wb = get().workbook;
		if (!wb) return;
		const sheet = wb.sheets.find((s) => s.id === sheetId);
		set({
			workbook: { ...wb, activeSheetId: sheetId },
			selection: { r0: 0, c0: 0, r1: 0, c1: 0 },
			editingValue: sheet?.cells[toA1(0, 0)]?.input ?? "",
		});
	},

	setSelection: (sel) => {
		const wb = get().workbook;
		const sheet = wb
			? wb.sheets.find((s) => s.id === wb.activeSheetId)
			: null;
		const a1 = toA1(sel.r0, sel.c0);
		set({
			selection: sel,
			editingValue: sheet?.cells[a1]?.input ?? "",
		});
	},

	setEditingValue: (value) => set({ editingValue: value }),

	commitActiveCell: (raw) => {
		const wb = get().workbook;
		if (!wb) return;
		const { selection, editingValue } = get();
		const input = raw ?? editingValue;
		const a1 = toA1(selection.r0, selection.c0);
		const nextWb = updateActiveSheet(wb, (sheet) => {
			const cells = { ...sheet.cells };
			if (!input) delete cells[a1];
			else cells[a1] = { input };
			const recomputed = recomputeSheet({ ...sheet, cells });
			return {
				...sheet,
				cells: recomputed,
				rowCount: Math.max(sheet.rowCount, selection.r0 + 2),
				colCount: Math.max(sheet.colCount, selection.c0 + 2),
			};
		});
		set({
			workbook: touchWorkbook(nextWb),
			dirty: true,
			editingValue: input,
		});
	},

	insertRows: (index, count = 1) => {
		const wb = get().workbook;
		if (!wb) return;
		const nextWb = updateActiveSheet(wb, (sheet) =>
			withShiftedSheet(sheet, {
				rowInsertAt: index,
				count,
				rowCount: sheet.rowCount + count,
			}),
		);
		set({ workbook: touchWorkbook(nextWb), dirty: true });
	},

	deleteRows: (index, count = 1) => {
		const wb = get().workbook;
		if (!wb) return;
		const nextWb = updateActiveSheet(wb, (sheet) =>
			withShiftedSheet(sheet, {
				rowDeleteAt: index,
				count,
				rowCount: Math.max(1, sheet.rowCount - count),
			}),
		);
		set({ workbook: touchWorkbook(nextWb), dirty: true });
	},

	insertCols: (index, count = 1) => {
		const wb = get().workbook;
		if (!wb) return;
		const nextWb = updateActiveSheet(wb, (sheet) =>
			withShiftedSheet(sheet, {
				colInsertAt: index,
				count,
				colCount: sheet.colCount + count,
			}),
		);
		set({ workbook: touchWorkbook(nextWb), dirty: true });
	},

	deleteCols: (index, count = 1) => {
		const wb = get().workbook;
		if (!wb) return;
		const nextWb = updateActiveSheet(wb, (sheet) =>
			withShiftedSheet(sheet, {
				colDeleteAt: index,
				count,
				colCount: Math.max(1, sheet.colCount - count),
			}),
		);
		set({ workbook: touchWorkbook(nextWb), dirty: true });
	},

	setColWidth: (col, widthPx) => {
		const wb = get().workbook;
		if (!wb) return;
		const nextWb = updateActiveSheet(wb, (sheet) =>
			applyColWidth(sheet, col, widthPx),
		);
		set({ workbook: touchWorkbook(nextWb), dirty: true });
	},

	setRowHeight: (row, heightPx) => {
		const wb = get().workbook;
		if (!wb) return;
		const nextWb = updateActiveSheet(wb, (sheet) =>
			applyRowHeight(sheet, row, heightPx),
		);
		set({ workbook: touchWorkbook(nextWb), dirty: true });
	},

	setFreezeFirstRow: (freeze) => {
		const wb = get().workbook;
		if (!wb) return;
		const nextWb = updateActiveSheet(wb, (sheet) => ({
			...sheet,
			freezeFirstRow: freeze,
		}));
		set({
			workbook: touchWorkbook(nextWb),
			dirty: true,
			statusMessage: freeze
				? "Top row frozen while scrolling."
				: "Top row unfrozen.",
		});
	},

	addSheet: () => {
		const wb = get().workbook;
		if (!wb) return;
		const sheet = createBlankSheet(`Sheet${wb.sheets.length + 1}`);
		const next = touchWorkbook({
			...wb,
			sheets: [...wb.sheets, sheet],
			activeSheetId: sheet.id,
		});
		set({
			workbook: next,
			selection: { r0: 0, c0: 0, r1: 0, c1: 0 },
			editingValue: "",
			dirty: true,
		});
	},

	activeSheet: () => {
		const wb = get().workbook;
		if (!wb) return null;
		return wb.sheets.find((s) => s.id === wb.activeSheetId) ?? null;
	},

	activeCellA1: () => {
		const { selection } = get();
		return toA1(selection.r0, selection.c0);
	},

	activeCellDisplay: () => {
		const sheet = get().activeSheet();
		if (!sheet) return "";
		return displayCell(sheet.cells[get().activeCellA1()]);
	},
}));
